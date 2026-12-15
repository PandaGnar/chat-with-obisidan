import { describe, expect, it } from "vitest";
import { localEnvironment } from "../src/backend/local";

const settings = { endpoint: "http://localhost:8080", model: "local-model", apiKey: "" };

describe("localEnvironment", () => {
  it("points Claude Code at the local server", () => {
    const env = localEnvironment(settings);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost:8080");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  });

  it("uses a placeholder token and blanks any real Anthropic key", () => {
    const env = localEnvironment(settings);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("local");
    expect(env.ANTHROPIC_API_KEY).toBe("");
  });

  it("sends the server's own key when one is set", () => {
    expect(localEnvironment({ ...settings, apiKey: " secret " }).ANTHROPIC_AUTH_TOKEN).toBe(
      "secret",
    );
  });

  it("maps every model tier to the local model", () => {
    const env = localEnvironment(settings);
    for (const name of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      expect(env[name]).toBe("local-model");
    }
  });

  it("leaves model choice to the server when no model name is set", () => {
    const env = localEnvironment({ ...settings, model: "  " });
    expect(Object.keys(env).filter((name) => name.includes("MODEL"))).toEqual([]);
  });

  it("tidies the address", () => {
    expect(
      localEnvironment({ ...settings, endpoint: " http://localhost:8080// " }).ANTHROPIC_BASE_URL,
    ).toBe("http://localhost:8080");
  });

  it("refuses a missing or malformed address with a helpful message", () => {
    expect(() => localEnvironment({ ...settings, endpoint: " " })).toThrow(
      /Set the local model server address/,
    );
    expect(() => localEnvironment({ ...settings, endpoint: "localhost:8080" })).toThrow(
      /must start with http/,
    );
  });
});
