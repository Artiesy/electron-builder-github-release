export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

let threshold = ORDER.info

export function setLogLevel(level: string | undefined): void {
    if (!level) return
    const key = level.toLowerCase() as LogLevel
    if (key in ORDER) threshold = ORDER[key]
}

function emit(level: Exclude<LogLevel, 'silent'>, args: unknown[]): void {
    if (ORDER[level] < threshold) return
    const prefix = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)}`
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    sink(prefix, ...args)
}

export const log = {
    debug: (...args: unknown[]) => emit('debug', args),
    info: (...args: unknown[]) => emit('info', args),
    warn: (...args: unknown[]) => emit('warn', args),
    error: (...args: unknown[]) => emit('error', args),
}
