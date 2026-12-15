import { describe, expect, it } from "vitest";
import { buildChatPrompt, buildInlinePrompt, cleanReplacement, contextLabel } from "../src/prompts";

describe("buildInlinePrompt", () => {
  const base = {
    notePath: "Notes/a.md",
    before: "Before. ",
    selection: "",
    after: " After.",
    instruction: "Fix it",
  };

  it("includes the selection, its surroundings and the instruction", () => {
    const prompt = buildInlinePrompt({ ...base, selection: "teh text" });
    expect(prompt).toContain("<note_path>Notes/a.md</note_path>");
    expect(prompt).toContain("<text_before>\nBefore. \n</text_before>");
    expect(prompt).toContain("<selected_text>\nteh text\n</selected_text>");
    expect(prompt).toContain("<text_after>\n After.\n</text_after>");
    expect(prompt).toContain("<instruction>\nFix it\n</instruction>");
    expect(prompt).toMatch(/Output only the replacement for the selected text\.$/);
  });

  it("marks the cursor and asks for an insertion when nothing is selected", () => {
    const prompt = buildInlinePrompt(base);
    expect(prompt).toContain("<cursor />");
    expect(prompt).not.toContain("<selected_text>");
    expect(prompt).toMatch(/Output only the text to insert at the cursor\.$/);
  });

  it("keeps only the context nearest to the selection", () => {
    const prompt = buildInlinePrompt({
      ...base,
      before: `FAR-BEFORE${"x".repeat(50)}near-before`,
      after: `near-after${"y".repeat(50)}FAR-AFTER`,
      contextChars: 20,
    });
    expect(prompt).toContain("near-before");
    expect(prompt).toContain("near-after");
    expect(prompt).not.toContain("FAR-BEFORE");
    expect(prompt).not.toContain("FAR-AFTER");
  });

  it("replays earlier turns for a follow-up, before the new instruction", () => {
    const prompt = buildInlinePrompt({
      ...base,
      selection: "text",
      instruction: "Shorter",
      history: [{ instruction: "Make formal", proposal: "Formal text" }],
    });
    expect(prompt.indexOf("Make formal")).toBeLessThan(prompt.indexOf("Formal text"));
    expect(prompt.indexOf("Formal text")).toBeLessThan(prompt.indexOf("<instruction>\nShorter"));
    expect(prompt).toContain("Revise the earlier result");
  });
});

describe("buildChatPrompt", () => {
  it("is just the message when nothing is attached", () => {
    expect(buildChatPrompt("Hello", [])).toBe("Hello");
  });

  it("puts attached contexts before the message", () => {
    const prompt = buildChatPrompt("What is this?", [
      { kind: "selection", path: "a.md", text: "picked", startLine: 3, endLine: 4 },
      { kind: "note", path: "b.md", content: "whole note" },
      { kind: "note", path: "big.md" },
    ]);
    expect(prompt).toContain(
      '<context type="selection" path="a.md" lines="3-4">\npicked\n</context>',
    );
    expect(prompt).toContain('<context type="note" path="b.md">\nwhole note\n</context>');
    expect(prompt).toContain('path="big.md">\n(Not inlined. Read the file if you need it.)');
    expect(prompt.endsWith("\n\nWhat is this?")).toBe(true);
  });
});

describe("contextLabel", () => {
  it("shows the note name without folder or extension", () => {
    expect(contextLabel({ kind: "note", path: "Projects/Plan.md" })).toBe("Plan");
  });

  it("adds the line or line range of a selection", () => {
    expect(
      contextLabel({ kind: "selection", path: "a.md", text: "", startLine: 5, endLine: 5 }),
    ).toBe("a:5");
    expect(
      contextLabel({ kind: "selection", path: "a.md", text: "", startLine: 5, endLine: 9 }),
    ).toBe("a:5-9");
  });
});

describe("cleanReplacement", () => {
  it("leaves ordinary output alone apart from surrounding blank space", () => {
    expect(cleanReplacement("\n\nNew text.\n\n", "Old text.")).toBe("New text.");
  });

  it("keeps the trailing newlines of the text it replaces", () => {
    expect(cleanReplacement("New line", "Old line\n")).toBe("New line\n");
    expect(cleanReplacement("New line\n\n\n", "Old line\n\n")).toBe("New line\n\n");
  });

  it("adds no trailing newline when inserting at the cursor", () => {
    expect(cleanReplacement("Inserted\n", "")).toBe("Inserted");
  });

  it("unwraps a code fence the model put around the whole answer", () => {
    expect(cleanReplacement("```markdown\n- one\n- two\n```", "one, two")).toBe("- one\n- two");
    expect(cleanReplacement("~~~\nplain\n~~~\n", "x")).toBe("plain");
  });

  it("keeps the fence when the selection was a code block itself", () => {
    const output = "```js\nconst a = 1;\n```";
    expect(cleanReplacement(output, "```js\nvar a = 1;\n```")).toBe(output);
  });

  it("keeps fences that are only part of the answer", () => {
    const output = "Intro\n\n```js\ncode\n```";
    expect(cleanReplacement(output, "x")).toBe(output);
    const two = "```js\na\n```\n\ntext\n\n```js\nb\n```";
    expect(cleanReplacement(two, "x")).toBe(two);
  });

  it("normalises Windows line endings", () => {
    expect(cleanReplacement("a\r\nb", "x")).toBe("a\nb");
  });
});
