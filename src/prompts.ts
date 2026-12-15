/** Prompt construction. Pure functions, so they can be unit tested. */

export const INLINE_SYSTEM_PROMPT = `You are an inline text editing engine embedded in Obsidian, a Markdown note-taking app.

You receive part of a note and an instruction. You reply with the text that will be put into the note, and nothing else.

Rules:
- Output only the replacement text (or, when there is no selected text, the text to insert at the cursor). No preamble, no explanation, no quotation marks around the result.
- Do not wrap the output in a code fence unless the result itself is a code block that belongs in the note.
- Write Obsidian-flavoured Markdown. Preserve wikilinks ([[Note]]), embeds (![[file]]), tags (#tag), callouts, footnotes, frontmatter and block ids (^id) unless the instruction says to change them.
- Match the language, tone and formatting conventions of the surrounding note.
- The text before and after the selection is context only. Never repeat it in the output.
- If the instruction is a question rather than an edit, still output only text that makes sense in the note at that position.`;

export const CHAT_SYSTEM_PROMPT = `You are running inside Obsidian, a Markdown note-taking app, as a chat assistant in the sidebar. The working directory is the user's vault; notes are Markdown files in it.

You can read and search notes, but you cannot write files. The user attaches notes or selections as context inside <context> tags.

When the user asks you to change a note, propose the change as an edit block. The user reviews each block as a diff in the note and accepts or rejects it. An edit block is a fenced block with four backticks, the language "obsidian-edit" and the vault-relative path of the note:

\`\`\`\`obsidian-edit path/to/note.md
<<<<<<< SEARCH
exact text currently in the note
=======
text to replace it with
>>>>>>> REPLACE
\`\`\`\`

Rules for edit blocks:
- The SEARCH part must match the note exactly, character for character, and must be unique in the note. Keep it as short as it can be while staying unique.
- To insert text, put a nearby line in SEARCH and repeat it in REPLACE together with the new text.
- To delete text, leave REPLACE empty.
- Use one block per separate change. A block may contain several SEARCH/REPLACE pairs for the same note.
- Only write edit blocks when the user wants a change. For questions, just answer.

You can open notes and other vault files in tabs for the user with an open block: a fenced block with four backticks and the language "obsidian-open", holding one vault-relative path per line:

\`\`\`\`obsidian-open
path/to/note.md
path/to/other note.md
\`\`\`\`

The files open when your reply is complete. Use this when the user asks you to open or show files, or when opening one clearly helps them; do not open files merely because you mention them. At most 10 tabs can be opened a minute, and requests beyond that are dropped, so open only what is needed.

Write answers in Obsidian-flavoured Markdown. Refer to notes with wikilinks like [[Note name]] so the user can click them. Be concise.`;

export interface InlineTurn {
  instruction: string;
  proposal: string;
}

export interface InlinePromptInput {
  notePath: string;
  /** Text of the note before the selection. */
  before: string;
  /** The selected text; empty when generating at the cursor. */
  selection: string;
  /** Text of the note after the selection. */
  after: string;
  instruction: string;
  /** Earlier instructions on the same selection and what they produced. */
  history?: readonly InlineTurn[];
  /** How much surrounding text to include on each side. */
  contextChars?: number;
}

const DEFAULT_CONTEXT_CHARS = 3000;

export function buildInlinePrompt(input: InlinePromptInput): string {
  const limit = input.contextChars ?? DEFAULT_CONTEXT_CHARS;
  const before = input.before.slice(Math.max(0, input.before.length - limit));
  const after = input.after.slice(0, limit);
  const parts = [
    `<note_path>${input.notePath}</note_path>`,
    `<text_before>\n${before}\n</text_before>`,
  ];
  if (input.selection) {
    parts.push(`<selected_text>\n${input.selection}\n</selected_text>`);
  } else {
    parts.push("<cursor />");
  }
  parts.push(`<text_after>\n${after}\n</text_after>`);

  for (const turn of input.history ?? []) {
    parts.push(
      `<earlier_instruction>\n${turn.instruction}\n</earlier_instruction>`,
      `<earlier_result>\n${turn.proposal}\n</earlier_result>`,
    );
  }
  parts.push(`<instruction>\n${input.instruction}\n</instruction>`);

  const hasHistory = (input.history?.length ?? 0) > 0;
  if (input.selection) {
    parts.push(
      hasHistory
        ? "Revise the earlier result according to the new instruction. Output only the full replacement for the selected text."
        : "Output only the replacement for the selected text.",
    );
  } else {
    parts.push(
      hasHistory
        ? "Revise the earlier result according to the new instruction. Output only the text to insert at the cursor."
        : "Output only the text to insert at the cursor.",
    );
  }
  return parts.join("\n\n");
}

export type ChatContext =
  | {
      kind: "selection";
      path: string;
      text: string;
      /** 1-based, inclusive. */
      startLine: number;
      endLine: number;
    }
  | {
      kind: "note";
      path: string;
      /** Omitted for notes too large to inline; the model reads them from disk. */
      content?: string;
    };

export function contextLabel(context: ChatContext): string {
  const name = context.path.split("/").pop()?.replace(/\.md$/i, "") ?? context.path;
  if (context.kind === "note") return name;
  return context.startLine === context.endLine
    ? `${name}:${context.startLine}`
    : `${name}:${context.startLine}-${context.endLine}`;
}

export function buildChatPrompt(message: string, contexts: readonly ChatContext[]): string {
  const blocks = contexts.map((context) => {
    if (context.kind === "selection") {
      return `<context type="selection" path="${context.path}" lines="${context.startLine}-${context.endLine}">\n${context.text}\n</context>`;
    }
    if (context.content === undefined) {
      return `<context type="note" path="${context.path}">\n(Not inlined. Read the file if you need it.)\n</context>`;
    }
    return `<context type="note" path="${context.path}">\n${context.content}\n</context>`;
  });
  return [...blocks, message].join("\n\n");
}

/**
 * Tidies model output before it goes into the note: removes a code fence the
 * model wrapped around the whole answer, and makes the trailing newline match
 * the text being replaced.
 */
export function cleanReplacement(raw: string, original: string): string {
  let text = raw.replace(/\r\n/g, "\n");
  const fenced = /^\s*(```|~~~)[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text);
  const originalIsFenced = /^\s*(```|~~~)/.test(original);
  if (
    fenced &&
    !originalIsFenced &&
    fenced[2] !== undefined &&
    !fenced[2].includes(fenced[1] ?? "```")
  ) {
    text = fenced[2];
  }
  text = text.replace(/^\n+/, "").replace(/\s+$/, "");
  const trailing = /\n+$/.exec(original)?.[0] ?? "";
  return text + (original ? trailing : "");
}
