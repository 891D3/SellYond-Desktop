import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findLanCiCheck, findLanCiFailure, findLanCiSuccess, lanCiCheckUrl, lanCiCheckName } from './lan-ci-status.mjs'

/**
 * lan-ci-status 解析回归：断言对象是真实 `gh pr view --json statusCheckRollup`
 * 返回的检查项形状（StatusContext / CheckRun 两种 __typename），
 * 非法形状一律按“条件不满足”处理（fail closed），不抛错。
 */

/** 真实 StatusContext 形状（gh statusCheckRollup 内的一项）。 */
const statusContextFailure = {
  __typename: 'StatusContext',
  context: 'ci/lan-runner',
  state: 'FAILURE',
  targetUrl: 'https://github.com/891D3/SellYond/actions/runs/1234',
}

/** 真实 CheckRun 形状（gh statusCheckRollup 内的一项）。 */
const checkRunFailure = {
  __typename: 'CheckRun',
  name: 'ci/lan-runner',
  status: 'COMPLETED',
  conclusion: 'FAILURE',
  detailsUrl: 'https://github.com/891D3/SellYond/actions/runs/5678',
}

test('StatusContext：FAILURE/ERROR 判定为明确失败，其余 state 不算', () => {
  assert.ok(findLanCiFailure([statusContextFailure]))
  assert.ok(findLanCiFailure([{ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'ERROR' }]))
  assert.equal(findLanCiFailure([{ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'SUCCESS' }]), null)
  assert.equal(findLanCiFailure([{ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'PENDING' }]), null)
  assert.equal(findLanCiFailure([{ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'EXPECTED' }]), null)
})

test('CheckRun：COMPLETED + FAILURE/CANCELLED/TIMED_OUT 判定失败；未完成不算', () => {
  assert.ok(findLanCiFailure([checkRunFailure]))
  assert.ok(findLanCiFailure([{ ...checkRunFailure, conclusion: 'CANCELLED' }]))
  assert.ok(findLanCiFailure([{ ...checkRunFailure, conclusion: 'TIMED_OUT' }]))
  // 未完成（如 IN_PROGRESS/QUEUED）不算失败信号。
  assert.equal(findLanCiFailure([{ ...checkRunFailure, status: 'IN_PROGRESS' }]), null)
  assert.equal(findLanCiFailure([{ ...checkRunFailure, conclusion: 'NEUTRAL' }]), null)
  assert.equal(findLanCiFailure([{ ...checkRunFailure, conclusion: 'SKIPPED' }]), null)
})

test('成功判定：StatusContext SUCCESS 与 CheckRun COMPLETED+SUCCESS；同一 rollup 可混合两种形状', () => {
  assert.ok(findLanCiSuccess([{ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'SUCCESS' }]))
  assert.ok(findLanCiSuccess([{ ...checkRunFailure, conclusion: 'SUCCESS' }]))
  assert.equal(findLanCiSuccess([checkRunFailure]), null)
  // 混合 rollup：只定位 lan-runner 那一项，其他检查项不影响判定。
  const mixed = [
    { __typename: 'CheckRun', name: 'other-check', status: 'COMPLETED', conclusion: 'FAILURE' },
    statusContextFailure,
  ]
  assert.equal(findLanCiCheck(mixed)?.context, lanCiCheckName)
  assert.ok(findLanCiFailure(mixed))
})

test('fail closed：空/缺项/未知 __typename/非法输入都不算失败或成功，不抛错', () => {
  assert.equal(findLanCiCheck([]), null)
  assert.equal(findLanCiCheck(null), null)
  assert.equal(findLanCiCheck('not-an-array'), null)
  assert.equal(findLanCiFailure([]), null)
  assert.equal(findLanCiFailure([{ __typename: 'StatusContext', context: 'other', state: 'FAILURE' }]), null)
  assert.equal(findLanCiFailure([{ __typename: 'Unknown', context: 'ci/lan-runner', state: 'FAILURE' }]), null)
  assert.equal(findLanCiFailure([{ context: 'ci/lan-runner', state: 'FAILURE' }]), null)
  assert.equal(findLanCiSuccess([{ name: 'ci/lan-runner', status: 'COMPLETED', conclusion: 123 }]), null)
})

test('run/job 链接：StatusContext 用 targetUrl，CheckRun 用 detailsUrl，缺失/非法返回 null', () => {
  assert.equal(lanCiCheckUrl(statusContextFailure), 'https://github.com/891D3/SellYond/actions/runs/1234')
  assert.equal(lanCiCheckUrl(checkRunFailure), 'https://github.com/891D3/SellYond/actions/runs/5678')
  assert.equal(lanCiCheckUrl({ __typename: 'StatusContext', context: 'ci/lan-runner', state: 'FAILURE' }), null)
  assert.equal(lanCiCheckUrl({ targetUrl: 'javascript:alert(1)' }), null)
  assert.equal(lanCiCheckUrl(null), null)
})
