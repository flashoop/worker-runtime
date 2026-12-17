// AWS: the SigV4 signer against AWS's own published examples, the XML reader, and the real
// AwsProvisioner and AwsClient against the EC2 stand-in (which checks every signature).
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  AWS_USER_DATA_MAX,
  AwsClient,
  AwsError,
  AwsProvisioner,
  awsFactory,
} from "../src/provision/aws";
import { signAws, signingKey } from "../src/provision/awsSign";
import { renderUserData } from "../src/provision/cloudInit";
import type { ProvisionRequest } from "../src/provision/provision";
import { items, parseXml, textAt } from "../src/provision/xml";
import { startAwsStandIn } from "../src/testing/awsStandIn";
import { AWS_CREDENTIALS, AWS_REGION } from "../src/testing/clouds";
import { realAwsAttempts } from "../src/testing/noRealNet";
import { FAKE_TOOLS } from "./helpers";

describe("SigV4 gives the values in AWS's published examples", () => {
  // From the AWS documentation (Signature Version 4 examples and test suite).
  const credentials = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  };
  const date = new Date("2015-08-30T12:36:00Z");

  test("signing keys", () => {
    const key = (day: string) =>
      signingKey(credentials.secretAccessKey, day, "us-east-1", "iam").toString("hex");
    expect(key("20120215")).toBe(
      "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
    );
    expect(key("20150830")).toBe(
      "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9",
    );
  });

  test("the IAM ListUsers example: canonical request and signature", () => {
    const signed = signAws({
      method: "GET",
      url: new URL("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08"),
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "",
      region: "us-east-1",
      service: "iam",
      credentials,
      date,
    });
    expect(createHash("sha256").update(signed.canonicalRequest).digest("hex")).toBe(
      "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59",
    );
    expect(signed.signature).toBe(
      "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  test.each([
    [
      "https://example.amazonaws.com/",
      "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    ],
    [
      "https://example.amazonaws.com/?Param2=value2&Param1=value1",
      "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
    ],
  ])("the test suite's %s", (url, signature) => {
    const signed = signAws({
      method: "GET",
      url: new URL(url),
      headers: {},
      body: "",
      region: "us-east-1",
      service: "service",
      credentials,
      date,
    });
    expect(signed.signature).toBe(signature);
  });
});

describe("the XML reader", () => {
  test("elements, text, entities, self-closing elements, lists of items", () => {
    const doc = parseXml(
      '<?xml version="1.0" encoding="UTF-8"?>\n<A xmlns="x"><b>one &amp; two &#x41;&#66;</b><groupSet/><list><item><k>1</k></item><item><k>2</k></item></list></A>',
    );
    expect(textAt(doc, "A", "b")).toBe("one & two AB");
    expect(items(doc, "A", "list").map((i) => textAt(i, "k"))).toEqual(["1", "2"]);
    expect(textAt(doc, "A", "missing")).toBe("");
  });
  test.each(["<a><b></a>", "<a>", "<a>&unknown;</a>", "</a>", "<a><<</a>"])("refuses %s", (xml) => {
    expect(() => parseXml(xml)).toThrow("XML");
  });
});

describe("AwsProvisioner and AwsClient against the EC2 stand-in", () => {
  const cloud = startAwsStandIn(AWS_CREDENTIALS, AWS_REGION, {
    toolsBin: FAKE_TOOLS,
    faults: { noBoot: true },
    pageSize: 2,
  });
  afterAll(() => cloud.stop());
  const settings = {
    amiId: "ami-0123456789abcdef0",
    instanceType: "t3.small",
    subnetId: "subnet-0123456789abcdef0",
    securityGroupId: "sg-0123456789abcdef0",
    environment: "test",
    bundleSha256: () => "b".repeat(64),
  };
  const client = new AwsClient(AWS_CREDENTIALS, AWS_REGION, cloud.url);
  const aws = new AwsProvisioner(client, settings);
  const request = (jobId: string): ProvisionRequest => ({
    jobId,
    enrollmentToken: "enrollment-token-0123456789abcdef",
    controlUrl: "https://lab.example.org",
    lifetimeSec: 1200,
    egressHosts: null,
    paiSha256: null,
  });

  test("a VM: no instance profile, no key pair, a locked metadata service, disk and tags, a backstop", async () => {
    const jobId = "job_aaaaaaaaaaaaaaaaaaaa";
    const { instanceId } = await aws.create(request(jobId));
    const machine = cloud.machines.find((m) => m.id === instanceId);
    const r = machine?.request as Record<string, unknown>;
    expect(
      Object.keys(r).filter((k) => /IamInstanceProfile|KeyName|^SecurityGroup/.test(k)),
    ).toEqual([]);
    expect(r).toMatchObject({
      ImageId: "ami-0123456789abcdef0",
      InstanceType: "t3.small",
      ClientToken: jobId,
      "MetadataOptions.HttpEndpoint": "enabled",
      "MetadataOptions.HttpTokens": "required",
      "MetadataOptions.HttpPutResponseHopLimit": "1",
      "MetadataOptions.InstanceMetadataTags": "disabled",
      InstanceInitiatedShutdownBehavior: "terminate",
      "CreditSpecification.CpuCredits": "standard",
      "BlockDeviceMapping.1.DeviceName": "/dev/sda1",
      "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
      "NetworkInterface.1.SubnetId": "subnet-0123456789abcdef0",
      "NetworkInterface.1.SecurityGroupId.1": "sg-0123456789abcdef0",
      "NetworkInterface.1.AssociatePublicIpAddress": "true",
      "NetworkInterface.1.DeleteOnTermination": "true",
    });
    const tags = {
      Name: "worker-runtime-job-aaaaaaaaaaaaaaaaaaaa",
      "worker-runtime": "true",
      "worker-runtime-env": "test",
      "worker-runtime-job": jobId,
    };
    expect(r.tags).toEqual(tags);
    expect(r.volumeTags).toEqual(tags);
    // The VM powers itself off (and so is terminated) 300 s after its lifetime, control plane or not.
    expect(machine?.script).toContain(
      "systemd-run --unit=worker-runtime-poweroff --on-active=1500s /usr/bin/systemctl poweroff",
    );
    expect(machine?.script).toContain("MemoryMax=1536M");
    expect(machine?.script).not.toContain(AWS_CREDENTIALS.secretAccessKey);
  });

  test("a retried create gives back the same VM (EC2's client token)", async () => {
    const count = cloud.machines.length;
    const first = await aws.create(request("job_bbbbbbbbbbbbbbbbbbbb"));
    const again = await aws.create(request("job_bbbbbbbbbbbbbbbbbbbb"));
    expect(again.instanceId).toBe(first.instanceId);
    expect(cloud.machines.length).toBe(count + 1);
  });

  test("list reads every page of this environment's VMs; terminate is idempotent", async () => {
    await aws.create(request("job_cccccccccccccccccccc"));
    const other = new AwsProvisioner(client, { ...settings, environment: "other" });
    await other.create(request("job_dddddddddddddddddddd"));
    const listed = await aws.list();
    expect(listed.map((i) => i.jobId).sort()).toEqual([
      "job_aaaaaaaaaaaaaaaaaaaa",
      "job_bbbbbbbbbbbbbbbbbbbb",
      "job_cccccccccccccccccccc",
    ]);
    const before = cloud.calls.filter((c) => c === "DescribeInstances").length;
    await aws.list();
    // Three VMs, two per page.
    expect(cloud.calls.filter((c) => c === "DescribeInstances").length - before).toBe(2);
    const id = listed[0]?.instanceId as string;
    await aws.destroy(id);
    await aws.destroy(id); // already terminated
    await aws.destroy("i-00000000000000fff"); // never existed: NotFound counts as deleted
    expect((await aws.list()).map((i) => i.instanceId)).not.toContain(id);
    expect((await other.list()).map((i) => i.jobId)).toEqual(["job_dddddddddddddddddddd"]);
  });

  test("EC2's errors carry its code, never the secret key", async () => {
    const wrong = new AwsClient(
      {
        accessKeyId: AWS_CREDENTIALS.accessKeyId,
        secretAccessKey: "not-the-secret-key-at-all-00000",
      },
      AWS_REGION,
      cloud.url,
    );
    const error = await wrong.listInstances("worker-runtime-env", "test").catch((e) => e);
    expect(error).toBeInstanceOf(AwsError);
    expect((error as AwsError).code).toBe("SignatureDoesNotMatch");
    expect(String(error.message)).not.toContain("not-the-secret-key");
    cloud.fault.refuseDeletes = 1;
    const listed = await aws.list();
    const refused = await aws.destroy(listed[0]?.instanceId as string).catch((e) => e);
    expect((refused as AwsError).code).toBe("RequestLimitExceeded");
  });

  test.each([
    [{ region: "eu-west-1" }, "AWS_REGION"],
    [{ instanceType: "t3.xlarge" }, "AWS_INSTANCE_TYPE"],
    [{ amiId: "ami-xyz" }, "AWS_AMI_ID"],
    [{ subnetId: "subnet-1" }, "AWS_SUBNET_ID"],
    [{ securityGroupId: "default" }, "AWS_SECURITY_GROUP_ID"],
    [{ rootDevice: "/dev/sda1; reboot" }, "AWS_ROOT_DEVICE"],
    [{ environment: "Bad_Env" }, "environment"],
  ])("refuses the setting %j", (over, message) => {
    const { region, ...rest } = over as { region?: string } & Record<string, string>;
    expect(
      () =>
        new AwsProvisioner(new AwsClient(AWS_CREDENTIALS, region ?? AWS_REGION, cloud.url), {
          ...settings,
          ...rest,
        }),
    ).toThrow(message);
  });

  test("refuses a control plane without https", async () => {
    await expect(
      aws.create({ ...request("job_eeeeeeeeeeeeeeeeeeee"), controlUrl: "http://lab.example.org" }),
    ).rejects.toThrow("https");
  });

  test("the start-up script stays under EC2's 16 KB limit, even with a full egress allowlist", () => {
    const hosts = Array.from({ length: 20 }, (_, i) => `${"h".repeat(50)}${i}.example.com`);
    const script = renderUserData({
      ...request("job_ffffffffffffffffffff"),
      bundleSha256: "b".repeat(64),
      memoryMaxMb: 1536,
      egressHosts: hosts,
      powerOffAfterSec: 99_999,
    });
    expect(Buffer.byteLength(script)).toBeLessThan(AWS_USER_DATA_MAX);
  });

  test("by default the client talks to the real EC2 API, which tests can never reach", async () => {
    const real = new AwsClient(AWS_CREDENTIALS, "us-east-1");
    expect(real.endpoint).toBe("https://ec2.us-east-1.amazonaws.com/");
    await expect(real.listInstances("worker-runtime-env", "test")).rejects.toThrow(
      "could not be reached",
    );
    expect(realAwsAttempts.at(-1)).toBe("https://ec2.us-east-1.amazonaws.com/");
  });
});

describe("the AWS factory", () => {
  const common = { environment: "lab", bundleSha256: () => "0".repeat(64) };

  test("is switched on by AWS_AMI_ID alone", () => {
    expect(awsFactory.enabled({})).toBe(false);
    expect(awsFactory.enabled({ AWS_AMI_ID: "ami-0123456789abcdef0" })).toBe(true);
  });

  test("refuses an AMI without credentials", async () => {
    await expect(
      awsFactory.create({ AWS_AMI_ID: "ami-0123456789abcdef0" }, common),
    ).rejects.toThrow("AWS_ACCESS_KEY_ID");
  });

  test("builds a provisioner named aws", async () => {
    const env = {
      AWS_AMI_ID: "ami-0123456789abcdef0",
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "s",
      AWS_SUBNET_ID: "subnet-0123456789abcdef0",
      AWS_SECURITY_GROUP_ID: "sg-0123456789abcdef0",
    };
    expect((await awsFactory.create(env, common)).name).toBe("aws");
  });
});
