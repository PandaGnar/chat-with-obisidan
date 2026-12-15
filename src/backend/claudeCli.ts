import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { augmentedPath, resolveLaunch } from "./launch";
import { type StreamEvent, StreamParser } from "./streamParser";
import {
  type Backend,
  BackendError,
  CancelledError,
  type RunHandle,
  type RunHandlers,
  type RunRequest,
  type RunResult,
} from "./types";

/** Files holding the system prompts of a run. */
export interface PromptFiles {
  systemPrompt?: string;
  appendSystemPrompt?: string;
}

/**
 * Command-line arguments for one headless run. The prompt goes over stdin and
 * the system prompts go in files, so no argument ever contains free text; that
 * keeps them safe to pass through a Windows shell.
 */
export function buildArgs(request: RunRequest, files: PromptFiles = {}): string[] {
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    // Nobody can answer a permission prompt in a headless run, so deny instead of hanging.
    "--permission-prompts",
    "none",
    "--tools",
    request.tools.join(","),
  ];
  if (request.model) args.push("--model", request.model);
  if (files.systemPrompt) args.push("--system-prompt-file", files.systemPrompt);
  if (files.appendSystemPrompt) args.push("--append-system-prompt-file", files.appendSystemPrompt);
  if (request.resumeSessionId) args.push("--resume", request.resumeSessionId);
  if (!request.persistSession) args.push("--no-session-persistence");
  return args;
}

/**
 * Stores a system prompt in a temporary file and returns its path. The name is
 * derived from the content, so the same prompt always reuses one file.
 */
export function promptFile(
  content: string,
  directory = path.join(os.tmpdir(), "claude-inline"),
): string {
  const name = `${createHash("sha256").update(content).digest("hex").slice(0, 16)}.md`;
  const file = path.join(directory, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, content, "utf8");
  }
  return file;
}

export interface ClaudeCliOptions {
  /** Path or name of the `claude` executable. */
  claudePath: string;
}

/** Runs prompts through the Claude Code CLI in headless mode. */
export class ClaudeCliBackend implements Backend {
  constructor(private readonly getOptions: () => ClaudeCliOptions) {}

  run(request: RunRequest, handlers: RunHandlers = {}): RunHandle {
    const command = this.getOptions().claudePath.trim() || "claude";
    let cancelled = false;
    let kill: () => void = () => undefined;

    const result = new Promise<RunResult>((resolve, reject) => {
      const searchPath = augmentedPath(process.env.PATH, os.homedir(), process.platform);
      const args = buildArgs(request, {
        systemPrompt: request.systemPrompt ? promptFile(request.systemPrompt) : undefined,
        appendSystemPrompt: request.appendSystemPrompt
          ? promptFile(request.appendSystemPrompt)
          : undefined,
      });
      const launch = resolveLaunch(command, args, process.platform, searchPath, fs.existsSync);
      const child = spawn(launch.file, launch.args, {
        cwd: request.cwd,
        env: { ...process.env, PATH: searchPath, ...request.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: launch.shell,
        windowsHide: true,
      });
      kill = () => {
        if (process.platform === "win32" && child.pid !== undefined) {
          // Killing a shell on Windows leaves the program it started running; end the whole tree.
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on(
            "error",
            () => child.kill(),
          );
        } else {
          child.kill();
        }
      };

      const parser = new StreamParser();
      let sessionId: string | undefined;
      let outcome: RunResult | BackendError | undefined;
      let stderr = "";

      const handle = (events: StreamEvent[]) => {
        for (const event of events) {
          if (event.type === "session") sessionId = event.sessionId;
          else if (event.type === "text") handlers.onText?.(event.text);
          else if (event.type === "activity") handlers.onActivity?.(event.label);
          else if (event.isError) outcome = new BackendError(event.text);
          else outcome = { text: event.text, sessionId: event.sessionId ?? sessionId };
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        handle(parser.feed(chunk));
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });

      child.on("error", (error: NodeJS.ErrnoException) => {
        if (cancelled) reject(new CancelledError());
        else if (error.code === "ENOENT")
          reject(
            new BackendError(
              `Could not find the Claude Code CLI ("${command}"). Install Claude Code, or set its full path in the Claude Inline settings.`,
            ),
          );
        else reject(new BackendError(`Could not start Claude Code: ${error.message}`));
      });

      child.on("close", (code) => {
        handle(parser.flush());
        if (cancelled) reject(new CancelledError());
        else if (outcome instanceof BackendError) reject(outcome);
        else if (outcome) resolve(outcome);
        else {
          const detail = stderr.trim() || `exit code ${code ?? "unknown"}`;
          reject(new BackendError(`Claude Code exited without a result: ${detail}`));
        }
      });

      // The CLI may exit before reading stdin (bad flag, not logged in); the close handler reports that.
      child.stdin.on("error", () => undefined);
      child.stdin.end(request.prompt);
    });

    return {
      result,
      cancel: () => {
        cancelled = true;
        kill();
      },
    };
  }
}
