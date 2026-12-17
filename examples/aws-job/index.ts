// End-to-end AWS EC2 job example for @flashoop/worker-runtime.
//
// Starts a WorkerProtocol v1 control plane backed by AwsProvisioner (one EC2 VM per job),
// optionally submits a job immediately when TARGET_HOST is set, and polls until completion.
//
// Outside this repository, replace relative imports with:
//   import { buildRunnerBundle } from "@flashoop/worker-runtime/bundle";
//   import { AwsClient, AwsProvisioner } from "@flashoop/worker-runtime/clouds";
//
// Prerequisites:
//   1. Build the AWS AMI once with Packer:
//        packer init image
//        packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image
//   2. Ensure PUBLIC_URL is an HTTPS endpoint reachable from the EC2 worker VM.
//
// Usage:
//   OPERATOR_TOKEN=<24+ char secret> \
//   PUBLIC_URL=https://cp.example.com \
//   ANTHROPIC_API_KEY=sk-ant-... \
//   AWS_ACCESS_KEY_ID=AKIA... \
//   AWS_SECRET_ACCESS_KEY=... \
//   AWS_REGION=us-east-1 \
//   AWS_AMI_ID=ami-0123456789abcdef0 \
//   AWS_SUBNET_ID=subnet-0123456789abcdef0 \
//   AWS_SECURITY_GROUP_ID=sg-0123456789abcdef0 \
//   TARGET_HOST=example.com \
//   bun run examples/aws-job/index.ts

import { buildRunnerBundle } from "../../src/provision/bundle";
import { AwsClient, AwsProvisioner } from "../../src/provision/clouds";
import { createMinimalServer } from "../minimal-server/server";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const operatorToken = requireEnv("OPERATOR_TOKEN");
if (operatorToken.length < 24) {
  throw new Error("OPERATOR_TOKEN must be at least 24 characters.");
}

const publicUrl = requireEnv("PUBLIC_URL");
const anthropicKey = requireEnv("ANTHROPIC_API_KEY");
const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";
const port = Number(process.env.PORT ?? 4200);
const host = process.env.HOST ?? "0.0.0.0";

// 1. Build the single-file worker bundle and compute its sha256.
//    The EC2 cloud-init script verifies this checksum before executing the worker.
const bundle = await buildRunnerBundle();

// 2. Configure the AWS EC2 client (SigV4) and AwsProvisioner.
const awsClient = new AwsClient(
  {
    accessKeyId: requireEnv("AWS_ACCESS_KEY_ID"),
    secretAccessKey: requireEnv("AWS_SECRET_ACCESS_KEY"),
    sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
  },
  region,
);

const provisioner = new AwsProvisioner(awsClient, {
  project: process.env.PROJECT_NAME ?? "worker-runtime",
  environment: process.env.WORKER_ENV ?? "aws-example",
  bundleSha256: () => bundle.sha256,
  amiId: requireEnv("AWS_AMI_ID"),
  instanceType: process.env.AWS_INSTANCE_TYPE ?? "t3.small",
  subnetId: requireEnv("AWS_SUBNET_ID"),
  securityGroupId: requireEnv("AWS_SECURITY_GROUP_ID"),
  rootDevice: process.env.AWS_ROOT_DEVICE || undefined,
});

// 3. Start the WorkerProtocol v1 control plane.
const controlPlane = createMinimalServer({
  operatorToken,
  publicUrl,
  anthropicKey,
  provisioner,
  bundle: async () => bundle,
});

const httpServer = Bun.serve({
  port,
  hostname: host,
  fetch: controlPlane.fetch,
});

console.log(`AWS control plane listening on http://${host}:${httpServer.port} (region=${region})`);

// Sweep any live VMs belonging to this environment on shutdown.
async function shutdown(signal: string) {
  console.log(`\nReceived ${signal}; sweeping worker VMs...`);
  const orphans = await provisioner.list().catch(() => []);
  await Promise.all(orphans.map((vm) => provisioner.destroy(vm.instanceId).catch(() => {})));
  httpServer.stop(true);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// 4. Optional: if TARGET_HOST is provided, submit a job immediately and wait for completion.
const targetHost = process.env.TARGET_HOST?.trim();
if (!targetHost) {
  console.log(
    [
      "Control plane is ready. Submit a job with:",
      `  curl -X POST http://127.0.0.1:${httpServer.port}/jobs \\`,
      `    -H "Authorization: Bearer $OPERATOR_TOKEN" \\`,
      `    -H "Content-Type: application/json" \\`,
      `    -d '{"agent":"claude","allowedHosts":["example.com"],"prompt":"Check HTTP headers on https://example.com and record evidence."}'`,
    ].join("\n"),
  );
} else {
  const localBase = `http://127.0.0.1:${httpServer.port}`;
  const agent = process.env.JOB_AGENT === "script" ? "script" : "claude";
  const prompt =
    process.env.JOB_PROMPT ??
    `Inspect https://${targetHost} within the authorized scope, summarize key findings, and call done.`;

  const createRes = await fetch(`${localBase}/jobs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ agent, allowedHosts: [targetHost], prompt }),
  });
  const created = (await createRes.json()) as { id?: string; state?: string; error?: string };
  if (!createRes.ok || !created.id) {
    throw new Error(`Failed to create job (${createRes.status}): ${JSON.stringify(created)}`);
  }
  console.log(`Submitted job ${created.id} (state=${created.state}, agent=${agent})`);

  // Poll until the worker finishes and the EC2 VM is terminated.
  while (true) {
    await Bun.sleep(5_000);
    const statusRes = await fetch(`${localBase}/jobs/${created.id}`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    const status = (await statusRes.json()) as {
      id: string;
      state: string;
      outcome: string | null;
      reason: string | null;
      events: number;
      result: unknown;
    };
    console.log(
      `[${new Date().toISOString()}] job=${status.id} state=${status.state} events=${status.events}`,
    );
    if (status.state === "ended") {
      console.log("Final result:", JSON.stringify(status, null, 2));
      httpServer.stop(true);
      break;
    }
  }
}
