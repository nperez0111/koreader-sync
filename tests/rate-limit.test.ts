import { expect, test } from "bun:test";
import {
  clientIp,
  LoginRateLimiter,
  openDatabase,
  parseTrustedProxies,
  registerUser,
  serve,
} from "../src/index";

const firstIp = "192.0.2.1";
const secondIp = "192.0.2.2";

test("only explicitly trusted peers can forward a client IP", () => {
  const headers = new Headers({
    "x-forwarded-for": `${firstIp}, ${secondIp}`,
    "x-real-ip": firstIp,
  });
  const peer = "127.0.0.1";
  expect(clientIp(headers, peer, parseTrustedProxies())).toBe(peer);
  const trusted = parseTrustedProxies("::1, 127.0.0.1, unknown");
  expect(clientIp(headers, "unknown", trusted)).toBe("unknown");
  expect(clientIp(headers, "172.18.0.2", trusted)).toBe("172.18.0.2");
  expect(clientIp(headers, peer, trusted)).toBe(secondIp);
  headers.set("x-forwarded-for", "invalid");
  expect(clientIp(headers, peer, trusted)).toBe(peer);
  headers.delete("x-forwarded-for");
  expect(clientIp(headers, "::1", trusted)).toBe(firstIp);
  headers.delete("x-real-ip");
  expect(clientIp(headers, peer, trusted)).toBe(peer);
});

test("finishing an old check cannot free a slot in a new window", () => {
  const limiter = new LoginRateLimiter();
  const release = limiter.reserve(firstIp, 0)!;
  for (let i = 0; i < 10; i++) expect(limiter.allow(firstIp, 60_000)).toBe(true);
  release();
  expect(limiter.allow(firstIp, 60_000)).toBe(false);
});

test("login and sync share failures, independently of registration and successful syncs", async () => {
  const db = openDatabase(":memory:");
  const server = serve("127.0.0.1", 0, db);
  async function status(path: string, method = "GET", password = "wrong") {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: { "x-auth-user": "reader", "x-auth-key": password },
    });
    await response.text();
    return response.status;
  }
  try {
    await registerUser(db, { username: "reader", password: "pass" },
      process.env.PASSWORD_SALT || "default_salt_change_in_production", false);
    for (let i = 0; i < 9; i++) {
      expect(await status("/users/auth")).toBe(401);
    }
    for (let i = 0; i < 11; i++) {
      expect(await status("/syncs/documents", "GET", "pass")).toBe(200);
    }
    expect(await status("/syncs/progress", "PUT")).toBe(401);
    expect(await status("/users/auth")).toBe(429);
    expect(await status("/syncs/progress/book")).toBe(429);
    expect(await status("/syncs/documents")).toBe(429);
    for (let i = 0; i < 10; i++) {
      expect(await status("/users/create", "POST")).toBe(400);
    }
    expect(await status("/users/create", "POST")).toBe(429);
  } finally {
    await server.stop(true);
    db.close();
  }
});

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
