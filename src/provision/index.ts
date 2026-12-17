// `@flashoop/worker-runtime/provision`: what a control plane needs to provision workers on cloud
// VMs. Cloud providers only (Vultr, AWS, GCP: see `./clouds`); the local child-process
// provisioner is a test fixture in `@flashoop/worker-runtime/testing`.
export {
  BACKSTOP_MARGIN_SEC,
  CLOUD_MAX_CONCURRENCY,
  type CloudCommon,
  type CloudEnv,
  type CloudFactory,
  type CloudTags,
  checkEnvironment,
  cloudTags,
  DEFAULT_PROJECT,
  machineName,
  workerUserData,
} from "./cloud";
export type { Provisioner, ProvisionRequest, WorkerInstance } from "./provision";
