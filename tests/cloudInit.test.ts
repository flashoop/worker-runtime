import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKER_IMAGE } from "../src/image";
import {
  ALLOWLIST_END,
  BLOCKED_V4,
  DNS_BEGIN,
  IMAGE_CHECK_BEGIN,
  IMAGE_CHECK_END,
  PAI_BEGIN,
  PAI_END,
  renderUserData,
  VM_PAI_DIR,
} from "../src/provision/cloudInit";
import { unlockTree } from "../src/worker/pai";
import { PAI_MARKERS, ROOT, skillTree } from "./helpers";

const input = {
  jobId: "job_0123456789abcdef0123",
  enrollmentToken: "enrollment-token-abcdefghijklmnop",
  controlUrl: "https://lab.example.org",
  bundleSha256: "a".repeat(64),
  lifetimeSec: 1200,
  memoryMaxMb: 1536,
  egressHosts: null,
};

describe("renderUserData", () => {
  const script = renderUserData(input);

  test("is valid bash", () => {
    const file = join(mkdtempSync(join(tmpdir(), "lab-ci-")), "user-data.sh");
    writeFileSync(file, script);
    expect(Bun.spawnSync(["bash", "-n", file]).exitCode).toBe(0);
  });

  test("never carries a job's test-account sessions into VM provisioning (§A)", () => {
    // renderUserData's input has no sessionEnv field: session credentials reach the worker only
    // over the authenticated task channel, never through the start-up script or an /etc env file.
    for (const name of ["ACCT_A_AUTH", "ACCT_B_AUTH", "sessionEnv"])
      expect(script).not.toContain(name);
  });

  test("blocks internal addresses for the worker user and hardens the unit", () => {
    expect(script).toContain('iptables -I OUTPUT 1 -m owner --uid-owner "$LAB_USER" -j LAB_EGRESS');
    for (const net of BLOCKED_V4) expect(script).toContain(net);
    expect(script).toContain("169.254.0.0/16");
    for (const line of [
      "RuntimeMaxSec=1200",
      "MemoryMax=1536M",
      "NoNewPrivileges=true",
      "ProtectSystem=strict",
      "Restart=no",
      "User=$LAB_USER",
      "--no-env-file",
      "LAB_RESOLVER=$LAB_RESOLVER",
      "rm -f /etc/worker-runtime.env",
    ]) {
      expect(script).toContain(line);
    }
    // Open egress: no allowlist rules, no final REJECT of everything.
    expect(script).not.toContain("ALLOW_HOSTS=");
  });

  test("checks every program of the image against its pinned checksum", () => {
    expect(script).toContain(`${WORKER_IMAGE.bun.sha256}  ${WORKER_IMAGE.dir}/bun`);
    expect(script).toContain(`${WORKER_IMAGE.claudeCode.sha256}  ${WORKER_IMAGE.dir}/claude`);
    for (const [name, t] of Object.entries(WORKER_IMAGE.tools)) {
      expect(script).toContain(`${t.sha256}  ${WORKER_IMAGE.toolsDir}/${name}`);
    }
  });

  test("holds no key and no test switch", () => {
    for (const word of ["ANTHROPIC_API_KEY", "VULTR_API_KEY", "sk-ant", "LAB_MODEL_STANDIN"]) {
      expect(script).not.toContain(word);
    }
  });

  test("a power-off timer only when asked for (AWS), never shorter than the lifetime", () => {
    expect(script).not.toContain("worker-runtime-poweroff");
    const aws = renderUserData({ ...input, powerOffAfterSec: 1500 });
    expect(aws).toContain(
      "systemd-run --unit=worker-runtime-poweroff --on-active=1500s /usr/bin/systemctl poweroff",
    );
    // Set before anything that can fail, after the failure report is in place.
    expect(aws.indexOf("worker-runtime-poweroff")).toBeGreaterThan(
      aws.indexOf("trap 'report_failure"),
    );
    expect(aws.indexOf("worker-runtime-poweroff")).toBeLessThan(
      aws.indexOf("iptables -N LAB_EGRESS"),
    );
    expect(renderUserData({ ...input, powerOffAfterSec: 10 })).toContain("--on-active=1200s");
    const file = join(mkdtempSync(join(tmpdir(), "lab-ci-")), "user-data.sh");
    writeFileSync(file, aws);
    expect(Bun.spawnSync(["bash", "-n", file]).exitCode).toBe(0);
  });

  test("an egress allowlist adds the job's hosts and the control plane, never a model API", () => {
    const s = renderUserData({ ...input, egressHosts: ["app.example.com"] });
    expect(s).toContain("ALLOW_HOSTS='app.example.com'");
    // Model calls go through the control plane's /w/llm proxy.
    expect(s).not.toContain("anthropic.com");
    expect(s).toContain('getent ahostsv4 "$CP_HOST"');
    expect(s).toContain("iptables -A LAB_EGRESS -j REJECT");
    expect(() => renderUserData({ ...input, egressHosts: ["a.com b.com"] })).toThrow(
      "plain hostname",
    );
    expect(() => renderUserData({ ...input, egressHosts: ["a.com'; rm -rf /"] })).toThrow();
  });

  test.each([
    ["jobId", "job_x'y"],
    ["enrollmentToken", "tok$(id)"],
    ["controlUrl", "https://lab.example.org/'x"],
    ["bundleSha256", "a b"],
  ])("refuses an unsafe %s", (field, value) => {
    expect(() => renderUserData({ ...input, [field]: value })).toThrow();
  });
});

describe("DNS: the VM's nameservers", () => {
  /** Runs the real DNS + allowlist section with iptables and getent stubbed; returns its output. */
  function run(resolvConf: string | null, egressHosts: string[] | null = ["app.example.com"]) {
    const dir = mkdtempSync(join(tmpdir(), "lab-dns-"));
    const conf = join(dir, "resolv.conf");
    if (resolvConf !== null) writeFileSync(conf, resolvConf);
    const s = renderUserData({ ...input, egressHosts });
    const end = s.indexOf(ALLOWLIST_END);
    let section = s.slice(s.indexOf(DNS_BEGIN), end === -1 ? s.indexOf("# 4. ") : end);
    section = section.replace("RESOLV_CONF=/etc/resolv.conf", `RESOLV_CONF='${conf}'`);
    const prelude = [
      "set -Eeuo pipefail",
      'iptables() { echo "iptables $*"; }',
      'getent() { echo "203.0.113.7 STREAM $2"; }',
      "CP_HOST=lab.example.org CP_PORT=443",
    ].join("\n");
    writeFileSync(join(dir, "dns.sh"), `${prelude}\n${section}\necho "resolver=$LAB_RESOLVER"\n`);
    const r = Bun.spawnSync(["bash", join(dir, "dns.sh")]);
    rmSync(dir, { recursive: true, force: true });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().trim().split("\n");
  }
  const vultr = [
    "# Vultr Ubuntu 24.04: an outside resolver, not the 127.0.0.53 stub",
    "nameserver 108.61.10.10",
    "nameserver 2001:19f0:300:1704::6",
    "nameserver 108.61.10.10",
    "# nameserver 9.9.9.9",
    "nameserver 1.1.1.1",
    "search example",
  ].join("\n");

  test("an allowlist script with the DNS rules is valid bash", () => {
    const file = join(mkdtempSync(join(tmpdir(), "lab-ci-")), "user-data.sh");
    writeFileSync(file, renderUserData({ ...input, egressHosts: ["app.example.com"] }));
    expect(Bun.spawnSync(["bash", "-n", file]).exitCode).toBe(0);
  });

  test("allowlist: only UDP and TCP port 53, only to the IPv4 nameservers, before the final REJECT", () => {
    const out = run(vultr);
    const dns = out.filter((l) => l.includes("--dport 53"));
    expect(dns).toEqual([
      "iptables -A LAB_EGRESS -d 108.61.10.10 -p udp --dport 53 -j ACCEPT",
      "iptables -A LAB_EGRESS -d 108.61.10.10 -p tcp --dport 53 -j ACCEPT",
      "iptables -A LAB_EGRESS -d 1.1.1.1 -p udp --dport 53 -j ACCEPT",
      "iptables -A LAB_EGRESS -d 1.1.1.1 -p tcp --dport 53 -j ACCEPT",
    ]);
    // A nameserver gets no other port, and no IPv6 or commented-out entry gets anything.
    for (const ns of ["108.61.10.10", "1.1.1.1"])
      expect(
        out.filter((l) => l.startsWith("iptables") && l.includes(ns) && !l.includes("--dport 53")),
      ).toEqual([]);
    expect(out.join("\n")).not.toMatch(/2001:19f0|9\.9\.9\.9/);
    const reject = out.indexOf("iptables -A LAB_EGRESS -j REJECT");
    expect(reject).toBe(out.length - 2); // last rule; the resolver line follows
    expect(out.indexOf(dns[0] as string)).toBeLessThan(reject);
    // The job's hosts and the control plane keep their own ports.
    expect(out).toContain(
      "iptables -A LAB_EGRESS -d 203.0.113.7 -p tcp -m multiport --dports 80,443 -j ACCEPT",
    );
    expect(out).toContain(
      "iptables -A LAB_EGRESS -d 203.0.113.7 -p tcp -m multiport --dports 443 -j ACCEPT",
    );
  });

  test("the worker's resolver is the first IPv4 nameserver", () => {
    expect(run(vultr).at(-1)).toBe("resolver=108.61.10.10");
    expect(run("nameserver 127.0.0.53\noptions edns0\n").at(-1)).toBe("resolver=127.0.0.53");
  });

  test("no usable nameserver: the systemd-resolved stub, and no port-53 rule", () => {
    for (const conf of [null, "", "nameserver fe80::1\n"]) {
      const out = run(conf);
      expect(out.at(-1)).toBe("resolver=127.0.0.53");
      expect(out.some((l) => l.includes("--dport 53"))).toBe(false);
    }
  });

  test("open egress: the resolver is derived too, but no allowlist rule is added", () => {
    const out = run(vultr, null);
    expect(out).toEqual(["resolver=108.61.10.10"]);
  });

  test("the BLOCKED_V4 rejects still come before any DNS accept", () => {
    const s = renderUserData({ ...input, egressHosts: ["app.example.com"] });
    expect(s.indexOf("for net in")).toBeLessThan(s.indexOf("--dport 53"));
    expect(s.indexOf("LAB_RESOLVER=$LAB_RESOLVER")).toBeGreaterThan(s.indexOf(DNS_BEGIN));
  });
});

describe("the PAI section", () => {
  const tree = skillTree();
  const paiSha256 = tree.archive.sha256;

  test("only for a job with PAI skills; the worker is told where the checked tree is", () => {
    const none = renderUserData(input);
    expect(none).not.toContain(PAI_BEGIN);
    expect(none).not.toContain("/w/pai");
    expect(none).not.toContain("LAB_PAI_STAGED");
    const s = renderUserData({ ...input, paiSha256 });
    expect(s).toContain(`PAI_SHA256='${paiSha256}'`);
    expect(s).toContain('echo "$PAI_SHA256  $DIR/pai.tar.gz" | sha256sum -c -');
    expect(s).toContain("LAB_PAI_STAGED=$PAI_DIR\nLAB_PAI_STAGED_SHA256=$PAI_SHA256\nENVEOF");
    // After the worker program is checked, before the token file is removed and the worker runs.
    expect(s.indexOf(PAI_BEGIN)).toBeGreaterThan(s.indexOf('$DIR/runner.js" | sha256sum -c -'));
    expect(s.indexOf(PAI_END)).toBeLessThan(s.indexOf("rm -f /root/.lab-curl"));
    const file = join(mkdtempSync(join(tmpdir(), "lab-ci-")), "user-data.sh");
    writeFileSync(file, s);
    expect(Bun.spawnSync(["bash", "-n", file]).exitCode).toBe(0);
    expect(() => renderUserData({ ...input, paiSha256: "x'; id" })).toThrow();
  });

  /** Runs the real section against a server that serves `bytes` at /w/pai. */
  async function run(bytes: Uint8Array) {
    const dir = mkdtempSync(join(tmpdir(), "lab-ci-pai-"));
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (r) => {
        seen.push(`${new URL(r.url).pathname} ${r.headers.get("authorization")}`);
        return new Response(bytes);
      },
    });
    let section = renderUserData({ ...input, paiSha256 });
    section = section.slice(section.indexOf(PAI_BEGIN), section.indexOf(PAI_END));
    section = section
      .replaceAll("/root/.lab-curl", join(dir, "curl.cfg"))
      .replaceAll(VM_PAI_DIR, join(dir, "pai"));
    writeFileSync(join(dir, "curl.cfg"), 'header = "Authorization: Bearer enroll-1"\n');
    writeFileSync(
      join(dir, "pai.sh"),
      `set -Eeuo pipefail\numask 077\nDIR='${dir}'\nCONTROL_URL='http://127.0.0.1:${server.port}'\n${section}`,
    );
    const r = Bun.spawn({ cmd: ["bash", join(dir, "pai.sh")], stdout: "pipe", stderr: "pipe" });
    const code = await r.exited;
    server.stop(true);
    return { code, dir, seen, log: await new Response(r.stderr).text() };
  }

  test("downloads with the token file, checks, unpacks readable and unwritable", async () => {
    const { code, dir, seen, log } = await run(tree.archive.bytes);
    expect(log).toBe("");
    expect(code).toBe(0);
    expect(seen).toEqual(["/w/pai Bearer enroll-1"]);
    const pai = join(dir, "pai");
    expect(readFileSync(join(pai, "skills/with-refs/references/guide.md"), "utf8")).toContain(
      PAI_MARKERS.reference,
    );
    // Under umask 077 too: everyone may read, nobody may write.
    expect(lstatSync(join(pai, "skills/with-refs/references")).mode & 0o777).toBe(0o555);
    expect(lstatSync(join(pai, "skills/with-refs/SKILL.md")).mode & 0o777).toBe(0o444);
    expect(lstatSync(join(pai, "skills/with-refs/scripts/run.sh")).mode & 0o777).toBe(0o555);
    unlockTree(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a changed archive fails start-up before anything is unpacked", async () => {
    const bad = new Uint8Array(tree.archive.bytes);
    bad[100] = (bad[100] ?? 0) ^ 0xff;
    const { code, dir, log } = await run(bad);
    expect(code).not.toBe(0);
    expect(log).toContain("checksum did NOT match");
    expect(() => lstatSync(join(dir, "pai"))).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the image check section", () => {
  function run(mutate: (files: Record<string, string>) => void = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), "lab-image-"));
    const programs: Record<string, string> = { bun: "fake bun", claude: "fake claude" };
    for (const name of Object.keys(WORKER_IMAGE.tools)) programs[name] = `fake ${name}`;
    mutate(programs);
    mkdirSync(join(dir, "image"));
    mkdirSync(join(dir, "tools"));
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    let section = renderUserData(input);
    section = section.slice(section.indexOf(IMAGE_CHECK_BEGIN), section.indexOf(IMAGE_CHECK_END));
    // The real section, pointed at a temporary folder, expecting the checksums of fake programs.
    section = section
      .replaceAll(WORKER_IMAGE.dir, join(dir, "image"))
      .replaceAll(WORKER_IMAGE.toolsDir, join(dir, "tools"))
      .replaceAll(WORKER_IMAGE.manifest, join(dir, "manifest.json"))
      .replaceAll(WORKER_IMAGE.bun.sha256, sha("fake bun"))
      .replaceAll(WORKER_IMAGE.claudeCode.sha256, sha("fake claude"));
    for (const [name, t] of Object.entries(WORKER_IMAGE.tools))
      section = section.replaceAll(t.sha256, sha(`fake ${name}`));
    writeFileSync(join(dir, "image/bun"), programs.bun as string);
    writeFileSync(join(dir, "image/claude"), programs.claude as string);
    for (const name of Object.keys(WORKER_IMAGE.tools))
      writeFileSync(join(dir, "tools", name), programs[name] as string);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ imageVersion: programs.version ?? WORKER_IMAGE.version }),
    );
    writeFileSync(join(dir, "check.sh"), `set -Eeuo pipefail\n${section}`);
    const r = Bun.spawnSync(["bash", join(dir, "check.sh")]);
    rmSync(dir, { recursive: true, force: true });
    return r.exitCode;
  }
  test("passes on the expected image", () => expect(run()).toBe(0));
  test("fails on a changed tool", () => expect(run((p) => (p.httpx = "evil httpx"))).not.toBe(0));
  test("fails on a changed Claude Code", () => expect(run((p) => (p.claude = "evil"))).not.toBe(0));
  test("fails on another image version", () => expect(run((p) => (p.version = "0"))).not.toBe(0));
});

describe("pins stay in step", () => {
  const build = readFileSync(join(ROOT, "image/build.sh"), "utf8");
  test("image/build.sh installs exactly what src/image.ts pins", () => {
    const I = WORKER_IMAGE;
    for (const value of [
      `IMAGE_VERSION='${I.version}'`,
      `IMAGE_DIR='${I.dir}'`,
      `TOOLS_DIR='${I.toolsDir}'`,
      `IMAGE_MANIFEST='${I.manifest}'`,
      `LAB_USER='${I.user}'`,
      `BUN_VERSION='${I.bun.version}'`,
      `BUN_URL='${I.bun.url}'`,
      `BUN_ZIP_SHA256='${I.bun.zipSha256}'`,
      `BUN_SHA256='${I.bun.sha256}'`,
      `CLAUDE_CODE_VERSION='${I.claudeCode.version}'`,
      `CLAUDE_CODE_URL='${I.claudeCode.url}'`,
      `CLAUDE_CODE_INTEGRITY='${I.claudeCode.npmIntegrity}'`,
      `CLAUDE_CODE_SHA256='${I.claudeCode.sha256}'`,
      ...Object.entries(I.tools).map(
        ([n, t]) => `${n} ${t.version} ${t.url} ${t.zipSha256} ${t.sha256}`,
      ),
      `WORDLISTS_DIR='${I.wordlistsDir}'`,
      ...Object.entries(I.wordlists).map(([rel, w]) => `${rel} ${w.url} ${w.sha256}`),
      `NUCLEI_TEMPLATES_REPO='${I.nucleiTemplates.repo}'`,
      `NUCLEI_TEMPLATES_TAG='${I.nucleiTemplates.tag}'`,
      `NUCLEI_TEMPLATES_COMMIT='${I.nucleiTemplates.commit}'`,
    ]) {
      expect(build).toContain(value);
    }
    // Nothing pinned in build.sh that image.ts does not know about.
    const toolLines = build.split('TOOLS="')[1]?.split('"')[0] ?? "";
    const names = toolLines
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ")[0]);
    expect(names.sort()).toEqual(Object.keys(I.tools).sort());
    expect(readFileSync(join(ROOT, "image/worker-runtime.pkr.hcl"), "utf8")).toContain(
      `default = "${I.version}"`,
    );
  });
  test("build.sh is valid bash and hardens only when TARGET_ENV=vm", () => {
    expect(Bun.spawnSync(["bash", "-n", join(ROOT, "image/build.sh")]).exitCode).toBe(0);
    expect(build).toMatch(/^TARGET_ENV="\$\{TARGET_ENV:-vm\}"$/m);
    const gate = build.indexOf('if [ "$TARGET_ENV" = vm ]; then');
    expect(gate).toBeGreaterThan(0);
    // The core phase (installs, manifest, user) comes before the gate; every hardening step after.
    for (const core of ["apt-get install", "sha256sum -c", 'IMAGE_MANIFEST" <<EOF', "useradd"])
      expect(build.indexOf(core)).toBeLessThan(gate);
    for (const vmOnly of [
      "systemctl disable ssh.socket",
      "unattended-upgrades.service",
      "/etc/ssh/ssh_host_*",
      "authorized_keys",
      "cloud-init clean",
    ])
      expect(build.indexOf(vmOnly)).toBeGreaterThan(gate);
  });
  test("the Containerfile runs build.sh for the container target, as the lab user", () => {
    const cf = readFileSync(join(ROOT, "image/Containerfile"), "utf8");
    expect(cf).toMatch(/^FROM docker\.io\/library\/ubuntu:24\.04$/m);
    expect(cf).toContain("TARGET_ENV=container bash /tmp/worker-runtime-build/build.sh");
    expect(cf).toMatch(new RegExp(`^USER ${WORKER_IMAGE.user}$`, "m"));
    for (const dir of [WORKER_IMAGE.dir, WORKER_IMAGE.toolsDir, WORKER_IMAGE.wordlistsDir])
      expect(cf).toContain(dir);
    for (const script of ["image/verify-env.sh"])
      expect(Bun.spawnSync(["bash", "-n", join(ROOT, script)]).exitCode).toBe(0);
  });
  test("the image's Claude Code is the one the installed Agent SDK runs", async () => {
    const pkg = await Bun.file(
      join(ROOT, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
    ).json();
    expect(pkg.version).toBe(WORKER_IMAGE.claudeCode.npmVersion);
    const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");
    expect(lock).toContain(WORKER_IMAGE.claudeCode.npmIntegrity);
  });
  test("the SDK's own Claude Code program has the pinned checksum", () => {
    const bin = join(ROOT, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude");
    const sha = createHash("sha256").update(readFileSync(bin)).digest("hex");
    expect(sha).toBe(WORKER_IMAGE.claudeCode.sha256);
  }, 30_000); // hashes a ~200 MB binary: 5 s is too tight on a busy machine
});
