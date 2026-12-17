// A minimal control plane for WorkerProtocol v1: one job at a time, the 8 worker endpoints and
// two operator routes. No database, DAG, UI or LLM gate. Workers run on a cloud VM (Vultr, AWS
// or GCP); the tests drive it with the test fixtures instead. Outside this repository, import from
// "@flashoop/worker-runtime/..." instead of the relative paths below.
//
//   OPERATOR_TOKEN=... PUBLIC_URL=https://cp.example.com ANTHROPIC_API_KEY=... \
//   VULTR_API_KEY=... VULTR_SNAPSHOT_ID=... bun run examples/minimal-server/server.ts
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  Complete,
  EventBatch,
  PROTOCOL_VERSION,
  type Task,
  type WorkerEvent,
} from "../../src/protocol";
import { buildRunnerBundle, type RunnerBundle } from "../../src/provision/bundle";
import { CLOUD_FACTORIES } from "../../src/provision/clouds";
import type { Provisioner } from "../../src/provision/index";
import { normalizePattern } from "../../src/scope";

export type MinimalConfig = {
  operatorToken: string;
  /** Where workers reach this server (https for cloud VMs). */
  publicUrl: string;
  provisioner: Provisioner;
  /** The Anthropic key /w/llm adds; workers only ever hold their model token. */
  anthropicKey: string;
  upstream?: string;
  model?: string;
  bundle?: () => Promise<RunnerBundle>;
};

type Job = {
  id: string;
  task: Task;
  enroll: string | null;
  token: string | null;
  modelToken: string | null;
  state: "provisioning" | "running" | "ended";
  outcome: string | null;
  reason: string | null;
  instanceId: string | null;
  events: Map<number, WorkerEvent>;
  ack: number;
  result: Complete | null;
  timer: ReturnType<typeof setTimeout> | null;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(24).toString("hex");
const same = (given: string | null, stored: string | null) =>
  !!given && !!stored && timingSafeEqual(Buffer.from(hash(given)), Buffer.from(stored));
const bearer = (r: Request) => r.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
const json = (body: unknown, status = 200) => Response.json(body, { status });

export function createMinimalServer(config: MinimalConfig) {
  let job: Job | null = null;
  let bundle: Promise<RunnerBundle> | null = null;
  const getBundle = () => {
    bundle ??= (config.bundle ?? buildRunnerBundle)();
    return bundle;
  };

  /** Every way a job ends goes through here, and its VM is destroyed. */
  async function finish(j: Job, outcome: string, reason: string | null) {
    if (j.state === "ended") return;
    j.state = "ended";
    j.outcome = outcome;
    j.reason = reason;
    // The worker token stays, so a late worker hears 409 job_ended; the others stop working.
    j.enroll = j.modelToken = null;
    if (j.timer) clearTimeout(j.timer);
    if (j.instanceId) await config.provisioner.destroy(j.instanceId).catch(() => {});
  }

  async function createJob(body: Record<string, unknown>): Promise<Response> {
    if (job && job.state !== "ended") return json({ error: "a job is running" }, 409);
    const hosts = Array.isArray(body.allowedHosts) ? body.allowedHosts.map(String) : [];
    const patterns = hosts.map((h) => normalizePattern(h));
    if (hosts.length === 0 || patterns.some((p) => !p) || typeof body.prompt !== "string")
      return json({ error: "need prompt and allowedHosts" }, 400);
    const id = `job_${randomBytes(10).toString("hex")}`;
    const enroll = secret();
    const lifetimeSec = 1800;
    const j: Job = {
      id,
      task: {
        jobId: id,
        agent: body.agent === "script" ? "script" : "claude",
        prompt: body.prompt,
        allowedHosts: patterns as string[],
        limits: { maxBudgetUsd: 1, maxTurns: 30, runtimeSec: lifetimeSec - 300 },
        skills: [],
        pai: null,
        userAgent: "worker-runtime-minimal",
        backend: "native",
        model: config.model ?? "claude-sonnet-5-5",
        price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        effort: "medium",
        modelEnv: {},
      },
      enroll: hash(enroll),
      token: null,
      modelToken: null,
      state: "provisioning",
      outcome: null,
      reason: null,
      instanceId: null,
      events: new Map(),
      ack: 0,
      result: null,
      timer: null,
    };
    job = j;
    j.timer = setTimeout(() => finish(j, "expired", "lifetime reached"), lifetimeSec * 1000);
    await getBundle();
    try {
      const vm = await config.provisioner.create({
        jobId: id,
        enrollmentToken: enroll,
        controlUrl: config.publicUrl,
        lifetimeSec,
        egressHosts: j.task.allowedHosts,
        paiSha256: null,
      });
      j.instanceId = vm.instanceId;
    } catch (error) {
      await finish(j, "failed", `provisioning failed: ${error}`);
    }
    return json({ id, state: j.state });
  }

  /** The job a worker token (or, for the start-up routes, enrollment token) belongs to. */
  const workerJob = (r: Request, id: string | null, kind: "token" | "enroll") => {
    if (!job || (id !== null && id !== job.id)) return null;
    return same(bearer(r), job[kind]) ? job : null;
  };

  async function fetch(r: Request): Promise<Response> {
    const url = new URL(r.url);
    const path = url.pathname;
    const m = /^\/w\/jobs\/([a-z0-9_]+)\/(task|events|complete|bootstrap-failure)$/.exec(path);
    const [jobId, action] = m ? [m[1] ?? "", m[2]] : [null, null];

    if (path === "/jobs" || path.startsWith("/jobs/")) {
      if (bearer(r) !== config.operatorToken) return json({ error: "unauthorized" }, 401);
      if (path === "/jobs" && r.method === "POST")
        return createJob((await r.json().catch(() => ({}))) as Record<string, unknown>);
      if (r.method === "GET" && job && path === `/jobs/${job.id}`) {
        const { id, state, outcome, reason, result, ack } = job;
        return json({ id, state, outcome, reason, result, events: ack });
      }
      return json({ error: "not_found" }, 404);
    }
    if (path === "/w/bundle") {
      if (!workerJob(r, null, "enroll")) return json({ error: "unauthorized" }, 401);
      return new Response((await getBundle()).bytes);
    }
    if (path === "/w/register" && r.method === "POST") {
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      const j = workerJob(r, String(body.jobId), "enroll");
      if (!j || j.state === "ended") return json({ error: "unauthorized" }, 401);
      if (body.protocolVersion !== PROTOCOL_VERSION) {
        await finish(j, "failed", "worker protocol mismatch");
        return json({ error: "protocol_mismatch", expected: PROTOCOL_VERSION }, 409);
      }
      const token = secret();
      const modelToken = secret();
      Object.assign(j, { enroll: null, token: hash(token), modelToken: hash(modelToken) });
      j.state = "running";
      return json({ token, modelToken });
    }
    if (path === "/w/pai") {
      if (!workerJob(r, null, "token")) return json({ error: "unauthorized" }, 401);
      return json({ error: "no_pai_skills" }, 403);
    }
    if (action === "bootstrap-failure" && r.method === "POST") {
      const j = workerJob(r, jobId, "enroll");
      if (!j) return json({ error: "unauthorized" }, 401);
      await finish(j, "failed", `start-up failed at line ${url.searchParams.get("line") ?? "?"}`);
      return json({ ok: true });
    }
    if (action) {
      const j = workerJob(r, jobId, "token");
      if (!j) return json({ error: "unauthorized" }, 401);
      if (j.state === "ended") return json({ error: "job_ended" }, 409);
      if (action === "task") return json(j.task);
      if (action === "events" && r.method === "POST") {
        const parsed = EventBatch.safeParse(await r.json().catch(() => null));
        if (!parsed.success) return json({ error: "invalid_events" }, 400);
        for (const e of parsed.data.events) if (!j.events.has(e.seq)) j.events.set(e.seq, e);
        while (j.events.has(j.ack + 1)) j.ack += 1;
        return json({ ack: j.ack });
      }
      if (action === "complete" && r.method === "POST") {
        const parsed = Complete.safeParse(await r.json().catch(() => null));
        if (!parsed.success) return json({ error: "invalid_complete" }, 400);
        if (j.ack < parsed.data.lastSeq) return json({ error: "events_missing" }, 409);
        j.result = parsed.data;
        await finish(j, parsed.data.outcome, parsed.data.error);
        return json({ ok: true });
      }
    }
    if (path.startsWith("/w/llm/") && r.method === "POST") {
      const given = r.headers.get("x-api-key") ?? bearer(r);
      if (!job || job.state === "ended" || !same(given, job.modelToken))
        return json({ type: "error", error: { type: "authentication_error" } }, 401);
      const headers = new Headers(r.headers);
      for (const h of ["authorization", "host", "content-length"]) headers.delete(h);
      headers.set("x-api-key", config.anthropicKey);
      const base = (config.upstream ?? "https://api.anthropic.com").replace(/\/+$/, "");
      const target = `${base}/${path.slice("/w/llm/".length)}${url.search}`;
      const up = await globalThis.fetch(target, { method: "POST", headers, body: await r.text() });
      return new Response(up.body, { status: up.status, headers: up.headers });
    }
    return json({ error: "not_found" }, 404);
  }

  return { fetch, job: () => job };
}

if (import.meta.main) {
  const env = process.env;
  const cloud = CLOUD_FACTORIES.find((f) => f.enabled(env));
  if (!cloud)
    throw new Error(
      "set a cloud (VULTR_API_KEY, AWS_AMI_ID or GCP_IMAGE): workers run only on cloud VMs",
    );
  let sha = "";
  const server = createMinimalServer({
    operatorToken: env.OPERATOR_TOKEN ?? "",
    publicUrl: env.PUBLIC_URL ?? "",
    anthropicKey: env.ANTHROPIC_API_KEY ?? "",
    provisioner: await cloud.create(env, { environment: "minimal", bundleSha256: () => sha }),
  });
  sha = (await buildRunnerBundle()).sha256;
  if ((env.OPERATOR_TOKEN ?? "").length < 24) throw new Error("OPERATOR_TOKEN: 24+ characters");
  Bun.serve({
    port: Number(env.PORT ?? 4200),
    hostname: env.HOST ?? "0.0.0.0",
    fetch: server.fetch,
  });
  console.log(`minimal control plane on :${env.PORT ?? 4200}, workers on ${cloud.label}`);
}
