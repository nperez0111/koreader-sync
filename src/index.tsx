import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import type { RequestIdVariables } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import type { Context, Next } from "hono";
import pino from "pino";
import homeStyles from "./home.css" with { type: "text" };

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
// Logger
// =============================================================================

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  transport:
    process.env.NODE_ENV === "development"
      ? {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:standard",
            ignore: "pid,hostname",
          },
        }
      : undefined,
  serializers: {
    req: (req: any) => ({
      method: req.method,
      url: req.url,
      headers: req.headers
        ? {
            "user-agent": req.headers["user-agent"],
            "content-type": req.headers["content-type"],
            authorization: req.headers["authorization"]
              ? "[REDACTED]"
              : undefined,
          }
        : undefined,
    }),
    res: (res: any) => ({
      statusCode: res.statusCode,
      headers: res.headers
        ? {
            "content-type": res.headers["content-type"],
          }
        : undefined,
    }),
  },
});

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

function rateLimiter({ windowMs, max }: RateLimitOptions) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }, windowMs);

  return async (c: Context, next: Next) => {
    const key =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      c.req.header("x-real-ip") ??
      "unknown";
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

const loggingMiddleware = async (c: Context, next: Next) => {
  const start = Date.now();
  const { method, url } = c.req;
  const requestId = c.get("requestId");

  logger.info(
    {
      requestId,
      req: {
        method,
        url,
      },
    },
    "Incoming request"
  );

  try {
    await next();

    const duration = Date.now() - start;
    const status = c.res.status;

    logger.info(
      {
        requestId,
        res: {
          statusCode: status,
        },
        duration,
      },
      "Request completed"
    );
  } catch (error) {
    const duration = Date.now() - start;
    const requestId = c.get("requestId");

    logger.error(
      {
        requestId,
        err: error,
        duration,
      },
      "Request failed"
    );

    throw error;
  }
};

const errorHandler = (error: Error, c: Context) => {
  if (error instanceof HTTPException) {
    return error.getResponse();
  }

  const requestId = c.get("requestId");

  logger.error(
    {
      requestId,
      err: error,
      req: {
        method: c.req.method,
        url: c.req.url,
      },
    },
    "Unhandled error"
  );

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
  const requestId = c.get("requestId");

  logger.debug({ requestId, username }, "Authentication attempt");

  if (!username || !password) {
    logger.warn(
      { requestId, username },
      "Authentication failed: missing credentials"
    );
    throw new HTTPException(401, { message: "Authentication required" });
  }

  const user = db
    .prepare("SELECT id, username, password FROM users WHERE username = ?")
    .get(username) as User | null;

  const saltedPassword = password + config.password.salt;
  if (!user || !(await Bun.password.verify(saltedPassword, user.password))) {
    logger.warn(
      { requestId, username },
      "Authentication failed: invalid credentials"
    );
    throw new HTTPException(401, { message: "Invalid credentials" });
  }

  logger.info(
    { requestId, userId: user.id, username },
    "Authentication successful"
  );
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
app.use("*", loggingMiddleware);

// Add error handler
app.onError(errorHandler);

// Rate limit auth-related endpoints
const authRateLimit = rateLimiter({ windowMs: 60_000, max: 10 });
app.use("/users/*", authRateLimit);

// Register endpoint
app.post("/users/create", async (c) => {
  const requestId = c.get("requestId");

  let body: RegisterRequest;
  try {
    body = await c.req.json<RegisterRequest>();
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }

  if (config.auth.disableUserRegistration) {
    logger.warn({ requestId }, "Registration disabled by configuration");
    throw new HTTPException(403, {
      message: "User registration is disabled",
    });
  }

  logger.info(
    { requestId, username: body.username },
    "User registration attempt"
  );

  if (!body.username || !body.password) {
    logger.warn(
      { requestId, username: body.username },
      "Registration failed: missing credentials"
    );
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

    logger.info(
      { requestId, username: body.username },
      "User registered successfully"
    );
    return c.json({ username: body.username }, 201);
  } catch (error) {
    logger.warn(
      {
        requestId,
        username: body.username,
        error: error instanceof Error ? error.message : String(error),
      },
      "Registration failed: username already exists"
    );
    return c.json({ error: "Username already exists" }, 409);
  }
});

// Auth endpoint
app.get("/users/auth", authMiddleware, (c) => {
  const userId = c.get("userId");
  const requestId = c.get("requestId");
  logger.info({ requestId, userId }, "User authentication successful");
  return c.json({ authorized: "OK" });
});

// Update progress endpoint
app.put("/syncs/progress", authMiddleware, async (c) => {
  const userId = c.get("userId");
  const requestId = c.get("requestId");

  let body: ProgressUpdateRequest;
  try {
    body = await c.req.json<ProgressUpdateRequest>();
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }

  const { document, progress, percentage, device, device_id, metadata } = body;

  logger.info(
    {
      requestId,
      userId,
      document,
      percentage,
      device,
      device_id,
      metadata,
    },
    "Progress update received"
  );

  if (
    !document ||
    !progress ||
    percentage === undefined ||
    !device ||
    !device_id
  ) {
    logger.warn(
      { requestId, userId, body },
      "Progress update failed: missing required fields"
    );
    throw new HTTPException(400, { message: "Missing required fields" });
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const filename = metadata?.filename ?? null;
  const title = metadata?.title ?? null;
  const authors = metadata?.authors ?? null;

  try {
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

    logger.info(
      {
        requestId,
        userId,
        document,
        percentage,
        device,
        device_id,
        metadata,
      },
      "Progress updated successfully"
    );

    return c.json({ status: "success" }, 200);
  } catch (error) {
    logger.error(
      {
        requestId,
        userId,
        document,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to update progress"
    );
    throw error;
  }
});

// Get progress endpoint
app.get("/syncs/progress/:document", authMiddleware, (c) => {
  const userId = c.get("userId");
  const requestId = c.get("requestId");
  const document = c.req.param("document");

  logger.info({ requestId, userId, document }, "Progress retrieval requested");

  try {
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
      logger.info({ requestId, userId, document }, "Progress not found");
      return c.json({ status: "not found" }, 404);
    }

    logger.info(
      {
        requestId,
        userId,
        document,
        percentage: progress.percentage,
        device: progress.device,
      },
      "Progress retrieved successfully"
    );

    return c.json({ document, ...progress });
  } catch (error) {
    logger.error(
      {
        requestId,
        userId,
        document,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to retrieve progress"
    );
    throw error;
  }
});

// List all synced documents with metadata for the authenticated user
app.get("/syncs/documents", authMiddleware, (c) => {
  const userId = c.get("userId");
  const requestId = c.get("requestId");

  logger.info({ requestId, userId }, "Documents list requested");

  try {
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

    logger.info(
      { requestId, userId, count: documents.length },
      "Documents list retrieved"
    );

    return c.json({ documents });
  } catch (error) {
    logger.error(
      {
        requestId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to list documents"
    );
    throw error;
  }
});

app.get("/health", (c) => {
  const requestId = c.get("requestId");
  logger.debug({ requestId }, "Health check requested");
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
  const previewImage = new URL("public/logo.jpg", canonical).href;
  const previewAlt = "An e-reader with a circular sync symbol";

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
        <meta property="og:image:type" content="image/jpeg" />
        <meta property="og:image:width" content="835" />
        <meta property="og:image:height" content="835" />
        <meta property="og:image:alt" content={previewAlt} />
        <meta name="twitter:card" content="summary" />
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
            <svg
              class="hero-art"
              viewBox="14 16 325 189"
              width="325"
              height="189"
              fill="none"
              stroke="currentColor"
              stroke-width="1.35"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path
                class="sync-paths"
                d="M54 129v16l72 36 92-46M125 158v20l30 15 111-56"
                stroke-dasharray="3 4"
              />
              <path d="M26 32l8-4 54 27v83l-8 4m0-83 8-4M96 53l8-4 58 29v90l-8 4m0-90 8-4" />
              <g transform="matrix(1 .5 0 1 26 32)">
                <rect width="54" height="83" rx="2" fill="var(--paper)" />
                <rect class="figure-detail" x="5" y="6" width="44" height="65" rx="1" />
                <path class="figure-detail" d="M12 19h18m-18 9h30m-30 6h30m-30 6h25m-25 6h18m-18 15h30" />
                <path d="M12 61h18m-6 16h6" />
              </g>
              <g transform="matrix(1 .5 0 1 96 53)">
                <rect width="58" height="90" rx="2" fill="var(--paper)" />
                <rect class="figure-detail" x="5" y="6" width="48" height="72" rx="1" />
                <path class="figure-detail" d="M12 19h20m-20 9h34m-34 6h34m-34 6h28m-28 6h20m-20 22h34" />
                <path d="M12 68h20m-7 16h7" />
              </g>
              <path d="M197 102l65-32 65 32v30l-65 33-65-33z" fill="var(--paper)" />
              <path d="M197 102l65 33 65-33m-65 33v30" />
              <path class="figure-detail" d="M197 117l65 33 65-33m-76-29 11-5 11 5-11 5zM286 129l22-11m-22 26 22-11" />
              <path class="sync-paths" d="M207 115l2 1m-2 14 2 1" stroke-width="2" />
            </svg>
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
logger.info("KOReader Sync Server starting up");

export default app;
