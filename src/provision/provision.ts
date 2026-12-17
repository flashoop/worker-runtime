// Creating and destroying workers: the Provisioner interface every cloud implements (vultr.ts,
// aws.ts, gcp.ts). Workers run only on cloud VMs; the local child-process provisioner is a test
// fixture (src/testing/localProvisioner.ts), not a supported provider.
export type ProvisionRequest = {
  jobId: string;
  enrollmentToken: string;
  /** Where the worker reaches the control plane. */
  controlUrl: string;
  /** The longest the worker may run (its own limit plus a margin). */
  lifetimeSec: number;
  /** Egress allowlist (cloud VMs only): the hosts the worker user may reach; null: open. */
  egressHosts: string[] | null;
  /** The PAI archive's sha256 when the job has PAI skills (a VM unpacks it at boot); else null. */
  paiSha256: string | null;
};

export type WorkerInstance = { instanceId: string; jobId: string };

export interface Provisioner {
  /** The provider's name, as a job's `provider` names it ("local", "vultr", …). */
  readonly name: string;
  /** Remote workers refuse internal addresses (checked by the worker and the VM's firewall). */
  readonly remote: boolean;
  readonly maxConcurrency: number;
  create(request: ProvisionRequest): Promise<{ instanceId: string }>;
  /** Idempotent: an instance that is already gone counts as destroyed. */
  destroy(instanceId: string): Promise<void>;
  /** Every instance this provisioner can see, including ones no job knows (orphans). */
  list(): Promise<WorkerInstance[]>;
}
