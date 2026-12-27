type ShutdownServer = {
  close(callback?: (error?: Error) => void): unknown
  closeAllConnections?: () => void
}

type ShutdownProcess = {
  once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
  removeListener(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
  exitCode?: string | number | null
}

/** Stop new HTTP work first, then close active sockets and release the shared API database pool. */
export function installGracefulShutdown(
  server: ShutdownServer,
  stopScheduler: () => void,
  closeDatabase: () => Promise<void>,
  processHandle: ShutdownProcess = process,
) {
  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    processHandle.removeListener('SIGTERM', shutdown)
    processHandle.removeListener('SIGINT', shutdown)
    stopScheduler()
    server.close((error) => {
      void closeDatabase().then(() => {
        processHandle.exitCode = error ? 1 : 0
      }).catch(() => {
        console.error('[api_shutdown_failed] database_close')
        processHandle.exitCode = 1
      })
    })
    server.closeAllConnections?.()
  }
  processHandle.once('SIGTERM', shutdown)
  processHandle.once('SIGINT', shutdown)
  return () => {
    processHandle.removeListener('SIGTERM', shutdown)
    processHandle.removeListener('SIGINT', shutdown)
  }
}
