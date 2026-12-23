import { expect, test } from "bun:test";
import {
  clientIp,
  homepage,
  publicOrigin,
  renderRobots,
  renderSitemap,
  securityHeaders,
} from "../src/index";

test("client IP prefers the first forwarded address, then real IP, then socket", () => {
  const headers = new Headers();
  expect(clientIp(headers, "127.0.0.1")).toBe("127.0.0.1");
  headers.set("x-real-ip", "192.0.2.2");
  expect(clientIp(headers, "127.0.0.1")).toBe("192.0.2.2");
  headers.set("x-forwarded-for", "192.0.2.1, 192.0.2.3");
  expect(clientIp(headers, "127.0.0.1")).toBe("192.0.2.1");
});

test("the static homepage can display the browser origin under its CSP", () => {
  expect(homepage).toContain('<link rel="canonical" href="/"');
  expect(homepage).toContain('content="/public/sync-hero.png"');
  expect(homepage).toContain('id="server-url"');
  const script = homepage.match(/<script>(.*?)<\/script>/s)?.[1] ?? "";
  expect(script).toContain("location.origin");
  const hash = new Bun.CryptoHasher("sha256").update(script).digest("base64");
  const policy = securityHeaders["Content-Security-Policy"];
  expect(policy).toContain(`'sha256-${hash}'`);
  expect(policy).toContain("object-src 'none'");
});

test("proxy headers change the origin only when valid", () => {
  const url = "http://localhost:3000/path";
  const headers = new Headers({
    "x-forwarded-host": "first.example, reader.example:8443",
    "x-forwarded-proto": "http, https",
  });
  expect(publicOrigin(url, headers)).toBe("https://reader.example:8443");
  headers.set("x-forwarded-host", "invalid/<script>");
  headers.set("x-forwarded-proto", "invalid");
  expect(publicOrigin(url, headers)).toBe("http://localhost:3000");
});

test("robots and sitemap use absolute URLs", () => {
  const origin = "https://reader.example:8443";
  expect(renderRobots(origin)).toContain(`Sitemap: ${origin}/sitemap.xml`);
  expect(renderSitemap(origin)).toContain(`<loc>${origin}/</loc>`);
});

test("the homepage references existing public assets", async () => {
  const paths = new Set(homepage.match(/\/public\/[\w.-]+/g));
  expect(paths.size).toBeGreaterThan(0);
  for (const path of paths) {
    expect(await Bun.file(`${import.meta.dir}/..${path}`).exists()).toBe(true);
  }
});
