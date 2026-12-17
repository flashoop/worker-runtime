// GCP: the service account token, and the real GcpProvisioner and GcpClient against the stand-in
// (which checks the token request's RS256 signature with the account's public key).
import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { GcpClient, GcpError, GcpProvisioner, parseServiceAccount } from "../src/provision/gcp";
import type { ProvisionRequest } from "../src/provision/provision";
import { GCP_ACCOUNT, GCP_PROJECT, GCP_PUBLIC_KEY } from "../src/testing/clouds";
import { startGcpStandIn } from "../src/testing/gcpStandIn";
import { realGcpAttempts } from "../src/testing/noRealNet";
import { FAKE_TOOLS } from "./helpers";

const cloud = startGcpStandIn(
  { clientEmail: GCP_ACCOUNT.client_email, publicKeyPem: GCP_PUBLIC_KEY },
  GCP_PROJECT,
  { toolsBin: FAKE_TOOLS, faults: { noBoot: true }, pageSize: 1 },
);
afterAll(() => cloud.stop());
let offset = 0;
const client = new GcpClient(GCP_ACCOUNT, GCP_PROJECT, {
  apiBase: cloud.url,
  tokenUrl: cloud.tokenUrl,
  now: () => Date.now() + offset,
});
const settings = {
  zone: "us-central1-a",
  machineType: "e2-small",
  image: "worker-runtime-image-v1",
  environment: "test",
  bundleSha256: () => "b".repeat(64),
};
const gcp = new GcpProvisioner(client, settings);
const request = (jobId: string): ProvisionRequest => ({
  jobId,
  enrollmentToken: "enrollment-token-0123456789abcdef",
  controlUrl: "https://lab.example.org",
  lifetimeSec: 1200,
  egressHosts: null,
  paiSha256: null,
});

describe("the service account token", () => {
  test("a signed token request is accepted; the token is reused until it nears expiry", async () => {
    const start = client.tokenRequests;
    await gcp.list();
    await gcp.list();
    expect(client.tokenRequests - start).toBe(1);
    expect(cloud.tokensIssued()).toBe(1);
    offset += 3600_000; // the token lasts 3599 s
    await gcp.list();
    expect(client.tokenRequests - start).toBe(2);
  });

  test("a key that is not the account's is refused; the error holds no key", async () => {
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const wrong = new GcpClient({ ...GCP_ACCOUNT, private_key: other.privateKey }, GCP_PROJECT, {
      apiBase: cloud.url,
      tokenUrl: cloud.tokenUrl,
    });
    const error = await wrong.listInstances().catch((e) => e);
    expect(error).toBeInstanceOf(GcpError);
    expect(String(error.message)).toContain("token request failed (HTTP 400)");
    expect(String(error.message)).not.toContain("PRIVATE KEY");
  });

  test("only a service account key file is accepted", () => {
    const file = JSON.stringify({ type: "service_account", ...GCP_ACCOUNT });
    expect(parseServiceAccount(file).client_email).toBe(GCP_ACCOUNT.client_email);
    for (const bad of [
      JSON.stringify({ type: "authorized_user", client_id: "x", refresh_token: "y" }),
      JSON.stringify({ type: "service_account", client_email: "x" }),
      "not json",
    ]) {
      expect(() => parseServiceAccount(bad)).toThrow("service account key file");
    }
  });
});

describe("GcpProvisioner and GcpClient against the stand-in", () => {
  test("a VM: no service account, no SSH keys, labels, a disk that goes with it, a lifetime backstop", async () => {
    const jobId = "job_aaaaaaaaaaaaaaaaaaaa";
    const { instanceId } = await gcp.create(request(jobId));
    expect(instanceId).toBe("us-central1-a/worker-runtime-job-aaaaaaaaaaaaaaaaaaaa");
    const machine = cloud.machines.find((m) => m.id === instanceId);
    const r = machine?.request as Record<string, unknown>;
    expect(r).toMatchObject({
      name: "worker-runtime-job-aaaaaaaaaaaaaaaaaaaa",
      machineType: "zones/us-central1-a/machineTypes/e2-small",
      labels: {
        "worker-runtime": "true",
        "worker-runtime-env": "test",
        "worker-runtime-job": jobId,
      },
      disks: [
        {
          boot: true,
          autoDelete: true,
          initializeParams: {
            sourceImage: `projects/${GCP_PROJECT}/global/images/worker-runtime-image-v1`,
          },
        },
      ],
      networkInterfaces: [
        {
          network: "global/networks/default",
          accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }],
        },
      ],
      serviceAccounts: [],
      canIpForward: false,
      scheduling: {
        automaticRestart: false,
        maxRunDuration: { seconds: "1500" },
        instanceTerminationAction: "DELETE",
      },
    });
    const metadata = (r.metadata as { items: Array<{ key: string; value: string }> }).items;
    expect(metadata.map((i) => i.key)).toEqual([
      "user-data",
      "block-project-ssh-keys",
      "serial-port-enable",
    ]);
    expect(metadata.slice(1).map((i) => i.value)).toEqual(["TRUE", "FALSE"]);
    // Compute Engine deletes the VM itself; the script needs no power-off timer.
    expect(machine?.script).not.toContain("worker-runtime-poweroff");
    expect(machine?.script).toContain("MemoryMax=1536M");
    expect(machine?.script).not.toContain(GCP_ACCOUNT.private_key.split("\n")[1] as string);
  });

  test("create waits for its operation; an operation error fails it and leaves no VM", async () => {
    const live = cloud.live().length;
    cloud.gcpFault.createOpError = 1;
    await expect(gcp.create(request("job_bbbbbbbbbbbbbbbbbbbb"))).rejects.toThrow(
      "ZONE_RESOURCE_POOL_EXHAUSTED",
    );
    expect(cloud.live().length).toBe(live);
    expect(cloud.calls).toContain("POST /zones/us-central1-a/operations/operation-*/wait");
  });

  test("list reads every zone and page of this environment's VMs; deleting twice is fine", async () => {
    await gcp.create(request("job_cccccccccccccccccccc"));
    const other = new GcpProvisioner(client, { ...settings, environment: "other" });
    await other.create(request("job_dddddddddddddddddddd"));
    const listed = await gcp.list();
    expect(listed.map((i) => i.jobId).sort()).toEqual([
      "job_aaaaaaaaaaaaaaaaaaaa",
      "job_cccccccccccccccccccc",
    ]);
    const id = listed[0]?.instanceId as string;
    await gcp.destroy(id);
    await gcp.destroy(id); // already gone: 404 counts as deleted
    expect((await gcp.list()).map((i) => i.instanceId)).not.toContain(id);
    expect((await other.list()).map((i) => i.jobId)).toEqual(["job_dddddddddddddddddddd"]);
    await expect(gcp.destroy("us-central1-a/../../x")).rejects.toThrow();
  });

  test.each([
    [{ zone: "europe-west1-b" }, "GCP_ZONE"],
    [{ machineType: "n2-standard-8" }, "GCP_MACHINE_TYPE"],
    [{ image: "Worker Image" }, "GCP_IMAGE"],
    [{ network: "net/../x" }, "GCP_NETWORK"],
    [{ subnetwork: "default" }, "GCP_SUBNETWORK"],
    [{ environment: "Bad_Env" }, "environment"],
  ])("refuses the setting %j", (over, message) => {
    expect(() => new GcpProvisioner(client, { ...settings, ...over })).toThrow(message);
  });

  test("an image in another project, and a control plane without https", async () => {
    const shared = new GcpProvisioner(client, {
      ...settings,
      image: "projects/images-project-1/global/images/worker-runtime-image-v1",
    });
    await shared.create(request("job_eeeeeeeeeeeeeeeeeeee"));
    const machine = cloud.machines.find((m) => m.jobId === "job_eeeeeeeeeeeeeeeeeeee");
    expect(machine?.image).toBe("projects/images-project-1/global/images/worker-runtime-image-v1");
    await expect(
      gcp.create({ ...request("job_ffffffffffffffffffff"), controlUrl: "http://lab.example.org" }),
    ).rejects.toThrow("https");
  });

  test("by default the client talks to Google, which tests can never reach", async () => {
    const real = new GcpClient(GCP_ACCOUNT, GCP_PROJECT);
    await expect(real.listInstances()).rejects.toThrow("could not be reached");
    expect(realGcpAttempts.at(-1)).toBe("https://oauth2.googleapis.com/token");
  });
});
