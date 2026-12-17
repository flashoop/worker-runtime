// A stand-in for the EC2 Query API on this machine, for tests only. It checks each request's
// SigV4 signature, answers RunInstances, TerminateInstances and DescribeInstances in EC2's XML,
// and can be told to misbehave. The machines it "creates" run the real worker (machines.ts).
import { randomBytes } from "node:crypto";
import type { AwsCredentials } from "../provision/awsSign";
import { signAws } from "../provision/awsSign";
import {
  type CloudStandIn,
  type MachineOptions,
  machineHost,
  type StandInMachine,
} from "./machines";

const NS = 'xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"';
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const error = (status: number, code: string, message: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>${code}</Code><Message>${esc(message)}</Message></Error></Errors><RequestID>${randomBytes(8).toString("hex")}</RequestID></Response>`,
    { status, headers: { "content-type": "text/xml;charset=UTF-8" } },
  );
const ok = (body: string) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    headers: { "content-type": "text/xml;charset=UTF-8" },
  });

/** Tags of one resource type from RunInstances' TagSpecification.N.* parameters. */
function tagsFor(params: URLSearchParams, resourceType: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (let n = 1; params.has(`TagSpecification.${n}.ResourceType`); n++) {
    if (params.get(`TagSpecification.${n}.ResourceType`) !== resourceType) continue;
    for (let i = 1; params.has(`TagSpecification.${n}.Tag.${i}.Key`); i++) {
      tags[params.get(`TagSpecification.${n}.Tag.${i}.Key`) as string] =
        params.get(`TagSpecification.${n}.Tag.${i}.Value`) ?? "";
    }
  }
  return tags;
}

export function startAwsStandIn(
  credentials: AwsCredentials,
  region: string,
  options: MachineOptions & { pageSize?: number },
): CloudStandIn & { calls: string[] } {
  const host = machineHost(options);
  const { fault } = host;
  const calls: string[] = [];
  const tagsOf = (m: StandInMachine) => m.request.tags as Record<string, string>;

  function signatureProblem(request: Request, url: URL, body: string): string | null {
    const auth = request.headers.get("authorization") ?? "";
    const date = request.headers.get("x-amz-date") ?? "";
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/ec2\/aws4_request, /.exec(
      auth,
    );
    if (!m || !/^\d{8}T\d{6}Z$/.test(date)) return "malformed Authorization";
    if (m[1] !== credentials.accessKeyId) return "unknown access key";
    if (m[3] !== region) return "wrong region";
    const at = new Date(
      `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
    );
    if (Math.abs(Date.now() - at.getTime()) > 5 * 60_000) return "request time too skewed";
    const expected = signAws({
      method: request.method,
      url,
      headers: { "content-type": request.headers.get("content-type") ?? "" },
      body,
      region,
      service: "ec2",
      credentials,
      date: at,
    });
    return expected.headers.authorization === auth ? null : "signature mismatch";
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/") return error(404, "NotFound", "");
      const body = await request.text();
      const problem = signatureProblem(request, url, body);
      if (problem) return error(403, "SignatureDoesNotMatch", problem);
      const params = new URLSearchParams(body);
      const action = params.get("Action") ?? "";
      calls.push(action);
      if (params.get("Version") !== "2016-11-15")
        return error(400, "InvalidParameterValue", "Version");

      if (action === "RunInstances") {
        const token = params.get("ClientToken") ?? "";
        const same = host.machines.find((m) => token && m.request.ClientToken === token);
        if (same) {
          // EC2's idempotency: the same client token gives back the same machine.
          return ok(
            `<RunInstancesResponse ${NS}><instancesSet><item><instanceId>${same.id}</instanceId></item></instancesSet></RunInstancesResponse>`,
          );
        }
        const raw = Object.fromEntries(params);
        const tags = tagsFor(params, "instance");
        const machine = host.add({
          id: `i-${(host.machines.length + 1).toString(16).padStart(17, "0")}`,
          // The job tag is `<project>-job`, whatever the project.
          jobId: Object.entries(tags).find(([k]) => k.endsWith("-job"))?.[1] ?? "",
          image: params.get("ImageId"),
          script: Buffer.from(params.get("UserData") ?? "", "base64").toString(),
          request: { ...raw, tags, volumeTags: tagsFor(params, "volume") },
        });
        if (fault.failAfterCreate > 0) {
          fault.failAfterCreate -= 1;
          return error(500, "InternalError", "An internal error has occurred.");
        }
        return ok(
          `<RunInstancesResponse ${NS}><requestId>r</requestId><reservationId>r-1</reservationId><ownerId>123456789012</ownerId><groupSet/><instancesSet><item><instanceId>${machine.id}</instanceId><imageId>${esc(machine.image ?? "")}</imageId><instanceState><code>0</code><name>pending</name></instanceState></item></instancesSet></RunInstancesResponse>`,
        );
      }

      if (action === "TerminateInstances") {
        const id = params.get("InstanceId.1") ?? "";
        const machine = host.machines.find((m) => m.id === id);
        if (!machine)
          return error(400, "InvalidInstanceID.NotFound", `The instance ID '${id}' does not exist`);
        if (machine.deletedAt === null && fault.refuseDeletes > 0) {
          fault.refuseDeletes -= 1;
          return error(503, "RequestLimitExceeded", "Request limit exceeded.");
        }
        // A terminated machine stays known for a while; terminating it again is no error.
        if (machine.deletedAt === null) host.remove(machine);
        return ok(
          `<TerminateInstancesResponse ${NS}><instancesSet><item><instanceId>${id}</instanceId><currentState><code>32</code><name>shutting-down</name></currentState></item></instancesSet></TerminateInstancesResponse>`,
        );
      }

      if (action === "DescribeInstances") {
        const filters = new Map<string, string[]>();
        for (let n = 1; params.has(`Filter.${n}.Name`); n++) {
          const values: string[] = [];
          for (let i = 1; params.has(`Filter.${n}.Value.${i}`); i++)
            values.push(params.get(`Filter.${n}.Value.${i}`) as string);
          filters.set(params.get(`Filter.${n}.Name`) as string, values);
        }
        const matching = host
          .live()
          .filter((m) =>
            [...filters].every(([name, values]) =>
              name === "instance-state-name"
                ? values.includes("running")
                : name.startsWith("tag:")
                  ? values.includes(tagsOf(m)[name.slice(4)] ?? "\u0000")
                  : false,
            ),
          );
        const size = Math.min(Number(params.get("MaxResults") ?? 1000), options.pageSize ?? 1000);
        const start = Number(params.get("NextToken") ?? 0);
        const page = matching.slice(start, start + size);
        const next = start + size < matching.length ? `<nextToken>${start + size}</nextToken>` : "";
        const instances = page
          .map(
            (m) =>
              `<item><reservationId>r-${m.id}</reservationId><instancesSet><item><instanceId>${m.id}</instanceId><imageId>${esc(m.image ?? "")}</imageId><instanceState><code>16</code><name>running</name></instanceState><groupSet><item><groupId>sg-0</groupId></item></groupSet><tagSet>${Object.entries(
                tagsOf(m),
              )
                .map(([k, v]) => `<item><key>${esc(k)}</key><value>${esc(v)}</value></item>`)
                .join("")}</tagSet></item></instancesSet></item>`,
          )
          .join("");
        return ok(
          `<DescribeInstancesResponse ${NS}><requestId>r</requestId><reservationSet>${instances}</reservationSet>${next}</DescribeInstancesResponse>`,
        );
      }

      return error(400, "InvalidAction", `The action ${action} is not valid for this web service.`);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/`,
    fault,
    machines: host.machines,
    live: host.live,
    output: host.output,
    enrollmentToken: host.enrollmentToken,
    calls,
    async stop() {
      await host.stop();
      server.stop(true);
    },
  };
}
