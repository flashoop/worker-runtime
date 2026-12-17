// The PAI tree on a worker: downloaded once from the control plane (`GET /w/pai`), checked
// against the sha256 in the task, unpacked into the job folder, and made read-only. On a cloud VM
// the start-up script has already done this as root (LAB_PAI_STAGED); the worker then only checks
// that the VM's tree is the one its task names.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../protocol";

export type PaiPin = NonNullable<Task["pai"]>;

/** What the worker needs to fetch the archive: a GET with its token, as WorkerApi.call does. */
export type Fetcher = (method: string, path: string) => Promise<Response>;

/** Returns the real path of the job's read-only PAI tree. */
export async function obtainPai(
  pin: PaiPin,
  jobDir: string,
  fetcher: Fetcher,
  staged: { dir: string | null; sha256: string | null } = { dir: null, sha256: null },
): Promise<string> {
  if (staged.dir) {
    if (staged.sha256 !== pin.sha256) {
      throw new Error(
        `the PAI tree on this machine (sha256 ${staged.sha256 ?? "unknown"}) is not the one the task names (${pin.sha256})`,
      );
    }
    return realpathSync(staged.dir);
  }
  const response = await fetcher("GET", "/w/pai");
  if (!response.ok) throw new Error(`PAI archive refused: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pin.sha256) {
    throw new Error(`PAI archive checksum mismatch: expected ${pin.sha256}, got ${sha256}`);
  }
  const dir = join(jobDir, "pai");
  mkdirSync(dir, { mode: 0o700 });
  const tar = Bun.spawnSync({
    cmd: ["tar", "-xzf", "-", "-C", dir, "--no-same-owner", "--no-same-permissions"],
    stdin: bytes,
    stdout: "ignore",
    stderr: "pipe",
  });
  if (tar.exitCode !== 0)
    throw new Error(`could not unpack the PAI archive: ${tar.stderr.toString().trim()}`);
  lockTree(dir);
  return realpathSync(dir);
}

/**
 * Makes a tree read-only: files 0444 (0555 if executable), folders 0555. Refuses anything but
 * plain files and folders.
 */
export function lockTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) lockTree(path);
    else if (entry.isFile()) chmodSync(path, lstatSync(path).mode & 0o111 ? 0o555 : 0o444);
    else throw new Error(`the PAI tree holds ${path}, which is not a plain file or folder`);
  }
  chmodSync(dir, 0o555);
}

/** Gives the owner write access to a tree's folders again, so it can be deleted. */
export function unlockTree(dir: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) unlockTree(join(dir, entry.name));
}
