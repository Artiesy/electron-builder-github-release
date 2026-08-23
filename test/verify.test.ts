import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { verifyReleaseDir } from '../src/verify'

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ebgr-verify-'))
}

function writeArtifact(dir: string, name: string, bytes: Buffer): { sha512: string; size: number } {
    fs.writeFileSync(path.join(dir, name), bytes)
    return { sha512: crypto.createHash('sha512').update(bytes).digest('base64'), size: bytes.length }
}

function writeLatestYml(dir: string, name: string, artifact: string, meta: { sha512: string; size: number }): void {
    fs.writeFileSync(
        path.join(dir, name),
        `version: 1.0.0\nfiles:\n  - url: ${artifact}\n    sha512: ${meta.sha512}\n    size: ${meta.size}\npath: ${artifact}\nsha512: ${meta.sha512}\n`
    )
}

test('a complete, consistent release passes', async () => {
    const dir = tempDir()
    const meta = writeArtifact(dir, 'app-1.0.0-setup.exe', Buffer.from('installer bytes'))
    writeLatestYml(dir, 'latest.yml', 'app-1.0.0-setup.exe', meta)

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, true, result.problems.join('; '))
    assert.deepEqual(result.updateInfoFiles, ['latest.yml'])
    assert.deepEqual(result.versions, ['1.0.0'])
})

test('a release whose installer has not been uploaded yet is rejected', async () => {
    const dir = tempDir()
    const bytes = Buffer.from('installer bytes')
    writeLatestYml(dir, 'latest.yml', 'app-1.0.0-setup.exe', {
        sha512: crypto.createHash('sha512').update(bytes).digest('base64'),
        size: bytes.length,
    })

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /references app-1\.0\.0-setup\.exe/)
})

test('a truncated download is rejected on size', async () => {
    const dir = tempDir()
    const full = Buffer.from('the complete installer payload')
    const meta = { sha512: crypto.createHash('sha512').update(full).digest('base64'), size: full.length }
    fs.writeFileSync(path.join(dir, 'app.exe'), full.subarray(0, 10))
    writeLatestYml(dir, 'latest.yml', 'app.exe', meta)

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /size 10 != 30/)
})

test('a corrupted download is rejected on sha512', async () => {
    const dir = tempDir()
    const meta = writeArtifact(dir, 'app.exe', Buffer.from('aaaaaaaaaa'))
    fs.writeFileSync(path.join(dir, 'app.exe'), Buffer.from('bbbbbbbbbb'))
    writeLatestYml(dir, 'latest.yml', 'app.exe', meta)

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /sha512 does not match/)
})

test('a release with no update metadata is rejected', async () => {
    const dir = tempDir()
    writeArtifact(dir, 'app.exe', Buffer.from('installer'))
    fs.writeFileSync(path.join(dir, 'builder-debug.yml'), 'version: 1.0.0\nappId: com.example\n')

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /no electron-builder update metadata/)
})

test('a missing blockmap warns but does not block the release', async () => {
    const dir = tempDir()
    const bytes = Buffer.from('installer bytes')
    const meta = writeArtifact(dir, 'app.exe', bytes)
    fs.writeFileSync(
        path.join(dir, 'latest.yml'),
        `version: 1.0.0\nfiles:\n  - url: app.exe\n    sha512: ${meta.sha512}\n    size: ${meta.size}\n    blockMapSize: 999\n`
    )

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, true, result.problems.join('; '))
    assert.match(result.warnings.join('; '), /app\.exe\.blockmap is missing/)
})

test('every platform metadata file in a release is checked', async () => {
    const dir = tempDir()
    const win = writeArtifact(dir, 'app-setup.exe', Buffer.from('win'))
    writeLatestYml(dir, 'latest.yml', 'app-setup.exe', win)
    // latest-mac.yml points at a zip that never got uploaded.
    writeLatestYml(dir, 'latest-mac.yml', 'app-mac.zip', { sha512: 'zzz==', size: 10 })

    const result = await verifyReleaseDir(dir)
    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /latest-mac\.yml references app-mac\.zip/)
})
