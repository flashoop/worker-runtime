// The script agent: one httpx run, with fixed flags and an empty environment, on in-scope
// targets only. (The model's own tool runs go through Bash.)
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../src/protocol";
import { httpxArgv, runScript, scriptTargets } from "../src/worker/scriptAgent";
import type { ToolContext } from "../src/worker/toolsMcp";
import { FAKE_TOOLS } from "./helpers";

const work = mkdtempSync(join(tmpdir(), "lab-tools-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const task: Task = {
  jobId: "job_aaaaaaaaaaaaaaaaaaaa",
  agent: "script",
  prompt: "Probe https://app.lab.test/login and https://evil.invalid/ please",
  allowedHosts: ["app.lab.test", "*.lab.test"],
  limits: { maxBudgetUsd: 1, maxTurns: 5, runtimeSec: 600 },
  skills: [],
  pai: null,
  userAgent: "worker-runtime-test",
  backend: "native",
  model: "claude-opus-5-5",
  price: null,
  effort: "medium",
  modelEnv: {},
};

function context(over: Partial<ToolContext> = {}, signal = new AbortController().signal) {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const ctx: ToolContext = {
    task,
    toolsBin: FAKE_TOOLS,
    workDir: join(work, crypto.randomUUID()),
    resolver: null,
    emit: (type, data) => events.push({ type, data }),
    signal,
    ...over,
  };
  return { ctx, events, of: (type: string) => events.filter((e) => e.type === type) };
}

describe("the script agent", () => {
  test("targets: in-scope URLs from the prompt, else the job's exact hosts", () => {
    expect(scriptTargets(task.prompt, task.allowedHosts)).toEqual(["https://app.lab.test/login"]);
    expect(scriptTargets("no urls", ["a.lab.test", "*.lab.test"])).toEqual(["https://a.lab.test/"]);
    expect(scriptTargets("http://evil.invalid/", ["*.lab.test"])).toEqual([]);
  });

  test("httpx runs on those targets only, its out-of-scope lines dropped, with no env", async () => {
    const { ctx, of } = context();
    const r = await runScript(ctx);
    expect(r.error).toBeNull();
    expect(r.summary).toContain("httpx ran on 1 target(s)");
    const run = of("tool_run")[0]?.data as Record<string, unknown>;
    expect(run).toMatchObject({
      tool: "httpx",
      targets: ["https://app.lab.test/login"],
      exitCode: 0,
    });
    // The fake prints the target, a 302 for it (kept), one line about another host and one
    // that is not JSON (both dropped).
    expect(run).toMatchObject({ kept: 2, dropped: 2 });
    const stderr = String(run.stderr);
    expect(stderr).toContain("-H User-Agent: worker-runtime-test");
    expect(stderr).toContain("env: HOME PATH");
    expect(String(of("tool_result")[0]?.data.text)).not.toContain("outside.invalid");
  });

  test("the resolver goes in as a flag when the worker has one", () => {
    expect(httpxArgv("ua", "127.0.0.53")).toEqual(expect.arrayContaining(["-r", "127.0.0.53"]));
    expect(httpxArgv("ua", null)).not.toContain("-r");
  });

  test("nothing in scope, or no httpx: nothing runs", async () => {
    const none = context({ task: { ...task, prompt: "x", allowedHosts: ["*.lab.test"] } });
    expect((await runScript(none.ctx)).summary).toContain("skipped");
    expect(none.of("tool_run")).toEqual([]);
    const missing = context({ toolsBin: work });
    expect((await runScript(missing.ctx)).error).toBe("httpx is not installed");
  });

  test("a cancelled job stops httpx", async () => {
    const stop = new AbortController();
    const { ctx } = context({ task: { ...task, prompt: "https://slow.lab.test/" } }, stop.signal);
    const started = Date.now();
    setTimeout(() => stop.abort("cancelled"), 300);
    const r = await runScript(ctx);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.stopReason).toBe("stopped");
  });
});
