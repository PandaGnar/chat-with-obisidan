/** A single headless invocation of the model backend. */
export interface RunRequest {
  /** The user-turn prompt. Sent over stdin, so it has no length limit. */
  prompt: string;
  /** Working directory for the run; the vault root. */
  cwd: string;
  /** Replaces the backend's default system prompt. */
  systemPrompt?: string;
  /** Appended to the backend's default system prompt. */
  appendSystemPrompt?: string;
  /** Model alias or id. Empty or undefined uses the backend default. */
  model?: string;
  /** Built-in tools the model may use. An empty list means no tools. */
  tools: readonly string[];
  /** Continue an earlier conversation. */
  resumeSessionId?: string;
  /** Keep the session on disk so it can be resumed later. */
  persistSession: boolean;
  /** Extra environment variables for this run only. */
  env?: Record<string, string>;
}

export interface RunHandlers {
  /** Called with the full text accumulated so far, every time it grows. */
  onText?: (text: string) => void;
  /** Called with a short label when the model uses a tool. */
  onActivity?: (label: string) => void;
}

export interface RunResult {
  text: string;
  sessionId?: string;
}

export interface RunHandle {
  result: Promise<RunResult>;
  /** Stops the run. The result promise rejects with a CancelledError. */
  cancel: () => void;
}

export interface Backend {
  run: (request: RunRequest, handlers?: RunHandlers) => RunHandle;
}

export class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

export class BackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendError";
  }
}
