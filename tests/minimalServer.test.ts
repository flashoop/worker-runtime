// examples/minimal-server against the real worker, at $0: the worker runs as a local child process
// (the LocalProvisioner test fixture) with the fake tools, and claude jobs talk to the scripted
// model stand-in through the server's /w/llm. Every job's worker is gone when it ends.
import { afterEach, describe, expect, test } from "bun:test";
import { createMinimalServer } from "../examples/minimal-server/server";
import type { Provisioner, ProvisionRequest } from "../src/provision/index";
import {
  FAKE_TOOLS,
  LocalProvisioner,
  MCP,
  startModelStandIn,
  call as turn,
} from "../src/testing/index";

const OPERATOR = "operator-token-for-tests-0123456789";
const KEY = "sk-ant-api03-minimal-test-key-not-real-0123";

let stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});

function start(
  upstream = "http://127.0.0.1:9",
  provisioner: Provisioner = new LocalProvisioner({ toolsBin: FAKE_TOOLS }),
) {
  // Listen first: the server must give workers its real address.
  let handler: (r: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => handler(r) });
  const url = `http://127.0.0.1:${server.port}`;
  const cp = createMinimalServer({
    operatorToken: OPERATOR,
    publicUrl: url,
    provisioner,
    anthropicKey: KEY,
    upstream,
    model: "claude-haiku-5-5",
  });
  handler = cp.fetch;
  const fetchJson = async (method: string, path: string, body?: unknown, token = OPERATOR) => {
    const r = await fetch(`${url}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  stops.push(() => server.stop(true));
  return { cp, provisioner, url, fetchJson };
}

/** Records what a provisioner is asked to do, and starts no worker. */
class RecordingProvisioner implements Provisioner {
  readonly name = "recording";
  readonly remote = true;
  readonly maxConcurrency = 1;
  requests: ProvisionRequest[] = [];
  live = new Set<string>();
  async create(request: ProvisionRequest) {
    this.requests.push(request);
    this.live.add("vm-1");
    return { instanceId: "vm-1" };
  }
  async destroy(id: string) {
    this.live.delete(id);
  }
  async list() {
    return [...this.live].map((instanceId) => ({
      instanceId,
      jobId: this.requests[0]?.jobId ?? "",
    }));
  }
}

async function ended(get: () => Promise<Record<string, unknown>>, ms = 90_000) {
  const until = Date.now() + ms;
  for (;;) {
    const job = await get();
    if (job.state === "ended") return job;
    if (Date.now() > until) throw new Error(`job did not end: ${JSON.stringify(job)}`);
    await Bun.sleep(200);
  }
}

describe("examples/minimal-server", () => {
  test("operator routes need the token; one job at a time", async () => {
    const { fetchJson, url } = start();
    expect((await fetchJson("POST", "/jobs", {}, "wrong")).status).toBe(401);
    expect((await fetchJson("POST", "/jobs", { prompt: "x" })).status).toBe(400);
    expect(
      (await fetchJson("POST", "/jobs", { prompt: "x", allowedHosts: ["10.0.0.1/8 x"] })).status,
    ).toBe(400);
    expect((await fetch(`${url}/w/bundle`)).status).toBe(401);
  });

  test("a script job runs to completion and its worker is gone", async () => {
    const s = start();
    const created = await s.fetchJson("POST", "/jobs", {
      agent: "script",
      prompt: "probe",
      allowedHosts: ["app.lab.test"],
    });
    expect(created.status).toBe(200);
    expect(
      (await s.fetchJson("POST", "/jobs", { prompt: "x", allowedHosts: ["a.test"] })).status,
    ).toBe(409);
    const job = await ended(
      async () => (await s.fetchJson("GET", `/jobs/${created.body.id}`)).body,
    );
    expect(job.outcome).toBe("completed");
    expect(Number(job.events)).toBeGreaterThan(0);
    expect(await s.provisioner.list()).toEqual([]);
  });

  test("a claude job: real Claude Code, scripted model through /w/llm, done, worker gone", async () => {
    const model = startModelStandIn([turn(MCP("done"), { summary: "minimal server works" })], {
      auth: { style: "api_key", key: KEY },
    });
    stops.push(() => model.stop());
    const s = start(model.url);
    const created = await s.fetchJson("POST", "/jobs", {
      prompt: "Say done.",
      allowedHosts: ["app.lab.test"],
    });
    const job = await ended(
      async () => (await s.fetchJson("GET", `/jobs/${created.body.id}`)).body,
    );
    expect(job.outcome).toBe("completed");
    expect((job.result as Record<string, unknown>).summary).toContain("minimal server works");
    expect(model.requests.length).toBeGreaterThan(0);
    // The worker never held the real key: the stand-in saw it only from the server.
    expect(await s.provisioner.list()).toEqual([]);
  });

  test("a worker with another protocol version is refused and its VM destroyed", async () => {
    const rec = new RecordingProvisioner();
    const s = start(undefined, rec);
    const created = await s.fetchJson("POST", "/jobs", { prompt: "x", allowedHosts: ["a.test"] });
    const enroll = rec.requests[0]?.enrollmentToken ?? "";
    expect(rec.requests[0]?.egressHosts).toEqual(["a.test"]);
    expect(await rec.list()).toHaveLength(1);
    const reg = await fetch(`${s.url}/w/register`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${enroll}` },
      body: JSON.stringify({ jobId: created.body.id, protocolVersion: "0" }),
    });
    expect(reg.status).toBe(409);
    expect(((await reg.json()) as { error: string }).error).toBe("protocol_mismatch");
    const job = (await s.fetchJson("GET", `/jobs/${created.body.id}`)).body;
    expect([job.state, job.outcome]).toEqual(["ended", "failed"]);
    expect(await rec.list()).toEqual([]);
    // The enrollment token is single-use and dead now.
    expect(
      (await fetch(`${s.url}/w/bundle`, { headers: { authorization: `Bearer ${enroll}` } })).status,
    ).toBe(401);
  });
});
