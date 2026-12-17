import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageSkills } from "../src/worker/agent";
import { type Decision, decide, hookPolicy } from "../src/worker/hooks";

const jobDir = realpathSync(mkdtempSync(join(tmpdir(), "lab-hooks-")));
afterAll(() => rmSync(jobDir, { recursive: true, force: true }));
const plugin = stageSkills(
  [
    {
      name: "recon-notes",
      files: { "SKILL.md": "---\nname: recon-notes\ndescription: x\n---\nhi", "ref.md": "r" },
    },
  ],
  jobDir,
) as string;
const root = join(plugin, "skills");
const work = join(jobDir, "work");
const history = join(jobDir, "pai-history");
const paiDir = join(jobDir, "pai");
for (const dir of [work, history, join(paiDir, "skills/x")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(work, "notes.txt"), "n");
writeFileSync(join(paiDir, "skills/x/SKILL.md"), "s");
const outside = join(jobDir, "outside.txt");
writeFileSync(outside, "secret");
const policy = hookPolicy(["recon-notes"], [work, history], [root, paiDir]);

describe("stageSkills", () => {
  test("writes a plugin with skills only", async () => {
    expect(await Bun.file(join(plugin, ".claude-plugin/plugin.json")).json()).toMatchObject({
      name: "lab",
    });
    expect(await Bun.file(join(root, "recon-notes/SKILL.md")).text()).toContain("recon-notes");
  });
  test("refuses unexpected file names", () => {
    const dir = mkdtempSync(join(tmpdir(), "lab-hooks-"));
    expect(() => stageSkills([{ name: "x", files: { "../evil.md": "" } }], dir)).toThrow(
      "unexpected file name",
    );
    expect(() => stageSkills([{ name: "x", files: { "run.sh": "" } }], dir)).toThrow(
      "unexpected file name",
    );
    rmSync(dir, { recursive: true, force: true });
  });
  test("no skills, no plugin", () => expect(stageSkills([], jobDir)).toBeNull());
});

describe("decide", () => {
  const allow: Decision = { allow: true };
  test("the lab's MCP tools with exactly their fields", () => {
    const evidence = { kind: "finding", target: "app.lab.test", title: "t", detail: "d" };
    expect(decide(policy, "mcp__lab__evidence", evidence)).toEqual(allow);
    expect(
      decide(policy, "mcp__lab__evidence", { ...evidence, proof: "p", url: "u", severity: "low" }),
    ).toEqual(allow);
    expect(decide(policy, "mcp__lab__evidence", { ...evidence, kind: "rumour" })).toMatchObject({
      allow: false,
    });
    expect(decide(policy, "mcp__lab__evidence", { ...evidence, extra: 1 })).toMatchObject({
      allow: false,
    });
    expect(decide(policy, "mcp__lab__done", { summary: "s" })).toEqual(allow);
    for (const gone of ["mcp__lab__httpx", "mcp__lab__note", "mcp__other__x"])
      expect(decide(policy, gone, {})).toMatchObject({ allow: false });
  });

  test("Bash: a command, no background shells", () => {
    expect(decide(policy, "Bash", { command: "httpx -version" })).toEqual(allow);
    expect(decide(policy, "Bash", { command: "id", description: "who", timeout: 60_000 })).toEqual(
      allow,
    );
    expect(decide(policy, "Bash", { command: "sleep 9", run_in_background: true })).toMatchObject({
      allow: false,
    });
    expect(decide(policy, "Bash", {})).toMatchObject({ allow: false });
  });

  test("skills of the job only, by their plugin name", () => {
    expect(decide(policy, "Skill", { skill: "recon-notes" })).toMatchObject({ allow: false });
    expect(decide(policy, "Skill", { skill: "update-config" })).toMatchObject({ allow: false });
    expect(decide(policy, "Skill", { skill: "lab:recon-notes", args: "x" })).toEqual(allow);
    expect(decide(policy, "Skill", { skill: "other:recon-notes" })).toMatchObject({ allow: false });
    expect(decide(policy, "Skill", { name: "recon-notes" })).toMatchObject({ allow: false });
  });

  test("Write and Edit: the work folder and $PAI_HISTORY_DIR only", () => {
    const write = (file_path: string) => decide(policy, "Write", { file_path, content: "x" });
    expect(write(join(work, "new.txt"))).toEqual(allow);
    expect(write(join(work, "sub/dir/new.txt"))).toEqual(allow); // folders made on the way
    expect(write(join(history, "kept.json"))).toEqual(allow);
    expect(write(join(work, "notes.txt"))).toEqual(allow);
    for (const path of [
      outside,
      join(root, "recon-notes/SKILL.md"), // the staged skills
      join(paiDir, "skills/x/SKILL.md"), // $PAI_DIR
      "/opt/tools/bin/httpx",
      "/opt/wordlists/x.txt",
      "/etc/passwd",
      `${work}/../outside.txt`, // not plain
      "notes.txt", // not absolute
      work, // a folder
    ])
      expect(write(path)).toMatchObject({ allow: false });
    const edit = (file_path: string) =>
      decide(policy, "Edit", { file_path, old_string: "n", new_string: "m" });
    expect(edit(join(work, "notes.txt"))).toEqual(allow);
    expect(edit(join(work, "missing.txt"))).toMatchObject({ allow: false });
    expect(edit(outside)).toMatchObject({ allow: false });
    expect(
      decide(policy, "Write", { file_path: join(work, "a"), content: "x", mode: 1 }),
    ).toMatchObject({ allow: false });
  });

  test("links out of a root are refused, for files and folders", () => {
    symlinkSync(outside, join(work, "link.txt"));
    symlinkSync(jobDir, join(work, "linkdir"));
    expect(decide(policy, "Read", { file_path: join(work, "link.txt") })).toMatchObject({
      allow: false,
      reason: "symbolic links are refused",
    });
    expect(
      decide(policy, "Write", { file_path: join(work, "link.txt"), content: "x" }),
    ).toMatchObject({ allow: false });
    expect(
      decide(policy, "Write", { file_path: join(work, "linkdir/outside2.txt"), content: "x" }),
    ).toMatchObject({ allow: false });
    expect(decide(policy, "Glob", { pattern: "*", path: join(work, "linkdir") })).toMatchObject({
      allow: false,
    });
  });

  test("Read, Glob and Grep: the work folder, $PAI_HISTORY_DIR, the skills and $PAI_DIR", () => {
    const read = (file_path: string) => decide(policy, "Read", { file_path });
    expect(read(join(work, "notes.txt"))).toEqual(allow);
    expect(read(join(root, "recon-notes/ref.md"))).toEqual(allow);
    expect(read(join(paiDir, "skills/x/SKILL.md"))).toEqual(allow);
    expect(read(outside)).toMatchObject({ allow: false });
    expect(read("/etc/passwd")).toMatchObject({ allow: false });
    expect(read(`${root}/recon-notes/../../../../etc/passwd`)).toMatchObject({ allow: false });
    expect(read(join(root, "recon-notes"))).toMatchObject({ allow: false, reason: "not a file" });

    expect(decide(policy, "Glob", { pattern: "**/*.md" })).toEqual(allow); // in the work folder
    expect(decide(policy, "Glob", { pattern: "**/*.md", path: paiDir })).toEqual(allow);
    expect(decide(policy, "Glob", { pattern: "/etc/*" })).toMatchObject({ allow: false });
    expect(decide(policy, "Glob", { pattern: "../**" })).toMatchObject({ allow: false });
    expect(decide(policy, "Glob", { pattern: "*", path: "/etc" })).toMatchObject({ allow: false });

    expect(decide(policy, "Grep", { pattern: "x", path: paiDir, output_mode: "content" })).toEqual(
      allow,
    );
    expect(decide(policy, "Grep", { pattern: "n", path: join(work, "notes.txt") })).toEqual(allow);
    expect(decide(policy, "Grep", { pattern: "x", path: "/home" })).toMatchObject({ allow: false });
    expect(decide(policy, "Grep", { pattern: "x", glob: "../*" })).toMatchObject({ allow: false });
  });

  test("Agent with a task; nothing else", () => {
    expect(decide(policy, "Agent", { description: "d", prompt: "p", subagent_type: "x" })).toEqual(
      allow,
    );
    expect(decide(policy, "Task", { description: "d", prompt: "p" })).toEqual(allow);
    expect(decide(policy, "Agent", {})).toMatchObject({ allow: false });
  });

  test.each([
    "WebFetch",
    "WebSearch",
    "NotebookEdit",
    "MultiEdit",
    "TodoWrite",
    "KillShell",
    "BashOutput",
    "mcp__other__x",
  ])("%s is refused", (name) => expect(decide(policy, name, {})).toMatchObject({ allow: false }));
  test("no tool name", () => expect(decide(policy, undefined, {})).toMatchObject({ allow: false }));
});
