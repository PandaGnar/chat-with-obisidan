#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Stand-in for the Claude Code CLI, run directly by Node (which strips the
// types itself). The prompt on stdin selects the behaviour.
import * as fs from "node:fs";
import process from "node:process";

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk as string;

const emit = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const session_id = "fake-session";
const delta = (text: string): void => {
  emit({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });
};
const assistant = (text: string): void => {
  emit({
    type: "assistant",
    parent_tool_use_id: null,
    message: { content: [{ type: "text", text }] },
  });
};
const success = (result: string): void => {
  emit({ type: "result", subtype: "success", is_error: false, result, session_id });
};

emit({ type: "system", subtype: "init", session_id });

if (prompt.includes("MODE:crash")) {
  process.stderr.write("boom: not logged in\n");
  process.exit(1);
} else if (prompt.includes("MODE:error")) {
  emit({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Credit balance is too low",
    session_id,
  });
} else if (prompt.includes("MODE:hang")) {
  delta("partial");
  setInterval(() => undefined, 1000);
} else if (prompt.includes("MODE:args")) {
  const args = process.argv.slice(2);
  const fileAfter = (flag: string): string | null => {
    const file = args[args.indexOf(flag) + 1];
    return args.includes(flag) && file ? fs.readFileSync(file, "utf8") : null;
  };
  const text = JSON.stringify({
    args,
    cwd: process.cwd(),
    systemPrompt: fileAfter("--system-prompt-file"),
    appendSystemPrompt: fileAfter("--append-system-prompt-file"),
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  });
  assistant(text);
  success(text);
} else {
  delta("Hel");
  delta("lo");
  assistant("Hello");
  success("Hello");
}
