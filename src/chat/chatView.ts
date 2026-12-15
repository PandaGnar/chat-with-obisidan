import {
  type App,
  FuzzySuggestModal,
  ItemView,
  MarkdownRenderer,
  setIcon,
  type TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { CancelledError, type RunHandle } from "../backend/types";
import { parseMessage, type ProposedEdit } from "../editBlocks";
import type ClaudeInlinePlugin from "../main";
import { buildChatPrompt, CHAT_SYSTEM_PROMPT, type ChatContext, contextLabel } from "../prompts";
import type { Conversation, StoredMessage } from "../settings";

export const CHAT_VIEW_TYPE = "claude-inline-chat";

/** The chat can read and search the vault, and nothing else. */
const CHAT_TOOLS = ["Read", "Grep", "Glob"] as const;

/** Minimum time between re-renders of a reply that is streaming in. */
const STREAM_RENDER_INTERVAL_MS = 120;

function newConversation(): Conversation {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    title: "New chat",
    messages: [],
    updatedAt: Date.now(),
  };
}

function sameContext(a: ChatContext, b: ChatContext): boolean {
  if (a.kind !== b.kind || a.path !== b.path) return false;
  return a.kind === "note" || (b.kind === "selection" && a.text === b.text);
}

class NotePicker extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private readonly onPick: (file: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder("Attach a note…");
  }

  override getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles();
  }

  override getItemText(file: TFile): string {
    return file.path;
  }

  override onChooseItem(file: TFile): void {
    this.onPick(file);
  }
}

export class ChatView extends ItemView {
  private conversation: Conversation = newConversation();
  private pendingContexts: ChatContext[] = [];
  private run: RunHandle | null = null;
  /** Bumped on every render of the streaming reply, so stale async renders are dropped. */
  private renderToken = 0;

  private historyEl!: HTMLSelectElement;
  private messagesEl!: HTMLElement;
  private chipsEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private sendButton!: HTMLButtonElement;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: ClaudeInlinePlugin,
  ) {
    super(leaf);
  }

  override getViewType(): string {
    return CHAT_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "Claude";
  }

  override getIcon(): string {
    return "message-square";
  }

  protected override onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("claude-inline-chat");

    const header = root.createDiv({ cls: "claude-inline-chat-header" });
    this.historyEl = header.createEl("select", { cls: "dropdown claude-inline-chat-history" });
    this.historyEl.setAttribute("aria-label", "Conversations");
    this.historyEl.addEventListener("change", () => {
      this.switchConversation(this.historyEl.value);
    });
    const newButton = header.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "New chat" },
    });
    setIcon(newButton, "plus");
    newButton.addEventListener("click", () => {
      this.newConversation();
    });
    const deleteButton = header.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "Delete this chat" },
    });
    setIcon(deleteButton, "trash-2");
    deleteButton.addEventListener("click", () => {
      void this.deleteConversation();
    });

    this.messagesEl = root.createDiv({ cls: "claude-inline-chat-messages" });

    const composer = root.createDiv({ cls: "claude-inline-chat-composer" });
    this.chipsEl = composer.createDiv({ cls: "claude-inline-chat-chips" });
    this.inputEl = composer.createEl("textarea", {
      cls: "claude-inline-chat-input",
      attr: { rows: "2", placeholder: "Ask about your notes… (@ to attach a note)" },
    });
    const footer = composer.createDiv({ cls: "claude-inline-chat-footer" });
    this.statusEl = footer.createSpan({ cls: "claude-inline-chat-status" });
    this.sendButton = footer.createEl("button", { cls: "mod-cta", text: "Send" });

    this.inputEl.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.send();
      } else if (event.key === "Escape" && this.run) {
        event.preventDefault();
        this.stop();
      }
    });
    this.inputEl.addEventListener("input", (event) => {
      this.onInput(event);
    });
    this.sendButton.addEventListener("click", () => {
      if (this.run) this.stop();
      else this.send();
    });

    const latest = this.plugin.conversations[0];
    if (latest) this.conversation = latest;
    this.renderAll();
    return Promise.resolve();
  }

  protected override onClose(): Promise<void> {
    this.run?.cancel();
    this.run = null;
    return Promise.resolve();
  }

  focusInput(): void {
    this.inputEl.focus();
  }

  /** Attaches a note or selection to the next message. */
  addContext(context: ChatContext): void {
    this.pendingContexts = [
      ...this.pendingContexts.filter((existing) => !sameContext(existing, context)),
      context,
    ];
    this.renderChips();
  }

  newConversation(): void {
    if (this.run) this.stop();
    if (this.conversation.messages.length > 0) this.conversation = newConversation();
    this.renderAll();
    this.focusInput();
  }

  private switchConversation(id: string): void {
    const target = this.plugin.conversations.find((conversation) => conversation.id === id);
    if (!target || target === this.conversation) return;
    if (this.run) this.stop();
    this.conversation = target;
    this.renderAll();
  }

  private async deleteConversation(): Promise<void> {
    if (this.run) this.stop();
    const id = this.conversation.id;
    this.plugin.conversations = this.plugin.conversations.filter((c) => c.id !== id);
    this.conversation = this.plugin.conversations[0] ?? newConversation();
    await this.plugin.persist();
    this.renderAll();
  }

  private onInput(event: InputEvent): void {
    const caret = this.inputEl.selectionStart;
    const value = this.inputEl.value;
    const typedAt = event.data === "@" && value.charAt(caret - 1) === "@";
    const atWordStart = caret < 2 || /\s/.test(value.charAt(caret - 2));
    if (!typedAt || !atWordStart) return;
    new NotePicker(this.app, (file) => {
      this.inputEl.value = value.slice(0, caret - 1) + value.slice(caret);
      this.inputEl.setSelectionRange(caret - 1, caret - 1);
      void this.app.vault.cachedRead(file).then((content) => {
        this.addContext(this.plugin.noteContext(file, content));
        this.focusInput();
      });
    }).open();
  }

  private send(): void {
    const text = this.inputEl.value.trim();
    if (!text || this.run) return;

    let cwd: string;
    let target: ReturnType<ClaudeInlinePlugin["runTarget"]>;
    try {
      cwd = this.plugin.vaultPath();
      target = this.plugin.runTarget("chat");
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
      return;
    }

    const conversation = this.conversation;
    const contexts = this.pendingContexts;
    this.pendingContexts = [];
    this.inputEl.value = "";

    if (conversation.messages.length === 0) {
      conversation.title = text.length > 48 ? `${text.slice(0, 48)}…` : text;
    }
    if (!this.plugin.conversations.includes(conversation)) {
      this.plugin.conversations.unshift(conversation);
    }
    conversation.messages.push({ role: "user", text, contexts: contexts.map(contextLabel) });
    const reply: StoredMessage = { role: "assistant", text: "" };
    conversation.messages.push(reply);
    conversation.updatedAt = Date.now();
    this.renderAll();

    const replyEl = this.messagesEl.lastElementChild as HTMLElement;
    let lastRender = 0;
    let trailing: number | null = null;
    const renderReply = () => {
      trailing = null;
      lastRender = Date.now();
      void this.renderAssistant(replyEl, reply.text, true);
    };

    this.setStatus("Thinking…");
    const run = this.plugin.backend.run(
      {
        prompt: buildChatPrompt(text, contexts),
        cwd,
        appendSystemPrompt: CHAT_SYSTEM_PROMPT,
        ...target,
        tools: CHAT_TOOLS,
        resumeSessionId: conversation.sessionId,
        persistSession: true,
      },
      {
        onText: (full) => {
          if (this.run !== run) return;
          reply.text = full;
          this.setStatus("Writing…");
          if (trailing !== null) return;
          const wait = Math.max(0, STREAM_RENDER_INTERVAL_MS - (Date.now() - lastRender));
          trailing = window.setTimeout(renderReply, wait);
        },
        onActivity: (label) => {
          if (this.run === run) this.setStatus(`${label}…`);
        },
      },
    );
    this.run = run;
    this.updateSendButton();

    const finish = () => {
      if (trailing !== null) window.clearTimeout(trailing);
      conversation.updatedAt = Date.now();
      void this.plugin.persist();
      if (this.run !== run) return;
      this.run = null;
      this.setStatus("");
      this.updateSendButton();
      if (this.conversation === conversation) {
        void this.renderAssistant(replyEl, reply.text, false, reply.isError);
      }
    };

    run.result.then(
      (result) => {
        reply.text = result.text;
        conversation.sessionId = result.sessionId ?? conversation.sessionId;
        finish();
      },
      (error: unknown) => {
        if (error instanceof CancelledError) {
          reply.text = reply.text ? `${reply.text}\n\n*Stopped.*` : "*Stopped.*";
        } else {
          const message = error instanceof Error ? error.message : String(error);
          reply.text = reply.text ? `${reply.text}\n\n${message}` : message;
          reply.isError = true;
          // A session that cannot be resumed would fail every later message too.
          if (conversation.sessionId) conversation.sessionId = undefined;
        }
        finish();
      },
    );
  }

  private stop(): void {
    this.run?.cancel();
  }

  private setStatus(text: string, isError = false): void {
    this.statusEl.setText(text);
    this.statusEl.toggleClass("is-error", isError);
  }

  private updateSendButton(): void {
    this.sendButton.setText(this.run ? "Stop" : "Send");
    this.sendButton.toggleClass("mod-cta", !this.run);
  }

  private renderAll(): void {
    this.renderHistory();
    this.renderChips();
    this.updateSendButton();
    this.messagesEl.empty();
    if (this.conversation.messages.length === 0) {
      const empty = this.messagesEl.createDiv({ cls: "claude-inline-chat-empty" });
      empty.createDiv({ text: "Ask Claude about your notes." });
      empty.createDiv({
        cls: "claude-inline-chat-hint",
        text: "Claude can read and search this vault. Changes it suggests are shown as a diff for you to accept or reject.",
      });
      return;
    }
    for (const message of this.conversation.messages) {
      if (message.role === "user") {
        this.renderUser(message);
      } else {
        const el = this.messagesEl.createDiv({ cls: "claude-inline-chat-message is-assistant" });
        void this.renderAssistant(el, message.text, false, message.isError);
      }
    }
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private renderHistory(): void {
    this.historyEl.empty();
    const conversations = this.plugin.conversations.includes(this.conversation)
      ? this.plugin.conversations
      : [this.conversation, ...this.plugin.conversations];
    for (const conversation of conversations) {
      this.historyEl.createEl("option", { text: conversation.title, value: conversation.id });
    }
    this.historyEl.value = this.conversation.id;
  }

  private renderChips(): void {
    this.chipsEl.empty();
    for (const context of this.pendingContexts) {
      const chip = this.chipsEl.createSpan({ cls: "claude-inline-chip" });
      setIcon(
        chip.createSpan({ cls: "claude-inline-chip-icon" }),
        context.kind === "note" ? "file-text" : "text-select",
      );
      chip.createSpan({ text: contextLabel(context) });
      const remove = chip.createSpan({
        cls: "claude-inline-chip-remove",
        attr: { "aria-label": "Remove" },
      });
      setIcon(remove, "x");
      remove.addEventListener("click", () => {
        this.pendingContexts = this.pendingContexts.filter((existing) => existing !== context);
        this.renderChips();
      });
    }
  }

  private renderUser(message: StoredMessage): void {
    const el = this.messagesEl.createDiv({ cls: "claude-inline-chat-message is-user" });
    if (message.contexts?.length) {
      const chips = el.createDiv({ cls: "claude-inline-chat-chips" });
      for (const label of message.contexts) {
        chips.createSpan({ cls: "claude-inline-chip", text: label });
      }
    }
    el.createDiv({ cls: "claude-inline-chat-text", text: message.text });
  }

  /** Renders a reply: Markdown as Markdown, proposed edits as cards. */
  private async renderAssistant(
    el: HTMLElement,
    text: string,
    streaming: boolean,
    isError = false,
  ): Promise<void> {
    const token = ++this.renderToken;
    const pinned =
      this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight < 40;

    const staging = createDiv();
    if (!text && streaming) {
      staging.createDiv({ cls: "claude-inline-chat-hint", text: "…" });
    }
    for (const segment of parseMessage(text)) {
      if (segment.type === "markdown") {
        const block = staging.createDiv({ cls: "markdown-rendered" });
        await MarkdownRenderer.render(this.app, segment.text, block, "", this);
      } else if (segment.type === "edit") {
        this.renderEdit(staging, segment.edit);
      } else {
        const card = staging.createDiv({ cls: "claude-inline-edit-card" });
        card.createDiv({
          cls: "claude-inline-edit-title",
          text: streaming
            ? `Writing an edit for ${segment.path || "a note"}…`
            : "Edit could not be read",
        });
        if (!streaming) card.createEl("pre", { text: segment.raw });
      }
    }
    // A newer render started while this one was awaiting the Markdown renderer.
    if (token !== this.renderToken && streaming) return;

    el.toggleClass("is-error", isError);
    el.replaceChildren(...Array.from(staging.childNodes));
    if (pinned) this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private renderEdit(parent: HTMLElement, edit: ProposedEdit): void {
    const card = parent.createDiv({ cls: "claude-inline-edit-card" });
    const title = card.createDiv({ cls: "claude-inline-edit-title" });
    title.createSpan({ text: edit.path });
    const review = title.createEl("button", { text: "Review in note" });
    review.addEventListener("click", () => {
      void this.plugin.reviewEdit(edit);
    });
    card.createEl("pre", { cls: "claude-inline-edit-old", text: edit.search });
    if (edit.replace) {
      card.createEl("pre", { cls: "claude-inline-edit-new", text: edit.replace });
    } else {
      card.createDiv({ cls: "claude-inline-chat-hint", text: "Deletes this text" });
    }
  }
}
