// The worker: register with the single-use enrollment token, fetch the task, get the PAI tree
// (checked) when the job has PAI skills, stage the skills, run the agent, send every event
// (sequenced, retried), complete. The agent's model calls go to the control plane's proxy with
// a model token of their own (good for /w/llm only): no provider key is ever on a worker, and
// the session never holds the token this protocol uses.
// Its environment comes from the provisioner (local) or the start-up script (VM), never a job.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, Task, type WorkerEvent } from "../protocol";
import { redactDeep, redactText, registerSecret, registerSessionSecret } from "../redact";
import { type AgentResult, runClaude, stageSkills } from "./agent";
import { obtainPai, unlockTree } from "./pai";
import { runScript } from "./scriptAgent";

type Env = Record<string, string | undefined>;

export class WorkerApi {
  token: string | null = null;
  constructor(
    private readonly base: string,
    private readonly retries = 5,
  ) {}

  /** JSON request with retries on network errors and 5xx answers; 4xx answers are returned. */
  async call(method: string, path: string, body?: unknown, bearer = this.token): Promise<Response> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await Bun.sleep(Math.min(8000, 500 * 2 ** attempt));
      try {
        const response = await fetch(`${this.base}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status < 500) return response;
        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(
      `control plane unreachable for ${method} ${path}: ${lastError instanceof Error ? lastError.message : lastError}`,
    );
  }
}

/** Events in order; sent in batches until the server's ACK covers them. Also the heartbeat. */
export class EventQueue {
  seq = 0;
  acked = 0;
  private pending: WorkerEvent[] = [];
  private lastSent = 0;
  private sending: Promise<void> | null = null;
  /** Set when the server says the job has ended: the worker stops. */
  ended = false;

  constructor(
    private readonly api: WorkerApi,
    private readonly jobId: string,
    private readonly onEnded: () => void,
  ) {}

  push(type: string, data: Record<string, unknown>) {
    this.seq += 1;
    this.pending.push({
      seq: this.seq,
      type,
      at: new Date().toISOString(),
      data: redactDeep(data),
    });
  }

  flush(): Promise<void> {
    this.sending ??= this.send().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async send() {
    do {
      const batch = this.pending.slice(0, 100);
      if (batch.length === 0 && Date.now() - this.lastSent < 30_000) return;
      const response = await this.api.call("POST", `/w/jobs/${this.jobId}/events`, {
        events: batch,
      });
      this.lastSent = Date.now();
      if (response.status === 409) {
        this.ended = true;
        this.onEnded();
        return;
      }
      if (!response.ok) throw new Error(`events refused: HTTP ${response.status}`);
      const { ack } = (await response.json()) as { ack: number };
      this.acked = Math.max(this.acked, ack);
      this.pending = this.pending.filter((e) => e.seq > this.acked);
      if (batch.length === 0) return;
    } while (this.pending.length > 0);
  }

  /** Sends until everything is acknowledged, for up to `ms`. */
  async drain(ms = 60_000) {
    const until = Date.now() + ms;
    while (!this.ended && this.acked < this.seq && Date.now() < until) {
      await this.flush().catch(() => Bun.sleep(1000));
    }
  }
}

export function readEnv(env: Env) {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return {
    jobId: need("LAB_JOB_ID"),
    controlUrl: need("LAB_CONTROL_URL").replace(/\/+$/, ""),
    enrollmentToken: need("LAB_ENROLLMENT_TOKEN"),
    toolsBin: env.LAB_TOOLS_BIN ?? "/opt/tools/bin",
    claudeCodePath: env.LAB_CLAUDE_CODE_PATH || undefined,
    resolver: env.LAB_RESOLVER || null,
    workRoot: env.LAB_WORK_ROOT || tmpdir(),
    /** A VM's PAI tree, unpacked and checked by its start-up script; null: fetch it. */
    paiStaged: env.LAB_PAI_STAGED || null,
    paiStagedSha256: env.LAB_PAI_STAGED_SHA256 || null,
    /** Default: the image's /opt/wordlists. */
    wordlistsDir: env.LAB_WORDLISTS_DIR || undefined,
    /** Set: Claude Code's debug log goes to `<dir>/<jobId>.log` as the session runs. */
    claudeDebugDir: env.LAB_CLAUDE_DEBUG_DIR || null,
  };
}

export async function runWorker(env: Env): Promise<void> {
  const cfg = readEnv(env);
  registerSecret(cfg.enrollmentToken);
  const api = new WorkerApi(cfg.controlUrl);
  const reg = await api.call(
    "POST",
    "/w/register",
    { jobId: cfg.jobId, protocolVersion: PROTOCOL_VERSION },
    cfg.enrollmentToken,
  );
  if (!reg.ok) throw new Error(`registration refused: HTTP ${reg.status}`);
  const { token, modelToken } = (await reg.json()) as { token: string; modelToken: string };
  api.token = token;
  registerSecret(token);
  registerSecret(modelToken);

  const taskResponse = await api.call("GET", `/w/jobs/${cfg.jobId}/task`);
  if (!taskResponse.ok) throw new Error(`task refused: HTTP ${taskResponse.status}`);
  const task = Task.parse(await taskResponse.json());
  // Test-account credentials, if any, are secrets: blank them in everything this worker stores,
  // sends or logs, including inner token substrings, before the session can echo one.
  for (const value of Object.values(task.sessionEnv ?? {})) registerSessionSecret(value);

  const stop = new AbortController();
  const queue = new EventQueue(api, cfg.jobId, () =>
    stop.abort("the job ended on the control plane"),
  );
  const emit = (type: string, data: Record<string, unknown>) => queue.push(type, data);
  const ticker = setInterval(() => void queue.flush().catch(() => {}), 2000);
  // No runtimeSec: no time limit here (the control plane's watchdog is the backstop).
  const { runtimeSec } = task.limits;
  const deadline =
    runtimeSec === undefined
      ? undefined
      : setTimeout(() => stop.abort("runtime limit"), runtimeSec * 1000);

  const jobDir = mkdtempSync(join(cfg.workRoot, "lab-job-"));
  let result: AgentResult;
  try {
    emit("status", {
      message: "worker registered",
      agent: task.agent,
      skills: task.skills.map((s) => s.name),
      paiSkills: task.pai?.skills.length ?? 0,
    });
    const ctx = {
      task,
      toolsBin: cfg.toolsBin,
      workDir: join(jobDir, "tools"),
      resolver: cfg.resolver,
      emit,
      signal: stop.signal,
    };
    if (task.agent === "script") {
      result = await runScript(ctx);
    } else {
      let paiDir: string | null = null;
      if (task.pai) {
        paiDir = await obtainPai(task.pai, jobDir, (method, path) => api.call(method, path), {
          dir: cfg.paiStaged,
          sha256: cfg.paiStagedSha256,
        });
        emit("status", {
          message: "PAI tree ready",
          commit: task.pai.commit,
          sha256: task.pai.sha256,
          skills: task.pai.skills.length,
          staged: cfg.paiStaged !== null,
        });
      }
      const pluginDir = stageSkills(
        task.skills,
        jobDir,
        paiDir && task.pai ? { dir: paiDir, skills: task.pai.skills } : null,
      );
      let debugFile: string | undefined;
      if (cfg.claudeDebugDir) {
        mkdirSync(cfg.claudeDebugDir, { recursive: true, mode: 0o700 });
        debugFile = join(cfg.claudeDebugDir, `${cfg.jobId}.log`);
        emit("status", { message: "Claude Code debug log", path: debugFile });
      }
      result = await runClaude(
        { ...ctx, jobDir, pluginDir, paiDir, wordlistsDir: cfg.wordlistsDir },
        {
          apiKey: modelToken,
          baseUrl: `${cfg.controlUrl}/w/llm`,
          executable: cfg.claudeCodePath,
          debugFile,
        },
      );
    }
  } catch (error) {
    result = {
      costUsd: null,
      turns: null,
      summary: null,
      stopReason: null,
      error: redactText(error instanceof Error ? error.message : String(error)),
    };
    emit("error", { message: result.error });
  } finally {
    clearTimeout(deadline);
    unlockTree(join(jobDir, "pai"));
    rmSync(jobDir, { recursive: true, force: true });
  }
  emit("status", {
    message: "worker finished",
    stopReason: result.stopReason,
    costUsd: result.costUsd,
  });
  await queue.drain();
  clearInterval(ticker);
  if (queue.ended) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await api.call("POST", `/w/jobs/${cfg.jobId}/complete`, {
      outcome: result.error ? "failed" : "completed",
      lastSeq: queue.seq,
      costUsd: result.costUsd,
      turns: result.turns,
      summary: result.summary?.slice(0, 8000) ?? null,
      error: result.error?.slice(0, 2000) ?? null,
      stopReason: result.stopReason?.slice(0, 80) ?? null,
    });
    if (response.status !== 409) return;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    if (body.error !== "events_missing") return;
    await queue.drain(20_000);
  }
}

if (import.meta.main) {
  // Stopped from outside (a local worker's teardown): exit, which kills the session's processes.
  process.once("SIGTERM", () => process.exit(143));
  runWorker(process.env)
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(
        redactText(`worker failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      process.exit(1);
    });
}
