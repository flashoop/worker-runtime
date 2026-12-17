# worker-runtime

[English](README.md) | **简体中文**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Runtime: Bun >= 1.4.4](https://img.shields.io/badge/Bun-%3E%3D1.4.4-f9f1e1.svg)](https://bun.sh)

一个开源、临时（ephemeral）、沙箱化的云端 Worker 运行时，专为**已获授权**的安全代理（Security Agents）设计。

通过 `worker-runtime`，开发者和贡献者可以将“单任务单云主机（One VM per Job）”的执行能力直接集成到自己的控制平面或编排系统中：每个任务（Job）都会按需创建一台全新的云虚拟机（AWS、Vultr 或 GCP），在启动时校验单文件 Worker Bundle 的 `sha256`，在严格限定的授权主机范围（Scope）内运行隔离的 Claude Code 会话（或确定性的 `script` 冒烟测试），通过带序号、幂等的事件流向控制平面实时上报结果，并在任务结束后自动销毁虚拟机。

---

## 目录

- [核心能力](#核心能力)
- [支持的云厂商](#支持的云厂商)
- [安装与导出模块](#安装与导出模块)
- [快速开始：在 AWS 上执行 Job](#快速开始在-aws-上执行-job)
- [WorkerProtocol v1 协议](#workerprotocol-v1-协议)
- [构建 Worker 镜像](#构建-worker-镜像)
- [仓库目录与每个文件功能说明](#仓库目录与每个文件功能说明)
- [本地开发与贡献指南](#本地开发与贡献指南)
- [授权声明与开源协议](#授权声明与开源协议)

---

## 核心能力

- **WorkerProtocol v1（`src/protocol.ts`）**：基于 Zod 定义的任务（`Task`）、有序事件批（`EventBatch`）与完成回执（`Complete`）协议，包含 8 个标准 Worker HTTP 端点，并在注册阶段进行协议版本握手。
- **沙箱化 Worker（`src/worker/`）**：从零环境启动 Claude Code 会话（不加载宿主机配置、用户 Skills 或外部 MCP），通过 `PreToolUse` Hook 严格限制文件与工具访问边界，内置仅暴露 `evidence` 与 `done` 的进程内 MCP 服务，并在日志与上报前对所有密钥和凭据自动脱敏。
- **多云 Provisioner（`src/provision/`）**：无重型云 SDK 依赖的 **AWS EC2**、**Vultr** 和 **GCP Compute Engine** 编排器。每个任务独享一台云主机，内置出站白名单防火墙、cloud-init Bundle 校验、云端超时自动关机兜底以及用于清理孤儿实例的资源标签。
- **可复现的 Worker 镜像（`image/`）**：通过统一的 `build.sh` 与 Packer 模板（`worker-runtime.pkr.hcl`）构建 AWS AMI、Vultr Snapshot 或 GCP 镜像，所有工具均锁定版本号与 `sha256`。
- **零成本离线测试框架（`src/testing/`）**：预加载的网络拦截器（`noRealNet.ts`）、三大云 API 本地替身（Stand-in）、脚本化 Anthropic Messages API 替身以及本地假工具（Fake Tools），确保贡献者可以在本地以 `$0` 成本运行完整测试套件。

---

## 支持的云厂商

真实任务**仅运行在云虚拟机上：AWS、Vultr 或 GCP**。

本项目不支持以本地模式运行真实任务。`LocalProvisioner` 仅作为离线 `$0` 测试夹具（Test Fixture）通过 `@flashoop/worker-runtime/testing` 导出；它不具备 VM 隔离、防火墙或出站白名单能力，严禁用于真实任务执行。

---

## 安装与导出模块

运行环境要求：[Bun](https://bun.sh) `1.4.4+`。

```bash
bun add github:flashoop/worker-runtime#v0.1.0
```

| 子路径导入 | 导出内容与用途 |
| :--- | :--- |
| `@flashoop/worker-runtime/protocol` | `Task`、`WorkerEvent`、`EventBatch`、`Complete`、`PROTOCOL_VERSION` |
| `@flashoop/worker-runtime/provision` | `Provisioner`、`ProvisionRequest`、`WorkerInstance`、`CloudFactory`、`CloudCommon`、`cloudTags`、`workerUserData` |
| `@flashoop/worker-runtime/clouds` | `AwsClient`、`AwsProvisioner`、`awsFactory`、`VultrClient`、`VultrProvisioner`、`vultrFactory`、`GcpClient`、`GcpProvisioner`、`gcpFactory`、`CLOUD_FACTORIES` |
| `@flashoop/worker-runtime/bundle` | `buildRunnerBundle()` —— 将 Worker 编译打包为单文件 JS 并计算 `sha256` |
| `@flashoop/worker-runtime/cloud-init` | `renderUserData()` —— 生成云主机首次启动的加固与引导脚本 |
| `@flashoop/worker-runtime/image` | `WORKER_IMAGE` —— 镜像版本、工具版本及 `sha256` 校验清单 |
| `@flashoop/worker-runtime/redact` | `registerSecret()`、`registerSessionSecret()`、`redactText()`、`redactDeep()` |
| `@flashoop/worker-runtime/scope` | `normalizePattern()`、`hostAllowed()`、`isInternalAddress()` |
| `@flashoop/worker-runtime/testing` | 仅限测试使用的夹具：云/模型本地替身、`FAKE_TOOLS`、`LocalProvisioner` |

> **提示**：可通过 `CloudCommon.project`（默认 `"worker-runtime"`）为你的云主机打上自定义项目标签。一旦有云主机在运行，请保持该值稳定，因为孤儿实例清理（Sweep）依赖该标签发现实例。

---

## 快速开始：在 AWS 上执行 Job

你可以直接在自己的 TypeScript/Bun 控制平面中调用 `worker-runtime`，或者直接运行仓库内置的完整 AWS 示例：[`examples/aws-job/index.ts`](examples/aws-job/index.ts)。

### 第 1 步：使用 Packer 构建 AWS Worker AMI（一次性）

在目标 AWS 区域构建 Worker AMI（支持区域：`us-east-1`、`us-east-2`、`us-west-1`、`us-west-2`、`ap-southeast-1`）：

```bash
packer init image
packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image
```

记录生成的 AMI ID（`ami-...`），并准备好一个可访问公网的 VPC 子网（`subnet-...`）和一个**无任何入站规则**的安全组（`sg-...`）。

### 第 2 步：通过代码调用 AWS Provisioner 执行 Job

下面是一个精简、可直接集成的示例，展示如何构建 Worker Bundle、初始化 `AwsClient` + `AwsProvisioner`、启动 `WorkerProtocol v1` 控制平面，并下发一个在临时 EC2 实例上运行的授权任务。

完整可运行代码见 [`examples/aws-job/index.ts`](examples/aws-job/index.ts)。

```ts
import { buildRunnerBundle } from "@flashoop/worker-runtime/bundle";
import { AwsClient, AwsProvisioner } from "@flashoop/worker-runtime/clouds";
// 你也可以在自己的 HTTP 服务中实现 8 个 WorkerProtocol v1 端点：
import { createMinimalServer } from "./examples/minimal-server/server";

// 1. 打包单文件 Worker Bundle；EC2 启动时 cloud-init 会校验该 sha256。
const bundle = await buildRunnerBundle();

// 2. 初始化 AWS EC2 客户端（内置 SigV4 签名）和 AwsProvisioner。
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
  amiId: process.env.AWS_AMI_ID!, // 例如 ami-0123456789abcdef0
  instanceType: process.env.AWS_INSTANCE_TYPE ?? "t3.small", // 支持 t3.small | t3a.small | t3.medium | t3a.medium
  subnetId: process.env.AWS_SUBNET_ID!, // 具备公网出站路由的子网
  securityGroupId: process.env.AWS_SECURITY_GROUP_ID!, // 无入站规则的安全组
});

// 3. 启动 WorkerProtocol v1 控制平面（需通过 HTTPS 的 PUBLIC_URL 对 EC2 Worker 可达）。
const controlPlane = createMinimalServer({
  operatorToken: process.env.OPERATOR_TOKEN!, // 至少 24 位密钥
  publicUrl: process.env.PUBLIC_URL!, // 例如 https://cp.example.com
  anthropicKey: process.env.ANTHROPIC_API_KEY!,
  provisioner,
  bundle: async () => bundle,
});

const server = Bun.serve({ port: 4200, hostname: "0.0.0.0", fetch: controlPlane.fetch });

// 4. 向控制平面提交一个 Job。
const res = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${process.env.OPERATOR_TOKEN}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({
    agent: "claude", // 或使用 "script" 运行无模型消耗的 httpx 冒烟测试
    allowedHosts: ["example.com"],
    prompt: "Inspect HTTP response headers on https://example.com, record evidence, and call done.",
  }),
});
const { id } = (await res.json()) as { id: string };
console.log("Started AWS job:", id);
```

### 第 3 步：直接运行仓库内置的 AWS 示例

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

设置 `TARGET_HOST` 后，脚本会自动提交任务、轮询 `GET /jobs/:id` 直到结束、打印最终结果并销毁 EC2 实例；若不设置 `TARGET_HOST`，服务将保持运行，可通过 `curl` 手动提交任务。

---

## WorkerProtocol v1 协议

控制平面需要提供以下 8 个 Worker 端点（除特别说明外均为 JSON）：

| 端点 | 鉴权方式 | 功能说明 |
| :--- | :--- | :--- |
| `GET /w/bundle` | Enrollment Token | 下载单文件 JS Worker Bundle（云主机启动前会校验 `sha256`） |
| `POST /w/register` | Enrollment Token | 提交 `{ jobId, protocolVersion: "1" }` 换取 `{ token, modelToken }`；版本不匹配返回 `409 protocol_mismatch` |
| `GET /w/jobs/:id/task` | Job Token | 拉取当前任务的 `Task` 定义 |
| `GET /w/pai` | Job Token | 下载可选的 gzip tar 技能归档包（按任务中的 `sha256` 校验） |
| `POST /w/jobs/:id/events` | Job Token | 上报带序号、幂等的执行事件（兼作心跳），返回 `{ ack }` |
| `POST /w/jobs/:id/complete` | Job Token | 上报任务最终结果；在 `lastSeq` 之前的事件未全部确认前返回 `409 events_missing` |
| `POST /w/jobs/:id/bootstrap-failure` | Enrollment Token | 云主机在注册前启动失败时回传引导错误日志 |
| `POST /w/llm/*` | Model Token | 大模型代理端点：由控制平面在上游注入真实模型厂商 API Key |

**安全边界**：Worker 虚拟机永远不会持有云厂商密钥或真实 LLM API Key。Claude Code 会话中的 `ANTHROPIC_API_KEY` 只是仅对 `/w/llm/*` 有效的短期 `modelToken`，且 Worker 协议的 `token` 绝不会进入 Agent 会话环境变量。

---

## 构建 Worker 镜像

`image/worker-runtime.pkr.hcl` 使用 Packer 在你自己的云账号下构建镜像（每次构建会创建一台临时 VM，镜像存储费用由云厂商计费）：

```bash
packer init image

# 构建 AWS AMI（结果填入 AWS_AMI_ID）
packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image

# 构建 Vultr Snapshot（结果填入 VULTR_SNAPSHOT_ID）
export VULTR_API_KEY=...
packer build -only='vultr.worker' image

# 构建 GCP 镜像（结果填入 GCP_IMAGE）
packer build -only='googlecompute.worker' -var gcp_project=<your-gcp-project> image
```

如需在无云账号的情况下本地复现并验证 `image/build.sh`，可使用 OCI 容器：

```bash
podman build -f image/Containerfile -t worker-runtime:4 image/
podman run --rm worker-runtime:4 verify-env.sh
```

`src/image.ts` 与 `image/build.sh` 中的版本号和 `sha256` 必须严格一致，且 Claude Code 版本必须与 `bun.lock` 中的 Agent SDK 版本匹配（由自动化测试强制校验）。

---

## 仓库目录与每个文件功能说明

以下按模块列出仓库中每个代码文件的具体职责：

### 核心基础模块（`src/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`src/protocol.ts`](src/protocol.ts) | 定义 WorkerProtocol v1 的 Zod 数据结构（`Task`、`WorkerEvent`、`EventBatch`、`Complete`）与 `PROTOCOL_VERSION`。 |
| [`src/image.ts`](src/image.ts) | 权威的 `WORKER_IMAGE` 镜像清单：记录镜像版本、锁定的 Bun/Claude Code/安全工具版本、字典及 `sha256`，供 VM 启动时校验。 |
| [`src/redact.ts`](src/redact.ts) | 密钥与敏感信息脱敏引擎（`registerSecret`、`registerSessionSecret`、`redactText`、`redactDeep`），在日志输出或事件上报前擦除 Token、Header 与 Cookie。 |
| [`src/scope.ts`](src/scope.ts) | 目标范围校验模块（`normalizePattern`、`hostAllowed`、`isInternalAddress`），确保任务仅访问授权公网主机并拦截内网/保留 IP 地址。 |

### 云主机编排层（`src/provision/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`src/provision/index.ts`](src/provision/index.ts) | `@flashoop/worker-runtime/provision` 公共导出入口，仅暴露云端 Provisioner 接口与通用工具。 |
| [`src/provision/provision.ts`](src/provision/provision.ts) | 核心 `Provisioner` 接口（`create`、`destroy`、`list`）以及 `ProvisionRequest`、`WorkerInstance` 类型定义。 |
| [`src/provision/cloud.ts`](src/provision/cloud.ts) | 多云 Provisioner 共享逻辑：项目/环境/任务标签规范（`cloudTags`）、主机命名（`machineName`）、环境校验及 `workerUserData` 组装。 |
| [`src/provision/clouds.ts`](src/provision/clouds.ts) | `@flashoop/worker-runtime/clouds` 公共导出入口，导出 AWS、Vultr、GCP 的客户端、Provisioner 与 `CLOUD_FACTORIES`。 |
| [`src/provision/aws.ts`](src/provision/aws.ts) | AWS EC2 Query API 客户端（`AwsClient`）、`AwsProvisioner`、`awsFactory`、允许的区域/机型清单、IMDSv2 安全加固及基于标签的孤儿实例查询。 |
| [`src/provision/awsSign.ts`](src/provision/awsSign.ts) | 零依赖的 AWS Signature Version 4（SigV4）请求签名实现，专用于 EC2 Query API。 |
| [`src/provision/xml.ts`](src/provision/xml.ts) | 轻量级严格 XML 解析器，用于解析 EC2 Query API 返回的实例信息与错误结构。 |
| [`src/provision/vultr.ts`](src/provision/vultr.ts) | Vultr REST API 客户端（`VultrClient`）、`VultrProvisioner` 与 `vultrFactory`，基于快照按需创建与销毁 VM。 |
| [`src/provision/gcp.ts`](src/provision/gcp.ts) | Google Compute Engine REST 客户端（`GcpClient`）、服务账号 RS256 JWT OAuth 令牌签发（`parseServiceAccount`）、`GcpProvisioner` 与 `gcpFactory`。 |
| [`src/provision/cloudInit.ts`](src/provision/cloudInit.ts) | 生成云主机首次启动的 root cloud-init 脚本：校验镜像清单、配置出站白名单防火墙、下载并校验 Worker Bundle/PAI 压缩包、设置超时关机兜底并以低权限用户启动 Worker。 |
| [`src/provision/bundle.ts`](src/provision/bundle.ts) | 将 `src/worker/main.ts` 打包为单文件 JS（`buildRunnerBundle`）并计算 `sha256`，供 `GET /w/bundle` 分发。 |

### Worker 运行时（`src/worker/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`src/worker/main.ts`](src/worker/main.ts) | Worker 主入口：使用 Enrollment Token 完成注册、拉取任务和可选 PAI 技能、调度执行 Agent（`claude` 或 `script`）、批量重试上报事件并发送完成回执。 |
| [`src/worker/agent.ts`](src/worker/agent.ts) | 基于 `@anthropic-ai/claude-agent-sdk` 运行隔离的 Claude Code 会话：清空环境变量、加载任务 Skills、挂载 `PreToolUse` Hook，并通过 `Replay` 执行轮次与费用兜底。 |
| [`src/worker/hooks.ts`](src/worker/hooks.ts) | `PreToolUse` 权限策略（`hookPolicy`、`decide`）：将文件读写严格限制在任务目录内、仅允许调用任务自带 Skill、校验 MCP 工具字段并拒绝未授权工具。 |
| [`src/worker/toolsMcp.ts`](src/worker/toolsMcp.ts) | 进程内 MCP 服务（`"lab"`），仅向会话暴露 `evidence`（记录脱敏后的结构化证据）与 `done`（显式结束信号）两个工具。 |
| [`src/worker/pai.ts`](src/worker/pai.ts) | 负责从 `GET /w/pai` 下载技能包、校验 `sha256`、只读解包并验证任务技能树完整性。 |
| [`src/worker/scriptAgent.ts`](src/worker/scriptAgent.ts) | 无模型消耗的 `script` Agent：在空环境下以固定参数对授权目标执行 `httpx`，用于低成本验证 Worker 与镜像可用性。 |

### Worker 镜像构建（`image/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`image/build.sh`](image/build.sh) | 统一镜像构建脚本（支持 `TARGET_ENV=vm` 与 `container`），安装锁定版本的 Bun、Claude Code、安全 CLI 工具、字典并执行 VM 安全加固。 |
| [`image/worker-runtime.pkr.hcl`](image/worker-runtime.pkr.hcl) | Packer HCL2 模板，基于 Ubuntu 24.04 调用 `build.sh` 构建 AWS AMI、Vultr Snapshot 与 GCP 镜像。 |
| [`image/Containerfile`](image/Containerfile) | OCI 容器构建文件，通过 `TARGET_ENV=container` 在本地无云账号环境下复现并测试镜像构建流程。 |
| [`image/verify-env.sh`](image/verify-env.sh) | 镜像构建后校验脚本：以非特权 Worker 用户检查架构、各工具版本与 `sha256`、字典文件及 Nuclei 模板。 |

### 示例代码（`examples/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`examples/minimal-server/server.ts`](examples/minimal-server/server.ts) | 约 240 行的最小参考控制平面，完整实现 8 个 WorkerProtocol v1 端点、`/jobs` 操作接口、LLM 代理与任务结束自动销毁 VM。 |
| [`examples/aws-job/index.ts`](examples/aws-job/index.ts) | 完整可运行的 AWS EC2 示例，演示 `AwsClient`、`AwsProvisioner`、`buildRunnerBundle`、控制平面启动、任务提交、状态轮询与孤儿 VM 清理。 |

### 离线测试夹具（`src/testing/`）与测试套件（`tests/`）

| 文件路径 | 功能说明 |
| :--- | :--- |
| [`src/testing/index.ts`](src/testing/index.ts) | `@flashoop/worker-runtime/testing` 公共入口（仅限离线 `$0` 测试夹具）。 |
| [`src/testing/noRealNet.ts`](src/testing/noRealNet.ts) | 通过 `bunfig.toml` 预加载的 `fetch` 拦截器，禁止并记录测试期间对真实 AWS、Vultr、GCP 或 Anthropic API 的任何请求。 |
| [`src/testing/awsStandIn.ts`](src/testing/awsStandIn.ts) | 本地 AWS EC2 Query API 替身，支持真实 SigV4 验签、XML 响应与故障注入。 |
| [`src/testing/vultrStandIn.ts`](src/testing/vultrStandIn.ts) | 本地 Vultr API 替身，支持实例生命周期模拟与故障注入。 |
| [`src/testing/gcpStandIn.ts`](src/testing/gcpStandIn.ts) | 本地 Google OAuth 与 Compute Engine API 替身，支持 RS256 JWT 验签与故障注入。 |
| [`src/testing/clouds.ts`](src/testing/clouds.ts) | 汇总三大云 API 替身并将其对接到真实 Provisioner，供跨云一致性测试复用。 |
| [`src/testing/machines.ts`](src/testing/machines.ts) | 模拟云替身背后的“虚拟机”启动流程：下载校验真实 Worker Bundle 与 PAI 归档，并使用 `FAKE_TOOLS` 运行真实 Worker。 |
| [`src/testing/localProvisioner.ts`](src/testing/localProvisioner.ts) | 子进程版 `Provisioner` **仅供测试使用**（不会从主入口导出），用于 `$0` 离线测试。 |
| [`src/testing/modelStandIn.ts`](src/testing/modelStandIn.ts) | 本地 Anthropic Messages API 流式响应替身，按测试脚本逐轮返回确定性工具调用。 |
| [`src/testing/skillTree.ts`](src/testing/skillTree.ts) | 生成确定性的 gzip tar 测试技能包，用于验证 `GET /w/pai` 分发逻辑。 |
| [`src/testing/fakeTools/`](src/testing/fakeTools/) | `httpx`、`katana`、`subfinder` 的离线 Bash 替身脚本，仅输出预设数据而不发起真实网络请求。 |
| [`tests/aws.test.ts`](tests/aws.test.ts) | 验证 AWS SigV4 官方签名向量、XML 解析器、`AwsClient` 与 `AwsProvisioner`。 |
| [`tests/gcp.test.ts`](tests/gcp.test.ts) | 验证 GCP RS256 服务账号 JWT 签发、`GcpClient` 与 `GcpProvisioner`。 |
| [`tests/clouds.test.ts`](tests/clouds.test.ts) | 覆盖 Vultr、AWS、GCP 三个 Provisioner 及 `CLOUD_FACTORIES` 的跨云一致性测试。 |
| [`tests/cloudInit.test.ts`](tests/cloudInit.test.ts) | 验证 cloud-init 脚本生成、镜像版本/哈希一致性以及防火墙与加固规则。 |
| [`tests/exports.test.ts`](tests/exports.test.ts) | 强制校验包导出边界（确保 `LocalProvisioner` 仅在 `./testing` 中可用，且 Worker Bundle 可正常打包）。 |
| [`tests/hooks.test.ts`](tests/hooks.test.ts) | 测试 `PreToolUse` 沙箱策略：路径越界、符号链接逃逸、Skill 边界与 MCP 参数校验。 |
| [`tests/minimalServer.test.ts`](tests/minimalServer.test.ts) | 端到端 `$0` 测试 `examples/minimal-server` 与真实 Worker 及 `modelStandIn` 的交互。 |
| [`tests/noRealNet.test.ts`](tests/noRealNet.test.ts) | 断言整个测试周期中未发生任何对真实云厂商或 Anthropic 的网络请求。 |
| [`tests/redact.test.ts`](tests/redact.test.ts) | 测试 `registerSecret`、`registerSessionSecret` 及对 Token、HTTP Header 和 Cookie 的深度脱敏。 |
| [`tests/replay.test.ts`](tests/replay.test.ts) | 测试 Worker 侧 `Replay` 轮次统计与成本上限兜底逻辑。 |
| [`tests/scope.test.ts`](tests/scope.test.ts) | 测试主机名规范化、通配符 Scope 匹配以及内网/私有 IP 拦截。 |
| [`tests/tools.test.ts`](tests/tools.test.ts) | 测试无模型 `scriptAgent` 的 `httpx` 参数锁定、空环境隔离与 Scope 过滤。 |
| [`tests/workerPai.test.ts`](tests/workerPai.test.ts) | 测试 PAI 归档校验、只读解包、Skill 挂载与只读目录边界。 |
| [`tests/helpers.ts`](tests/helpers.ts) | 测试共享常量与夹具重导出。 |

---

## 本地开发与贡献指南

欢迎提交 Issue 和 Pull Request！所有测试均在本地完全离线运行（`$0` 成本），无需云账号或 Anthropic API Key：

```bash
bun install
bun test             # 使用本地替身运行完整测试套件（$0，无真实云/模型调用）
bun run lint         # Biome 代码规范与格式化检查
bun run typecheck    # TypeScript 严格类型检查
```

### 贡献规范

1. **测试严禁真实外网请求**：`bunfig.toml` 预加载了 `src/testing/noRealNet.ts`，任何对真实 AWS、Vultr、GCP 或 Anthropic 的请求都会被拦截。
2. **坚持云端执行原则**：切勿将 `LocalProvisioner` 暴露到 `@flashoop/worker-runtime/testing` 之外，也不要在生产 Provisioner 中引入 `"local"` 模式。
3. **安全敏感文件**：涉及沙箱边界（`src/worker/hooks.ts`）、VM 启动引导（`src/provision/cloudInit.ts`）、镜像构建（`image/build.sh`）或脱敏逻辑（`src/redact.ts`）的修改，需经维护者评审（见 `.github/CODEOWNERS`）。
4. **提交 PR 前**：请确保 `bun test`、`bun run lint` 和 `bun run typecheck` 全部通过。

---

## 授权声明与开源协议

本运行时**仅限用于你已获得明确授权的目标**。

基于 [Apache-2.0](LICENSE) 开源协议发布。
