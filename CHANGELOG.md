# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0]

The first release.

### Added

- Download server for desktop application installers, mirroring releases from
  **GitHub**, **GitLab**, **Gitee** and **Codeberg**.
- Platform detection from the user agent (with a `?platform=` override) to pick the right
  asset, and explicit `?asset=` selection.
- Disk-backed asset cache with SHA-256 checksums, LRU eviction, a SQLite index, and
  bounded concurrent downloads with write backpressure.
- HTTP range requests, strong ETags and `304 Not Modified` revalidation for downloads.
- Updater endpoints for **Tauri v1**, **Tauri v2**, **Squirrel.Windows**, **Sparkle**
  (macOS appcast) and a generic JSON manifest.
- SQLite-backed metadata cache and a GitHub release webhook that invalidates it.
- Prometheus metrics, structured logging, and health, readiness and liveness probes.
- Admin endpoints for cache purge, refresh and re-download, protected by an API key.
- Strict egress allowlist: the server only ever fetches from the configured providers and
  their download hosts, on every redirect hop.
- Windows 7 Aero-style web UI with a searchable app list and platform-aware download
  buttons.
- Docker image and Compose file running as a non-root user.
