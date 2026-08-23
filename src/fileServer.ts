import type { IncomingMessage, ServerResponse } from 'http'
import fs from 'fs'
import crypto from 'crypto'
import rangeParser from 'range-parser'
import { log } from './logger'

const OCTET_STREAM = 'application/octet-stream'

export interface SendOptions {
    contentType?: string
    /** Value for the Cache-Control header; omitted entirely when undefined. */
    cacheControl?: string
    /** When set, sent as `Content-Disposition: attachment; filename="…"`. */
    downloadName?: string
}

/** ETag from stat: size + mtime. Each release is downloaded into a fresh directory, so a new file always has a fresh mtime. */
export function fileETag(stat: fs.Stats): string {
    return `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`
}

function bufferETag(buf: Buffer): string {
    return `"${buf.length.toString(16)}-${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}"`
}

// A quoted file name would break out of the Content-Disposition header; asset names come
// from whoever publishes the release, so they are not trusted to be quote-free.
function contentDisposition(name: string): string {
    const safe = name.replace(/[\\"]/g, '_').replace(/[\r\n]/g, '')
    return `attachment; filename="${safe}"`
}

function applyCommonHeaders(res: ServerResponse, etag: string, lastModified: Date | null, options: SendOptions): void {
    res.setHeader('ETag', etag)
    if (lastModified) res.setHeader('Last-Modified', lastModified.toUTCString())
    if (options.cacheControl) res.setHeader('Cache-Control', options.cacheControl)
    if (options.downloadName) res.setHeader('Content-Disposition', contentDisposition(options.downloadName))
}

function notModified(req: IncomingMessage, etag: string): boolean {
    return req.headers['if-none-match'] === etag
}

/**
 * Serve a file with Range support, including multi-range (`multipart/byteranges`).
 *
 * Express's `sendFile`/`send` does NOT support multi-range out of the box — it returns
 * only the first range, which makes electron-updater's differential downloader fail with
 * "Content-Type multipart/byteranges is expected". Differential updates are the whole
 * point of caching blockmaps, so this is served by hand.
 */
export function sendFileWithRanges(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    options: SendOptions = {}
): void {
    const stat = fs.statSync(filePath)
    const total = stat.size
    const partType = options.contentType || OCTET_STREAM
    const etag = fileETag(stat)

    res.setHeader('Accept-Ranges', 'bytes')
    applyCommonHeaders(res, etag, stat.mtime, options)

    if (notModified(req, etag)) {
        res.statusCode = 304
        res.end()
        return
    }

    const rangeHeader = req.headers.range
    if (!rangeHeader) {
        res.setHeader('Content-Type', partType)
        res.setHeader('Content-Length', total.toString())
        fs.createReadStream(filePath).pipe(res)
        return
    }

    const ranges = rangeParser(total, rangeHeader, { combine: true })

    if (ranges === -1) {
        res.statusCode = 416
        res.setHeader('Content-Range', `bytes */${total}`)
        res.end()
        return
    }
    // range-parser splits on "=" without validating the unit, so a header like
    // "furlongs=1-2" parses into byte offsets. RFC 9110 requires a range unit we do not
    // understand to be ignored, and answering 206 for one would mislabel the body.
    if (ranges === -2 || !Array.isArray(ranges) || ranges.length === 0 || ranges.type !== 'bytes') {
        res.setHeader('Content-Type', partType)
        res.setHeader('Content-Length', total.toString())
        fs.createReadStream(filePath).pipe(res)
        return
    }

    if (ranges.length === 1) {
        const { start, end } = ranges[0]
        res.statusCode = 206
        res.setHeader('Content-Type', partType)
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
        res.setHeader('Content-Length', (end - start + 1).toString())
        fs.createReadStream(filePath, { start, end }).pipe(res)
        return
    }

    const boundary = 'BYTERANGES_' + crypto.randomBytes(12).toString('hex')
    const partHeaders = ranges.map(
        ({ start, end }) =>
            `\r\n--${boundary}\r\nContent-Type: ${partType}\r\nContent-Range: bytes ${start}-${end}/${total}\r\n\r\n`
    )
    const closing = `\r\n--${boundary}--\r\n`

    let totalLen = Buffer.byteLength(closing, 'utf8')
    ranges.forEach((r, i) => {
        totalLen += Buffer.byteLength(partHeaders[i], 'utf8') + (r.end - r.start + 1)
    })

    res.statusCode = 206
    res.setHeader('Content-Type', `multipart/byteranges; boundary=${boundary}`)
    res.setHeader('Content-Length', totalLen.toString())

    let i = 0
    const writeNext = (): void => {
        if (i >= ranges.length) {
            res.write(closing)
            res.end()
            return
        }
        res.write(partHeaders[i])
        const { start, end } = ranges[i]
        i++
        const stream = fs.createReadStream(filePath, { start, end })
        stream.on('end', writeNext)
        stream.on('error', err => {
            log.error('range stream error:', err)
            res.end()
        })
        stream.pipe(res, { end: false })
    }
    writeNext()
}

/** Serve an in-memory body (update metadata, possibly rewritten) with ETag/304 support. */
export function sendBuffer(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    options: SendOptions = {}
): void {
    const etag = bufferETag(body)
    applyCommonHeaders(res, etag, null, options)
    if (notModified(req, etag)) {
        res.statusCode = 304
        res.end()
        return
    }
    if (options.contentType) res.setHeader('Content-Type', options.contentType)
    res.setHeader('Content-Length', body.length.toString())
    res.end(body)
}

/** Serve a small file (update metadata and friends) with ETag/304 support. */
export function sendSmallFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    options: SendOptions = {}
): void {
    const stat = fs.statSync(filePath)
    const etag = fileETag(stat)
    applyCommonHeaders(res, etag, stat.mtime, options)
    if (notModified(req, etag)) {
        res.statusCode = 304
        res.end()
        return
    }
    if (options.contentType) res.setHeader('Content-Type', options.contentType)
    res.setHeader('Content-Length', stat.size.toString())
    fs.createReadStream(filePath).pipe(res)
}
