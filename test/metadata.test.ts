import { test } from 'node:test'
import assert from 'node:assert/strict'
import yaml from 'js-yaml'
import { couldBeUpdateInfo, parseUpdateInfo, referencedAssets, withStagingPercentage } from '../src/metadata'

// Taken from a real electron-builder run, including the duplicated .dmg entries it emits.
const LATEST_MAC = `version: 1.10.0
files:
  - url: App-1.10.0-arm64-mac.zip
    sha512: aaa==
    size: 134628173
  - url: app-1.10.0.dmg
    sha512: bbb==
    size: 138992439
  - url: app-1.10.0.dmg
    sha512: bbb==
    size: 138992439
path: App-1.10.0-arm64-mac.zip
sha512: aaa==
releaseDate: '2025-11-16T23:14:29.369Z'
`

const LATEST_WIN = `version: 1.10.0
files:
  - url: app-1.10.0-setup.exe
    sha512: ccc==
    size: 115900073
    blockMapSize: 123456
path: app-1.10.0-setup.exe
sha512: ccc==
releaseDate: '2025-11-16T23:15:34.194Z'
`

test('couldBeUpdateInfo ignores electron-builder debug YAML', () => {
    assert.equal(couldBeUpdateInfo('latest.yml'), true)
    assert.equal(couldBeUpdateInfo('latest-mac.yml'), true)
    assert.equal(couldBeUpdateInfo('beta.yml'), true)
    assert.equal(couldBeUpdateInfo('builder-debug.yml'), false)
    assert.equal(couldBeUpdateInfo('builder-effective-config.yaml'), false)
    assert.equal(couldBeUpdateInfo('app-setup.exe'), false)
})

test('parseUpdateInfo reads a real latest-mac.yml', () => {
    const info = parseUpdateInfo(LATEST_MAC)
    assert.ok(info)
    assert.equal(info.version, '1.10.0')
    assert.equal(info.files.length, 3)
    assert.equal(info.path, 'App-1.10.0-arm64-mac.zip')
})

test('parseUpdateInfo rejects YAML that is not update metadata', () => {
    assert.equal(parseUpdateInfo('appId: com.example.app\nproductName: Example\n'), null)
    assert.equal(parseUpdateInfo('version: 1.0.0\n'), null)
    assert.equal(parseUpdateInfo('- just\n- a\n- list\n'), null)
    assert.equal(parseUpdateInfo(': not valid yaml: ['), null)
})

test('referencedAssets deduplicates repeated entries', () => {
    const info = parseUpdateInfo(LATEST_MAC)
    assert.ok(info)
    const names = referencedAssets(info).map(a => a.name).sort()
    assert.deepEqual(names, ['App-1.10.0-arm64-mac.zip', 'app-1.10.0.dmg'])
})

test('referencedAssets decodes percent-escaped names', () => {
    const info = parseUpdateInfo('version: 1.0.0\nfiles:\n  - url: My%20App%20Setup%201.0.0.exe\n    sha512: x==\n')
    assert.ok(info)
    assert.equal(referencedAssets(info)[0].name, 'My App Setup 1.0.0.exe')
})

test('referencedAssets flags artifacts that declare a blockmap', () => {
    const info = parseUpdateInfo(LATEST_WIN)
    assert.ok(info)
    assert.equal(referencedAssets(info)[0].hasBlockmap, true)
})

test('nsis-web packages are treated as required artifacts', () => {
    const info = parseUpdateInfo(
        'version: 1.0.0\n' +
            'files:\n' +
            '  - url: app-web-setup-1.0.0.exe\n' +
            '    sha512: aaa==\n' +
            'packages:\n' +
            '  x64:\n' +
            '    path: app-1.0.0-x64.nsis.7z\n' +
            '    sha512: bbb==\n' +
            '    size: 90000000\n'
    )
    assert.ok(info)
    const names = referencedAssets(info).map(a => a.name).sort()
    assert.deepEqual(names, ['app-1.0.0-x64.nsis.7z', 'app-web-setup-1.0.0.exe'])
})

test('a package hosted on another origin is not treated as a missing local asset', () => {
    const info = parseUpdateInfo(
        'version: 1.0.0\n' +
            'files:\n' +
            '  - url: app-web-setup-1.0.0.exe\n' +
            'packages:\n' +
            '  x64:\n' +
            '    path: https://cdn.example.com/app-1.0.0-x64.nsis.7z\n'
    )
    assert.ok(info)
    assert.deepEqual(referencedAssets(info).map(a => a.name), ['app-web-setup-1.0.0.exe'])
})

test('withStagingPercentage injects the field and preserves the rest', () => {
    const out = withStagingPercentage(LATEST_WIN, 10)
    assert.ok(out)
    const doc = yaml.load(out) as Record<string, unknown>
    assert.equal(doc.stagingPercentage, 10)
    assert.equal(doc.version, '1.10.0')
    assert.equal(doc.path, 'app-1.10.0-setup.exe')
    assert.equal(doc.releaseDate, '2025-11-16T23:15:34.194Z')
    // The rewritten document must still be valid update metadata.
    const reparsed = parseUpdateInfo(out)
    assert.ok(reparsed)
    assert.equal(reparsed.files[0].url, 'app-1.10.0-setup.exe')
})

test('withStagingPercentage refuses to touch YAML that is not update metadata', () => {
    assert.equal(withStagingPercentage('appId: com.example\n', 10), null)
})
