import { config } from './config'
import { log } from './logger'
import { pkg } from './pkg'
import { createApp } from './routes'
import { initStores, syncAll } from './updater'

function describeRetention(): string {
    const { fullReleases, metadataReleases } = config.retention
    return `${fullReleases} full release(s) + ${metadataReleases} metadata-only per channel`
}

async function main(): Promise<void> {
    initStores()

    const app = createApp()
    const server = app.listen(config.port, config.host, () => {
        log.info(`${pkg.name} ${pkg.version} listening on http://${config.host}:${config.port}`)
        log.info(`mirroring ${config.repoOwner}/${config.repoName}, channels: ${config.channels.map(c => c.name).join(', ')}`)
        log.info(`cache: ${config.releasesDir} (retention: ${describeRetention()})`)
    })

    // The first sync runs after listen() so cached releases are already being served
    // while it downloads — a restart never has to wait on GitHub to answer requests.
    syncAll().catch(e => log.error('initial sync failed:', e))
    const poll = setInterval(() => {
        syncAll().catch(e => log.error('scheduled sync failed:', e))
    }, config.pollIntervalMs)

    let shuttingDown = false
    const shutdown = (signal: string): void => {
        if (shuttingDown) return
        shuttingDown = true
        log.info(`${signal} received, shutting down`)
        clearInterval(poll)
        server.close(() => {
            log.info('server closed')
            process.exit(0)
        })
        // In-flight downloads may be large; give them a while, but never hang forever.
        setTimeout(() => {
            log.warn('forcing shutdown after timeout')
            process.exit(0)
        }, 15000).unref()
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'))
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('unhandledRejection', reason => log.error('unhandled promise rejection:', reason))
    process.on('uncaughtException', err => {
        log.error('uncaught exception:', err)
        process.exit(1)
    })
}

main().catch(e => {
    log.error('failed to start:', e)
    process.exit(1)
})
