// WorkerProtocol v1: the shapes a worker and a control plane agree on, and nothing else. It knows
// no model list, price table or provider list: those are the control plane's business.
//
// Endpoints (the worker's side of the control plane; all JSON unless noted):
//   GET  /w/bundle                         the worker's JS bundle (VMs check its sha256)
//   POST /w/register                       enrollment token -> { token, modelToken }; body
//                                          { jobId, protocolVersion }; 409 protocol_mismatch
//   GET  /w/jobs/:id/task                  job token -> Task
//   GET  /w/pai                            job token -> the PAI archive (gzip, x-pai-sha256)
//   POST /w/jobs/:id/events                job token, EventBatch; numbered, idempotent; heartbeat
//   POST /w/jobs/:id/complete              job token, Complete; refused until all events stored
//   POST /w/jobs/:id/bootstrap-failure     enrollment token, text log; a VM's start-up failed
//   ANY  /w/llm/*                          model token only: the model proxy (Messages API)
import { z } from "zod";

/** Sent by the worker at registration; a control plane refuses any other value. */
export const PROTOCOL_VERSION = "1";

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
/** The local plugin a worker stages a job's skills in: the model calls them `lab:<name>`. */
export const SKILL_PLUGIN = "lab";
const SHA256 = /^[0-9a-f]{64}$/;
export const JOB_ID = /^job_[a-z0-9]{12,32}$/;

/** USD per million tokens. */
export const Price = z
  .object({
    input: z.number().min(0),
    output: z.number().min(0),
    cacheRead: z.number().min(0),
    cacheWrite: z.number().min(0),
  })
  .strict();
export type Price = z.infer<typeof Price>;

export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number };

/** What one turn cost in USD at a price; 0 without a price. */
export function costAt(p: Price | null | undefined, u: Usage): number {
  return p
    ? (u.input * p.input +
        u.cacheRead * p.cacheRead +
        u.cacheWrite * p.cacheWrite +
        u.output * p.output) /
        1e6
    : 0;
}

/** A model priced at 0 is free: a turn of it without usage does not stop the session. */
export const isFreePrice = (p: Price | null | undefined): boolean =>
  p != null && p.input + p.output + p.cacheRead + p.cacheWrite === 0;

/**
 * The only variables besides its own that a Claude Code session may be given, all of them
 * model and context settings (never a key); the server fills them in per backend.
 */
export const MODEL_ENV_NAMES = [
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "OPENCODE_CONSOLE_HARNESS",
] as const;
export const ModelEnv = z.partialRecord(
  z.enum(MODEL_ENV_NAMES),
  z.string().regex(/^[A-Za-z0-9._/:-]{1,64}$/),
);
export type ModelEnv = z.infer<typeof ModelEnv>;

/**
 * Short-lived, operator-controlled test-account credentials for an authorization audit. Each
 * value is a FULL HTTP header line (e.g. `Authorization: Bearer …`, `X-Token: …` or
 * `Cookie: sid=…`), so a skill can run `curl -H "$ACCT_A_AUTH"` for any mobile auth scheme. The
 * names are a fixed allowlist so a job can never smuggle an arbitrary env var into the session.
 * These are secrets: the control plane registers them with `registerSessionSecret` (redact.ts),
 * keeps them out of anything it stores, and delivers them to the worker only over the
 * authenticated task channel.
 */
export const SESSION_ENV_NAMES = ["ACCT_A_AUTH", "ACCT_B_AUTH"] as const;
export const SessionEnv = z.partialRecord(z.enum(SESSION_ENV_NAMES), z.string().min(1).max(4096));
export type SessionEnv = z.infer<typeof SessionEnv>;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const Limits = z
  .object({
    // A schema ceiling only; a control plane sets its own, lower cap.
    maxBudgetUsd: z.number().positive().max(10000),
    maxTurns: z.number().int().positive().max(500),
    /**
     * Omitted: the session has no time limit (maxTurns and the budget govern it); the server's
     * runtime cap still sets the watchdog and the VM's own shutdown, as a backstop.
     */
    runtimeSec: z
      .number()
      .int()
      .min(60)
      .max(24 * 3600)
      .optional(),
  })
  .strict();
export type Limits = z.infer<typeof Limits>;

export const SkillFiles = z
  .object({ name: z.string().regex(SKILL_NAME), files: z.record(z.string(), z.string()) })
  .strict();
export type SkillFiles = z.infer<typeof SkillFiles>;

/**
 * What a registered worker receives. It never holds a provider key: its model calls go to the
 * control plane's proxy (`/w/llm`) with its own model token, and the proxy adds the key.
 */
export const Task = z
  .object({
    jobId: z.string().regex(JOB_ID),
    agent: z.enum(["claude", "script"]),
    prompt: z.string(),
    allowedHosts: z.array(z.string()),
    limits: Limits,
    /** The job's skills whose text travels in the task (the community layer). */
    skills: z.array(SkillFiles),
    /**
     * The job's PAI skills: names only. Their files come in the PAI archive (`GET /w/pai`),
     * which the worker checks against `sha256` before it uses it. Null: none.
     */
    pai: z
      .object({
        commit: z.string().regex(/^[0-9a-f]{40}$/),
        sha256: z.string().regex(SHA256),
        skills: z.array(z.string().regex(SKILL_NAME)),
      })
      .strict()
      .nullable(),
    /** The identifying User-Agent every tool sends. */
    userAgent: z.string(),
    /**
     * Where the control plane sends the model calls. "native" (Anthropic) is the one the
     * session's own SDK can price, so it also gets the SDK's budget cap.
     */
    backend: z.string().regex(/^[a-z0-9-]{1,32}$/),
    model: z.string(),
    /** The model's price, for the worker's own budget count; null: unpriced (counts as 0). */
    price: Price.nullable(),
    effort: z.enum(EFFORTS),
    /** Model and context settings for the session (allowlisted names only). */
    modelEnv: ModelEnv,
    /**
     * Short-lived test-account credentials for an authorization audit (§A). Carried only on the
     * task the worker fetches over the authenticated channel, never stored: the worker registers
     * each value with `registerSessionSecret` on receipt and adds it to the session's env.
     */
    sessionEnv: SessionEnv.optional(),
  })
  .strict();
export type Task = z.infer<typeof Task>;

export const WorkerEvent = z
  .object({
    seq: z.number().int().min(1).max(100_000),
    type: z.string().regex(/^[a-z_]{1,32}$/),
    at: z.string().max(40),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export type WorkerEvent = z.infer<typeof WorkerEvent>;

export const EventBatch = z.object({ events: z.array(WorkerEvent).max(200) }).strict();

export const Complete = z
  .object({
    outcome: z.enum(["completed", "failed"]),
    /** The last event sequence number the worker made; refused until all are stored. */
    lastSeq: z.number().int().min(0),
    costUsd: z.number().min(0).nullable(),
    turns: z.number().int().min(0).nullable(),
    summary: z.string().max(8000).nullable(),
    error: z.string().max(2000).nullable(),
    stopReason: z.string().max(80).nullable(),
  })
  .strict();
export type Complete = z.infer<typeof Complete>;
