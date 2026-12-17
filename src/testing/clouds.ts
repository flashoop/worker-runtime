// The three clouds as tests see them: each one's stand-in and its real provisioner and client,
// pointed at that stand-in. tests/clouds.test.ts runs against all three.
import { generateKeyPairSync } from "node:crypto";
import { AwsClient, AwsProvisioner } from "../provision/aws";
import { GcpClient, GcpProvisioner } from "../provision/gcp";
import type { Provisioner } from "../provision/provision";
import { VultrClient, VultrProvisioner } from "../provision/vultr";
import { startAwsStandIn } from "./awsStandIn";
import { startGcpStandIn } from "./gcpStandIn";
import type { CloudStandIn, MachineOptions } from "./machines";
import { startVultrStandIn } from "./vultrStandIn";

export const VULTR_KEY = "vultr-standin-key-0123456789";
export const AWS_CREDENTIALS = {
  accessKeyId: "AKIASTANDIN000000001",
  secretAccessKey: "aws-standin-secret-0123456789abcdefghijkl",
};
export const AWS_REGION = "us-east-1";
export const GCP_PROJECT = "test-project-1";
const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
export const GCP_PUBLIC_KEY = keys.publicKey;
export const GCP_ACCOUNT = {
  client_email: `worker-runtime@${GCP_PROJECT}.iam.gserviceaccount.com`,
  private_key: keys.privateKey,
  private_key_id: "standin-key-1",
};

export type CloudCase = {
  name: "vultr" | "aws" | "gcp";
  /** What each machine must be made from. */
  image: string;
  /** Values that must never appear in a start-up script. */
  secrets: string[];
  start(options: MachineOptions): CloudStandIn;
  /** project: the VM marks (CloudCommon.project); default DEFAULT_PROJECT. */
  provisioner(standIn: CloudStandIn, bundleSha256: () => string, project?: string): Provisioner;
};

export const CLOUD_CASES: CloudCase[] = [
  {
    name: "vultr",
    image: "snap-test-0001",
    secrets: [VULTR_KEY],
    start: (options) => startVultrStandIn(VULTR_KEY, options),
    provisioner: (standIn, bundleSha256, project) =>
      new VultrProvisioner(new VultrClient(VULTR_KEY, standIn.url), {
        region: "ewr",
        plan: "vc2-1c-2gb",
        snapshotId: "snap-test-0001",
        environment: "test",
        bundleSha256,
        allowHttp: true,
        ...(project ? { project } : {}),
      }),
  },
  {
    name: "aws",
    image: "ami-0123456789abcdef0",
    secrets: [AWS_CREDENTIALS.secretAccessKey],
    start: (options) => startAwsStandIn(AWS_CREDENTIALS, AWS_REGION, options),
    provisioner: (standIn, bundleSha256, project) =>
      new AwsProvisioner(new AwsClient(AWS_CREDENTIALS, AWS_REGION, standIn.url), {
        amiId: "ami-0123456789abcdef0",
        instanceType: "t3.small",
        subnetId: "subnet-0123456789abcdef0",
        securityGroupId: "sg-0123456789abcdef0",
        environment: "test",
        bundleSha256,
        allowHttp: true,
        ...(project ? { project } : {}),
      }),
  },
  {
    name: "gcp",
    image: `projects/${GCP_PROJECT}/global/images/worker-runtime-image-v1`,
    secrets: [GCP_ACCOUNT.private_key.split("\n")[1] as string],
    start: (options) =>
      startGcpStandIn(
        { clientEmail: GCP_ACCOUNT.client_email, publicKeyPem: GCP_PUBLIC_KEY },
        GCP_PROJECT,
        options,
      ),
    provisioner: (standIn, bundleSha256, project) =>
      new GcpProvisioner(
        new GcpClient(GCP_ACCOUNT, GCP_PROJECT, {
          apiBase: standIn.url,
          tokenUrl: (standIn as CloudStandIn & { tokenUrl: string }).tokenUrl,
        }),
        {
          zone: "us-central1-a",
          machineType: "e2-small",
          image: "worker-runtime-image-v1",
          environment: "test",
          bundleSha256,
          allowHttp: true,
          ...(project ? { project } : {}),
        },
      ),
  },
];
