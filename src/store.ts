import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { log } from './logger'
import { tagToDirName } from './paths'

/** Written as `.release.json` inside every completed release directory. */
export interface ReleaseMarker {
    /** The real GitHub tag; the directory name may be a sanitised form of it. */
    tag: string
    /** Fingerprint of the release's asset set, used to detect re-uploads under one tag. */
    key: string
    /** Version advertised by the release's update metadata, when known. */
    version: string | null
    /** Epoch ms this release was committed to the cache. Drives ordering and retention. */
    syncedAt: number
    assets: string[]
    /** False once retention has stripped this release down to metadata only. */
    full: boolean
}

export interface StoredRelease extends ReleaseMarker {
    /** Absolute path of the release directory. */
    dir: string
}

export interface ChannelStoreOptions {
    /** Directory holding this channel's releases, one subdirectory per release. */
    baseDir: string
    /** How many of the newest releases keep every asset. Minimum 1. */
    retainFull: number
    /** How many further releases are kept stripped down to metadata only. */
    retainMetadata: number
    /** Extensions that survive stripping. Blockmaps are what differential updates need. */
    metadataExtensions?: string[]
}

const MARKER = '.release.json'
const CURRENT = '.current.json'
const STAGING = '.staging'
const TRASH = '.trash'
const DEFAULT_METADATA_EXTENSIONS = ['.yml', '.yaml', '.blockmap']

function isMetadataName(name: string, extensions: string[]): boolean {
    const lower = name.toLowerCase()
    return extensions.some(ext => lower.endsWith(ext))
}

/**
 * On-disk cache of one channel's releases.
 *
 * Layout under `baseDir`:
 *
 *   <tag>/            a complete, verified release plus its .release.json marker
 *   .current.json     which tag is currently advertised as latest
 *   .staging/         in-progress downloads; never reachable over HTTP
 *   .trash/           directories awaiting deletion (Windows can hold open handles)
 *
 * Everything internal is a dotfile, and the HTTP layer rejects request paths starting
 * with a dot, so no bookkeeping file can be fetched by a client.
 *
 * Keeping past releases is not just for rollback: electron-updater's differential
 * downloader asks this server for the *old* version's .blockmap, so a mirror that only
 * ever holds the newest build forces every user into a full download (or an upstream
 * round-trip to GitHub) on every update.
 */
export class ChannelStore {
    private readonly baseDir: string
    private readonly retainFull: number
    private readonly retainMetadata: number
    private readonly metadataExtensions: string[]
    private releases: StoredRelease[] = []
    private currentTag: string | null = null

    constructor(public readonly channel: string, options: ChannelStoreOptions) {
        this.baseDir = options.baseDir
        this.retainFull = Math.max(1, options.retainFull)
        this.retainMetadata = Math.max(0, options.retainMetadata)
        this.metadataExtensions = options.metadataExtensions ?? DEFAULT_METADATA_EXTENSIONS
    }

    /** Scan the cache directory and rebuild in-memory state. Safe to call repeatedly. */
    load(): void {
        fs.mkdirSync(this.baseDir, { recursive: true })
        // Anything left in staging is an interrupted download: incomplete by definition.
        this.removeDir(path.join(this.baseDir, STAGING))
        this.sweepTrash()
        this.adoptLooseFiles()

        const found: StoredRelease[] = []
        for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            const dir = path.join(this.baseDir, entry.name)
            const marker = this.readMarker(dir)
            if (!marker) {
                // A directory with no marker was never committed — a crash mid-commit.
                log.warn(`[${this.channel}] discarding unmarked release directory ${entry.name}`)
                this.removeDir(dir)
                continue
            }
            found.push({ ...marker, dir })
        }

        found.sort((a, b) => b.syncedAt - a.syncedAt)
        this.releases = found

        const pointed = this.readCurrentPointer()
        this.currentTag = pointed && found.some(r => r.tag === pointed) ? pointed : found[0]?.tag ?? null
        // Retention limits may have been lowered since the last run.
        this.prune()
    }

    get current(): StoredRelease | null {
        if (!this.currentTag) return null
        return this.releases.find(r => r.tag === this.currentTag) ?? null
    }

    /** All cached releases, newest first. */
    list(): StoredRelease[] {
        return [...this.releases]
    }

    find(tag: string): StoredRelease | null {
        return this.releases.find(r => r.tag === tag) ?? null
    }

    /**
     * Locate a file: the current release first, then history newest-first.
     *
     * The history fallback is what lets an old `<installer>.blockmap` — which a client
     * updating from an older build asks for by name — resolve locally instead of 404ing
     * or costing an upstream fetch.
     */
    resolve(fileName: string): string | null {
        const cur = this.current
        if (cur) {
            const hit = this.fileIn(cur, fileName)
            if (hit) return hit
        }
        for (const release of this.releases) {
            if (cur && release.tag === cur.tag) continue
            const hit = this.fileIn(release, fileName)
            if (hit) return hit
        }
        return null
    }

    /** Locate a file inside one specific release, for version-pinned requests. */
    resolveIn(tag: string, fileName: string): string | null {
        const release = this.find(tag)
        return release ? this.fileIn(release, fileName) : null
    }

    private fileIn(release: StoredRelease, fileName: string): string | null {
        const candidate = path.join(release.dir, fileName)
        try {
            return fs.statSync(candidate).isFile() ? candidate : null
        } catch {
            return null
        }
    }

    /** Create (and clear) a private directory to download a release into. */
    beginStaging(tag: string): string {
        const dir = path.join(this.baseDir, STAGING, tagToDirName(tag))
        this.removeDir(dir)
        fs.mkdirSync(dir, { recursive: true })
        return dir
    }

    abortStaging(dir: string): void {
        this.removeDir(dir)
    }

    /**
     * Publish a fully downloaded and verified release.
     *
     * The staging directory is renamed into place — a single atomic filesystem
     * operation — and only then does `current` move. Until this call returns, requests
     * keep being served from the previous release, so a client never observes a
     * half-populated directory.
     */
    commit(input: { tag: string; key: string; version: string | null; stagingDir: string }): StoredRelease {
        const dir = path.join(this.baseDir, tagToDirName(input.tag))

        // Re-syncing a tag whose assets changed: move the old copy aside rather than
        // deleting it in place, so an in-flight download holding a file handle (Windows)
        // cannot fail the swap.
        if (fs.existsSync(dir)) this.removeDir(dir)

        fs.renameSync(input.stagingDir, dir)

        const assets = fs.readdirSync(dir).filter(name => !name.startsWith('.'))
        const marker: ReleaseMarker = {
            tag: input.tag,
            key: input.key,
            version: input.version,
            syncedAt: Date.now(),
            assets,
            full: true,
        }
        this.writeMarker(dir, marker)

        const release: StoredRelease = { ...marker, dir }
        this.releases = [release, ...this.releases.filter(r => r.tag !== input.tag)]
        this.releases.sort((a, b) => b.syncedAt - a.syncedAt)
        this.currentTag = input.tag
        this.writeCurrentPointer(input.tag)

        this.prune()
        return release
    }

    /**
     * Enforce retention: the newest `retainFull` releases keep every asset, the next
     * `retainMetadata` are stripped to update metadata and blockmaps (kilobytes, and
     * enough to keep serving differential updates to clients on those versions), and
     * anything older is deleted. The current release is never touched.
     */
    prune(): void {
        const survivors: StoredRelease[] = []

        this.releases.forEach((release, index) => {
            if (release.tag === this.currentTag || index < this.retainFull) {
                survivors.push(release)
                return
            }
            if (index < this.retainFull + this.retainMetadata) {
                survivors.push(release.full ? this.stripToMetadata(release) : release)
                return
            }
            log.info(`[${this.channel}] retention: dropping ${release.tag}`)
            this.removeDir(release.dir)
        })

        this.releases = survivors
        this.sweepTrash()
    }

    private stripToMetadata(release: StoredRelease): StoredRelease {
        const kept: string[] = []
        for (const name of fs.readdirSync(release.dir)) {
            if (name.startsWith('.')) continue
            if (isMetadataName(name, this.metadataExtensions)) {
                kept.push(name)
                continue
            }
            try {
                fs.unlinkSync(path.join(release.dir, name))
            } catch (e) {
                // Busy file: keep it listed and retry on the next prune.
                log.warn(`[${this.channel}] could not strip ${name} from ${release.tag}: ${(e as Error).message}`)
                kept.push(name)
            }
        }
        log.info(`[${this.channel}] retention: ${release.tag} stripped to metadata (${kept.length} files)`)
        const updated: StoredRelease = { ...release, assets: kept, full: false }
        this.writeMarker(release.dir, updated)
        return updated
    }

    /**
     * Migrate a cache written by an older layout that stored a channel's files directly
     * in the channel directory, so an upgrade keeps serving immediately instead of
     * answering 404 until the first sync completes.
     */
    private adoptLooseFiles(): void {
        const loose = fs
            .readdirSync(this.baseDir, { withFileTypes: true })
            .filter(e => e.isFile() && !e.name.startsWith('.'))
            .map(e => e.name)
        if (loose.length === 0) return

        let dirName = 'imported'
        let n = 1
        while (fs.existsSync(path.join(this.baseDir, dirName))) dirName = `imported-${++n}`
        const dir = path.join(this.baseDir, dirName)
        fs.mkdirSync(dir, { recursive: true })

        let newest = 0
        for (const name of loose) {
            const from = path.join(this.baseDir, name)
            newest = Math.max(newest, fs.statSync(from).mtimeMs)
            fs.renameSync(from, path.join(dir, name))
        }

        // No tag is recoverable from a bare directory of files, so it gets a synthetic
        // one. The next sync commits the real release and this becomes plain history.
        this.writeMarker(dir, {
            tag: dirName,
            key: '',
            version: null,
            syncedAt: newest || Date.now(),
            assets: loose,
            full: true,
        })
        log.info(`[${this.channel}] adopted ${loose.length} files from the legacy cache layout as "${dirName}"`)
    }

    private readMarker(dir: string): ReleaseMarker | null {
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')) as ReleaseMarker
            if (!parsed || typeof parsed.tag !== 'string' || typeof parsed.syncedAt !== 'number') return null
            return {
                tag: parsed.tag,
                key: typeof parsed.key === 'string' ? parsed.key : '',
                version: typeof parsed.version === 'string' ? parsed.version : null,
                syncedAt: parsed.syncedAt,
                assets: Array.isArray(parsed.assets) ? parsed.assets : [],
                full: parsed.full !== false,
            }
        } catch {
            return null
        }
    }

    private writeMarker(dir: string, marker: ReleaseMarker): void {
        const target = path.join(dir, MARKER)
        const tmp = target + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify(marker, null, 2))
        fs.renameSync(tmp, target)
    }

    private readCurrentPointer(): string | null {
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(this.baseDir, CURRENT), 'utf8')) as { tag?: unknown }
            return typeof parsed.tag === 'string' ? parsed.tag : null
        } catch {
            return null
        }
    }

    private writeCurrentPointer(tag: string): void {
        const target = path.join(this.baseDir, CURRENT)
        const tmp = target + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify({ tag }, null, 2))
        fs.renameSync(tmp, target)
    }

    /**
     * Delete a directory, falling back to moving it into `.trash` when the filesystem
     * refuses — on Windows a response still streaming out of a release directory holds
     * an open handle, and a failed delete must never abort a swap.
     */
    private removeDir(dir: string): void {
        if (!fs.existsSync(dir)) return
        try {
            fs.rmSync(dir, { recursive: true, force: true })
            return
        } catch {
            /* fall through to the trash strategy */
        }
        try {
            const trash = path.join(this.baseDir, TRASH)
            fs.mkdirSync(trash, { recursive: true })
            const parked = path.join(trash, crypto.randomBytes(8).toString('hex'))
            fs.renameSync(dir, parked)
            fs.rmSync(parked, { recursive: true, force: true })
        } catch (e) {
            log.warn(`[${this.channel}] could not remove ${dir}: ${(e as Error).message}; will retry later`)
        }
    }

    /** Best-effort second attempt at deleting whatever was parked in `.trash`. */
    private sweepTrash(): void {
        const trash = path.join(this.baseDir, TRASH)
        if (!fs.existsSync(trash)) return
        for (const name of fs.readdirSync(trash)) {
            try {
                fs.rmSync(path.join(trash, name), { recursive: true, force: true })
            } catch {
                /* still busy; try again next time */
            }
        }
    }
}
