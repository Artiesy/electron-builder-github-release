import fs from 'fs'
import path from 'path'
import { config as loadEnv } from 'dotenv'
import { log, setLogLevel } from './logger'
import type { ReleaseOrder } from './version'

loadEnv()

export interface ChannelConfig {
    /** Channel name, used as the URL path segment (e.g. "stable" -> /stable/latest.yml). */
    name: string
    /** Matches the GitHub release tag_name of releases that belong to this channel. */
    pattern: RegExp
}

export interface DownloadConfig {
    /** How many times to attempt a single asset download before giving up. */
    maxAttempts: number
    /** axios request timeout (ms) — covers connect + waiting for response headers. */
    connectTimeoutMs: number
    /** Idle timeout (ms) on the response body socket; a stalled stream is aborted and retried. */
    idleTimeoutMs: number
    /** Absolute ceiling (ms) per attempt — safety net when no socket exists for the idle timeout. */
    hardTimeoutMs: number
    /** Base backoff (ms) between retries; doubled each attempt (exponential). */
    retryBackoffMs: number
    /** A channel download lock older than this (ms) is treated as stale and restarted. */
    lockMaxMs: number
    /** How many assets of one release are fetched at the same time. */
    concurrency: number
}

export interface RetentionConfig {
    /** Newest N releases per channel that keep every asset on disk. */
    fullReleases: number
    /** Further releases kept as metadata only (.yml/.blockmap), for differential updates. */
    metadataReleases: number
}

export interface AppConfig {
    host: string
    port: number
    /** GitHub REST API base; override for GitHub Enterprise. */
    githubApiUrl: string
    /** GitHub repository owner (user or org) the releases are pulled from. */
    repoOwner: string
    /** GitHub repository name. */
    repoName: string
    /** Optional. Required only for private repos or to raise the API rate limit. */
    githubToken?: string
    /** Optional. When set, /refresh?token=... forces a re-sync. Endpoint is disabled if unset. */
    refreshToken?: string
    /** Optional. When set, POST /webhook/github accepts signed GitHub release webhooks. */
    webhookSecret?: string
    /** Where downloaded release assets are cached on disk. */
    releasesDir: string
    /** Release channels. Order is irrelevant. */
    channels: ChannelConfig[]
    /** Maps a request path segment onto a real channel, e.g. { main: "stable" }. */
    channelAliases: Record<string, string>
    /** How often (ms) to poll GitHub for new releases. */
    pollIntervalMs: number
    /** TTL (ms) for the in-memory releases list cache. */
    releasesCacheTtlMs: number
    /** Maps process.platform values to the installer extension used by /download/:os/:channel/latest. */
    osExtensions: Record<string, string>
    /** Request timeout (ms) for GitHub API list/metadata calls. */
    githubApiTimeoutMs: number
    /** Request timeout (ms) for proxying an unknown blockmap from GitHub. */
    blockmapProxyTimeoutMs: number
    /** Whether to fall back to GitHub for blockmaps that aren't in the local cache. */
    proxyUnknownBlockmaps: boolean
    /** Include draft releases when picking a channel's latest. Off by default. */
    includeDrafts: boolean
    /** Include releases flagged "pre-release" on GitHub. On by default. */
    includePrereleases: boolean
    /** How a channel's newest release is chosen. */
    releaseOrder: ReleaseOrder
    retention: RetentionConfig
    /** Per-channel staged-rollout percentage injected into served update metadata. */
    stagingPercentage: Record<string, number>
    /** max-age (seconds) sent for immutable release artifacts. */
    artifactMaxAgeSeconds: number
    /** Tuning for the asset download pipeline (timeouts, retries, stale-lock backstop). */
    download: DownloadConfig
}

const DEFAULT_CHANNELS: Record<string, string> = {
    stable: '^v\\d+\\.\\d+\\.\\d+$',
    beta: '^v\\d+\\.\\d+\\.\\d+-beta\\.\\d+$',
    dev: '^v\\d+\\.\\d+\\.\\d+-dev\\.\\d+$',
}

const DEFAULT_OS_EXTENSIONS: Record<string, string> = {
    win32: '.exe',
    darwin: '.dmg',
    linux: '.AppImage',
}

function fail(msg: string): never {
    console.error(`[config] ${msg}`)
    process.exit(1)
}

// Channel definitions come from (in order): CHANNELS_FILE (a JSON file), the inline
// CHANNELS env var (JSON), or the built-in semver defaults. A file is recommended —
// it sidesteps the regex-in-env escaping pain.
function loadChannels(): ChannelConfig[] {
    let raw: Record<string, string> = DEFAULT_CHANNELS

    const file = process.env.CHANNELS_FILE
    if (file) {
        try {
            raw = JSON.parse(fs.readFileSync(file, 'utf8'))
        } catch (e) {
            fail(`failed to read CHANNELS_FILE "${file}": ${(e as Error).message}`)
        }
    } else if (process.env.CHANNELS) {
        try {
            raw = JSON.parse(process.env.CHANNELS)
        } catch (e) {
            fail(`failed to parse CHANNELS env as JSON: ${(e as Error).message}`)
        }
    }

    const channels = Object.entries(raw).map(([name, pattern]) => {
        // The channel name becomes both a URL segment and a directory name.
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
            fail(`invalid channel name "${name}": use letters, digits, dot, dash or underscore`)
        }
        if (typeof pattern !== 'string') fail(`channel "${name}" must map to a regex string`)
        try {
            return { name, pattern: new RegExp(pattern) }
        } catch (e) {
            return fail(`invalid regex for channel "${name}": ${(e as Error).message}`)
        }
    })

    if (channels.length === 0) fail('no release channels configured')
    return channels
}

// "main:stable,latest:stable" -> { main: "stable", latest: "stable" }
function loadAliases(channels: ChannelConfig[]): Record<string, string> {
    const out: Record<string, string> = {}
    const spec = process.env.CHANNEL_ALIASES
    if (!spec) return out
    const known = new Set(channels.map(c => c.name))
    for (const pair of spec.split(',')) {
        const [from, to] = pair.split(':').map(s => s.trim())
        if (!from || !to) continue
        if (!known.has(to)) fail(`CHANNEL_ALIASES maps "${from}" to unknown channel "${to}"`)
        out[from] = to
    }
    return out
}

function loadJsonEnv<T>(envName: string, fallback: T): T {
    const raw = process.env[envName]
    if (!raw) return fallback
    try {
        return JSON.parse(raw) as T
    } catch (e) {
        return fail(`failed to parse ${envName} as JSON: ${(e as Error).message}`)
    }
}

function num(envName: string, fallback: number, opts: { min?: number } = {}): number {
    const v = process.env[envName]
    if (v === undefined || v === '') return fallback
    const n = Number(v)
    const min = opts.min ?? 1
    if (!Number.isFinite(n) || n < min) fail(`${envName} must be a number >= ${min}, got "${v}"`)
    return n
}

function int(envName: string, fallback: number, opts: { min?: number } = {}): number {
    const n = num(envName, fallback, opts)
    if (!Number.isInteger(n)) fail(`${envName} must be an integer, got "${process.env[envName]}"`)
    return n
}

function bool(envName: string, fallback: boolean): boolean {
    const v = process.env[envName]
    if (v === undefined || v === '') return fallback
    const normalized = v.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false
    return fail(`${envName} must be a boolean (true/false), got "${v}"`)
}

function loadDownloadConfig(): DownloadConfig {
    const download: DownloadConfig = {
        maxAttempts: int('DOWNLOAD_MAX_ATTEMPTS', 3),
        connectTimeoutMs: num('DOWNLOAD_CONNECT_TIMEOUT_MS', 60 * 1000),
        idleTimeoutMs: num('DOWNLOAD_IDLE_TIMEOUT_MS', 60 * 1000),
        hardTimeoutMs: num('DOWNLOAD_HARD_TIMEOUT_MS', 10 * 60 * 1000),
        retryBackoffMs: num('DOWNLOAD_RETRY_BACKOFF_MS', 1000),
        lockMaxMs: num('DOWNLOAD_LOCK_MAX_MS', 45 * 60 * 1000),
        concurrency: int('DOWNLOAD_CONCURRENCY', 4),
    }

    // Invariant: a download must always release its channel lock before the lock
    // is considered stale, otherwise a slow-but-healthy download and the stale-lock
    // restart could both run at once. Worst case per channel = maxAttempts * hardTimeout.
    if (download.lockMaxMs <= download.maxAttempts * download.hardTimeoutMs) {
        fail(
            `DOWNLOAD_LOCK_MAX_MS (${download.lockMaxMs}) must exceed ` +
            `DOWNLOAD_MAX_ATTEMPTS * DOWNLOAD_HARD_TIMEOUT_MS ` +
            `(${download.maxAttempts} * ${download.hardTimeoutMs} = ${download.maxAttempts * download.hardTimeoutMs})`
        )
    }
    return download
}

function loadStagingPercentage(channels: ChannelConfig[]): Record<string, number> {
    const raw = loadJsonEnv<Record<string, unknown>>('STAGING_PERCENTAGE', {})
    const known = new Set(channels.map(c => c.name))
    const out: Record<string, number> = {}
    for (const [channel, value] of Object.entries(raw)) {
        if (!known.has(channel)) fail(`STAGING_PERCENTAGE names unknown channel "${channel}"`)
        const n = Number(value)
        if (!Number.isFinite(n) || n < 0 || n > 100) {
            fail(`STAGING_PERCENTAGE for "${channel}" must be between 0 and 100, got "${String(value)}"`)
        }
        out[channel] = n
    }
    return out
}

function loadReleaseOrder(): ReleaseOrder {
    const raw = (process.env.RELEASE_ORDER || 'semver').trim().toLowerCase()
    if (raw !== 'semver' && raw !== 'published') {
        fail(`RELEASE_ORDER must be "semver" or "published", got "${raw}"`)
    }
    return raw
}

function buildConfig(): AppConfig {
    setLogLevel(process.env.LOG_LEVEL)

    const repoOwner = process.env.REPO_OWNER
    const repoName = process.env.REPO_NAME
    if (!repoOwner || !repoName) {
        fail('REPO_OWNER and REPO_NAME are required (see .env.example)')
    }

    const channels = loadChannels()

    const cfg: AppConfig = {
        host: process.env.HOST || '0.0.0.0',
        port: int('PORT', 3000),
        githubApiUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
        repoOwner,
        repoName,
        githubToken: process.env.GITHUB_TOKEN || undefined,
        refreshToken: process.env.REFRESH_TOKEN || undefined,
        webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || undefined,
        releasesDir: process.env.RELEASES_DIR || path.join(__dirname, 'releases'),
        channels,
        channelAliases: loadAliases(channels),
        pollIntervalMs: num('POLL_INTERVAL_MS', 60 * 1000),
        releasesCacheTtlMs: num('RELEASES_CACHE_TTL_MS', 60 * 1000, { min: 0 }),
        osExtensions: loadJsonEnv('OS_EXTENSIONS', DEFAULT_OS_EXTENSIONS),
        githubApiTimeoutMs: num('GITHUB_API_TIMEOUT_MS', 30 * 1000),
        blockmapProxyTimeoutMs: num('BLOCKMAP_PROXY_TIMEOUT_MS', 30 * 1000),
        proxyUnknownBlockmaps: bool('PROXY_UNKNOWN_BLOCKMAPS', true),
        includeDrafts: bool('INCLUDE_DRAFTS', false),
        includePrereleases: bool('INCLUDE_PRERELEASES', true),
        releaseOrder: loadReleaseOrder(),
        retention: {
            fullReleases: int('RETAIN_FULL_RELEASES', 3),
            metadataReleases: int('RETAIN_METADATA_RELEASES', 20, { min: 0 }),
        },
        stagingPercentage: loadStagingPercentage(channels),
        artifactMaxAgeSeconds: int('ARTIFACT_MAX_AGE_SECONDS', 31536000, { min: 0 }),
        download: loadDownloadConfig(),
    }

    if (!cfg.githubToken) {
        log.warn('GITHUB_TOKEN is not set: using the unauthenticated GitHub API (60 requests/hour, public repos only)')
    }
    return cfg
}

export const config = buildConfig()
