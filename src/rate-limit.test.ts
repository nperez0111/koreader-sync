import { mkdirSync } from "node:fs";
import { expect, test } from "bun:test";

mkdirSync("data", { recursive: true });
const { default: app } = await import("./index.tsx");

async function register(forwardedFor: string, username: string) {
  return app.request("/users/create", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": forwardedFor,
      "x-real-ip": forwardedFor,
    },
    body: JSON.stringify({ username, password: "password123" }),
  });
}

test("password guesses on sync routes are limited per socket, not per forwarded header", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const response = await app.request("/syncs/documents", {
      headers: {
        "x-auth-user": "nobody",
        "x-auth-key": "wrong-password",
        "x-forwarded-for": `198.51.100.${i}`,
        "x-real-ip": `198.51.100.${i}`,
      },
    });
    statuses.push(response.status);
  }

  expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
  expect(statuses[10]).toBe(429);
  expect(statuses[11]).toBe(429);
});

test("spoofed forwarding headers do not reset the auth rate limit", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const response = await register(`203.0.113.${i}`, `rate-limit-user-${i}`);
    statuses.push(response.status);
  }

  expect(statuses.slice(0, 10).every((status) => status === 201)).toBe(true);
  expect(statuses[10]).toBe(429);
  expect(statuses[11]).toBe(429);
});
