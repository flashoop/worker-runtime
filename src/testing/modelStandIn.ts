/**
 * A stand-in for the Anthropic Messages API on this machine, for tests
 * only. The real Claude Code program, started by the real runner and SDK, is pointed at it with
 * ANTHROPIC_BASE_URL. It answers `POST /v1/messages` with a streamed reply taken from a script,
 * one scripted turn per request, so a test decides exactly which tool calls the "model" makes,
 * hostile ones included. Every request is kept, so a test can check what the session sent.
 * No request leaves this machine and nothing is paid for.
 */

export type ScriptedBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; name: string; input: unknown; id?: string };

export type ScriptedTurn = {
  blocks: ScriptedBlock[];
  /** Default: "tool_use" when a block calls a tool, else "end_turn". */
  stop?: "tool_use" | "end_turn";
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
};

export type ReceivedRequest = {
  path: string;
  headers: Record<string, string>;
  body: {
    model?: string;
    system?: unknown;
    tools?: Array<{ name: string }>;
    messages?: Array<{ role: string; content: unknown }>;
    stream?: boolean;
    [key: string]: unknown;
  };
};

/** A tool call, as the script writes it. */
export const call = (name: string, input: unknown, id?: string): ScriptedTurn => ({
  blocks: [{ type: "tool_use", name, input, ...(id ? { id } : {}) }],
});

export const MCP = (tool: string) => `mcp__lab__${tool}`;

export type StandInOptions = {
  /** The model name the replies carry. */
  model?: string;
  /**
   * How the key must arrive (PLAN.md Phase 3.5 D9.7): `api_key` in `x-api-key`, `bearer` in
   * `Authorization`. Anything else is answered 401, as a real provider would.
   */
  auth?: { style: "api_key" | "bearer"; key: string };
  /** A backend that reports no usage (D9.2: such a backend cannot be used). */
  noUsage?: boolean;
};

/** A turn worked out from what the session sent so far (e.g. a path only the prompt names). */
export type DynamicTurn = (requests: ReceivedRequest[]) => ScriptedTurn;

export function startModelStandIn(
  script: Array<ScriptedTurn | DynamicTurn>,
  options: StandInOptions = {},
) {
  const requests: ReceivedRequest[] = [];
  let turn = 0;
  let toolIds = 0;
  const model = options.model ?? "claude-haiku-5-5";

  const sse = (events: Array<Record<string, unknown>>) =>
    new Response(
      events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );

  function reply(scripted: ScriptedTurn): Response {
    const usage = {
      input_tokens: scripted.usage?.input_tokens ?? 1000,
      output_tokens: scripted.usage?.output_tokens ?? 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: scripted.usage?.cache_read_input_tokens ?? 0,
    };
    // As the Messages API does: the start carries one output token, the end the real count.
    const startUsage = options.noUsage ? undefined : { ...usage, output_tokens: 1 };
    const events: Array<Record<string, unknown>> = [
      {
        type: "message_start",
        message: {
          id: `msg_standin_${turn}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          ...(startUsage ? { usage: startUsage } : {}),
        },
      },
    ];
    scripted.blocks.forEach((block, index) => {
      if (block.type === "thinking") {
        events.push(
          {
            type: "content_block_start",
            index,
            content_block: { type: "thinking", thinking: "", signature: "" },
          },
          {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: block.thinking },
          },
          {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: "stand-in" },
          },
        );
      } else if (block.type === "text") {
        events.push(
          { type: "content_block_start", index, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
        );
      } else {
        toolIds += 1;
        events.push(
          {
            type: "content_block_start",
            index,
            content_block: {
              type: "tool_use",
              id: block.id ?? `toolu_standin_${toolIds}`,
              name: block.name,
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
          },
        );
      }
      events.push({ type: "content_block_stop", index });
    });
    const stop =
      scripted.stop ??
      (scripted.blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
    events.push(
      {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null },
        ...(options.noUsage ? {} : { usage: { output_tokens: usage.output_tokens } }),
      },
      { type: "message_stop" },
    );
    return sse(events);
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body = (await request.json().catch(() => ({}))) as ReceivedRequest["body"];
      requests.push({
        path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(request.headers),
        body,
      });
      if (options.auth) {
        const sent =
          options.auth.style === "bearer"
            ? request.headers.get("authorization")
            : request.headers.get("x-api-key");
        const expected =
          options.auth.style === "bearer" ? `Bearer ${options.auth.key}` : options.auth.key;
        if (sent !== expected) {
          return Response.json(
            {
              type: "error",
              error: { type: "authentication_error", message: "stand-in: bad key" },
            },
            { status: 401 },
          );
        }
      }
      if (request.method !== "POST" || url.pathname !== "/v1/messages") {
        return Response.json(
          { type: "error", error: { type: "not_found_error", message: "stand-in" } },
          { status: 404 },
        );
      }
      // Past the end of the script, the "model" ends its turn.
      const entry = script[turn];
      const scripted =
        typeof entry === "function"
          ? entry(requests)
          : (entry ?? { blocks: [{ type: "text", text: "Nothing more." }] });
      turn += 1;
      return reply(scripted);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    /** The tool results the session sent back, in order, from the last request. */
    toolResults(): Array<{ tool_use_id: string; is_error?: boolean; content: unknown }> {
      const last = requests.at(-1)?.body.messages ?? [];
      return last.flatMap((m) =>
        m.role === "user" && Array.isArray(m.content)
          ? (m.content as Array<{ type: string }>).filter((b) => b.type === "tool_result")
          : [],
      ) as unknown as Array<{ tool_use_id: string; is_error?: boolean; content: unknown }>;
    },
    stop() {
      server.stop(true);
    },
  };
}
