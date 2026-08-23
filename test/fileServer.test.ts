import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import type { AddressInfo } from 'net'
import { sendBuffer, sendFileWithRanges, sendSmallFile } from '../src/fileServer'

const BODY = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')

let dir: string
let filePath: string
let server: http.Server
let origin: string

before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebgr-http-'))
    filePath = path.join(dir, 'app.exe')
    fs.writeFileSync(filePath, BODY)

    server = http.createServer((req, res) => {
        const url = req.url || '/'
        if (url.startsWith('/small')) {
            sendSmallFile(req, res, filePath, { contentType: 'text/yaml', cacheControl: 'no-cache' })
        } else if (url.startsWith('/buffer')) {
            sendBuffer(req, res, Buffer.from('rewritten'), { contentType: 'text/yaml' })
        } else {
            sendFileWithRanges(req, res, filePath, { downloadName: 'app.exe', cacheControl: 'public, max-age=60' })
        }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
})

test('a plain GET returns the whole file and advertises Range support', async () => {
    const res = await fetch(`${origin}/app.exe`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('accept-ranges'), 'bytes')
    assert.equal(res.headers.get('content-length'), String(BODY.length))
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60')
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="app.exe"')
    assert.equal(await res.text(), BODY.toString())
})

test('a single range returns 206 with a correct Content-Range', async () => {
    const res = await fetch(`${origin}/app.exe`, { headers: { Range: 'bytes=4-9' } })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), `bytes 4-9/${BODY.length}`)
    assert.equal(await res.text(), '456789')
})

test('a suffix range works', async () => {
    const res = await fetch(`${origin}/app.exe`, { headers: { Range: 'bytes=-6' } })
    assert.equal(res.status, 206)
    assert.equal(await res.text(), 'uvwxyz')
})

// electron-updater's differential downloader sends many ranges at once and fails with
// "Content-Type multipart/byteranges is expected" against servers that answer only the
// first one — which is what express's own sendFile does.
test('a multi-range request returns a real multipart/byteranges body', async () => {
    const res = await fetch(`${origin}/app.exe`, { headers: { Range: 'bytes=0-3, 10-13, 30-35' } })
    assert.equal(res.status, 206)

    const contentType = res.headers.get('content-type') || ''
    assert.match(contentType, /^multipart\/byteranges; boundary=/)
    const boundary = contentType.split('boundary=')[1]

    const text = await res.text()
    assert.equal(Number(res.headers.get('content-length')), Buffer.byteLength(text))

    const parts = text
        .split(`--${boundary}`)
        .map(p => p.trimEnd())
        .filter(p => p.trim() && p.trim() !== '--')
    assert.equal(parts.length, 3)
    assert.match(parts[0], new RegExp(`Content-Range: bytes 0-3/${BODY.length}`))
    assert.ok(parts[0].endsWith('0123'))
    assert.ok(parts[1].endsWith('abcd'))
    assert.ok(parts[2].endsWith('uvwxyz'))
})

test('an unsatisfiable range returns 416', async () => {
    const res = await fetch(`${origin}/app.exe`, { headers: { Range: 'bytes=999-1999' } })
    assert.equal(res.status, 416)
    assert.equal(res.headers.get('content-range'), `bytes */${BODY.length}`)
})

test('a malformed Range header is ignored and the whole file is served', async () => {
    const res = await fetch(`${origin}/app.exe`, { headers: { Range: 'furlongs=1-2' } })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), BODY.toString())
})

test('a matching If-None-Match gets 304', async () => {
    const first = await fetch(`${origin}/app.exe`)
    const etag = first.headers.get('etag')
    assert.ok(etag)
    await first.text()

    const second = await fetch(`${origin}/app.exe`, { headers: { 'If-None-Match': etag } })
    assert.equal(second.status, 304)
})

test('small files carry an ETag and revalidate', async () => {
    const first = await fetch(`${origin}/small`)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('cache-control'), 'no-cache')
    const etag = first.headers.get('etag')
    assert.ok(etag)
    await first.text()

    const second = await fetch(`${origin}/small`, { headers: { 'If-None-Match': etag } })
    assert.equal(second.status, 304)
})

test('rewritten in-memory metadata gets a content-derived ETag', async () => {
    const first = await fetch(`${origin}/buffer`)
    assert.equal(first.status, 200)
    assert.equal(await first.text(), 'rewritten')
    const etag = first.headers.get('etag')
    assert.ok(etag)

    const second = await fetch(`${origin}/buffer`, { headers: { 'If-None-Match': etag } })
    assert.equal(second.status, 304)
})
