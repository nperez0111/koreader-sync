import { expect, test } from "bun:test";
import { LoginRateLimiter } from "../src/index";

const firstIp = "192.0.2.1";
const secondIp = "192.0.2.2";

test("allows ten attempts per IP and blocks the eleventh", () => {
  const limiter = new LoginRateLimiter();

  for (let attempt = 1; attempt <= 10; attempt++) {
    expect(limiter.allow(firstIp, 0)).toBe(true);
  }

  expect(limiter.allow(firstIp, 0)).toBe(false);
  expect(limiter.allow(secondIp, 0)).toBe(true);
});

test("blocked attempts do not extend the one-minute window", () => {
  const limiter = new LoginRateLimiter();

  for (let attempt = 1; attempt <= 10; attempt++) {
    limiter.allow(firstIp, 0);
  }

  expect(limiter.allow(firstIp, 59_999)).toBe(false);
  expect(limiter.allow(firstIp, 60_000)).toBe(true);
});

test("cleanup preserves active limits and each IP resets on its own schedule", () => {
  const limiter = new LoginRateLimiter();
  limiter.allow(firstIp, 0);

  for (let attempt = 1; attempt <= 10; attempt++) {
    limiter.allow(secondIp, 30_000);
  }

  // The first window expires at 60s, the second at 90s.
  expect(limiter.allow(secondIp, 60_000)).toBe(false);
  expect(limiter.size).toBe(1);
  expect(limiter.allow(secondIp, 89_999)).toBe(false);
  expect(limiter.allow(secondIp, 90_000)).toBe(true);
});

test("expired IPs are swept at most once a minute, even after a long idle period", () => {
  const limiter = new LoginRateLimiter();
  limiter.allow(firstIp, 0);
  limiter.allow(secondIp, 30_000);

  // The first request after a long pause clears both old entries.
  const resume = 3_600_000;
  limiter.allow(firstIp, resume);
  expect(limiter.size).toBe(1);

  limiter.allow(secondIp, resume + 10_000);
  limiter.allow(firstIp, resume + 60_000);

  // The second IP expires at 70s but cleanup isn't due again until 120s.
  limiter.allow(firstIp, resume + 70_000);
  expect(limiter.size).toBe(2);
  limiter.allow(firstIp, resume + 120_000);
  expect(limiter.size).toBe(1);
});
