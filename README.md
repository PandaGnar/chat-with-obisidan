# Claude Inline

Cursor-style inline edit and chat for Obsidian, powered by [Claude Code](https://claude.com/claude-code).

| Hotkey                 | What it does                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `Cmd/Ctrl + Shift + K` | Edit the selected text, or write at the cursor. The result is shown as a diff to accept or reject. |
| `Cmd/Ctrl + Shift + L` | Open the chat sidebar with the selection (or the current note) attached.                           |

Both can be rebound in **Settings → Hotkeys**.

## Requirements

- Obsidian 1.7.2 or later, desktop only.
- The Claude Code CLI, installed and logged in. Check with `claude --version` in a terminal.

## Install

```bash
npm install
```

```bash
npm run build
```

Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/claude-inline/`, then enable **Claude Inline** under **Settings → Community plugins**.

If Obsidian cannot find Claude Code, set its full path in the plugin settings (`which claude` prints it) and press **Test**.

## Inline edit

1. Select text (or just place the cursor) and press the hotkey.
2. Type an instruction and press `Enter`. `Shift + Enter` adds a line.
3. The proposal streams in below the selection. Removed words are struck through in the note, added words are highlighted in the proposal.
4. `Cmd/Ctrl + Enter` accepts, `Esc` rejects. Typing another instruction refines the proposal first.

`Esc` while Claude is writing stops it. An accepted edit is a single undo step.

## Chat

- Claude can read and search the vault (the Read, Grep and Glob tools). It cannot write files or run commands.
- Type `@` to attach another note.
- When you ask for a change, Claude proposes it as an edit card. **Review in note** opens the note and shows the change with the same accept/reject diff as inline edit.
- Conversations are kept (the 30 most recent) and resume their Claude Code session.

A `CLAUDE.md` file in the vault root is picked up by the chat as standing instructions, as in any Claude Code project.

## Settings

| Setting                | Default  | Notes                                                         |
| ---------------------- | -------- | ------------------------------------------------------------- |
| Claude Code executable | `claude` | Name or full path.                                            |
| Inline edit model      | `haiku`  | Alias or full model name. Empty uses the Claude Code default. |
| Chat model             | empty    | Empty uses the Claude Code default.                           |

## Using a local model

The plugin can send its own requests to a local model server instead of Claude. Claude Code everywhere else (your terminal, other projects) is unaffected: the redirect is applied only to the processes this plugin starts.

1. Run a server that speaks the Anthropic Messages API (`/v1/messages`).
2. Under **Local model** in the plugin settings, enter the server address and the model name, then press **Test**.
3. Set **Inline edit uses** and/or **Chat uses** to **Local model**.

Notes:

- Inline edit sends no tools and about 8k tokens at most for typical selections, so it suits local models well.
- Chat sends Claude Code's own instructions and three tools (roughly 6k tokens before any notes) and relies on the model calling tools correctly. Plan for a 32k to 64k context window.
- Claude Code does not know the context window of a custom model and assumes a very large one. Keep attached notes within what your model can take.
- In a local run the plugin sets a placeholder token and blanks `ANTHROPIC_API_KEY`, so no Anthropic key is sent to the server.

## Windows

The launch code handles both the native `claude.exe` and the npm `claude.cmd` shim, and this logic is unit tested, but the plugin has not been run on a Windows machine yet. If Claude Code is not found, set its full path in the settings.

## Development

Needs Node 22.18 or later: the tests run a TypeScript file directly.

| Command                    | What it does                                                    |
| -------------------------- | --------------------------------------------------------------- |
| `npm run dev`              | Rebuild `main.js` on change.                                    |
| `npm run check`            | Type-check, lint, format check and unit tests.                  |
| `npm test`                 | Unit tests (Vitest).                                            |
| `npm run test:integration` | Tests against the real Claude Code CLI. Uses a few tokens.      |
| `npm run lint`             | ESLint with typescript-eslint (strict) and Obsidian's rule set. |

Layout:

- `src/backend/` runs the Claude Code CLI headless and parses its streaming output.
- `src/inline/` is the inline edit UI, a CodeMirror 6 extension with no Obsidian dependency.
- `src/chat/` is the sidebar.
- `src/prompts.ts` and `src/editBlocks.ts` build prompts and parse proposed edits.

## Not built yet

Saved quick actions, per-hunk accept/reject, and a multi-file agent mode.
