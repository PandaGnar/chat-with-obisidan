// @vitest-environment jsdom
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptInlineEdit,
  activeInlineEdit,
  inlineEdit,
  type InlineEditHost,
  type InlineRunRequest,
  proposeEdit,
  rejectInlineEdit,
  startInlineEdit,
} from "../src/inline/inlineEdit";

interface FakeRun {
  request: InlineRunRequest;
  emit: (text: string) => void;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  cancelled: boolean;
}

class FakeHost implements InlineEditHost {
  readonly runs: FakeRun[] = [];

  run(request: InlineRunRequest, onText: (text: string) => void) {
    let resolve!: (text: string) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const run: FakeRun = { request, emit: onText, resolve, reject, cancelled: false };
    this.runs.push(run);
    return {
      result,
      cancel: () => {
        run.cancelled = true;
      },
    };
  }

  get last(): FakeRun {
    return this.runs.at(-1)!;
  }
}

const DOC = "# Title\n\nThe quick brown fox.\n\nLast line.";
const FOX_FROM = DOC.indexOf("The quick");
const FOX_TO = FOX_FROM + "The quick brown fox.".length;

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
});

function setup(doc = DOC, from = FOX_FROM, to = FOX_TO) {
  const host = new FakeHost();
  const editor = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.range(from, to),
      extensions: [history(), inlineEdit(host)],
    }),
    parent: document.body,
  });
  view = editor;
  const find = (selector: string) => editor.dom.querySelector<HTMLElement>(selector);
  const input = () => editor.dom.querySelector<HTMLTextAreaElement>(".claude-inline-input")!;
  return {
    host,
    editor,
    text: () => editor.state.doc.toString(),
    info: () => activeInlineEdit(editor.state),
    input,
    status: () => find(".claude-inline-status")!.textContent,
    proposal: () => find(".claude-inline-proposal"),
    buttons: () =>
      Array.from(editor.dom.querySelectorAll(".claude-inline-button")).map(
        (button) => button.firstChild?.textContent,
      ),
    open: () => {
      startInlineEdit(editor, { notePath: "Notes/a.md" });
    },
    instruct: (instruction: string) => {
      input().value = instruction;
      press(input(), "Enter");
    },
  };
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
  );
}

/** Lets promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("opening", () => {
  it("shows a focused prompt box and leaves the note untouched", () => {
    const t = setup();
    expect(t.info()).toBeNull();
    t.open();
    expect(t.info()).toEqual({ from: FOX_FROM, to: FOX_TO, status: "idle", proposal: null });
    expect(document.activeElement).toBe(t.input());
    expect(t.buttons()).toEqual(["Generate", "Cancel"]);
    expect(t.editor.dom.querySelector(".claude-inline-target")?.textContent).toBe(
      "The quick brown fox.",
    );
    expect(t.text()).toBe(DOC);
  });

  it("does nothing on Enter with an empty instruction", () => {
    const t = setup();
    t.open();
    t.instruct("   ");
    expect(t.host.runs).toHaveLength(0);
    expect(t.info()?.status).toBe("idle");
  });

  it("fails clearly when the extension is not installed", () => {
    const bare = new EditorView({ state: EditorState.create({ doc: "x" }), parent: document.body });
    expect(() => {
      startInlineEdit(bare, { notePath: "a.md" });
    }).toThrow(/not installed/);
    bare.destroy();
  });
});

describe("highlighting", () => {
  const lines = (editor: EditorView) =>
    Array.from(editor.dom.querySelectorAll(".claude-inline-line")).map((line) => line.textContent);

  it("tints the whole of each line the selection touches", () => {
    const doc = "one\ntwo\nthree\nfour";
    const t = setup(doc, doc.indexOf("wo"), doc.indexOf("ree"));
    t.open();
    expect(lines(t.editor)).toEqual(["two", "three"]);
    expect(t.editor.dom.querySelector(".claude-inline-line.is-first")?.textContent).toBe("two");
    expect(t.editor.dom.querySelector(".claude-inline-line.is-last")?.textContent).toBe("three");
  });

  it("stops at the last selected line when the selection ends at a line start", () => {
    const doc = "one\ntwo\nthree";
    const t = setup(doc, 0, doc.indexOf("two"));
    t.open();
    expect(lines(t.editor)).toEqual(["one"]);
  });

  it("tints the line the cursor is on when nothing is selected", () => {
    const doc = "one\ntwo\nthree";
    const at = doc.indexOf("wo");
    const t = setup(doc, at, at);
    t.open();
    expect(lines(t.editor)).toEqual(["two"]);
  });

  it("clears the tint when the edit is closed", () => {
    const t = setup();
    t.open();
    rejectInlineEdit(t.editor);
    expect(lines(t.editor)).toEqual([]);
  });
});

describe("generating", () => {
  it("sends the selection, its surroundings and the instruction", () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    expect(t.host.last.request).toEqual({
      notePath: "Notes/a.md",
      before: "# Title\n\n",
      selection: "The quick brown fox.",
      after: "\n\nLast line.",
      instruction: "Make it slow",
      history: [],
    });
    expect(t.info()?.status).toBe("running");
    expect(t.buttons()).toEqual(["Stop"]);
  });

  it("shows the text as it streams in", () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    expect(t.proposal()?.hidden).toBe(true);
    t.host.last.emit("The slow");
    expect(t.proposal()?.hidden).toBe(false);
    expect(t.proposal()?.textContent).toBe("The slow");
    expect(t.text()).toBe(DOC);
  });

  it("shows the result as a diff without changing the note", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();

    expect(t.info()).toMatchObject({ status: "done", proposal: "The slow brown fox." });
    expect(t.buttons()).toEqual(["Accept", "Reject"]);
    expect(t.proposal()?.textContent).toBe("The slow brown fox.");
    expect(t.proposal()?.querySelector(".claude-inline-added")?.textContent).toBe("slow");
    expect(t.editor.dom.querySelector(".claude-inline-removed")?.textContent).toBe("quick");
    expect(t.input().value).toBe("");
    expect(t.text()).toBe(DOC);
  });

  it("strips a code fence wrapped around the answer", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("```markdown\nThe slow brown fox.\n```");
    await settle();
    expect(t.info()?.proposal).toBe("The slow brown fox.");
  });

  it("shows an error and lets the user try again", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.reject(new Error("Not logged in"));
    await settle();
    expect(t.status()).toBe("Not logged in");
    expect(t.info()?.status).toBe("idle");
    expect(t.input().value).toBe("Make it slow");

    press(t.input(), "Enter");
    expect(t.host.runs).toHaveLength(2);
    expect(t.status()).toBe("Claude is writing…");
  });

  it("treats an empty answer for an insertion as an error", async () => {
    const t = setup(DOC, 0, 0);
    t.open();
    t.instruct("Write something");
    t.host.last.resolve("  \n");
    await settle();
    expect(t.status()).toBe("Claude returned no text.");
    expect(t.info()?.status).toBe("idle");
  });
});

describe("accepting", () => {
  async function proposed() {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();
    return t;
  }
  const ACCEPTED = DOC.replace("quick", "slow");

  it("replaces the text and closes on Mod+Enter in the prompt box", async () => {
    const t = await proposed();
    press(t.input(), "Enter", { ctrlKey: true });
    expect(t.text()).toBe(ACCEPTED);
    expect(t.info()).toBeNull();
    expect(t.editor.dom.querySelector(".claude-inline-prompt")).toBeNull();
    expect(t.editor.state.selection.main.head).toBe(FOX_FROM + "The slow brown fox.".length);
  });

  it("can be undone in a single step", async () => {
    const t = await proposed();
    expect(acceptInlineEdit(t.editor)).toBe(true);
    expect(t.text()).toBe(ACCEPTED);
    undo(t.editor);
    expect(t.text()).toBe(DOC);
  });

  it("is done by the Accept button", async () => {
    const t = await proposed();
    t.editor.dom.querySelector<HTMLButtonElement>(".claude-inline-button.mod-cta")!.click();
    expect(t.text()).toBe(ACCEPTED);
  });

  it("is refused while there is nothing to accept", () => {
    const t = setup();
    expect(acceptInlineEdit(t.editor)).toBe(false);
    t.open();
    expect(acceptInlineEdit(t.editor)).toBe(false);
    press(t.input(), "Enter", { metaKey: true });
    t.instruct("Make it slow");
    expect(acceptInlineEdit(t.editor)).toBe(false);
    expect(t.text()).toBe(DOC);
  });

  it("applies to the right place after the note changed above the selection", async () => {
    const t = await proposed();
    t.editor.dispatch({ changes: { from: 0, insert: "NEW FIRST LINE\n" } });
    expect(t.info()).toMatchObject({ from: FOX_FROM + 15, to: FOX_TO + 15 });
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe(`NEW FIRST LINE\n${ACCEPTED}`);
  });

  it("drops the word marks once the selected text itself is edited", async () => {
    const t = await proposed();
    t.editor.dispatch({ changes: { from: FOX_FROM + 4, to: FOX_FROM + 9, insert: "fast" } });
    expect(t.editor.dom.querySelector(".claude-inline-removed")).toBeNull();
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe(ACCEPTED);
  });

  it("keeps the line break when whole lines were selected", async () => {
    const doc = "one\ntwo\nthree\n";
    const t = setup(doc, 4, 8);
    t.open();
    t.instruct("Upper case");
    expect(t.host.last.request.selection).toBe("two\n");
    t.host.last.resolve("TWO");
    await settle();
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe("one\nTWO\nthree\n");
  });

  it("can delete the selection", async () => {
    const t = setup("keep this. drop this.", 10, 21);
    t.open();
    t.instruct("Delete it");
    t.host.last.resolve("");
    await settle();
    expect(t.proposal()?.textContent).toBe("Deletes the selected text");
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe("keep this.");
  });
});

describe("rejecting and stopping", () => {
  it("closes on Escape and leaves the note untouched", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();
    press(t.input(), "Escape");
    expect(t.info()).toBeNull();
    expect(t.text()).toBe(DOC);
    expect(t.editor.dom.querySelector(".claude-inline-prompt")).toBeNull();
    expect(t.editor.dom.querySelector(".claude-inline-proposal")).toBeNull();
  });

  it("reports whether there was anything to reject", () => {
    const t = setup();
    expect(rejectInlineEdit(t.editor)).toBe(false);
    t.open();
    expect(rejectInlineEdit(t.editor)).toBe(true);
  });

  it("stops a run on the first Escape and closes on the second", () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    const run = t.host.last;
    run.emit("The sl");

    press(t.input(), "Escape");
    expect(run.cancelled).toBe(true);
    expect(t.info()?.status).toBe("idle");
    expect(t.proposal()?.hidden).toBe(true);

    press(t.input(), "Escape");
    expect(t.info()).toBeNull();
  });

  it("ignores output that arrives after a run was stopped", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    const run = t.host.last;
    press(t.input(), "Escape");
    run.emit("late text");
    run.resolve("late result");
    await settle();
    expect(t.info()).toMatchObject({ status: "idle", proposal: null });
    expect(t.proposal()?.hidden).toBe(true);
  });

  it("cancels the run when the edit is closed or the editor goes away", () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    const first = t.host.last;
    rejectInlineEdit(t.editor);
    expect(first.cancelled).toBe(true);

    t.open();
    t.instruct("Again");
    const second = t.host.last;
    t.editor.destroy();
    expect(second.cancelled).toBe(true);
  });

  it("cancels a running edit when another one is opened", () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    const first = t.host.last;
    t.editor.dispatch({ selection: EditorSelection.range(0, 7) });
    t.open();
    expect(first.cancelled).toBe(true);
    expect(t.info()).toMatchObject({ from: 0, to: 7, status: "idle" });
    expect(t.editor.dom.querySelectorAll(".claude-inline-prompt")).toHaveLength(1);
  });
});

describe("follow-up instructions", () => {
  it("sends the earlier turns and replaces the proposal", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();

    t.instruct("And red");
    expect(t.host.last.request.history).toEqual([
      { instruction: "Make it slow", proposal: "The slow brown fox." },
    ]);
    expect(t.host.last.request.selection).toBe("The quick brown fox.");
    t.host.last.resolve("The slow red fox.");
    await settle();

    expect(t.info()?.proposal).toBe("The slow red fox.");
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe(DOC.replace("quick brown", "slow red"));
  });

  it("keeps the earlier proposal when a follow-up is stopped", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();
    t.instruct("And red");
    t.host.last.emit("The sl");
    press(t.input(), "Escape");
    expect(t.info()).toMatchObject({ status: "done", proposal: "The slow brown fox." });
    expect(t.proposal()?.textContent).toBe("The slow brown fox.");
  });
});

describe("writing at the cursor", () => {
  it("inserts the result where the cursor was", async () => {
    const at = DOC.indexOf("Last line.");
    const t = setup(DOC, at, at);
    t.open();
    expect(t.input().placeholder).toBe("Describe what to write…");
    expect(t.editor.dom.querySelector(".claude-inline-target")).toBeNull();
    t.instruct("Add a sentence");
    expect(t.host.last.request).toMatchObject({ selection: "", after: "Last line." });
    t.host.last.resolve("A new sentence. ");
    await settle();
    acceptInlineEdit(t.editor);
    expect(t.text()).toBe(DOC.replace("Last line.", "A new sentence.Last line."));
  });
});

describe("proposeEdit", () => {
  it("shows a ready-made replacement for review", () => {
    const t = setup();
    proposeEdit(t.editor, {
      notePath: "Notes/a.md",
      from: FOX_FROM,
      to: FOX_TO,
      proposal: "The quick brown dog.",
    });
    expect(t.info()).toEqual({
      from: FOX_FROM,
      to: FOX_TO,
      status: "done",
      proposal: "The quick brown dog.",
    });
    expect(t.host.runs).toHaveLength(0);
    expect(t.editor.dom.querySelector(".claude-inline-removed")?.textContent).toBe("fox");
    expect(t.proposal()?.querySelector(".claude-inline-added")?.textContent).toBe("dog");
    expect(t.text()).toBe(DOC);

    acceptInlineEdit(t.editor);
    expect(t.text()).toBe(DOC.replace("fox", "dog"));
  });

  it("reports once how the review ended", () => {
    const outcomes: string[] = [];
    const propose = (editor: EditorView) => {
      proposeEdit(editor, {
        notePath: "a.md",
        from: FOX_FROM,
        to: FOX_TO,
        proposal: "A dog.",
        onResolve: (outcome) => outcomes.push(outcome),
      });
    };
    const t = setup();

    propose(t.editor);
    rejectInlineEdit(t.editor);
    expect(outcomes).toEqual(["rejected"]);

    // Opening another edit over a proposal closes it without a verdict.
    propose(t.editor);
    t.open();
    expect(outcomes).toEqual(["rejected", "dismissed"]);
    rejectInlineEdit(t.editor);
    expect(outcomes).toHaveLength(2);

    propose(t.editor);
    acceptInlineEdit(t.editor);
    expect(outcomes).toEqual(["rejected", "dismissed", "accepted"]);
  });

  it("can be refined with a follow-up instruction", () => {
    const t = setup();
    proposeEdit(t.editor, { notePath: "a.md", from: FOX_FROM, to: FOX_TO, proposal: "A dog." });
    t.instruct("Longer");
    expect(t.host.last.request.history).toEqual([
      { instruction: "Edit proposed in chat", proposal: "A dog." },
    ]);
  });
});

describe("editor keys", () => {
  it("lets Escape and Mod+Enter through when no edit is open", () => {
    const t = setup();
    const handled = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      t.editor.contentDOM.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(handled("Escape")).toBe(false);
    expect(handled("Enter", { ctrlKey: true })).toBe(false);
  });

  it("accepts and rejects from the editor itself", async () => {
    const t = setup();
    t.open();
    t.instruct("Make it slow");
    t.host.last.resolve("The slow brown fox.");
    await settle();
    t.editor.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(t.text()).toBe(DOC.replace("quick", "slow"));

    t.open();
    t.editor.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(t.info()).toBeNull();
  });
});
