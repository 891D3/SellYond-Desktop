import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const wrapper = path.join(repoRoot, 'ops/ci/run-github-pr-qa-poll.sh')
const sha = 'f'.repeat(40)

async function fixture(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-qa-wrapper-test-'))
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

function run(fixtureData, args, env = {}) {
  return spawnSync('/bin/bash', [wrapper, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fixtureData.bin}:${process.env.PATH}`,
      XDG_STATE_HOME: path.join(fixtureData.directory, 'state'), NODE_ARGS_FILE: fixtureData.argsFile,
      FLOCK_ARGS_FILE: fixtureData.lockArgsFile, HOME: path.join(fixtureData.directory, 'home'), ...env },
  })
}

test('QA wrapper 只接受有序 PR/SHA 参数并共用 CI 锁路径', async () => {
  await fixture(async (f) => {
    const result = run(f, ['--pr', '211', '--sha', sha], { GITHUB_TOKEN: 'must-not-pass' })
    assert.equal(result.status, 0, result.stderr)
    const nodeArgs = await readFile(f.argsFile, 'utf8')
    const lockArgs = await readFile(f.lockArgsFile, 'utf8')
    assert.match(nodeArgs, /github-pr-qa-poll\.mjs\n--pr\n211\n--sha\n/)
    assert.match(nodeArgs, new RegExp(`${sha}\\n$`))
    assert.match(lockArgs, /--nonblock\n--exclusive\n--conflict-exit-code\n75\n[^\n]*\/sellyond\/github-pr-ci\.lock\n/s)
    assert.doesNotMatch(`${nodeArgs}\n${lockArgs}`, /must-not-pass/)
  })
})

test('QA wrapper 在加锁或启动 Node 前拒绝空值、乱序、重复及非小写 SHA', async () => {
  await fixture(async (f) => {
    for (const args of [[], ['--pr', ''], ['--pr', '211'], ['--sha', sha, '--pr', '211'],
      ['--pr', '0', '--sha', sha], ['--pr', '211', '--sha', 'A'.repeat(40)],
      ['--pr', '211', '--sha', sha, '--pr', '211'], ['--pr', '9999999999999999', '--sha', sha]]) {
      const result = run(f, args)
      assert.equal(result.status, 2)
      await assert.rejects(readFile(f.argsFile))
      await assert.rejects(readFile(f.lockArgsFile))
    }
  })
})
