import { describe, expect, it } from "vitest";
import { describeToolUse, type StreamEvent, StreamParser } from "../src/backend/streamParser";

const line = (message: unknown) => `${JSON.stringify(message)}\n`;
const delta = (text: string, extra: Record<string, unknown> = {}) =>
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    ...extra,
  });
const blockStart = line({
  type: "stream_event",
  event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
});
const assistant = (content: unknown[]) => line({ type: "assistant", message: { content } });
const success = line({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "final",
  session_id: "s1",
});

function feedAll(parser: StreamParser, chunks: string[]): StreamEvent[] {
  return [...chunks.flatMap((chunk) => parser.feed(chunk)), ...parser.flush()];
}

describe("StreamParser", () => {
  it("reports the session id from the init message", () => {
    const events = feedAll(new StreamParser(), [
      line({ type: "system", subtype: "init", session_id: "abc" }),
      line({ type: "system", subtype: "status", session_id: "abc" }),
    ]);
    expect(events).toEqual([{ type: "session", sessionId: "abc" }]);
  });

  it("accumulates text deltas into the full text so far", () => {
    const events = feedAll(new StreamParser(), [blockStart, delta("Hel"), delta("lo")]);
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "Hello" },
    ]);
  });

  it("does not duplicate a block when its finished message follows its deltas", () => {
    const parser = new StreamParser();
    feedAll(parser, [blockStart, delta("Hello"), assistant([{ type: "text", text: "Hello" }])]);
    expect(parser.text).toBe("Hello");
  });

  it("joins the text of several turns and reports tool use in between", () => {
    const parser = new StreamParser();
    const events = feedAll(parser, [
      blockStart,
      delta("Let me look."),
      assistant([{ type: "text", text: "Let me look." }]),
      assistant([{ type: "tool_use", name: "Read", input: { file_path: "Notes/a.md" } }]),
      blockStart,
      delta("Found it."),
      assistant([{ type: "text", text: "Found it." }]),
      success,
    ]);
    expect(events).toContainEqual({ type: "activity", label: "Reading Notes/a.md" });
    expect(events.at(-1)).toEqual({
      type: "result",
      text: "Let me look.\n\nFound it.",
      sessionId: "s1",
      isError: false,
    });
  });

  it("handles lines split across chunks and a final line without a newline", () => {
    const whole = delta("split") + success.trimEnd();
    const middle = Math.floor(whole.length / 3);
    const events = feedAll(new StreamParser(), [whole.slice(0, middle), whole.slice(middle)]);
    expect(events.map((event) => event.type)).toEqual(["text", "result"]);
  });

  it("falls back to the result text when nothing was streamed", () => {
    const events = feedAll(new StreamParser(), [success]);
    expect(events).toEqual([{ type: "result", text: "final", sessionId: "s1", isError: false }]);
  });

  it("ignores output from subagents, unknown messages and junk", () => {
    const parser = new StreamParser();
    const events = feedAll(parser, [
      delta("inner", { parent_tool_use_id: "toolu_1" }),
      line({ type: "rate_limit_event" }),
      line({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hm" } },
      }),
      "not json\n",
      "{broken\n",
      "\n",
    ]);
    expect(events).toEqual([]);
    expect(parser.text).toBe("");
  });

  it("reports failed runs as errors", () => {
    const flagged = feedAll(new StreamParser(), [
      line({ type: "result", subtype: "success", is_error: true, result: "Invalid API key" }),
    ]);
    expect(flagged).toEqual([
      { type: "result", text: "Invalid API key", sessionId: undefined, isError: true },
    ]);

    const bySubtype = feedAll(new StreamParser(), [
      line({ type: "result", subtype: "error_during_execution", errors: ["one", "two"] }),
    ]);
    expect(bySubtype[0]).toMatchObject({ isError: true, text: "one\ntwo" });

    const bare = feedAll(new StreamParser(), [
      line({ type: "result", subtype: "error_max_turns" }),
    ]);
    expect(bare[0]).toMatchObject({ isError: true, text: "Claude Code failed (error_max_turns)" });
  });
});

describe("describeToolUse", () => {
  it("names the target of the common read-only tools", () => {
    expect(describeToolUse("Read", { file_path: "a.md" })).toBe("Reading a.md");
    expect(describeToolUse("Grep", { pattern: "todo" })).toBe("Searching for todo");
    expect(describeToolUse("Glob", { pattern: "**/*.md" })).toBe("Listing **/*.md");
  });

  it("copes with missing or malformed input", () => {
    expect(describeToolUse("Read", null)).toBe("Reading a file");
    expect(describeToolUse("WebSearch", {})).toBe("Using WebSearch");
  });
});
