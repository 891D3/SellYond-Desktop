import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { hasProofOfWork, loginStatusError, meetsRegistrationPasswordPolicy } from './registration-domain.js'
import { runtimeConfigFromEnvironment } from './config.js'

test('registration password policy accepts 6–128 characters with all four classes', () => {
  assert.equal(meetsRegistrationPasswordPolicy('Ab1@xy'), true)
  assert.equal(meetsRegistrationPasswordPolicy('Ab1@'), false)
  assert.equal(meetsRegistrationPasswordPolicy('Ab1@' + 'x'.repeat(124)), true)
  assert.equal(meetsRegistrationPasswordPolicy('Ab1@' + 'x'.repeat(125)), false)
  assert.equal(meetsRegistrationPasswordPolicy('abcdef'), false)
  assert.equal(meetsRegistrationPasswordPolicy('ABC123'), false)
  assert.equal(meetsRegistrationPasswordPolicy('Ab1xxx'), false)
})

test('login status errors keep pending and rejected users separate from credentials', () => {
  assert.deepEqual(loginStatusError('pending_email_verification'), {
    code: 'email_not_verified', status: 403, canResend: true,
  })
  assert.equal(loginStatusError('pending_approval')?.code, 'account_pending_approval')
  assert.equal(loginStatusError('rejected')?.code, 'account_rejected')
  assert.equal(loginStatusError('disabled')?.code, 'account_disabled')
  assert.equal(loginStatusError('active'), null)
})

test('proof-of-work checks leading zero bits in the supplied digest', () => {
  const digest = createHash('sha256').update('sellYond proof').digest('hex')
  assert.equal(hasProofOfWork(digest, 0), true)
  assert.equal(hasProofOfWork(digest, 1), digest.startsWith('0'))
  assert.equal(hasProofOfWork(digest, 9), digest.startsWith('00') && Number.parseInt(digest[2]!, 16) < 8)
  assert.equal(hasProofOfWork('not-a-digest', 0), false)
  assert.equal(hasProofOfWork(digest, 33), false)
})

test('SIGNUPS_DISABLED and invite-code emergency override parse case-insensitively', () => {
  const runtime = runtimeConfigFromEnvironment({ SIGNUPS_DISABLED: 'TRUE', INVITE_CODES_DISABLED: 'on', CAPTCHA_PROVIDER: 'aliyun_captcha' })
  assert.equal(runtime.signupsDisabled, true)
  assert.equal(runtime.inviteCodesDisabled, true)
  assert.equal(runtime.captchaProvider, 'aliyun_captcha')
})
