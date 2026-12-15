import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/rateLimit";

describe("RateLimiter", () => {
  it("allows up to the limit within the window, then refuses", () => {
    const limiter = new RateLimiter(3, 60_000, () => 1000);
    expect([1, 2, 3, 4].map(() => limiter.tryTake())).toEqual([true, true, true, false]);
  });

  it("frees an action once it is a full window old", () => {
    let time = 0;
    const limiter = new RateLimiter(2, 60_000, () => time);
    expect(limiter.tryTake()).toBe(true);
    time = 30_000;
    expect(limiter.tryTake()).toBe(true);
    time = 59_999;
    expect(limiter.tryTake()).toBe(false);
    time = 60_000;
    expect(limiter.tryTake()).toBe(true);
    expect(limiter.tryTake()).toBe(false);
    time = 90_000;
    expect(limiter.tryTake()).toBe(true);
  });

  it("does not count refused attempts against the limit", () => {
    let time = 0;
    const limiter = new RateLimiter(1, 1000, () => time);
    expect(limiter.tryTake()).toBe(true);
    time = 900;
    expect(limiter.tryTake()).toBe(false);
    time = 1000;
    expect(limiter.tryTake()).toBe(true);
  });
});
