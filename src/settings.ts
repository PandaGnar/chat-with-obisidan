import { type App, Notice, PluginSettingTab, Setting } from "obsidian";
import type ClaudeInlinePlugin from "./main";
import type { EditStatus } from "./reviewQueue";

export interface PluginSettings {
  /** Path or name of the Claude Code executable. */
  claudePath: string;
  /** Model for inline edits; empty uses Claude Code's default. */
  inlineModel: string;
  /** Model for the chat; empty uses Claude Code's default. */
  chatModel: string;
  /** Which model service each feature uses. */
  inlineBackend: BackendChoice;
  chatBackend: BackendChoice;
  /** Address of a local, Anthropic-compatible model server. */
  localEndpoint: string;
  /** Model name the local server expects. */
  localModel: string;
  /** Key for the local server, if it needs one. */
  localApiKey: string;
  /** Whether edits proposed in chat open for review one after another, without being asked. */
  reviewQueue: boolean;
}

export type BackendChoice = "claude" | "local";
export type Feature = "inline" | "chat";

export const DEFAULT_SETTINGS: PluginSettings = {
  claudePath: "claude",
  inlineModel: "haiku",
  chatModel: "",
  inlineBackend: "claude",
  chatBackend: "claude",
  localEndpoint: "",
  localModel: "",
  localApiKey: "",
  reviewQueue: false,
};

export interface StoredMessage {
  role: "user" | "assistant";
  text: string;
  /** Labels of the notes and selections attached to a user message. */
  contexts?: string[];
  isError?: boolean;
  /** Review status of each edit the message proposes, in order; null for one not yet reviewed. */
  edits?: (EditStatus | null)[];
  /** Outcome of each file the message asked to open, in order. */
  opens?: OpenStatus[];
}

/** What became of a request from the chat to open a file in a tab. */
export type OpenStatus = "opened" | "not-found" | "rate-limited" | "failed";

export interface Conversation {
  id: string;
  title: string;
  /** Claude Code session to resume, once the first reply has arrived. */
  sessionId?: string;
  messages: StoredMessage[];
  updatedAt: number;
}

export interface PluginData {
  settings: PluginSettings;
  conversations: Conversation[];
}

/** Conversations kept in the plugin's data file. */
export const MAX_CONVERSATIONS = 30;

export class SettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: ClaudeInlinePlugin,
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Claude Code executable")
      .setDesc(
        "Name or full path of the Claude Code command-line program. Set a full path if it is not found.",
      )
      .addText((text) =>
        text
          .setPlaceholder("claude")
          .setValue(this.plugin.settings.claudePath)
          .onChange(async (value) => {
            this.plugin.settings.claudePath = value.trim();
            await this.plugin.persist();
          }),
      )
      .addButton((button) =>
        button.setButtonText("Test").onClick(async () => {
          button.setDisabled(true);
          try {
            const reply = await this.plugin.testConnection("claude");
            new Notice(`Claude Code replied: ${reply}`);
          } catch (error) {
            new Notice(error instanceof Error ? error.message : String(error), 10000);
          } finally {
            button.setDisabled(false);
          }
        }),
      );

    new Setting(containerEl)
      .setName("Inline edit model")
      .setDesc(
        "Model for inline edits when they use Claude, as an alias (haiku, sonnet, opus) or a full model name. A fast model keeps edits snappy. Leave empty for the Claude Code default.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Default")
          .setValue(this.plugin.settings.inlineModel)
          .onChange(async (value) => {
            this.plugin.settings.inlineModel = value.trim();
            await this.plugin.persist();
          }),
      );

    new Setting(containerEl)
      .setName("Chat model")
      .setDesc(
        "Model for the chat sidebar when it uses Claude. Leave empty for the Claude Code default.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Default")
          .setValue(this.plugin.settings.chatModel)
          .onChange(async (value) => {
            this.plugin.settings.chatModel = value.trim();
            await this.plugin.persist();
          }),
      );

    new Setting(containerEl)
      .setName("Review queue")
      .setDesc(
        "Open the edits Claude proposes in chat one after another, as soon as the reply is complete. Approve each with Ctrl/Cmd+Shift+Y or reject it with Ctrl/Cmd+Shift+N; the next one opens straight away.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.reviewQueue).onChange(async (value) => {
          this.plugin.settings.reviewQueue = value;
          await this.plugin.persist();
        }),
      );

    new Setting(containerEl).setName("Local model").setHeading();

    new Setting(containerEl)
      .setName("Server address")
      .setDesc(
        "Address of a local model server that speaks the Anthropic API, such as http://localhost:8080. It is used only by this plugin; Claude Code elsewhere is unaffected.",
      )
      .addText((text) =>
        text
          .setPlaceholder("http://localhost:8080")
          .setValue(this.plugin.settings.localEndpoint)
          .onChange(async (value) => {
            this.plugin.settings.localEndpoint = value.trim();
            await this.plugin.persist();
          }),
      )
      .addButton((button) =>
        button.setButtonText("Test").onClick(async () => {
          button.setDisabled(true);
          try {
            const reply = await this.plugin.testConnection("local");
            new Notice(`The local model replied: ${reply}`);
          } catch (error) {
            new Notice(error instanceof Error ? error.message : String(error), 10000);
          } finally {
            button.setDisabled(false);
          }
        }),
      );

    new Setting(containerEl)
      .setName("Model name")
      .setDesc("The model name the local server expects.")
      .addText((text) =>
        text.setValue(this.plugin.settings.localModel).onChange(async (value) => {
          this.plugin.settings.localModel = value.trim();
          await this.plugin.persist();
        }),
      );

    new Setting(containerEl)
      .setName("Server key")
      .setDesc(
        "Only needed if the local server requires a key. Stored in this vault's plugin data.",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.setValue(this.plugin.settings.localApiKey).onChange(async (value) => {
          this.plugin.settings.localApiKey = value.trim();
          await this.plugin.persist();
        });
      });

    const choice = (name: string, desc: string, key: "inlineBackend" | "chatBackend") =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addDropdown((dropdown) =>
          dropdown
            .addOption("claude", "Claude")
            .addOption("local", "Local model")
            .setValue(this.plugin.settings[key])
            .onChange(async (value) => {
              this.plugin.settings[key] = value === "local" ? "local" : "claude";
              await this.plugin.persist();
            }),
        );
    choice(
      "Inline edit uses",
      "Inline edits need no tools, so they suit a local model well.",
      "inlineBackend",
    );
    choice(
      "Chat uses",
      "Searching the vault relies on the model using tools reliably, which smaller local models may not do.",
      "chatBackend",
    );
  }
}
