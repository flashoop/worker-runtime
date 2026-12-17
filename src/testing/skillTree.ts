// A test skill tree and its archive, the way a control plane serves one (`GET /w/pai`): a
// deterministic gzipped tar of the tree without `.git`. Test fixture only; packing real trees is
// the control plane's job.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PAI_COMMIT = "a".repeat(40);
/** Text only found in the fixture tree's files: it must never travel in a task or a run file. */
export const PAI_MARKERS = {
  notes: "PAI-NOTES-MARKER",
  withRefs: "WITH-REFS-SKILL-MARKER-5d1e",
  reference: "PAI-REFERENCE-MARKER-91c2",
};
/** The fixture tree's skills a control plane would serve. */
export const PAI_USABLE = ["pai-notes", "too-big", "with-refs", "with-script"];

const skillText = (name: string, body = "Notes.") =>
  `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n\n${body}\n`;

/** Packs a tree as a control plane does: sorted, owner 0, mtime 0, without .git, gzip -9. */
export function packSkillTree(root: string): { bytes: Uint8Array; sha256: string } {
  const tar = Bun.spawnSync({
    cmd: [
      "tar",
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=a+rX,u+w,go-w",
      "--exclude=./.git",
      "-C",
      root,
      "-cf",
      "-",
      ".",
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tar.exitCode !== 0) throw new Error(`could not pack ${root}: ${tar.stderr.toString()}`);
  const bytes = Bun.gzipSync(new Uint8Array(tar.stdout), { level: 9 });
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * A skill tree with subfolders (references/, scripts/), one skill over 64 KiB, an agents/
 * folder and a .git folder, plus its archive.
 */
export function skillTree(): { dir: string; archive: { bytes: Uint8Array; sha256: string } } {
  const dir = mkdtempSync(join(tmpdir(), "runtime-skills-"));
  const write = (rel: string, text: string, mode = 0o644) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
    chmodSync(join(dir, rel), mode);
  };
  write("skills/pai-notes/SKILL.md", skillText("pai-notes", PAI_MARKERS.notes));
  write("skills/pai-notes/EXTRA.md", "More notes.\n");
  write(
    "skills/with-refs/SKILL.md",
    skillText(
      "with-refs",
      `${PAI_MARKERS.withRefs}\nRead references/guide.md in this skill's folder before probing.`,
    ),
  );
  write("skills/with-refs/references/guide.md", `# Guide\n\n${PAI_MARKERS.reference}\n`);
  write("skills/with-refs/scripts/run.sh", "#!/bin/sh\necho run\n", 0o755);
  write("skills/with-script/SKILL.md", skillText("with-script"));
  write("skills/with-script/scripts/run.py", "print('x')\n");
  write("skills/too-big/SKILL.md", skillText("too-big", "x".repeat(70 * 1024)));
  write("agents/helper.md", "---\nname: helper\ndescription: An agent.\n---\nHelp.\n");
  write("scripts/new-target.sh", '#!/bin/sh\nmkdir -p "$PAI_HISTORY_DIR/x"\n', 0o755);
  write("CLAUDE.md", "# Skills\n");
  write(".git/HEAD", "ref: refs/heads/main\n");
  return { dir, archive: packSkillTree(dir) };
}
