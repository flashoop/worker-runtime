// The PreToolUse decision. Bash runs freely (the VM firewall, file ownership and the control
// plane's budget are what hold it); the file tools are kept to the job's own folders; skills to
// the job's own; the lab's MCP tools to their exact fields. Anything else is refused. It never
// throws.
//
// These path rules keep the file tools tidy: they are not a boundary Bash could not cross. What
// must stay unchanged (the PAI tree, the tools, the wordlists) is owned by root on the VM.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { z } from "zod";
import { SKILL_PLUGIN } from "../protocol";
import { DONE_SHAPE, EVIDENCE_SHAPE } from "./toolsMcp";

export type Decision = { allow: true } | { allow: false; reason: string };

export type HookPolicy = {
  /** The job's skill names (bare, without the plugin prefix). */
  skills: ReadonlySet<string>;
  /** Real paths Write and Edit may change files under: `<jobDir>/work`, `$PAI_HISTORY_DIR`. */
  writeRoots: readonly string[];
  /** Real paths Read, Glob and Grep may look under: the write roots, staged skills, `$PAI_DIR`. */
  readRoots: readonly string[];
};

export const PLUGIN_NAME = SKILL_PLUGIN;

const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

export function hookPolicy(
  skills: readonly string[],
  writeRoots: readonly string[],
  readRoots: readonly string[],
): HookPolicy {
  const w = writeRoots.map(real);
  return { skills: new Set(skills), writeRoots: w, readRoots: [...w, ...readRoots.map(real)] };
}

const MCP: Record<string, z.ZodType> = {
  mcp__lab__evidence: z.object(EVIDENCE_SHAPE).strict(),
  mcp__lab__done: z.object(DONE_SHAPE).strict(),
};
const SkillInput = z
  .object({ skill: z.string().max(100), args: z.string().max(2000).optional() })
  .strict();
/** No run_in_background: a shell left running could outlive the session. */
const BashInput = z
  .object({
    command: z.string().min(1).max(20_000),
    description: z.string().max(500).optional(),
    timeout: z.number().int().min(1).max(600_000).optional(),
  })
  .strict();
const ReadInput = z
  .object({
    file_path: z.string().max(1000),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
    pages: z.string().max(100).optional(),
  })
  .strict();
const WriteInput = z.object({ file_path: z.string().max(1000), content: z.string() }).strict();
const EditInput = z
  .object({
    file_path: z.string().max(1000),
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  })
  .strict();
const GlobInput = z.object({ pattern: z.string().max(500), path: z.string().max(1000).optional() });
/** Grep has many display options; only where it looks matters here. */
const GrepInput = z
  .object({
    pattern: z.string().max(2000),
    path: z.string().max(1000).optional(),
    glob: z.string().max(500).optional(),
  })
  .passthrough();
const AgentInput = z
  .object({ description: z.string().max(500), prompt: z.string().max(50_000) })
  .passthrough();

const under = (path: string, roots: readonly string[]) =>
  roots.some((root) => path === root || path.startsWith(root + sep));

/**
 * Why `path` may not be used, or null. It must be absolute and plain (no `..`), and every part of
 * it that exists must be its own real path (no links), inside one of `roots`. A file that does
 * not exist yet is checked through the nearest folder above it that does.
 */
function pathProblem(
  path: string,
  roots: readonly string[],
  want: "file" | "dir" | "any" | "new-or-file",
): string | null {
  if (!isAbsolute(path) || resolve(path) !== path) return "the path must be absolute and plain";
  if (!under(path, roots)) return "outside the folders this tool may use";
  let existing = path;
  while (!existsSync(existing)) {
    if (want !== "new-or-file") return "no such file or folder";
    existing = dirname(existing);
  }
  if (realpathSync(existing) !== existing) return "symbolic links are refused";
  if (!under(existing, roots)) return "outside the folders this tool may use";
  if (existing !== path) return null; // a new file in a real folder inside a root
  const stat = lstatSync(path);
  if (want === "dir" && !stat.isDirectory()) return "not a folder";
  if ((want === "file" || want === "new-or-file") && !stat.isFile()) return "not a file";
  return null;
}

/** A glob that could climb out of its folder. */
const unsafeGlob = (pattern: string) =>
  pattern.startsWith("/") || pattern.split("/").includes("..");

export function decide(policy: HookPolicy, toolName: unknown, input: unknown): Decision {
  const no = (reason: string): Decision => ({ allow: false, reason });
  const ok: Decision = { allow: true };
  const check = (problem: string | null) => (problem ? no(problem) : ok);
  if (typeof toolName !== "string") return no("no tool name");
  const mcp = MCP[toolName];
  if (mcp)
    return mcp.safeParse(input).success ? ok : no(`input of ${toolName} does not match its fields`);
  switch (toolName) {
    case "Bash": {
      const r = BashInput.safeParse(input);
      return r.success
        ? ok
        : no("Bash takes a command (and description, timeout) only; no background shells");
    }
    case "Skill": {
      const r = SkillInput.safeParse(input);
      if (!r.success) return no("unexpected Skill input");
      // Only by the plugin's name: a bare name could also be one of Claude Code's own bundled
      // skills (update-config, debug, ...), which the session lists too.
      const prefix = `${PLUGIN_NAME}:`;
      const name = r.data.skill.startsWith(prefix) ? r.data.skill.slice(prefix.length) : null;
      return name !== null && policy.skills.has(name)
        ? ok
        : no(`skill ${r.data.skill} is not a skill of this job (call them as ${prefix}<name>)`);
    }
    case "Read": {
      const r = ReadInput.safeParse(input);
      if (!r.success) return no("unexpected Read input");
      return check(pathProblem(r.data.file_path, policy.readRoots, "file"));
    }
    case "Write": {
      const r = WriteInput.safeParse(input);
      if (!r.success) return no("unexpected Write input");
      return check(pathProblem(r.data.file_path, policy.writeRoots, "new-or-file"));
    }
    case "Edit": {
      const r = EditInput.safeParse(input);
      if (!r.success) return no("unexpected Edit input");
      return check(pathProblem(r.data.file_path, policy.writeRoots, "file"));
    }
    case "Glob":
    case "Grep": {
      const r = (toolName === "Glob" ? GlobInput : GrepInput).safeParse(input);
      if (!r.success) return no(`unexpected ${toolName} input`);
      const { path } = r.data as { path?: string };
      const pattern = toolName === "Glob" ? (r.data as { pattern: string }).pattern : undefined;
      const glob = pattern ?? (r.data as { glob?: string }).glob;
      if (glob && unsafeGlob(glob)) return no("the pattern must stay inside its folder");
      // Without a path, both look in the session's folder, <jobDir>/work.
      const want = toolName === "Glob" ? "dir" : "any";
      return path ? check(pathProblem(path, policy.readRoots, want)) : ok;
    }
    // Claude Code 2.1 lists the Agent tool under its older name, Task.
    case "Agent":
    case "Task": {
      return AgentInput.safeParse(input).success ? ok : no("unexpected Agent input");
    }
    default:
      return no(`tool ${toolName} is not allowed`);
  }
}
