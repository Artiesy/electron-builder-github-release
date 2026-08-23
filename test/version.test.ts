import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareSemver, parseSemver, sortReleases } from '../src/version'

function cmp(a: string, b: string): number {
    const pa = parseSemver(a)
    const pb = parseSemver(b)
    assert.ok(pa && pb, `${a} / ${b} should parse`)
    return compareSemver(pa, pb)
}

test('parseSemver handles the tag shapes electron apps actually use', () => {
    assert.deepEqual(parseSemver('v1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [] })
    assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [] })
    assert.deepEqual(parseSemver('v1.2.3-beta.4'), { major: 1, minor: 2, patch: 3, prerelease: ['beta', '4'] })
    assert.deepEqual(parseSemver('release-2.0.0+build9'), { major: 2, minor: 0, patch: 0, prerelease: [] })
    assert.equal(parseSemver('nightly-2026-01-01'), null)
    assert.equal(parseSemver('v1.2'), null)
})

test('compareSemver follows semver precedence', () => {
    assert.ok(cmp('v1.2.4', 'v1.2.3') > 0)
    assert.ok(cmp('v1.3.0', 'v1.2.9') > 0)
    assert.ok(cmp('v2.0.0', 'v1.99.99') > 0)
    assert.equal(cmp('v1.2.3', 'v1.2.3'), 0)
})

test('a pre-release sorts below its final release', () => {
    assert.ok(cmp('v1.2.3-beta.1', 'v1.2.3') < 0)
    assert.ok(cmp('v1.2.3-beta.2', 'v1.2.3-beta.1') > 0)
    assert.ok(cmp('v1.2.3-beta.10', 'v1.2.3-beta.9') > 0)
    assert.ok(cmp('v1.2.3-alpha.1', 'v1.2.3-beta.1') < 0)
    assert.ok(cmp('v1.2.3-beta', 'v1.2.3-beta.1') < 0)
})

test('semver order beats publish order, so a late hotfix cannot downgrade users', () => {
    const releases = [
        { tag_name: 'v1.1.9', published_at: '2026-03-01T00:00:00Z' },
        { tag_name: 'v1.2.0', published_at: '2026-02-01T00:00:00Z' },
    ]
    assert.equal(sortReleases(releases, 'semver')[0].tag_name, 'v1.2.0')
    assert.equal(sortReleases(releases, 'published')[0].tag_name, 'v1.1.9')
})

test('non-semver tags fall back to the publish date', () => {
    const releases = [
        { tag_name: 'nightly-2026-01-01', published_at: '2026-01-01T00:00:00Z' },
        { tag_name: 'nightly-2026-02-01', published_at: '2026-02-01T00:00:00Z' },
    ]
    assert.equal(sortReleases(releases, 'semver')[0].tag_name, 'nightly-2026-02-01')
})

test('sortReleases does not mutate its input', () => {
    const releases = [
        { tag_name: 'v1.0.0', published_at: '2026-01-01T00:00:00Z' },
        { tag_name: 'v2.0.0', published_at: '2026-02-01T00:00:00Z' },
    ]
    sortReleases(releases, 'semver')
    assert.equal(releases[0].tag_name, 'v1.0.0')
})
