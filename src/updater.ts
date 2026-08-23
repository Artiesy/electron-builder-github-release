import axios from 'axios'
import path from 'path'
import fs from 'fs'
import type { Socket } from 'net'
import { pipeline } from 'stream/promises'
import { config } from './config'
import { log } from './logger'
import { assetHeaders, getReleasesCached, GithubAsset, GithubRelease } from './github'
import { ChannelStore, StoredRelease } from './store'
import { couldBeUpdateInfo, parseUpdateInfo, referencedAssets } from './metadata'
import { verifyReleaseDir } from './verify'
import { sortReleases } from './version'

interface ChannelState {
    /** Start time (ms) of an in-flight sync, or 0 when idle. The overlap lock. */
    lockedSince: number
    /** Epoch ms of the last poll that reached GitHub. */
    lastCheckAt: number | null
    /** Epoch ms of the last release that went live. */
    lastSyncAt: number | null
    /** Last sync error for this channel, cleared on the next success. */
    lastError: string | null
    /** Why the newest upstream release is not live yet (incomplete upload, failed check). */
    pending: string | null
    /** Asset-set fingerprint of the release currently being retried, if any. */
    failedKey: string | null
    failedAttempts: number
    /** Epoch ms before which we do not retry `failedKey` again. */
    retryAfter: number
    /** Set by /refresh?force=1: re-download the newest release even if it is already live. */
    forceOnce: boolean
}

const stores = new Map<string, ChannelStore>()
const states = new Map<string, ChannelState>()

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Repeated failures on one release back off from one poll interval up to this ceiling. */
const MAX_RETRY_BACKOFF_MS = 30 * 60 * 1000

export function initStores(): void {
    fs.mkdirSync(config.releasesDir, { recursive: true })

    for (const channel of config.channels) {
        // Leftovers from the two-slot layout used before releases became tag-keyed.
        for (const suffix of ['.a', '.b', '.new', '.old']) {
            fs.rmSync(path.join(config.releasesDir, channel.name + suffix), { recursive: true, force: true })
        }

        const store = new ChannelStore(channel.name, {
            baseDir: path.join(config.releasesDir, channel.name),
            retainFull: config.retention.fullReleases,
            retainMetadata: config.retention.metadataReleases,
        })
        store.load()
        stores.set(channel.name, store)
        states.set(channel.name, {
            lockedSince: 0,
            lastCheckAt: null,
            lastSyncAt: null,
            lastError: null,
            pending: null,
            failedKey: null,
            failedAttempts: 0,
            retryAfter: 0,
            forceOnce: false,
        })

        const current = store.current
        log.info(
            current
                ? `[${channel.name}] serving cached release ${current.tag} (${current.assets.length} files), ${store.list().length} in history`
                : `[${channel.name}] cache is empty, waiting for the first sync`
        )
    }
}

export function getStore(channelName: string): ChannelStore | null {
    return stores.get(channelName) ?? null
}

/**
 * Clear the retry backoff so the next sync tries again immediately.
 *
 * With `force`, the next sync also re-downloads and re-verifies the release that is
 * already live — the repair path for a cache someone has tampered with on disk.
 */
export function resetSyncState(force = false): void {
    for (const state of states.values()) {
        state.failedKey = null
        state.failedAttempts = 0
        state.retryAfter = 0
        state.forceOnce = force
    }
}

export interface ChannelStatus {
    name: string
    ready: boolean
    tag: string | null
    version: string | null
    assetCount: number
    lastCheckAt: number | null
    lastSyncAt: number | null
    lastError: string | null
    pending: string | null
    syncing: boolean
    releases: Array<{ tag: string; version: string | null; syncedAt: number; full: boolean; assetCount: number }>
}

export function getStatus(): ChannelStatus[] {
    return config.channels.map(channel => {
        const store = stores.get(channel.name)
        const state = states.get(channel.name)
        const current = store?.current ?? null
        return {
            name: channel.name,
            ready: current !== null && current.assets.length > 0,
            tag: current?.tag ?? null,
            version: current?.version ?? null,
            assetCount: current?.assets.length ?? 0,
            lastCheckAt: state?.lastCheckAt ?? null,
            lastSyncAt: state?.lastSyncAt ?? current?.syncedAt ?? null,
            lastError: state?.lastError ?? null,
            pending: state?.pending ?? null,
            syncing: (state?.lockedSince ?? 0) > 0,
            releases: (store?.list() ?? []).map(r => ({
                tag: r.tag,
                version: r.version,
                syncedAt: r.syncedAt,
                full: r.full,
                assetCount: r.assets.length,
            })),
        }
    })
}

/**
 * Fingerprint a release's asset set.
 *
 * "Is this channel up to date?" is keyed on this rather than on the tag alone, because
 * electron-builder creates the release first and uploads artifacts afterwards: the same
 * tag legitimately shows up with a growing asset list. Keying on the tag would freeze
 * the channel on whatever partial state the first poll happened to observe.
 */
function fingerprint(release: GithubRelease): string {
    const assets = (release.assets || [])
        .map(a => `${a.name}:${a.size}`)
        .sort()
    return `${release.tag_name}|${assets.length}|${assets.join('|')}`
}

/**
 * Download one asset from GitHub.
 *
 * Written to a temp `*.part` and renamed only on success — an aborted stream would
 * otherwise leave a truncated file that then gets served with the wrong sha512.
 */
async function downloadAsset(assetUrl: string, localPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(localPath), { recursive: true })

    const tmpPath = localPath + '.part'
    const { maxAttempts, connectTimeoutMs, idleTimeoutMs, hardTimeoutMs, retryBackoffMs } = config.download
    let lastErr: unknown

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = new AbortController()
        // Absolute ceiling per attempt — the safety net for a stream that somehow has no
        // socket (proxy/HTTP2) for the idle timeout to latch onto. config enforces
        // lockMaxMs > maxAttempts * hardTimeoutMs, so a download always releases the
        // channel lock before the stale-lock backstop could fire alongside it.
        const hardTimer = setTimeout(() => controller.abort(), hardTimeoutMs)
        try {
            const response = await axios.get(assetUrl, {
                headers: assetHeaders(),
                responseType: 'stream',
                timeout: connectTimeoutMs,
                signal: controller.signal,
            })
            // Idle timeout on the response BODY. For responseType:'stream' axios resolves
            // as soon as headers arrive and its own `timeout` becomes a no-op after that,
            // so a socket stuck mid-body (no data, no error, no FIN) would make pipeline
            // hang forever — holding the channel lock and wedging auto-update until the
            // process restarts. Abort such a download ourselves.
            const socket: Socket | undefined = response.data.socket
            const onIdle = (): void => controller.abort()
            if (socket) {
                socket.setTimeout(idleTimeoutMs)
                socket.once('timeout', onIdle)
            }
            try {
                await pipeline(response.data, fs.createWriteStream(tmpPath))
            } finally {
                // Keep-alive hands the same socket to the next asset, and a 'once'
                // listener that never fires is never removed: without this the listeners
                // pile up on one socket until Node warns about a leak.
                if (socket) {
                    socket.removeListener('timeout', onIdle)
                    socket.setTimeout(0)
                }
            }
            fs.renameSync(tmpPath, localPath)
            return
        } catch (e) {
            lastErr = e
            try {
                fs.unlinkSync(tmpPath)
            } catch {
                /* nothing to clean up */
            }
            if (attempt < maxAttempts) {
                const backoff = retryBackoffMs * Math.pow(2, attempt - 1)
                log.warn(`downloadAsset ${path.basename(localPath)} attempt ${attempt} failed, retry in ${backoff}ms`)
                await sleep(backoff)
            }
        } finally {
            clearTimeout(hardTimer)
        }
    }
    throw lastErr
}

/** Run `worker` over `items` with a bounded number of concurrent downloads. */
async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let next = 0
    let aborted = false
    const runner = async (): Promise<void> => {
        while (!aborted) {
            const index = next++
            if (index >= items.length) return
            try {
                await worker(items[index])
            } catch (e) {
                aborted = true
                throw e
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner))
}

async function downloadAssets(assets: GithubAsset[], targetDir: string): Promise<void> {
    await pool(assets, config.download.concurrency, async asset => {
        await downloadAsset(asset.url, path.join(targetDir, asset.name))
    })
}

/**
 * Cheap pre-flight completeness check.
 *
 * The update metadata is a few kilobytes, so we fetch it first and confirm that every
 * artifact it points at is actually present in the release before spending hundreds of
 * megabytes on the payload. This is what turns "electron-builder is still uploading" from
 * a wasted full download (once per poll, forever) into a few kilobytes and a retry.
 */
async function checkMetadata(
    release: GithubRelease,
    stagingDir: string
): Promise<{ ok: true; version: string | null } | { ok: false; reason: string }> {
    const metadataAssets = release.assets.filter(a => couldBeUpdateInfo(a.name))
    if (metadataAssets.length === 0) {
        return { ok: false, reason: `no update metadata (latest*.yml) among ${release.assets.length} assets yet` }
    }

    await downloadAssets(metadataAssets, stagingDir)

    const assetNames = new Set(release.assets.map(a => a.name))
    const missing: string[] = []
    let version: string | null = null
    let parsed = 0

    for (const asset of metadataAssets) {
        const info = parseUpdateInfo(fs.readFileSync(path.join(stagingDir, asset.name), 'utf8'))
        if (!info) continue
        parsed++
        version ??= info.version
        for (const referenced of referencedAssets(info)) {
            if (!assetNames.has(referenced.name)) missing.push(`${asset.name} -> ${referenced.name}`)
        }
    }

    if (parsed === 0) {
        return { ok: false, reason: `no parsable update metadata among ${metadataAssets.length} .yml assets yet` }
    }
    if (missing.length > 0) {
        return { ok: false, reason: `release is still incomplete, missing: ${missing.join(', ')}` }
    }
    return { ok: true, version }
}

function noteFailure(state: ChannelState, key: string, reason: string): void {
    if (state.failedKey === key) {
        state.failedAttempts++
    } else {
        state.failedKey = key
        state.failedAttempts = 1
    }
    // Back off geometrically from one poll interval, so a release that stays broken does
    // not cost a full re-download every minute, while a fixed one is picked up quickly.
    const backoff = Math.min(config.pollIntervalMs * Math.pow(2, state.failedAttempts - 1), MAX_RETRY_BACKOFF_MS)
    state.retryAfter = Date.now() + backoff
    state.pending = reason
    log.warn(reason)
}

async function syncChannel(channelName: string): Promise<void> {
    const store = stores.get(channelName)
    const state = states.get(channelName)
    if (!store || !state) return

    // Guard against overlapping poll ticks. The START timestamp is stored rather than a
    // boolean: if a sync somehow hangs past DOWNLOAD_LOCK_MAX_MS the lock is treated as
    // stale and the next tick restarts it, so no channel can wedge until a manual restart.
    if (state.lockedSince && Date.now() - state.lockedSince < config.download.lockMaxMs) {
        log.debug(`[${channelName}] sync already in progress, skipping this tick`)
        return
    }
    if (state.lockedSince) {
        const stuckFor = Math.round((Date.now() - state.lockedSince) / 1000)
        log.warn(`[${channelName}] previous sync stuck for ${stuckFor}s, forcing a restart`)
    }
    state.lockedSince = Date.now()

    let stagingDir: string | null = null
    try {
        const releases = await getReleasesCached()
        state.lastCheckAt = Date.now()

        const candidates = releases.filter(r => {
            const channel = config.channels.find(c => c.name === channelName)
            if (!channel || !channel.pattern.test(r.tag_name)) return false
            // A draft is a release electron-builder is still assembling: its tag may yet
            // change and its assets are by definition not published.
            if (r.draft && !config.includeDrafts) return false
            if (r.prerelease && !config.includePrereleases) return false
            return true
        })

        const latest = sortReleases(candidates, config.releaseOrder)[0]
        if (!latest) {
            state.pending = 'no GitHub release matches this channel'
            log.debug(`[${channelName}] none of the ${releases.length} releases match this channel's tag pattern`)
            return
        }

        const key = fingerprint(latest)
        const current = store.current
        if (current && current.key === key && !state.forceOnce) {
            state.pending = null
            state.failedKey = null
            state.failedAttempts = 0
            return
        }

        if (state.failedKey === key && Date.now() < state.retryAfter) {
            log.debug(`[${channelName}] ${latest.tag_name} failed ${state.failedAttempts}x, retrying later`)
            return
        }

        if (!latest.assets || latest.assets.length === 0) {
            noteFailure(state, key, `[${channelName}] ${latest.tag_name} has no assets yet, will retry`)
            return
        }

        log.info(`[${channelName}] ${latest.tag_name} (${latest.assets.length} assets) differs from cached ${current?.tag ?? 'nothing'}`)

        stagingDir = store.beginStaging(latest.tag_name)

        const metadata = await checkMetadata(latest, stagingDir)
        if (!metadata.ok) {
            noteFailure(state, key, `[${channelName}] ${latest.tag_name}: ${metadata.reason}`)
            return
        }

        const payload = latest.assets.filter(a => !couldBeUpdateInfo(a.name))
        await downloadAssets(payload, stagingDir)

        // Final gate: every artifact the metadata advertises exists with the declared size
        // and SHA-512. A release only becomes visible to clients once this passes, so a
        // partially uploaded or corrupted build can never replace a working one.
        const verification = await verifyReleaseDir(stagingDir)
        for (const warning of verification.warnings) {
            log.warn(`[${channelName}] ${latest.tag_name}: ${warning}`)
        }
        if (!verification.ok) {
            noteFailure(state, key, `[${channelName}] ${latest.tag_name} failed verification: ${verification.problems.join('; ')}`)
            return
        }

        const release: StoredRelease = store.commit({
            tag: latest.tag_name,
            key,
            version: verification.versions[0] ?? metadata.version,
            stagingDir,
        })
        stagingDir = null

        state.lastSyncAt = release.syncedAt
        state.lastError = null
        state.pending = null
        state.failedKey = null
        state.failedAttempts = 0
        state.retryAfter = 0
        log.info(
            `[${channelName}] now serving ${release.tag} (version ${release.version ?? 'unknown'}, ${release.assets.length} files); history: ${store.list().map(r => r.tag).join(', ')}`
        )
    } catch (e) {
        const message = (e as Error).message || String(e)
        state.lastError = message
        log.error(`[${channelName}] sync failed: ${message}`)
    } finally {
        // Nothing half-downloaded survives; the previous release kept serving throughout.
        if (stagingDir) store.abortStaging(stagingDir)
        state.forceOnce = false
        state.lockedSince = 0
    }
}

export async function syncAll(): Promise<void> {
    await Promise.all(config.channels.map(channel => syncChannel(channel.name)))
}
