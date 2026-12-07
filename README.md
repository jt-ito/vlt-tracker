# VLT Tracker

[![Release](https://img.shields.io/github/v/release/jt-ito/vlt-tracker?style=flat-square)](https://github.com/jt-ito/vlt-tracker/releases/latest)
[![Docker Pulls](https://img.shields.io/docker/pulls/jteaito/vlt-tracker?style=flat-square)](https://hub.docker.com/r/jteaito/vlt-tracker)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

A self-hosted tracker for your manga, doujinshi and light novel backlog.

Paste a link and VLT Tracker fills in the title, author, tags and cover. Note which chapter you stopped at, and your list follows you to your phone, laptop or another browser. It ships as one small program with its own database, so there is nothing else to install.

> VLT Tracker is a tracking tool. It does not host, store or stream any reading material. Metadata and covers come from public endpoints, and the project has no affiliation with them.

## A look around

![Library grid](docs/screenshots/library-grid.webp)

| | |
|:---|:---|
| ![Detail list](docs/screenshots/library-list.webp) | ![Light theme](docs/screenshots/library-light.webp) |
| **Detail list** with progress, notes, tags and one-click lookups | **Light theme** |
| ![Edit entry](docs/screenshots/entry-form.webp) | ![Add menu](docs/screenshots/add-menu.webp) |
| **Edit entry**: status and progress first, the rest tucked away | **Add menu**: import from a link, bulk import, tag manager, exports |
| ![Statistics](docs/screenshots/stats.webp) | ![Settings](docs/screenshots/settings.webp) |
| **Statistics** | **Settings** |

On a phone the same library fits in one column and dialogs stay centred:

<p>
  <img src="docs/screenshots/mobile-library.webp" width="260" alt="Library on a phone">
  &nbsp;
  <img src="docs/screenshots/mobile-entry-form.webp" width="260" alt="Edit entry on a phone">
</p>

The screenshots use a demo library of public series. Covers belong to their publishers.

## What it does

- **Add things fast.** Paste a link, type a title and pick an AniList match, or drop in a whole list of links and let the batch queue work through them at a polite pace.
- **See what you're behind on.** Series you're reading get a "+N new" badge when chapters come out. The server checks in the background, so the badge is right even if you haven't opened the app in days. Oneshots and finished series are skipped.
- **Find things again.** Six reading statuses, include/exclude tag filters, collections, four layouts (grid, list, compact, links), sorting, and duplicate detection that catches the same series under a different title.
- **Keep your data safe.** Every bulk change makes a restore point you can undo. The database is backed up every day, and anyone can download their library as JSON.
- **Share the server.** The first account is the admin, who can create more. Each person gets their own library and their own stored API keys.
- **Work on a phone.** The layout adapts to small screens and the app installs as a web app.
- **Move in and out.** Import and export MyAnimeList / AniList lists, export JSON, and pull totals and publication status from AniList and MangaUpdates.

## Run it

### Docker

```bash
docker run -d -p 3000:3000 -v vlt-data:/app/data \
  --name vlt-tracker --restart unless-stopped \
  jteaito/vlt-tracker:latest
```

Open `http://localhost:3000` and create your account. That first account is the admin.

With Compose:

```yaml
services:
  vlt-tracker:
    image: jteaito/vlt-tracker:latest
    container_name: vlt-tracker
    environment:
      - VLT_HTTPS=false   # leave off unless TLS ends at the container
    ports:
      - "3000:3000"
    volumes:
      - ./vlt-data:/app/data
    restart: unless-stopped
```

Everything you save (database, covers, session secret) lives in `/app/data`, so that mount is the only thing to back up.

### Installers and downloads

Grab the file for your system from the [latest release](https://github.com/jt-ito/vlt-tracker/releases/latest):

| System | Installer | No install |
|:---|:---|:---|
| Windows | `vlt-tracker-windows-x64-setup.exe` | `vlt-tracker-windows-x64-portable.zip` |
| Linux | `vlt-tracker-linux-x64.deb` | `vlt-tracker-linux-x64.tar.gz` |
| macOS (Apple silicon) | `vlt-tracker-macos-arm64.dmg` | `vlt-tracker-macos-arm64.tar.gz` |

- **Windows installer:** installs for your user, no admin prompt, adds a Start menu entry, and keeps your library in `%APPDATA%\VLT Tracker`. Uninstalling leaves that folder alone.
- **Linux `.deb`:** `sudo apt install ./vlt-tracker-linux-x64.deb`, then `sudo systemctl enable --now vlt-tracker` to run it as a service on port 3000 with data in `/var/lib/vlt-tracker`. It also adds a launcher to your app menu for desktop use.
- **macOS `.dmg`:** drag the app to Applications. The app is not notarized, so the first time, right-click it and choose Open. Your library lives in `~/Library/Application Support/VLT Tracker`.
- **Portable zip / tar.gz:** the bare executable with the web UI built in. Run it from the folder where you want a `data/` directory to appear, then open `http://localhost:3000`. On macOS you may need `xattr -d com.apple.quarantine vlt-tracker` first.

### From source

You need Rust and a C compiler.

```bash
git clone https://github.com/jt-ito/vlt-tracker.git
cd vlt-tracker/server-rs
cargo run --release
```

Set `VLT_STATIC_DIR` to the repository root to serve the UI from disk, so edits show up on refresh. `cargo test` runs the unit and API tests offline.

## Settings

Set these as environment variables.

| Variable | Default | What it does |
|:---|:---|:---|
| `PORT` | `3000` | Port to listen on. |
| `VLT_DATA_DIR` | `./data` | Where the database and secret live. |
| `VLT_HTTPS` | `true` | Redirects to HTTPS and sends HSTS. `localhost` is exempt. Set `false` for local use or behind a proxy that handles TLS. |
| `SESSION_IDLE_MINUTES` | `60` | Idle time before a login expires. |
| `VLT_CHECK_HOURS` | `24` | Hours between new-chapter checks per series. `0` turns them off. |
| `VLT_BACKUP_HOURS` / `VLT_BACKUP_KEEP` | `24` / `14` | Backup interval and how many to keep. `0` hours turns backups off. |
| `VLT_COVER_CACHE_MB` | `500` | Size of the server-side cover cache. `0` turns it off. |
| `VLT_API_RATE_PER_MIN` | `120` | Per-user limit on proxy and scraper requests. |
| `VLT_LOG` | `info` | `info`, `warn` or `off`. Query strings are never logged. |
| `CHROME_PATH` | auto | Use an existing Chrome or Chromium for Cloudflare challenges instead of downloading one. |

## How it works

The server is a single Rust binary (axum) with SQLite built in, stored at `data/users.db` in WAL mode. The browser keeps a local copy of your library so pages render instantly, and sends only the entries that changed. If two devices edit the same entry, the server keeps its version and the browser tells you which edit lost. Deletions are remembered for 90 days so your other devices follow.

Passwords are hashed with bcrypt. API keys you store are encrypted with AES-256-GCM and never sent back to the browser. Scraper and image requests are checked against private and loopback addresses before any connection opens.

Some sources sit behind a Cloudflare check. When one shows up, the server drives a Chromium it downloads on first use. On a desktop you get a window to solve it, and in Docker it runs headless.

## Contributing

The frontend is plain HTML, CSS and JavaScript: `index.html`, `static/css/app.css`, and classic scripts in `static/js/` that share one global scope and load in the order listed in `index.html`. The backend lives in `server-rs/`. The codebase is small enough to read in an afternoon.

## License

[MIT](LICENSE). Icons are from [Lucide](https://lucide.dev) (ISC), with the licence in `static/LUCIDE-LICENSE.txt`.
