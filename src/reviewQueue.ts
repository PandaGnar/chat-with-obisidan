/** The queue of edits proposed in chat that are waiting to be reviewed, one at a time. */
import type { ProposedEdit } from "./editBlocks";
import type { InlineOutcome } from "./inline/inlineEdit";

/**
 * Where an edit stands. "failed" means it could not be placed in its note; "skipped" means its
 * review was closed without a verdict.
 */
export type EditStatus = "queued" | "reviewing" | "accepted" | "rejected" | "failed" | "skipped";

export interface QueuedEdit {
  edit: ProposedEdit;
  onStatus: (status: EditStatus) => void;
}

/**
 * Shows an edit for review and reports how the review ended. Resolves to "failed" when the edit
 * cannot be shown at all, and to "busy" when showing it now would interrupt the user; in both
 * cases `onResolve` is never called.
 */
export type OpenReview = (
  edit: ProposedEdit,
  onResolve: (outcome: InlineOutcome) => void,
) => Promise<"shown" | "failed" | "busy">;

export class ReviewQueue {
  private readonly waiting: QueuedEdit[] = [];
  private current: QueuedEdit | null = null;
  private opening = false;

  constructor(private readonly open: OpenReview) {}

  /** Whether an edit is on screen for review right now. */
  get reviewing(): boolean {
    return this.current !== null;
  }

  /** Edits still waiting behind the one under review. */
  get pending(): number {
    return this.waiting.length;
  }

  add(items: readonly QueuedEdit[]): void {
    for (const item of items) {
      this.waiting.push(item);
      item.onStatus("queued");
    }
    void this.next();
  }

  /** Opens the next waiting edit, unless one is already under review. */
  async next(): Promise<void> {
    if (this.current || this.opening) return;
    this.opening = true;
    try {
      for (let item = this.waiting.shift(); item; item = this.waiting.shift()) {
        const opened = item;
        let result: Awaited<ReturnType<OpenReview>>;
        try {
          result = await this.open(opened.edit, (outcome) => {
            this.resolve(opened, outcome);
          });
        } catch {
          result = "failed";
        }
        if (result === "shown") {
          this.current = opened;
          opened.onStatus("reviewing");
          return;
        }
        if (result === "busy") {
          // Stays first in line until the queue is asked for the next edit again.
          this.waiting.unshift(opened);
          return;
        }
        opened.onStatus("failed");
      }
    } finally {
      this.opening = false;
    }
  }

  private resolve(item: QueuedEdit, outcome: InlineOutcome): void {
    if (this.current !== item) return;
    this.current = null;
    if (outcome === "dismissed") {
      // Something else took over the editor; opening the next edit now would fight with it.
      item.onStatus("skipped");
      return;
    }
    item.onStatus(outcome);
    void this.next();
  }
}
