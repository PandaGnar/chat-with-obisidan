/**
 * Working out how to start the Claude Code executable. Kept free of side
 * effects so the Windows behaviour can be tested on any platform.
 */
import * as path from "node:path";

export interface Launch {
  file: string;
  args: string[];
  /** Whether the command has to be run through the system shell. */
  shell: boolean;
}

/**
 * Apps launched from a desktop environment do not inherit the shell's PATH, so
 * the usual install locations of the `claude` binary are added to it.
 */
export function augmentedPath(
  currentPath: string | undefined,
  home: string,
  platform: NodeJS.Platform,
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const extra =
    platform === "win32"
      ? [join(home, ".local", "bin"), join(home, "AppData", "Roaming", "npm")]
      : [
          join(home, ".local", "bin"),
          join(home, ".claude", "local"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(home, ".npm-global", "bin"),
        ];
  const existing = (currentPath ?? "").split(delimiter).filter(Boolean);
  const merged = [...existing, ...extra.filter((dir) => !existing.includes(dir))];
  return merged.join(delimiter);
}

/** Extensions tried, in order, for a command given without one on Windows. */
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat"];

/**
 * Finds the file a command name refers to on Windows, where `claude` may be
 * `claude.exe` (native install) or `claude.cmd` (npm install). Returns the
 * command unchanged when nothing matches, so that starting it reports the error.
 */
export function resolveWindowsCommand(
  command: string,
  searchPath: string,
  exists: (file: string) => boolean,
): string {
  const win = path.win32;
  const candidates = (base: string) =>
    win.extname(base) ? [base] : WINDOWS_EXTENSIONS.map((extension) => base + extension);

  if (/[\\/]/.test(command)) {
    return candidates(command).find(exists) ?? command;
  }
  for (const dir of searchPath.split(";").filter(Boolean)) {
    const found = candidates(win.join(dir, command)).find(exists);
    if (found) return found;
  }
  return command;
}

/** Quotes one argument for cmd.exe. Arguments here are flags, names and file paths. */
export function quoteForCmd(arg: string): string {
  if (/^[A-Za-z0-9_\-.,:=\\/]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Decides how to start the CLI. Only a Windows batch shim (`.cmd`/`.bat`)
 * needs a shell, and then every argument has to be quoted by hand.
 */
export function resolveLaunch(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  searchPath: string,
  exists: (file: string) => boolean,
): Launch {
  if (platform !== "win32") return { file: command, args: [...args], shell: false };
  const file = resolveWindowsCommand(command, searchPath, exists);
  if (/\.(cmd|bat)$/i.test(file)) {
    return { file: quoteForCmd(file), args: args.map(quoteForCmd), shell: true };
  }
  return { file, args: [...args], shell: false };
}
