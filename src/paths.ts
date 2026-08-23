import path from 'path'
import crypto from 'crypto'

// Windows reserves these device names; a directory with such a name cannot be created.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/**
 * Whether a request path segment is safe to join onto a cache directory.
 *
 * Express decodes percent-escapes before populating `req.params`, so a request for
 * `/stable/%2e%2e%2f%2e%2e%2fetc%2fpasswd` arrives here as `../../etc/passwd`. Without
 * this check `path.join(dir, file)` would happily escape the cache directory and serve
 * arbitrary files. Reject anything that isn't a plain file name.
 *
 * Release asset names may legitimately contain spaces and non-ASCII characters
 * ("My App-1.0.0.exe"), so we do not allowlist characters — we reject separators,
 * traversal, control characters, and dotfiles (which is how our own metadata markers
 * stay unreachable from HTTP).
 */
export function isSafeFilename(name: string): boolean {
    if (!name || name.length > 255) return false
    if (name.startsWith('.')) return false
    if (name.includes('/') || name.includes('\\') || name.includes(':')) return false
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) return false
    if (path.basename(name) !== name) return false
    if (WINDOWS_RESERVED.test(name)) return false
    return true
}

const CLEAN_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

/**
 * Map a release tag onto a directory name.
 *
 * Tags are attacker-adjacent input (anyone who can push a tag to the mirrored repo
 * picks them) and may contain `/`, which is legal in git refs but not in a directory
 * name. Clean, common tags ("v1.2.3") keep their name so the cache stays readable;
 * anything else is encoded to a hash. The true tag is always recorded in the release
 * marker file, so the on-disk name never has to be reversible.
 */
export function tagToDirName(tag: string): string {
    if (CLEAN_TAG.test(tag) && !WINDOWS_RESERVED.test(tag) && tag.length <= 100) return tag
    return 'tag-' + crypto.createHash('sha256').update(tag).digest('hex').slice(0, 16)
}
