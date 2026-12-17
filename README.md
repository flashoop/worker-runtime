> **Need dual-graph DAG orchestration, enterprise-grade LLM Gate redaction and governance, and
> in-depth mobile offensive playbooks? Request a trial of the full cloud platform.**

# worker-runtime

An ephemeral, sandboxed cloud worker for **authorized** security agents. A control plane
creates one cloud VM per job; the worker on it registers, fetches its task, runs a Claude Code
session (or a fixed tool run) inside a fixed scope of hosts, reports numbered events, completes,
and the VM is destroyed.

- **WorkerProtocol v1** (`src/protocol.ts`): the task, events and completion schemas and the
  8 worker endpoints, with a version handshake at registration.
- **The worker** (`src/worker/`): a Claude Code session built from nothing (no settings, user
  skills or MCP config), a PreToolUse hook table that keeps file tools inside the job folder,
  an in-process MCP server with only `evidence` and `done`, redaction of every secret it sees.
- **Cloud provisioners** (`src/provision/`): Vultr, AWS and GCP, one VM per job, an egress
  allowlist firewall, a start-up script that verifies the worker bundle's sha256, a provider-side
  power-off backstop, and VM marks a sweep uses to remove orphans.
- **The image** (`image/`): one `build.sh` for a Packer-built Vultr snapshot, AWS AMI or GCP
  image, every tool pinned by version and sha256.

## Supported providers

Workers run **only on cloud VMs: Vultr, AWS or GCP.** There is no supported local mode.
`LocalProvisioner` exists solely as a test fixture for offline `$0` tests and is exported only
from `@flashoop/worker-runtime/testing`; it has no VM, firewall or egress allowlist and must
not be used to run real jobs.

## Protocol

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /w/bundle` | enrollment token | the worker's single-file JS bundle (VM checks its sha256) |
| `POST /w/register` | enrollment token | `{ jobId, protocolVersion: "1" }` → `{ token, modelToken }`; other versions get `409 protocol_mismatch` |
| `GET /w/jobs/:id/task` | job token | the `Task` |
| `GET /w/pai` | job token | the job's skill archive (gzip tar, checked against the task's sha256) |
| `POST /w/jobs/:id/events` | job token | numbered, idempotent events; doubles as heartbeat; `{ ack }` |
| `POST /w/jobs/:id/complete` | job token | final outcome; `409 events_missing` until every event is stored |
| `POST /w/jobs/:id/bootstrap-failure` | enrollment token | a VM's start-up log when it fails |
| `POST /w/llm/*` | model token | the model proxy: the control plane adds the provider key |

A worker never holds a provider key: its session's `ANTHROPIC_API_KEY` is a model token good
only on `/w/llm`, and its protocol token never enters the session's environment.

## Use

Requires [Bun](https://bun.sh) 1.4.4+.

```bash
bun add github:flashoop/worker-runtime#v0.1.0
```

| Import | What it gives |
| :--- | :--- |
| `@flashoop/worker-runtime/protocol` | `Task`, `WorkerEvent`, `EventBatch`, `Complete`, `PROTOCOL_VERSION` |
| `@flashoop/worker-runtime/provision` | `Provisioner`, `CloudFactory`, `CloudCommon` (with `project`), `cloudTags` |
| `@flashoop/worker-runtime/clouds` | Vultr, AWS and GCP provisioners and factories, `CLOUD_FACTORIES` |
| `@flashoop/worker-runtime/bundle` | `buildRunnerBundle()`: the worker as one file, with its sha256 |
| `@flashoop/worker-runtime/cloud-init` | the VM start-up script |
| `@flashoop/worker-runtime/image` | `WORKER_IMAGE`: image version and every pin |
| `@flashoop/worker-runtime/redact`, `/scope` | secret redaction; host normalization and scope checks |
| `@flashoop/worker-runtime/testing` | test fixtures only: stand-ins, fake tools, `LocalProvisioner` |

`examples/minimal-server/server.ts` is a complete control plane in about 200 lines: one job at
a time, the 8 worker endpoints, two operator routes, workers on the first cloud configured.

Set `CloudCommon.project` to mark your VMs with your own name (default `worker-runtime`); keep
it once you have VMs out, since the sweep finds them by it.

## The image

`image/worker-runtime.pkr.hcl` builds the image with Packer on your own cloud account (it
creates one temporary VM and bills the image's storage). `src/image.ts` and `image/build.sh`
must pin the same versions and checksums, and Claude Code must match the Agent SDK version in
`bun.lock`; the tests enforce both. Any Bun, Claude Code or tool change raises
`WORKER_IMAGE.version` and needs a new image.

## Development

```bash
bun install
bun test             # stand-ins only: no cloud or model API is ever called ($0)
bun run lint
bun run typecheck
```

`src/testing/noRealNet.ts` (preloaded) refuses any request to the Vultr, AWS, Google Cloud or
Anthropic APIs. Cloud stand-ins run the real worker bundle as local "machines"; the model
stand-in answers the Messages API from a script.

Changes to the sandbox boundary (`src/worker/hooks.ts`), the start-up script
(`src/provision/cloudInit.ts`), the image (`image/build.sh`) or redaction (`src/redact.ts`)
need a maintainer's review (`.github/CODEOWNERS`).

Only for targets you are authorized to test.

## License

[Apache-2.0](LICENSE)
