import type { EditorView } from "@codemirror/view";
import {
  type Editor,
  FileSystemAdapter,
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
  inlineEdit,
  type InlineRun,
  type InlineRunRequest,
  proposeEdit,
  rejectInlineEdit,
  startInlineEdit,
} from "./inline/inlineEdit";
import { buildInlinePrompt, type ChatContext, INLINE_SYSTEM_PROMPT } from "./prompts";
import {
  type BackendChoice,
  type Conversation,
  DEFAULT_SETTINGS,
  type Feature,
  MAX_CONVERSATIONS,
  type PluginData,
  type PluginSettings,
  SettingsTab,
} from "./settings";

/** Notes larger than this are attached by path only; Claude reads them from disk. */
const MAX_INLINED_NOTE_CHARS = 40_000;

/** The CodeMirror view behind an Obsidian editor. Not part of the public API, but stable. */
function editorViewOf(editor: Editor): EditorView | null {
  const cm = (editor as Editor & { cm?: EditorView }).cm;
  return cm && "state" in cm ? cm : null;
}

export default class ClaudeInlinePlugin extends Plugin {
  override settings: PluginSettings = { ...DEFAULT_SETTINGS };
  conversations: Conversation[] = [];
  backend: Backend = new ClaudeCliBackend(() => ({ claudePath: this.settings.claudePath }));

  override async onload(): Promise<void> {
    const stored = (await this.loadData()) as Partial<PluginData> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...stored?.settings };
    this.conversations = stored?.conversations ?? [];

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
        void this.openChat(this.contextFromActiveNote());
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

  /** Opens the note an edit targets and shows the edit there as a diff to accept or reject. */
  async reviewEdit(edit: ProposedEdit): Promise<void> {
    const file =
      this.app.vault.getFileByPath(edit.path) ??
      this.app.metadataCache.getFirstLinkpathDest(edit.path.replace(/\.md$/i, ""), "");
    if (!file) {
      new Notice(`Could not find the note "${edit.path}".`);
      return;
    }

    const { workspace } = this.app;
    let leaf = workspace
      .getLeavesOfType("markdown")
      .find((candidate) => candidate.getViewState().state?.file === file.path);
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.openFile(file);
    }
    await leaf.loadIfDeferred();
    workspace.setActiveLeaf(leaf, { focus: true });

    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;
    if (view.getMode() !== "source") {
      await view.setState({ ...view.getState(), mode: "source" }, { history: false });
    }
    const cm = editorViewOf(view.editor);
    if (!cm) return;

    const located = locateEdit(cm.state.doc.toString(), edit.search);
    if (!located.ok) {
      const reason =
        located.reason === "ambiguous"
          ? "the text to replace appears more than once in the note"
          : "the text to replace is no longer in the note";
      new Notice(`Could not place this edit: ${reason}. Ask Claude to propose it again.`, 8000);
      return;
    }
    proposeEdit(cm, {
      notePath: file.path,
      from: located.from,
      to: located.to,
      proposal: edit.replace,
    });
  }
}
