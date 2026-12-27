import path from 'node:path'
import { rmdir, unlink } from 'node:fs/promises'

/** 仅追踪本轮创建的归档与其私有临时目录，不扫描或清理共享临时路径。 */
export function createSourceArchiveCleanup() {
  const ownedArchives = new Map()
  const cleanupTasks = new Map()

  function track(directory, archivePath) {
    const expectedArchivePath = path.join(directory, 'source.tar.gz')
    if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
        path.basename(directory).startsWith('sellyond-pr-ci-') === false || archivePath !== expectedArchivePath) {
      throw new Error('PR CI 临时归档所有权信息无效')
    }
    ownedArchives.set(directory, archivePath)
  }

  async function cleanup(directory) {
    const existingTask = cleanupTasks.get(directory)
    if (existingTask) return existingTask
    const archivePath = ownedArchives.get(directory)
    if (!archivePath) return
    const task = (async () => {
      await unlink(archivePath).catch(() => {})
      await rmdir(directory).catch(() => {})
      ownedArchives.delete(directory)
    })()
    cleanupTasks.set(directory, task)
    try {
      await task
    } finally {
      cleanupTasks.delete(directory)
    }
  }

  async function cleanupAll() {
    await Promise.all([...ownedArchives.keys()].map(cleanup))
  }

  /** TERM/INT 时先移除本进程拥有的归档，再以对应的信号退出码结束。 */
  function installTerminationHandlers(processRef = process) {
    let terminating = false
    const handlers = new Map()
    for (const [signal, exitCode] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      const handler = () => {
        if (terminating) return
        terminating = true
        void cleanupAll().finally(() => processRef.exit(exitCode))
      }
      handlers.set(signal, handler)
      processRef.once(signal, handler)
    }
    return () => {
      for (const [signal, handler] of handlers) processRef.removeListener(signal, handler)
    }
  }

  return Object.freeze({ track, cleanup, cleanupAll, installTerminationHandlers })
}
