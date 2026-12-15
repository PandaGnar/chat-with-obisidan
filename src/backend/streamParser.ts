/**
 * Parser for the newline-delimited JSON that `claude -p --output-format
 * stream-json --include-partial-messages` writes to stdout.
 */

export type StreamEvent =
  | { type: "session"; sessionId: string }
  /** `text` is everything the assistant has written so far, not a delta. */
  | { type: "text"; text: string }
  | { type: "activity"; label: string }
  | { type: "result"; text: string; sessionId?: string; isError: boolean };

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Short human-readable description of a tool call, for the status line. */
export function describeToolUse(name: string, input: unknown): string {
  const args = isObject(input) ? input : {};
  const target = str(args.file_path) ?? str(args.path) ?? str(args.pattern) ?? str(args.query);
  const verb =
    name === "Read"
      ? "Reading"
      : name === "Grep"
        ? "Searching for"
        : name === "Glob"
          ? "Listing"
          : `Using ${name}`;
  return target ? `${verb} ${target}` : name === "Read" ? "Reading a file" : verb;
}

export class StreamParser {
  private buffer = "";
  /** Text blocks the assistant has finished. */
  private readonly completed: string[] = [];
  /** The text block currently streaming in. */
  private partial = "";

  /** Everything the assistant has written so far. */
  get text(): string {
    const blocks = this.partial ? [...this.completed, this.partial] : this.completed;
    return blocks.join("\n\n");
  }

  /** Feeds a chunk of stdout; returns the events completed by it. */
  feed(chunk: string): StreamEvent[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return lines.flatMap((line) => this.parseLine(line));
  }

  /** Parses whatever is left in the buffer once the stream has ended. */
  flush(): StreamEvent[] {
    const rest = this.buffer;
    this.buffer = "";
    return this.parseLine(rest);
  }

  private parseLine(line: string): StreamEvent[] {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return [];
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!isObject(message)) return [];
    // Output from subagents is not part of the reply shown to the user.
    if (typeof message.parent_tool_use_id === "string") return [];

    switch (message.type) {
      case "system":
        return this.onSystem(message);
      case "stream_event":
        return this.onStreamEvent(message.event);
      case "assistant":
        return this.onAssistant(message.message);
      case "result":
        return this.onResult(message);
      default:
        return [];
    }
  }

  private onSystem(message: Json): StreamEvent[] {
    const sessionId = str(message.session_id);
    return message.subtype === "init" && sessionId ? [{ type: "session", sessionId }] : [];
  }

  private onStreamEvent(event: unknown): StreamEvent[] {
    if (!isObject(event)) return [];
    if (event.type === "content_block_start") {
      this.partial = "";
      return [];
    }
    if (event.type !== "content_block_delta" || !isObject(event.delta)) return [];
    const delta = event.delta;
    const text = delta.type === "text_delta" ? str(delta.text) : undefined;
    if (!text) return [];
    this.partial += text;
    return [{ type: "text", text: this.text }];
  }

  /** A finished content block; it supersedes any partial text streamed for it. */
  private onAssistant(message: unknown): StreamEvent[] {
    if (!isObject(message) || !Array.isArray(message.content)) return [];
    const events: StreamEvent[] = [];
    for (const block of message.content as unknown[]) {
      if (!isObject(block)) continue;
      if (block.type === "text") {
        const text = str(block.text);
        this.partial = "";
        if (text) {
          this.completed.push(text);
          events.push({ type: "text", text: this.text });
        }
      } else if (block.type === "tool_use") {
        events.push({
          type: "activity",
          label: describeToolUse(str(block.name) ?? "tool", block.input),
        });
      }
    }
    return events;
  }

  private onResult(message: Json): StreamEvent[] {
    const isError = message.is_error === true || message.subtype !== "success";
    const resultText = str(message.result);
    let text: string;
    if (isError) {
      const errors = Array.isArray(message.errors)
        ? message.errors.filter((e) => typeof e === "string")
        : [];
      text =
        resultText ??
        (errors.length
          ? errors.join("\n")
          : `Claude Code failed (${str(message.subtype) ?? "unknown error"})`);
    } else {
      text = this.text || (resultText ?? "");
    }
    return [{ type: "result", text, sessionId: str(message.session_id), isError }];
  }
}
