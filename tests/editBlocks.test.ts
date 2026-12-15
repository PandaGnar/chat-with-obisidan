import { describe, expect, it } from "vitest";
import { locateEdit, parseEditBody, parseMessage } from "../src/editBlocks";

const block = (body: string, fence = "````", path = "Notes/a.md") =>
  `${fence}obsidian-edit ${path}\n${body}\n${fence}`;
const pair = (search: string, replace: string) =>
  `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;

describe("parseMessage", () => {
  it("returns plain Markdown as a single segment", () => {
    expect(parseMessage("Just an answer.\n\nWith two paragraphs.")).toEqual([
      { type: "markdown", text: "Just an answer.\n\nWith two paragraphs." },
    ]);
  });

  it("returns nothing for an empty message", () => {
    expect(parseMessage("")).toEqual([]);
  });

  it("splits a message into Markdown and edits, in order", () => {
    const message = `Here you go:\n\n${block(pair("old", "new"))}\n\nDone.`;
    expect(parseMessage(message)).toEqual([
      { type: "markdown", text: "Here you go:" },
      { type: "edit", edit: { path: "Notes/a.md", search: "old", replace: "new" } },
      { type: "markdown", text: "Done." },
    ]);
  });

  it("keeps multi-line text and blank lines inside an edit", () => {
    const [segment] = parseMessage(block(pair("line 1\n\nline 3", "a\n\nb\nc")));
    expect(segment).toEqual({
      type: "edit",
      edit: { path: "Notes/a.md", search: "line 1\n\nline 3", replace: "a\n\nb\nc" },
    });
  });

  it("allows code fences inside an edit when the block uses a longer fence", () => {
    const replacement = "```js\nconst a = 1;\n```";
    const [segment] = parseMessage(block(pair("TODO: example", replacement)));
    expect(segment).toMatchObject({ type: "edit", edit: { replace: replacement } });
  });

  it("supports an empty replacement, which deletes the text", () => {
    const [segment] = parseMessage(block("<<<<<<< SEARCH\nremove me\n=======\n>>>>>>> REPLACE"));
    expect(segment).toMatchObject({ type: "edit", edit: { search: "remove me", replace: "" } });
  });

  it("yields one edit per SEARCH/REPLACE pair in a block", () => {
    const segments = parseMessage(block(`${pair("a", "b")}\n${pair("c", "d")}`));
    expect(segments.map((s) => (s.type === "edit" ? s.edit.search : null))).toEqual(["a", "c"]);
  });

  it("accepts three-backtick and tilde fences, and paths with spaces", () => {
    expect(parseMessage(block(pair("a", "b"), "```", "My Folder/My Note.md"))[0]).toMatchObject({
      type: "edit",
      edit: { path: "My Folder/My Note.md" },
    });
    expect(parseMessage(block(pair("a", "b"), "~~~~"))[0]).toMatchObject({ type: "edit" });
  });

  it("reports a block that is still streaming in as pending", () => {
    const partial = "Sure.\n\n````obsidian-edit Notes/a.md\n<<<<<<< SEARCH\nold\n=====";
    expect(parseMessage(partial)).toEqual([
      { type: "markdown", text: "Sure." },
      { type: "pending-edit", path: "Notes/a.md", raw: "<<<<<<< SEARCH\nold\n=====" },
    ]);
  });

  it("reports a closed block without valid markers as pending rather than dropping it", () => {
    expect(parseMessage(block("no markers here"))).toEqual([
      { type: "pending-edit", path: "Notes/a.md", raw: "no markers here" },
    ]);
  });

  it("leaves ordinary code blocks to the Markdown renderer", () => {
    const message = "```js\nconst a = 1;\n```";
    expect(parseMessage(message)).toEqual([{ type: "markdown", text: message }]);
  });
});

describe("open blocks", () => {
  it("lists the paths of an open block, one per line", () => {
    const message =
      "Here they are:\n\n````obsidian-open\nNotes/a.md\n\n  Projects/b c.md  \n````\n\nDone.";
    expect(parseMessage(message)).toEqual([
      { type: "markdown", text: "Here they are:" },
      { type: "open", paths: ["Notes/a.md", "Projects/b c.md"], pending: false },
      { type: "markdown", text: "Done." },
    ]);
  });

  it("accepts a path on the fence line, wikilink brackets and a leading slash", () => {
    const message = "```obsidian-open Notes/a.md\n[[Daily note]]\n/Projects/b.md\n./c.md\n```";
    expect(parseMessage(message)).toEqual([
      {
        type: "open",
        paths: ["Notes/a.md", "Daily note", "Projects/b.md", "c.md"],
        pending: false,
      },
    ]);
  });

  it("marks a block that is still streaming in as pending", () => {
    expect(parseMessage("````obsidian-open\nNotes/a.md")).toEqual([
      { type: "open", paths: ["Notes/a.md"], pending: true },
    ]);
  });

  it("drops an open block with no paths", () => {
    expect(parseMessage("Before.\n\n````obsidian-open\n````")).toEqual([
      { type: "markdown", text: "Before." },
    ]);
  });
});

describe("parseEditBody", () => {
  it("ignores text outside the markers", () => {
    expect(parseEditBody("p.md", `noise\n${pair("a", "b")}\nmore noise`)).toEqual([
      { path: "p.md", search: "a", replace: "b" },
    ]);
  });
});

describe("locateEdit", () => {
  const doc = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";

  it("finds the range of a unique match", () => {
    const result = locateEdit(doc, "First paragraph.");
    expect(result).toEqual({ ok: true, from: 9, to: 25 });
    expect(result.ok && doc.slice(result.from, result.to)).toBe("First paragraph.");
  });

  it("refuses text that is missing, repeated or empty", () => {
    expect(locateEdit(doc, "Third paragraph.")).toEqual({ ok: false, reason: "not-found" });
    expect(locateEdit(doc, "paragraph.")).toEqual({ ok: false, reason: "ambiguous" });
    expect(locateEdit(doc, "")).toEqual({ ok: false, reason: "empty" });
  });

  it("tolerates stray whitespace around the search text", () => {
    const result = locateEdit(doc, "\n  Second paragraph.  \n");
    expect(result.ok && doc.slice(result.from, result.to)).toBe("Second paragraph.");
  });
});
