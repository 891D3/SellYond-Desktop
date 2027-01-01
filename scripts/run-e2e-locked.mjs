import { spawn } from 'node:child_process'
import {
  closeSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const lockPath = resolve(tmpdir(), 'sellyond-e2e.lock')
const maximumWaitMilliseconds = 30 * 60 * 1000

/** 检查持有锁的进程是否仍存在，用于回收崩溃后遗留的锁文件。 */
function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 原子创建锁文件；只有失效的旧 PID 才会被移除。 */
async function acquireLock() {
  const startedAt = Date.now()
  while (true) {
    try {
      const descriptor = openSync(lockPath, 'wx', 0o600)
      writeFileSync(descriptor, String(process.pid))
      closeSync(descriptor)
      return
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') {
        throw error
      }
    }

    let ownerPid = 0
    try {
      ownerPid = Number(readFileSync(lockPath, 'utf8').trim())
    } catch {
      // 持锁进程可能刚好在释放；下一轮重新尝试原子创建。
    }
    if (!processIsAlive(ownerPid)) {
      try {
        unlinkSync(lockPath)
      } catch {
        // 另一个等待者可能已清理同一把失效锁。
      }
      continue
    }

    if (Date.now() - startedAt >= maximumWaitMilliseconds) {
      throw new Error(`等待共享 E2E 锁超时，持有进程 PID=${ownerPid}`)
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5_000))
  }
}

/** 只删除仍由本进程持有的锁，避免清理后续运行创建的新锁。 */
function releaseLock() {
  try {
    const ownerPid = Number(readFileSync(lockPath, 'utf8').trim())
    if (ownerPid === process.pid) unlinkSync(lockPath)
  } catch {
    // 锁已由退出处理或失效检测清理。
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command) {
    throw new Error('用法：node scripts/run-e2e-locked.mjs <command> [...args]')
  }

  await acquireLock()
  process.once('exit', releaseLock)
  const child = spawn(command, args, { env: process.env, stdio: 'inherit' })
  const forwardSignal = (signal) => child.kill(signal)
  process.once('SIGINT', () => forwardSignal('SIGINT'))
  process.once('SIGTERM', () => forwardSignal('SIGTERM'))
  child.once('error', (error) => {
    releaseLock()
    console.error(error.message)
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => {
    releaseLock()
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exitCode = code ?? 1
  })
}

main().catch((error) => {
  releaseLock()
  console.error(error instanceof Error ? error.message : '共享 E2E 锁执行失败')
  process.exitCode = 1
})
