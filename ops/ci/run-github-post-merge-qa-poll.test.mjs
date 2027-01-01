import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const wrapper = path.join(repoRoot, 'ops/ci/run-github-post-merge-qa-poll.sh')
const sha = 'f'.repeat(40)

async function fixture(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-post-merge-qa-wrapper-'))
  const bin = path.join(directory, 'bin')
  const argsFile = path.join(directory, 'node-args')
  const lockArgsFile = path.join(directory, 'flock-args')
  await mkdir(bin)
  await writeFile(path.join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$NODE_ARGS_FILE"\n')
  await chmod(path.join(bin, 'node'), 0o700)
  await writeFile(path.join(bin, 'flock'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$FLOCK_ARGS_FILE"\nshift 5\nexec "$@"\n')
  await chmod(path.join(bin, 'flock'), 0o700)
  try { await run({ directory, bin, argsFile, lockArgsFile }) }
  finally { await rm(directory, { recursive: true, force: true }) }
}

function invoke(f, args, env = {}) {
  return spawnSync('/bin/bash', [wrapper, ...args], { encoding: 'utf8', env: { ...process.env,
    PATH: `${f.bin}:${process.env.PATH}`, XDG_STATE_HOME: path.join(f.directory, 'state'),
    NODE_ARGS_FILE: f.argsFile, FLOCK_ARGS_FILE: f.lockArgsFile, HOME: path.join(f.directory, 'home'), ...env } })
}

test('Post-Merge QA wrapper 只接受精确 PR/merge SHA 并共用本地 CI/QA 锁', async () => {
  await fixture(async (f) => {
    const result = invoke(f, ['--pr', '220', '--merge-sha', sha], { GITHUB_TOKEN: 'must-not-pass' })
    assert.equal(result.status, 0, result.stderr)
    const nodeArgs = await readFile(f.argsFile, 'utf8')
    const lockArgs = await readFile(f.lockArgsFile, 'utf8')
    assert.match(nodeArgs, /github-post-merge-qa-poll\.mjs\n--pr\n220\n--merge-sha\n/)
    assert.match(nodeArgs, new RegExp(`${sha}\\n$`))
    assert.match(lockArgs, /--nonblock\n--exclusive\n--conflict-exit-code\n75\n[^\n]*\/sellyond\/github-pr-ci\.lock\n/s)
    assert.doesNotMatch(`${nodeArgs}\n${lockArgs}`, /must-not-pass/)
  })
})

test('wrapper 在加锁或启动 Node 前拒绝不完整、乱序、重复及非小写 SHA', async () => {
  await fixture(async (f) => {
    for (const args of [[], ['--pr', '220'], ['--merge-sha', sha, '--pr', '220'], ['--pr', '0', '--merge-sha', sha],
      ['--pr', '220', '--merge-sha', sha.toUpperCase()], ['--pr', '220', '--merge-sha', sha, '--pr', '220']]) {
      const result = invoke(f, args)
      assert.equal(result.status, 2)
      await assert.rejects(readFile(f.argsFile))
      await assert.rejects(readFile(f.lockArgsFile))
    }
  })
})
