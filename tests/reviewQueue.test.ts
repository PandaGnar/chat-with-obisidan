import { describe, expect, it } from "vitest";
import type { ProposedEdit } from "../src/editBlocks";
import type { InlineOutcome } from "../src/inline/inlineEdit";
import { type EditStatus, ReviewQueue } from "../src/reviewQueue";

/** Lets promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(unplaceable: string[] = [], busy = { value: false }) {
  const opened: string[] = [];
  const statuses: Record<string, EditStatus[]> = {};
  let finish: ((outcome: InlineOutcome) => void) | null = null;

  const queue = new ReviewQueue((edit, onResolve) => {
    if (edit.path === "throws.md") return Promise.reject(new Error("could not open"));
    if (unplaceable.includes(edit.path)) return Promise.resolve("failed");
    if (busy.value) return Promise.resolve("busy");
    opened.push(edit.path);
    finish = onResolve;
    return Promise.resolve("shown");
  });
  const item = (path: string) => {
    const edit: ProposedEdit = { path, search: "old", replace: "new" };
    return {
      edit,
      onStatus: (status: EditStatus) => {
        (statuses[path] ??= []).push(status);
      },
    };
  };
  return {
    queue,
    opened,
    statuses,
    add: (...paths: string[]) => {
      queue.add(paths.map(item));
    },
    resolve: (outcome: InlineOutcome) => finish?.(outcome),
  };
}

describe("ReviewQueue", () => {
  it("opens the first edit and keeps the rest waiting", async () => {
    const t = setup();
    t.add("a.md", "b.md", "c.md");
    await settle();
    expect(t.opened).toEqual(["a.md"]);
    expect(t.statuses).toEqual({
      "a.md": ["queued", "reviewing"],
      "b.md": ["queued"],
      "c.md": ["queued"],
    });
    expect(t.queue.reviewing).toBe(true);
    expect(t.queue.pending).toBe(2);
  });

  it("opens the next edit as soon as one is approved or rejected", async () => {
    const t = setup();
    t.add("a.md", "b.md", "c.md");
    await settle();

    t.resolve("accepted");
    await settle();
    expect(t.opened).toEqual(["a.md", "b.md"]);
    expect(t.statuses["a.md"]).toEqual(["queued", "reviewing", "accepted"]);

    t.resolve("rejected");
    await settle();
    expect(t.opened).toEqual(["a.md", "b.md", "c.md"]);
    expect(t.statuses["b.md"]).toEqual(["queued", "reviewing", "rejected"]);

    t.resolve("accepted");
    await settle();
    expect(t.queue.reviewing).toBe(false);
    expect(t.queue.pending).toBe(0);
  });

  it("does not open a second edit while one is under review", async () => {
    const t = setup();
    t.add("a.md");
    await settle();
    t.add("b.md");
    await settle();
    expect(t.opened).toEqual(["a.md"]);
    expect(t.statuses["b.md"]).toEqual(["queued"]);
  });

  it("marks an edit that cannot be placed and moves on", async () => {
    const t = setup(["a.md"]);
    t.add("a.md", "b.md");
    await settle();
    expect(t.statuses["a.md"]).toEqual(["queued", "failed"]);
    expect(t.opened).toEqual(["b.md"]);
  });

  it("marks an edit whose note fails to open and moves on", async () => {
    const t = setup();
    t.add("throws.md", "b.md");
    await settle();
    expect(t.statuses["throws.md"]).toEqual(["queued", "failed"]);
    expect(t.opened).toEqual(["b.md"]);
  });

  it("waits, keeping its order, while the user is busy with an edit of their own", async () => {
    const busy = { value: true };
    const t = setup([], busy);
    t.add("a.md", "b.md");
    await settle();
    expect(t.opened).toEqual([]);
    expect(t.queue.pending).toBe(2);
    expect(t.statuses["a.md"]).toEqual(["queued"]);

    busy.value = false;
    await t.queue.next();
    expect(t.opened).toEqual(["a.md"]);
    expect(t.queue.pending).toBe(1);
  });

  it("pauses when a review is closed without a verdict, until asked for the next", async () => {
    const t = setup();
    t.add("a.md", "b.md");
    await settle();

    t.resolve("dismissed");
    await settle();
    expect(t.statuses["a.md"]).toEqual(["queued", "reviewing", "skipped"]);
    expect(t.opened).toEqual(["a.md"]);
    expect(t.queue.reviewing).toBe(false);

    await t.queue.next();
    expect(t.opened).toEqual(["a.md", "b.md"]);
  });

  it("ignores a verdict that arrives twice", async () => {
    const t = setup();
    t.add("a.md");
    await settle();
    const resolveFirst = t.resolve;
    resolveFirst("accepted");
    resolveFirst("rejected");
    await settle();
    expect(t.statuses["a.md"]).toEqual(["queued", "reviewing", "accepted"]);
  });
});
