import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installGracefulShutdown } from './graceful-shutdown.js'

test('SIGTERM stops scheduler and HTTP listeners, closes database, and handles duplicate signals once', async () => {
  const listeners = new Map<string, () => void>()
  const processHandle = {
    exitCode: undefined as number | undefined,
    once(signal: string, listener: () => void) { listeners.set(signal, listener) },
    removeListener(signal: string) { listeners.delete(signal) },
    emit(signal: string) { const listener = listeners.get(signal); if (listener) { listeners.delete(signal); listener() } },
  }
  let closeCallback: ((error?: Error) => void) | undefined
  let schedulerStops = 0, serverCloses = 0, connectionCloses = 0, databaseCloses = 0
  installGracefulShutdown({
    close(callback) { serverCloses += 1; closeCallback = callback },
    closeAllConnections() { connectionCloses += 1 },
  }, () => { schedulerStops += 1 }, async () => { databaseCloses += 1 }, processHandle)

  processHandle.emit('SIGTERM')
  processHandle.emit('SIGINT')
  assert.equal(schedulerStops, 1)
  assert.equal(serverCloses, 1)
  assert.equal(connectionCloses, 1)
  assert.equal(databaseCloses, 0)
  assert.equal(listeners.size, 0)
  closeCallback?.()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(databaseCloses, 1)
  assert.equal(processHandle.exitCode, 0)
})
