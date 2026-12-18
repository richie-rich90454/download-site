# download-server

**A self-hosted download and update server for desktop apps.** Point it at your release
repositories and it becomes one stable URL for installers and auto-updates - with caching,
platform detection, checksums and updater endpoints your apps already understand.

[![CI](https://github.com/richie-rich90454/download-site/actions/workflows/ci.yml/badge.svg)](https://github.com/richie-rich90454/download-site/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/richie-rich90454/download-site)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D12-orange)](https://pnpm.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](https://www.typescriptlang.org)

## Why

Releasing a desktop app means shipping installers somewhere and telling every installed copy
where to find the next one. GitHub releases give you files; they do not give you an updater
protocol, a cache in front of them, or a single endpoint that understands which platform is
asking.

This server sits in front of your releases and does:

- **One download URL per app.** `GET /download/myapp` picks the right installer for the
  caller's platform, or takes an explicit `?platform=` / `?asset=` override.
- **Updater endpoints, not just files.** Tauri v1/v2, Squirrel.Windows, Sparkle and a
  generic JSON manifest, all generated from the same release data.
- **A cache that pays for itself.** Installers are downloaded once, checksummed, and served
  from disk afterwards - with range requests, ETags and `304 Not Modified`.
- **Multiple release providers.** GitHub, GitLab, Gitee and Codeberg, mixed freely across apps.
- **A web UI.** A searchable list of apps and installers, styled like the era that got
  desktop chrome right.

## Features

- Release mirroring from **GitHub**, **GitLab**, **Gitee** and **Codeberg** (any Gitea/Forgejo).
- User-agent **platform detection** (Windows, macOS, Linux × x64, arm64, x86) with a
  documented override.
- **Asset cache** with SHA-256 checksums, LRU eviction, and a SQLite index.
- **HTTP range requests**, strong **ETags**, and conditional `304` responses.
- **Smart proxy** for assets too large to cache, streamed straight through.
- SQLite **metadata cache** so a warm server does not touch the provider APIs.
- **GitHub release webhook** that invalidates the cache on publish.
- **Prometheus metrics**, structured Pino logs, health/readiness/liveness probes.
- **Admin API** for cache purge, refresh and re-download - key protected.
- Strict **egress allowlist**: only provider hosts are ever fetched, on every redirect hop.
- **Docker** image and Compose file running as a non-root user.

## Quick start

```sh
git clone https://github.com/richie-rich90454/download-site.git
cd download-site
pnpm install
cp .env.example .env
```

Edit `.env` - at minimum `APPS`, and a `GITHUB_TOKEN` for higher API limits - then:

```sh
pnpm run build
pnpm run start
```

The server listens on `PORT` (default `3000`) and serves the web UI, the download and
update endpoints, health probes and metrics.

### Configure your apps

`APPS` is a JSON array. A repo is `owner/name` for GitHub, or `host/owner/name` for another
provider:

```json
[
    { "id": "editor", "repo": "my-org/editor", "name": "Editor" },
    { "id": "tools", "repo": "gitlab.com/my-group/tools", "name": "Tools" },
    { "id": "notes", "repo": "codeberg.org/me/notes", "name": "Notes" },
    { "id": "viewer", "repo": "gitee.com/me/viewer", "name": "Viewer" }
]
```

Tokens for the other providers are optional (`GITLAB_TOKEN`, `GITEE_TOKEN`,
`CODEBERG_TOKEN`) and only raise rate limits or unlock private repositories.

## Docker

```sh
docker build -t download-server .
docker run -d -p 3000:3000 --env-file .env -v ./cache:/app/cache --name download-server download-server
```

or `docker compose up -d`. The image runs as the non-root `node` user; make the host cache
directory writable by UID 1000 (or let Docker create it).

## Development

```sh
pnpm run dev:public        # Vite dev server for the web UI
pnpm test                 # test suite
pnpm run test -- --coverage  # with coverage (CI requires 100%)
pnpm run typecheck        # strict TypeScript
pnpm run lint             # oxlint + project syntax rules
pnpm run format           # oxfmt
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the style rules and the pull request process.

## Architecture

Built on [Fastify](https://fastify.dev).

| Piece | Responsibility |
| --- | --- |
| **Web frontend** | A small Vite-built SPA served from `dist/public` by `@fastify/static`. |
| **Upstream providers** | `UpstreamRegistry` resolves each app's repo to a provider (GitHub, GitLab, Gitea/Codeberg, Gitee) and normalizes its releases. |
| **Release service** | `ReleaseService` reads releases through the providers and the metadata cache. |
| **Metadata cache** | `SqliteMetadataCacheService` stores release metadata, so warm reads are indexed SQL instead of provider API calls. |
| **Asset cache** | `DiskAssetCacheService` downloads, checksums and stores installers; a SQLite index tracks paths, sizes, checksums and access times. |
| **Download service** | `DownloadService` resolves and serves assets, using `PlatformDetector` for selection, with range and conditional request support. |
| **Updaters** | `TauriUpdaterService`, `SquirrelUpdaterService`, `SparkleUpdaterService`, `GenericUpdaterService`. |
| **Security** | Admin endpoints require `ADMIN_API_KEY`; webhooks are HMAC-verified with `WEBHOOK_SECRET`; the egress client enforces a host allowlist; Helmet, CORS and rate limiting are configured as plugins. |
| **Observability** | Prometheus metrics at `/metrics`, Pino logging, and `/health` probes. |

## Configuration

Environment variables, optionally overridden by a JSON file named in `CONFIG_PATH`.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | Yes | `3000` | HTTP port. |
| `CACHE_DIR` | Yes | `./cache` | SQLite metadata index and cached assets. |
| `APPS` | Yes | - | JSON array of `{ id, repo, name }`. |
| `GITHUB_TOKEN` | No | - | GitHub token for higher API limits. |
| `GITHUB_APP_ID` | No | - | GitHub App ID (alternative to a token). |
| `GITHUB_PRIVATE_KEY` | No | - | GitHub App private key. |
| `GITLAB_TOKEN` | No | - | GitLab private token. |
| `GITEE_TOKEN` | No | - | Gitee access token. |
| `CODEBERG_TOKEN` | No | - | Codeberg (Gitea) token. |
| `CONFIG_PATH` | No | - | JSON config file overriding the environment. |
| `LOG_LEVEL` | No | `info` | Pino level. |
| `CORS_ORIGIN` | No | - | Allowed CORS origin. |
| `ADMIN_API_KEY` | Yes* | - | Key for `/admin/*`. Min 32 chars. |
| `WEBHOOK_SECRET` | No | - | GitHub webhook secret. Min 32 chars. |
| `MAX_CACHEABLE_SIZE` | No | 10 GB | Assets larger than this are proxied instead of cached. |
| `PUBLIC_BASE_URL` | Prod | `http://localhost:<port>` | Public origin embedded in updater URLs. Required in production. |

\* Required for the admin endpoints to function.

## Updater integration

Upload installers together with their `.sig` files where the updater needs them.

### Tauri v1

```
https://your-server.com/api/update/tauri/myapp?target=x86_64-pc-windows-msvc&current_version=1.0.0
```

```json
{
    "version": "1.1.0",
    "notes": "Release notes",
    "pub_date": "2025-01-01T00:00:00Z",
    "signature": "base64-or-hex-signature",
    "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_x64-setup.exe"
}
```

### Tauri v2

```
https://your-server.com/api/update/tauri-v2/myapp?current_version=1.0.0
```

The response carries a `platforms` map keyed `windows-x86_64`, `darwin-aarch64`, `linux-x86_64`, and so on:

```json
{
    "version": "1.1.0",
    "notes": "Release notes",
    "pub_date": "2025-01-01T00:00:00Z",
    "platforms": {
        "windows-x86_64": {
            "signature": "base64-or-hex-signature",
            "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_x64-setup.exe"
        },
        "darwin-aarch64": {
            "signature": "base64-or-hex-signature",
            "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_aarch64.dmg"
        }
    }
}
```

### Squirrel.Windows

```
https://your-server.com/api/update/squirrel/myapp?current_version=1.0.0
```

```json
{
    "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp-1.1.0-full.nupkg",
    "name": "v1.1.0",
    "notes": "Release notes",
    "pub_date": "2025-01-01T00:00:00Z"
}
```

### Sparkle (macOS)

```
https://your-server.com/api/update/sparkle/myapp?current_version=1.0.0
```

An RSS appcast with `enclosure` entries for Intel and Apple Silicon. Point your `Info.plist`
`SUFeedURL` at it.

### Generic JSON

```
https://your-server.com/api/update/generic/myapp?current_version=1.0.0
```

```json
{
    "version": "1.1.0",
    "notes": "Release notes",
    "pubDate": "2025-01-01T00:00:00Z",
    "platforms": {
        "windows_x64": {
            "signature": "base64-or-hex-signature",
            "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_x64-setup.exe"
        },
        "darwin_arm64": {
            "signature": "base64-or-hex-signature",
            "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_aarch64.dmg"
        },
        "linux_x64": {
            "signature": "base64-or-hex-signature",
            "url": "https://your-server.com/download/myapp?version=v1.1.0&asset=myapp_1.1.0_x86_64.AppImage"
        }
    }
}
```

## API summary

| Method | Path | Description | Auth |
| --- | --- | --- | --- |
| GET | `/` | Web UI. | None |
| GET | `/health` | Overall status. | None |
| GET | `/health/ready` | Readiness (503 when not ready). | None |
| GET | `/health/live` | Liveness. | None |
| GET | `/api/apps` | Configured applications. | None |
| GET | `/api/releases/:app` | Releases for an app. | None |
| GET | `/api/update/:app` | Default update payload. | None |
| GET | `/api/update/tauri/:app` | Tauri v1. | None |
| GET | `/api/update/tauri-v2/:app` | Tauri v2. | None |
| GET | `/api/update/generic/:app` | Generic JSON. | None |
| GET | `/api/update/squirrel/:app` | Squirrel.Windows. | None |
| GET | `/api/update/sparkle/:app` | Sparkle appcast. | None |
| GET | `/download/:app` | Best-matching asset, or `?asset=`/`?platform=`. | None |
| GET | `/admin/health` | Detailed health: uptime, disk, cache. | `ADMIN_API_KEY` |
| POST | `/admin/cache/purge` | Purge metadata and/or assets. | `ADMIN_API_KEY` |
| POST | `/admin/cache/refresh` | Refresh metadata from upstream. | `ADMIN_API_KEY` |
| POST | `/admin/assets/redownload` | Purge and re-download assets. | `ADMIN_API_KEY` |
| POST | `/webhooks/github/release` | Release webhook. | `WEBHOOK_SECRET` |
| GET | `/metrics` | Prometheus metrics. | `ADMIN_API_KEY` |

See `.env.example` for every environment variable, and `/docs` (with an admin key) for the
OpenAPI reference.

## Contributing

Issues, pull requests and provider/updater support are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) first - the codebase has firm style rules and a 100%
coverage requirement.

Please report security problems privately, per [SECURITY.md](SECURITY.md).

If this saves you from building your own release plumbing, a star helps other people find it.

## License

[MIT](LICENSE).
