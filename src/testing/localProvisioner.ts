// LocalProvisioner: runs the worker as a child process of this machine.
//
// TEST FIXTURE ONLY. It exists for offline, $0 tests (with the model stand-in and the fake tools)
// and is not a supported provider: it has no VM, no firewall and no egress allowlist, so nothing
// but the session's own care keeps a real agent to its allowed hosts. Run workers on Vultr, AWS
// or GCP (src/provision). It is exported only from `@flashoop/worker-runtime/testing`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

import type { Provisioner, ProvisionRequest, WorkerInstance } from "../provision/provision";

const WORKER_ENTRY = join(import.meta.dir, "../worker/main.ts");

/** The only variables a local worker inherits; keys and tokens of this process stay behind. */
export const WORKER_ENV_ALLOWLIST = ["PATH", "LANG", "TZ", "TMPDIR"] as const;

export function localWorkerEnv(
  parent: Record<string, string | undefined>,
  request: ProvisionRequest,
  home: string,
  toolsBin: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of WORKER_ENV_ALLOWLIST) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    ...extra,
    HOME: home,
    LAB_JOB_ID: request.jobId,
    LAB_CONTROL_URL: request.controlUrl,
    LAB_ENROLLMENT_TOKEN: request.enrollmentToken,
    LAB_TOOLS_BIN: toolsBin,
  };
}

/**
 * Runs the worker as a child process of this machine, with the running Bun and `--no-env-file`
 * (Bun would otherwise read a `.env`). The enrollment token is in its environment only.
 */
export class LocalProvisioner implements Provisioner {
  readonly name = "local";
  readonly remote = false;
  readonly maxConcurrency: number;
  private readonly children = new Map<string, { jobId: string; proc: Subprocess; dir: string }>();
  /** The last lines the workers printed (for debugging and tests). */
  readonly output: string[] = [];

  constructor(
    private readonly options: {
      toolsBin: string;
      extraEnv?: Record<string, string>;
      entry?: string;
      maxConcurrency?: number;
      echo?: boolean;
    },
  ) {
    this.maxConcurrency = options.maxConcurrency ?? 3;
  }

  private async collect(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk);
      if (this.options.echo) process.stderr.write(text);
      this.output.push(text);
      if (this.output.length > 200) this.output.shift();
    }
  }

  async create(request: ProvisionRequest): Promise<{ instanceId: string }> {
    const dir = mkdtempSync(join(tmpdir(), "lab-local-"));
    const proc = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", this.options.entry ?? WORKER_ENTRY],
      env: localWorkerEnv(process.env, request, dir, this.options.toolsBin, this.options.extraEnv),
      cwd: dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.collect(proc.stdout);
    void this.collect(proc.stderr);
    const instanceId = `local-${proc.pid}`;
    this.children.set(instanceId, { jobId: request.jobId, proc, dir });
    return { instanceId };
  }

  async destroy(instanceId: string): Promise<void> {
    const child = this.children.get(instanceId);
    if (!child) return;
    // SIGTERM first: the worker then kills its session and everything the session's Bash
    // started. SIGKILL after a moment, whatever happens.
    child.proc.kill("SIGTERM");
    const exited = await Promise.race([child.proc.exited.then(() => true), Bun.sleep(3000)]);
    if (!exited) {
      child.proc.kill("SIGKILL");
      await child.proc.exited;
    }
    rmSync(child.dir, { recursive: true, force: true });
    this.children.delete(instanceId);
  }

  async list(): Promise<WorkerInstance[]> {
    return [...this.children].map(([instanceId, c]) => ({ instanceId, jobId: c.jobId }));
  }
}
