// Vultr: create, delete and list instances (VultrClient), and
// the provisioner that makes one VM per job from the worker-runtime snapshot.
import {
  CLOUD_MAX_CONCURRENCY,
  type CloudCommon,
  type CloudFactory,
  type CloudTags,
  checkEnvironment,
  cloudTags,
  machineName,
  workerUserData,
} from "./cloud";
import type { Provisioner, ProvisionRequest, WorkerInstance } from "./provision";

export type VultrInstance = { id: string; label: string; tags: string[] };

export class VultrError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The three Vultr API calls the lab uses. The key is only ever placed in the Authorization
 * header; error messages carry the HTTP status and Vultr's own error text, nothing else.
 */
export class VultrClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.vultr.com/v2",
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new VultrError(
        0,
        `Vultr API could not be reached (${error instanceof Error ? error.name : "error"}).`,
      );
    }
  }

  private async fail(response: Response, action: string): Promise<never> {
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const detail = typeof data?.error === "string" ? ` ${data.error.slice(0, 200)}` : "";
    throw new VultrError(
      response.status,
      `Vultr ${action} failed (HTTP ${response.status}).${detail}`,
    );
  }

  async createInstance(input: {
    region: string;
    plan: string;
    snapshotId: string;
    label: string;
    tags: string[];
    userData: string;
  }): Promise<{ id: string }> {
    const response = await this.call("POST", "/instances", {
      region: input.region,
      plan: input.plan,
      snapshot_id: input.snapshotId,
      label: input.label,
      hostname: input.label,
      tags: input.tags,
      user_data: Buffer.from(input.userData).toString("base64"),
      backups: "disabled",
      enable_ipv6: false,
      activation_email: false,
    });
    if (!response.ok) return this.fail(response, "create");
    // The answer also holds the machine's root password. Only the ID is read.
    const data = (await response.json()) as { instance?: { id?: unknown } };
    const id = data.instance?.id;
    if (typeof id !== "string" || !id)
      throw new VultrError(response.status, "Vultr create returned no ID.");
    return { id };
  }

  /** Deletes an instance. An instance that is already gone counts as deleted. */
  async deleteInstance(id: string): Promise<void> {
    const response = await this.call("DELETE", `/instances/${encodeURIComponent(id)}`);
    if (response.ok || response.status === 404) return;
    return this.fail(response, "delete");
  }

  /** Every instance that carries the tag, across all result pages. */
  async listInstances(tag: string): Promise<VultrInstance[]> {
    const found: VultrInstance[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ tag, per_page: "100" });
      if (cursor) query.set("cursor", cursor);
      const response = await this.call("GET", `/instances?${query}`);
      if (!response.ok) return this.fail(response, "list");
      const data = (await response.json()) as {
        instances?: Array<Record<string, unknown>>;
        meta?: { links?: { next?: string } };
      };
      for (const raw of data.instances ?? []) {
        const tags = Array.isArray(raw.tags) ? raw.tags.map(String) : [];
        if (typeof raw.id === "string" && tags.includes(tag)) {
          found.push({ id: raw.id, label: String(raw.label ?? ""), tags });
        }
      }
      cursor = data.meta?.links?.next ?? "";
      if (!cursor) break;
    }
    return found;
  }
}

/** United States regions and Singapore. */
export const VULTR_REGIONS = [
  "atl",
  "dfw",
  "ewr",
  "hnl",
  "lax",
  "mia",
  "ord",
  "sea",
  "sgp",
  "sjc",
] as const;
/** Plans a worker may use → the worker's memory limit (MB), leaving room for the system. */
export const VULTR_PLANS: Record<string, number> = { "vc2-1c-2gb": 1536, "vc2-2c-4gb": 3328 };
export const VULTR_MAX_CONCURRENCY = CLOUD_MAX_CONCURRENCY;
export const VULTR_SNAPSHOT_ID = /^[A-Za-z0-9-]{8,64}$/;

export type VultrSettings = CloudCommon & {
  region: string;
  plan: string;
  snapshotId: string;
};

// Vultr tags are plain strings: "<project>", "<project>-env:<env>", "<project>-job:<id>".

/**
 * One VM per job, from the worker-runtime snapshot. Every VM carries the project tag, the
 * environment tag and its job's tag; `list()` finds VMs by the environment tag alone, so a VM
 * whose create half-failed, or that outlived a control plane restart, is still found and deleted.
 */
export class VultrProvisioner implements Provisioner {
  readonly name = "vultr";
  readonly remote = true;
  readonly maxConcurrency = VULTR_MAX_CONCURRENCY;
  private readonly tags: CloudTags;

  constructor(
    private readonly client: VultrClient,
    private readonly settings: VultrSettings,
  ) {
    this.tags = cloudTags(settings.project);
    if (!(VULTR_REGIONS as readonly string[]).includes(settings.region)) {
      throw new Error(
        `VULTR_REGION "${settings.region}" is not allowed (${VULTR_REGIONS.join(", ")}).`,
      );
    }
    if (!(settings.plan in VULTR_PLANS)) {
      throw new Error(
        `VULTR_PLAN "${settings.plan}" is not allowed (${Object.keys(VULTR_PLANS).join(", ")}).`,
      );
    }
    if (!VULTR_SNAPSHOT_ID.test(settings.snapshotId))
      throw new Error("VULTR_SNAPSHOT_ID does not look like a snapshot ID.");
    checkEnvironment(settings.environment);
  }

  private get envTag() {
    return `${this.tags.env}:${this.settings.environment}`;
  }

  async create(request: ProvisionRequest): Promise<{ instanceId: string }> {
    const userData = workerUserData(
      request,
      this.settings,
      VULTR_PLANS[this.settings.plan] as number,
    );
    const label = machineName(request.jobId, this.tags.project);
    const { id } = await this.client.createInstance({
      region: this.settings.region,
      plan: this.settings.plan,
      snapshotId: this.settings.snapshotId,
      label,
      tags: [this.tags.project, this.envTag, `${this.tags.job}:${request.jobId}`],
      userData,
    });
    return { instanceId: id };
  }

  async destroy(instanceId: string): Promise<void> {
    await this.client.deleteInstance(instanceId);
  }

  async list(): Promise<WorkerInstance[]> {
    const instances = await this.client.listInstances(this.envTag);
    return instances.map((i) => ({
      instanceId: i.id,
      // A VM without a job tag belongs to no job and is deleted as an orphan.
      jobId:
        i.tags.find((t) => t.startsWith(`${this.tags.job}:`))?.slice(this.tags.job.length + 1) ??
        "",
    }));
  }
}

export const vultrFactory: CloudFactory = {
  name: "vultr",
  label: "Vultr",
  enabled: (env) => Boolean(env.VULTR_API_KEY),
  create: async (env, common) =>
    new VultrProvisioner(new VultrClient(env.VULTR_API_KEY ?? ""), {
      ...common,
      region: env.VULTR_REGION ?? "ewr",
      plan: env.VULTR_PLAN ?? "vc2-1c-2gb",
      snapshotId: env.VULTR_SNAPSHOT_ID ?? "",
    }),
};
