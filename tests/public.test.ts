import { expect, test } from "bun:test";
import {
  homepage,
  publicOrigin,
  renderRobots,
  renderSitemap,
  securityHeaders,
} from "../src/index";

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
