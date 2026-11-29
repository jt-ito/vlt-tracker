# 📚 VLT Tracker

[![Release](https://img.shields.io/github/v/release/jt-ito/vlt-tracker?style=flat-square)](https://github.com/jt-ito/vlt-tracker/releases/latest)
[![Docker Pulls](https://img.shields.io/docker/pulls/jteaito/vlt-tracker?style=flat-square)](https://hub.docker.com/r/jteaito/vlt-tracker)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

A self-hosted library manager for tracking manga, doujinshi, and light novels across devices. Features automated metadata scraping, chapter and volume progress tracking, multi-user accounts, and an embedded SQLite database engine.

> **Disclaimer:** VLT Tracker is a **tracking tool only**. It does not host, store, distribute, or stream copyrighted reading material. All metadata (titles, covers, tags) is fetched from public third-party endpoints for personal library management. This project is unaffiliated with the external services it integrates with.

VLT Tracker is a single Rust binary that serves the web app. Run it directly on Windows, macOS, or Linux, or run it in Docker. Paste a link from any supported source to extract titles, authors, tags, and covers, organize your library with custom filters, and sync reading progress across your devices.

---

## Architecture & Data Storage

VLT Tracker pairs an embedded SQLite database on the server with an optimistic local cache in the browser. You get instantaneous UI rendering with persistent, multi-user storage on disk.

```
┌─────────────────────────────────────────────────────────────┐
│                       Client Browser                        │
│  • Instant UI rendering via localStorage cache              │
│  • Cover image binary blob storage via IndexedDB            │
│  • Fast client-side search, tag filtering, & badge counts   │
│  • Debounced background sync queue to server API            │
└──────────────────────────────┬──────────────────────────────┘
                               │ HTTPS / JSON API
┌──────────────────────────────▼──────────────────────────────┐
│                    VLT Tracker Server (Rust / axum)           │
│  • axum HTTP server with strict security headers            │
│  • SSRF-protected scraper proxy & referer spoofing engine   │
│  • AES-256-GCM authenticated encryption for API keys        │
│  • In-tab session heartbeat & rolling expiration            │
└──────────────────────────────┬──────────────────────────────┘
                               │ WAL Mode (In-Process C++)
┌──────────────────────────────▼──────────────────────────────┐
│                    SQLite Database (data/users.db)          │
│  • users: bcrypt password hashes & admin flags              │
│  • user_data: per-user library entries, views & settings    │
│  • secrets: per-user AES-256-GCM encrypted API credentials  │
│  • sessions: persistent web sessions with automatic purging │
└─────────────────────────────────────────────────────────────┘
```

### The Database Engine (`data/users.db`)
- **Embedded SQLite via `rusqlite`**: Database queries execute directly in-process (SQLite is compiled into the binary), removing the need to configure or maintain an external database server like PostgreSQL or MySQL.
- **Write-Ahead Logging (WAL)**: Enabled by default (`PRAGMA journal_mode = WAL;`). Reads and writes execute concurrently without blocking one another.
- **Foreign Key Integrity**: Enforced at the engine level (`PRAGMA foreign_keys = ON;`). When an administrator deletes a user account, their library data, encrypted credentials, and active sessions cascade and delete automatically.
- **Persistent Sessions**: Web sessions live inside the SQLite `sessions` table rather than process memory. Restarting the server or updating the Docker container keeps active user sessions intact until their idle timer expires.

### Client Sync Engine
- **Optimistic Local Cache**: The frontend loads your library directly from browser `localStorage` on page open, rendering hundreds of titles instantly without waiting on network round-trips.
- **Per-Entry Sync**: The browser remembers what the server last confirmed for each entry. A change is sent as a small `PATCH /api/entries` request carrying only the entries that changed, together with the version each one was based on. If another device changed the same entry first, the server keeps its copy and the browser tells you which edit was dropped. Deleting an entry leaves a marker for 90 days so your other devices remove it too. Open tabs check `/api/data/version` every 30 seconds (and when you switch back to them) and merge in what changed.
- **Restore Points & Undo**: Imports, backup-file restores, bulk imports and "sync everything" each save a restore point first (the newest ten are kept) and offer an **Undo** button afterwards. Restore points are listed in Settings and restoring one is itself undoable.
- **Database Backups**: The server copies `users.db` into `data/backups/` every 24 hours (SQLite's online `VACUUM INTO`, so it is consistent while the server runs) and keeps the newest 14. Admins can list, create and download backups in Settings. Every user can download their own library as JSON (**Download my data**).
- **Cover Cache**: Covers fetched through the image proxy are stored in `data/covers/` (default cap 500 MB, least recently used removed first), so they keep loading after a source removes them. The cache is shared between accounts, since a cover is public data.
- **Offline Cover Cache (IndexedDB)**: Cover thumbnails can be cached locally inside the browser's IndexedDB database (`manga-image-cache`). Image data is stored as binary Blobs and rendered into the DOM using object URLs (`blob:...`), keeping your browser responsive without bumping into `localStorage` storage limits.

---

## Core Capabilities

### 📥 Automated Scraping & Source Integrations
- **Single-Link Scraping**: Paste a link to pull titles, alternate titles, authors, artist credits, chapter counts, tags, and high-resolution cover artwork.
- **Supported Metadata Parsers**:
  - **Native API & Gallery Parsers**: Integrates with supported source APIs and gallery endpoints using optional stored credentials (such as an encrypted NH API key).
  - **Universal Web Scraper**: Automatically extracts OpenGraph tags, Twitter Cards, and schema.org JSON-LD structured metadata from arbitrary web pages.
  - **Asset Optimization & Proxy**: Proxies external cover assets with required headers and converts modern image formats (such as `.avif`) into browser-compatible `.webp` covers.
- **Totals & Publication Status Sync**: Entries that carry an AniList or MangaUpdates id (stored when you pull info from either service) can refresh their chapter total, volume total, and Ongoing / Finished / Hiatus / Cancelled status. Use the **↻ Sync** button on a list row, or **Sync totals & status** in the add menu for every entry at once. Your own read progress is never changed, because neither service exposes it without logging in to your account.
- **Metadata Enrichment**: Cross-reference any entry against **AniList** and **MangaUpdates** with one click to fetch canonical romanized titles, official English titles, and missing genre tags.
- **Cloudflare Challenge Engine**: Drives a managed Chromium instance (downloaded on first use, or set `CHROME_PATH`). On a desktop machine an interactive solve window appears when an interstitial is hit; in Docker or headless mode, challenges are solved automatically in the background.
- **Batch Processing**: Paste multiple links into the bulk queue, configure request pacing, and let the crawler import your backlog in order.
- **Quick ID Import**: Enter a numeric ID directly into the quick-import dialog for instant lookup.

### 🗂️ Library Organization & Views
- **Reading Status Categories**: Organize titles across six states: *Reading*, *Plan to Read*, *Completed*, *Paused*, *Re-reading*, and *Dropped*.
- **Flexible Progress Tracking**: Track progress by **Chapters**, **Volumes**, or **Pages** with single-click increment and decrement controls.
- **Include & Exclude Tag Filtering**: Click tags to toggle them between *Include* (green) and *Exclude* (red) states to filter complex catalogs.
- **Four Layout Views**:
  - **Grid**: Visual poster board highlighting cover artwork.
  - **List**: Detailed layout showing full progress, notes, alternate titles, and external lookup shortcuts.
  - **Compact**: Dense spreadsheet-style row view ideal for large catalogs.
  - **Links**: Streamlined directory focusing on source URLs.
- **Duplicate Detection**: Flags an entry as a duplicate when it shares an AniList id, a MangaUpdates id, a link (ignoring `http`/`https`, `www.` and trailing slashes), or any title or alternative title once case, accents, and punctuation are ignored. The same check runs in the edit dialog, bulk import, and list-export import.
- **Sorting & Filters**: Sort by title, date added, last updated, status, chapters read, or progress percentage, and show only entries with no cover.
- **Collections**: Put an entry in any number of named collections ("Favourites", "To buy", …) from the edit dialog and filter by one from the sidebar.
- **Tag Manager**: Rename, merge, or delete tags across the whole library. Near-duplicates ("Slice of Life" and "slice-of-life") are listed with a one-click merge, and every change can be undone.
- **Statistics**: Entries by status, chapters and volumes read, completions and additions per month, top tags, publication status, and collections.
- **Add by AniList Search**: Typing a title in a new entry searches AniList and shows matches with covers. Picking one fills the title, author, cover, tags, alternative titles, totals, and stores the AniList and MyAnimeList ids. Entries you already own are marked.
- **New-Chapter Badge**: For series you are reading, a "+N new" badge shows chapters released since you last read (latest chapter from MangaUpdates, or AniList when it has a count). The app checks when it opens, at most every 12 hours (switch it off in Settings), and the **New chapters** filter lists them.
- **MyAnimeList Export**: **Export as MAL XML** writes the format MyAnimeList and AniList import, for every entry that has a MyAnimeList id (learned from AniList pulls or MAL imports).
- **Import & Export**: Export your entire collection to JSON format or restore an existing backup with full schema validation. **Import MAL / AniList list** reads a MyAnimeList or AniList list export (`.xml`, `.xml.gz`, or an AniList `.json` list), maps reading status and progress, skips entries you already have, and asks before adding anything.
- **Phone & Install Support**: Below 768 px the sidebar becomes a slide-in drawer, dialogs open as bottom sheets, and tap targets grow. The app is an installable web app (manifest, icons, and a small service worker that keeps the page shell available offline). Installing needs HTTPS or `localhost`.
- **Accessibility**: Dialogs trap focus, close with Escape and return focus to where you were. Entry cards open with Enter, every form field has a name, the filter drawer is skipped by Tab while closed, and there is a skip link. Text on the accent colour meets WCAG AA contrast, and animations stop when the system asks for reduced motion.

### 🛡️ Security Implementation
- **Password Hashing**: User passwords are saved using **bcrypt** at cost factor 12.
- **Encrypted Credential Vault**: Third-party API keys (such as an NH API key) are encrypted at rest using **AES-256-GCM** with authenticated data tags. Keys are derived per-user using `scrypt` from a persistent 64-byte random master secret stored with `0o600` filesystem permissions. Plaintext keys are never sent back to the browser.
- **SSRF Defense with DNS Pinning**: Scraper proxy requests validate incoming IP addresses against loopback (`127.0.0.0/8`, `::1`), private subnets (RFC 1918), link-local and cloud metadata endpoints (`169.254.169.254`), unique local IPv6 (`fc00::/7`), and IPv4-mapped IPv6 ranges (`::ffff:x.x.x.x`). All resolved DNS addresses are vetted before opening network sockets.
- **Session Lifecycle & Keep-Alive**: Web sessions run on rolling idle timeouts (configurable via `SESSION_IDLE_MINUTES`, default 60 minutes) coupled with an in-tab heartbeat that prevents session timeouts while you are actively reading. Expired sessions are caught by an absolute 7-day cutoff (OWASP ASVS 3.3) and cleanly prompt for re-authentication without corrupting metadata.
- **Injection Defense**: All SQLite queries use parameterized prepared statements. Dynamic templates use strict HTML entity escaping (`escHtml`), URL protocol whitelisting (`safeHref`), and image scheme validation (`safeImgSrc`).
- **HTTP Security Headers**: Sends a strict Content Security Policy (`CSP`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and automated HTTP-to-HTTPS redirects with HSTS preload headers.

---

## Deployment & Installation

### 🐳 Docker & Docker Compose (Recommended for Web / Server)

The official Docker image is a single Rust binary (axum, bundled SQLite) on Debian slim, plus the runtime packages required for headless Chromium challenge solving. A `data/` directory created by the earlier Node.js releases works unchanged, so existing accounts, sessions, and encrypted keys carry over.

#### Quick Start with Docker CLI

```bash
docker run -d \
  -p 3000:3000 \
  -v vlt-data:/app/data \
  --name vlt-tracker \
  --restart unless-stopped \
  jteaito/vlt-tracker:latest
```

Navigate to `http://localhost:3000` to register your administrator account.

#### Docker Compose

Save the following configuration as `docker-compose.yml`:

```yaml
services:
  vlt-tracker:
    image: jteaito/vlt-tracker:latest
    container_name: vlt-tracker
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - vlt-data:/app/data
    environment:
      - VLT_HTTPS=false              # Set to true if terminating TLS directly on the container
      - SESSION_IDLE_MINUTES=60       # Inactivity timeout for web sessions
      - PORT=3000
    healthcheck:
      test: ["CMD", "curl", "-fsS", "-H", "X-Forwarded-Proto: https", "http://localhost:3000/api/auth/status"]
      interval: 30s
      timeout: 5s
      retries: 3

volumes:
  vlt-data:
    name: vlt-tracker-data
```

Start the container:

```bash
docker compose up -d
```

> **Data Persistence:** The `/app/data` directory holds `users.db` (database containing all user accounts, libraries, and encrypted keys) and `session.secret`. Always mount this path to a persistent Docker volume or host directory.

---

### 📦 Pre-built Binaries

Each tagged release on the [GitHub Releases page](https://github.com/jt-ito/vlt-tracker/releases/latest) has one self-contained executable per platform (`vlt-tracker-linux-x64.tar.gz`, `vlt-tracker-windows-x64.zip`, `vlt-tracker-macos-arm64.tar.gz`). The web UI is embedded in the file. Run it from the folder where you want the `data/` directory to live, then open `http://localhost:3000`.

---

### 🛠️ Building & Running from Source

Needs a stable Rust toolchain and a C compiler (SQLite is bundled).

```bash
git clone https://github.com/jt-ito/vlt-tracker.git
cd vlt-tracker/server-rs
cargo run --release        # http://localhost:3000, reads ./data
cargo test                 # unit tests + API integration tests (offline)
```

The UI files are embedded in the binary at compile time. Set `VLT_STATIC_DIR` to the repository root to serve `index.html`, `login.html` and `static/` from disk instead, so UI edits show up on refresh.

#### Project layout

| Path | Contents |
|:---|:---|
| `index.html`, `login.html` | Page markup. |
| `static/css/app.css` | All styles. |
| `static/js/*.js` | Vanilla classic scripts, loaded in the order listed in `index.html` (they share one global scope): `state`, `account`, `sync`, `modal`, `render`, `sites`, `fetch`, `scrape`, `cf`, `lookup`, `import`, `batch`, `init`. |
| `server-rs/` | Rust backend (`src/`) and its API tests (`tests/api.rs`). |

---

## Configuration Reference

Configure the server using environment variables in your shell, `.env` file, or Docker Compose configuration:

| Variable | Default | Description |
|:---|:---|:---|
| `PORT` | `3000` | Port the HTTP application server listens on. |
| `VLT_INTERNAL_PORT` | `3000` | Secondary internal port override used in specific container environments. |
| `VLT_HTTPS` | `true` | When `true`, enables HSTS headers and redirects HTTP to HTTPS (requests to `localhost` / `127.0.0.1` are exempt in the Rust server). Set to `false` when running locally or behind an external TLS reverse proxy (e.g. Nginx, Caddy, Traefik). |
| `SESSION_IDLE_MINUTES` | `60` | Duration of inactivity in minutes before a web session expires. |
| `VLT_API_RATE_PER_MIN` | `120` | Rust server only: requests per minute each user may make to the proxy and scraper endpoints. |
| `VLT_LOG` | `info` | Rust server only: `info` logs every API request (method, path, status, time, user, IP; never query strings) plus upstream fetch results per host, `warn` logs only failures, `off` is silent. |
| `VLT_BACKUP_HOURS` | `24` | Hours between automatic database backups; `0` turns them off. A backup is also taken at start-up when the newest is older than this. |
| `VLT_CHECK_HOURS` | `24` | Hours between background new-chapter checks per series (AniList / MangaUpdates); `0` turns them off. The server checks series you are reading that have an AniList or MangaUpdates id, so the new-chapter badge is current without the app open. Oneshots (tag, title, or a single chapter), finished or cancelled series, and entries with "Never check for new chapters" ticked are skipped. Each unchanged result doubles that series' delay, up to 30 days. Calls run one at a time, a few seconds apart. |
| `VLT_BACKUP_KEEP` | `14` | How many backups to keep in `data/backups/`. |
| `VLT_COVER_CACHE_MB` | `500` | Size cap of the cover cache in `data/covers/`; `0` turns it off. |
| `VLT_DATA_DIR` | `./data` | Directory holding `users.db` and `session.secret`. |
| `VLT_STATIC_DIR` | embedded | Rust server only: serve the UI from this directory instead of the embedded copy. |
| `DOCKER` | Auto | Set to `1` to force headless Chromium for Cloudflare challenges. Detected automatically in containers. |
| `CHROME_PATH` | Auto | Filesystem path to an existing system Chromium or Google Chrome binary. |

---

## Initial Setup & Multi-User Management

1. **Admin Registration**:
   On a fresh installation, opening the web application presents an initial setup screen. The first registered account automatically becomes the instance **Administrator**.
2. **User Accounts**:
   Administrators can open **⚙️ Settings** → **Accounts** to create accounts for friends and family or set up isolated libraries for different collections. Each user has their own database records, layout settings, and encrypted credentials.
3. **Encrypted API Keys**:
   Navigate to **⚙️ Settings** → **API Keys** to store external credentials (such as a personal NH API key). Keys are encrypted with AES-256-GCM before writing to disk and are never exposed back to the client interface.
4. **Offline Cover Storage**:
   Toggle **Cache Cover Images** in Settings to store cover thumbnails in your browser's local IndexedDB storage. Covers will load offline and remain available if third-party image hosts experience downtime.

---

## Database Schema Reference

The database file is stored at `data/users.db` and uses the following relational structure:

```sql
-- User accounts and roles
CREATE TABLE users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT UNIQUE NOT NULL COLLATE NOCASE,
  hash       TEXT NOT NULL,
  is_admin   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);

-- Active web sessions (persistent across server restarts)
CREATE TABLE sessions (
  sid    TEXT PRIMARY KEY,
  data   TEXT NOT NULL,
  expire INTEGER NOT NULL
);

-- Per-user encrypted API keys (AES-256-GCM)
CREATE TABLE secrets (
  user_id    INTEGER NOT NULL,
  key_name   TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv         TEXT NOT NULL,
  PRIMARY KEY (user_id, key_name),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Library entries, display preferences, and UI settings
CREATE TABLE user_data (
  user_id    INTEGER PRIMARY KEY,
  entries    TEXT NOT NULL DEFAULT '[]',
  settings   TEXT NOT NULL DEFAULT '{}',
  view       TEXT NOT NULL DEFAULT 'grid',
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

To inspect or query your database directly:

```bash
sqlite3 data/users.db ".tables"
sqlite3 data/users.db "SELECT id, username, is_admin FROM users;"
```

---

## License

Distributed under the [MIT License](LICENSE).
