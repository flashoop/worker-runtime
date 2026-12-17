// The three cloud provisioners against their stand-ins: VMs are marked with the project's tags,
// a control plane with another project never sees them, and destroy is idempotent.
import { afterEach, describe, expect, test } from "bun:test";
import { cloudTags, DEFAULT_PROJECT, machineName } from "../src/provision/cloud";
import { CLOUD_FACTORIES } from "../src/provision/clouds";
import { CLOUD_CASES, type CloudStandIn, FAKE_TOOLS } from "../src/testing/index";

const request = (jobId: string) => ({
  jobId,
  enrollmentToken: "enroll-token-for-tests-0123456789",
  controlUrl: "http://127.0.0.1:9",
  lifetimeSec: 600,
  egressHosts: null,
  paiSha256: null,
});
const sha = () => "0".repeat(64);

describe("cloud tags", () => {
  test("derive from the project, default worker-runtime", () => {
    expect(DEFAULT_PROJECT).toBe("worker-runtime");
    expect(cloudTags()).toEqual({
      project: "worker-runtime",
      env: "worker-runtime-env",
      job: "worker-runtime-job",
    });
    expect(cloudTags("acme-lab").job).toBe("acme-lab-job");
    expect(machineName("job_abc123", "acme-lab")).toBe("acme-lab-job-abc123");
    expect(() => cloudTags("Bad Name")).toThrow("project name");
  });

  test("the supported clouds are exactly Vultr, AWS and GCP", () => {
    expect(CLOUD_FACTORIES.map((f) => f.name)).toEqual(["vultr", "aws", "gcp"]);
  });
});

for (const c of CLOUD_CASES) {
  describe(`${c.name}: project marks`, () => {
    let standIn: CloudStandIn | null = null;
    afterEach(async () => {
      await standIn?.stop();
      standIn = null;
    });

    test("default project: create, list, destroy (twice)", async () => {
      standIn = c.start({ toolsBin: FAKE_TOOLS, faults: { noBoot: true } });
      const p = c.provisioner(standIn, sha);
      const { instanceId } = await p.create(request("job_aaaaaaaaaaaaaaaaaaaa"));
      expect(await p.list()).toEqual([{ instanceId, jobId: "job_aaaaaaaaaaaaaaaaaaaa" }]);
      expect(JSON.stringify(standIn.machines[0]?.request)).toContain("worker-runtime-job");
      await p.destroy(instanceId);
      await p.destroy(instanceId);
      expect(await p.list()).toEqual([]);
    });

    test("a custom project marks its VMs, and another project's sweep never sees them", async () => {
      standIn = c.start({ toolsBin: FAKE_TOOLS, faults: { noBoot: true } });
      const mine = c.provisioner(standIn, sha, "acme-lab");
      const other = c.provisioner(standIn, sha);
      const { instanceId } = await mine.create(request("job_bbbbbbbbbbbbbbbbbbbb"));
      const sent = JSON.stringify(standIn.machines[0]?.request);
      expect(sent).toContain("acme-lab-job");
      expect(sent).not.toContain("worker-runtime-job");
      expect(await mine.list()).toEqual([{ instanceId, jobId: "job_bbbbbbbbbbbbbbbbbbbb" }]);
      expect(await other.list()).toEqual([]);
      await mine.destroy(instanceId);
    });
  });
}
