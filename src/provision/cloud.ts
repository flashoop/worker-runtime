// What the three cloud provisioners (vultr.ts, aws.ts, gcp.ts) share: the names and tags that
// mark a worker VM, and the checks made before a start-up script is written for one.
import { renderUserData } from "./cloudInit";
import type { Provisioner, ProvisionRequest } from "./provision";

/** The project name a control plane marks its worker VMs with, unless it sets its own. */
export const DEFAULT_PROJECT = "worker-runtime";

/**
 * Every worker VM carries three tags (Vultr, AWS) or labels (GCP), derived from the project:
 * `<project>`, `<project>-env` and `<project>-job`. The sweep finds its VMs by them, so a control
 * plane must keep its project name once it has VMs out.
 */
export type CloudTags = { project: string; env: string; job: string };

export function cloudTags(project: string = DEFAULT_PROJECT): CloudTags {
  if (!/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(project))
    throw new Error("The project name may only contain a-z, 0-9 and '-' (32 at most).");
  return { project, env: `${project}-env`, job: `${project}-job` };
}
/** Each cloud runs at most this many worker VMs at once. */
export const CLOUD_MAX_CONCURRENCY = 3;
/** How long past a worker's own lifetime a provider-side backstop waits before removing its VM. */
export const BACKSTOP_MARGIN_SEC = 300;

export type CloudCommon = {
  /** Marks this control plane's VMs (tags, labels, names); default DEFAULT_PROJECT. */
  project?: string;
  /** Separates installations in one cloud account: the sweep only ever touches this one's VMs. */
  environment: string;
  /** Checksum of the worker program the control plane serves. */
  bundleSha256: () => string;
  /** Tests only: accept a control plane without https. */
  allowHttp?: boolean;
};

export type CloudEnv = Readonly<Record<string, string | undefined>>;

/**
 * How the control plane switches a cloud on: each provider file exports one, and the server's
 * main.ts lists them. A new cloud is one file with a provisioner and its factory.
 */
export type CloudFactory = {
  /** The provider name jobs use. */
  name: string;
  /** For messages ("Vultr"). */
  label: string;
  /** The setting that switches the cloud on (its image or key); its credentials must then be set. */
  enabled(env: CloudEnv): boolean;
  create(env: CloudEnv, common: CloudCommon): Promise<Provisioner>;
};

export function checkEnvironment(environment: string) {
  if (!/^[a-z0-9-]{1,32}$/.test(environment))
    throw new Error("The environment name may only contain a-z, 0-9 and '-' (32 at most).");
}

function checkJobId(jobId: string) {
  if (!/^job_[a-z0-9]+$/.test(jobId)) throw new Error("Unexpected job ID.");
}

/** A VM name every provider accepts: lower case letters, digits and '-'. */
export function machineName(jobId: string, project: string = DEFAULT_PROJECT) {
  checkJobId(jobId);
  return `${project}-${jobId.replace("_", "-")}`;
}

/** The start-up script for one job's VM, after the checks every cloud shares. */
export function workerUserData(
  request: ProvisionRequest,
  common: CloudCommon,
  memoryMaxMb: number,
  powerOffAfterSec: number | null = null,
): string {
  checkJobId(request.jobId);
  if (!common.allowHttp && !request.controlUrl.startsWith("https://")) {
    throw new Error("Cloud workers need an https address for the control plane.");
  }
  return renderUserData({
    jobId: request.jobId,
    enrollmentToken: request.enrollmentToken,
    controlUrl: request.controlUrl,
    bundleSha256: common.bundleSha256(),
    lifetimeSec: request.lifetimeSec,
    memoryMaxMb,
    egressHosts: request.egressHosts,
    paiSha256: request.paiSha256,
    powerOffAfterSec,
  });
}
