// A model-free agent: one httpx run on the URLs in the prompt that are in scope, or else on the
// job's exact hosts. A smoke test for a worker and its image that costs nothing but the VM.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redactText } from "../redact";
import { hostAllowed } from "../scope";
import type { AgentResult } from "./agent";
import type { ToolContext } from "./toolsMcp";

/** httpx's output beyond this is not read (and httpx is stopped). */
const OUTPUT_CAP = 512 * 1024;
const TIMEOUT_SEC = 180;

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/** In-scope URLs from the prompt; without any, https://<host>/ for each exact host. */
export function scriptTargets(prompt: string, allowedHosts: readonly string[]): string[] {
  const urls = [...prompt.matchAll(/https?:\/\/[^\s"'<>]+/g)]
    .map((m) => m[0])
    .filter((u) => hostAllowed(hostOf(u), allowedHosts));
  const exact = allowedHosts.filter((h) => !h.startsWith("*.")).map((h) => `https://${h}/`);
  return [...new Set(urls.length ? urls : exact)].slice(0, 50);
}

/** Fixed flags: rate- and thread-capped, redirects reported but never followed, no update check. */
export function httpxArgv(userAgent: string, resolver: string | null): string[] {
  return [
    "-silent",
    "-json",
    "-nc",
    "-duc",
    "-rl",
    "5",
    "-t",
    "5",
    "-timeout",
    "10",
    "-retries",
    "0",
    "-sc",
    "-title",
    "-server",
    "-td",
    "-H",
    `User-Agent: ${userAgent}`,
    ...(resolver ? ["-r", resolver] : []),
  ];
}

async function readCapped(stream: ReadableStream<Uint8Array>, cap: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (done || !value) break;
    if (size + value.length > cap) {
      chunks.push(value.subarray(0, cap - size));
      cut = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), cut };
}

export async function runScript(ctx: ToolContext): Promise<AgentResult> {
  const result = (summary: string, error: string | null): AgentResult => ({
    costUsd: 0,
    turns: 0,
    summary: `script agent: ${summary}`,
    stopReason: ctx.signal.aborted ? "stopped" : "script finished",
    error,
  });
  const targets = scriptTargets(ctx.task.prompt, ctx.task.allowedHosts);
  if (targets.length === 0) return result("httpx skipped (no exact host or URL in scope)", null);
  const bin = join(ctx.toolsBin, "httpx");
  if (!existsSync(bin)) return result("httpx is not installed", "httpx is not installed");

  ctx.emit("tool_call", { tool: "httpx", input: { targets } });
  mkdirSync(ctx.workDir, { recursive: true });
  const timer = AbortSignal.timeout(TIMEOUT_SEC * 1000);
  const proc = Bun.spawn([bin, ...httpxArgv(ctx.task.userAgent, ctx.resolver)], {
    cwd: ctx.workDir,
    // Nothing inherited: no token is within the tool's reach.
    env: { PATH: `${ctx.toolsBin}:/usr/bin:/bin`, HOME: ctx.workDir },
    stdin: new Blob([`${targets.join("\n")}\n`]),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.any([timer, ctx.signal]),
  });
  const [out, err] = await Promise.all([
    readCapped(proc.stdout, OUTPUT_CAP),
    readCapped(proc.stderr, 64 * 1024),
  ]);
  if (out.cut) proc.kill("SIGKILL");
  const exitCode = await proc.exited;

  // Lines about hosts outside the job's scope (a redirect target, say) are not kept.
  const kept: string[] = [];
  let dropped = 0;
  for (const line of out.text.split("\n")) {
    if (!line.trim()) continue;
    let url = "";
    try {
      url = String((JSON.parse(line) as { url?: unknown }).url ?? "");
    } catch {
      // not a JSON line
    }
    if (url && hostAllowed(hostOf(url), ctx.task.allowedHosts)) kept.push(line);
    else dropped += 1;
  }
  const timedOut = timer.aborted;
  ctx.emit("tool_run", {
    tool: "httpx",
    targets,
    exitCode,
    timedOut,
    outputCut: out.cut,
    kept: kept.length,
    dropped,
    stderr: redactText(err.text.slice(-2000)),
  });
  const text = kept.join("\n");
  ctx.emit("tool_result", {
    tool: "httpx",
    isError: exitCode !== 0 && kept.length === 0,
    text: text.slice(0, 2048),
    cut: text.length > 2048,
  });
  return exitCode !== 0 && kept.length === 0
    ? result(`httpx failed (exit ${exitCode}${timedOut ? ", timed out" : ""})`, "httpx failed")
    : result(`httpx ran on ${targets.length} target(s), ${kept.length} result(s)`, null);
}
