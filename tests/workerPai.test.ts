// The worker's side of PAI delivery: the archive is checked before it is used, unpacked
// read-only, staged as skills (subfolders included), and Read stays inside the job's skills.
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeEnv, stageSkills } from "../src/worker/agent";
import { decide, hookPolicy } from "../src/worker/hooks";
import { lockTree, obtainPai, unlockTree } from "../src/worker/pai";
import { PAI_COMMIT, PAI_MARKERS, PAI_USABLE, skillTree } from "./helpers";

const tree = skillTree();
const pin = { commit: PAI_COMMIT, sha256: tree.archive.sha256, skills: PAI_USABLE };
const dirs: string[] = [];
const jobDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lab-wpai-")));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) {
    unlockTree(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});
const serve =
  (bytes: Uint8Array, status = 200) =>
  async (method: string, path: string) => {
    expect([method, path]).toEqual(["GET", "/w/pai"]);
    return new Response(bytes, { status });
  };
const writable = (path: string) => (lstatSync(path).mode & 0o222) !== 0;

describe("obtainPai", () => {
  test("checks the archive, unpacks it into the job folder, and makes it read-only", async () => {
    const job = jobDir();
    const dir = await obtainPai(pin, job, serve(tree.archive.bytes));
    expect(dir).toBe(join(job, "pai"));
    expect(readFileSync(join(dir, "skills/with-refs/references/guide.md"), "utf8")).toContain(
      PAI_MARKERS.reference,
    );
    expect(existsSync(join(dir, ".git"))).toBe(false);
    for (const path of ["", "skills", "skills/with-refs/references", "skills/with-refs/SKILL.md"])
      expect(writable(join(dir, path))).toBe(false);
    expect(lstatSync(join(dir, "skills/with-refs/scripts/run.sh")).mode & 0o777).toBe(0o555);
  });

  test("a changed archive is refused before anything is unpacked", async () => {
    const job = jobDir();
    const tampered = new Uint8Array(tree.archive.bytes);
    tampered[tampered.length - 20] = (tampered[tampered.length - 20] ?? 0) ^ 0xff;
    await expect(obtainPai(pin, job, serve(tampered))).rejects.toThrow(
      `PAI archive checksum mismatch: expected ${pin.sha256}`,
    );
    expect(existsSync(join(job, "pai"))).toBe(false);
    await expect(obtainPai(pin, job, serve(new Uint8Array(), 403))).rejects.toThrow(
      "PAI archive refused: HTTP 403",
    );
  });

  test("a VM's tree is used only if it is the one the task names", async () => {
    const staged = jobDir();
    await expect(
      obtainPai(pin, jobDir(), serve(new Uint8Array()), { dir: staged, sha256: "b".repeat(64) }),
    ).rejects.toThrow("is not the one the task names");
    await expect(
      obtainPai(pin, jobDir(), serve(new Uint8Array()), { dir: staged, sha256: null }),
    ).rejects.toThrow("sha256 unknown");
    expect(
      await obtainPai(pin, jobDir(), serve(new Uint8Array()), { dir: staged, sha256: pin.sha256 }),
    ).toBe(staged);
  });

  test("a read-only tree can be deleted once unlocked", async () => {
    const job = jobDir();
    await obtainPai(pin, job, serve(tree.archive.bytes));
    unlockTree(join(job, "pai"));
    rmSync(job, { recursive: true, force: true });
    expect(existsSync(job)).toBe(false);
    unlockTree(join(job, "pai")); // a missing tree is fine
  });

  test("lockTree refuses anything but files and folders", () => {
    const dir = jobDir();
    mkdirSync(join(dir, "a"));
    symlinkSync("/etc/hostname", join(dir, "a/link"));
    expect(() => lockTree(dir)).toThrow("not a plain file or folder");
  });
});

describe("staging PAI skills", () => {
  const job = jobDir();
  let paiDir = "";
  let plugin = "";
  test("the job's PAI skill folders are copied whole into the plugin, read-only", async () => {
    paiDir = await obtainPai(pin, job, serve(tree.archive.bytes));
    plugin = stageSkills(
      [{ name: "probe-notes", files: { "SKILL.md": "---\nname: p\ndescription: d\n---\n" } }],
      job,
      { dir: paiDir, skills: ["with-refs", "pai-notes"] },
    ) as string;
    const skills = join(plugin, "skills");
    expect(readFileSync(join(skills, "with-refs/references/guide.md"), "utf8")).toContain(
      PAI_MARKERS.reference,
    );
    expect(existsSync(join(skills, "with-refs/scripts/run.sh"))).toBe(true);
    expect(existsSync(join(skills, "pai-notes/EXTRA.md"))).toBe(true);
    expect(existsSync(join(skills, "probe-notes/SKILL.md"))).toBe(true);
    // Only the job's skills: not the rest of the tree, and not its agents/ folder.
    expect(existsSync(join(skills, "with-script"))).toBe(false);
    expect(existsSync(join(plugin, "agents"))).toBe(false);
    expect(writable(join(skills, "with-refs/references/guide.md"))).toBe(false);
    expect(stageSkills([], jobDir(), { dir: paiDir, skills: [] })).toBeNull();
    expect(() => stageSkills([], jobDir(), { dir: paiDir, skills: ["../agents"] })).toThrow(
      "is not allowed",
    );
  });

  test("Read: the staged skills and $PAI_DIR, nothing else", () => {
    const policy = hookPolicy(
      ["probe-notes", "with-refs", "pai-notes"],
      [],
      [join(plugin, "skills"), paiDir],
    );
    const read = (file_path: string) => decide(policy, "Read", { file_path });
    expect(read(join(plugin, "skills/with-refs/references/guide.md"))).toEqual({ allow: true });
    expect(read(join(paiDir, "skills/with-refs/references/guide.md"))).toEqual({ allow: true });
    expect(read(join(paiDir, "agents/helper.md"))).toEqual({ allow: true });
    for (const path of [
      `${paiDir}/skills/with-refs/../../../outside.md`, // not plain
      join(paiDir, "skills/with-refs"), // a folder
      "/etc/passwd",
    ])
      expect(read(path)).toMatchObject({ allow: false });
    // $PAI_DIR is not writable through the file tools.
    expect(
      decide(policy, "Write", { file_path: join(paiDir, "CLAUDE.md"), content: "x" }),
    ).toMatchObject({ allow: false });
    // Skills by their plugin name only; Claude Code's bundled ones are never the job's.
    expect(decide(policy, "Skill", { skill: "lab:with-refs" })).toEqual({ allow: true });
    for (const skill of ["lab:with-script", "with-refs", "update-config", "debug", "lab:debug"])
      expect(decide(policy, "Skill", { skill })).toMatchObject({ allow: false });
  });
});

test("Claude Code's environment: tools on PATH, PAI_DIR only with PAI, PAI_HISTORY_DIR always", () => {
  const paths = {
    toolsBin: "/opt/tools/bin",
    wordlistsDir: "/opt/wordlists",
    paiDir: "/j/pai",
    paiHistory: "/j/pai-history",
  };
  const env = claudeEnv("k", "http://cp/w/llm", "/h", "/c", paths);
  expect(env).toMatchObject({
    PATH: "/opt/tools/bin:/opt/worker-runtime-image:/usr/bin:/bin",
    TOOLS_BIN: "/opt/tools/bin",
    WORDLISTS_DIR: "/opt/wordlists",
    PAI_DIR: "/j/pai",
    PAI_HISTORY_DIR: "/j/pai-history",
    ANTHROPIC_API_KEY: "k",
    ANTHROPIC_BASE_URL: "http://cp/w/llm",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  });
  const none = claudeEnv("k", "http://cp/w/llm", "/h", "/c", { ...paths, paiDir: null });
  expect(Object.keys(none)).not.toContain("PAI_DIR");
  expect(none.PAI_HISTORY_DIR).toBe("/j/pai-history");
  // Model settings cannot replace the lab's own variables.
  const over = claudeEnv("k", "u", "/h", "/c", paths, {
    CLAUDE_CODE_EFFORT_LEVEL: "high",
  } as never);
  expect(over.PATH).toBe(env.PATH);
});
