import { test } from 'node:test'
import assert from 'node:assert/strict'
import { userFacingError } from '../../src/lib/user-facing-error.ts'

test('desktop upstream codes and unknown backend codes use safe Chinese fallback', () => {
  assert.equal(userFacingError(new Error('desktop_upstream_error:RAW_BACKEND_SENTINEL')), '请求未能完成，请稍后重试。')
  assert.equal(userFacingError(new Error('unmapped_backend_code')), '请求未能完成，请稍后重试。')
})

test('known Chinese request messages remain readable', () => {
  assert.equal(userFacingError(new Error('供应商资料暂时无法读取。')), '供应商资料暂时无法读取。')
})
