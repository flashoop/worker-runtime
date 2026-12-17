# worker-runtime

**English** | [简体中文](README.zh-CN.md)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Runtime: Bun >= 1.4.4](https://img.shields.io/badge/Bun-%3E%3D1.4.4-f9f1e1.svg)](https://bun.sh)

An open-source, ephemeral, sandboxed cloud worker runtime for **authorized** security agents.

With `worker-runtime`, you can integrate one-VM-per-job cloud execution into any control plane or orchestration tool: create a fresh cloud VM (AWS, Vultr, or GCP) per job, verify and boot a single-file worker bundle, run an isolated Claude Code session (or a deterministic `script` smoke test) strictly inside an authorized host scope, stream numbered idempotent events back to your control plane, and destroy the VM when the job ends.

---

## Table of Contents

- [Core Capabilities](#core-capabilities)
- [Supported Cloud Providers](#supported-cloud-providers)
- [Installation & Exports](#installation--exports)
- [Quick Start: Run a Job on AWS](#quick-start-run-a-job-on-aws)
- [WorkerProtocol v1](#workerprotocol-v1)
- [Building the Worker Image](#building-the-worker-image)
- [Repository Structure & File Reference](#repository-structure--file-reference)
- [Development & Contributing](#development--contributing)
- [Authorized Use & License](#authorized-use--license)

---

## Core Capabilities

- **WorkerProtocol v1 (`src/protocol.ts`)**: Strongly-typed Zod schemas for tasks, sequenced event batches, and job completion across 8 worker HTTP endpoints, with a protocol version handshake at registration.
- **Sandboxed Worker (`src/worker/`)**: Runs a clean-slate Claude Code session (no host settings, user skills, or external MCP configs), enforces path and tool boundaries via `PreToolUse` hooks, exposes an in-process MCP server with only `evidence` and `done`, and redacts secrets before anything is stored or sent.
- **Cloud Provisioners (`src/provision/`)**: Zero-SDK, dependency-minimal provisioners for **AWS EC2**, **Vultr**, and **GCP Compute Engine**. Each job gets a dedicated VM with an egress allowlist firewall, cloud-init sha256 bundle verification, a provider-side power-off backstop, and resource tags for orphan sweeping.
- **Reproducible Worker Image (`image/`)**: A single `build.sh` and Packer template (`worker-runtime.pkr.hcl`) for building AWS AMIs, Vultr snapshots, and GCP images with every tool pinned by version and sha256.
- **Zero-Cost Offline Test Harness (`src/testing/`)**: Preloaded network guard (`noRealNet.ts`), cloud API stand-ins, scripted Anthropic Messages API stand-in, and fake CLI tools so contributors can run the full test suite locally at `$0`.

---

## Supported Cloud Providers

Real jobs run **only on cloud VMs: AWS, Vultr, or GCP.**

There is no supported local execution mode for real jobs. `LocalProvisioner` exists solely as an offline `$0` test fixture exported from `@flashoop/worker-runtime/testing`; it has no VM isolation, firewall, or egress allowlist and must never be used to run real jobs.

---

## Installation & Exports

Requires [Bun](https://bun.sh) `1.4.4+`.

```bash
bun add github:flashoop/worker-runtime#v0.1.0
```

| Subpath Import | Exports & Purpose |
| :--- | :--- |
| `@flashoop/worker-runtime/protocol` | `Task`, `WorkerEvent`, `EventBatch`, `Complete`, `PROTOCOL_VERSION` |
| `@flashoop/worker-runtime/provision` | `Provisioner`, `ProvisionRequest`, `WorkerInstance`, `CloudFactory`, `CloudCommon`, `cloudTags`, `workerUserData` |
| `@flashoop/worker-runtime/clouds` | `AwsClient`, `AwsProvisioner`, `awsFactory`, `VultrClient`, `VultrProvisioner`, `vultrFactory`, `GcpClient`, `GcpProvisioner`, `gcpFactory`, `CLOUD_FACTORIES` |
| `@flashoop/worker-runtime/bundle` | `buildRunnerBundle()` — compiles the worker into a single JS file with its `sha256` |
| `@flashoop/worker-runtime/cloud-init` | `renderUserData()` — generates the VM first-boot hardening & bootstrap script |
| `@flashoop/worker-runtime/image` | `WORKER_IMAGE` — pinned image version, tool versions, and sha256 checksums |
| `@flashoop/worker-runtime/redact` | `registerSecret()`, `registerSessionSecret()`, `redactText()`, `redactDeep()` |
| `@flashoop/worker-runtime/scope` | `normalizePattern()`, `hostAllowed()`, `isInternalAddress()` |
| `@flashoop/worker-runtime/testing` | Test fixtures only: cloud/model stand-ins, `FAKE_TOOLS`, `LocalProvisioner` |

> **Tip:** Set `CloudCommon.project` (default: `"worker-runtime"`) to tag VMs with your own project name. Keep it consistent once VMs are running, as orphan sweeps discover instances by this tag.

---

## Quick Start: Run a Job on AWS

You can embed `worker-runtime` directly in your own TypeScript/Bun control plane or run the ready-to-use AWS example in [`examples/aws-job/index.ts`](examples/aws-job/index.ts).

### Step 1: Build the AWS Worker AMI (one-time)

Use Packer to build the worker AMI in your target AWS region (supported regions: `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `ap-southeast-1`):

```bash
packer init image
packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image
```

Save the resulting AMI ID (`ami-...`), along with a VPC subnet ID (`subnet-...` with internet egress) and a security group ID (`sg-...` with **no inbound rules**).

### Step 2: Programmatic AWS Job Execution Example

Below is a minimal, self-contained example showing how to bundle the worker, configure `AwsClient` + `AwsProvisioner`, start a `WorkerProtocol v1` control plane, and dispatch an authorized job on an ephemeral EC2 VM.

Full runnable script: [`examples/aws-job/index.ts`](examples/aws-job/index.ts).

```ts
import { buildRunnerBundle } from "@flashoop/worker-runtime/bundle";
import { AwsClient, AwsProvisioner } from "@flashoop/worker-runtime/clouds";
// Or implement the 8 WorkerProtocol v1 endpoints in your own HTTP server:
import { createMinimalServer } from "./examples/minimal-server/server";

// 1. Build the single-file worker bundle; EC2 cloud-init verifies its sha256 at boot.
const bundle = await buildRunnerBundle();

// 2. Create the AWS EC2 client (SigV4) and AwsProvisioner.
const awsClient = new AwsClient(
  {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
  },
  process.env.AWS_REGION ?? "us-east-1",
);

const provisioner = new AwsProvisioner(awsClient, {
  project: "my-security-lab",
  environment: "dev",
  bundleSha256: () => bundle.sha256,
  amiId: process.env.AWS_AMI_ID!, // e.g. ami-0123456789abcdef0
  instanceType: process.env.AWS_INSTANCE_TYPE ?? "t3.small", // t3.small | t3a.small | t3.medium | t3a.medium
  subnetId: process.env.AWS_SUBNET_ID!, // public egress subnet
  securityGroupId: process.env.AWS_SECURITY_GROUP_ID!, // no inbound rules
});

// 3. Start the WorkerProtocol v1 control plane (must be reachable over HTTPS at PUBLIC_URL).
const controlPlane = createMinimalServer({
  operatorToken: process.env.OPERATOR_TOKEN!, // 24+ characters
  publicUrl: process.env.PUBLIC_URL!, // e.g. https://cp.example.com
  anthropicKey: process.env.ANTHROPIC_API_KEY!,
  provisioner,
  bundle: async () => bundle,
});

const server = Bun.serve({ port: 4200, hostname: "0.0.0.0", fetch: controlPlane.fetch });

// 4. Submit a job to the control plane.
const res = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${process.env.OPERATOR_TOKEN}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({
    agent: "claude", // or "script" for a model-free httpx smoke test
    allowedHosts: ["example.com"],
    prompt: "Inspect HTTP response headers on https://example.com, record evidence, and call done.",
  }),
});
const { id } = (await res.json()) as { id: string };
console.log("Started AWS job:", id);
```

### Step 3: Run the Included AWS Example Directly

```bash
OPERATOR_TOKEN="replace-with-a-24-plus-char-secret" \
PUBLIC_URL="https://cp.example.com" \
ANTHROPIC_API_KEY="sk-ant-..." \
AWS_ACCESS_KEY_ID="AKIA..." \
AWS_SECRET_ACCESS_KEY="..." \
AWS_REGION="us-east-1" \
AWS_AMI_ID="ami-0123456789abcdef0" \
AWS_SUBNET_ID="subnet-0123456789abcdef0" \
AWS_SECURITY_GROUP_ID="sg-0123456789abcdef0" \
TARGET_HOST="example.com" \
bun run examples/aws-job/index.ts
```

When `TARGET_HOST` is set, the script automatically submits a job, polls `GET /jobs/:id` until completion, prints the final result, and terminates the EC2 instance. Omit `TARGET_HOST` to keep the server running and submit jobs manually via `curl`.

---

## WorkerProtocol v1

Every control plane exposes these 8 worker endpoints (all JSON unless noted):

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /w/bundle` | Enrollment token | Downloads the single-file JS worker bundle (VM verifies `sha256` before running) |
| `POST /w/register` | Enrollment token | `{ jobId, protocolVersion: "1" }` → `{ token, modelToken }`; mismatched versions receive `409 protocol_mismatch` |
| `GET /w/jobs/:id/task` | Job token | Fetches the signed-in job's `Task` definition |
| `GET /w/pai` | Job token | Downloads the optional gzip tar skill archive (verified against the task's `sha256`) |
| `POST /w/jobs/:id/events` | Job token | Reports sequenced, idempotent events (also acts as heartbeat); returns `{ ack }` |
| `POST /w/jobs/:id/complete` | Job token | Reports final outcome; returns `409 events_missing` until all events up to `lastSeq` are acknowledged |
| `POST /w/jobs/:id/bootstrap-failure` | Enrollment token | Uploads VM bootstrap failure diagnostics if start-up fails before registration |
| `POST /w/llm/*` | Model token | LLM proxy endpoint: the control plane injects the real provider API key upstream |

**Security invariant:** A worker VM never holds a cloud or LLM provider API key. The Claude Code session's `ANTHROPIC_API_KEY` is a short-lived `modelToken` valid only on `/w/llm/*`, and the protocol `token` never enters the agent's environment.

---

## Building the Worker Image

`image/worker-runtime.pkr.hcl` builds cloud images with Packer on your own cloud account (each build creates one temporary VM and bills image storage):

```bash
packer init image

# AWS AMI (set AWS_AMI_ID)
packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image

# Vultr Snapshot (set VULTR_SNAPSHOT_ID)
export VULTR_API_KEY=...
packer build -only='vultr.worker' image

# GCP Image (set GCP_IMAGE)
packer build -only='googlecompute.worker' -var gcp_project=<your-gcp-project> image
```

To verify `image/build.sh` locally without a cloud account, build and check the OCI container:

```bash
podman build -f image/Containerfile -t worker-runtime:4 image/
podman run --rm worker-runtime:4 verify-env.sh
```

`src/image.ts` and `image/build.sh` must pin identical versions and sha256 checksums, and Claude Code must match the Agent SDK version in `bun.lock` (enforced by tests).

---

## Repository Structure & File Reference

Every source, image, example, and test file in this repository and its responsibility:

### Core Library (`src/`)

| File | Functionality |
| :--- | :--- |
| [`src/protocol.ts`](src/protocol.ts) | Defines WorkerProtocol v1 Zod schemas (`Task`, `WorkerEvent`, `EventBatch`, `Complete`) and `PROTOCOL_VERSION`. |
| [`src/image.ts`](src/image.ts) | Canonical `WORKER_IMAGE` manifest: image version, pinned Bun/Claude Code/CLI tool versions, wordlists, and sha256 checksums verified at VM boot. |
| [`src/redact.ts`](src/redact.ts) | Secret redaction engine (`registerSecret`, `registerSessionSecret`, `redactText`, `redactDeep`) that blanks tokens, headers, and cookies before logging or transmission. |
| [`src/scope.ts`](src/scope.ts) | Target scope validation (`normalizePattern`, `hostAllowed`, `isInternalAddress`) to restrict jobs to authorized public hosts and block private/internal IP ranges. |

### Cloud Provisioners (`src/provision/`)

| File | Functionality |
| :--- | :--- |
| [`src/provision/index.ts`](src/provision/index.ts) | Public package entry for `@flashoop/worker-runtime/provision`, re-exporting cloud-only provisioner interfaces and helpers. |
| [`src/provision/provision.ts`](src/provision/provision.ts) | Core `Provisioner` interface (`create`, `destroy`, `list`), `ProvisionRequest`, and `WorkerInstance` types. |
| [`src/provision/cloud.ts`](src/provision/cloud.ts) | Shared cloud VM utilities: project/environment/job tagging (`cloudTags`), VM naming (`machineName`), environment validation, and `workerUserData` assembly. |
| [`src/provision/clouds.ts`](src/provision/clouds.ts) | Public package entry for `@flashoop/worker-runtime/clouds`, exporting AWS, Vultr, and GCP clients/provisioners and `CLOUD_FACTORIES`. |
| [`src/provision/aws.ts`](src/provision/aws.ts) | AWS EC2 Query API client (`AwsClient`), `AwsProvisioner`, `awsFactory`, allowed regions/instance types, IMDSv2 hardening, and tag-based orphan listing. |
| [`src/provision/awsSign.ts`](src/provision/awsSign.ts) | Zero-dependency AWS Signature Version 4 (SigV4) request signer for EC2 API calls. |
| [`src/provision/xml.ts`](src/provision/xml.ts) | Strict, lightweight XML parser used to decode EC2 Query API responses and errors. |
| [`src/provision/vultr.ts`](src/provision/vultr.ts) | Vultr REST API client (`VultrClient`), `VultrProvisioner`, and `vultrFactory` for snapshot-based VM provisioning. |
| [`src/provision/gcp.ts`](src/provision/gcp.ts) | Google Compute Engine REST client (`GcpClient`), RS256 service-account JWT OAuth token minting (`parseServiceAccount`), `GcpProvisioner`, and `gcpFactory`. |
| [`src/provision/cloudInit.ts`](src/provision/cloudInit.ts) | Generates the root first-boot cloud-init script: verifies image pins, enforces egress allowlist firewall rules, downloads & sha256-verifies the worker bundle/PAI archive, sets power-off backstop, and starts the unprivileged worker. |
| [`src/provision/bundle.ts`](src/provision/bundle.ts) | Bundles `src/worker/main.ts` into a single-file JS executable (`buildRunnerBundle`) and computes its `sha256` for `GET /w/bundle`. |

### Worker Runtime (`src/worker/`)

| File | Functionality |
| :--- | :--- |
| [`src/worker/main.ts`](src/worker/main.ts) | Worker entrypoint: registers with enrollment token, fetches `Task` and optional PAI skills, runs the selected agent (`claude` or `script`), batches/retries sequenced events, and posts completion. |
| [`src/worker/agent.ts`](src/worker/agent.ts) | Runs an isolated Claude Code session via `@anthropic-ai/claude-agent-sdk` with a clean environment, staged skills, `PreToolUse` hook enforcement, and `Replay` cost/turn budget tracking. |
| [`src/worker/hooks.ts`](src/worker/hooks.ts) | `PreToolUse` security policy (`hookPolicy`, `decide`): restricts file tools to job directories, restricts skills to job-staged skills, validates MCP tool fields, and denies unauthorized tools. |
| [`src/worker/toolsMcp.ts`](src/worker/toolsMcp.ts) | In-process MCP server (`"lab"`) exposing only `evidence` (structured redacted findings) and `done` (explicit completion signal) to the Claude Code session. |
| [`src/worker/pai.ts`](src/worker/pai.ts) | Downloads, sha256-verifies, unpacks read-only, and validates the job's PAI skill archive (`GET /w/pai`). |
| [`src/worker/scriptAgent.ts`](src/worker/scriptAgent.ts) | Model-free `script` agent that executes `httpx` with fixed flags and an empty environment against in-scope targets for low-cost VM/image smoke testing. |

### Worker Image (`image/`)

| File | Functionality |
| :--- | :--- |
| [`image/build.sh`](image/build.sh) | Unified image build script (`TARGET_ENV=vm` or `container`) that installs pinned Bun, Claude Code, security CLI tools, wordlists, and VM hardening. |
| [`image/worker-runtime.pkr.hcl`](image/worker-runtime.pkr.hcl) | Packer HCL2 template to build AWS AMIs, Vultr snapshots, and GCP images from Ubuntu 24.04 using `build.sh`. |
| [`image/Containerfile`](image/Containerfile) | OCI container definition running `build.sh` with `TARGET_ENV=container` for local image reproduction without a cloud account. |
| [`image/verify-env.sh`](image/verify-env.sh) | Post-build verification script run as the unprivileged worker user to validate architecture, tool versions/sha256s, wordlists, and nuclei templates. |

### Examples (`examples/`)

| File | Functionality |
| :--- | :--- |
| [`examples/minimal-server/server.ts`](examples/minimal-server/server.ts) | ~240-line reference `WorkerProtocol v1` control plane implementing all 8 worker endpoints, `/jobs` operator API, LLM proxy, and automatic VM cleanup on completion. |
| [`examples/aws-job/index.ts`](examples/aws-job/index.ts) | Runnable AWS EC2 example demonstrating `AwsClient`, `AwsProvisioner`, `buildRunnerBundle`, control plane startup, job submission, polling, and orphan cleanup. |

### Offline Test Fixtures (`src/testing/`) & Tests (`tests/`)

| File | Functionality |
| :--- | :--- |
| [`src/testing/index.ts`](src/testing/index.ts) | Public entry for `@flashoop/worker-runtime/testing` (offline `$0` test fixtures only). |
| [`src/testing/noRealNet.ts`](src/testing/noRealNet.ts) | Preloaded `fetch` guard (via `bunfig.toml`) that blocks and records any attempt to contact real AWS, Vultr, GCP, or Anthropic endpoints during tests. |
| [`src/testing/awsStandIn.ts`](src/testing/awsStandIn.ts) | Local EC2 Query API mock server with real SigV4 verification, XML responses, and fault injection. |
| [`src/testing/vultrStandIn.ts`](src/testing/vultrStandIn.ts) | Local Vultr API mock server with fault injection. |
| [`src/testing/gcpStandIn.ts`](src/testing/gcpStandIn.ts) | Local Google OAuth + Compute Engine API mock server with RS256 JWT verification and fault injection. |
| [`src/testing/clouds.ts`](src/testing/clouds.ts) | Aggregates all three cloud stand-ins and wires them to the real provisioners for cross-cloud test suites. |
| [`src/testing/machines.ts`](src/testing/machines.ts) | Simulates cloud VM boot inside stand-ins: downloads/verifies the real worker bundle and PAI archive and executes the worker locally with `FAKE_TOOLS`. |
| [`src/testing/localProvisioner.ts`](src/testing/localProvisioner.ts) | Child-process `Provisioner` **test fixture only** for offline `$0` tests (never exported from main entry points). |
| [`src/testing/modelStandIn.ts`](src/testing/modelStandIn.ts) | Local Anthropic Messages API streaming mock driven by deterministic test scripts. |
| [`src/testing/skillTree.ts`](src/testing/skillTree.ts) | Generates deterministic gzipped tar skill archives for testing `GET /w/pai` delivery. |
| [`src/testing/fakeTools/`](src/testing/fakeTools/) | Offline bash stand-ins for `httpx`, `katana`, and `subfinder` that emit canned output without network calls. |
| [`tests/aws.test.ts`](tests/aws.test.ts) | Tests AWS SigV4 signing vectors, XML parsing, `AwsClient`, and `AwsProvisioner` against `awsStandIn`. |
| [`tests/gcp.test.ts`](tests/gcp.test.ts) | Tests GCP RS256 service-account JWTs, `GcpClient`, and `GcpProvisioner` against `gcpStandIn`. |
| [`tests/clouds.test.ts`](tests/clouds.test.ts) | Cross-cloud conformance tests covering Vultr, AWS, and GCP provisioners and `CLOUD_FACTORIES`. |
| [`tests/cloudInit.test.ts`](tests/cloudInit.test.ts) | Verifies cloud-init script generation, image pin consistency, and egress/hardening rules. |
| [`tests/exports.test.ts`](tests/exports.test.ts) | Enforces package export boundaries (ensures `LocalProvisioner` is only in `./testing` and worker bundle builds cleanly). |
| [`tests/hooks.test.ts`](tests/hooks.test.ts) | Tests `PreToolUse` sandbox rules for file paths, symlinks, skills, and MCP tool arguments. |
| [`tests/minimalServer.test.ts`](tests/minimalServer.test.ts) | End-to-end `$0` tests of `examples/minimal-server` running the real worker against `modelStandIn`. |
| [`tests/noRealNet.test.ts`](tests/noRealNet.test.ts) | Verifies zero real cloud or Anthropic network calls occurred during the test run. |
| [`tests/redact.test.ts`](tests/redact.test.ts) | Tests `registerSecret`, `registerSessionSecret`, and deep/text redaction across tokens, headers, and cookies. |
| [`tests/replay.test.ts`](tests/replay.test.ts) | Tests worker-side `Replay` turn counting and cost calculation backstops. |
| [`tests/scope.test.ts`](tests/scope.test.ts) | Tests host normalization, wildcard scope matching, and internal/private IP blocking. |
| [`tests/tools.test.ts`](tests/tools.test.ts) | Tests the model-free `scriptAgent` (`httpx` invocation, flag pinning, and scope filtering). |
| [`tests/workerPai.test.ts`](tests/workerPai.test.ts) | Tests PAI archive checksum verification, read-only unpacking, skill staging, and read boundaries. |
| [`tests/helpers.ts`](tests/helpers.ts) | Shared test constants and re-exported test fixtures. |

---

## Development & Contributing

Contributions are welcome! All tests run completely offline at `$0`—no cloud credentials or Anthropic API key are required.

```bash
bun install
bun test             # runs full suite against local stand-ins ($0, no real cloud/LLM calls)
bun run lint         # Biome lint & formatting check
bun run typecheck    # TypeScript strict typecheck
```

### Guidelines for Contributors

1. **Zero real network calls in tests**: `src/testing/noRealNet.ts` is preloaded via `bunfig.toml` and blocks any request to AWS, Vultr, GCP, or Anthropic APIs.
2. **Cloud-only execution**: Never expose `LocalProvisioner` outside `@flashoop/worker-runtime/testing` or add a `"local"` provider to production provisioners.
3. **Security-sensitive paths**: Changes to the sandbox boundary (`src/worker/hooks.ts`), VM bootstrap (`src/provision/cloudInit.ts`), image build (`image/build.sh`), or redaction (`src/redact.ts`) require maintainer review (`.github/CODEOWNERS`).
4. **Before opening a PR**: Ensure `bun test`, `bun run lint`, and `bun run typecheck` all pass cleanly.

---

## Authorized Use & License

This runtime is intended **only for targets you are explicitly authorized to test**.

Licensed under the [Apache-2.0 License](LICENSE).
