import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { getConnInfo, serveStatic } from "hono/bun";
import { compress } from "hono/compress";
import { raw } from "hono/html";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { requestId } from "hono/request-id";
import type { RequestIdVariables } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import type { Context, Next } from "hono";
import homeStyles from "../public/home.css" with { type: "text" };
import syncHero from "../public/sync-hero.svg" with { type: "text" };

// =============================================================================
// Types
// =============================================================================

interface User {
  id: number;
  username: string;
  password: string;
  created_at: Date;
}

interface DocumentMetadata {
  filename?: string;
  title?: string;
  authors?: string;
}

interface Progress {
  id: number;
  user_id: number;
  document: string;
  progress: string;
  percentage: number;
  device: string;
  device_id: string;
  filename: string | null;
  title: string | null;
  authors: string | null;
  timestamp: number;
}

interface RegisterRequest {
  username: string;
  password: string;
}

interface ProgressUpdateRequest {
  document: string;
  progress: string;
  percentage: number;
  device: string;
  device_id: string;
  metadata?: DocumentMetadata;
}

// =============================================================================
// Config
// =============================================================================

interface Config {
  password: {
    salt: string;
  };
  auth: {
    disableUserRegistration: boolean;
  };
  server: {
    port: number;
    host: string;
  };
}

const config: Config = {
  password: {
    salt: process.env.PASSWORD_SALT || "default_salt_change_in_production",
  },
  auth: {
    disableUserRegistration:
      process.env.DISABLE_USER_REGISTRATION?.toLowerCase() === "true",
  },
  server: {
    port: Number(process.env.PORT) || 3000,
    host: process.env.HOST || "0.0.0.0",
  },
};

// =============================================================================
// Database
// =============================================================================

const db = new Database("data/koreader-sync.db", {
  create: true,
});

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
const progressColumns = db
  .prepare(`PRAGMA table_info(progress)`)
  .all() as { name: string }[];
const existingColumnNames = new Set(progressColumns.map((c) => c.name));
for (const column of ["filename", "title", "authors"]) {
  if (!existingColumnNames.has(column)) {
    db.run(`ALTER TABLE progress ADD COLUMN ${column} TEXT`);
  }
}

db.run(
  `CREATE INDEX IF NOT EXISTS idx_progress_document ON progress(document)`
);
db.run(`CREATE INDEX IF NOT EXISTS idx_progress_user_id ON progress(user_id)`);

// =============================================================================
// Rate Limiter
// =============================================================================

interface RateLimitOptions {
  windowMs: number;
  max: number;
}

function canonicalIp(value: string): string | null {
  let text = value.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) text = mapped[1];
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
    const parts = text.split(".").map(Number);
    if (parts.some((part) => part > 255)) return null;
    return parts.join(".");
  }
  if (!text.includes(":") || text.split("::").length > 2) return null;
  const groups = text.split(":");
  if (!groups.every((group) => group === "" || /^[0-9a-f]{1,4}$/.test(group))) {
    return null;
  }
  return text;
}

function isTrustedProxy(ip: string): boolean {
  if (ip.includes(":")) {
    return (
      ip === "::1" ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("fc") ||
      ip.startsWith("fd")
    );
  }
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

function forwardedClient(c: Context): string | null {
  // One proxy hop appends the visitor it actually saw. A client-supplied
  // earlier hop is ignored. X-Real-IP is used only when that header is absent,
  // because a proxy that does not overwrite it would still be spoofable.
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) {
    const last = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1);
    return last ? canonicalIp(last) : null;
  }
  const real = c.req.header("x-real-ip")?.trim();
  return real ? canonicalIp(real) : null;
}

function clientAddress(c: Context): string {
  // Docker quick start has no proxy, so a public client must not choose its
  // own key. A loopback or private peer is the reverse proxy in front.
  let peer = "";
  try {
    peer = getConnInfo(c).remote.address ?? "";
  } catch {
    // app.request() and some test runners have no socket.
  }
  const peerIp = peer ? canonicalIp(peer) : null;
  if (peerIp && isTrustedProxy(peerIp)) {
    return forwardedClient(c) ?? peerIp;
  }
  return peerIp ?? (peer || "unknown");
}

function rateLimiter({ windowMs, max }: RateLimitOptions) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }, windowMs);
  timer.unref();

  return async (c: Context, next: Next) => {
    const key = clientAddress(c);
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || now >= entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
    } else {
      entry.count++;
      if (entry.count > max) {
        throw new HTTPException(429, { message: "Too many requests" });
      }
    }

    await next();
  };
}

// =============================================================================
// Middleware
// =============================================================================

const errorHandler = (error: Error, c: Context) => {
  if (error instanceof HTTPException) {
    return error.getResponse();
  }

  console.error("Unhandled error", {
    requestId: c.get("requestId"),
    method: c.req.method,
    path: c.req.path,
    error,
  });

  return c.json({ error: "Internal server error" }, 500);
};

// =============================================================================
// Auth
// =============================================================================

type AuthVariables = {
  userId: number;
};

async function authMiddleware(
  c: Context<{ Variables: AuthVariables }>,
  next: Next
) {
  const username = c.req.header("x-auth-user");
  const password = c.req.header("x-auth-key");

  if (!username || !password) {
    throw new HTTPException(401, { message: "Authentication required" });
  }

  const user = db
    .prepare("SELECT id, username, password FROM users WHERE username = ?")
    .get(username) as User | null;

  const saltedPassword = password + config.password.salt;
  if (!user || !(await Bun.password.verify(saltedPassword, user.password))) {
    throw new HTTPException(401, { message: "Invalid credentials" });
  }

  c.set("userId", user.id);
  await next();
}

// =============================================================================
// App
// =============================================================================

type Variables = {
  userId: number;
} & RequestIdVariables;

const app = new Hono<{ Variables: Variables }>();

// Add secure headers middleware
app.use(
  "*",
  secureHeaders({
    xFrameOptions: false,
    xXssProtection: false,
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  })
);

// Add request ID middleware
app.use("*", requestId());

// Add logging middleware
app.use("*", logger());

// Add error handler
app.onError(errorHandler);

// Rate limit every route that checks the password. /users/* covers register
// and /users/auth. /syncs/* uses the same check and was previously unlimited.
const authRateLimit = rateLimiter({ windowMs: 60_000, max: 10 });
const syncRateLimit = rateLimiter({ windowMs: 60_000, max: 10 });
app.use("/users/*", authRateLimit);
app.use("/syncs/*", syncRateLimit);

// Register endpoint
app.post("/users/create", async (c) => {
  let body: RegisterRequest;
  try {
    body = await c.req.json<RegisterRequest>();
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }

  if (config.auth.disableUserRegistration) {
    throw new HTTPException(403, {
      message: "User registration is disabled",
    });
  }

  if (!body.username || !body.password) {
    throw new HTTPException(400, {
      message: "Username and password are required",
    });
  }

  if (body.username.length > 255 || body.password.length > 255) {
    throw new HTTPException(400, {
      message: "Username and password must be 255 characters or fewer",
    });
  }

  try {
    const saltedPassword = body.password + config.password.salt;
    const hashedPassword = await Bun.password.hash(saltedPassword);
    db.prepare("INSERT INTO users (username, password) VALUES (?, ?)").run(
      body.username,
      hashedPassword
    );

    return c.json({ username: body.username }, 201);
  } catch (error) {
    console.warn("Registration failed", { requestId: c.get("requestId"), error });
    return c.json({ error: "Username already exists" }, 409);
  }
});

// Auth endpoint
app.get("/users/auth", authMiddleware, (c) => {
  return c.json({ authorized: "OK" });
});

// Update progress endpoint
app.put("/syncs/progress", authMiddleware, async (c) => {
  const userId = c.get("userId");

  let body: ProgressUpdateRequest;
  try {
    body = await c.req.json<ProgressUpdateRequest>();
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }

  const { document, progress, percentage, device, device_id, metadata } = body;

  if (
    !document ||
    !progress ||
    percentage === undefined ||
    !device ||
    !device_id
  ) {
    throw new HTTPException(400, { message: "Missing required fields" });
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const filename = metadata?.filename ?? null;
  const title = metadata?.title ?? null;
  const authors = metadata?.authors ?? null;

  db.prepare(
    `
      INSERT INTO progress (
        user_id,
        document,
        progress,
        percentage,
        device,
        device_id,
        filename,
        title,
        authors,
        timestamp
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, document) DO UPDATE SET
        progress = excluded.progress,
        percentage = excluded.percentage,
        device = excluded.device,
        device_id = excluded.device_id,
        filename = COALESCE(excluded.filename, progress.filename),
        title = COALESCE(excluded.title, progress.title),
        authors = COALESCE(excluded.authors, progress.authors),
        timestamp = excluded.timestamp
    `
  ).run(
    userId as number,
    document,
    progress,
    percentage,
    device,
    device_id,
    filename,
    title,
    authors,
    timestamp
  );

  return c.json({ status: "success" }, 200);
});

// Get progress endpoint
app.get("/syncs/progress/:document", authMiddleware, (c) => {
  const userId = c.get("userId");
  const document = c.req.param("document");

  const progress = db
    .prepare(
      `
        SELECT progress, percentage, device, device_id, timestamp
        FROM progress
        WHERE user_id = ? AND document = ?
        ORDER BY timestamp DESC
        LIMIT 1
      `
    )
    .get(userId as number, document) as Pick<
    Progress,
    "progress" | "percentage" | "device" | "device_id" | "timestamp"
  > | null;

  if (!progress) {
    return c.json({ status: "not found" }, 404);
  }

  return c.json({ document, ...progress });
});

// List all synced documents with metadata for the authenticated user
app.get("/syncs/documents", authMiddleware, (c) => {
  const userId = c.get("userId");
  const documents = db
    .prepare(
      `
        SELECT document, progress, percentage, device, device_id,
               filename, title, authors, timestamp
        FROM progress
        WHERE user_id = ?
        ORDER BY timestamp DESC
      `
    )
    .all(userId as number);

  return c.json({ documents });
});

app.get("/health", (c) => {
  return c.json({ status: "ok" });
});

function homepageUrl(c: Context) {
  const requestUrl = new URL(c.req.url);
  const forwardedProto = c.req
    .header("x-forwarded-proto")?.split(",").at(-1)?.trim();
  const forwardedHost = c.req
    .header("x-forwarded-host")?.split(",").at(-1)?.trim();
  const protocol =
    forwardedProto === "https" || forwardedProto === "http"
      ? `${forwardedProto}:`
      : requestUrl.protocol;
  const host =
    forwardedHost &&
    /^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(forwardedHost)
      ? forwardedHost
      : requestUrl.host;

  c.header("Vary", "X-Forwarded-Host, X-Forwarded-Proto", { append: true });
  return (URL.parse(`${protocol}//${host}/`) ?? new URL("/", requestUrl)).href;
}

app.get("/robots.txt", (c) => {
  const sitemapUrl = new URL("sitemap.xml", homepageUrl(c));
  return c.text(`User-agent: *\nDisallow:\nSitemap: ${sitemapUrl.href}\n`);
});

app.get("/sitemap.xml", (c) => {
  const location = Bun.escapeHTML(homepageUrl(c));
  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      `  <url><loc>${location}</loc></url>\n` +
      `</urlset>\n`,
    200,
    { "Content-Type": "application/xml; charset=UTF-8" }
  );
});

app.get("/", compress(), (c) => {
  const repository = "https://github.com/nperez0111/koreader-sync";
  const title = "KOReader Sync Server — Self-hosted Reading Progress Sync";
  const description =
    "Sync KOReader reading progress across your devices with a self-hosted server. Connect KOReader to your server or run your own with Docker.";
  const canonical = homepageUrl(c);
  const serverOrigin = new URL(canonical).origin;
  const previewImage = new URL("public/sync-hero.png", canonical).href;
  const previewAlt = "Two e-readers syncing reading progress with one server";

  const page = (
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta name="color-scheme" content="light dark" />
        <title>{title}</title>
        <meta name="description" content={description} />
        <link rel="canonical" href={canonical} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="KOReader Sync Server" />
        <meta property="og:title" content={title} />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={canonical} />
        <meta property="og:image" content={previewImage} />
        <meta property="og:image:type" content="image/png" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content={previewAlt} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content={title} />
        <meta name="twitter:description" content={description} />
        <meta name="twitter:image" content={previewImage} />
        <meta name="twitter:image:alt" content={previewAlt} />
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
        <style dangerouslySetInnerHTML={{ __html: homeStyles }} />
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
          <a class="source-link" href={repository}>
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
            {raw(syncHero)}
          </section>

          <section class="guide" id="connect" aria-labelledby="connect-title">
            <h2 id="connect-title">Connect KOReader</h2>
            <ol class="steps" role="list">
              <li>
                <h3>Find Progress Sync</h3>
                <p>
                  Open a document in KOReader, then go to{" "}
                  <strong>Settings → Progress Sync → Custom sync server</strong>.
                </p>
              </li>
              <li>
                <h3>Connect to this server</h3>
                <p>Enter this server’s URL.</p>
                <p><code>{serverOrigin}</code></p>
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
                <pre class="docker-command">
                  <code>docker run -d -p 3000:3000 -v koreader-data:/app/data ghcr.io/nperez0111/koreader-sync:latest</code>
                </pre>
                <p>
                  Open <code>http://localhost:3000</code> on the host. Your
                  database is saved in the <code>koreader-data</code> volume.
                </p>
              </div>
              <div>
                <h3>Docker Compose</h3>
                <p>For a setup that restarts automatically.</p>
                <pre
                  tabindex={0}
                  role="region"
                  aria-label="Docker Compose configuration"
                >
                  <code>{`services:
  kosync:
    image: ghcr.io/nperez0111/koreader-sync:latest
    container_name: kosync
    ports:
      - 3000:3000
    restart: unless-stopped
    volumes:
      - data:/app/data

volumes:
  data:`}</code>
                </pre>
                <p>
                  Save as <code>docker-compose.yml</code> and run{" "}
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
    </html>
  );

  return c.html(`<!doctype html>${page}`);
});

app.use(
  "/public/*",
  serveStatic({
    root: "./public",
    rewriteRequestPath: (path) => path.replace(/^\/public/, ""),
    mimes: {
      css: "text/css",
      svg: "image/svg+xml",
      jpg: "image/jpeg",
      mp4: "video/mp4",
    },
  })
);

// Log startup
console.info("KOReader Sync Server starting up");

export default app;
