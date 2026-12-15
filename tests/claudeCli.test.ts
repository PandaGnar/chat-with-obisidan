import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { buildArgs, ClaudeCliBackend, promptFile } from "../src/backend/claudeCli";
import { BackendError, CancelledError, type RunRequest } from "../src/backend/types";

const fakeScript = path.join(import.meta.dirname, "fixtures", "fake-claude.ts");

/**
 * Windows cannot start a script from its shebang line, so there the fake CLI is reached through
 * a batch shim, the same way an npm-installed `claude.cmd` is.
 */
function windowsShim(): string {
  const shim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-")), "claude.cmd");
  fs.writeFileSync(
    shim,
    `@echo off\r\n"${process.execPath}" --disable-warning=ExperimentalWarning "${fakeScript}" %*\r\n`,
  );
  return shim;
}

const fakeClaude = process.platform === "win32" ? windowsShim() : fakeScript;
const base: RunRequest = { prompt: "hi", cwd: os.tmpdir(), tools: [], persistSession: false };

describe("buildArgs", () => {
  it("runs headless with streaming output and never waits on a permission prompt", () => {
    const args = buildArgs(base);
    expect(args).toEqual(
      expect.arrayContaining(["--print", "--verbose", "--include-partial-messages"]),
    );
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
  });

  it("does not put the prompt on the command line", () => {
    expect(buildArgs({ ...base, prompt: "secret note text" })).not.toContain("secret note text");
  });

  it("passes an empty tool list as an empty argument, which disables all tools", () => {
    const args = buildArgs(base);
    expect(args[args.indexOf("--tools") + 1]).toBe("");
  });

  it("limits the run to the listed tools", () => {
    const args = buildArgs({ ...base, tools: ["Read", "Grep", "Glob"] });
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
  });

  it("adds optional flags only when they are set", () => {
    const minimal = buildArgs({ ...base, persistSession: true, model: "" });
    for (const flag of [
      "--model",
      "--system-prompt-file",
      "--append-system-prompt-file",
      "--resume",
      "--no-session-persistence",
    ]) {
      expect(minimal).not.toContain(flag);
    }

    const full = buildArgs(
      { ...base, model: "haiku", resumeSessionId: "sid" },
      { systemPrompt: "/tmp/sys.md", appendSystemPrompt: "/tmp/append.md" },
    );
    expect(full[full.indexOf("--model") + 1]).toBe("haiku");
    expect(full[full.indexOf("--system-prompt-file") + 1]).toBe("/tmp/sys.md");
    expect(full[full.indexOf("--append-system-prompt-file") + 1]).toBe("/tmp/append.md");
    expect(full[full.indexOf("--resume") + 1]).toBe("sid");
    expect(full).toContain("--no-session-persistence");
  });

  it("never puts system prompt text on the command line", () => {
    const args = buildArgs({
      ...base,
      systemPrompt: "SYSTEM TEXT",
      appendSystemPrompt: "MORE TEXT",
    });
    expect(args.join(" ")).not.toMatch(/SYSTEM TEXT|MORE TEXT/);
  });
});

describe("promptFile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-inline-test-"));

  it("stores the prompt and reuses the file for the same text", () => {
    const first = promptFile('Line one\nLine "two"', dir);
    expect(fs.readFileSync(first, "utf8")).toBe('Line one\nLine "two"');
    expect(promptFile('Line one\nLine "two"', dir)).toBe(first);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it("uses a different file for different text, in a directory it creates", () => {
    const nested = path.join(dir, "nested");
    expect(promptFile("a", nested)).not.toBe(promptFile("b", nested));
    expect(fs.readdirSync(nested)).toHaveLength(2);
  });
});

describe("ClaudeCliBackend", () => {
  const backend = new ClaudeCliBackend(() => ({ claudePath: fakeClaude }));

  it("streams text and resolves with the result and session id", async () => {
    const seen: string[] = [];
    const result = await backend.run(base, { onText: (text) => seen.push(text) }).result;
    expect(result).toEqual({ text: "Hello", sessionId: "fake-session" });
    expect(seen).toEqual(["Hel", "Hello", "Hello"]);
  });

  it("runs in the requested directory and sends the prompt over stdin", async () => {
    const cwd = os.tmpdir();
    const { text } = await backend.run({ ...base, cwd, prompt: "MODE:args", tools: ["Read"] })
      .result;
    const seen = JSON.parse(text) as { args: string[]; cwd: string };
    expect(path.resolve(seen.cwd)).toBe(path.resolve(cwd));
    expect(seen.args).not.toContain("MODE:args");
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("Read");
  });

  it("hands the system prompts over intact, however awkward the text", async () => {
    const systemPrompt = 'Multi-line\n"quoted" & <odd> %PATH% text';
    const { text } = await backend.run({
      ...base,
      prompt: "MODE:args",
      systemPrompt,
      appendSystemPrompt: "Appended",
    }).result;
    const seen = JSON.parse(text) as { systemPrompt: string; appendSystemPrompt: string };
    expect(seen.systemPrompt).toBe(systemPrompt);
    expect(seen.appendSystemPrompt).toBe("Appended");
  });

  it("applies extra environment variables to that run only", async () => {
    const withEnv = await backend.run({
      ...base,
      prompt: "MODE:args",
      env: { ANTHROPIC_BASE_URL: "http://localhost:8080" },
    }).result;
    expect((JSON.parse(withEnv.text) as { baseUrl: string }).baseUrl).toBe("http://localhost:8080");
    expect(process.env.ANTHROPIC_BASE_URL).not.toBe("http://localhost:8080");
  });

  it("rejects with the message of a failed run", async () => {
    const run = backend.run({ ...base, prompt: "MODE:error" });
    await expect(run.result).rejects.toThrow(new BackendError("Credit balance is too low"));
  });

  it("reports stderr when the CLI exits without a result", async () => {
    const run = backend.run({ ...base, prompt: "MODE:crash" });
    await expect(run.result).rejects.toThrow(/exited without a result: boom: not logged in/);
  });

  it("rejects with CancelledError when cancelled mid-stream", async () => {
    let cancel: () => void = () => undefined;
    const run = backend.run(
      { ...base, prompt: "MODE:hang" },
      {
        onText: () => {
          cancel();
        },
      },
    );
    cancel = run.cancel;
    await expect(run.result).rejects.toBeInstanceOf(CancelledError);
  });

  it("explains how to fix a missing executable", async () => {
    const missing = new ClaudeCliBackend(() => ({ claudePath: "/nonexistent/claude" }));
    await expect(missing.run(base).result).rejects.toThrow(/Could not find the Claude Code CLI/);
  });
});
