/** Parsing of the `obsidian-edit` blocks the chat model uses to propose changes. */

export interface ProposedEdit {
  /** Vault-relative path of the note to change. */
  path: string;
  search: string;
  replace: string;
}

export type MessageSegment =
  | { type: "markdown"; text: string }
  | { type: "edit"; edit: ProposedEdit }
  /** An edit block that is still streaming in, or is malformed. */
  | { type: "pending-edit"; path: string; raw: string };

const OPEN_FENCE = /^(`{3,}|~{3,})obsidian-edit[ \t]*(.*)$/;
const PAIR = /^<{5,} SEARCH[ \t]*\n([\s\S]*?)\n?^={5,}[ \t]*\n([\s\S]*?)\n?^>{5,} REPLACE[ \t]*$/gm;

/** Extracts the SEARCH/REPLACE pairs from the body of an edit block. */
export function parseEditBody(path: string, body: string): ProposedEdit[] {
  const edits: ProposedEdit[] = [];
  for (const match of body.matchAll(PAIR)) {
    edits.push({ path, search: match[1] ?? "", replace: match[2] ?? "" });
  }
  return edits;
}

/** Splits an assistant message into Markdown and proposed edits, in order. */
export function parseMessage(message: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const lines = message.split("\n");
  let markdown: string[] = [];

  const flushMarkdown = () => {
    const text = markdown.join("\n").trim();
    if (text) segments.push({ type: "markdown", text });
    markdown = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = OPEN_FENCE.exec(line);
    if (!open) {
      markdown.push(line);
      index++;
      continue;
    }

    const fence = open[1] ?? "```";
    const path = (open[2] ?? "").trim();
    const fenceChar = fence.charAt(0);
    let close = -1;
    for (let j = index + 1; j < lines.length; j++) {
      const candidate = (lines[j] ?? "").trim();
      if (
        candidate.length >= fence.length &&
        candidate.split("").every((char) => char === fenceChar)
      ) {
        close = j;
        break;
      }
    }

    flushMarkdown();
    const end = close === -1 ? lines.length : close;
    const body = lines.slice(index + 1, end).join("\n");
    const edits = close === -1 ? [] : parseEditBody(path, body);
    if (edits.length > 0) {
      for (const edit of edits) segments.push({ type: "edit", edit });
    } else {
      segments.push({ type: "pending-edit", path, raw: body });
    }
    index = end + 1;
  }

  flushMarkdown();
  return segments;
}

export type LocateResult =
  | { ok: true; from: number; to: number }
  | { ok: false; reason: "not-found" | "ambiguous" | "empty" };

/** Finds where an edit applies in the current text of its note. */
export function locateEdit(document: string, search: string): LocateResult {
  if (!search) return { ok: false, reason: "empty" };
  const find = (needle: string): LocateResult => {
    const first = document.indexOf(needle);
    if (first === -1) return { ok: false, reason: "not-found" };
    if (document.includes(needle, first + 1)) return { ok: false, reason: "ambiguous" };
    return { ok: true, from: first, to: first + needle.length };
  };
  const exact = find(search);
  if (exact.ok || exact.reason === "ambiguous") return exact;
  // Models sometimes add or drop whitespace at the edges of the block.
  const trimmed = search.trim();
  return trimmed && trimmed !== search ? find(trimmed) : exact;
}
