import fs from 'fs'
import path from 'path'

export interface PackageInfo {
    name: string
    version: string
}

/**
 * Identify the running service from its own package.json.
 *
 * Deployments of this code carry their own name (a private fork keeps its repository's
 * name), and hardcoding one would make logs and `GET /` advertise the upstream project
 * instead of the service that is actually running. Reading it here keeps the source
 * identical across forks.
 */
function readPackageInfo(): PackageInfo {
    // dist/pkg.js -> /app/package.json, and src/pkg.ts -> ./package.json under ts-node.
    const candidates = [path.join(__dirname, '..', 'package.json'), path.join(process.cwd(), 'package.json')]
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown }
            if (typeof parsed.name === 'string' && parsed.name !== '') {
                return { name: parsed.name, version: typeof parsed.version === 'string' ? parsed.version : '0.0.0' }
            }
        } catch {
            /* try the next candidate */
        }
    }
    return { name: 'update-server', version: '0.0.0' }
}

export const pkg = readPackageInfo()
