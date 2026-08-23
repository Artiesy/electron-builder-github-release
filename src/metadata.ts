import path from 'path'
import yaml from 'js-yaml'

/** One entry of the `files:` list in an electron-builder update-info file. */
export interface UpdateInfoFile {
    /** Asset file name, possibly percent-encoded (spaces become %20). */
    url: string
    /** Base64-encoded SHA-512 of the asset. */
    sha512?: string
    size?: number
    /** Present when a .blockmap was generated for this artifact. */
    blockMapSize?: number
}

/**
 * An entry of the `packages:` map written for the Windows `nsis-web` target, keyed by
 * architecture ("x64", "ia32", "arm64"). The web installer is tiny; the real payload is
 * this .7z package, and it is referenced ONLY from here — never from `files:`.
 */
export interface UpdateInfoPackage {
    /** Package file name, or an absolute URL when the package is hosted elsewhere. */
    path: string
    sha512?: string
    size?: number
    blockMapSize?: number
}

export interface UpdateInfo {
    version: string
    files: UpdateInfoFile[]
    /** Legacy single-artifact field; duplicates files[0].url on modern builds. */
    path?: string
    sha512?: string
    releaseDate?: string
    /** nsis-web payload packages, by architecture. */
    packages?: Record<string, UpdateInfoPackage>
    /** Staged-rollout percentage (0-100) honoured by electron-updater. */
    stagingPercentage?: number
}

/** YAML artifacts electron-builder uploads that are NOT update metadata. */
const NOT_UPDATE_INFO = new Set([
    'builder-debug.yml',
    'builder-effective-config.yaml',
    'builder-effective-config.yml',
])

export function isYamlName(name: string): boolean {
    return /\.ya?ml$/i.test(name)
}

/** Whether a file name could be an update-info file (cheap pre-filter before parsing). */
export function couldBeUpdateInfo(name: string): boolean {
    return isYamlName(name) && !NOT_UPDATE_INFO.has(name.toLowerCase())
}

/**
 * Parse an electron-builder update-info file (latest.yml, latest-mac.yml, beta.yml, …).
 *
 * Returns null for YAML that isn't update metadata, so callers can just feed it every
 * .yml asset in a release. We identify update info by shape rather than by name because
 * the file name is the electron-builder "channel" and is freely configurable.
 */
export function parseUpdateInfo(content: string): UpdateInfo | null {
    let doc: unknown
    try {
        doc = yaml.load(content)
    } catch {
        return null
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null

    const obj = doc as Record<string, unknown>
    if (typeof obj.version !== 'string' || obj.version === '') return null

    const files: UpdateInfoFile[] = []
    if (Array.isArray(obj.files)) {
        for (const raw of obj.files) {
            if (!raw || typeof raw !== 'object') continue
            const entry = raw as Record<string, unknown>
            if (typeof entry.url !== 'string' || entry.url === '') continue
            files.push({
                url: entry.url,
                sha512: typeof entry.sha512 === 'string' ? entry.sha512 : undefined,
                size: typeof entry.size === 'number' ? entry.size : undefined,
                blockMapSize: typeof entry.blockMapSize === 'number' ? entry.blockMapSize : undefined,
            })
        }
    }

    const packages: Record<string, UpdateInfoPackage> = {}
    if (obj.packages && typeof obj.packages === 'object' && !Array.isArray(obj.packages)) {
        for (const [arch, raw] of Object.entries(obj.packages as Record<string, unknown>)) {
            if (!raw || typeof raw !== 'object') continue
            const entry = raw as Record<string, unknown>
            if (typeof entry.path !== 'string' || entry.path === '') continue
            packages[arch] = {
                path: entry.path,
                sha512: typeof entry.sha512 === 'string' ? entry.sha512 : undefined,
                size: typeof entry.size === 'number' ? entry.size : undefined,
                blockMapSize: typeof entry.blockMapSize === 'number' ? entry.blockMapSize : undefined,
            }
        }
    }

    const legacyPath = typeof obj.path === 'string' ? obj.path : undefined
    // No artifact references at all -> this is some other YAML (an effective-config
    // dump, a CI file that happens to carry a `version` key), not update metadata.
    if (files.length === 0 && !legacyPath && Object.keys(packages).length === 0) return null

    return {
        version: obj.version,
        files,
        path: legacyPath,
        sha512: typeof obj.sha512 === 'string' ? obj.sha512 : undefined,
        releaseDate: typeof obj.releaseDate === 'string' ? obj.releaseDate : undefined,
        packages: Object.keys(packages).length > 0 ? packages : undefined,
        stagingPercentage: typeof obj.stagingPercentage === 'number' ? obj.stagingPercentage : undefined,
    }
}

export interface ReferencedAsset {
    name: string
    sha512?: string
    size?: number
    /** True when the update info says a .blockmap was generated for this artifact. */
    hasBlockmap: boolean
}

/**
 * The asset files an update-info document points clients at.
 *
 * `url` is percent-encoded and may in principle carry a path, so we decode it and keep
 * only the base name — that is what the client will end up requesting from us.
 */
export function referencedAssets(info: UpdateInfo): ReferencedAsset[] {
    const byName = new Map<string, ReferencedAsset>()

    const add = (rawUrl: string, sha512?: string, size?: number, hasBlockmap = false) => {
        let decoded = rawUrl
        try {
            decoded = decodeURIComponent(rawUrl)
        } catch {
            /* leave a malformed escape sequence as-is */
        }
        const name = path.posix.basename(decoded.replace(/\\/g, '/'))
        if (!name) return
        const existing = byName.get(name)
        if (existing) {
            existing.sha512 ??= sha512
            existing.size ??= size
            existing.hasBlockmap ||= hasBlockmap
            return
        }
        byName.set(name, { name, sha512, size, hasBlockmap })
    }

    for (const f of info.files) {
        add(f.url, f.sha512, f.size, typeof f.blockMapSize === 'number')
    }
    if (info.path) add(info.path, info.sha512)
    for (const pkg of Object.values(info.packages || {})) {
        // An absolute URL means the package lives on some other host; it is not one of
        // our release assets and must not be treated as a missing file.
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pkg.path)) continue
        add(pkg.path, pkg.sha512, pkg.size, typeof pkg.blockMapSize === 'number')
    }

    return [...byName.values()]
}

/**
 * Return `raw` with `stagingPercentage` set, or null if it isn't update metadata.
 *
 * electron-builder only writes this field if you edit the YAML by hand after a build,
 * which is awkward in an automated release pipeline. Injecting it at serve time lets a
 * rollout be widened or rolled back by changing configuration, with the artifacts on
 * GitHub left untouched. Clients that don't understand the field simply ignore it.
 */
export function withStagingPercentage(raw: string, percentage: number): string | null {
    if (!parseUpdateInfo(raw)) return null
    let doc: unknown
    try {
        doc = yaml.load(raw)
    } catch {
        return null
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
    const updated = { ...(doc as Record<string, unknown>), stagingPercentage: percentage }
    return yaml.dump(updated, { lineWidth: -1, noRefs: true })
}
