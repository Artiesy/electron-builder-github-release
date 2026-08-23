import axios, { AxiosInstance } from 'axios'
import { config } from './config'
import { log } from './logger'

export interface GithubAsset {
    name: string
    /** API URL (…/releases/assets/:id) — needs Accept: application/octet-stream to fetch bytes. */
    url: string
    size: number
}

export interface GithubRelease {
    tag_name: string
    draft: boolean
    prerelease: boolean
    published_at: string | null
    created_at: string | null
    assets: GithubAsset[]
}

// GitHub caps per_page at 100 regardless of what you ask for.
const PER_PAGE = 100
// Deep lookups (an unknown blockmap) may walk past the first page. Bounded so a miss
// cannot turn into an unbounded crawl of a repo with thousands of releases.
const MAX_DEEP_PAGES = 3

// The token is optional: public repos work unauthenticated, at a lower rate limit.
function apiHeaders(): Record<string, string> {
    const h: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
    }
    if (config.githubToken) h.Authorization = `Bearer ${config.githubToken}`
    return h
}

/** Headers for downloading raw asset bytes from an asset's API URL. */
export function assetHeaders(): Record<string, string> {
    const h: Record<string, string> = { Accept: 'application/octet-stream' }
    if (config.githubToken) h.Authorization = `Bearer ${config.githubToken}`
    return h
}

const githubApi: AxiosInstance = axios.create({
    baseURL: `${config.githubApiUrl}/repos/${config.repoOwner}/${config.repoName}`,
    headers: apiHeaders(),
    timeout: config.githubApiTimeoutMs,
})

async function fetchPage(page: number): Promise<GithubRelease[]> {
    const response = await githubApi.get<GithubRelease[]>('/releases', {
        params: { per_page: PER_PAGE, page },
    })
    const remaining = response.headers['x-ratelimit-remaining']
    if (remaining !== undefined && Number(remaining) < 10) {
        log.warn(`GitHub API rate limit is nearly exhausted (${remaining} requests left)`)
    }
    return Array.isArray(response.data) ? response.data : []
}

// Releases-list cache: shared by the blockmap proxy and the sync loop so we don't
// hammer the GitHub API once per channel every poll interval. Only the first page is
// polled — GitHub returns releases newest-first, so a channel's latest is always here,
// and keeping it to one request keeps the unauthenticated 60/hour budget viable.
let releasesCache: { releases: GithubRelease[]; ts: number } | null = null

export async function getReleasesCached(force = false): Promise<GithubRelease[]> {
    if (!force && releasesCache && Date.now() - releasesCache.ts < config.releasesCacheTtlMs) {
        return releasesCache.releases
    }
    const releases = await fetchPage(1)
    releasesCache = { releases, ts: Date.now() }
    return releases
}

export function clearReleasesCache(): void {
    releasesCache = null
}

function assetIn(releases: GithubRelease[], name: string): GithubAsset | null {
    for (const release of releases) {
        const asset = (release.assets || []).find(a => a.name === name)
        if (asset) return asset
    }
    return null
}

/**
 * Find an asset by file name anywhere in the repo's releases.
 *
 * Used by the blockmap fallback, which asks for artifacts belonging to versions this
 * mirror no longer caches. The first page covers the recent past; older releases are
 * only paged in on a miss, so the common case still costs zero extra API calls.
 */
export async function findAssetByName(name: string): Promise<GithubAsset | null> {
    const hit = assetIn(await getReleasesCached(), name)
    if (hit) return hit

    for (let page = 2; page <= MAX_DEEP_PAGES; page++) {
        const releases = await fetchPage(page)
        if (releases.length === 0) return null
        const deep = assetIn(releases, name)
        if (deep) return deep
        if (releases.length < PER_PAGE) return null
    }
    return null
}
