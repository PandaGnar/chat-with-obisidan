/** Pointing Claude Code at a local, Anthropic-compatible model server. */

export interface LocalModelSettings {
  /** Base URL of the server, e.g. http://localhost:8080. */
  endpoint: string;
  /** Model name the server expects. */
  model: string;
  /** Only for servers that require a key. */
  apiKey: string;
}

/**
 * Environment for a Claude Code process that should talk to the local server.
 * It is given to that one process only, so Claude Code everywhere else keeps
 * using Claude.
 */
export function localEnvironment(settings: LocalModelSettings): Record<string, string> {
  const endpoint = settings.endpoint.trim().replace(/\/+$/, "");
  if (!endpoint) {
    throw new Error("Set the local model server address in the Claude Inline settings first.");
  }
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error(
      `The local model server address must start with http:// or https:// (got "${endpoint}").`,
    );
  }

  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: settings.apiKey.trim() || "local",
    // Never hand a real Anthropic key to another server.
    ANTHROPIC_API_KEY: "",
    // No update checks, telemetry or other calls to Anthropic from a local run.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };

  const model = settings.model.trim();
  if (model) {
    // Claude Code picks other model tiers for housekeeping calls; send those to the local model too.
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      env[name] = model;
    }
  }
  return env;
}
