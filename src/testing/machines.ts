// The "machines" behind the cloud API stand-ins (Vultr, AWS, GCP), for tests only. When a
// stand-in "creates" a machine, this does what the start-up script would: it downloads the worker
// program with the enrollment token and checks its checksum, does the same for the PAI archive
// when the script has a PAI step (unpacked read-only), and runs the worker with only the variables
// the script writes to /etc/worker-runtime.env. The tools on such a "machine" are the fake ones in
// src/testing/fakeTools. Nothing leaves this machine.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { REPORT_END } from "../provision/cloudInit";
import { lockTree, unlockTree } from "../worker/pai";

export type StandInMachine = {
  /** The ID the provisioner uses for this machine. */
  id: string;
  jobId: string;
  /** The snapshot, AMI or image it was made from. */
  image: string | null;
  /** The start-up script (user data) it was given. */
  script: string;
  /** The create request as the cloud API received it (for tests to inspect). */
  request: Record<string, unknown>;
  deletedAt: number | null;
  proc: Subprocess | null;
  workerEnv: Record<string, string> | null;
};

export type Faults = {
  /** Machines never start their worker (it never registers). */
  noBoot: boolean;
  /** The next N creates store the machine and then answer 500 (a create that half-fails). */
  failAfterCreate: number;
  /** The next N deletes are refused and leave the machine alone. */
  refuseDeletes: number;
  /** The start-up script fails: its real failure report runs, after these log lines. */
  startupFailure: { logLines: string[] } | null;
};

export type MachineOptions = {
  toolsBin: string;
  faults?: Partial<Faults>;
};

/** What every cloud stand-in offers a test. */
export type CloudStandIn = {
  url: string;
  fault: Faults;
  machines: StandInMachine[];
  live: () => StandInMachine[];
  output: string[];
  enrollmentToken: (jobId: string) => string | null;
  stop: () => Promise<void>;
};

const read = (script: string, name: string) =>
  new RegExp(`^${name}='([^']*)'`, "m").exec(script)?.[1] ?? "";

export function machineHost(options: MachineOptions) {
  const fault: Faults = {
    noBoot: false,
    failAfterCreate: 0,
    refuseDeletes: 0,
    startupFailure: null,
    ...options.faults,
  };
  const machines: StandInMachine[] = [];
  const output: string[] = [];
  const dirs: string[] = [];

  async function collect(stream: ReadableStream<Uint8Array> | null | undefined) {
    if (stream) output.push(await new Response(stream).text().catch(() => ""));
  }

  async function failStartup(machine: StandInMachine, logLines: string[]) {
    const end = machine.script.indexOf(REPORT_END);
    if (end === -1) throw new Error("the start-up script has no failure report");
    const dir = mkdtempSync(join(tmpdir(), "lab-standin-vm-"));
    dirs.push(dir);
    const head = machine.script
      .slice(0, end + REPORT_END.length)
      .replace(/^LOG=.*$/m, `LOG='${join(dir, "bootstrap.log")}'`);
    const token = read(machine.script, "ENROLLMENT_TOKEN");
    const body = [
      ...logLines
        .map((l) => l.replaceAll("{token}", token).replaceAll("'", "'\\''"))
        .map((l) => `printf '%s\\n' '${l}'`),
      "false",
    ];
    const file = join(dir, "user-data.sh");
    writeFileSync(file, `${head}\n${body.join("\n")}\necho "not reached"\n`, { mode: 0o600 });
    machine.proc = Bun.spawn({ cmd: ["bash", file], env: { PATH: process.env.PATH ?? "" } });
    await machine.proc.exited;
  }

  async function boot(machine: StandInMachine) {
    if (fault.startupFailure) return failStartup(machine, fault.startupFailure.logLines);
    const controlUrl = read(machine.script, "CONTROL_URL");
    const token = read(machine.script, "ENROLLMENT_TOKEN");
    const response = await fetch(`${controlUrl}/w/bundle`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (!response.ok || sha !== read(machine.script, "BUNDLE_SHA256")) {
      output.push(`stand-in: bundle refused (${response.status}) or checksum mismatch`);
      return;
    }
    if (machine.deletedAt !== null) return;
    const dir = mkdtempSync(join(tmpdir(), "lab-standin-vm-"));
    dirs.push(dir);
    writeFileSync(join(dir, "runner.js"), bytes);
    const paiSha = read(machine.script, "PAI_SHA256");
    let paiEnv: Record<string, string> = {};
    if (paiSha) {
      const pai = await fetch(`${controlUrl}/w/pai`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const archive = new Uint8Array(await pai.arrayBuffer());
      if (!pai.ok || createHash("sha256").update(archive).digest("hex") !== paiSha) {
        output.push(`stand-in: PAI archive refused (${pai.status}) or checksum mismatch`);
        return;
      }
      mkdirSync(join(dir, "pai"));
      const tar = Bun.spawnSync({
        cmd: ["tar", "-xzf", "-", "-C", join(dir, "pai"), "--no-same-owner"],
        stdin: archive,
      });
      if (tar.exitCode !== 0) throw new Error("stand-in: could not unpack the PAI archive");
      lockTree(join(dir, "pai"));
      paiEnv = { LAB_PAI_STAGED: join(dir, "pai"), LAB_PAI_STAGED_SHA256: paiSha };
    }
    // What the start-up script writes to /etc/worker-runtime.env, with the tools of this machine.
    machine.workerEnv = {
      PATH: process.env.PATH ?? "",
      LAB_JOB_ID: read(machine.script, "JOB_ID"),
      LAB_CONTROL_URL: controlUrl,
      LAB_ENROLLMENT_TOKEN: token,
      LAB_TOOLS_BIN: options.toolsBin,
      ...paiEnv,
    };
    machine.proc = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", join(dir, "runner.js")],
      cwd: dir,
      env: machine.workerEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    void collect(machine.proc.stdout as ReadableStream<Uint8Array>);
    void collect(machine.proc.stderr as ReadableStream<Uint8Array>);
  }

  const live = () => machines.filter((m) => m.deletedAt === null);

  return {
    fault,
    machines,
    output,
    live,
    /** Stores a new machine and boots it (unless the noBoot fault is on). */
    add(fields: Pick<StandInMachine, "id" | "jobId" | "image" | "script" | "request">) {
      const machine: StandInMachine = { ...fields, deletedAt: null, proc: null, workerEnv: null };
      machines.push(machine);
      if (!fault.noBoot) boot(machine).catch((e) => output.push(`stand-in boot failed: ${e}`));
      return machine;
    },
    /** Deletes a machine: its worker is killed at once, as when a VM is destroyed. */
    remove(machine: StandInMachine) {
      machine.proc?.kill(9);
      machine.deletedAt = Date.now();
    },
    enrollmentToken(jobId: string) {
      const m = machines.find((x) => x.jobId === jobId);
      return m ? read(m.script, "ENROLLMENT_TOKEN") : null;
    },
    async stop() {
      for (const m of machines) m.proc?.kill(9);
      await Promise.all(machines.map((m) => m.proc?.exited));
      for (const dir of dirs) {
        unlockTree(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
