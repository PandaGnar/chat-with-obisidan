import { describe, expect, it } from "vitest";
import { diffText } from "../src/inline/diff";

/** Applying a diff by hand must reproduce both texts. */
function check(original: string, proposal: string) {
  const diff = diffText(original, proposal);
  expect(diff.parts.map((part) => part.text).join("")).toBe(proposal);

  let kept = "";
  let cursor = 0;
  for (const range of diff.removed) {
    kept += original.slice(cursor, range.from);
    cursor = range.to;
  }
  kept += original.slice(cursor);
  const unchanged = diff.parts
    .filter((part) => !part.added)
    .map((part) => part.text)
    .join("");
  expect(kept).toBe(unchanged);
  return diff;
}

describe("diffText", () => {
  it("marks a replaced word on both sides", () => {
    const diff = check("The quick brown fox", "The slow brown fox");
    expect(diff.removed).toEqual([{ from: 4, to: 9 }]);
    expect(diff.parts).toEqual([
      { text: "The ", added: false },
      { text: "slow", added: true },
      { text: " brown fox", added: false },
    ]);
  });

  it("reports no changes for identical text", () => {
    expect(check("same text", "same text")).toEqual({
      removed: [],
      parts: [{ text: "same text", added: false }],
    });
  });

  it("treats a full rewrite as one removal and one addition", () => {
    const diff = check("alpha", "omega");
    expect(diff.removed).toEqual([{ from: 0, to: 5 }]);
    expect(diff.parts).toEqual([{ text: "omega", added: true }]);
  });

  it("handles insertion into empty text and deletion to empty text", () => {
    expect(check("", "new")).toEqual({ removed: [], parts: [{ text: "new", added: true }] });
    expect(check("gone", "")).toEqual({ removed: [{ from: 0, to: 4 }], parts: [] });
  });

  it("stays consistent across multi-line and non-ASCII text", () => {
    check("- one\n- two\n- three\n", "1. one\n2. two\n3. three\n4. four\n");
    check("Café ☕ für zwei", "Café 🍵 für drei Personen");
    check("a  b\t\tc", "a b c");
  });
});
