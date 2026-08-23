import express, { Express, NextFunction, Request, Response } from 'express'
import axios from 'axios'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { config } from './config'
import { log } from './logger'
import { assetHeaders, clearReleasesCache, findAssetByName } from './github'
import { sendBuffer, sendFileWithRanges, sendSmallFile } from './fileServer'
import { getStatus, getStore, resetSyncState, syncAll } from './updater'
import { isSafeFilename } from './paths'
import { couldBeUpdateInfo, withStagingPercentage } from './metadata'
import { pkg } from './pkg'

const YAML_CONTENT_TYPE = 'text/yaml; charset=utf-8'

/** Liveness is served under both common spellings — see the route below. */
const HEALTH_PATHS = ['/health', '/healthz']

// Update metadata is the one mutable file in a release: it must be revalidated on every
// check or clients keep seeing the old version through a CDN or corporate proxy.
const METADATA_CACHE_CONTROL = 'no-cache, must-revalidate'

function artifactCacheControl(): string {
    // Artifact names contain the version, so a given name's bytes never change.
    return config.artifactMaxAgeSeconds > 0
        ? `public, max-age=${config.artifactMaxAgeSeconds}, immutable`
        : 'no-cache'
}

/** Resolve an incoming path segment to a configured channel, honouring aliases. */
function resolveChannel(segment: string): string | null {
    const name = config.channelAliases[segment] || segment
    return config.channels.some(c => c.name === name) ? name : null
}

function serveMetadata(req: Request, res: Response, filePath: string, channelName: string): void {
    const percentage = config.stagingPercentage[channelName]
    if (percentage !== undefined) {
        const rewritten = withStagingPercentage(fs.readFileSync(filePath, 'utf8'), percentage)
        if (rewritten) {
            sendBuffer(req, res, Buffer.from(rewritten, 'utf8'), {
                contentType: YAML_CONTENT_TYPE,
                cacheControl: METADATA_CACHE_CONTROL,
            })
            return
        }
    }
    sendSmallFile(req, res, filePath, {
        contentType: YAML_CONTENT_TYPE,
        cacheControl: METADATA_CACHE_CONTROL,
    })
}

function serveArtifact(req: Request, res: Response, filePath: string, fileName: string, channelName: string): void {
    if (couldBeUpdateInfo(fileName)) {
        serveMetadata(req, res, filePath, channelName)
        return
    }
    sendFileWithRanges(req, res, filePath, {
        downloadName: fileName,
        cacheControl: artifactCacheControl(),
    })
}

/**
 * Last-resort fallback for a `.blockmap` this mirror does not have cached.
 *
 * electron-updater's differential downloader fetches the blockmap of the version the
 * user is coming *from*. Retention keeps those locally for the recent past; anything
 * older than the metadata window is streamed straight from GitHub rather than forcing
 * the client into a full download.
 */
async function proxyBlockmap(res: Response, fileName: string): Promise<void> {
    if (!config.proxyUnknownBlockmaps) {
        res.status(404).send('File not found')
        return
    }
    try {
        const asset = await findAssetByName(fileName)
        if (!asset) {
            res.status(404).send('File not found')
            return
        }
        const upstream = await axios.get(asset.url, {
            headers: assetHeaders(),
            responseType: 'stream',
            timeout: config.blockmapProxyTimeoutMs,
        })
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Cache-Control', artifactCacheControl())
        const length = upstream.headers['content-length']
        if (length) res.setHeader('Content-Length', String(length))
        upstream.data.pipe(res)
    } catch (e) {
        log.error(`blockmap proxy failed for ${fileName}: ${(e as Error).message}`)
        res.status(502).send('Upstream error')
    }
}

function timingSafeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a)
    const bufB = Buffer.from(b)
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)
}

export function createApp(): Express {
    const app = express()
    app.disable('x-powered-by')
    // Asset names may contain characters Express would otherwise reject outright.
    app.set('strict routing', false)

    app.use((req, res, next) => {
        if (HEALTH_PATHS.includes(req.path)) return next()
        const startedAt = Date.now()
        res.on('finish', () => {
            log.info(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - startedAt}ms)`)
        })
        next()
    })

    app.get('/', (_req: Request, res: Response) => {
        res.json({
            service: pkg.name,
            version: pkg.version,
            repo: `${config.repoOwner}/${config.repoName}`,
            channels: config.channels.map(c => c.name),
            endpoints: ['/:channel/:file', '/:channel/:tag/:file', '/download/:os/:channel/latest', '/status', '/health'],
        })
    })

    // Liveness — 200 while the process is up. Says nothing about sync state, so a
    // GitHub outage cannot make an orchestrator kill a server that is happily serving
    // its cached releases. Both spellings are served because orchestrators disagree
    // about which one is canonical, and a healthcheck pointed at the wrong one fails
    // closed: the container is killed while it is working perfectly.
    for (const healthPath of HEALTH_PATHS) {
        app.get(healthPath, (_req: Request, res: Response) => {
            res.status(200).json({ status: 'ok' })
        })
    }

    // Readiness and diagnostics. The first place to look when a release is on GitHub but
    // clients get File not found: `pending` says exactly why the newest release has not
    // been published yet.
    app.get('/status', (_req: Request, res: Response) => {
        const channels = getStatus()
        const ready = channels.some(c => c.ready)
        res.status(ready ? 200 : 503).json({
            ready,
            repo: `${config.repoOwner}/${config.repoName}`,
            pollIntervalMs: config.pollIntervalMs,
            retention: config.retention,
            channels: channels.map(c => ({
                ...c,
                lastCheckAt: c.lastCheckAt ? new Date(c.lastCheckAt).toISOString() : null,
                lastSyncAt: c.lastSyncAt ? new Date(c.lastSyncAt).toISOString() : null,
                releases: c.releases.map(r => ({ ...r, syncedAt: new Date(r.syncedAt).toISOString() })),
            })),
        })
    })

    // Force a re-sync. Disabled entirely unless REFRESH_TOKEN is configured.
    const refresh = (req: Request, res: Response): void => {
        if (!config.refreshToken) {
            res.status(404).send('Not found')
            return
        }
        const provided = typeof req.query.token === 'string' ? req.query.token : ''
        if (!timingSafeEqual(provided, config.refreshToken)) {
            res.status(401).send('Unauthorized')
            return
        }
        const force = req.query.force === '1' || req.query.force === 'true'
        log.info(`refresh triggered${force ? ' (force)' : ''}`)
        clearReleasesCache()
        resetSyncState(force)
        res.status(202).send('Refresh started')
        // Run in the background; the caller is usually a webhook that wants a fast ack.
        syncAll().catch(e => log.error('refresh sync failed:', e))
    }
    app.get('/refresh', refresh)
    app.post('/refresh', refresh)

    // GitHub release webhook: instant sync instead of waiting for the next poll.
    // The raw body is needed to check the HMAC, so this route parses its own body.
    app.post(
        '/webhook/github',
        express.raw({ type: '*/*', limit: '1mb' }),
        (req: Request, res: Response) => {
            if (!config.webhookSecret) {
                res.status(404).send('Not found')
                return
            }
            const signature = req.header('x-hub-signature-256') || ''
            const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
            const expected = 'sha256=' + crypto.createHmac('sha256', config.webhookSecret).update(body).digest('hex')
            if (!timingSafeEqual(signature, expected)) {
                log.warn('rejected a GitHub webhook with an invalid signature')
                res.status(401).send('Invalid signature')
                return
            }

            const event = req.header('x-github-event')
            if (event === 'ping') {
                res.status(200).send('pong')
                return
            }
            if (event !== 'release') {
                res.status(202).send('Ignored')
                return
            }

            log.info('release webhook received, syncing')
            clearReleasesCache()
            resetSyncState()
            res.status(202).send('Sync started')
            syncAll().catch(e => log.error('webhook sync failed:', e))
        }
    )

    // Convenience download of the newest installer for an OS — for "Download" buttons.
    app.get('/download/:os/:channel/latest', (req: Request, res: Response) => {
        const extension = config.osExtensions[req.params.os]
        if (!extension) {
            res.status(404).send('Unknown OS')
            return
        }
        const channelName = resolveChannel(req.params.channel)
        if (!channelName) {
            res.status(404).send('Unknown channel')
            return
        }
        const store = getStore(channelName)
        const current = store?.current
        if (!current) {
            res.status(503).send('Channel not ready')
            return
        }
        const fileName = current.assets.find(name => name.toLowerCase().endsWith(extension.toLowerCase()))
        if (!fileName) {
            res.status(404).send(`No ${extension} artifact in ${current.tag}`)
            return
        }
        const filePath = path.join(current.dir, fileName)
        if (!fs.existsSync(filePath)) {
            res.status(404).send('File not found')
            return
        }
        serveArtifact(req, res, filePath, fileName, channelName)
    })

    // Version-pinned access to any cached release — rollbacks and manual downloads of a
    // specific build without having to know where the mirror keeps its files.
    app.get('/:channel/:tag/:file', (req: Request, res: Response, next: NextFunction) => {
        const channelName = resolveChannel(req.params.channel)
        if (!channelName) return next()

        const { tag, file } = req.params
        if (!isSafeFilename(tag) || !isSafeFilename(file)) {
            res.status(400).send('Bad request')
            return
        }
        const filePath = getStore(channelName)?.resolveIn(tag, file) ?? null
        if (!filePath) {
            res.status(404).send('File not found')
            return
        }
        serveArtifact(req, res, filePath, file, channelName)
    })

    // The main feed: latest.yml, installers, blockmaps.
    app.get('/:channel/:file', async (req: Request, res: Response, next: NextFunction) => {
        const channelName = resolveChannel(req.params.channel)
        if (!channelName) return next()

        const file = req.params.file
        // Express percent-decodes params, so "%2e%2e%2f" arrives here as "../".
        if (!isSafeFilename(file)) {
            res.status(400).send('Bad request')
            return
        }

        const filePath = getStore(channelName)?.resolve(file) ?? null
        if (!filePath) {
            if (file.endsWith('.blockmap')) {
                await proxyBlockmap(res, file)
                return
            }
            res.status(404).send('File not found')
            return
        }
        serveArtifact(req, res, filePath, file, channelName)
    })

    app.use((_req: Request, res: Response) => {
        res.status(404).send('Not found')
    })

    // Keep stack traces out of responses; they are already in the log.
    app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
        log.error('unhandled request error:', err)
        if (!res.headersSent) res.status(500).send('Internal server error')
    })

    return app
}
