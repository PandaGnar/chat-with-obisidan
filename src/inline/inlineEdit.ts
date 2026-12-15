/**
 * The inline edit UI: a prompt box above the selection, the proposed text
 * below it, and accept/reject. This is a plain CodeMirror 6 extension with no
 * dependency on Obsidian, so it can be tested in isolation.
 */
import {
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import { cleanReplacement, type InlineTurn } from "../prompts";
import { diffText, type OffsetRange } from "./diff";

export interface InlineRunRequest {
  notePath: string;
  before: string;
  selection: string;
  after: string;
  instruction: string;
  history: InlineTurn[];
}

export interface InlineRun {
  result: Promise<string>;
  cancel: () => void;
}

/** What the inline editor needs from the outside world: something that runs the model. */
export interface InlineEditHost {
  run: (request: InlineRunRequest, onText: (text: string) => void) => InlineRun;
  /** How the platform's main modifier key is shown in hints, e.g. "⌘". Defaults to "Ctrl+". */
  modKeyLabel?: string;
}

export type InlineStatus = "idle" | "running" | "done";

/** How an inline edit ended: "dismissed" means it was closed by something other than the user's verdict. */
export type InlineOutcome = "accepted" | "rejected" | "dismissed";

interface InlineValue {
  from: number;
  to: number;
  session: InlineSession;
  /** Parts of the target the proposal removes, as offsets from `from`. */
  removed: readonly OffsetRange[];
  decorations: DecorationSet;
}

type InlineCore = Omit<InlineValue, "decorations">;

const hostFacet = Facet.define<InlineEditHost, InlineEditHost | null>({
  combine: (values) => values[0] ?? null,
});

const startEffect = StateEffect.define<InlineCore>();
const diffEffect = StateEffect.define<readonly OffsetRange[]>();
const endEffect = StateEffect.define();

class ElementWidget extends WidgetType {
  constructor(readonly element: HTMLElement) {
    super();
  }

  override eq(other: ElementWidget): boolean {
    return other.element === this.element;
  }

  override toDOM(): HTMLElement {
    return this.element;
  }

  /** Keeps CodeMirror from handling typing and clicks inside the prompt box. */
  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(state: EditorState, value: InlineCore): DecorationSet {
  const doc = state.doc;
  const hasTarget = value.to > value.from;
  const ranges: Range<Decoration>[] = [
    Decoration.widget({
      widget: new ElementWidget(value.session.promptEl),
      block: true,
      side: -1,
    }).range(doc.lineAt(value.from).from),
  ];

  if (hasTarget) {
    ranges.push(Decoration.mark({ class: "claude-inline-target" }).range(value.from, value.to));
    for (const range of value.removed) {
      const from = value.from + range.from;
      const to = Math.min(value.to, value.from + range.to);
      if (to > from) {
        ranges.push(Decoration.mark({ class: "claude-inline-removed" }).range(from, to));
      }
    }
  }

  // A selection of whole lines ends at the start of the next line; the proposal
  // belongs under the last selected line, not under the one after it.
  const endsAtLineStart = hasTarget && doc.lineAt(value.to).from === value.to;
  const lastLine = doc.lineAt(endsAtLineStart ? value.to - 1 : value.to);

  // The lines being edited (or the line being written on) are tinted across their full width,
  // so the edit reads as one block with the prompt box above it.
  const firstLine = doc.lineAt(value.from);
  for (let number = firstLine.number; number <= lastLine.number; number++) {
    const classes = ["claude-inline-line"];
    if (number === firstLine.number) classes.push("is-first");
    if (number === lastLine.number) classes.push("is-last");
    ranges.push(Decoration.line({ class: classes.join(" ") }).range(doc.line(number).from));
  }
  ranges.push(
    Decoration.widget({
      widget: new ElementWidget(value.session.proposalEl),
      block: true,
      side: 1,
    }).range(lastLine.to),
  );
  return Decoration.set(ranges, true);
}

const inlineField = StateField.define<InlineValue | null>({
  create: () => null,

  update(value, tr) {
    let next: InlineCore | null = value;

    if (next && tr.docChanged) {
      const previous = next;
      const touched = tr.changes.touchesRange(previous.from, previous.to) !== false;
      const from = tr.changes.mapPos(previous.from, 1);
      const to = Math.max(from, tr.changes.mapPos(previous.to, -1));
      // Once the target itself is edited, the word-level marks no longer line up.
      next = { ...previous, from, to, removed: touched ? [] : previous.removed };
    }

    for (const effect of tr.effects) {
      if (effect.is(startEffect)) next = effect.value;
      else if (effect.is(diffEffect) && next) next = { ...next, removed: effect.value };
      else if (effect.is(endEffect)) next = null;
    }

    if (next === value) return value;
    return next ? { ...next, decorations: buildDecorations(tr.state, next) } : null;
  },

  provide: (field) =>
    EditorView.decorations.from(field, (value) => value?.decorations ?? Decoration.none),
});

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** One inline edit in progress: owns the prompt box, the proposal and the model run. */
class InlineSession {
  readonly promptEl: HTMLElement;
  readonly proposalEl: HTMLElement;
  status: InlineStatus = "idle";
  proposal: string | null = null;

  private readonly input: HTMLTextAreaElement;
  private readonly statusEl: HTMLElement;
  private readonly actionsEl: HTMLElement;
  private readonly history: InlineTurn[] = [];
  private run: InlineRun | null = null;
  private error: string | null = null;
  /** The target text the current proposal was generated for. */
  private original = "";
  /** Told once how this edit ended. */
  onResolve: ((outcome: InlineOutcome) => void) | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly host: InlineEditHost,
    private readonly notePath: string,
    private readonly insertMode: boolean,
  ) {
    const doc = view.dom.ownerDocument;
    this.promptEl = element(doc, "div", "claude-inline-prompt");
    this.input = element(doc, "textarea", "claude-inline-input");
    this.input.rows = 1;
    this.input.spellcheck = false;
    const bar = element(doc, "div", "claude-inline-bar");
    this.statusEl = element(doc, "span", "claude-inline-status");
    this.actionsEl = element(doc, "div", "claude-inline-actions");
    bar.append(this.statusEl, this.actionsEl);
    this.promptEl.append(this.input, bar);

    this.proposalEl = element(doc, "div", "claude-inline-proposal");

    this.input.addEventListener("keydown", (event) => {
      this.onKeydown(event);
    });
    // The box grows with its content (CSS field-sizing); the editor must re-measure it.
    this.input.addEventListener("input", () => {
      this.view.requestMeasure();
    });
    // Clicking a button must not move focus (and the selection) away from the box.
    this.actionsEl.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    this.render();
  }

  focus(): void {
    this.input.focus();
  }

  /** Shows a proposal that was produced elsewhere, such as by the chat. */
  preset(original: string, proposal: string, instruction: string): void {
    this.original = original;
    this.proposal = proposal;
    this.history.push({ instruction, proposal });
    this.status = "done";
    this.render();
  }

  submit(): void {
    const instruction = this.input.value.trim();
    const value = this.view.state.field(inlineField);
    if (!instruction || !value || this.status === "running") return;

    const doc = this.view.state.doc;
    const request: InlineRunRequest = {
      notePath: this.notePath,
      before: doc.sliceString(0, value.from),
      selection: doc.sliceString(value.from, value.to),
      after: doc.sliceString(value.to),
      instruction,
      history: [...this.history],
    };

    this.error = null;
    this.status = "running";
    this.render();
    this.showStreaming("");

    const run = this.host.run(request, (text) => {
      if (this.run === run) this.showStreaming(text);
    });
    this.run = run;
    run.result.then(
      (text) => {
        if (this.run !== run) return;
        this.run = null;
        this.finish(request, text);
      },
      (error: unknown) => {
        if (this.run !== run) return;
        this.run = null;
        this.error = error instanceof Error ? error.message : String(error);
        this.settle();
      },
    );
  }

  /** Stops the model run, keeping any earlier proposal on screen. */
  stop(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.cancel();
    this.settle();
  }

  accept(): void {
    const value = this.view.state.field(inlineField);
    if (!value || this.status !== "done" || this.proposal === null) return;
    const insert = this.proposal;
    this.cancelRun();
    this.view.dispatch({
      changes: { from: value.from, to: value.to, insert },
      selection: { anchor: value.from + insert.length },
      effects: endEffect.of(null),
      userEvent: "input.claude",
    });
    this.view.focus();
    this.resolve("accepted");
  }

  reject(): void {
    this.cancelRun();
    if (this.view.state.field(inlineField)?.session === this) {
      this.view.dispatch({ effects: endEffect.of(null) });
    }
    this.view.focus();
    this.resolve("rejected");
  }

  /** Ends the session without a verdict, as when another edit replaces it or the editor closes. */
  dispose(): void {
    this.cancelRun();
    this.resolve("dismissed");
  }

  private cancelRun(): void {
    const run = this.run;
    this.run = null;
    run?.cancel();
  }

  private resolve(outcome: InlineOutcome): void {
    const onResolve = this.onResolve;
    this.onResolve = null;
    onResolve?.(outcome);
  }

  private finish(request: InlineRunRequest, text: string): void {
    const proposal = cleanReplacement(text, request.selection);
    if (!proposal && !request.selection) {
      this.error = "Claude returned no text.";
      this.settle();
      return;
    }
    this.original = request.selection;
    this.proposal = proposal;
    this.history.push({ instruction: request.instruction, proposal });
    this.input.value = "";
    this.status = "done";
    this.render();
    this.view.dispatch({ effects: diffEffect.of(diffText(request.selection, proposal).removed) });
  }

  /** Returns to a resting state after a run was stopped or failed. */
  private settle(): void {
    this.status = this.proposal === null ? "idle" : "done";
    this.render();
  }

  private onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (this.status === "running") this.stop();
      else this.reject();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (this.status === "done") this.accept();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      this.submit();
    }
  }

  private showStreaming(text: string): void {
    this.proposalEl.className = "claude-inline-proposal is-streaming";
    this.proposalEl.textContent = text;
    this.proposalEl.hidden = text === "";
    this.view.requestMeasure();
  }

  private render(): void {
    const doc = this.promptEl.ownerDocument;
    const mod = this.host.modKeyLabel ?? "Ctrl+";
    this.promptEl.dataset.status = this.status;
    this.input.placeholder =
      this.status === "done"
        ? "Follow-up instruction…"
        : this.insertMode
          ? "Describe what to write…"
          : "Describe the edit…";

    this.statusEl.textContent =
      this.error ??
      (this.status === "running"
        ? "Claude is writing…"
        : this.status === "done"
          ? "Review the change"
          : "");
    this.statusEl.classList.toggle("is-error", this.error !== null);

    const button = (label: string, hint: string, primary: boolean, onClick: () => void) => {
      const el = element(
        doc,
        "button",
        primary ? "claude-inline-button mod-cta" : "claude-inline-button",
      );
      el.type = "button";
      el.append(label, element(doc, "kbd", "claude-inline-kbd", hint));
      el.addEventListener("click", onClick);
      return el;
    };
    const accept = () => {
      this.accept();
    };
    const reject = () => {
      this.reject();
    };
    const buttons =
      this.status === "running"
        ? [
            button("Stop", "Esc", false, () => {
              this.stop();
            }),
          ]
        : this.status === "done"
          ? [button("Accept", `${mod}↵`, true, accept), button("Reject", "Esc", false, reject)]
          : [
              button("Generate", "↵", true, () => {
                this.submit();
              }),
              button("Cancel", "Esc", false, reject),
            ];
    this.actionsEl.replaceChildren(...buttons);

    if (this.status !== "running") this.renderProposal();
    this.view.requestMeasure();
  }

  /** Shows the proposal with the added words highlighted. */
  private renderProposal(): void {
    const doc = this.proposalEl.ownerDocument;
    this.proposalEl.className = "claude-inline-proposal";
    if (this.proposal === null) {
      this.proposalEl.hidden = true;
      this.proposalEl.replaceChildren();
      return;
    }
    this.proposalEl.hidden = false;
    const diff = diffText(this.original, this.proposal);
    if (this.proposal === "") {
      this.proposalEl.replaceChildren(
        element(doc, "span", "claude-inline-note", "Deletes the selected text"),
      );
    } else {
      this.proposalEl.replaceChildren(
        ...diff.parts.map((part) =>
          element(doc, "span", part.added ? "claude-inline-added" : "", part.text),
        ),
      );
    }
  }
}

/** Stops a model run that is still going when its editor is closed. */
const disposeWithEditor = ViewPlugin.define((view) => ({
  destroy() {
    view.state.field(inlineField, false)?.session.dispose();
  },
}));

const inlineKeymap = Prec.highest(
  keymap.of([
    {
      key: "Escape",
      run(view) {
        const session = view.state.field(inlineField, false)?.session;
        if (!session) return false;
        if (session.status === "running") session.stop();
        else session.reject();
        return true;
      },
    },
    {
      key: "Mod-Enter",
      run(view) {
        const session = view.state.field(inlineField, false)?.session;
        if (session?.status !== "done") return false;
        session.accept();
        return true;
      },
    },
  ]),
);

/** The editor extension. Register it once per editor. */
export function inlineEdit(host: InlineEditHost): Extension {
  return [hostFacet.of(host), inlineField, disposeWithEditor, inlineKeymap];
}

function begin(view: EditorView, from: number, to: number, notePath: string): InlineSession {
  const host = view.state.facet(hostFacet);
  if (!host) throw new Error("The inlineEdit extension is not installed in this editor.");
  view.state.field(inlineField)?.session.dispose();
  const session = new InlineSession(view, host, notePath, from === to);
  view.dispatch({
    effects: [
      startEffect.of({ from, to, session, removed: [] }),
      EditorView.scrollIntoView(from, { y: "nearest", yMargin: 120 }),
    ],
  });
  return session;
}

/** Opens the prompt box on the current selection, or at the cursor when nothing is selected. */
export function startInlineEdit(view: EditorView, options: { notePath: string }): void {
  const { from, to } = view.state.selection.main;
  const session = begin(view, from, to, options.notePath);
  session.focus();
}

/** Shows a ready-made replacement for a range as a diff to accept or reject. */
export function proposeEdit(
  view: EditorView,
  options: {
    notePath: string;
    from: number;
    to: number;
    proposal: string;
    instruction?: string;
    /** Called once when the proposal is accepted, rejected or closed some other way. */
    onResolve?: (outcome: InlineOutcome) => void;
  },
): void {
  const session = begin(view, options.from, options.to, options.notePath);
  session.onResolve = options.onResolve ?? null;
  const original = view.state.doc.sliceString(options.from, options.to);
  session.preset(original, options.proposal, options.instruction ?? "Edit proposed in chat");
  view.dispatch({ effects: diffEffect.of(diffText(original, options.proposal).removed) });
  session.focus();
}

export interface InlineEditInfo {
  from: number;
  to: number;
  status: InlineStatus;
  proposal: string | null;
}

/** The inline edit currently open in an editor, if any. */
export function activeInlineEdit(state: EditorState): InlineEditInfo | null {
  const value = state.field(inlineField, false);
  if (!value) return null;
  return {
    from: value.from,
    to: value.to,
    status: value.session.status,
    proposal: value.session.proposal,
  };
}

/** Accepts the open proposal; returns false when there is nothing to accept. */
export function acceptInlineEdit(view: EditorView): boolean {
  const session = view.state.field(inlineField, false)?.session;
  if (session?.status !== "done") return false;
  session.accept();
  return true;
}

/** Closes the open inline edit without changing the note. */
export function rejectInlineEdit(view: EditorView): boolean {
  const session = view.state.field(inlineField, false)?.session;
  if (!session) return false;
  session.reject();
  return true;
}
