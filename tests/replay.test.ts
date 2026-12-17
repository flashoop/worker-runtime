// The worker's own cost and turn count (Replay): a backstop to the SDK's cap, priced from the
// task's `price`.
import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Price } from "../src/protocol";
import { Replay } from "../src/worker/agent";

const FREE: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PAID: Price = { input: 0.28, output: 1.1, cacheRead: 0.028, cacheWrite: 0.28 };

describe("the worker's count (Replay)", () => {
  const noUsageTurn = (replay: Replay) => {
    for (const event of [
      { type: "message_start", message: { id: "m" } },
      { type: "message_delta", delta: {} },
    ]) {
      replay.add({
        type: "stream_event",
        parent_tool_use_id: null,
        event,
      } as unknown as SDKMessage);
    }
  };

  test("a free model's turn without usage does not stop the session", () => {
    const stopped: string[] = [];
    const replay = new Replay(
      () => {},
      FREE,
      1,
      10,
      (w) => stopped.push(w),
    );
    noUsageTurn(replay);
    noUsageTurn(replay);
    expect(replay.stopped).toBeNull();
    expect(stopped).toEqual([]);
    expect(replay.totalUsd).toBe(0);
  });

  test("a paid model's turn without usage still stops it", () => {
    const stopped: string[] = [];
    const replay = new Replay(
      () => {},
      PAID,
      1,
      10,
      (w) => stopped.push(w),
    );
    noUsageTurn(replay);
    expect(stopped[0]).toContain("without usage");
  });

  test("mid-stream transport errors do not use up the turn budget", () => {
    const stopped: string[] = [];
    const replay = new Replay(
      () => {},
      FREE,
      1,
      3,
      (w) => stopped.push(w),
    );
    const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}) =>
      replay.add({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id, content, usage: { input_tokens: 0, output_tokens: 0 } },
        ...extra,
      } as unknown as SDKMessage);
    const lost = [{ type: "text", text: "API Error: Connection lost mid-response" }];
    assistant("m1", [{ type: "tool_use", id: "t1", name: "Bash", input: {} }]);
    // Five failed retries in a row (flagged by the SDK, or bare "API Error" text): never turns.
    for (let i = 0; i < 5; i++) assistant(`err${i}`, lost, i % 2 === 0 ? { error: "unknown" } : {});
    expect(replay.turns).toBe(1);
    expect(stopped).toEqual([]);
    // The model's next real turn still counts, and real turns still reach the backstop.
    assistant("m2", [{ type: "text", text: "recording evidence" }]);
    expect(replay.turns).toBe(2);
    for (const id of ["m3", "m4", "m5"]) assistant(id, [{ type: "text", text: "x" }]);
    expect(stopped[0]).toContain("turn limit");
  });
});
