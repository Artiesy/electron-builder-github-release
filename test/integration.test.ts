import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import type { AddressInfo } from 'net'
import type { Express } from 'express'

/**
 * End-to-end test against a stand-in GitHub API.
 *
 * The scenario it reproduces is the one that motivated this project: electron-builder
 * creates the release and uploads its artifacts one at a time, so for a minute or two
 * GitHub advertises a version whose installer does not exist yet. A mirror that trusts
 * the release list publishes that version and answers "File not found" for the download.
 */

interface FakeAsset {
    name: string
    body: Buffer
}

interface FakeRelease {
    tag: string
    draft?: boolean
    prerelease?: boolean
    publishedAt: string
    assets: FakeAsset[]
}

const sha512 = (body: Buffer): string => crypto.createHash('sha512').update(body).digest('base64')

function latestYml(version: string, artifact: Buffer, artifactName: string): Buffer {
    return Buffer.from(
        `version: ${version}\n` +
            `files:\n` +
            `  - url: ${artifactName}\n` +
            `    sha512: ${sha512(artifact)}\n` +
            `    size: ${artifact.length}\n` +
            `path: ${artifactName}\n` +
            `sha512: ${sha512(artifact)}\n`
    )
}

/** Build the artifacts of a release: installer, its blockmap, and latest.yml. */
function buildRelease(version: string): { installer: FakeAsset; blockmap: FakeAsset; metadata: FakeAsset } {
    const installer: FakeAsset = {
        name: `app-${version}-setup.exe`,
        body: Buffer.from(`installer payload for ${version}`.repeat(8)),
    }
    return {
        installer,
        blockmap: { name: `${installer.name}.blockmap`, body: Buffer.from(`blockmap ${version}`) },
        metadata: { name: 'latest.yml', body: latestYml(version, installer.body, installer.name) },
    }
}

let upstream: http.Server
let upstreamOrigin = ''
let releases: FakeRelease[] = []

let app: Express
let server: http.Server
let origin = ''
let cacheDir = ''
let syncAll: () => Promise<void>
let getStatus: () => Array<{ name: string; tag: string | null; pending: string | null; ready: boolean }>

function startUpstream(): Promise<void> {
    upstream = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')

        if (url.pathname === '/repos/acme/app/releases') {
            const page = Number(url.searchParams.get('page') || '1')
            const body =
                page > 1
                    ? []
                    : releases.map(r => ({
                          tag_name: r.tag,
                          draft: r.draft === true,
                          prerelease: r.prerelease === true,
                          published_at: r.publishedAt,
                          created_at: r.publishedAt,
                          assets: r.assets.map(a => ({
                              name: a.name,
                              size: a.body.length,
                              url: `${upstreamOrigin}/assets/${encodeURIComponent(r.tag)}/${encodeURIComponent(a.name)}`,
                          })),
                      }))
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify(body))
            return
        }

        const match = /^\/assets\/([^/]+)\/([^/]+)$/.exec(url.pathname)
        if (match) {
            const release = releases.find(r => r.tag === decodeURIComponent(match[1]))
            const asset = release?.assets.find(a => a.name === decodeURIComponent(match[2]))
            if (!asset) {
                res.statusCode = 404
                res.end('no such asset')
                return
            }
            res.setHeader('Content-Type', 'application/octet-stream')
            res.setHeader('Content-Length', String(asset.body.length))
            res.end(asset.body)
            return
        }

        res.statusCode = 404
        res.end('not found')
    })
    return new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
}

before(async () => {
    await startUpstream()
    upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebgr-e2e-'))
    Object.assign(process.env, {
        REPO_OWNER: 'acme',
        REPO_NAME: 'app',
        GITHUB_API_URL: upstreamOrigin,
        RELEASES_DIR: cacheDir,
        CHANNELS: JSON.stringify({ stable: '^v\\d+\\.\\d+\\.\\d+$' }),
        CHANNEL_ALIASES: 'main:stable',
        REFRESH_TOKEN: 'refresh-secret',
        // Keep the retry backoff (a multiple of the poll interval) short enough for a test.
        POLL_INTERVAL_MS: '50',
        RELEASES_CACHE_TTL_MS: '0',
        RETAIN_FULL_RELEASES: '1',
        RETAIN_METADATA_RELEASES: '2',
        DOWNLOAD_MAX_ATTEMPTS: '1',
        DOWNLOAD_HARD_TIMEOUT_MS: '5000',
        DOWNLOAD_LOCK_MAX_MS: '60000',
        LOG_LEVEL: 'silent',
    })

    // Imported only now: these modules read the environment at load time.
    const updater = await import('../src/updater.js')
    const routes = await import('../src/routes.js')
    syncAll = updater.syncAll
    getStatus = updater.getStatus as typeof getStatus
    updater.initStores()

    app = routes.createApp()
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
    // fetch() keeps its sockets alive, so close() alone would wait for them forever.
    for (const s of [server, upstream]) {
        s.closeAllConnections()
        await new Promise<void>(resolve => s.close(() => resolve()))
    }
    fs.rmSync(cacheDir, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const v1 = buildRelease('1.0.0')
const v2 = buildRelease('1.1.0')

test('a release whose installer is still uploading is not published', async () => {
    releases = [{ tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z', assets: [v1.metadata] }]
    await syncAll()

    const res = await fetch(`${origin}/stable/latest.yml`)
    assert.equal(res.status, 404, 'a version whose artifacts do not exist must not be advertised')

    const status = getStatus()[0]
    assert.equal(status.tag, null)
    assert.match(String(status.pending), /still incomplete, missing: latest\.yml -> app-1\.0\.0-setup\.exe/)
})

test('the release goes live once its artifacts finish uploading', async () => {
    releases[0].assets = [v1.metadata, v1.installer, v1.blockmap]
    await sleep(120)
    await syncAll()

    const meta = await fetch(`${origin}/stable/latest.yml`)
    assert.equal(meta.status, 200)
    assert.match(await meta.text(), /^version: 1\.0\.0/)

    const installer = await fetch(`${origin}/stable/${v1.installer.name}`)
    assert.equal(installer.status, 200)
    assert.equal(Buffer.from(await installer.arrayBuffer()).equals(v1.installer.body), true)
})

test('a partially uploaded NEW release does not take down the working one', async () => {
    releases.unshift({ tag: 'v1.1.0', publishedAt: '2026-02-01T00:00:00Z', assets: [v2.metadata] })
    await sleep(120)
    await syncAll()

    // The exact regression: the mirror must keep serving 1.0.0 rather than advertise
    // 1.1.0 and then 404 on its installer.
    const meta = await fetch(`${origin}/stable/latest.yml`)
    assert.equal(meta.status, 200)
    assert.match(await meta.text(), /^version: 1\.0\.0/)

    const installer = await fetch(`${origin}/stable/${v1.installer.name}`)
    assert.equal(installer.status, 200)

    assert.equal(getStatus()[0].tag, 'v1.0.0')
})

test('the new release takes over once it is complete, and the old blockmap survives', async () => {
    releases[0].assets = [v2.metadata, v2.installer, v2.blockmap]
    await sleep(200)
    await syncAll()

    const meta = await fetch(`${origin}/stable/latest.yml`)
    assert.equal(meta.status, 200)
    assert.match(await meta.text(), /^version: 1\.1\.0/)

    // RETAIN_FULL_RELEASES=1, so 1.0.0 keeps only metadata — but the blockmap is exactly
    // what electron-updater needs to build a differential update for users on 1.0.0.
    const oldBlockmap = await fetch(`${origin}/stable/${v1.blockmap.name}`)
    assert.equal(oldBlockmap.status, 200)
    assert.equal(await oldBlockmap.text(), v1.blockmap.body.toString())

    const strippedInstaller = await fetch(`${origin}/stable/${v1.installer.name}`)
    assert.equal(strippedInstaller.status, 404)
})

test('a draft release is ignored', async () => {
    const draft = buildRelease('2.0.0')
    releases.unshift({
        tag: 'v2.0.0',
        draft: true,
        publishedAt: '2026-03-01T00:00:00Z',
        assets: [draft.metadata, draft.installer, draft.blockmap],
    })
    await sleep(200)
    await syncAll()

    const meta = await fetch(`${origin}/stable/latest.yml`)
    assert.match(await meta.text(), /^version: 1\.1\.0/)
    releases.shift()
})

test('a pinned version can still be fetched from history', async () => {
    const res = await fetch(`${origin}/stable/v1.0.0/latest.yml`)
    assert.equal(res.status, 200)
    assert.match(await res.text(), /^version: 1\.0\.0/)
})

test('channel aliases resolve', async () => {
    const res = await fetch(`${origin}/main/latest.yml`)
    assert.equal(res.status, 200)
    assert.match(await res.text(), /^version: 1\.1\.0/)
})

test('the installer download helper serves the current build', async () => {
    const res = await fetch(`${origin}/download/win32/stable/latest`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="${v2.installer.name}"`)
})

test('path traversal is rejected', async () => {
    for (const suffix of ['%2e%2e%2f%2e%2e%2fpackage.json', '..%2fpackage.json', '.release.json']) {
        const res = await fetch(`${origin}/stable/${suffix}`)
        assert.ok(res.status === 400 || res.status === 404, `${suffix} -> ${res.status}`)
        const body = await res.text()
        assert.doesNotMatch(body, /electron-builder-github-release/, `${suffix} leaked file contents`)
    }
})

test('unknown channels 404 instead of touching the filesystem', async () => {
    const res = await fetch(`${origin}/nope/latest.yml`)
    assert.equal(res.status, 404)
})

test('refresh requires the configured token', async () => {
    assert.equal((await fetch(`${origin}/refresh`)).status, 401)
    assert.equal((await fetch(`${origin}/refresh?token=wrong`)).status, 401)
    assert.equal((await fetch(`${origin}/refresh?token=refresh-secret`)).status, 202)
})

test('the webhook endpoint is disabled without a secret', async () => {
    const res = await fetch(`${origin}/webhook/github`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 404)
})

test('liveness answers under both spellings', async () => {
    for (const healthPath of ['/health', '/healthz']) {
        const res = await fetch(`${origin}${healthPath}`)
        assert.equal(res.status, 200, healthPath)
        assert.deepEqual(await res.json(), { status: 'ok' })
    }
})

test('the index identifies the service from its own package.json', async () => {
    const res = await fetch(`${origin}/`)
    assert.equal(res.status, 200)
    const body = (await res.json()) as { service: string; channels: string[] }
    // Not hardcoded: a fork keeps its own name here.
    const own = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { name: string }
    assert.equal(body.service, own.name)
    assert.deepEqual(body.channels, ['stable'])
})

test('status reports the served release and its history', async () => {
    const res = await fetch(`${origin}/status`)
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ready: boolean; channels: Array<{ name: string; tag: string; version: string; releases: unknown[] }> }
    assert.equal(body.ready, true)
    assert.equal(body.channels[0].tag, 'v1.1.0')
    assert.equal(body.channels[0].version, '1.1.0')
    assert.equal(body.channels[0].releases.length, 2)
})
