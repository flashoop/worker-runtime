// AWS EC2: run, terminate and describe instances (the EC2 Query API, signed with SigV4), and the
// provisioner that makes one VM per job from the worker-runtime AMI.
import { type AwsCredentials, signAws } from "./awsSign";
import {
  BACKSTOP_MARGIN_SEC,
  CLOUD_MAX_CONCURRENCY,
  type CloudCommon,
  type CloudFactory,
  type CloudTags,
  checkEnvironment,
  cloudTags,
  machineName,
  workerUserData,
} from "./cloud";
import type { Provisioner, ProvisionRequest, WorkerInstance } from "./provision";
import { items, parseXml, textAt, type XmlNode } from "./xml";

export class AwsError extends Error {
  constructor(
    readonly status: number,
    /** EC2's error code, e.g. InvalidInstanceID.NotFound. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const API_VERSION = "2016-11-15";
/** EC2 takes at most 16 KB of user data (before base64). */
export const AWS_USER_DATA_MAX = 16 * 1024;
/** States of a machine that still exists and costs money; shutting-down and terminated do not count. */
const LIVE_STATES = ["pending", "running", "stopping", "stopped"];

export type AwsInstance = { id: string; state: string; tags: Record<string, string> };

/**
 * The three EC2 calls the lab uses. The secret key only ever goes into the signature; error
 * messages carry the HTTP status, EC2's error code and the start of its message, nothing else.
 */
export class AwsClient {
  readonly endpoint: string;

  constructor(
    private readonly credentials: AwsCredentials,
    readonly region: string,
    endpoint?: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region))
      throw new Error(`"${region}" is not an AWS region.`);
    this.endpoint = endpoint ?? `https://ec2.${region}.amazonaws.com/`;
  }

  private async call(action: string, params: Record<string, string>): Promise<XmlNode> {
    const body = new URLSearchParams({
      Action: action,
      Version: API_VERSION,
      ...params,
    }).toString();
    const url = new URL(this.endpoint);
    const { headers } = signAws({
      method: "POST",
      url,
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body,
      region: this.region,
      service: "ec2",
      credentials: this.credentials,
      date: this.clock(),
    });
    delete headers.host; // fetch sends the same value itself
    let response: Response;
    try {
      response = await this.fetchImpl(url.href, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new AwsError(
        0,
        "Unreachable",
        `AWS EC2 API could not be reached (${error instanceof Error ? error.name : "error"}).`,
      );
    }
    const text = await response.text();
    let doc: XmlNode;
    try {
      doc = parseXml(text);
    } catch {
      throw new AwsError(
        response.status,
        "BadResponse",
        `AWS ${action} answered HTTP ${response.status} without readable XML.`,
      );
    }
    if (!response.ok) {
      const code = textAt(doc, "Response", "Errors", "Error", "Code") || "Unknown";
      const message = textAt(doc, "Response", "Errors", "Error", "Message").slice(0, 200);
      throw new AwsError(
        response.status,
        code,
        `AWS ${action} failed (HTTP ${response.status}, ${code}).${message ? ` ${message}` : ""}`,
      );
    }
    return doc;
  }

  async runInstance(input: {
    imageId: string;
    instanceType: string;
    subnetId: string;
    securityGroupId: string;
    rootDevice: string;
    /** Makes a retried create return the same machine instead of a second one. */
    clientToken: string;
    tags: Record<string, string>;
    userData: string;
  }): Promise<{ id: string }> {
    const params: Record<string, string> = {
      ImageId: input.imageId,
      InstanceType: input.instanceType,
      MinCount: "1",
      MaxCount: "1",
      ClientToken: input.clientToken,
      UserData: Buffer.from(input.userData).toString("base64"),
      // Its own public address, in the operator's subnet and security group (no inbound rules).
      "NetworkInterface.1.DeviceIndex": "0",
      "NetworkInterface.1.SubnetId": input.subnetId,
      "NetworkInterface.1.SecurityGroupId.1": input.securityGroupId,
      "NetworkInterface.1.AssociatePublicIpAddress": "true",
      "NetworkInterface.1.DeleteOnTermination": "true",
      // No instance profile and no key pair are ever sent. The metadata service needs a session
      // token and answers one hop only; it shows no tags. cloud-init still reads the user data.
      "MetadataOptions.HttpEndpoint": "enabled",
      "MetadataOptions.HttpTokens": "required",
      "MetadataOptions.HttpPutResponseHopLimit": "1",
      "MetadataOptions.InstanceMetadataTags": "disabled",
      // A machine that powers itself off is deleted (the start-up script's backstop timer).
      InstanceInitiatedShutdownBehavior: "terminate",
      // t3/t3a would otherwise bill for CPU bursts beyond their credits.
      "CreditSpecification.CpuCredits": "standard",
      // The disk goes with the machine.
      "BlockDeviceMapping.1.DeviceName": input.rootDevice,
      "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
    };
    // The machine and its disk both carry the tags, so a disk left behind would still be found.
    for (const [n, type] of [
      [1, "instance"],
      [2, "volume"],
    ] as const) {
      params[`TagSpecification.${n}.ResourceType`] = type;
      Object.entries(input.tags).forEach(([key, value], i) => {
        params[`TagSpecification.${n}.Tag.${i + 1}.Key`] = key;
        params[`TagSpecification.${n}.Tag.${i + 1}.Value`] = value;
      });
    }
    const doc = await this.call("RunInstances", params);
    // The answer describes the whole machine; only its ID is read.
    const id = textAt(items(doc, "RunInstancesResponse", "instancesSet")[0], "instanceId");
    if (!/^i-[0-9a-f]{8,17}$/.test(id))
      throw new AwsError(200, "NoInstanceId", "AWS RunInstances returned no instance ID.");
    return { id };
  }

  /** Terminates an instance. An instance EC2 no longer knows counts as deleted. */
  async terminateInstance(id: string): Promise<void> {
    if (!/^i-[0-9a-f]{8,17}$/.test(id)) throw new Error(`"${id}" is not an EC2 instance ID.`);
    try {
      await this.call("TerminateInstances", { "InstanceId.1": id });
    } catch (error) {
      if (error instanceof AwsError && error.code === "InvalidInstanceID.NotFound") return;
      throw error;
    }
  }

  /** Every live instance whose tag `key` has this value, across all result pages. */
  async listInstances(key: string, value: string): Promise<AwsInstance[]> {
    const found: AwsInstance[] = [];
    let nextToken = "";
    for (let page = 0; page < 20; page++) {
      const params: Record<string, string> = {
        "Filter.1.Name": `tag:${key}`,
        "Filter.1.Value.1": value,
        "Filter.2.Name": "instance-state-name",
        MaxResults: "100",
      };
      LIVE_STATES.forEach((s, i) => {
        params[`Filter.2.Value.${i + 1}`] = s;
      });
      if (nextToken) params.NextToken = nextToken;
      const doc = await this.call("DescribeInstances", params);
      for (const reservation of items(doc, "DescribeInstancesResponse", "reservationSet")) {
        for (const raw of items(reservation, "instancesSet")) {
          const tags: Record<string, string> = {};
          for (const t of items(raw, "tagSet")) tags[textAt(t, "key")] = textAt(t, "value");
          const instance = {
            id: textAt(raw, "instanceId"),
            state: textAt(raw, "instanceState", "name"),
            tags,
          };
          if (instance.id && tags[key] === value && LIVE_STATES.includes(instance.state))
            found.push(instance);
        }
      }
      nextToken = textAt(doc, "DescribeInstancesResponse", "nextToken");
      if (!nextToken) break;
    }
    return found;
  }
}

/** United States regions and Singapore (as Vultr). */
export const AWS_REGIONS = ["us-east-1", "us-east-2", "us-west-1", "us-west-2", "ap-southeast-1"];
/** Instance types a worker may use (x86_64, as the image) → the worker's memory limit (MB). */
export const AWS_INSTANCE_TYPES: Record<string, number> = {
  "t3.small": 1536,
  "t3a.small": 1536,
  "t3.medium": 3328,
  "t3a.medium": 3328,
};

export type AwsSettings = CloudCommon & {
  amiId: string;
  instanceType: string;
  /** A subnet with a route to the internet. */
  subnetId: string;
  /** A security group with no inbound rules. */
  securityGroupId: string;
  /** The AMI's root device; Ubuntu's is /dev/sda1. */
  rootDevice?: string;
};

/**
 * One VM per job, from the worker-runtime AMI. Every VM (and its disk) carries the project tag, the
 * environment tag and its job's tag; `list()` finds VMs by the environment tag alone, so a VM
 * whose create half-failed, or that outlived a control plane restart, is still found and deleted.
 */
export class AwsProvisioner implements Provisioner {
  readonly name = "aws";
  readonly remote = true;
  readonly maxConcurrency = CLOUD_MAX_CONCURRENCY;
  private readonly rootDevice: string;
  private readonly tags: CloudTags;

  constructor(
    private readonly client: AwsClient,
    private readonly settings: AwsSettings,
  ) {
    this.tags = cloudTags(settings.project);
    if (!AWS_REGIONS.includes(client.region))
      throw new Error(`AWS_REGION "${client.region}" is not allowed (${AWS_REGIONS.join(", ")}).`);
    if (!(settings.instanceType in AWS_INSTANCE_TYPES)) {
      throw new Error(
        `AWS_INSTANCE_TYPE "${settings.instanceType}" is not allowed (${Object.keys(AWS_INSTANCE_TYPES).join(", ")}).`,
      );
    }
    if (!/^ami-[0-9a-f]{8,17}$/.test(settings.amiId))
      throw new Error("AWS_AMI_ID does not look like an AMI ID (ami-...).");
    if (!/^subnet-[0-9a-f]{8,17}$/.test(settings.subnetId))
      throw new Error("AWS_SUBNET_ID does not look like a subnet ID (subnet-...).");
    if (!/^sg-[0-9a-f]{8,17}$/.test(settings.securityGroupId))
      throw new Error("AWS_SECURITY_GROUP_ID does not look like a security group ID (sg-...).");
    this.rootDevice = settings.rootDevice ?? "/dev/sda1";
    if (!/^\/dev\/(sd[a-z]\d*|xvd[a-z]\d*|nvme\d+n1)$/.test(this.rootDevice))
      throw new Error("AWS_ROOT_DEVICE does not look like a device name (/dev/sda1).");
    checkEnvironment(settings.environment);
  }

  async create(request: ProvisionRequest): Promise<{ instanceId: string }> {
    const userData = workerUserData(
      request,
      this.settings,
      AWS_INSTANCE_TYPES[this.settings.instanceType] as number,
      request.lifetimeSec + BACKSTOP_MARGIN_SEC,
    );
    if (Buffer.byteLength(userData) > AWS_USER_DATA_MAX)
      throw new Error("The start-up script is larger than EC2's 16 KB user data limit.");
    const { id } = await this.client.runInstance({
      imageId: this.settings.amiId,
      instanceType: this.settings.instanceType,
      subnetId: this.settings.subnetId,
      securityGroupId: this.settings.securityGroupId,
      rootDevice: this.rootDevice,
      clientToken: request.jobId,
      tags: {
        Name: machineName(request.jobId, this.tags.project),
        [this.tags.project]: "true",
        [this.tags.env]: this.settings.environment,
        [this.tags.job]: request.jobId,
      },
      userData,
    });
    return { instanceId: id };
  }

  async destroy(instanceId: string): Promise<void> {
    await this.client.terminateInstance(instanceId);
  }

  async list(): Promise<WorkerInstance[]> {
    const instances = await this.client.listInstances(this.tags.env, this.settings.environment);
    // A VM without a job tag belongs to no job and is deleted as an orphan.
    return instances.map((i) => ({ instanceId: i.id, jobId: i.tags[this.tags.job] ?? "" }));
  }
}

export const awsFactory: CloudFactory = {
  name: "aws",
  label: "AWS",
  enabled: (env) => Boolean(env.AWS_AMI_ID),
  create: async (env, common) => {
    const accessKeyId = env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey = env.AWS_SECRET_ACCESS_KEY ?? "";
    if (!accessKeyId || !secretAccessKey)
      throw new Error("AWS_AMI_ID is set: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be too");
    const client = new AwsClient(
      { accessKeyId, secretAccessKey, sessionToken: env.AWS_SESSION_TOKEN || undefined },
      env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1",
    );
    return new AwsProvisioner(client, {
      ...common,
      amiId: env.AWS_AMI_ID ?? "",
      instanceType: env.AWS_INSTANCE_TYPE ?? "t3.small",
      subnetId: env.AWS_SUBNET_ID ?? "",
      securityGroupId: env.AWS_SECURITY_GROUP_ID ?? "",
      rootDevice: env.AWS_ROOT_DEVICE || undefined,
    });
  },
};
