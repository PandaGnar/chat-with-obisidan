import { describe, expect, it } from "vitest";
import {
  augmentedPath,
  quoteForCmd,
  resolveLaunch,
  resolveWindowsCommand,
} from "../src/backend/launch";

const existing =
  (...files: string[]) =>
  (file: string) =>
    files.includes(file);

describe("augmentedPath", () => {
  it("appends the usual install locations after the existing entries", () => {
    const result = augmentedPath("/usr/bin:/bin", "/home/me", "linux").split(":");
    expect(result.slice(0, 2)).toEqual(["/usr/bin", "/bin"]);
    expect(result).toEqual(
      expect.arrayContaining(["/home/me/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]),
    );
  });

  it("does not duplicate entries and copes with an unset PATH", () => {
    const result = augmentedPath("/usr/local/bin", "/home/me", "darwin").split(":");
    expect(result.filter((dir) => dir === "/usr/local/bin")).toHaveLength(1);
    expect(augmentedPath(undefined, "/home/me", "linux")).toMatch(/^\/home\/me\/\.local\/bin:/);
  });

  it("uses Windows separators on Windows", () => {
    const result = augmentedPath("C:\\Windows", "C:\\Users\\me", "win32");
    expect(result).toBe(
      "C:\\Windows;C:\\Users\\me\\.local\\bin;C:\\Users\\me\\AppData\\Roaming\\npm",
    );
  });
});

describe("resolveWindowsCommand", () => {
  const searchPath = "C:\\Windows;C:\\Users\\me\\.local\\bin;C:\\Users\\me\\AppData\\Roaming\\npm";
  const exe = "C:\\Users\\me\\.local\\bin\\claude.exe";
  const cmd = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd";

  it("finds the native executable on the search path", () => {
    expect(resolveWindowsCommand("claude", searchPath, existing(exe))).toBe(exe);
  });

  it("finds the npm shim when there is no native executable", () => {
    expect(resolveWindowsCommand("claude", searchPath, existing(cmd))).toBe(cmd);
  });

  it("prefers earlier directories, and the executable within a directory", () => {
    expect(resolveWindowsCommand("claude", searchPath, existing(exe, cmd))).toBe(exe);
    const both = existing("C:\\tools\\claude.exe", "C:\\tools\\claude.cmd");
    expect(resolveWindowsCommand("claude", "C:\\tools", both)).toBe("C:\\tools\\claude.exe");
  });

  it("completes a path given without an extension", () => {
    expect(resolveWindowsCommand("C:\\tools\\claude", "", existing("C:\\tools\\claude.cmd"))).toBe(
      "C:\\tools\\claude.cmd",
    );
  });

  it("leaves a full path with an extension alone", () => {
    expect(resolveWindowsCommand(exe, searchPath, existing(exe))).toBe(exe);
    expect(
      resolveWindowsCommand("claude.exe", "C:\\tools", existing("C:\\tools\\claude.exe")),
    ).toBe("C:\\tools\\claude.exe");
  });

  it("returns the command unchanged when nothing is found", () => {
    expect(resolveWindowsCommand("claude", searchPath, existing())).toBe("claude");
    expect(resolveWindowsCommand("C:\\nope\\claude", searchPath, existing())).toBe(
      "C:\\nope\\claude",
    );
  });
});

describe("quoteForCmd", () => {
  it("leaves plain flags, names and simple paths alone", () => {
    for (const arg of ["--print", "stream-json", "Read,Grep,Glob", "C:\\Users\\me\\a.md", "a=b"]) {
      expect(quoteForCmd(arg)).toBe(arg);
    }
  });

  it("quotes anything the shell could misread, including an empty argument", () => {
    expect(quoteForCmd("")).toBe('""');
    expect(quoteForCmd("C:\\Users\\Jo Smith\\claude.cmd")).toBe(
      '"C:\\Users\\Jo Smith\\claude.cmd"',
    );
    expect(quoteForCmd("a&b")).toBe('"a&b"');
    expect(quoteForCmd("(x)")).toBe('"(x)"');
    expect(quoteForCmd('say "hi"')).toBe('"say \\"hi\\""');
  });
});

describe("resolveLaunch", () => {
  const args = ["--print", "--tools", "", "--system-prompt-file", "C:\\Temp\\my prompts\\a.md"];

  it("starts the command directly on macOS and Linux", () => {
    expect(resolveLaunch("claude", args, "darwin", "/usr/bin", existing())).toEqual({
      file: "claude",
      args,
      shell: false,
    });
  });

  it("starts a Windows executable directly, with untouched arguments", () => {
    const launch = resolveLaunch(
      "claude",
      args,
      "win32",
      "C:\\bin",
      existing("C:\\bin\\claude.exe"),
    );
    expect(launch).toEqual({ file: "C:\\bin\\claude.exe", args, shell: false });
  });

  it("runs a Windows batch shim through the shell with every argument quoted", () => {
    const shim = "C:\\Program Files\\nodejs\\claude.cmd";
    const launch = resolveLaunch(
      "claude",
      args,
      "win32",
      "C:\\Program Files\\nodejs",
      existing(shim),
    );
    expect(launch).toEqual({
      file: '"C:\\Program Files\\nodejs\\claude.cmd"',
      args: ["--print", "--tools", '""', "--system-prompt-file", '"C:\\Temp\\my prompts\\a.md"'],
      shell: true,
    });
  });

  it("does not use a shell when the command cannot be found, so the error is reported", () => {
    expect(resolveLaunch("claude", args, "win32", "C:\\bin", existing()).shell).toBe(false);
  });
});
