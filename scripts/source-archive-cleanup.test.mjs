import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, access, rmdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cleanupModulePath = fileURLToPath(new URL('./source-archive-cleanup.mjs', import.meta.url))

test('SIGTERM 子进程只清理本轮归档并以标准信号退出码结束', async () => {
  const ownedDirectory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-pr-ci-owned-'))
  const otherDirectory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-pr-ci-other-'))
  const ownedArchive = path.join(ownedDirectory, 'source.tar.gz')
  const otherArchive = path.join(otherDirectory, 'source.tar.gz')
  await Promise.all([
    writeFile(ownedArchive, 'owned', { mode: 0o600 }),
    writeFile(otherArchive, 'other-run', { mode: 0o600 }),
  ])

  const childSource = [
    "const { createSourceArchiveCleanup } = await import((await import('node:url')).pathToFileURL(process.argv[1]).href)",
    'const cleanup = createSourceArchiveCleanup()',
    'cleanup.track(process.argv[2], process.argv[3])',
    'cleanup.installTerminationHandlers()',
    "process.stdout.write('ready\\n')",
    'setInterval(() => {}, 1000)',
  ].join(';')
  const child = spawn(process.execPath, [
    '--input-type=module', '-e', childSource, cleanupModulePath, ownedDirectory, ownedArchive,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  try {
    await new Promise((resolve, reject) => {
      let output = ''
      const timeout = setTimeout(() => reject(new Error('子进程未就绪')), 5000)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        output += chunk
        if (output.includes('ready')) {
          clearTimeout(timeout)
          resolve()
        }
      })
      child.once('error', reject)
    })
    child.kill('SIGTERM')
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve(signal ? 128 + (signal === 'SIGTERM' ? 15 : 0) : code))
    })

    assert.equal(exitCode, 143)
    await assert.rejects(access(ownedArchive))
    await assert.rejects(access(ownedDirectory))
    await access(otherArchive)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await unlink(ownedArchive).catch(() => {})
    await rmdir(ownedDirectory).catch(() => {})
    await unlink(otherArchive).catch(() => {})
    await rmdir(otherDirectory).catch(() => {})
  }
})
