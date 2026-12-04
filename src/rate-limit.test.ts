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

function socket(address: string) {
  const family = address.includes(":") ? "IPv6" : "IPv4";
  return {
    requestIP() {
      return { address, family, port: 40000 };
    },
  };
}

async function syncGuess(
  peer: string,
  headers: Record<string, string> = {},
) {
  return app.request(
    "/syncs/documents",
    {
      headers: {
        "x-auth-user": "nobody",
        "x-auth-key": "wrong-password",
        ...headers,
      },
    },
    socket(peer),
  );
}

test("a public client cannot rotate forwarding headers", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const response = await syncGuess("203.0.113.50", {
      "x-forwarded-for": `198.51.100.${i}`,
      "x-real-ip": `198.51.100.${i}`,
    });
    statuses.push(response.status);
  }

  expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
  expect(statuses[10]).toBe(429);
  expect(statuses[11]).toBe(429);
});

test("a private proxy counts the last forwarded hop, not an earlier spoof", async () => {
  const limited: number[] = [];
  for (let i = 0; i < 11; i++) {
    const response = await syncGuess("172.18.0.2", {
      "x-forwarded-for": `9.9.9.9, 198.51.100.30`,
      "x-real-ip": "9.9.9.9",
    });
    limited.push(response.status);
  }
  const sameVisitor = await syncGuess("172.18.0.2", {
    "x-forwarded-for": "8.8.8.8, 198.51.100.30",
  });
  const nextVisitor = await syncGuess("172.18.0.2", {
    "x-forwarded-for": "8.8.8.8, 198.51.100.31",
  });

  expect(limited.slice(0, 10).every((status) => status === 401)).toBe(true);
  expect(limited[10]).toBe(429);
  expect(sameVisitor.status).toBe(429);
  expect(nextVisitor.status).toBe(401);
});

test("x-real-ip is the visitor only when the proxy sends no forwarded-for", async () => {
  const limited: number[] = [];
  for (let i = 0; i < 11; i++) {
    const response = await syncGuess("127.0.0.1", {
      "x-real-ip": "198.51.100.40",
    });
    limited.push(response.status);
  }
  const nextVisitor = await syncGuess("127.0.0.1", {
    "x-real-ip": "198.51.100.41",
  });

  expect(limited.slice(0, 10).every((status) => status === 401)).toBe(true);
  expect(limited[10]).toBe(429);
  expect(nextVisitor.status).toBe(401);
});

test("a mapped private peer is still the proxy", async () => {
  const limited: number[] = [];
  for (let i = 0; i < 11; i++) {
    const response = await syncGuess("::ffff:192.168.1.2", {
      "x-forwarded-for": "198.51.100.50",
    });
    limited.push(response.status);
  }
  const nextVisitor = await syncGuess("::ffff:192.168.1.2", {
    "x-forwarded-for": "198.51.100.51",
  });

  expect(limited.slice(0, 10).every((status) => status === 401)).toBe(true);
  expect(limited[10]).toBe(429);
  expect(nextVisitor.status).toBe(401);
});
