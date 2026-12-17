// Google Compute Engine: insert, delete and list instances (the REST API, with an OAuth token made
// from a service account key), and the provisioner that makes one VM per job from the
// worker-runtime image.
import { createSign, randomUUID } from "node:crypto";
import { registerSecret } from "../redact";
import {
  BACKSTOP_MARGIN_SEC,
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

export class GcpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const GCP_API = "https://compute.googleapis.com/compute/v1";
export const GCP_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/compute";

export type GcpServiceAccount = {
  client_email: string;
  private_key: string;
  private_key_id?: string;
};

/** Reads a service account key file (JSON). Other kinds of Google credentials are refused. */
export function parseServiceAccount(json: string): GcpServiceAccount {
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // reported below
  }
  if (
    data?.type !== "service_account" ||
    typeof data.client_email !== "string" ||
    typeof data.private_key !== "string" ||
    !data.private_key.includes("PRIVATE KEY")
  ) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS must name a service account key file (JSON).");
  }
  return {
    client_email: data.client_email,
    private_key: data.private_key,
    private_key_id: typeof data.private_key_id === "string" ? data.private_key_id : undefined,
  };
}

const b64url = (text: string) => Buffer.from(text).toString("base64url");
const NAME = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
const ZONE = /^[a-z]+-[a-z]+\d+-[a-z]$/;

export type GcpOperation = {
  name: string;
  status: string;
  error?: { errors?: Array<{ code?: string; message?: string }> };
};
export type GcpInstance = {
  zone: string;
  name: string;
  status: string;
  labels: Record<string, string>;
};

/**
 * The Compute Engine calls the lab uses. The service account's private key only ever signs the
 * token request; the token only goes into the Authorization header and is masked in every log.
 */
export class GcpClient {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly apiBase: string;
  private readonly tokenUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  /** How many tokens this client has asked for (tests check it reuses them). */
  tokenRequests = 0;

  constructor(
    private readonly account: GcpServiceAccount,
    readonly project: string,
    options: {
      apiBase?: string;
      tokenUrl?: string;
      fetchImpl?: FetchLike;
      now?: () => number;
    } = {},
  ) {
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project))
      throw new Error(`"${project}" is not a Google Cloud project ID.`);
    this.apiBase = options.apiBase ?? GCP_API;
    this.tokenUrl = options.tokenUrl ?? GCP_TOKEN_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    registerSecret(account.private_key);
  }

  private async send(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(130_000) });
    } catch (error) {
      throw new GcpError(
        0,
        `Google Cloud ${what} could not be reached (${error instanceof Error ? error.name : "error"}).`,
      );
    }
  }

  private async accessToken(): Promise<string> {
    const now = this.now();
    if (this.token && this.token.expiresAt - 60_000 > now) return this.token.value;
    const iat = Math.floor(now / 1000);
    const header = b64url(
      JSON.stringify({
        alg: "RS256",
        typ: "JWT",
        ...(this.account.private_key_id ? { kid: this.account.private_key_id } : {}),
      }),
    );
    const claims = b64url(
      JSON.stringify({
        iss: this.account.client_email,
        scope: SCOPE,
        aud: this.tokenUrl,
        iat,
        exp: iat + 3600,
      }),
    );
    const signature = createSign("RSA-SHA256")
      .update(`${header}.${claims}`)
      .sign(this.account.private_key)
      .toString("base64url");
    this.tokenRequests += 1;
    const response = await this.send(
      this.tokenUrl,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${header}.${claims}.${signature}`,
        }).toString(),
      },
      "token service",
    );
    const data = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
    } | null;
    if (!response.ok || typeof data?.access_token !== "string" || !data.access_token) {
      const detail = typeof data?.error === "string" ? ` ${data.error.slice(0, 100)}` : "";
      throw new GcpError(
        response.status,
        `Google token request failed (HTTP ${response.status}).${detail}`,
      );
    }
    registerSecret(data.access_token);
    const seconds = Number(data.expires_in);
    this.token = {
      value: data.access_token,
      expiresAt: now + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000,
    };
    return this.token.value;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const token = await this.accessToken();
    return this.send(
      `${this.apiBase}/projects/${this.project}${path}`,
      {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      "Compute API",
    );
  }

  private async fail(response: Response, action: string): Promise<never> {
    const data = (await response.json().catch(() => null)) as {
      error?: { message?: unknown };
    } | null;
    const message = data?.error?.message;
    const detail = typeof message === "string" ? ` ${message.slice(0, 200)}` : "";
    throw new GcpError(response.status, `GCP ${action} failed (HTTP ${response.status}).${detail}`);
  }

  /** Waits for a zone operation to finish (each wait call lasts up to two minutes). */
  private async finish(zone: string, op: GcpOperation, action: string): Promise<void> {
    let current = op;
    for (let i = 0; i < 4 && current.status !== "DONE"; i++) {
      if (!/^[\w-]{1,100}$/.test(String(current.name)))
        throw new GcpError(200, `GCP ${action}: unexpected operation name.`);
      const response = await this.call(
        "POST",
        `/zones/${zone}/operations/${encodeURIComponent(current.name)}/wait`,
      );
      if (!response.ok) return this.fail(response, `${action} (waiting)`);
      current = (await response.json()) as GcpOperation;
    }
    if (current.status !== "DONE") throw new GcpError(200, `GCP ${action} did not finish in time.`);
    const first = current.error?.errors?.[0];
    if (first) {
      throw new GcpError(
        200,
        `GCP ${action} failed (${String(first.code ?? "error").slice(0, 60)}). ${String(first.message ?? "").slice(0, 200)}`,
      );
    }
  }

  /** Creates an instance and waits until Compute Engine has made it (or says why not). */
  async insertInstance(zone: string, instance: Record<string, unknown>): Promise<void> {
    if (!ZONE.test(zone)) throw new Error(`"${zone}" is not a zone.`);
    const response = await this.call(
      "POST",
      `/zones/${zone}/instances?requestId=${randomUUID()}`,
      instance,
    );
    if (!response.ok) return this.fail(response, "create");
    await this.finish(zone, (await response.json()) as GcpOperation, "create");
  }

  /** Deletes an instance (Compute Engine finishes it in the background). Gone counts as deleted. */
  async deleteInstance(zone: string, name: string): Promise<void> {
    if (!ZONE.test(zone) || !NAME.test(name))
      throw new Error(`"${zone}/${name}" is not an instance.`);
    const response = await this.call("DELETE", `/zones/${zone}/instances/${name}`);
    if (response.ok || response.status === 404) return;
    return this.fail(response, "delete");
  }

  /** Every instance in the project, in every zone, across all result pages. */
  async listInstances(): Promise<GcpInstance[]> {
    const found: GcpInstance[] = [];
    let pageToken = "";
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ maxResults: "500", returnPartialSuccess: "true" });
      if (pageToken) query.set("pageToken", pageToken);
      const response = await this.call("GET", `/aggregated/instances?${query}`);
      if (!response.ok) return this.fail(response, "list");
      const data = (await response.json()) as {
        items?: Record<string, { instances?: Array<Record<string, unknown>> }>;
        nextPageToken?: string;
      };
      for (const scope of Object.values(data.items ?? {})) {
        for (const raw of scope.instances ?? []) {
          const zone = String(raw.zone ?? "")
            .split("/")
            .pop() as string;
          const name = String(raw.name ?? "");
          const labels =
            raw.labels && typeof raw.labels === "object"
              ? Object.fromEntries(
                  Object.entries(raw.labels as Record<string, unknown>).map(([k, v]) => [
                    k,
                    String(v),
                  ]),
                )
              : {};
          if (ZONE.test(zone) && NAME.test(name))
            found.push({ zone, name, status: String(raw.status ?? ""), labels });
        }
      }
      pageToken = data.nextPageToken ?? "";
      if (!pageToken) break;
    }
    return found;
  }
}

/** United States zones and Singapore (as Vultr). */
export const GCP_ZONE = /^(us-[a-z]+\d|asia-southeast1)-[a-f]$/;
/** Machine types a worker may use (x86_64, as the image) → the worker's memory limit (MB). */
export const GCP_MACHINE_TYPES: Record<string, number> = { "e2-small": 1536, "e2-medium": 3328 };

export type GcpSettings = CloudCommon & {
  zone: string;
  machineType: string;
  /** An image name in the project, or projects/<project>/global/images/<name>. */
  image: string;
  /** A VPC network of the project; "default" if absent. */
  network?: string;
  /** regions/<region>/subnetworks/<name>, for a network with custom subnets. */
  subnetwork?: string;
};

/**
 * One VM per job, from the worker-runtime image. Every VM carries the project label, the environment
 * label and its job's label; `list()` finds VMs by the environment label alone, in every zone,
 * so a VM whose create half-failed, or that outlived a control plane restart, is still found and
 * deleted. Compute Engine itself also deletes each VM once its lifetime is over.
 */
export class GcpProvisioner implements Provisioner {
  readonly name = "gcp";
  readonly remote = true;
  readonly maxConcurrency = CLOUD_MAX_CONCURRENCY;
  private readonly sourceImage: string;
  private readonly tags: CloudTags;

  constructor(
    private readonly client: GcpClient,
    private readonly settings: GcpSettings,
  ) {
    this.tags = cloudTags(settings.project);
    if (!GCP_ZONE.test(settings.zone))
      throw new Error(`GCP_ZONE "${settings.zone}" is not allowed (a US zone or asia-southeast1).`);
    if (!(settings.machineType in GCP_MACHINE_TYPES)) {
      throw new Error(
        `GCP_MACHINE_TYPE "${settings.machineType}" is not allowed (${Object.keys(GCP_MACHINE_TYPES).join(", ")}).`,
      );
    }
    const image = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/global\/images\/(.+)$/.exec(
      settings.image,
    );
    const imageName = image ? (image[2] as string) : settings.image;
    if (!NAME.test(imageName)) throw new Error("GCP_IMAGE does not look like an image name.");
    this.sourceImage = image
      ? settings.image
      : `projects/${client.project}/global/images/${imageName}`;
    if (!NAME.test(settings.network ?? "default"))
      throw new Error("GCP_NETWORK does not look like a network name.");
    if (
      settings.subnetwork &&
      !/^regions\/[a-z]+-[a-z]+\d\/subnetworks\/[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/.test(
        settings.subnetwork,
      )
    )
      throw new Error("GCP_SUBNETWORK must look like regions/<region>/subnetworks/<name>.");
    checkEnvironment(settings.environment);
  }

  async create(request: ProvisionRequest): Promise<{ instanceId: string }> {
    const userData = workerUserData(
      request,
      this.settings,
      GCP_MACHINE_TYPES[this.settings.machineType] as number,
    );
    const name = machineName(request.jobId, this.tags.project);
    const { zone } = this.settings;
    await this.client.insertInstance(zone, {
      name,
      machineType: `zones/${zone}/machineTypes/${this.settings.machineType}`,
      labels: {
        [this.tags.project]: "true",
        [this.tags.env]: this.settings.environment,
        [this.tags.job]: request.jobId,
      },
      // The disk goes with the machine.
      disks: [
        { boot: true, autoDelete: true, initializeParams: { sourceImage: this.sourceImage } },
      ],
      networkInterfaces: [
        {
          network: `global/networks/${this.settings.network ?? "default"}`,
          ...(this.settings.subnetwork ? { subnetwork: this.settings.subnetwork } : {}),
          accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }],
        },
      ],
      metadata: {
        items: [
          // cloud-init runs this at first boot, as on Vultr and AWS.
          { key: "user-data", value: userData },
          // Nobody logs in: the project's SSH keys do not apply, and the serial port stays off.
          { key: "block-project-ssh-keys", value: "TRUE" },
          { key: "serial-port-enable", value: "FALSE" },
        ],
      },
      // No service account: the metadata service has no token to give anyone on the VM.
      serviceAccounts: [],
      canIpForward: false,
      deletionProtection: false,
      // A backstop that needs no control plane: Compute Engine deletes the VM after its lifetime.
      scheduling: {
        automaticRestart: false,
        maxRunDuration: { seconds: String(request.lifetimeSec + BACKSTOP_MARGIN_SEC) },
        instanceTerminationAction: "DELETE",
      },
    });
    return { instanceId: `${zone}/${name}` };
  }

  async destroy(instanceId: string): Promise<void> {
    const [zone, name, ...rest] = instanceId.split("/");
    if (!zone || !name || rest.length > 0) throw new Error(`"${instanceId}" is not zone/name.`);
    await this.client.deleteInstance(zone, name);
  }

  async list(): Promise<WorkerInstance[]> {
    const instances = await this.client.listInstances();
    return instances
      .filter((i) => i.labels[this.tags.env] === this.settings.environment)
      .map((i) => ({ instanceId: `${i.zone}/${i.name}`, jobId: i.labels[this.tags.job] ?? "" }));
  }
}

export const gcpFactory: CloudFactory = {
  name: "gcp",
  label: "GCP",
  enabled: (env) => Boolean(env.GCP_IMAGE),
  create: async (env, common) => {
    const file = env.GOOGLE_APPLICATION_CREDENTIALS ?? "";
    if (!file) {
      throw new Error(
        "GCP_IMAGE is set: GOOGLE_APPLICATION_CREDENTIALS must name a service account key file",
      );
    }
    const account = parseServiceAccount(await Bun.file(file).text());
    return new GcpProvisioner(new GcpClient(account, env.GCP_PROJECT ?? ""), {
      ...common,
      zone: env.GCP_ZONE ?? "us-central1-a",
      machineType: env.GCP_MACHINE_TYPE ?? "e2-small",
      image: env.GCP_IMAGE ?? "",
      network: env.GCP_NETWORK || undefined,
      subnetwork: env.GCP_SUBNETWORK || undefined,
    });
  },
};
