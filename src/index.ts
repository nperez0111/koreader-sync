import { Database } from "bun:sqlite";
import type { BunRequest } from "bun";
import { mkdirSync } from "node:fs";
import { isIP } from "node:net";
import homeStyles from "../public/home.css" with { type: "text" };
import syncHero from "../public/sync-hero.svg" with { type: "text" };

const passwordSalt =
  process.env.PASSWORD_SALT || "default_salt_change_in_production";
const registrationDisabled =
  process.env.DISABLE_USER_REGISTRATION?.toLowerCase() === "true";

// Database

export function openDatabase(path: string) {
  const db = new Database(path, { create: true });
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      document TEXT NOT NULL,
      progress TEXT NOT NULL,
      percentage REAL NOT NULL,
      device TEXT NOT NULL,
      device_id TEXT NOT NULL,
      filename TEXT,
      title TEXT,
      authors TEXT,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id),
      UNIQUE(user_id, document)
    )
  `);

  // Migrate existing databases to include metadata columns
  const columns = db.prepare("PRAGMA table_info(progress)").all() as {
    name: string;
  }[];

  for (const column of ["filename", "title", "authors"]) {
    if (!columns.some(({ name }) => name === column)) {
      db.run(`ALTER TABLE progress ADD COLUMN ${column} TEXT`);
    }
  }

  // UNIQUE(user_id, document) covers individual lookups. List books in index order.
  db.run(`CREATE INDEX IF NOT EXISTS idx_progress_user_timestamp
          ON progress(user_id, timestamp DESC)`);
  db.run("DROP INDEX IF EXISTS idx_progress_document");
  db.run("DROP INDEX IF EXISTS idx_progress_user_id");

  return db;
}

// Rate limiting for registration and authentication

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const maxAttempts = 10;
const windowMs = 60_000;

export class LoginRateLimiter {
  private readonly attemptsByIp = new Map<string, RateLimitEntry>();
  private nextCleanupAt = 0;

  get size() {
    return this.attemptsByIp.size;
  }

  allow(ip: string, now: number): boolean {
    return this.reserve(ip, now) !== null;
  }

  // Hold a slot during verification so concurrent checks share the same limit.
  reserve(ip: string, now: number) {
    this.removeExpiredAttempts(now);

    // Each IP's window can expire between cleanup passes.
    let entry = this.attemptsByIp.get(ip);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      this.attemptsByIp.set(ip, entry);
    }

    if (entry.count >= maxAttempts) return null;
    entry.count++;
    return () => { entry.count--; };
  }

  // Only an incoming request can trigger cleanup, at most once per minute.
  private removeExpiredAttempts(now: number) {
    if (now < this.nextCleanupAt) return;

    this.nextCleanupAt = now + windowMs;

    for (const [ip, entry] of this.attemptsByIp) {
      if (entry.resetAt <= now) {
        this.attemptsByIp.delete(ip);
      }
    }
  }
}

export function parseTrustedProxies(value = "") {
  return new Set(
    value.split(",").map(ip => ip.trim()).filter(ip => isIP(ip))
  );
}

export function clientIp(headers: Headers, peer: string, trusted: ReadonlySet<string>) {
  if (!trusted.has(peer)) return peer;
  const forwarded = lastForwardedValue(headers, "x-forwarded-for") ||
    headers.get("x-real-ip");
  return forwarded && isIP(forwarded) ? forwarded : peer;
}

// Shared request helpers

class ClientError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readJson<T>(req: Request): Promise<T> {
  const body = await req.json().catch(() => null);

  if (!body || typeof body !== "object") {
    throw new ClientError(400, "Invalid JSON body");
  }

  return body as T;
}

interface UserCredentials {
  id: number;
  password: string;
}

export async function authenticate(
  db: Database,
  username: string | null,
  password: string | null,
  salt: string
) {
  if (!username || !password) {
    throw new ClientError(401, "Authentication required");
  }

  const user = db
    .query("SELECT id, password FROM users WHERE username = ?")
    .get(username) as UserCredentials | null;

  const valid =
    user && (await Bun.password.verify(password + salt, user.password));

  if (!valid) {
    throw new ClientError(401, "Invalid credentials");
  }

  return user.id;
}

// User endpoints

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export async function registerUser(
  db: Database,
  { username, password }: Record<string, unknown>,
  salt: string,
  disabled: boolean
) {
  if (disabled) {
    throw new ClientError(403, "User registration is disabled");
  }

  if (!isNonEmptyString(username) || !isNonEmptyString(password)) {
    throw new ClientError(400, "Username and password are required");
  }

  if (username.length > 255 || password.length > 255) {
    throw new ClientError(
      400,
      "Username and password must be 255 characters or fewer"
    );
  }

  const hashedPassword = await Bun.password.hash(password + salt);
  const insertUser = db.query(`
    INSERT INTO users (username, password) VALUES (?, ?)
    ON CONFLICT(username) DO NOTHING
  `);

  return insertUser.run(username, hashedPassword).changes > 0;
}

// Reading progress endpoints

interface DocumentMetadata {
  filename?: string;
  title?: string;
  authors?: string;
}

interface ProgressUpdate {
  document: string;
  progress: string;
  percentage: number;
  device: string;
  device_id: string;
  metadata?: DocumentMetadata;
}

export function updateProgress(db: Database, userId: number, update: ProgressUpdate) {
  const { document, progress, percentage, device, device_id, metadata } = update;

  if (!document || !progress || percentage == null || !device || !device_id) {
    throw new ClientError(400, "Missing required fields");
  }
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 1) {
    throw new ClientError(400, "Percentage must be a number between 0 and 1");
  }

  // Only the device that saved the current position can rewind the book.
  const saveProgress = db.query(`
    INSERT INTO progress (
      user_id, document, progress, percentage, device, device_id,
      filename, title, authors, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(user_id, document) DO UPDATE SET
      progress = excluded.progress,
      percentage = excluded.percentage,
      device = excluded.device,
      device_id = excluded.device_id,
      filename = COALESCE(excluded.filename, progress.filename),
      title = COALESCE(excluded.title, progress.title),
      authors = COALESCE(excluded.authors, progress.authors),
      timestamp = excluded.timestamp
    WHERE excluded.percentage >= progress.percentage
       OR excluded.device_id = progress.device_id
  `);

  saveProgress.run(
    userId,
    document,
    progress,
    percentage,
    device,
    device_id,
    metadata?.filename ?? null,
    metadata?.title ?? null,
    metadata?.authors ?? null
  );
}

export function getProgress(db: Database, userId: number, document: string) {
  const findProgress = db.query(`
    SELECT document, progress, percentage, device, device_id, timestamp
    FROM progress
    WHERE user_id = ? AND document = ?
  `);

  return findProgress.get(userId, document);
}

export function listDocuments(db: Database, userId: number) {
  const findDocuments = db.query(`
    SELECT document, progress, percentage, device, device_id,
           filename, title, authors, timestamp
    FROM progress
    WHERE user_id = ?
    ORDER BY timestamp DESC
  `);

  return findDocuments.all(userId);
}

// Public pages

function publicPage(body: string, contentType: string) {
  return new Response(body, {
    headers: {
      ...securityHeaders,
      "Content-Type": contentType,
      Vary: "X-Forwarded-Host, X-Forwarded-Proto",
    },
  });
}

function lastForwardedValue(headers: Headers, header: string) {
  const value = headers.get(header);
  return value?.split(",").at(-1)?.trim();
}

export function publicOrigin(url: string, headers: Headers) {
  const requestUrl = new URL(url);
  const forwardedProto = lastForwardedValue(headers, "x-forwarded-proto");
  const forwardedHost = lastForwardedValue(headers, "x-forwarded-host");

  let protocol = requestUrl.protocol;
  if (forwardedProto === "https" || forwardedProto === "http") {
    protocol = `${forwardedProto}:`;
  }

  // Accept a hostname or bracketed IPv6 address with an optional port.
  const validHost = /^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i;
  let host = requestUrl.host;
  if (forwardedHost && validHost.test(forwardedHost)) {
    host = forwardedHost;
  }

  return URL.parse(`${protocol}//${host}/`)?.origin ?? requestUrl.origin;
}

const originScript = 'document.getElementById("server-url").textContent = location.origin;';
const scriptHash = new Bun.CryptoHasher("sha256").update(originScript).digest("base64");

export const homepage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <title>KOReader Sync Server — Self-hosted Reading Progress Sync</title>
    <meta name="description" content="Sync KOReader reading progress across your devices with a self-hosted server. Connect KOReader to your server or run your own with Docker." />
    <link rel="canonical" href="/" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="KOReader Sync Server" />
    <meta property="og:title" content="KOReader Sync Server — Self-hosted Reading Progress Sync" />
    <meta property="og:description" content="Sync KOReader reading progress across your devices with a self-hosted server. Connect KOReader to your server or run your own with Docker." />
    <meta property="og:url" content="/" />
    <meta property="og:image" content="/public/sync-hero.png" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Two e-readers syncing reading progress with one server" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="KOReader Sync Server — Self-hosted Reading Progress Sync" />
    <meta name="twitter:description" content="Sync KOReader reading progress across your devices with a self-hosted server. Connect KOReader to your server or run your own with Docker." />
    <meta name="twitter:image" content="/public/sync-hero.png" />
    <meta name="twitter:image:alt" content="Two e-readers syncing reading progress with one server" />
    <link
      rel="apple-touch-icon"
      sizes="180x180"
      href="/public/apple-touch-icon.png"
    />
    <link
      rel="icon"
      type="image/png"
      sizes="32x32"
      href="/public/favicon-32x32.png"
    />
    <link
      rel="icon"
      type="image/png"
      sizes="16x16"
      href="/public/favicon-16x16.png"
    />
    <link
      rel="icon"
      type="image/svg+xml"
      sizes="any"
      href="/public/favicon.svg"
    />
    <link rel="manifest" href="/public/site.webmanifest" />
    <style>${homeStyles}</style>
  </head>
  <body>
    <header class="site-header">
      <a class="wordmark" href="/">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 5.5C9.5 3.8 6.4 3.6 3.5 4.6v13.7c2.9-1 6-.8 8.5.9 2.5-1.7 5.6-1.9 8.5-.9V4.6c-2.9-1-6-.8-8.5.9Zm0 0v13.7"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        KOReader Sync
      </a>
      <a class="source-link" href="https://github.com/nperez0111/koreader-sync">
        GitHub <span aria-hidden="true">↗</span>
      </a>
    </header>

    <main>
      <section class="hero" aria-labelledby="hero-title">
        <div>
          <h1 id="hero-title">KOReader Sync Server</h1>
          <p class="hero-description">
            A self-hosted server that keeps your KOReader reading progress
            in sync across devices.
          </p>
        </div>
        ${syncHero}
      </section>

      <section class="guide" id="connect" aria-labelledby="connect-title">
        <h2 id="connect-title">Connect KOReader</h2>
        <ol class="steps" role="list">
          <li>
            <h3>Find Progress Sync</h3>
            <p>
              Open a document in KOReader, then go to
              <strong>Settings → Progress Sync → Custom sync server</strong>.
            </p>
          </li>
          <li>
            <h3>Connect to this server</h3>
            <p>Enter this server’s URL.</p>
            <p><code id="server-url">See your browser’s address bar</code></p>
            <script>${originScript}</script>
            <p>
              Choose <strong>Register / Login</strong> to create an account
              or sign in.
            </p>
          </li>
          <li>
            <h3>Sync your place</h3>
            <p>
              Try <strong>Push progress from this device now</strong>, then
              turn on automatic sync if you like.
            </p>
          </li>
        </ol>
      </section>

      <section class="guide" id="self-host" aria-labelledby="self-host-title">
        <h2 id="self-host-title">Self-host with Docker</h2>
        <p class="section-description">
          Docker is all you need. Progress is stored in SQLite, so there’s
          no separate database to run.
        </p>

        <div class="setup-options">
          <div>
            <h3>Quick start</h3>
            <p>Run the server with a single command.</p>
            <pre class="docker-command"><code>docker run -d -p 3000:3000 -v koreader-data:/app/data ghcr.io/nperez0111/koreader-sync:latest</code></pre>
            <p>
              Open <code>http://localhost:3000</code> on the host. Your
              database is saved in the <code>koreader-data</code> volume.
            </p>
          </div>
          <div>
            <h3>Docker Compose</h3>
            <p>For a setup that restarts automatically.</p>
            <pre
              tabindex="0"
              role="region"
              aria-label="Docker Compose configuration"
            ><code>services:
  kosync:
    image: ghcr.io/nperez0111/koreader-sync:latest
    container_name: kosync
    ports:
      - 3000:3000
    restart: unless-stopped
    volumes:
      - data:/app/data

volumes:
  data:</code></pre>
            <p>
              Save as <code>docker-compose.yml</code> and run
              <code>docker compose up -d</code>.
            </p>
          </div>
        </div>

        <aside class="registration-note" aria-labelledby="registration-title">
          <h3 id="registration-title">Account registration</h3>
          <p>
            Registration is open by default. Once you’ve created your
            account, set <code>DISABLE_USER_REGISTRATION=true</code> to
            close registration.
          </p>
        </aside>
      </section>
    </main>
  </body>
</html>`;

export function renderRobots(origin: string) {
  return `User-agent: *\nDisallow:\nSitemap: ${origin}/sitemap.xml\n`;
}

export function renderSitemap(origin: string) {
  const location = Bun.escapeHTML(origin);
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${location}/</loc></url>
</urlset>
`;
}

// Response headers and errors

export const securityHeaders = {
  "Content-Security-Policy": [
    "default-src 'self'",
    `script-src 'self' 'sha256-${scriptHash}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
  "Origin-Agent-Cluster": "?1",
  "X-Download-Options": "noopen",
  "X-Permitted-Cross-Domain-Policies": "none",
};

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: securityHeaders });
}

function handleError(error: unknown) {
  if (error instanceof ClientError) {
    return new Response(error.message, {
      status: error.status,
      headers: securityHeaders,
    });
  }

  console.error("Unhandled error", error);
  return json({ error: "Internal server error" }, 500);
}

// Server and routes

function robots(req: Request) {
  const origin = publicOrigin(req.url, req.headers);
  return publicPage(renderRobots(origin), "text/plain;charset=utf-8");
}

function sitemap(req: Request) {
  const origin = publicOrigin(req.url, req.headers);
  return publicPage(renderSitemap(origin), "application/xml; charset=UTF-8");
}

function openServerDatabase() {
  mkdirSync("data", { recursive: true });
  return openDatabase("data/koreader-sync.db");
}

export function serve(hostname: string, port: number, db = openServerDatabase()) {
  const trusted = parseTrustedProxies(process.env.TRUSTED_PROXIES);
  const registrations = new LoginRateLimiter();
  const failures = new LoginRateLimiter();

  function requestIp(req: Request) {
    return clientIp(req.headers, server.requestIP(req)?.address ?? "unknown", trusted);
  }

  async function userId(req: Request) {
    const release = failures.reserve(requestIp(req), Date.now());
    if (!release) throw new ClientError(429, "Too many requests");
    const username = req.headers.get("x-auth-user");
    const password = req.headers.get("x-auth-key");
    try {
      const id = await authenticate(db, username, password, passwordSalt);
      release();
      return id;
    } catch (error) {
      if (!(error instanceof ClientError && error.status === 401)) release();
      throw error;
    }
  }

  async function register(req: Request) {
    if (!registrations.allow(requestIp(req), Date.now())) {
      throw new ClientError(429, "Too many requests");
    }

    const credentials = await readJson<Record<string, unknown>>(req);
    const created = await registerUser(
      db,
      credentials,
      passwordSalt,
      registrationDisabled
    );

    if (!created) {
      return json({ error: "Username already exists" }, 409);
    }

    return json({ username: credentials.username }, 201);
  }

  async function login(req: Request) {
    await userId(req);

    return json({ authorized: "OK" });
  }

  async function save(req: Request) {
    const id = await userId(req);
    const update = await readJson<ProgressUpdate>(req);
    updateProgress(db, id, update);

    return json({ status: "success" });
  }

  async function load(req: BunRequest<"/syncs/progress/:document">) {
    const id = await userId(req);
    const progress = getProgress(db, id, req.params.document);

    if (!progress) {
      return json({ status: "not found" }, 404);
    }

    return json(progress);
  }

  async function documents(req: Request) {
    const id = await userId(req);
    return json({ documents: listDocuments(db, id) });
  }

  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: 1024 * 1024,
    routes: {
      "/users/create": { POST: register },
      "/users/auth": { GET: login },

      "/syncs/progress": { PUT: save },
      "/syncs/progress/:document": { GET: load },
      "/syncs/documents": { GET: documents },

      "/health": { GET: json({ status: "ok" }) },
      "/": {
        GET: new Response(homepage, {
          headers: { ...securityHeaders, "Content-Type": "text/html; charset=UTF-8" },
        }),
      },
      "/robots.txt": { GET: robots },
      "/sitemap.xml": { GET: sitemap },
      "/public/*": { dir: "./public" },
    },
    fetch() {
      return new Response("404 Not Found", {
        status: 404,
        headers: securityHeaders,
      });
    },
    error: handleError,
  });

  return server;
}
