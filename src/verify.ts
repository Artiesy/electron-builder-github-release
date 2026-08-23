import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { pipeline } from 'stream/promises'
import { couldBeUpdateInfo, parseUpdateInfo, referencedAssets } from './metadata'

/** Base64 SHA-512 — the digest form electron-builder writes into latest*.yml. */
export async function sha512File(filePath: string): Promise<string> {
    const hash = crypto.createHash('sha512')
    await pipeline(fs.createReadStream(filePath), hash)
    return hash.digest('base64')
}

export interface VerificationResult {
    ok: boolean
    /** Names of the update-info files found (latest.yml, latest-mac.yml, …). */
    updateInfoFiles: string[]
    /** Version strings advertised by those files; normally a single entry. */
    versions: string[]
    /** Reasons the release is not servable. Empty when ok. */
    problems: string[]
    /** Non-fatal observations (e.g. a missing .blockmap costs diff updates, not updates). */
    warnings: string[]
}

/**
 * Check that a downloaded release is complete and internally consistent.
 *
 * This is the gate that fixes "new build, and the server answers File not found":
 * electron-builder creates the GitHub release first and uploads its artifacts one by
 * one, so polling can easily observe a release whose latest.yml is already up but whose
 * installer is not — publishing that to clients advertises a version the server cannot
 * serve. We therefore require every artifact referenced by the update metadata to be
 * present with a matching size and SHA-512 before a release is allowed to go live; a
 * release that fails stays in staging and is retried on the next poll while the
 * previous release keeps serving.
 *
 * Verifying the digests also catches a truncated or corrupted download, which would
 * otherwise surface on the client as a checksum failure mid-update.
 */
export async function verifyReleaseDir(dir: string): Promise<VerificationResult> {
    const problems: string[] = []
    const warnings: string[] = []
    const updateInfoFiles: string[] = []
    const versions: string[] = []

    let entries: string[]
    try {
        entries = fs.readdirSync(dir)
    } catch (e) {
        return { ok: false, updateInfoFiles, versions, problems: [`cannot read ${dir}: ${(e as Error).message}`], warnings }
    }

    const present = new Set(entries)

    for (const name of entries) {
        if (!couldBeUpdateInfo(name)) continue
        let raw: string
        try {
            raw = fs.readFileSync(path.join(dir, name), 'utf8')
        } catch (e) {
            problems.push(`${name}: unreadable (${(e as Error).message})`)
            continue
        }
        const info = parseUpdateInfo(raw)
        if (!info) continue

        updateInfoFiles.push(name)
        if (!versions.includes(info.version)) versions.push(info.version)

        for (const asset of referencedAssets(info)) {
            if (!present.has(asset.name)) {
                problems.push(`${name} references ${asset.name}, which is not in the release`)
                continue
            }
            const assetPath = path.join(dir, asset.name)
            const stat = fs.statSync(assetPath)
            if (asset.size !== undefined && stat.size !== asset.size) {
                problems.push(`${asset.name}: size ${stat.size} != ${asset.size} declared in ${name}`)
                continue
            }
            if (asset.sha512) {
                const actual = await sha512File(assetPath)
                if (actual !== asset.sha512) {
                    problems.push(`${asset.name}: sha512 does not match the value declared in ${name}`)
                    continue
                }
            }
            // Missing blockmap only costs differential updates — clients fall back to a
            // full download — so it must not block the release from going live.
            if (asset.hasBlockmap && !present.has(asset.name + '.blockmap')) {
                warnings.push(`${asset.name}.blockmap is missing; differential updates will fall back to a full download`)
            }
        }
    }

    if (updateInfoFiles.length === 0) {
        problems.push('no electron-builder update metadata (latest*.yml) found in the release')
    }

    return { ok: problems.length === 0, updateInfoFiles, versions, problems, warnings }
}
