# KOReader Sync

<img src="./public/sync-hero.svg" alt="Two e-readers syncing reading progress with one server" width="325">

A self-hostable sync server for [KOReader](https://koreader.rocks/). Keeps reading progress in sync across all your devices.

[![Build](https://github.com/nperez0111/koreader-sync/actions/workflows/docker-build.yml/badge.svg)](https://github.com/nperez0111/koreader-sync/actions/workflows/docker-build.yml)
[![License: MIT](https://img.shields.io/github/license/nperez0111/koreader-sync)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/nperez0111/koreader-sync)](https://github.com/nperez0111/koreader-sync/releases)

- Less than 1,000 lines of TypeScript, with the application logic in [`src/index.ts`](src/index.ts)
- Runs on Bun with no production dependencies
- SQLite database — no external services needed
- Runs on Docker — nothing else to install

**Requirements:** Docker. That's it.

## Quick Start

```bash
docker run -d -p 3000:3000 -v koreader-data:/app/data ghcr.io/nperez0111/koreader-sync:latest
```

The server is now running at `http://localhost:3000`. The SQLite database is persisted in the `koreader-data` volume.

For a more permanent setup, use Docker Compose:

```yaml
# docker-compose.yml
services:
  kosync:
    image: ghcr.io/nperez0111/koreader-sync:latest
    container_name: kosync
    ports:
      - 3000:3000
    restart: unless-stopped
    volumes:
      - data:/app/data

volumes:
  data:
```

```bash
docker compose up -d
```

## Connecting KOReader

1. Open a document on your KOReader device
2. Go to Settings > Progress Sync > Custom sync server
3. Enter your server's URL (e.g., `http://your-server:3000`)
4. Select "Register / Login" to create an account
5. Test with "Push progress from this device now"
6. Enable automatic progress syncing if desired

If a device reconnects with an earlier position, the server keeps the furthest position. Pull progress on that device to catch up. To go back or restart a book, use the device that last saved your position. On another device, pull and push the current position first, then go back and push again.

## Configuration

All configuration is through environment variables. None are required — defaults work out of the box.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `HOST` | `0.0.0.0` | Bind address |
| `PASSWORD_SALT` | `"default_salt_change_in_production"` | Secret added to passwords before hashing. Set before creating accounts. |
| `DISABLE_USER_REGISTRATION` | `false` | Set to `true` to block new user registration |
| `TRUSTED_PROXIES` | Empty | Comma-separated exact proxy IP addresses for rate limiting, e.g. `127.0.0.1,172.18.0.2` |

Pass them to Docker with `-e` flags or in your `docker-compose.yml`:

```yaml
services:
  kosync:
    image: ghcr.io/nperez0111/koreader-sync:latest
    environment:
      - PASSWORD_SALT=your_secure_random_string
      - DISABLE_USER_REGISTRATION=true
    # ...
```

## Security

Built in:

- Passwords are hashed with `Bun.password` (with configurable salt)
- Registration allows 10 requests per minute per IP, independently of login and sync.
- Login and sync share a limit of 10 failed authentications per minute per IP. Successful checks free their slot. When all slots are in use or the failure limit is reached, further checks return `429` until a slot opens or the window resets.
- Request bodies limited to 1 MiB
- Input validation on all endpoints (required fields, length limits)
- Parameterized SQL queries (no injection risk)

For production, you should also:

- Put the server behind a reverse proxy with HTTPS (e.g., Caddy, Traefik, nginx)
  - Enable response compression at the proxy if desired.
  - By default, rate limits use the socket IP. Behind a proxy, clients share its limit unless you list the proxy's address in `TRUSTED_PROXIES`. Use the address the server sees, including when running in Docker.
  - Configure each trusted proxy to overwrite or strip client-supplied forwarding headers. The server uses the last `X-Forwarded-For` address, falling back to `X-Real-IP` when absent and the socket IP if the address is missing or invalid.
  - Set `X-Forwarded-Proto` and preserve the public `Host` (or set `X-Forwarded-Host`) so `robots.txt` and the sitemap use the public URL. Overwrite any forwarded values supplied by clients.
- Use a strong, random `PASSWORD_SALT`
- Back up the SQLite database regularly (located at `/app/data/koreader-sync.db`)

## API Endpoints

### Register User

- **POST** `/users/create`
- **Body**: `{ "username": "string", "password": "string" }`
- **Response**: `201` Created, `409` Username exists, `403` Registration disabled

### Authenticate

- **GET** `/users/auth`
- **Headers**: `x-auth-user`, `x-auth-key`
- **Response**: `200` OK, `401` Unauthorized

### Update Progress

- **PUT** `/syncs/progress`
- **Headers**: `x-auth-user`, `x-auth-key`
- **Body**:

```json
{
  "document": "8b03a82761fae0ee6cd5a23700361e74",
  "progress": "/body/DocFragment[15]/body/div[65]/text()[1].41",
  "percentage": 0.2082,
  "device": "boox",
  "device_id": "197E7C6B3FD54A749C87DE9C1B05A3CE",
  "metadata": {
    "filename": "the_great_gatsby.epub",
    "title": "The Great Gatsby",
    "authors": "F. Scott Fitzgerald"
  }
}
```

The `metadata` field is optional. KOReader sends it when "Send document metadata" is enabled in KOSync settings (see [koreader/koreader#15306](https://github.com/koreader/koreader/pull/15306)). Previously stored metadata is preserved when omitted.

`percentage` must be a number from 0 to 1. A lower percentage from a different `device_id` returns success but leaves the entire saved record unchanged. At equal percentages, the latest push wins.

- **Response**: `200` OK, `400` Invalid update, `401` Unauthorized

### Get Progress

- **GET** `/syncs/progress/:document`
- **Headers**: `x-auth-user`, `x-auth-key`
- **Response**: `200` OK with progress data, `404` Not found

### List Documents

Returns all synced documents for the authenticated user, ordered by most recently updated. This endpoint is not used by the KOReader client — it's available for building dashboards or browsing your library.

- **GET** `/syncs/documents`
- **Headers**: `x-auth-user`, `x-auth-key`
- **Response**: `200` OK

```json
{
  "documents": [
    {
      "document": "8b03a82761fae0ee6cd5a23700361e74",
      "progress": "/body/DocFragment[15]/body/div[65]/text()[1].41",
      "percentage": 0.2082,
      "device": "boox",
      "device_id": "197E7C6B3FD54A749C87DE9C1B05A3CE",
      "filename": "the_great_gatsby.epub",
      "title": "The Great Gatsby",
      "authors": "F. Scott Fitzgerald",
      "timestamp": 1703123456
    }
  ]
}
```

`filename`, `title`, and `authors` are `null` for documents synced before metadata support was added.

### Health Check

- **GET** `/health`
- **Response**: `200` `{"status": "ok"}`

## Local Development

Use Bun 1.5. The server creates `data/koreader-sync.db` on first launch.

```bash
bun install
bun test
bun run dev
```

The dev server runs with hot reload. Create a `.env` file to configure environment variables locally (see [Configuration](#configuration)).
