/**
 * Runs the real Claude Code CLI against a stand-in local model server, to
 * check that a "local" run goes to that server and nowhere else. Needs the
 * CLI installed; uses no Anthropic tokens. Skipped unless CLAUDE_INTEGRATION=1.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaudeCliBackend } from "../../src/backend/claudeCli";
import { localEnvironment } from "../../src/backend/local";
import { INLINE_SYSTEM_PROMPT } from "../../src/prompts";

interface Seen {
  path: string;
  authorization?: string;
  apiKey?: string;
  model?: string;
  system?: string;
  toolCount?: number;
}

const enabled = process.env.CLAUDE_INTEGRATION === "1";
const REPLY = "Reply from the local model.";

function sse(model: string): string {
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_local",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: REPLY } },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 6 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

describe.skipIf(!enabled)("local model endpoint", { timeout: 120_000 }, () => {
  const seen: Seen[] = [];
  let server: http.Server;
  let endpoint: string;
  const saved = { ...process.env };

  beforeAll(async () => {
    // A hosted Claude Code session injects its own provider settings, which override everything
    // else. Remove them so the run behaves as it would when started from Obsidian.
    for (const name of Object.keys(process.env)) {
      if (/^(ANTHROPIC_|CLAUDE)/.test(name)) Reflect.deleteProperty(process.env, name);
    }

    server = http.createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        const path = (request.url ?? "").split("?")[0] ?? "";
        let json: { model?: string; system?: unknown; tools?: unknown[]; stream?: boolean } = {};
        try {
          json = JSON.parse(body) as typeof json;
        } catch {
          // Not every request has a JSON body.
        }
        seen.push({
          path,
          authorization: request.headers.authorization,
          apiKey: request.headers["x-api-key"] as string | undefined,
          model: json.model,
          system: JSON.stringify(json.system ?? ""),
          toolCount: json.tools?.length ?? 0,
        });
        if (request.method === "POST" && path === "/v1/messages") {
          if (json.stream) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(sse(json.model ?? "unknown"));
          } else {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                id: "msg_local",
                type: "message",
                role: "assistant",
                model: json.model,
                content: [{ type: "text", text: REPLY }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 6 },
              }),
            );
          }
        } else if (path === "/v1/messages/count_tokens") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ input_tokens: 10 }));
        } else {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ type: "error", error: { type: "not_found_error", message: "nope" } }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
    Object.assign(process.env, saved);
  });

  it("sends the run to the local server, with the local model and no Anthropic credentials", async () => {
    const backend = new ClaudeCliBackend(() => ({
      claudePath: process.env.CLAUDE_PATH ?? "claude",
    }));
    const updates: string[] = [];
    const { text } = await backend.run(
      {
        prompt: "Fix this sentence.",
        cwd: os.tmpdir(),
        systemPrompt: INLINE_SYSTEM_PROMPT,
        model: "my-local-model",
        tools: [],
        persistSession: false,
        env: localEnvironment({ endpoint, model: "my-local-model", apiKey: "" }),
      },
      { onText: (full) => updates.push(full) },
    ).result;

    expect(text).toBe(REPLY);
    expect(updates.at(-1)).toBe(REPLY);

    const messages = seen.filter((request) => request.path === "/v1/messages");
    expect(messages.length).toBeGreaterThan(0);
    for (const request of messages) {
      expect(request.model).toBe("my-local-model");
      expect(request.authorization).toBe("Bearer local");
      expect(request.apiKey ?? "").toBe("");
    }
    const main = messages.find((request) => request.system?.includes("inline text editing engine"));
    expect(main).toBeDefined();
    expect(main?.toolCount).toBe(0);
  });
});
