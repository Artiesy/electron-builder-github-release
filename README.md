# electron-builder-github-release

A small, self-hosted **update server for Electron apps that publish to GitHub Releases**.

It mirrors your repository's releases, keeps a rolling history of past builds on disk,
and serves them to [`electron-updater`](https://www.electron.build/auto-update) over
plain HTTP — with full `Range`, multi-range and differential-update support. Point your
app's update feed at this server instead of at GitHub.

```
electron-builder --publish always   ──▶   GitHub Releases   ──▶   this server   ──▶   your users
```

## Why

Serving Electron auto-updates straight from GitHub Releases works, but has rough edges:

- **New builds 404.** `electron-builder` creates the release first and uploads its
  artifacts one at a time. Anything polling the release list sees a version whose
  installer does not exist yet — and a naive mirror publishes it, so clients read the
  new `latest.yml` and get *File not found* for the download. **This server refuses to
  publish a release until every artifact its metadata advertises is present and its
  SHA-512 matches**, and keeps serving the previous build until then.
- **Differential updates need old blockmaps.** `electron-updater` fetches the
  `.blockmap` of the version the user is upgrading *from*. A mirror that only keeps the
  newest build cannot answer that, so every user downloads the full installer.
  **Retention keeps past releases** — recent ones in full, older ones as metadata plus
  blockmaps (kilobytes).
- **Multi-range responses.** The diff downloader sends many byte ranges in one request
  and fails with *"Content-Type multipart/byteranges is expected"* against servers that
  answer only the first. Express's `sendFile` is one of those. **This one isn't.**
- **Private repos** would otherwise require every client to carry a GitHub token.
- **Rate limits & geography** — every client hitting GitHub, at GitHub's CDN speed.
- **Channels** — `stable` / `beta` / `dev` feeds derived from your tag naming, at stable
  URLs, decoupled from how you name things on GitHub.

Your repo stays the single source of truth; this just makes it fast, private, and
safe to auto-update from.

## How it works

1. On startup and every `POLL_INTERVAL_MS`, it lists the repo's releases and, per
   channel, picks the newest release whose tag matches that channel's regex — by semver,
   not by publish date, so a hotfix for an older line can't become "latest". Drafts are
   skipped.
2. It downloads that release's **update metadata first** (a few kilobytes) and checks
   that every artifact referenced by `latest*.yml` — including `nsis-web` `packages:` —
   actually exists in the release. If not, the release is still uploading: nothing is
   published, and it retries with a growing backoff.
3. It downloads the artifacts into a private staging directory, then verifies **size and
   SHA-512** of everything the metadata points at.
4. Only then does the release go live: the staging directory is renamed into place (one
   atomic filesystem operation) and an in-memory pointer flips. The previous release
   serves for the entire download, and responses already streaming from it finish
   cleanly. **Clients never see a half-written release or a 404 mid-update.**
5. Retention prunes: newest `RETAIN_FULL_RELEASES` keep everything, the next
   `RETAIN_METADATA_RELEASES` are stripped to `.yml` and `.blockmap`, older ones are
   deleted.
6. Lookups fall through history, so an old blockmap resolves locally. Anything older
   than the window is streamed from GitHub on demand.

Downloads are written to a temp `*.part` and renamed only on success, with bounded
concurrency, retries, and idle/hard timeouts, so a stalled GitHub stream can never wedge
auto-update or leave a corrupt artifact.

## Quick start

### Docker Compose (recommended)

```bash
git clone https://github.com/Artiesy/electron-builder-github-release.git
cd electron-builder-github-release
cp .env.example .env          # edit REPO_OWNER / REPO_NAME
docker compose up -d
```

Check it:

```bash
curl http://localhost:3000/status
```

### Local (Node 20+)

```bash
npm ci
cp .env.example .env          # edit REPO_OWNER / REPO_NAME
npm run build && npm start
```

## Integrating with electron-updater

Set a `generic` publish provider pointing at this server and the channel you want:

```json
{
  "build": {
    "publish": [
      {
        "provider": "generic",
        "url": "https://updates.example.com/stable",
        "channel": "latest"
      }
    ]
  }
}
```

> `electron-builder` names its metadata `latest.yml` (Windows), `latest-mac.yml` (macOS)
> and `latest-linux.yml` (Linux). The `channel` field above is that file's base name —
> **not** this server's release channel. The release channel is the path segment in the
> `url` (`/stable`, `/beta`, …).

Keep publishing to GitHub as usual (`electron-builder --publish always`). The mirror
picks new releases up on its next poll, or instantly via the webhook below.

Nothing about your build config has to change. On Windows the default `nsis` target —
the one that produces your `…-setup.exe` — is what `electron-updater` supports; only the
long-deprecated `squirrel.windows` target is not. If you use `nsis-web` instead, its
`.7z` payload is referenced from `packages:` rather than `files:` in `latest.yml`, and
this server treats it as a required artifact like any other.

The one platform that does need attention is macOS: `latest-mac.yml` cannot be produced
without the **`zip` target**, and the app must be **signed** for auto-update to work at
all. Both are on your side, not the server's.

## Instant updates: the release webhook

Polling means up to `POLL_INTERVAL_MS` of delay. To sync the moment a release is
published, set `GITHUB_WEBHOOK_SECRET` and add a webhook in your repo:

- **Payload URL** — `https://updates.example.com/webhook/github`
- **Content type** — `application/json`
- **Secret** — the same value as `GITHUB_WEBHOOK_SECRET`
- **Events** — *Releases* only

The signature (`X-Hub-Signature-256`) is verified on every request; the endpoint returns
`404` when no secret is configured. If you'd rather not run a webhook, `GET
/refresh?token=…` does the same thing with a shared token.

## Retention and disk usage

| Setting | Default | What it costs |
| --- | --- | --- |
| `RETAIN_FULL_RELEASES` | `3` | installer size × 3 × channels |
| `RETAIN_METADATA_RELEASES` | `20` | a few hundred KB per release |

Full releases give you rollback depth (`/stable/v1.2.3/app-setup.exe`) and instant
serving after a restart. Metadata-only releases are what keep **differential updates**
working for users on older versions — that is the blockmap `electron-updater` asks for
when it diffs. Anything past the window is fetched from GitHub on demand
(`PROXY_UNKNOWN_BLOCKMAPS`).

## Staged rollouts

`electron-updater` honours a `stagingPercentage` field in the update metadata, but
`electron-builder` only writes it if you hand-edit the YAML after a build. Set it here
instead and it is injected when the metadata is served:

```bash
STAGING_PERCENTAGE={"stable":10}
```

10% of clients take the update. Widen it (or drop it back to 0) by changing config —
the artifacts on GitHub are never touched.

## HTTP API

| Method & path | Description |
| --- | --- |
| `GET /:channel/:file` | Serve a cached release file (`latest.yml`, installer, `.blockmap`, …). `ETag`/`304`, `Range` and multi-range. Falls through release history, then to GitHub for unknown blockmaps. |
| `GET /:channel/:tag/:file` | The same file from one specific cached release — rollbacks and pinned downloads. |
| `GET /download/:os/:channel/latest` | Latest installer for an OS (`win32`/`darwin`/`linux`). Handy for a website's Download button. |
| `GET`/`POST` `/refresh?token=…` | Force a re-sync (needs `REFRESH_TOKEN`). `202`, syncs in the background. `&force=1` also re-downloads the current release. |
| `POST /webhook/github` | Signed GitHub release webhook (needs `GITHUB_WEBHOOK_SECRET`). |
| `GET /health` | Liveness — `200 {"status":"ok"}` while the process is up, regardless of GitHub. Also served at `/healthz`, so a healthcheck configured with either spelling works. |
| `GET /status` | Readiness + diagnostics (JSON): per channel the live tag, version, history, last sync, last error, and `pending` — why a newer release has not gone live. `503` until a channel has something to serve. |

## Configuration

Everything is environment variables; a `.env` file is loaded automatically. See
[`.env.example`](.env.example) for the fully annotated list.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `REPO_OWNER` | ✅ | — | GitHub user/org that owns the repo. |
| `REPO_NAME` | ✅ | — | Repository name. |
| `GITHUB_TOKEN` | — | — | Needed for **private** repos; raises the rate limit 60 → 5000/h. |
| `GITHUB_API_URL` | — | `https://api.github.com` | Override for GitHub Enterprise. |
| `REFRESH_TOKEN` | — | — | Enables `/refresh?token=…`. Endpoint is off when unset. |
| `GITHUB_WEBHOOK_SECRET` | — | — | Enables `POST /webhook/github`. Off when unset. |
| `HOST` / `PORT` | — | `0.0.0.0` / `3000` | Listen address. |
| `LOG_LEVEL` | — | `info` | `debug`/`info`/`warn`/`error`/`silent`. |
| `RELEASES_DIR` | — | `<build>/releases` | On-disk cache (`/data` in Docker). |
| `POLL_INTERVAL_MS` | — | `60000` | How often to poll GitHub. |
| `RELEASES_CACHE_TTL_MS` | — | `60000` | TTL for the in-memory releases list. |
| `INCLUDE_DRAFTS` | — | `false` | Consider draft releases. |
| `INCLUDE_PRERELEASES` | — | `true` | Consider releases flagged pre-release. |
| `RELEASE_ORDER` | — | `semver` | `semver` or `published`. |
| `RETAIN_FULL_RELEASES` | — | `3` | Releases kept with all artifacts. |
| `RETAIN_METADATA_RELEASES` | — | `20` | Older releases kept as `.yml`/`.blockmap`. |
| `CHANNELS` / `CHANNELS_FILE` | — | semver defaults | Channel → tag-regex map (see below). |
| `CHANNEL_ALIASES` | — | — | Extra path segments, e.g. `main:stable`. |
| `STAGING_PERCENTAGE` | — | — | Per-channel staged rollout, e.g. `{"stable":10}`. |
| `OS_EXTENSIONS` | — | `.exe/.dmg/.AppImage` | Per-OS extension for `/download`. |
| `ARTIFACT_MAX_AGE_SECONDS` | — | `31536000` | `max-age` for immutable artifacts. |
| `PROXY_UNKNOWN_BLOCKMAPS` | — | `true` | Stream blockmaps older than the window from GitHub. |

<details>
<summary>Advanced: network &amp; download tuning</summary>

| Variable | Default | Description |
| --- | --- | --- |
| `GITHUB_API_TIMEOUT_MS` | `30000` | Timeout for GitHub API calls. |
| `BLOCKMAP_PROXY_TIMEOUT_MS` | `30000` | Timeout for proxying a blockmap. |
| `DOWNLOAD_CONCURRENCY` | `4` | Artifacts fetched in parallel. |
| `DOWNLOAD_MAX_ATTEMPTS` | `3` | Attempts per artifact. |
| `DOWNLOAD_CONNECT_TIMEOUT_MS` | `60000` | Connect + response-header timeout. |
| `DOWNLOAD_IDLE_TIMEOUT_MS` | `60000` | Idle timeout on the body; a stalled stream is aborted and retried. |
| `DOWNLOAD_HARD_TIMEOUT_MS` | `600000` | Absolute ceiling per attempt. |
| `DOWNLOAD_RETRY_BACKOFF_MS` | `1000` | Base retry backoff, doubled each attempt. |
| `DOWNLOAD_LOCK_MAX_MS` | `2700000` | A sync lock older than this is treated as stale. |

`DOWNLOAD_LOCK_MAX_MS` **must** exceed `DOWNLOAD_MAX_ATTEMPTS ×
DOWNLOAD_HARD_TIMEOUT_MS`, so a download always releases its lock before the stale-lock
backstop could fire alongside it. The server refuses to start otherwise.

</details>

### Channels

A **channel** maps a URL path segment to a regex matched against each release's
`tag_name`. The newest matching release becomes that channel's latest. Defaults:

| Channel | Tag pattern | Example |
| --- | --- | --- |
| `stable` | `^v\d+\.\d+\.\d+$` | `v1.4.0` |
| `beta` | `^v\d+\.\d+\.\d+-beta\.\d+$` | `v1.4.0-beta.2` |
| `dev` | `^v\d+\.\d+\.\d+-dev\.\d+$` | `v1.4.0-dev.7` |

Override by pointing `CHANNELS_FILE` at a JSON file (recommended — no env escaping):

```json
{
  "stable": "^v\\d+\\.\\d+\\.\\d+$",
  "nightly": "^nightly-"
}
```

…or inline via `CHANNELS`. Use `CHANNEL_ALIASES=main:stable` to also serve
`/main/latest.yml` from the `stable` channel.

## Troubleshooting

**A new release is on GitHub but clients get `File not found`.**
Look at `GET /status`. The `pending` field on the channel says exactly what the server
is waiting for:

- `no GitHub release matches this channel` — the tag doesn't match the channel regex.
  Check your tag naming against the [channel patterns](#channels).
- `release is still incomplete, missing: latest.yml -> app-1.2.3-setup.exe` — GitHub is
  still uploading. This is the normal state for a minute or two after a publish; the
  previous release keeps serving and the new one goes live automatically.
- `failed verification: … sha512 does not match …` — the download was corrupted or the
  artifact was re-uploaded mid-sync. It retries with a backoff.
- `no update metadata (latest*.yml) among N assets` — the release has no
  `electron-builder` update metadata at all. On macOS this usually means the `zip`
  target is missing.

**Clients fall back to a full download instead of a delta.**
The blockmap for the version they're on has aged out. Raise
`RETAIN_METADATA_RELEASES`, or check that `PROXY_UNKNOWN_BLOCKMAPS` is on.

**Behind a reverse proxy.** Terminate TLS in front (`electron-updater` requires HTTPS in
production) and make sure the proxy **does not gzip** artifact responses or strip `Range`
and `Content-Range` headers — that breaks differential updates.

## Notes & limitations

- One repo per instance. Run multiple instances to mirror several apps.
- Without a `GITHUB_TOKEN` you share GitHub's 60 req/h unauthenticated limit per IP; the
  releases-list cache keeps a single repo well under it.
- Only the first page of releases (100) is polled. Older ones are paged in on demand.
- The cache is authoritative for what is served; deleting a release on GitHub does not
  remove it here until retention rolls past it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` runs the suite, including an
end-to-end test against a stand-in GitHub API.

## License

[MIT](LICENSE)
