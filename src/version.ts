export interface Semver {
    major: number
    minor: number
    patch: number
    /** Dot-separated pre-release identifiers, empty for a final release. */
    prerelease: string[]
}

// Optional non-numeric prefix ("v", "release-", "app-v") then major.minor.patch,
// then an optional -prerelease and an ignored +build.
const SEMVER = /^[^0-9]*?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(tag: string): Semver | null {
    const m = SEMVER.exec(tag.trim())
    if (!m) return null
    return {
        major: Number(m[1]),
        minor: Number(m[2]),
        patch: Number(m[3]),
        prerelease: m[4] ? m[4].split('.') : [],
    }
}

const NUMERIC = /^\d+$/

// Pre-release precedence per semver.org §11: numeric identifiers compare numerically,
// alphanumeric ones lexically in ASCII order, numeric sorts below alphanumeric, and a
// longer identifier list wins when every shared identifier is equal.
function comparePrerelease(a: string[], b: string[]): number {
    if (a.length === 0 && b.length === 0) return 0
    // A version WITH a pre-release is lower than the same version without one.
    if (a.length === 0) return 1
    if (b.length === 0) return -1

    const len = Math.min(a.length, b.length)
    for (let i = 0; i < len; i++) {
        const x = a[i]
        const y = b[i]
        if (x === y) continue
        const xn = NUMERIC.test(x)
        const yn = NUMERIC.test(y)
        if (xn && yn) return Number(x) - Number(y)
        if (xn) return -1
        if (yn) return 1
        return x < y ? -1 : 1
    }
    return a.length - b.length
}

/** Standard semver ordering: negative if `a` is older than `b`. */
export function compareSemver(a: Semver, b: Semver): number {
    if (a.major !== b.major) return a.major - b.major
    if (a.minor !== b.minor) return a.minor - b.minor
    if (a.patch !== b.patch) return a.patch - b.patch
    return comparePrerelease(a.prerelease, b.prerelease)
}

export type ReleaseOrder = 'semver' | 'published'

export interface OrderableRelease {
    tag_name: string
    published_at?: string | null
    created_at?: string | null
}

function publishedAt(r: OrderableRelease): number {
    const t = Date.parse(r.published_at || r.created_at || '')
    return Number.isFinite(t) ? t : 0
}

/**
 * Sort releases newest-first.
 *
 * `semver` (the default) exists because publish order is not release order: cutting a
 * v1.1.9 hotfix after v1.2.0 is already out would, under date ordering, advertise 1.1.9
 * as "latest" and hand every user on 1.2.0 a downgrade. Tags that don't parse as semver
 * (nightly-2026-01-01 and friends) fall back to the publish date, as do exact ties.
 */
export function sortReleases<T extends OrderableRelease>(releases: T[], order: ReleaseOrder): T[] {
    return [...releases].sort((a, b) => {
        if (order === 'semver') {
            const sa = parseSemver(a.tag_name)
            const sb = parseSemver(b.tag_name)
            if (sa && sb) {
                const cmp = compareSemver(sb, sa)
                if (cmp !== 0) return cmp
            }
        }
        return publishedAt(b) - publishedAt(a)
    })
}
