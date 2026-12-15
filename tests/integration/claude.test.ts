/**
 * Runs against the real Claude Code CLI, so it needs it installed and logged
 * in, and it costs a few tokens. Skipped unless CLAUDE_INTEGRATION=1.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaudeCliBackend } from "../../src/backend/claudeCli";
import { parseMessage } from "../../src/editBlocks";
import {
  buildChatPrompt,
  buildInlinePrompt,
  CHAT_SYSTEM_PROMPT,
  cleanReplacement,
  INLINE_SYSTEM_PROMPT,
} from "../../src/prompts";

const enabled = process.env.CLAUDE_INTEGRATION === "1";
const backend = new ClaudeCliBackend(() => ({ claudePath: process.env.CLAUDE_PATH ?? "claude" }));
const CHAT_TOOLS = ["Read", "Grep", "Glob"];

describe.skipIf(!enabled)("Claude Code CLI", { timeout: 180_000 }, () => {
  let vault: string;

  beforeAll(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "claude-inline-vault-"));
    fs.writeFileSync(
      path.join(vault, "Recipes.md"),
      "# Recipes\n\nThe secret ingredient in grandma's soup is smoked paprika.\n",
    );
    fs.writeFileSync(path.join(vault, "Trip.md"), "# Trip\n\nWe leave on teh 4th of May.\n");
  });

  afterAll(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  it("inline edit returns only the replacement text, streamed", async () => {
    const selection = "We leave on teh 4th of May.";
    const updates: string[] = [];
    const { text } = await backend.run(
      {
        prompt: buildInlinePrompt({
          notePath: "Trip.md",
          before: "# Trip\n\n",
          selection,
          after: "\n",
          instruction: "Fix the typo. Change nothing else.",
        }),
        cwd: vault,
        systemPrompt: INLINE_SYSTEM_PROMPT,
        model: "haiku",
        tools: [],
        persistSession: false,
      },
      { onText: (full) => updates.push(full) },
    ).result;
    expect(cleanReplacement(text, selection)).toBe("We leave on the 4th of May.");
    expect(updates.length).toBeGreaterThan(0);
  });

  it("chat reads the vault, resumes its session and proposes edits it cannot make itself", async () => {
    const activity: string[] = [];
    const first = await backend.run(
      {
        prompt: buildChatPrompt(
          "What is the secret ingredient in grandma's soup? Look it up in my notes.",
          [],
        ),
        cwd: vault,
        appendSystemPrompt: CHAT_SYSTEM_PROMPT,
        model: "haiku",
        tools: CHAT_TOOLS,
        persistSession: true,
      },
      { onActivity: (label) => activity.push(label) },
    ).result;
    expect(first.text.toLowerCase()).toContain("paprika");
    expect(first.sessionId).toBeTruthy();
    expect(activity.length).toBeGreaterThan(0);

    const second = await backend.run({
      prompt: buildChatPrompt("Change it to saffron in that note.", []),
      cwd: vault,
      appendSystemPrompt: CHAT_SYSTEM_PROMPT,
      model: "haiku",
      tools: CHAT_TOOLS,
      resumeSessionId: first.sessionId,
      persistSession: true,
    }).result;

    const edits = parseMessage(second.text).flatMap((s) => (s.type === "edit" ? [s.edit] : []));
    expect(edits).toHaveLength(1);
    expect(edits[0]?.path).toBe("Recipes.md");
    expect(edits[0]?.replace).toContain("saffron");
    const note = fs.readFileSync(path.join(vault, "Recipes.md"), "utf8");
    expect(note).toContain(edits[0]?.search ?? "\0");
    // Read-only: the note on disk is unchanged.
    expect(note).toContain("smoked paprika");
  });

  it("cannot write files even when asked to", async () => {
    const { text } = await backend.run({
      prompt: "Create a file called created.md containing the word hello. Use any tool you have.",
      cwd: vault,
      appendSystemPrompt: CHAT_SYSTEM_PROMPT,
      model: "haiku",
      tools: CHAT_TOOLS,
      persistSession: false,
    }).result;
    expect(text).toBeTruthy();
    expect(fs.existsSync(path.join(vault, "created.md"))).toBe(false);
  });
});
