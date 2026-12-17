// Builds the worker program into one file, which a control plane serves at `GET /w/bundle`.
import { createHash } from "node:crypto";
import { join } from "node:path";

export type RunnerBundle = { bytes: Uint8Array; sha256: string };

const RUNNER_ENTRY = join(import.meta.dir, "../worker/main.ts");

/**
 * Packs the worker program and everything it imports into one JavaScript file, in memory.
 * A cloud worker downloads this file and checks it against the checksum in its start-up
 * script, so the worker needs no access to the source repository.
 */
export async function buildRunnerBundle(entry = RUNNER_ENTRY): Promise<RunnerBundle> {
  const result = await Bun.build({ entrypoints: [entry], target: "bun" });
  const output = result.outputs[0];
  if (!result.success || !output) {
    throw new Error(`Could not build the worker program: ${result.logs.join("; ")}`);
  }
  const bytes = new Uint8Array(await output.arrayBuffer());
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}
