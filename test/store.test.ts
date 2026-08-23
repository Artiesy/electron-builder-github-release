import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ChannelStore } from '../src/store'

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ebgr-store-'))
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Stage and commit a release the way the updater does. */
async function publish(store: ChannelStore, tag: string, version: string, files: string[]): Promise<void> {
    const staging = store.beginStaging(tag)
    for (const name of files) fs.writeFileSync(path.join(staging, name), `${tag}:${name}`)
    store.commit({ tag, key: `${tag}-key`, version, stagingDir: staging })
    // Ordering is by commit time; keep the millisecond timestamps distinct.
    await sleep(2)
}

function newStore(baseDir: string, retainFull = 2, retainMetadata = 2): ChannelStore {
    const store = new ChannelStore('stable', { baseDir, retainFull, retainMetadata })
    store.load()
    return store
}

test('a committed release becomes current and resolvable', async () => {
    const store = newStore(tempDir())
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml', 'app-1.0.0.exe'])

    assert.equal(store.current?.tag, 'v1.0.0')
    assert.ok(store.resolve('latest.yml'))
    assert.equal(store.resolve('nope.exe'), null)
})

test('files are served from history when the current release does not have them', async () => {
    const store = newStore(tempDir())
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml', 'app-1.0.0.exe', 'app-1.0.0.exe.blockmap'])
    await publish(store, 'v1.1.0', '1.1.0', ['latest.yml', 'app-1.1.0.exe', 'app-1.1.0.exe.blockmap'])

    // The differential downloader asks for the blockmap of the version being upgraded FROM.
    const old = store.resolve('app-1.0.0.exe.blockmap')
    assert.ok(old, 'the previous release blockmap must still resolve')
    assert.match(fs.readFileSync(old, 'utf8'), /^v1\.0\.0:/)

    // latest.yml exists in both; the current release must win.
    const current = store.resolve('latest.yml')
    assert.ok(current)
    assert.match(fs.readFileSync(current, 'utf8'), /^v1\.1\.0:/)
})

test('retention keeps N full releases, strips the next ones, and drops the rest', async () => {
    const dir = tempDir()
    const store = newStore(dir, 2, 1)
    for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
        await publish(store, `v${version}`, version, ['latest.yml', `app-${version}.exe`, `app-${version}.exe.blockmap`])
    }

    const tags = store.list().map(r => r.tag)
    assert.deepEqual(tags, ['v1.3.0', 'v1.2.0', 'v1.1.0'], 'v1.0.0 is beyond the retention window')

    // Newest two keep their payload.
    assert.ok(store.resolve('app-1.3.0.exe'))
    assert.ok(store.resolve('app-1.2.0.exe'))
    // The third is metadata-only: the installer is gone, the blockmap stays.
    assert.equal(store.resolve('app-1.1.0.exe'), null)
    assert.ok(store.resolve('app-1.1.0.exe.blockmap'))
    assert.equal(store.find('v1.1.0')?.full, false)
    // The fourth is gone entirely.
    assert.equal(store.resolve('app-1.0.0.exe.blockmap'), null)
})

test('state survives a restart and the current release keeps serving immediately', async () => {
    const dir = tempDir()
    const store = newStore(dir)
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml', 'app-1.0.0.exe'])
    await publish(store, 'v1.1.0', '1.1.0', ['latest.yml', 'app-1.1.0.exe'])

    const reopened = newStore(dir)
    assert.equal(reopened.current?.tag, 'v1.1.0')
    assert.equal(reopened.current?.version, '1.1.0')
    assert.equal(reopened.list().length, 2)
    assert.ok(reopened.resolve('app-1.0.0.exe'))
})

test('an interrupted download leaves nothing behind and never becomes current', async () => {
    const dir = tempDir()
    const store = newStore(dir)
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml', 'app-1.0.0.exe'])

    const staging = store.beginStaging('v2.0.0')
    fs.writeFileSync(path.join(staging, 'latest.yml'), 'half written')

    // Simulate the process dying mid-download.
    const reopened = newStore(dir)
    assert.equal(reopened.current?.tag, 'v1.0.0')
    assert.equal(reopened.list().length, 1)
    assert.equal(fs.existsSync(path.join(dir, '.staging')), false)
})

test('a cache written by the pre-1.0 flat layout is adopted instead of discarded', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 0.9.0\n')
    fs.writeFileSync(path.join(dir, 'app-0.9.0.exe'), 'legacy installer')

    const store = newStore(dir)
    assert.equal(store.current?.tag, 'imported')
    assert.ok(store.resolve('app-0.9.0.exe'))
})

test('re-syncing a tag whose assets changed replaces the cached copy', async () => {
    const dir = tempDir()
    const store = newStore(dir)
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml'])

    const staging = store.beginStaging('v1.0.0')
    fs.writeFileSync(path.join(staging, 'latest.yml'), 'rebuilt')
    fs.writeFileSync(path.join(staging, 'app-1.0.0.exe'), 'rebuilt installer')
    store.commit({ tag: 'v1.0.0', key: 'v1.0.0-key-2', version: '1.0.0', stagingDir: staging })

    assert.equal(store.list().length, 1)
    assert.equal(store.current?.key, 'v1.0.0-key-2')
    const yml = store.resolve('latest.yml')
    assert.ok(yml)
    assert.equal(fs.readFileSync(yml, 'utf8'), 'rebuilt')
})

test('resolveIn pins a lookup to one release', async () => {
    const store = newStore(tempDir())
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml', 'app-1.0.0.exe'])
    await publish(store, 'v1.1.0', '1.1.0', ['latest.yml', 'app-1.1.0.exe'])

    const pinned = store.resolveIn('v1.0.0', 'latest.yml')
    assert.ok(pinned)
    assert.match(fs.readFileSync(pinned, 'utf8'), /^v1\.0\.0:/)
    assert.equal(store.resolveIn('v1.0.0', 'app-1.1.0.exe'), null)
    assert.equal(store.resolveIn('v9.9.9', 'latest.yml'), null)
})

test('bookkeeping files are not exposed as release assets', async () => {
    const store = newStore(tempDir())
    await publish(store, 'v1.0.0', '1.0.0', ['latest.yml'])
    assert.deepEqual(store.current?.assets, ['latest.yml'])
})
