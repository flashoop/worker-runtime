// `@flashoop/worker-runtime/testing`: fixtures for offline, $0 tests. Nothing here is a supported
// way to run workers: LocalProvisioner is a test fixture (workers run only on Vultr, AWS or GCP),
// the cloud and model stand-ins answer on 127.0.0.1, and the fake tools print canned output.
import { join } from "node:path";

/** Harmless stand-ins for httpx, katana and subfinder. */
export const FAKE_TOOLS = join(import.meta.dir, "fakeTools");

export * from "./awsStandIn";
export * from "./clouds";
export * from "./gcpStandIn";
export { LocalProvisioner, localWorkerEnv, WORKER_ENV_ALLOWLIST } from "./localProvisioner";
export * from "./machines";
export * from "./modelStandIn";
export * from "./skillTree";
export { startVultrStandIn } from "./vultrStandIn";
