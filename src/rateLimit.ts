/** Allows at most `limit` actions in any window of `windowMs` milliseconds. */
export class RateLimiter {
  private taken: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Uses up one action if one is left; returns false, using nothing, when the limit is reached. */
  tryTake(): boolean {
    const time = this.now();
    this.taken = this.taken.filter((at) => time - at < this.windowMs);
    if (this.taken.length >= this.limit) return false;
    this.taken.push(time);
    return true;
  }
}
