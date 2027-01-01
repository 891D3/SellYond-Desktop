import assert from 'node:assert/strict'
import test from 'node:test'
import { canPromoteCiCache } from './local-ci-cache-policy.mjs'

const synchronizedMain = {
  branch: 'main',
  isPrCi: false,
  headSha: '',
  upstreamRef: 'origin/main',
  currentSha: 'a'.repeat(40),
  upstreamSha: 'a'.repeat(40),
  worktreeClean: true,
}

test('只允许干净且精确同步 origin/main 的普通 CI 预热缓存', () => {
  assert.equal(canPromoteCiCache(synchronizedMain), true)
})

test('PR、非 main、脏工作树、不同 SHA 或非 origin/main 上游均不能预热', () => {
  for (const override of [
    { branch: 'agent/feature' },
    { isPrCi: true },
    { headSha: 'b'.repeat(40) },
    { upstreamRef: 'origin/feature' },
    { currentSha: 'b'.repeat(40) },
    { worktreeClean: false },
  ]) {
    assert.equal(canPromoteCiCache({ ...synchronizedMain, ...override }), false, JSON.stringify(override))
  }
})
