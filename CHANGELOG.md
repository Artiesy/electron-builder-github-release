# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] — unreleased

First public release.

### Added

- **Release history and retention.** Each channel keeps the newest
  `RETAIN_FULL_RELEASES` builds in full plus `RETAIN_METADATA_RELEASES` older ones
  stripped to `.yml`/`.blockmap`. Requests fall back through history, so the blockmap
  of the version a user is upgrading *from* resolves locally and differential updates
  keep working without an upstream round-trip.
- **Version-pinned downloads** at `GET /:channel/:tag/:file` for rollbacks.
- **Completeness gate.** A release is published only once every artifact its
  `latest*.yml` advertises exists with the declared size and SHA-512. Metadata is
  fetched first, so a still-uploading release costs kilobytes rather than a full
  re-download on every poll.
- **`nsis-web` support**: artifacts referenced from the `packages:` map are treated as
  required, not just those under `files:`.
- **Draft releases are ignored** by default (`INCLUDE_DRAFTS`).
- **Semver release ordering** (`RELEASE_ORDER`), so a hotfix published after a newer
  minor cannot be advertised as latest and downgrade users.
- **Signed GitHub webhook** endpoint `POST /webhook/github` for instant syncs.
- **Server-side staged rollouts** via `STAGING_PERCENTAGE`, injected into update
  metadata at serve time without touching the artifacts on GitHub.
- **`GET /status`** reports the synced tag, version, history and, when a release has
  not gone live, exactly what it is waiting for.
- Cache headers: update metadata is `no-cache`, artifacts are `immutable`.
- Bounded download concurrency, graceful shutdown, structured logging with levels,
  GitHub Enterprise support via `GITHUB_API_URL`, and a `HOST` binding option.
- Test suite covering metadata parsing, verification, retention, range serving, and an
  end-to-end run against a stand-in GitHub API.

### Fixed

- **`File not found` right after a new build.** electron-builder creates the release
  and uploads its artifacts one at a time; the server used to publish whatever it saw
  first. The previous release now keeps serving until the new one is complete and
  verified, and the swap is an atomic directory rename plus an in-memory pointer flip.
- **Path traversal.** `req.params` is percent-decoded by Express, so
  `/stable/%2e%2e%2f%2e%2e%2fetc%2fpasswd` used to escape the cache directory.
- **`Range` units are validated.** `range-parser` splits on `=` without checking the
  unit, so `Range: furlongs=1-2` produced a `206` with byte offsets.
