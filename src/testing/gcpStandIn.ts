// A stand-in for Google's token service and the Compute Engine API on this machine, for tests
// only. It checks the service account's signed token request (RS256, with the account's public
// key), answers insert (an operation, then its wait), delete and the aggregated list, and can be
// told to misbehave. The machines it "creates" run the real worker (machines.ts).
import { createVerify, randomBytes } from "node:crypto";
import {
  type CloudStandIn,
  type MachineOptions,
  machineHost,
  type StandInMachine,
} from "./machines";

type GcpFaults = {
  /** The next N inserts end with an operation error (quota, say); no machine is made. */
  createOpError: number;
};

export function startGcpStandIn(
  account: { clientEmail: string; publicKeyPem: string },
  project: string,
  options: MachineOptions & { pageSize?: number; tokenTtlSec?: number },
): CloudStandIn & {
  tokenUrl: string;
  gcpFault: GcpFaults;
  tokensIssued: () => number;
  calls: string[];
} {
  const host = machineHost(options);
  const { fault } = host;
  const gcpFault: GcpFaults = { createOpError: 0 };
  const tokens = new Set<string>();
  const ops = new Map<string, { error: string | null }>();
  const calls: string[] = [];
  let url = "";
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const failure = (status: number, message: string) =>
    json({ error: { code: status, message, errors: [{ message }] } }, status);
  const labelsOf = (m: StandInMachine) => m.request.labels as Record<string, string>;

  function tokenRequest(form: URLSearchParams): Response {
    if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer")
      return json({ error: "unsupported_grant_type" }, 400);
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
    if (!header || !claims || !signature) return json({ error: "invalid_grant" }, 400);
    const good = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(account.publicKeyPem, Buffer.from(signature, "base64url"));
    if (!good)
      return json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400);
    const h = JSON.parse(Buffer.from(header, "base64url").toString()) as { alg?: string };
    const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, unknown>;
    const now = Date.now() / 1000;
    if (
      h.alg !== "RS256" ||
      c.iss !== account.clientEmail ||
      c.aud !== `${url}/token` ||
      c.scope !== "https://www.googleapis.com/auth/compute" ||
      typeof c.exp !== "number" ||
      typeof c.iat !== "number" ||
      c.exp < now ||
      c.exp - c.iat > 3600
    ) {
      return json({ error: "invalid_grant", error_description: "Bad claims." }, 400);
    }
    const token = `ya29.standin-${randomBytes(24).toString("base64url")}`;
    tokens.add(token);
    return json({
      access_token: token,
      expires_in: options.tokenTtlSec ?? 3599,
      token_type: "Bearer",
    });
  }

  const operation = (zone: string, error: string | null, status = "RUNNING") => {
    const name = `operation-${Date.now()}-${randomBytes(4).toString("hex")}`;
    ops.set(name, { error });
    return { kind: "compute#operation", name, zone, status };
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const u = new URL(request.url);
      if (request.method === "POST" && u.pathname === "/token")
        return tokenRequest(new URLSearchParams(await request.text()));
      const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token || !tokens.has(token)) return failure(401, "Request had invalid authentication.");
      const prefix = `/compute/v1/projects/${project}`;
      if (!u.pathname.startsWith(`${prefix}/`)) return failure(403, "Wrong project.");
      const rest = u.pathname.slice(prefix.length);
      calls.push(`${request.method} ${rest.replace(/operation-[\w-]+/, "operation-*")}`);
      const route = (method: string, pattern: RegExp) =>
        request.method === method ? pattern.exec(rest) : null;

      const insert = route("POST", /^\/zones\/([\w-]+)\/instances$/);
      if (insert) {
        const m = insert;
        const zone = m[1] as string;
        const body = (await request.json()) as {
          name: string;
          labels: Record<string, string>;
          metadata: { items: Array<{ key: string; value: string }> };
          disks: Array<{ initializeParams?: { sourceImage?: string } }>;
        };
        if (!u.searchParams.get("requestId")) return failure(400, "requestId expected.");
        if (!/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/.test(body.name)) return failure(400, "Bad name.");
        for (const v of Object.values(body.labels ?? {}))
          if (!/^[a-z0-9_-]{0,63}$/.test(v)) return failure(400, `Bad label value ${v}.`);
        const id = `${zone}/${body.name}`;
        if (host.live().some((x) => x.id === id))
          return failure(409, `The resource '${body.name}' already exists`);
        if (gcpFault.createOpError > 0) {
          gcpFault.createOpError -= 1;
          return json(operation(zone, "ZONE_RESOURCE_POOL_EXHAUSTED"));
        }
        host.add({
          id,
          jobId: Object.entries(body.labels ?? {}).find(([k]) => k.endsWith("-job"))?.[1] ?? "",
          image: body.disks?.[0]?.initializeParams?.sourceImage ?? null,
          script: body.metadata?.items?.find((i) => i.key === "user-data")?.value ?? "",
          request: body,
        });
        if (fault.failAfterCreate > 0) {
          fault.failAfterCreate -= 1;
          return failure(500, "Internal error. Please try again.");
        }
        return json(operation(zone, null));
      }

      const wait = route("POST", /^\/zones\/([\w-]+)\/operations\/([\w-]+)\/wait$/);
      if (wait) {
        const m = wait;
        const op = ops.get(m[2] as string);
        if (!op) return failure(404, "No such operation.");
        return json({
          kind: "compute#operation",
          name: m[2],
          status: "DONE",
          ...(op.error
            ? {
                error: {
                  errors: [{ code: op.error, message: "The zone does not have enough resources." }],
                },
              }
            : {}),
        });
      }

      const remove = route("DELETE", /^\/zones\/([\w-]+)\/instances\/([\w-]+)$/);
      if (remove) {
        const m = remove;
        const id = `${m[1]}/${m[2]}`;
        const machine = host.live().find((x) => x.id === id);
        if (!machine) return failure(404, `The resource '${m[2]}' was not found`);
        if (fault.refuseDeletes > 0) {
          fault.refuseDeletes -= 1;
          return failure(503, "Backend error.");
        }
        host.remove(machine);
        return json(operation(m[1] as string, null));
      }

      if (request.method === "GET" && rest === "/aggregated/instances") {
        const size = Math.min(
          Number(u.searchParams.get("maxResults") ?? 500),
          options.pageSize ?? 500,
        );
        const start = Number(u.searchParams.get("pageToken") ?? 0);
        const page = host.live().slice(start, start + size);
        const items: Record<string, unknown> = {
          "zones/us-east1-b": { warning: { code: "NO_RESULTS_ON_PAGE", message: "none" } },
        };
        for (const x of page) {
          const [zone, name] = x.id.split("/") as [string, string];
          const key = `zones/${zone}`;
          if (!items[key]) items[key] = { instances: [] };
          const scope = items[key] as { instances: unknown[] };
          scope.instances.push({
            name,
            zone: `https://www.googleapis.com/compute/v1/projects/${project}/zones/${zone}`,
            status: "RUNNING",
            labels: labelsOf(x),
          });
        }
        const next = start + size < host.live().length ? String(start + size) : undefined;
        return json({ kind: "compute#instanceAggregatedList", items, nextPageToken: next });
      }

      return failure(404, "Not found.");
    },
  });
  url = `http://127.0.0.1:${server.port}`;

  return {
    url: `${url}/compute/v1`,
    tokenUrl: `${url}/token`,
    fault,
    gcpFault,
    machines: host.machines,
    live: host.live,
    output: host.output,
    enrollmentToken: host.enrollmentToken,
    tokensIssued: () => tokens.size,
    calls,
    async stop() {
      await host.stop();
      server.stop(true);
    },
  };
}
