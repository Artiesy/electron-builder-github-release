import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafeFilename, tagToDirName } from '../src/paths'

test('isSafeFilename accepts real electron-builder artifact names', () => {
    for (const name of [
        'latest.yml',
        'latest-mac.yml',
        'my-app-1.10.0-setup.exe',
        'my-app-1.10.0-setup.exe.blockmap',
        'My App Setup 1.0.0.exe',
        'app_1.0.0_amd64.deb',
        'Приложение-1.0.0.exe',
    ]) {
        assert.equal(isSafeFilename(name), true, name)
    }
})

test('isSafeFilename rejects path traversal in every form Express can decode into a param', () => {
    for (const name of [
        '..',
        '../etc/passwd',
        '../../etc/passwd',
        '..\\..\\windows\\system32\\config\\sam',
        '/etc/passwd',
        'C:foo',
        'sub/dir.exe',
        '',
    ]) {
        assert.equal(isSafeFilename(name), false, JSON.stringify(name))
    }
})

test('isSafeFilename hides the cache bookkeeping files', () => {
    assert.equal(isSafeFilename('.release.json'), false)
    assert.equal(isSafeFilename('.current.json'), false)
    assert.equal(isSafeFilename('.staging'), false)
})

test('isSafeFilename rejects control characters and overlong names', () => {
    assert.equal(isSafeFilename('latest\u0000.yml'), false)
    assert.equal(isSafeFilename('bad\nname.yml'), false)
    assert.equal(isSafeFilename('a'.repeat(256)), false)
})

test('tagToDirName keeps ordinary tags readable', () => {
    assert.equal(tagToDirName('v1.2.3'), 'v1.2.3')
    assert.equal(tagToDirName('v1.2.3-beta.4'), 'v1.2.3-beta.4')
    assert.equal(tagToDirName('2024.11.1+build7'), '2024.11.1+build7')
})

test('tagToDirName encodes tags that are not usable as directory names', () => {
    for (const tag of ['release/v1.2.3', '../escape', 'con', '.hidden', 'a'.repeat(200)]) {
        const dir = tagToDirName(tag)
        assert.match(dir, /^tag-[0-9a-f]{16}$/, `${tag} -> ${dir}`)
    }
})

test('tagToDirName is stable and collision-free for distinct tags', () => {
    assert.equal(tagToDirName('release/v1'), tagToDirName('release/v1'))
    assert.notEqual(tagToDirName('release/v1'), tagToDirName('release/v2'))
})
