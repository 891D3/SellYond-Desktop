import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const wrapper = path.join(repoRoot, 'ops/ci/run-github-pr-ci-poll.sh')
const sha = 'f'.repeat(40)

async function withFixture(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-ci-wrapper-test-'))
  const bin = path.join(directory, 'bin')
  const nodeArgs = path.join(directory, 'node-args')
  const flockArgs = path.join(directory, 'flock-args')
  const output = path.join(directory, 'wrapper-output')
  await import('node:fs/promises').then(({ mkdir }) => mkdir(bin))
  await writeFile(path.join(bin, 'node'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$NODE_ARGS_FILE"\n`)
  await chmod(path.join(bin, 'node'), 0o700)
  await writeFile(path.join(bin, 'flock'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$FLOCK_ARGS_FILE"\n[ "${'${'}FLOCK_BUSY:-0}" = 1 ] && exit 75\nshift 5\nexec "$@"\n`)
  await chmod(path.join(bin, 'flock'), 0o700)
  try {
    await run({ directory, bin, nodeArgs, flockArgs, output })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function invoke(fixture, args, extraEnvironment = {}) {
  return spawnSync('/bin/bash', [wrapper, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fixture.bin}:${process.env.PATH}`,
      XDG_STATE_HOME: path.join(fixture.directory, 'state'),
      NODE_ARGS_FILE: fixture.nodeArgs,
      FLOCK_ARGS_FILE: fixture.flockArgs,
      ...extraEnvironment,
    },
  })
}

async function contentsIfPresent(file) {
  try { return await readFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

test('可信 wrapper 无参数保留 timer 调用，精确模式仅转发 allowlist 参数', async () => {
  await withFixture(async (fixture) => {
    const timer = invoke(fixture, [])
    assert.equal(timer.status, 0, timer.stderr)
    const timerArgs = await contentsIfPresent(fixture.nodeArgs)
    assert.match(timerArgs, /github-pr-ci-poll\.mjs\n$/)
    assert.doesNotMatch(timerArgs, /--pr|--sha/)

    const selected = invoke(fixture, ['--pr', '211', '--sha', sha], {
      GITHUB_TOKEN: 'secret-env-value-must-not-be-logged-or-forwarded',
      SELLYOND_GITHUB_CI_PRIVATE_KEY_PATH: '/private/secret/path',
    })
    assert.equal(selected.status, 0, selected.stderr)
    const forwarded = await contentsIfPresent(fixture.nodeArgs)
    assert.match(forwarded, /--pr\n211\n--sha\n/)
    assert.ok(forwarded.includes(sha))
    assert.doesNotMatch(forwarded, /secret-env-value|private\/secret/)
    const lockedInvocation = await contentsIfPresent(fixture.flockArgs)
    assert.match(lockedInvocation, /--nonblock\n--exclusive\n--conflict-exit-code\n75/)
    assert.match(lockedInvocation, /--pr\n211\n--sha\n/)
    assert.doesNotMatch(`${forwarded}\n${lockedInvocation}`, /secret-env-value|private\/secret/)
  })
})

test('wrapper 拒绝不完整、重复、乱序和未知参数且不将其传入 Node', async () => {
  await withFixture(async (fixture) => {
    for (const args of [
      ['--pr', '211'], ['--sha', sha], ['--pr', '211', '--sha', sha, '--pr', '4'],
      ['--pr', '211', '--sha', sha, '--unknown'], ['--sha', sha, '--pr', '211'],
      ['--pr', '0', '--sha', sha], ['--pr', '211', '--sha', 'bad'],
    ]) {
      const result = invoke(fixture, args)
      assert.equal(result.status, 2)
      assert.equal(await contentsIfPresent(fixture.nodeArgs), null)
      assert.equal(await contentsIfPresent(fixture.flockArgs), null)
      assert.doesNotMatch(result.stderr, /bad|unknown/)
    }
  })
})

test('wrapper 保留 flock 忙碌退出码并且不会启动 Node', async () => {
  await withFixture(async (fixture) => {
    const result = invoke(fixture, ['--pr', '211', '--sha', sha], { FLOCK_BUSY: '1' })
    assert.equal(result.status, 75)
    assert.equal(await contentsIfPresent(fixture.nodeArgs), null)
    assert.match(await contentsIfPresent(fixture.flockArgs), /--pr\n211\n--sha\n/)
  })
})
