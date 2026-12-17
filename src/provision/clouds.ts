// `@flashoop/worker-runtime/clouds`: the supported cloud providers. Each exports its client, its
// provisioner and a CloudFactory that builds it from environment settings.
export { AwsClient, AwsError, AwsProvisioner, awsFactory } from "./aws";
export { GcpClient, GcpError, GcpProvisioner, gcpFactory, parseServiceAccount } from "./gcp";
export { VultrClient, VultrError, VultrProvisioner, vultrFactory } from "./vultr";

import { awsFactory } from "./aws";
import type { CloudFactory } from "./cloud";
import { gcpFactory } from "./gcp";
import { vultrFactory } from "./vultr";

/** Every supported cloud, in the order a control plane checks them. */
export const CLOUD_FACTORIES: readonly CloudFactory[] = [vultrFactory, awsFactory, gcpFactory];
