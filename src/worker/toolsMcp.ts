// The session's own tools, in an in-process MCP server "lab": `evidence` (a structured record for
// the reviewer and later stages) and `done`. The CLI tools are not here: the session runs them
// itself through Bash, from TOOLS_BIN.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { Task } from "../protocol";
import { redactDeep } from "../redact";

export type Emit = (type: string, data: Record<string, unknown>) => void;

export type ToolContext = {
  task: Task;
  /** Where the CLI tools are (`/opt/tools/bin` on the VM). Set by the provisioner, not the job. */
  toolsBin: string;
  /** A folder of this job's own, for the script agent's tool runs. */
  workDir: string;
  /** DNS server the tools use (the VM's local resolver); null: the tool's default. */
  resolver: string | null;
  emit: Emit;
  signal: AbortSignal;
};

/**
 * One piece of evidence: an asset, an endpoint, a technology or a finding. Sent as an `evidence`
 * event and kept in `runs/<jobId>.json` under `evidence[]`.
 */
export const EVIDENCE_SHAPE = {
  kind: z.enum(["asset", "endpoint", "tech", "finding"]),
  target: z.string().min(1).max(500).describe("The host or URL this is about."),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(4000),
  proof: z
    .string()
    .max(8000)
    .optional()
    .describe("What shows it: a command and its output, a response excerpt."),
  url: z.string().max(2000).optional(),
  severity: z.enum(["info", "low", "medium", "high", "critical"]).optional(),
};
export const DONE_SHAPE = { summary: z.string().min(1).max(8000) };

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function labMcpServer(ctx: Pick<ToolContext, "emit">, onDone: (summary: string) => void) {
  const evidence = tool(
    "evidence",
    "Record one piece of evidence for the human reviewer: an asset, endpoint, technology or finding, with what shows it. Nothing is reported anywhere automatically.",
    EVIDENCE_SHAPE,
    async (input) => {
      ctx.emit("evidence", redactDeep({ ...input }));
      return text("recorded");
    },
  );
  const done = tool(
    "done",
    "Finish the session with a short summary of what you found.",
    DONE_SHAPE,
    async ({ summary }) => {
      onDone(summary);
      return text("Session finished. Stop now.");
    },
  );
  return createSdkMcpServer({ name: "lab", tools: [evidence, done] });
}
