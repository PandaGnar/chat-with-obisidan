import type { EditorView } from "@codemirror/view";
import {
  type Editor,
  FileSystemAdapter,
  Keymap,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  type TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { ClaudeCliBackend } from "./backend/claudeCli";
import { localEnvironment } from "./backend/local";
import type { Backend } from "./backend/types";
import { CHAT_VIEW_TYPE, ChatView } from "./chat/chatView";
import { locateEdit, type ProposedEdit } from "./editBlocks";
import {
  acceptInlineEdit,
  activeInlineEdit,
  inlineEdit,
  type InlineOutcome,
  type InlineRun,
  type InlineRunRequest,
  proposeEdit,
  rejectInlineEdit,
  startInlineEdit,
} from "./inline/inlineEdit";
import { RateLimiter } from "./rateLimit";
import { type QueuedEdit, ReviewQueue } from "./reviewQueue";
import { buildInlinePrompt, type ChatContext, INLINE_SYSTEM_PROMPT } from "./prompts";
import {
  type BackendChoice,
  type Conversation,
  DEFAULT_SETTINGS,
  type Feature,
  type OpenStatus,
  MAX_CONVERSATIONS,
  type PluginData,
  type PluginSettings,
  type StoredMessage,
  SettingsTab,
} from "./settings";

/** Notes larger than this are attached by path only; Claude reads them from disk. */
const MAX_INLINED_NOTE_CHARS = 40_000;

/** How many tabs the chat model may open in any one minute. */
export const MAX_TABS_PER_MINUTE = 10;

/** The CodeMirror view behind an Obsidian editor. Not part of the public API, but stable. */
function editorViewOf(editor: Editor): EditorView | null {
  const cm = (editor as Editor & { cm?: EditorView }).cm;
  return cm && "state" in cm ? cm : null;
}

export default class ClaudeInlinePlugin extends Plugin {
  override settings: PluginSettings = { ...DEFAULT_SETTINGS };
  conversations: Conversation[] = [];
  backend: Backend = new ClaudeCliBackend(() => ({ claudePath: this.settings.claudePath }));
  private readonly openLimiter = new RateLimiter(MAX_TABS_PER_MINUTE, 60_000);
  /** The editor showing the queued edit that is under review. */
  private queueView: EditorView | null = null;
  private readonly queue = new ReviewQueue(async (edit, onResolve) => {
    const result = await this.reviewEdit(edit, { onResolve, yieldToOpenEdit: true });
    if (result === "busy") return "busy";
    this.queueView = result;
    return result ? "shown" : "failed";
  });

  override async onload(): Promise<void> {
    const stored = (await this.loadData()) as Partial<PluginData> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...stored?.settings };
    this.conversations = stored?.conversations ?? [];
    // The queue does not outlive the app, so nothing saved can still be waiting in it.
    for (const conversation of this.conversations) {
      for (const message of conversation.messages) {
        message.edits = message.edits?.map((status) =>
          status === "queued" || status === "reviewing" ? null : status,
        );
      }
    }

    this.registerEditorExtension(
      inlineEdit({
        run: (request, onText) => this.runInline(request, onText),
        modKeyLabel: Platform.isMacOS ? "⌘" : "Ctrl+",
      }),
    );
    this.registerView(CHAT_VIEW_TYPE, (leaf) => new ChatView(leaf, this));
    this.addSettingTab(new SettingsTab(this.app, this));

    this.addCommand({
      id: "inline-edit",
      name: "Edit selection or write at cursor",
      // Default hotkeys are the point of this plugin; they can be rebound in Settings → Hotkeys.
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "k" }],
      editorCallback: (editor, ctx) => {
        const view = editorViewOf(editor);
        if (view) startInlineEdit(view, { notePath: ctx.file?.path ?? "Untitled" });
      },
    });

    this.addCommand({
      id: "open-chat",
      name: "Ask about selection or note",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "l" }],
      callback: () => {
        // The same key hides the chat, unless there is a selection to send to it.
        const context = this.contextFromActiveNote();
        if (context?.kind !== "selection" && this.hideChat()) return;
        void this.openChat(context);
      },
    });

    this.addCommand({
      id: "new-chat",
      name: "Start a new chat",
      callback: () => {
        void this.openChat(null).then((view) => view?.newConversation());
      },
    });

    this.addCommand({
      id: "accept-edit",
      name: "Accept proposed edit",
      editorCheckCallback: (checking, editor) => {
        const view = editorViewOf(editor);
        if (!view) return false;
        return checking ? true : acceptInlineEdit(view);
      },
    });

    this.addCommand({
      id: "reject-edit",
      name: "Reject proposed edit",
      editorCheckCallback: (checking, editor) => {
        const view = editorViewOf(editor);
        if (!view) return false;
        return checking ? true : rejectInlineEdit(view);
      },
    });

    // Obsidian handles hotkeys before a keypress reaches the editor or the prompt box, and it
    // already uses these keys: Mod+Enter opens the link under the cursor in a new tab, and
    // Mod+Shift+N creates a note. Its hotkeys are themselves a catch-all handler on the app
    // scope, so a catch-all placed ahead of that one lets an open proposal take the key first.
    // Returning undefined passes the key on to Obsidian untouched.
    const handler = this.app.scope.register(null, null, (event) => this.onReviewKey(event));
    // Handlers run in the order they were registered; the list itself is not public API. If it
    // is ever missing, ours stays last and these keys act only when Obsidian has no use for them.
    const handlers = (this.app.scope as { keys?: unknown[] }).keys;
    if (Array.isArray(handlers)) {
      handlers.remove(handler);
      handlers.unshift(handler);
    }
    this.register(() => {
      this.app.scope.unregister(handler);
    });

    this.addRibbonIcon("message-square", "Open Claude chat", () => {
      void this.openChat(null);
    });
  }

  /** Absolute path of the vault; Claude Code runs with it as the working directory. */
  vaultPath(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      throw new Error("Claude Inline needs a vault stored on the local file system.");
    }
    return adapter.getBasePath();
  }

  async persist(): Promise<void> {
    this.conversations = [...this.conversations]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CONVERSATIONS);
    const data: PluginData = { settings: this.settings, conversations: this.conversations };
    await this.saveData(data);
  }

  /** Model and environment for a run, depending on which service the feature is set to use. */
  runTarget(feature: Feature): { model: string; env?: Record<string, string> } {
    const { settings } = this;
    const choice = feature === "inline" ? settings.inlineBackend : settings.chatBackend;
    if (choice === "local") return this.localTarget();
    return { model: feature === "inline" ? settings.inlineModel : settings.chatModel };
  }

  private localTarget(): { model: string; env: Record<string, string> } {
    const { localEndpoint, localModel, localApiKey } = this.settings;
    const env = localEnvironment({
      endpoint: localEndpoint,
      model: localModel,
      apiKey: localApiKey,
    });
    return { model: localModel, env };
  }

  async testConnection(choice: BackendChoice): Promise<string> {
    const target = choice === "local" ? this.localTarget() : { model: this.settings.inlineModel };
    const { text } = await this.backend.run({
      prompt: "Reply with exactly: OK",
      cwd: this.vaultPath(),
      ...target,
      tools: [],
      persistSession: false,
    }).result;
    return text.trim();
  }

  private runInline(request: InlineRunRequest, onText: (text: string) => void): InlineRun {
    let handle;
    try {
      handle = this.backend.run(
        {
          prompt: buildInlinePrompt(request),
          cwd: this.vaultPath(),
          systemPrompt: INLINE_SYSTEM_PROMPT,
          ...this.runTarget("inline"),
          tools: [],
          persistSession: false,
        },
        { onText },
      );
    } catch (error) {
      // Misconfiguration (no vault path, no local server address) is shown in the prompt box.
      return {
        result: Promise.reject(error instanceof Error ? error : new Error(String(error))),
        cancel: () => undefined,
      };
    }
    return { result: handle.result.then((result) => result.text), cancel: handle.cancel };
  }

  /** The selection in the active note, or the whole note when nothing is selected. */
  private contextFromActiveNote(): ChatContext | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file;
    if (!view || !file) return null;
    const editor = view.editor;
    if (editor.somethingSelected()) {
      return {
        kind: "selection",
        path: file.path,
        text: editor.getSelection(),
        startLine: editor.getCursor("from").line + 1,
        endLine: editor.getCursor("to").line + 1,
      };
    }
    return this.noteContext(file, editor.getValue());
  }

  noteContext(file: TFile, content: string): ChatContext {
    return {
      kind: "note",
      path: file.path,
      content: content.length <= MAX_INLINED_NOTE_CHARS ? content : undefined,
    };
  }

  /** Sends edits proposed in chat to the review queue, which opens them one at a time. */
  queueEdits(items: readonly QueuedEdit[]): void {
    this.queue.add(items);
  }

  /** Handles the review keys; returns false when it used the key, undefined to pass it on. */
  private onReviewKey(event: KeyboardEvent): false | undefined {
    if (!Keymap.isModifier(event, "Mod") || event.altKey) return undefined;
    // A dialog on top (settings, a prompt) keeps its keys.
    if (activeDocument.querySelector(".modal-container")) return undefined;
    const key = event.key.toLowerCase();
    let used = false;
    if (key === "enter" && !event.shiftKey) {
      const editor = this.app.workspace.activeEditor?.editor;
      const view = editor ? editorViewOf(editor) : null;
      used = view !== null && acceptInlineEdit(view);
    } else if (key === "y" && event.shiftKey) {
      used = this.resolveReview(acceptInlineEdit);
    } else if (key === "n" && event.shiftKey) {
      used = this.resolveReview(rejectInlineEdit);
    }
    return used ? false : undefined;
  }

  /** Opens the next queued edit, if the queue was interrupted and none is under review. */
  resumeQueue(): void {
    void this.queue.next();
  }

  /** Finds a vault file from a path, or from a note name the way a wikilink would. */
  private findFile(path: string): TFile | null {
    return (
      this.app.vault.getFileByPath(path) ??
      this.app.metadataCache.getFirstLinkpathDest(path.replace(/\.md$/i, ""), "")
    );
  }

  /**
   * Opens files in tabs at the chat model's request, without taking the keyboard focus. Only
   * new tabs count towards the limit; a file that is already open is left as it is.
   */
  async openFiles(paths: readonly string[]): Promise<OpenStatus[]> {
    const { workspace } = this.app;
    const results: OpenStatus[] = [];
    let front: WorkspaceLeaf | null = null;
    for (const path of paths) {
      const file = this.findFile(path);
      if (!file) {
        results.push("not-found");
        continue;
      }
      const showing: WorkspaceLeaf[] = [];
      workspace.iterateRootLeaves((candidate) => {
        if (candidate.getViewState().state?.file === file.path) showing.push(candidate);
      });
      let leaf = showing[0] ?? null;
      if (!leaf) {
        if (!this.openLimiter.tryTake()) {
          results.push("rate-limited");
          continue;
        }
        try {
          leaf = workspace.getLeaf("tab");
          await leaf.openFile(file, { active: false });
        } catch {
          results.push("failed");
          continue;
        }
      }
      front ??= leaf;
      results.push("opened");
    }
    // Brings the first file to the front of its tab group; the user keeps typing in the chat.
    if (front) workspace.setActiveLeaf(front, { focus: false });
    return results;
  }

  /** Redraws a chat message wherever it is on screen, after one of its edits changed status. */
  redrawMessage(message: StoredMessage): void {
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      if (leaf.view instanceof ChatView) leaf.view.redrawMessage(message);
    }
  }

  /** Whether a note's editor already has an inline edit open. */
  private hasOpenEdit(view: unknown): boolean {
    if (!(view instanceof MarkdownView)) return false;
    const cm = editorViewOf(view.editor);
    return cm !== null && activeInlineEdit(cm.state) !== null;
  }

  /**
   * Approves or rejects the edit under review: the queue's, wherever the focus is, or else the
   * proposal open in the active note. With neither, it reopens a queue that was interrupted.
   */
  private resolveReview(act: (view: EditorView) => boolean): boolean {
    const editor = this.app.workspace.activeEditor?.editor;
    const view = this.queue.reviewing ? this.queueView : editor ? editorViewOf(editor) : null;
    if (view && act(view)) return true;
    if (this.queue.reviewing || this.queue.pending === 0) return false;
    void this.queue.next();
    return true;
  }

  /** Hides the chat if it is on screen; returns false when there was nothing to hide. */
  private hideChat(): boolean {
    const { workspace } = this.app;
    const leaf = workspace
      .getLeavesOfType(CHAT_VIEW_TYPE)
      .find((candidate) => candidate.view.containerEl.isShown());
    if (!leaf) return false;

    const root = leaf.getRoot();
    if (root === workspace.rightSplit) workspace.rightSplit.collapse();
    else if (root === workspace.leftSplit) workspace.leftSplit.collapse();
    else leaf.detach();

    const note = workspace.getMostRecentLeaf(workspace.rootSplit);
    if (note) workspace.setActiveLeaf(note, { focus: true });
    return true;
  }

  /** Reveals the chat sidebar, attaching a context if one is given. */
  async openChat(context: ChatContext | null): Promise<ChatView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: CHAT_VIEW_TYPE, active: true });
    }
    if (!leaf) return null;
    await workspace.revealLeaf(leaf);
    await leaf.loadIfDeferred();
    if (!(leaf.view instanceof ChatView)) return null;
    if (context) leaf.view.addContext(context);
    leaf.view.focusInput();
    return leaf.view;
  }

  /**
   * Opens the note an edit targets and shows the edit there as a diff to accept or reject.
   * Returns the editor showing it, or null if the edit could not be placed. With
   * `yieldToOpenEdit`, it returns "busy" and touches nothing when the user has an inline edit
   * open in the active note or in the edit's own note.
   */
  async reviewEdit(
    edit: ProposedEdit,
    options: { onResolve?: (outcome: InlineOutcome) => void; yieldToOpenEdit?: boolean } = {},
  ): Promise<EditorView | "busy" | null> {
    const file = this.findFile(edit.path);
    if (!file) {
      new Notice(`Could not find the note "${edit.path}".`);
      return null;
    }

    const { workspace } = this.app;
    let leaf = workspace
      .getLeavesOfType("markdown")
      .find((candidate) => candidate.getViewState().state?.file === file.path);
    if (
      options.yieldToOpenEdit &&
      (this.hasOpenEdit(workspace.getActiveViewOfType(MarkdownView)) ||
        this.hasOpenEdit(leaf?.view))
    ) {
      return "busy";
    }
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.openFile(file);
    }
    await leaf.loadIfDeferred();
    workspace.setActiveLeaf(leaf, { focus: true });

    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return null;
    if (view.getMode() !== "source") {
      await view.setState({ ...view.getState(), mode: "source" }, { history: false });
    }
    const cm = editorViewOf(view.editor);
    if (!cm) return null;

    const located = locateEdit(cm.state.doc.toString(), edit.search);
    if (!located.ok) {
      const reason =
        located.reason === "ambiguous"
          ? "the text to replace appears more than once in the note"
          : "the text to replace is no longer in the note";
      new Notice(`Could not place this edit: ${reason}. Ask Claude to propose it again.`, 8000);
      return null;
    }
    proposeEdit(cm, {
      notePath: file.path,
      from: located.from,
      to: located.to,
      proposal: edit.replace,
      onResolve: options.onResolve,
    });
    return cm;
  }
}
