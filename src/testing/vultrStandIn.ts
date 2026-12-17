// A stand-in for the Vultr API on this machine, for tests only. It answers create, delete and
// list the way VultrClient expects, and can be told to misbehave; the machines it "creates" run
// the real worker (machines.ts).
import { type CloudStandIn, type MachineOptions, machineHost } from "./machines";

export type { Faults, StandInMachine } from "./machines";

export function startVultrStandIn(apiKey: string, options: MachineOptions): CloudStandIn {
  const host = machineHost(options);
  const { fault } = host;
  const tagsOf = (m: { request: Record<string, unknown> }) => m.request.tags as string[];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${apiKey}`) {
        return Response.json({ error: "Invalid API token." }, { status: 401 });
      }
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/v2/instances") {
        const body = (await request.json()) as {
          tags: string[];
          user_data: string;
          snapshot_id?: string;
        };
        // The job tag is `<project>-job:<id>`, whatever the project.
        const jobTag = body.tags.find((t) => /^[a-z0-9-]+-job:/.test(t)) ?? "";
        const machine = host.add({
          id: `vm-${host.machines.length + 1}`,
          jobId: jobTag.slice(jobTag.indexOf(":") + 1),
          image: body.snapshot_id ?? null,
          script: Buffer.from(body.user_data, "base64").toString(),
          request: body,
        });
        if (fault.failAfterCreate > 0) {
          fault.failAfterCreate -= 1;
          return Response.json({ error: "Internal error after create." }, { status: 500 });
        }
        return Response.json({ instance: { id: machine.id } }, { status: 202 });
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/v2/instances/")) {
        const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        const machine = host.live().find((m) => m.id === id);
        if (!machine) return new Response(null, { status: 404 });
        if (fault.refuseDeletes > 0) {
          fault.refuseDeletes -= 1;
          return Response.json({ error: "Unable to destroy server." }, { status: 500 });
        }
        host.remove(machine);
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET" && url.pathname === "/v2/instances") {
        const tag = url.searchParams.get("tag") ?? "";
        return Response.json({
          instances: host
            .live()
            .filter((m) => !tag || tagsOf(m).includes(tag))
            .map((m) => ({ id: m.id, label: `worker-${m.jobId}`, tags: tagsOf(m) })),
          meta: { links: { next: "" } },
        });
      }
      return Response.json({ error: "Not found." }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/v2`,
    fault,
    machines: host.machines,
    live: host.live,
    output: host.output,
    enrollmentToken: host.enrollmentToken,
    async stop() {
      await host.stop();
      server.stop(true);
    },
  };
}
