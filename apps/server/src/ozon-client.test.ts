import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { test } from 'node:test'
import { AppError } from './errors.js'
import { normalizeOzonProductStatus, OzonClient, OzonReportUrlRejection } from './ozon-client.js'

const credentials = { clientId: 'synthetic-client', apiKey: 'synthetic-api-key' }
const configuredDefaultOrigin = 'https://api-seller.ozon.ru'

function testClient(testApiOrigin: string, fetcher?: (input: URL, init: RequestInit) => Promise<Response>, observer?: (observation: import('./ozon-client.js').OzonObservation) => void) {
  return new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin }, fetcher, observer)
}

function internalLabelDownload(client: OzonClient) {
  const internal = client as unknown as {
    downloadPackageLabel(url: string, options?: { onDiagnostic?: (value: import('./ozon-client.js').OzonPackageLabelDiagnostic) => void }): Promise<{ contentType: 'application/pdf'; pdf: Buffer; upstreamStatus: number }>
  }
  return internal.downloadPackageLabel.bind(client)
}

function internalLabelTaskGet(client: OzonClient) {
  const internal = client as unknown as {
    getPackageLabelTask(credentials: { clientId: string; apiKey: string }, taskId: number): Promise<unknown>
  }
  return internal.getPackageLabelTask.bind(client)
}

/** 为 native fetch 集成测试绑定随机端口的 IPv4 loopback 服务。 */
async function listenLoopback(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

/** 测试结束时等待服务端连接关闭，避免留下监听端口。 */
async function closeServer(server: Server) {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}

/** 注入只返回合成响应的 fetcher，验证生产默认 origin 而不发出任何网络请求。 */
test('default production transport uses the owner-confirmed HTTPS origin and fixed Seller API contract', async () => {
  const observed: string[] = []
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url, init) => {
    observed.push(url.href)
    assert.equal(url.origin, 'https://api-seller.ozon.ru')
    assert.equal(init.method, 'POST')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('client-id'), credentials.clientId)
    assert.equal(headers.get('api-key'), credentials.apiKey)
    assert.equal(headers.get('content-type'), 'application/json')
    if (url.pathname === '/v1/roles') return Response.json({ expires_at: '2027-01-01T00:00:00Z' })
    if (url.pathname === '/v1/seller/info') return Response.json({ company: { name: 'Synthetic seller' } })
    if (url.pathname === '/v3/product/list') return Response.json({ result: { items: [], last_id: '' } })
    if (url.pathname === '/v3/product/info/list') return Response.json({ items: [] })
    throw new Error(`Unexpected Ozon endpoint: ${url.pathname}`)
  })

  await client.verifyCredentials(credentials)
  await client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 })
  await client.listProducts(credentials, { visibility: 'ALL', lastId: '', limit: 100 })
  await client.productInfoList(credentials, ['5001'])

  assert.deepEqual(observed, [
    'https://api-seller.ozon.ru/v1/roles',
    'https://api-seller.ozon.ru/v1/seller/info',
    'https://api-seller.ozon.ru/v3/product/list',
    'https://api-seller.ozon.ru/v3/product/list',
    'https://api-seller.ozon.ru/v3/product/info/list',
  ])
})

test('package label uses the current create/get API contract and keeps PDF bytes in memory', async () => {
  const pdf = Buffer.from('%PDF-1.4 synthetic label')
  const requests: Array<{ url: string; method: string; body: unknown; hasCredentials: boolean }> = []
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  const client = new OzonClient({ sellerApiOrigin: 'https://api.seller.lotmi.cn', testApiOrigin: 'http://127.0.0.1:8791' }, async (url, init) => {
    const headers = new Headers(init.headers)
    requests.push({
      url: url.href,
      method: String(init.method),
      body: init.body ? JSON.parse(String(init.body)) : null,
      hasCredentials: headers.has('client-id') || headers.has('api-key'),
    })
    if (url.pathname === '/v3/posting/fbs/package-label/create') {
      assert.equal(headers.get('client-id'), credentials.clientId)
      assert.equal(headers.get('api-key'), credentials.apiKey)
      return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    }
    if (url.pathname === '/v2/posting/fbs/package-label/get') {
      assert.equal(headers.get('client-id'), credentials.clientId)
      assert.equal(headers.get('api-key'), credentials.apiKey)
      return Response.json({ status: { code: 'completed' }, file_url: 'http://127.0.0.1:8791/temporary/signed.pdf?token=synthetic' })
    }
    assert.equal(url.href, 'http://127.0.0.1:8791/temporary/signed.pdf?token=synthetic')
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
  })

  const result = await client.packageLabels(credentials, ['SYNTH-LABEL-1'], {
    maxRetries: 0,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })
  assert.deepEqual(requests, [
    { url: 'http://127.0.0.1:8791/v3/posting/fbs/package-label/create', method: 'POST', body: { posting_numbers: ['SYNTH-LABEL-1'] }, hasCredentials: true },
    { url: 'http://127.0.0.1:8791/v2/posting/fbs/package-label/get', method: 'POST', body: { task_id: 5819327210249 }, hasCredentials: true },
    { url: 'http://127.0.0.1:8791/temporary/signed.pdf?token=synthetic', method: 'GET', body: null, hasCredentials: false },
  ])
  assert.equal(result.contentType, 'application/pdf')
  assert.equal(result.upstreamStatus, 200)
  assert.deepEqual(result.pdf, pdf)
  assert.equal('fileUrl' in result, false)
  assert.deepEqual(diagnostics.map(({ endpoint, host, httpStatus, contentType, jsonTopLevelKeys, pdfMagicValid, byteLength }) => ({ endpoint, host, httpStatus, contentType, jsonTopLevelKeys, pdfMagicValid, byteLength })), [
    { endpoint: '/v3/posting/fbs/package-label/create', host: undefined, httpStatus: 200, contentType: 'application/json', jsonTopLevelKeys: ['tasks'], pdfMagicValid: undefined, byteLength: undefined },
    { endpoint: '/v2/posting/fbs/package-label/get', host: undefined, httpStatus: 200, contentType: 'application/json', jsonTopLevelKeys: ['file_url', 'status'], pdfMagicValid: undefined, byteLength: undefined },
    { endpoint: 'file-download', host: 'http://127.0.0.1:8791', httpStatus: 200, contentType: 'application/pdf', jsonTopLevelKeys: undefined, pdfMagicValid: true, byteLength: pdf.length },
  ])
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic|signed\.pdf/)
})

test('package label polls the same task while Ozon reports pending or in_progress', async () => {
  const pdf = Buffer.from('%PDF-1.4 polling label')
  const getBodies: unknown[] = []
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let getCalls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://127.0.0.1:8791' }, async (url, init) => {
    if (url.pathname === '/v3/posting/fbs/package-label/create') return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    if (url.pathname === '/v2/posting/fbs/package-label/get') {
      getCalls += 1
      getBodies.push(JSON.parse(String(init.body)))
      // 真实 get 在生成完成前返回 pending/in_progress，且 file_url 为空串或 null。
      if (getCalls === 1) return Response.json({ status: { code: 'pending' }, file_url: '' })
      if (getCalls === 2) return Response.json({ status: { code: 'in_progress' }, file_url: null })
      return Response.json({ status: { code: 'completed' }, file_url: 'http://127.0.0.1:8791/polled-label.pdf' })
    }
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
  }, () => {})

  const result = await client.packageLabels(credentials, ['SYNTH-LABEL-POLL'], {
    pollDelayMs: 1,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })
  assert.deepEqual(result.pdf, pdf)
  assert.equal(getCalls, 3)
  // 轮询复用同一个 task_id，不会为同一批货件重复创建任务。
  assert.deepEqual(getBodies, [{ task_id: 5819327210249 }, { task_id: 5819327210249 }, { task_id: 5819327210249 }])
  const getStatuses = diagnostics
    .filter((diagnostic) => diagnostic.endpoint === '/v2/posting/fbs/package-label/get')
    .map(({ statusCode, fileUrlPresent }) => ({ statusCode, fileUrlPresent }))
  assert.deepEqual(getStatuses, [
    { statusCode: 'pending', fileUrlPresent: false },
    { statusCode: 'in_progress', fileUrlPresent: false },
    { statusCode: 'completed', fileUrlPresent: true },
  ])
  assert.doesNotMatch(JSON.stringify(diagnostics), /polled-label|signature/)
  result.pdf.fill(0)
})

test('package label reports a retryable pending state when the task is still generating', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let getCalls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 77, task_type: 'small_label' }] })
    getCalls += 1
    return Response.json({ status: { code: 'in_progress' }, file_url: '' })
  }, () => {})

  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-WAIT'], {
    pollDelayMs: 1,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_pending'
    && error.status === 409 && error.upstreamStatus === 200)
  // 默认上限为首次读取加两次轮询，之后返回可重试状态而不是继续占住请求。
  assert.equal(getCalls, 3)
  assert.ok(diagnostics.some(({ statusCode }) => statusCode === 'in_progress'))
})

test('package label rejects a completed task that never exposes a label file', async () => {
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    return Response.json({ status: { code: 'completed' } })
  }, () => {})
  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-NO-FILE'], { maxRetries: 0 }), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_response' && error.status === 503)
})

test('package label maps a get response that only carries an upstream error and no status', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    return Response.json({ error: { code: 'LABEL_FORMAT_INVALID', message: 'synthetic upstream detail' } })
  }, () => {})

  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-ERROR-ONLY'], {
    maxRetries: 0,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_task_failed'
    && error.status === 503 && error.upstreamStatus === 200)
  const getDiagnostic = diagnostics.find(({ endpoint }) => endpoint === '/v2/posting/fbs/package-label/get')
  assert.equal(getDiagnostic?.errorCode, 'LABEL_FORMAT_INVALID')
  assert.equal(getDiagnostic?.statusCode, undefined)
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic upstream detail/)
})

test('package label accepts an omitted task_type and normalizes documented status casing', async () => {
  const pdf = Buffer.from('%PDF-1.5 casing label')
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://127.0.0.1:8791' }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249 }] })
    if (url.pathname.endsWith('/get')) return Response.json({ status: { code: 'COMPLETED' }, file_url: 'http://127.0.0.1:8791/casing-label.pdf' })
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
  }, () => {})

  const created = await client.createPackageLabelTasks(credentials, ['SYNTH-LABEL-CASE'])
  assert.deepEqual(created.tasks.map(({ taskId, taskType }) => ({ taskId, taskType })), [{ taskId: 5819327210249, taskType: null }])
  const result = await client.packageLabels(credentials, ['SYNTH-LABEL-CASE'], { maxRetries: 0 })
  assert.deepEqual(result.pdf, pdf)
  result.pdf.fill(0)
})

test('package label rejects a get response without any documented status or error signal and reports the structure', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let payload: Record<string, unknown> = { status: { code: 'queued' } }
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    return Response.json(payload)
  }, () => {})
  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-UNKNOWN-STATUS'], {
    maxRetries: 0,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_invalid_response'
    && error.status === 503 && error.upstreamStatus === 200)
  // 先记录上游实际结构，再记录应用侧拒绝码，便于区分“非 JSON”和“字段不符合合同”。
  const getDiagnostics = diagnostics
    .filter(({ endpoint }) => endpoint === '/v2/posting/fbs/package-label/get')
    .map(({ statusCode, jsonTopLevelKeys, errorCode }) => ({ statusCode, jsonTopLevelKeys, errorCode }))
  assert.deepEqual(getDiagnostics, [
    { statusCode: 'queued', jsonTopLevelKeys: ['status'], errorCode: null },
    { statusCode: undefined, jsonTopLevelKeys: ['status'], errorCode: 'ozon_package_label_invalid_response' },
  ])

  // file_url 只在省略、null、空串或非空字符串时可接受；其他类型无法安全下载，仍按无效响应拒绝。
  payload = { status: { code: 'completed' }, file_url: 42 }
  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-BAD-FILE-URL'], { maxRetries: 0 }), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_response')
})

test('package label maps Ozon not-ready errors and diagnostics omit raw error messages', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => {
    calls += 1
    return Response.json({ error: { code: 'POSTINGS_NOT_READY', message: "The next postings aren't ready." } }, { status: 400 })
  }, () => {})

  await assert.rejects(client.createPackageLabelTasks(credentials, ['SYNTH-LABEL-NOT-READY'], {
    maxRetries: 0,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError
    && error.code === 'ozon_package_label_not_ready' && error.status === 409 && error.upstreamStatus === 400)
  assert.equal(calls, 1)
  assert.deepEqual(diagnostics, [{
    endpoint: '/v3/posting/fbs/package-label/create',
    httpStatus: 400,
    contentType: 'application/json',
    jsonTopLevelKeys: ['error'],
    errorCode: 'POSTINGS_NOT_READY',
  }])
  assert.doesNotMatch(JSON.stringify(diagnostics), /The next postings aren't ready/i)
})

test('package label retries a not-ready create exactly once after the configured 15 second delay', async () => {
  let createCalls = 0
  let getCalls = 0
  const pdf = Buffer.from('%PDF-1.7 retry label')
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://127.0.0.1:8791' }, async (url) => {
    if (url.pathname.endsWith('/create')) {
      createCalls += 1
      if (createCalls === 1) return Response.json({ error: { code: 'POSTINGS_NOT_READY', message: 'synthetic not ready' } }, { status: 400 })
      return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    }
    if (url.pathname.endsWith('/get')) {
      getCalls += 1
      return Response.json({ status: { code: 'completed' }, file_url: 'http://127.0.0.1:8791/retry-label.pdf' })
    }
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
  }, () => {})
  const startedAt = Date.now()
  let result = await client.packageLabels(credentials, ['SYNTH-LABEL-RETRY'])
  assert.ok(Date.now() - startedAt >= 14_900)
  assert.equal(createCalls, 2)
  assert.equal(getCalls, 1)
  assert.deepEqual(result.pdf, pdf)
  result.pdf.fill(0)
})

test('package label honors Retry-After for one retry and can disable retries for smoke requests', async () => {
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => {
    calls += 1
    return Response.json({ error: { code: 'RATE_LIMIT', message: 'synthetic throttling detail' } }, { status: 429, headers: { 'Retry-After': '0' } })
  }, () => {})

  await assert.rejects(client.createPackageLabelTasks(credentials, ['SYNTH-LABEL-429']), (error: unknown) =>
    error instanceof AppError && error.code === 'channel_ozon_rate_limited' && error.status === 429)
  assert.equal(calls, 2)

  calls = 0
  await assert.rejects(client.createPackageLabelTasks(credentials, ['SYNTH-LABEL-ONE-SHOT'], { maxRetries: 0 }), (error: unknown) =>
    error instanceof AppError && error.code === 'channel_ozon_rate_limited')
  assert.equal(calls, 1)
})

test('Retry-After seconds are honored up to the bounded retry ceiling', async () => {
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => {
    calls += 1
    if (calls === 1) return Response.json({ error: { code: 'RATE_LIMIT' } }, { status: 429, headers: { 'Retry-After': '1' } })
    return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
  }, () => {})
  const startedAt = Date.now()
  const result = await client.createPackageLabelTasks(credentials, ['SYNTH-LABEL-RETRY-AFTER'])
  assert.equal(result.tasks.length, 1)
  assert.equal(calls, 2)
  assert.ok(Date.now() - startedAt >= 900)
})

test('package label rejects malformed task and non-PDF download responses without exposing their content', async () => {
  const malformedTask = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => Response.json({ tasks: [{ task_id: 'not-an-int', task_type: 'small_label' }] }))
  await assert.rejects(malformedTask.createPackageLabelTasks(credentials, ['SYNTH-LABEL-INVALID']), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_response')

  const getClient = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://127.0.0.1:8791' }, async (url) => {
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    if (url.pathname.endsWith('/get')) return Response.json({ status: { code: 'completed' }, file_url: 'http://127.0.0.1:8791/not-pdf' })
    return new Response('synthetic private content', { headers: { 'content-type': 'text/plain' } })
  })
  await assert.rejects(getClient.packageLabels(credentials, ['SYNTH-LABEL-NON-PDF'], { maxRetries: 0 }), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_response')
})

test('package label get errors stay sanitized and diagnostics never retain the file URL or upstream body', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    calls += 1
    if (url.pathname.endsWith('/create')) return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
    return Response.json({ error: { code: 'LABEL_TASK_FAILED', message: 'signed secret buyer data' }, file_url: 'https://ozon.ru/private?signature=secret' }, { status: 400 })
  }, () => {})
  await assert.rejects(client.packageLabels(credentials, ['SYNTH-LABEL-GET-ERROR'], {
    maxRetries: 0,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_request_rejected'
    && !error.message.includes('signed') && !error.message.includes('secret'))
  assert.equal(calls, 2)
  assert.ok(diagnostics.some((diagnostic) => diagnostic.errorCode === 'LABEL_TASK_FAILED'))
  assert.doesNotMatch(JSON.stringify(diagnostics), /signed|secret|buyer data|private/)
})

test('package label download rejects third-party and cross-host redirects before fetching the target', async () => {
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let targetFetched = false
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.hostname === 'ozon.ru') return new Response(null, { status: 302, headers: { location: 'https://third-party.example/private?token=secret' } })
    targetFetched = true
    return new Response('%PDF-1.4')
  }, () => {})
  await assert.rejects(internalLabelDownload(client)('https://ozon.ru/private?signature=secret', {
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_redirect_rejected'
    && !error.message.includes('third-party') && !error.message.includes('secret'))
  assert.equal(targetFetched, false)
  assert.deepEqual(diagnostics, [{
    endpoint: 'file-download-redirect',
    host: 'https://third-party.example',
    httpStatus: 302,
    contentType: null,
    errorCode: 'ozon_package_label_redirect_rejected',
  }])
})

test('package label download allows only the owner-approved exact static host and never follows same-host redirects', async () => {
  const pdf = Buffer.from('%PDF-1.7 approved host')
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url, init) => {
    calls += 1
    assert.equal(url.hostname, 'ir-21.ozonstatic.cn')
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'manual')
    assert.equal(new Headers(init.headers).has('api-key'), false)
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
  }, () => {})
  const result = await internalLabelDownload(client)('https://ir-21.ozonstatic.cn/synthetic/path?signature=synthetic', {
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })
  assert.deepEqual(result.pdf, pdf)
  assert.deepEqual(diagnostics, [{
    endpoint: 'file-download',
    host: 'https://ir-21.ozonstatic.cn',
    httpStatus: 200,
    contentType: 'application/pdf',
    pdfMagicValid: true,
    byteLength: pdf.length,
  }])
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic|signature|path/)
  assert.equal(calls, 1)
  result.pdf.fill(0)

  let redirectTargetFetched = false
  const redirectDiagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  const redirectingClient = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
    if (url.hostname === 'ir-21.ozonstatic.cn') {
      return new Response(null, { status: 302, headers: { location: 'https://ir-21.ozonstatic.cn/next?signature=synthetic' } })
    }
    redirectTargetFetched = true
    return new Response('%PDF-1.7')
  }, () => {})
  await assert.rejects(internalLabelDownload(redirectingClient)('https://ir-21.ozonstatic.cn/synthetic/path', {
    onDiagnostic: (diagnostic) => redirectDiagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_redirect_rejected'
    && !error.message.includes('synthetic') && !error.message.includes('next'))
  assert.equal(redirectTargetFetched, false)
  assert.deepEqual(redirectDiagnostics, [{
    endpoint: 'file-download-redirect',
    host: 'https://ir-21.ozonstatic.cn',
    httpStatus: 302,
    contentType: null,
    errorCode: 'ozon_package_label_redirect_rejected',
  }])
})

test('package label download rejects unapproved static host lookalikes before a network request', async () => {
  let calls = 0
  const diagnostics: import('./ozon-client.js').OzonPackageLabelDiagnostic[] = []
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => {
    calls += 1
    return new Response('%PDF-1.7')
  }, () => {})
  await assert.rejects(internalLabelDownload(client)('https://ir-22.ozonstatic.cn/synthetic?signature=synthetic', {
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  }), (error: unknown) => error instanceof AppError && error.code === 'ozon_package_label_download_url_rejected'
    && !error.message.includes('ozonstatic') && !error.message.includes('signature'))
  assert.equal(calls, 0)
  assert.deepEqual(diagnostics, [{
    endpoint: 'file-download',
    host: 'https://ir-22.ozonstatic.cn',
    httpStatus: null,
    contentType: null,
    errorCode: 'ozon_package_label_download_url_rejected',
  }])
})

test('package label PDF byte limit is enforced before the body is retained', async () => {
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => new Response(Buffer.from('%PDF-short'), {
    headers: { 'content-type': 'application/pdf', 'content-length': String(15 * 1024 * 1024 + 1) },
  }), () => {})
  await assert.rejects(internalLabelDownload(client)('https://ozon.ru/short.pdf'), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_size_limit_exceeded'
      && !error.message.includes('short.pdf'))
})

test('package label task methods validate count and task identifiers before sending requests', async () => {
  let calls = 0
  const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async () => {
    calls += 1
    return Response.json({ tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] })
  }, () => {})

  await assert.rejects(client.createPackageLabelTasks(credentials, Array.from({ length: 21 }, (_, index) => `SYNTH-${index}`)), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_input')
  await assert.rejects(internalLabelTaskGet(client)(credentials, 0), (error: unknown) =>
    error instanceof AppError && error.code === 'ozon_package_label_invalid_input')
  assert.equal(calls, 0)
})

test('product details keep image arrays in source order and never substitute images for a missing primary image', async () => {
  const client = testClient('http://127.0.0.1:8791', async (url) => {
    assert.equal(url.pathname, '/v3/product/info/list')
    return Response.json({ items: [
      { id: 5001, images: ['https://cdn.example.test/first.jpg', 'https://cdn.example.test/second.jpg'] },
      { id: 5002, primary_image: ['invalid-url', 'https://cdn.example.test/main.jpg'], images: ['https://cdn.example.test/second.jpg', 'https://cdn.example.test/first.jpg'] },
    ] })
  })
  const products = await client.productInfoList(credentials, ['5001', '5002'])
  assert.equal(products[0]?.primaryImageUrl, null)
  assert.deepEqual(products[0]?.imageUrls, ['https://cdn.example.test/first.jpg', 'https://cdn.example.test/second.jpg'])
  assert.equal(products[1]?.primaryImageUrl, 'https://cdn.example.test/main.jpg')
  assert.deepEqual(products[1]?.imageUrls, ['https://cdn.example.test/second.jpg', 'https://cdn.example.test/first.jpg'])
})

test('Ozon list method fixes the endpoint, maps the typed response, and bounds limit', async () => {
  let callCount = 0
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    callCount += 1
    assert.equal(url.href, 'http://127.0.0.1:8791/v3/product/list')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('client-id'), credentials.clientId)
    assert.equal(new Headers(init.headers).get('api-key'), credentials.apiKey)
    assert.deepEqual(JSON.parse(String(init.body)), {
      filter: { visibility: 'IN_SALE' }, last_id: '', limit: 1000,
    })
    return Response.json({ result: { items: [{ product_id: 5001, offer_id: 'SELLER-OFFER', sku: 7001 }], last_id: '' } })
  })
  const result = await client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 1000 })
  assert.deepEqual(result, {
    items: [{ productId: '5001', offerId: 'SELLER-OFFER', platformProductSku: '7001' }], nextCursor: '',
  })
  await assert.rejects(client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 1001 }),
    (error: unknown) => error instanceof AppError && error.code === 'ozon_products_invalid_input')
  assert.equal(callCount, 1)
})

test('invalid, zero, missing and noncanonical SKU values remain unknown without rejecting the base listing', async () => {
  const client = testClient('http://127.0.0.1:8791', async () => Response.json({ result: { items: [
    { product_id: '5001', offer_id: 'valid-sku', sku: '9223372036854775807' },
    { product_id: '5002', offer_id: 'zero-sku', sku: 0 },
    { product_id: '5003', offer_id: 'missing-sku' },
    { product_id: '5004', offer_id: 'noncanonical-sku', sku: '07001' },
    { product_id: '5005', offer_id: 'overflow-sku', sku: '9223372036854775808' },
  ], last_id: '' } }))
  const result = await client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 10 })
  assert.deepEqual(result.items.map((item) => item.platformProductSku), ['9223372036854775807', null, null, null, null])
})

test('content rating response ignores invalid SKU rows and rejects nonpositive request SKUs', async () => {
  let calls = 0
  const client = testClient('http://127.0.0.1:8791', async () => {
    calls += 1
    return Response.json({ products: [
      { sku: '7001', rating: 75 }, { sku: '0', rating: 99 }, { sku: '07001', rating: 99 },
    ] })
  })
  const result = await client.contentRatings(credentials, ['7001'])
  assert.deepEqual(result.value, [{ sku: '7001', rating: '75' }])
  await assert.rejects(client.contentRatings(credentials, ['0']),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_invalid_input')
  assert.equal(calls, 1)
})

test('warehouse, FBO, review and content rating failures preserve HTTP status with sanitized categories', async () => {
  const cases = [
    { path: '/v2/product/info/stocks-by-warehouse/fbs', invoke: (client: OzonClient) => client.fbsWarehouseStocks(credentials, ['7001']), status: 503, expected: 'channel_ozon_unavailable' },
    { path: '/v1/analytics/stocks', invoke: (client: OzonClient) => client.fboStocks(credentials, ['7001']), status: 401, expected: 'channel_ozon_credentials_rejected' },
    { path: '/v2/review/list', invoke: (client: OzonClient) => client.reviewCountsBySku(credentials, ['7001']), status: 403, expected: 'channel_ozon_subscription_unavailable', body: { message: 'not available with existing subscription' } },
    { path: '/v1/product/rating-by-sku', invoke: (client: OzonClient) => client.contentRatings(credentials, ['7001']), status: 429, expected: 'channel_ozon_rate_limited' },
  ]
  for (const item of cases) {
    const client = testClient('http://127.0.0.1:8791', async (url) => {
      assert.equal(url.pathname, item.path)
      return new Response(JSON.stringify(item.body ?? { message: 'synthetic private upstream error' }), {
        status: item.status, headers: { 'content-type': 'application/json', 'retry-after': '0' },
      })
    })
    await assert.rejects(item.invoke(client), (error: unknown) => error instanceof AppError
      && error.code === item.expected && error.upstreamStatus === item.status
      && !error.message.includes('synthetic private upstream error'))
  }
})

test('only explicitly typed loopback transports can be injected for tests', () => {
  assert.throws(() => new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'https://api-seller.ozon.ru' }))
  assert.throws(() => new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://example.com' }))
  assert.throws(() => new OzonClient({ sellerApiOrigin: configuredDefaultOrigin, testApiOrigin: 'http://127.0.0.1:8791/other' }))
})

test('read-only endpoint retries a bounded 429 once and never exposes response text', async () => {
  let callCount = 0
  const client = testClient('http://127.0.0.1:8791', async () => {
    callCount += 1
    if (callCount === 1) return new Response('{"sensitive":"synthetic-response"}', {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' },
    })
    return Response.json({ result: { items: [], last_id: '' } })
  })
  await client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 })
  assert.equal(callCount, 2)

  const rejected = testClient('http://127.0.0.1:8791', async () => new Response('raw-secret-error', {
    status: 401, headers: { 'content-type': 'text/plain' },
  }))
  await assert.rejects(rejected.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 }),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_credentials_rejected'
      && !error.message.includes('raw-secret-error'))
})

test('read-only endpoint retries a 5xx once, while credential verification never calls untyped write routes', async () => {
  let calls = 0
  const client = testClient('http://127.0.0.1:8791', async (url) => {
    calls += 1
    assert.equal(url.href, 'http://127.0.0.1:8791/v3/product/list')
    if (calls === 1) return new Response('synthetic-5xx-secret', { status: 503 })
    return Response.json({ result: { items: [], last_id: '' } })
  })
  await client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 })
  assert.equal(calls, 2)

  calls = 0
  const failingVerification = testClient('http://127.0.0.1:8791', async (url, init) => {
    calls += 1
    assert.equal(url.href, 'http://127.0.0.1:8791/v1/roles')
    assert.equal(init.method, 'POST')
    return new Response('synthetic-5xx-secret', { status: 503 })
  })
  await assert.rejects(failingVerification.verifyCredentials(credentials),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_unavailable'
      && !error.message.includes('synthetic-5xx-secret'))
  assert.equal(calls, 2)
})

test('same-origin 307 challenge retries the identical POST with only response cookie pairs', async () => {
  const observed: Array<Record<string, unknown>> = []
  const requests: Array<{ url: string; method: string | undefined; body: string; clientId: string | null; apiKey: string | null; cookie: string | null; redirect: RequestRedirect | undefined }> = []
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    const headers = new Headers(init.headers)
    requests.push({ url: url.href, method: init.method, body: String(init.body), clientId: headers.get('client-id'), apiKey: headers.get('api-key'), cookie: headers.get('cookie'), redirect: init.redirect })
    if (requests.length === 1) return new Response(null, { status: 307, headers: {
      location: '/v4/posting/fbs/list?__rr=1',
      'set-cookie': '__secure-etc=challenge-value; Path=/; Secure; HttpOnly',
    } })
    return Response.json({ postings: [], has_next: false, cursor: '' })
  }, (event) => observed.push(event))
  const body = { filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC' as const, cursor: '', limit: 100, with: { analytics_data: true, financial_data: true, barcodes: true, legal_info: false as const } }

  await client.listFbsPostings(credentials, body)

  assert.equal(requests.length, 2)
  assert.ok(requests.every((request) => request.redirect === 'manual'))
  assert.deepEqual(requests.map(({ method, body: sentBody, clientId, apiKey }) => ({ method, body: sentBody, clientId, apiKey })), [1, 2].map(() => ({ method: 'POST', body: JSON.stringify(body), clientId: credentials.clientId, apiKey: credentials.apiKey })))
  assert.equal(requests[0]!.cookie, null)
  assert.equal(requests[1]!.cookie, '__secure-etc=challenge-value')
  assert.equal(requests[1]!.url, 'http://127.0.0.1:8791/v4/posting/fbs/list?__rr=1')
  assert.equal(observed[0]?.sameOriginRedirect, true)
  assert.equal(observed[0]?.targetPath, '/v4/posting/fbs/list')
  assert.equal(observed[1]?.category, 'success')
  const serialized = JSON.stringify(observed)
  for (const secret of [credentials.clientId, credentials.apiKey, '__secure-etc', 'challenge-value', '__rr=1']) assert.equal(serialized.includes(secret), false)
})

test('fetch redirect semantics expose same-origin challenge only in manual mode', async () => {
  let calls = 0
  let challengeExposed = false
  const fetchWithRedirectSemantics = async (_url: URL, init: RequestInit) => {
    calls += 1
    if (calls > 1) return Response.json({ postings: [], has_next: false, cursor: '' })
    const challenge = new Response(null, { status: 307, headers: {
      location: '/v4/posting/fbs/list?__rr=1',
      'set-cookie': '__secure-etc=challenge-value; Path=/; Secure; HttpOnly',
    } })
    // Fetch redirect:error rejects before callers can inspect the 3xx response.
    if (init.redirect === 'error') throw new TypeError('fetch rejected redirect in error mode')
    if (init.redirect !== 'manual') throw new TypeError('test requires manual redirect handling')
    challengeExposed = true
    return challenge
  }
  await assert.rejects(fetchWithRedirectSemantics(new URL('http://127.0.0.1:8791/v4/posting/fbs/list'), { redirect: 'error' }),
    (error: unknown) => error instanceof TypeError && error.message.includes('rejected redirect'))
  assert.equal(challengeExposed, false)
  calls = 0
  const client = testClient('http://127.0.0.1:8791', fetchWithRedirectSemantics, () => {})

  await client.listFbsPostings(credentials, { filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1, with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false } })

  assert.equal(challengeExposed, true)
  assert.equal(calls, 2)
})

test('cross-origin, loopback, malformed, missing and path-changing redirects fail before a second credentialed request', async () => {
  const locations = [
    'https://attacker.example/v4/posting/fbs/list?__rr=1',
    'http://api-seller.ozon.ru/v4/posting/fbs/list?__rr=1',
    'https://api-seller.ozon.ru:444/v4/posting/fbs/list?__rr=1',
    'https://api-seller.ozon.ru/v4/posting/fbs/list/other?__rr=1',
    'https://api-seller.ozon.ru/v4/posting/fbs/list?__rr=1#fragment',
    'https://user:fixture+2e3cb7f23e916af2@example.invalid/v4/posting/fbs/list?__rr=1',
    'http://[invalid',
    null,
  ]
  for (const location of locations) {
    let calls = 0
    const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url, init) => {
      calls += 1
      assert.equal(url.origin, configuredDefaultOrigin)
      assert.equal(new Headers(init.headers).get('api-key'), credentials.apiKey)
      return new Response(null, { status: 307, headers: location ? { location } : {} })
    }, () => {})
    await assert.rejects(client.getFbsPosting(credentials, 'SYNTHETIC'), (error: unknown) => error instanceof AppError
      && error.code === 'channel_ozon_challenge_redirect_rejected' && error.upstreamStatus === 307)
    assert.equal(calls, 1)
  }
})

test('challenge loop and challenge limit fail closed with redacted structured observations', async () => {
  for (const loop of [true, false]) {
    const events: Array<Record<string, unknown>> = []
    let calls = 0
    const client = testClient('http://127.0.0.1:8791', async (url, init) => {
      calls += 1
      assert.equal(new Headers(init.headers).get('api-key'), credentials.apiKey)
      const next = loop ? '?__rr=1' : `?__rr=${calls}`
      return new Response(null, { status: 308, headers: { location: `${url.pathname}${next}` } })
    }, (event) => events.push(event))
    await assert.rejects(client.listFbsPostings(credentials, { filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1, with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false } }),
      (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_challenge_redirect_rejected')
    assert.ok(calls <= 3)
    assert.ok(events.length >= 1)
    for (const event of events) {
      assert.deepEqual(Object.keys(event).sort(), ['attempt', 'category', 'code', 'elapsedMs', 'endpointPath', 'sameOriginRedirect', 'status', 'targetHost', 'targetPath'].sort())
      assert.equal(event.endpointPath, '/v4/posting/fbs/list')
      assert.equal(JSON.stringify(event).includes('private'), false)
      assert.equal(JSON.stringify(event).includes('__rr'), false)
      assert.equal(JSON.stringify(event).includes(credentials.apiKey), false)
    }
  }
})

test('challenge hop budget remains global when a transport retry follows a challenge', async () => {
  const requests: string[] = []
  let calls = 0
  const client = testClient('http://127.0.0.1:8791', async (url) => {
    calls += 1
    requests.push(url.href)
    if (calls === 2) throw new TypeError('synthetic network failure after first challenge')
    if (calls === 1) return new Response(null, { status: 307, headers: { location: '/v4/posting/fbs/list?__rr=1' } })
    if (calls === 3) return new Response(null, { status: 307, headers: { location: '/v4/posting/fbs/list?__rr=2' } })
    if (calls === 4) return new Response(null, { status: 307, headers: { location: '/v4/posting/fbs/list?__rr=3' } })
    return Response.json({ postings: [], has_next: false, cursor: '' })
  }, () => {})

  await assert.rejects(client.listFbsPostings(credentials, { filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1, with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false } }),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_challenge_redirect_rejected')

  assert.equal(calls, 4)
  assert.deepEqual(requests, [
    'http://127.0.0.1:8791/v4/posting/fbs/list',
    'http://127.0.0.1:8791/v4/posting/fbs/list?__rr=1',
    'http://127.0.0.1:8791/v4/posting/fbs/list',
    'http://127.0.0.1:8791/v4/posting/fbs/list?__rr=2',
  ])
})

test('visited challenge URLs remain blocked after a transport retry', async () => {
  let calls = 0
  const client = testClient('http://127.0.0.1:8791', async () => {
    calls += 1
    if (calls === 2) throw new TypeError('synthetic network failure after first challenge')
    return new Response(null, { status: 307, headers: { location: '/v4/posting/fbs/list?__rr=1' } })
  }, () => {})

  await assert.rejects(client.listFbsPostings(credentials, { filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1, with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false } }),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_challenge_redirect_rejected')
  assert.equal(calls, 3)
})

test('product endpoint observations use the same stable failure code as the thrown error', async () => {
  const events: Array<Record<string, unknown>> = []
  const client = testClient('http://127.0.0.1:8791', async () => new Response('synthetic unavailable', {
    status: 503, headers: { 'retry-after': '0' },
  }), (event) => events.push(event))

  await assert.rejects(client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 10 }),
    (error: unknown) => error instanceof AppError && error.code === 'ozon_products_unavailable' && error.upstreamStatus === 503)

  assert.equal(events.length, 2)
  assert.deepEqual(events.map((event) => event.code), ['ozon_products_unavailable', 'ozon_products_unavailable'])
  assert.ok(events.every((event) => event.category === 'upstream_error'))
})

test('invalid successful responses emit one sanitized endpoint-specific observation', async () => {
  const endpointFamilies = [
    {
      endpointPath: '/v4/posting/fbs/list',
      invoke: (client: OzonClient) => client.listFbsPostings(credentials, {
        filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1,
        with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false },
      }),
      code: 'ozon_orders_invalid_response',
    },
    {
      endpointPath: '/v3/product/list',
      invoke: (client: OzonClient) => client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 1 }),
      code: 'ozon_products_invalid_response',
    },
  ]
  const invalidResponses = [
    { name: 'invalid content type', response: () => new Response('private-response-sentinel', { headers: { 'content-type': 'text/plain; private=header-sentinel' } }) },
    { name: 'malformed JSON', response: () => new Response('{private-response-sentinel', { headers: { 'content-type': 'application/json' } }) },
    { name: 'non-object JSON', response: () => new Response('[]', { headers: { 'content-type': 'application/json' } }) },
    { name: 'missing endpoint fields', response: () => Response.json({}) },
  ]

  for (const endpoint of endpointFamilies) {
    for (const invalid of invalidResponses) {
      const events: Array<Record<string, unknown>> = []
      const client = testClient('http://127.0.0.1:8791', async (url) => {
        assert.equal(url.pathname, endpoint.endpointPath)
        return invalid.response()
      }, (event) => events.push(event))
      let thrown: unknown
      try { await endpoint.invoke(client) } catch (error) { thrown = error }

      assert.ok(thrown instanceof AppError, `${endpoint.endpointPath}: ${invalid.name} must throw AppError`)
      assert.equal(thrown.code, endpoint.code)
      assert.equal(events.length, 1, `${endpoint.endpointPath}: ${invalid.name} must emit exactly one observation`)
      const event = events[0]!
      assert.equal(event.category, 'invalid_response')
      assert.equal(event.code, thrown.code)
      assert.equal(event.endpointPath, endpoint.endpointPath)
      assert.equal(event.attempt, 1)
      assert.deepEqual(Object.keys(event).sort(), [
        'attempt', 'category', 'code', 'elapsedMs', 'endpointPath', 'sameOriginRedirect', 'status', 'targetHost', 'targetPath',
      ].sort())
      const serialized = JSON.stringify(event)
      for (const secret of [credentials.clientId, credentials.apiKey, 'private-response-sentinel', 'header-sentinel', 'cookie', '?']) {
        assert.equal(serialized.includes(secret), false)
      }
    }
  }
})

test('schema-invalid product rows emit invalid_response before any success observation', async () => {
  for (const response of [
    { result: { items: [{}], last_id: '' } },
    { result: { items: [{ product_id: 5001, offer_id: 'synthetic' }], last_id: 7 } },
    { result: { items: [{ product_id: 5001, offer_id: 'synthetic' }, { product_id: 5002, offer_id: 'synthetic-2' }], last_id: '' } },
  ]) {
    const events: Array<{ category: string; code: string }> = []
    const client = testClient('http://127.0.0.1:8791', async () => Response.json(response), (event) => events.push(event))
    await assert.rejects(client.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 1 }),
      (error: unknown) => error instanceof AppError && error.code === 'ozon_products_invalid_response')
    assert.deepEqual(events.map(({ category, code }) => ({ category, code })), [
      { category: 'invalid_response', code: 'ozon_products_invalid_response' },
    ])
  }
})

test('posting detail schema rejects missing identity/status and malformed optional collections before success observation', async () => {
  const invalidResponses = [
    { result: {} },
    { result: { posting_number: 'synthetic-1' } },
    { result: { posting_number: 'synthetic-1', status: 'delivering', products: {} } },
    { result: { posting_number: 'synthetic-1', status: 'delivering', products: [null] } },
    { result: { posting_number: 'synthetic-1', status: 'delivering', available_actions: 'ship' } },
    { result: { posting_number: 'synthetic-1', status: 'delivering', available_actions: ['ship', 7] } },
  ]

  for (const response of invalidResponses) {
    const events: Array<{ category: string; code: string }> = []
    const client = testClient('http://127.0.0.1:8791', async () => Response.json(response), (event) => events.push(event))
    let thrown: unknown
    try { await client.getFbsPosting(credentials, 'synthetic-1') } catch (error) { thrown = error }

    assert.ok(thrown instanceof AppError)
    assert.equal(thrown.code, 'ozon_orders_invalid_response')
    assert.equal(events.length, 1)
    assert.equal(events[0]?.category, 'invalid_response')
    assert.equal(events[0]?.code, thrown.code)
    assert.equal(events.some((event) => event.category === 'success'), false)
  }
})

test('posting detail schema accepts top-level response and valid optional detail collections', async () => {
  const events: Array<{ category: string; code: string }> = []
  const client = testClient('http://127.0.0.1:8791', async () => Response.json({
    posting_number: 'synthetic-1', status: 'delivering', products: [{ product_id: 5001, quantity: 1 }],
    available_actions: ['ship'], future_optional_field: { retainedByUpstream: true },
  }), (event) => events.push(event))

  const response = await client.getFbsPosting(credentials, 'synthetic-1')

  assert.equal(response.posting_number, 'synthetic-1')
  assert.deepEqual(events.map(({ category, code }) => ({ category, code })), [{ category: 'success', code: 'ok' }])
})

test('native fetch follows only the validated same-origin 307 challenge with the original POST and in-memory cookie', async () => {
  const requests: Array<{ method: string | undefined; body: string; clientId: string | undefined; apiKey: string | undefined; cookie: string | undefined }> = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk.toString()
    requests.push({
      method: request.method, body,
      clientId: typeof request.headers['client-id'] === 'string' ? request.headers['client-id'] : undefined,
      apiKey: typeof request.headers['api-key'] === 'string' ? request.headers['api-key'] : undefined,
      cookie: request.headers.cookie,
    })
    if (requests.length === 1) {
      response.writeHead(307, {
        location: '/v4/posting/fbs/list?__rr=1',
        'set-cookie': 'synthetic_cookie=synthetic_value; Path=/; HttpOnly; Secure',
      })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ postings: [], has_next: false, cursor: '' }))
  })
  let origin: string | undefined
  try {
    origin = await listenLoopback(server)
    const client = testClient(origin)
    const body = {
      filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC' as const, cursor: '', limit: 1,
      with: { analytics_data: true, financial_data: true, barcodes: true, legal_info: false as const },
    }

    const result = await client.listFbsPostings(credentials, body)

    assert.deepEqual(result, { postings: [], has_next: false, cursor: '' })
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], {
      method: 'POST', body: JSON.stringify(body), clientId: credentials.clientId, apiKey: credentials.apiKey, cookie: undefined,
    })
    assert.deepEqual(requests[1], {
      method: 'POST', body: JSON.stringify(body), clientId: credentials.clientId, apiKey: credentials.apiKey,
      cookie: 'synthetic_cookie=synthetic_value',
    })
  } finally {
    await closeServer(server)
  }
})

test('native fetch rejects a cross-origin 307 before the second loopback server receives credentials', async () => {
  let secondRequests = 0
  let secondCredentialRequests = 0
  const secondServer = createServer((request, response) => {
    secondRequests += 1
    if (request.headers['client-id'] || request.headers['api-key'] || request.headers.cookie) secondCredentialRequests += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
  })
  let secondOrigin: string | undefined
  let originServer: Server | undefined
  try {
    secondOrigin = await listenLoopback(secondServer)
    originServer = createServer((_request, response) => {
      response.writeHead(307, {
        location: `${secondOrigin}/v4/posting/fbs/list?__rr=1`,
        'set-cookie': 'synthetic_cookie=synthetic_value; Path=/; HttpOnly; Secure',
      })
      response.end()
    })
    const origin = await listenLoopback(originServer)
    const client = testClient(origin)
    await assert.rejects(client.listFbsPostings(credentials, {
      filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 1,
      with: { analytics_data: true, financial_data: true, barcodes: true, legal_info: false },
    }), (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_challenge_redirect_rejected')

    assert.equal(secondRequests, 0)
    assert.equal(secondCredentialRequests, 0)
  } finally {
    if (originServer) await closeServer(originServer)
    await closeServer(secondServer)
  }
})

test('response-size violations and timeout failures fail closed after bounded retry', async () => {
  let calls = 0
  const oversized = testClient('http://127.0.0.1:8791', async () => {
    calls += 1
    return new Response('x', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(3 * 1024 * 1024) },
    })
  })
  await assert.rejects(oversized.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 }),
    (error: unknown) => error instanceof AppError && error.code === 'ozon_products_invalid_response')
  assert.equal(calls, 1)

  calls = 0
  const timeout = testClient('http://127.0.0.1:8791', async () => {
    calls += 1
    throw new DOMException('timeout', 'TimeoutError')
  })
  await assert.rejects(timeout.listProducts(credentials, { visibility: 'IN_SALE', lastId: '', limit: 100 }),
    (error: unknown) => error instanceof AppError && error.code === 'ozon_products_timeout')
  assert.equal(calls, 2)
})

test('product info reads the v3 detail endpoint and redacts credential-shaped raw fields', async () => {
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    assert.equal(url.href, 'http://127.0.0.1:8791/v3/product/info/list')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(String(init.body)), { product_id: ['5001'] })
    return Response.json({ items: [{
      id: 5001,
      name: 'Synthetic item',
      visibility_details: { has_price: true, has_stock: true },
      is_archived: false,
      is_autoarchived: false,
      statuses: { status: 'visible', api_key: 'must-not-be-returned' },
      nested: { access_token: 'must-not-be-returned-either' },
    }] })
  })
  const item = await client.productInfo(credentials, '5001')
  assert.deepEqual(item.rawStatus, {
    has_price: true,
    has_stock: true,
    is_archived: false,
    is_autoarchived: false,
    ready_to_sell: false,
    statuses: { status: 'visible', api_key: '[REDACTED]' },
  })
  assert.deepEqual(item.rawResponse, {
    id: 5001,
    name: 'Synthetic item',
    visibility_details: { has_price: true, has_stock: true },
    is_archived: false,
    is_autoarchived: false,
    statuses: { status: 'visible', api_key: '[REDACTED]' },
    nested: { access_token: '[REDACTED]' },
  })
})

test('product status mapping merges visibility observations without shrinking the existing on-sale set', () => {
  assert.equal(normalizeOzonProductStatus({ is_archived: true, has_price: true }, ['IN_SALE', 'ALL']), 'archived')
  assert.equal(normalizeOzonProductStatus({ is_autoarchived: true }, 'IN_SALE'), 'archived')
  assert.equal(normalizeOzonProductStatus({ has_price: true, has_stock: false }, 'ALL'), 'on_sale')
  assert.equal(normalizeOzonProductStatus({ has_price: false, has_stock: false }, 'ALL'), 'unknown')
  assert.equal(normalizeOzonProductStatus({ has_price: true }, ['ARCHIVED', 'ALL']), 'on_sale')
  assert.equal(normalizeOzonProductStatus({ has_price: true }, ['ALL', 'ARCHIVED']), 'on_sale')
  assert.equal(normalizeOzonProductStatus({ has_price: false, is_archived: false }, ['ARCHIVED', 'ALL']), 'archived')
  assert.equal(normalizeOzonProductStatus({ has_price: false }, 'IN_SALE'), 'on_sale')
  assert.equal(normalizeOzonProductStatus({}, 'ALL'), 'unknown')
  assert.equal(normalizeOzonProductStatus({ ready_to_sell: true }, 'ALL'), 'on_sale')
})

test('product status captures ready_to_sell from top-level and detailed statuses without requiring stock', async () => {
  const client = testClient('http://127.0.0.1:8791', async () => Response.json({ items: [
    { id: 5001, name: 'Synthetic zero-stock listing', status: 'ready_to_sell', visibility_details: { has_price: true, has_stock: false } },
    { id: 5002, statuses: [{ status: 'ready_to_sell' }], visibility_details: { has_price: false, has_stock: false } },
  ] }))
  const items = await client.productInfoList(credentials, ['5001', '5002'])
  assert.equal(normalizeOzonProductStatus(items[0]!.rawStatus, 'ALL'), 'on_sale')
  assert.equal(normalizeOzonProductStatus(items[1]!.rawStatus, 'ALL'), 'on_sale')
})

test('metric endpoints use fixed paths and preserve fulfillment counts including explicit zero', async () => {
  const observed: Array<{ path: string; body: unknown }> = []
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    observed.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
    if (url.pathname === '/v2/warehouse/list') return Response.json({
      warehouses: [{ warehouse_id: 10, is_rfbs: true, status: 'created' }], cursor: '', has_next: false,
    })
    if (url.pathname === '/v4/product/info/stocks') return Response.json({ items: [{ product_id: 5001, stocks: [
      { type: 'fbs', present: 0, reserved: 2 }, { type: 'rfbs', present: 5, reserved: 0 },
    ] }], cursor: '', total_items: 1 })
    if (url.pathname === '/v2/product/info/stocks-by-warehouse/fbs') return Response.json({ has_next: false, cursor: '', products: [
      { sku: 0, warehouse_id: 10, present: 99, reserved: 0, free_stock: 99 },
      { sku: 7001, warehouse_id: 9, warehouse_name: 'Synthetic warehouse', present: 2, reserved: 0, free_stock: 2 },
    ] })
    if (url.pathname === '/v1/analytics/stocks') return Response.json({ items: [
      { sku: 7001, warehouse_id: 11, warehouse_name: 'FBO north', cluster_id: 1, available_stock_count: 0, valid_stock_count: 3 },
      { sku: 7001, warehouse_id: 12, warehouse_name: 'FBO south', cluster_id: 2, available_stock_count: 5, valid_stock_count: 6 },
    ] })
    if (url.pathname === '/v1/product/rating-by-sku') return Response.json({ products: [{ sku: 7001, rating: 0 }] })
    throw new Error(`Unexpected Ozon metric endpoint: ${url.pathname}`)
  })
  const sellerWarehouses = await client.sellerWarehouses(credentials)
  assert.deepEqual(sellerWarehouses.value, [{ warehouseId: '10', isRfbs: true, active: true }])
  assert.equal(sellerWarehouses.upstreamStatus, 200)
  const aggregate = await client.productStocks(credentials, ['5001'])
  assert.deepEqual(aggregate.value, [{ productId: '5001', stocks: [
    { type: 'fbs', present: '0', reserved: '2', available: null }, { type: 'rfbs', present: '5', reserved: '0', available: '5' },
  ] }])
  assert.equal(aggregate.upstreamStatus, 200)
  const fbs = await client.fbsWarehouseStocks(credentials, ['7001'])
  assert.deepEqual(fbs.value, [{
    sku: '7001', warehouseId: '9', warehouseName: 'Synthetic warehouse', present: '2', reserved: '0', freeStock: '2',
  }])
  assert.equal(fbs.upstreamStatus, 200)
  const fbo = await client.fboStocks(credentials, ['7001'])
  assert.deepEqual(fbo.value, [
    { sku: '7001', warehouseId: '11', warehouseName: 'FBO north', clusterId: '1', available: '0', valid: '3' },
    { sku: '7001', warehouseId: '12', warehouseName: 'FBO south', clusterId: '2', available: '5', valid: '6' },
  ])
  assert.equal(fbo.upstreamStatus, 200)
  const rating = await client.contentRatings(credentials, ['7001'])
  assert.deepEqual(rating.value, [{ sku: '7001', rating: '0' }])
  assert.equal(rating.upstreamStatus, 200)
  const stockRequest = observed.find((item) => item.path === '/v4/product/info/stocks')!
  assert.equal('with_quant' in (stockRequest.body as { filter: Record<string, unknown> }).filter, false)
  assert.deepEqual(observed.map((item) => item.path), [
    '/v2/warehouse/list', '/v4/product/info/stocks', '/v2/product/info/stocks-by-warehouse/fbs', '/v1/analytics/stocks', '/v1/product/rating-by-sku',
  ])
})

test('v2 warehouse list follows cursor pages and requires explicit rFBS classification', async () => {
  const cursors: string[] = []
  const client = testClient('http://127.0.0.1:8791', async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { cursor: string; limit: number }
    cursors.push(body.cursor)
    assert.equal(body.limit, 100)
    if (body.cursor === '') return Response.json({
      warehouses: [{ warehouse_id: '9007199254741001', is_rfbs: false, status: 'created' }], cursor: 'page-2', has_next: true,
    })
    return Response.json({
      warehouses: [{ warehouse_id: '20', is_rfbs: true, status: 'created' }, { warehouse_id: '21', is_rfbs: true, status: 'disabled' }],
      cursor: '', has_next: false,
    })
  })
  const result = await client.sellerWarehouses(credentials)
  assert.deepEqual(cursors, ['', 'page-2'])
  assert.deepEqual(result.value, [
    { warehouseId: '9007199254741001', isRfbs: false, active: true },
    { warehouseId: '20', isRfbs: true, active: true },
    { warehouseId: '21', isRfbs: true, active: false },
  ])
})

test('v5 prices preserve each amount and nested currency through cursor pagination', async () => {
  const calls: Array<{ cursor: string; limit: number; productIds: string[] }> = []
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    assert.equal(url.pathname, '/v5/product/info/prices')
    const body = JSON.parse(String(init.body)) as { cursor: string; limit: number; filter: { product_id: string[]; visibility: string } }
    calls.push({ cursor: body.cursor, limit: body.limit, productIds: body.filter.product_id })
    assert.equal(body.filter.visibility, 'ALL')
    if (body.cursor === '') return Response.json({ items: [{
      product_id: 5001, volume_weight: 1.25,
      price: { price: 199.9, marketing_seller_price: 189.5, min_price: 150, currency_code: 'CNY' },
    }], cursor: 'next', total_items: 2 })
    return Response.json({ items: [{
      product_id: 5002, volume_weight: 0,
      price: { price: 0, marketing_seller_price: 0, min_price: 0, currency_code: 'RUB' },
    }], cursor: '', total_items: 1 })
  })
  const result = await client.productPrices(credentials, ['5001', '5002'])
  assert.deepEqual(calls, [
    { cursor: '', limit: 100, productIds: ['5001', '5002'] },
    { cursor: 'next', limit: 100, productIds: ['5001', '5002'] },
  ])
  assert.deepEqual(result.value, [
    { productId: '5001', price: '199.9', marketingSellerPrice: '189.5', minPrice: '150', currencyCode: 'CNY', volumeWeightKg: '1.25' },
    { productId: '5002', price: '0', marketingSellerPrice: '0', minPrice: '0', currencyCode: 'RUB', volumeWeightKg: '0' },
  ])
})

test('v4 stock pagination follows cursor despite missing or changing total_items', async () => {
  const calls: Array<{ cursor: string; filter: Record<string, unknown> }> = []
  const client = testClient('http://127.0.0.1:8791', async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { cursor: string; filter: Record<string, unknown> }
    calls.push(body)
    if (body.cursor === '') return Response.json({ items: [{ product_id: 5001, stocks: [] }], cursor: 'page-2', total_items: 9 })
    if (body.cursor === 'page-2') return Response.json({ items: [{ product_id: 5002, stocks: [] }], cursor: 'page-3' })
    return Response.json({ items: [{ product_id: 5003, stocks: [] }], cursor: '', total_items: 1 })
  })
  const result = await client.productStocks(credentials, ['5001', '5002', '5003'])
  assert.deepEqual(calls.map((call) => call.cursor), ['', 'page-2', 'page-3'])
  assert.deepEqual(result.value.map((item) => item.productId), ['5001', '5002', '5003'])
  assert.ok(calls.every((call) => !('with_quant' in call.filter)))
})

test('v4 stock pagination rejects a repeated cursor without using total_items to stop', async () => {
  const client = testClient('http://127.0.0.1:8791', async () => Response.json({ items: [], cursor: 'repeat', total_items: 0 }))
  await assert.rejects(client.productStocks(credentials, ['5001']),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_stock_pagination_invalid')
  const missingCursor = testClient('http://127.0.0.1:8791', async () => Response.json({ items: [], total_items: 0 }))
  await assert.rejects(missingCursor.productStocks(credentials, ['5001']),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_invalid_response')
})

test('product report polls status and downloads bounded CSV without Seller authorization headers', async () => {
  const seen: Array<{ path: string; method: string; headers: Headers }> = []
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    const headers = new Headers(init.headers)
    seen.push({ path: url.pathname, method: init.method ?? 'GET', headers })
    if (url.pathname === '/v1/report/products/create') return Response.json({ result: { code: 'synthetic-report-id' } })
    if (url.pathname === '/v1/report/info') return Response.json({ result: { status: 'success', file: 'http://127.0.0.1:8791/report.csv' } })
    if (url.pathname === '/report.csv') return new Response('Ozon Product ID;Артикул;Цена на сайте, руб.\n5001;seller-1;0', {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    })
    throw new Error(`Unexpected report path: ${url.pathname}`)
  })
  const report = await client.websitePriceReport(credentials)
  assert.match(report, /5001;seller-1;0/)
  const download = seen[2]!
  assert.equal(download.method, 'GET')
  assert.equal(download.headers.has('client-id'), false)
  assert.equal(download.headers.has('api-key'), false)
  assert.equal(download.headers.has('authorization'), false)
  assert.deepEqual(seen.slice(0, 2).map((item) => item.path), ['/v1/report/products/create', '/v1/report/info'])
})

test('product report download rejects off-origin URLs and unsafe redirects with redacted stage categories', async () => {
  let calls = 0
  const client = testClient('http://127.0.0.1:8791', async (url) => {
    calls += 1
    if (url.pathname === '/v1/report/products/create') return Response.json({ result: { code: 'synthetic-report-id' } })
    if (url.pathname === '/v1/report/info') return Response.json({ result: { status: 'success', file: 'http://127.0.0.1:8791/report.csv' } })
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8792/steal' } })
  })
  await assert.rejects(client.websitePriceReport(credentials), (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_report_redirect_protocol_or_port_rejected')
  assert.equal(calls, 3)
})

test('product report URL diagnostics distinguish parse, protocol/port and host stages without retaining URL data', async () => {
  const codes: string[] = []
  const hostnames: Array<string | null> = []
  for (const file of ['malformed [', 'ftp://download.ozon.ru/file.csv?secret=redacted', 'https://example.invalid/file.csv?secret=redacted']) {
    const client = new OzonClient({ sellerApiOrigin: configuredDefaultOrigin }, async (url) => {
      if (url.pathname === '/v1/report/products/create') return Response.json({ result: { code: 'synthetic-report-id' } })
      if (url.pathname === '/v1/report/info') return Response.json({ result: { status: 'success', file } })
      throw new Error('unsafe report URL must not be fetched')
    })
    await assert.rejects(client.websitePriceReport(credentials), (error: unknown) => {
      if (!(error instanceof AppError)) return false
      codes.push(error.code)
      hostnames.push(error instanceof OzonReportUrlRejection ? error.reportHostname : null)
      assert.equal(error.message.includes('secret'), false)
      assert.equal(error.message.includes('file.csv'), false)
      return true
    })
  }
  assert.deepEqual(codes, [
    'channel_ozon_report_url_parse_failed',
    'channel_ozon_report_url_protocol_or_port_rejected',
    'channel_ozon_report_url_host_rejected',
  ])
  assert.deepEqual(hostnames, [null, 'download.ozon.ru', 'example.invalid'])
  assert.ok(codes.every((code) => !code.includes('secret') && !code.includes('file.csv')))
})

test('product report waits for asynchronous status and reports terminal failure', async () => {
  let statusCalls = 0
  const pending = testClient('http://127.0.0.1:8791', async (url) => {
    if (url.pathname === '/v1/report/products/create') return Response.json({ result: { code: 'synthetic-report-id' } })
    if (url.pathname === '/v1/report/info') {
      statusCalls += 1
      return Response.json({ result: { status: statusCalls === 1 ? 'processing' : 'failed' } })
    }
    throw new Error(`Unexpected pending report path: ${url.pathname}`)
  })
  await assert.rejects(pending.websitePriceReport(credentials),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_report_failed')
  assert.equal(statusCalls, 2)
})

test('volume-weight fallback uses only product id and the documented volume_weight field', async () => {
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    assert.equal(url.pathname, '/v5/product/info/prices')
    assert.deepEqual(JSON.parse(String(init.body)), {
      cursor: '', filter: { product_id: ['5001', '5002'], visibility: 'ALL' }, limit: 100,
    })
    return Response.json({ items: [
      { product_id: 5001, volume_weight: 0, price: { price: '999999' } },
      { product_id: 5002, volume_weight: 0.75, price: { price: '888888' } },
    ], cursor: '', total_items: 2 })
  })
  assert.deepEqual(await client.productVolumeWeights(credentials, ['5001', '5002']), [
    { productId: '5001', volumeWeightKg: '0' }, { productId: '5002', volumeWeightKg: '0.75' },
  ])
})

test('review counts require complete pagination and deduplicate review IDs per SKU, including zero', async () => {
  let page = 0
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    assert.equal(url.pathname, '/v2/review/list')
    const body = JSON.parse(String(init.body)) as { filters: { skus: string[] }; last_id: string; limit: number }
    assert.deepEqual(body.filters.skus, ['7001', '7002'])
    assert.equal(body.limit, 100)
    page += 1
    return page === 1
      ? Response.json({ reviews: [{ id: 'review-1', sku: '7001' }, { id: 'unknown-review', sku: '0' }], has_next: true, last_id: 'next' })
      : Response.json({ reviews: [{ id: 'review-1', sku: '7001' }, { id: 'review-2', sku: '7001' }], has_next: false, last_id: 'next' })
  })
  const result = await client.reviewCountsBySku(credentials, ['7001', '7002'])
  assert.deepEqual([...result.value], [['7001', 2], ['7002', 0]])
  assert.equal(result.upstreamStatus, 200)
  assert.equal(page, 2)
})

test('review count rejects repeated cursor and reports unavailable subscription safely', async () => {
  const repeated = testClient('http://127.0.0.1:8791', async () => Response.json({
    reviews: [], has_next: true, last_id: 'same-cursor',
  }))
  await assert.rejects(repeated.reviewCountsBySku(credentials, ['7001']),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_review_pagination_invalid')

  const unavailable = testClient('http://127.0.0.1:8791', async () => new Response(
    JSON.stringify({ message: 'not available with existing subscription' }),
    { status: 403, headers: { 'content-type': 'application/json' } },
  ))
  await assert.rejects(unavailable.reviewCountsBySku(credentials, ['7001']),
    (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_subscription_unavailable'
      && !error.message.includes('not available with existing subscription'))
})

test('FBS order methods use only v4 cursor list routes and detail v3 with legal info disabled', async () => {
  const requests: Array<{ path: string; body: unknown }> = []
  const client = testClient('http://127.0.0.1:8791', async (url, init) => {
    requests.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
    if (url.pathname.endsWith('/get')) return Response.json({ result: { posting_number: 'synthetic-1', status: 'sent_by_seller' } })
    return Response.json({ postings: [{ posting_number: 'synthetic-1', status: 'sent_by_seller' }], cursor: '', has_next: false, count: 1 })
  })
  const withData = { analytics_data: true, financial_data: true, barcodes: true, legal_info: false as const }
  const listResult = await client.listFbsPostings(credentials, { filter: { since: '2026-12-01T00:00:00.000Z', to: '2026-12-13T00:00:00.000Z' }, sort_dir: 'ASC', cursor: '', limit: 100, with: withData })
  await client.listFbsUnfulfilled(credentials, { sort_dir: 'ASC', filter: { cutoff_from: '2026-12-01T00:00:00.000Z', cutoff_to: '2026-12-13T00:00:00.000Z', statuses: ['awaiting_packaging'] }, limit: 100, cursor: '', with: withData })
  const detailResult = await client.getFbsPosting(credentials, 'synthetic-1')
  assert.equal((listResult.postings as Array<{ status: string }>)[0]?.status, 'sent_by_seller')
  assert.equal((detailResult.result as { status: string }).status, 'sent_by_seller')
  assert.deepEqual(requests, [
    { path: '/v4/posting/fbs/list', body: { filter: { since: '2026-12-01T00:00:00.000Z', to: '2026-12-13T00:00:00.000Z' }, sort_dir: 'ASC', cursor: '', limit: 100, with: withData } },
    { path: '/v4/posting/fbs/unfulfilled/list', body: { sort_dir: 'ASC', filter: { cutoff_from: '2026-12-01T00:00:00.000Z', cutoff_to: '2026-12-13T00:00:00.000Z', statuses: ['awaiting_packaging'] }, limit: 100, cursor: '', with: withData } },
    { path: '/v3/posting/fbs/get', body: { posting_number: 'synthetic-1', with: withData } },
  ])
})

test('observer exceptions do not alter successful upstream results', async () => {
  const client = testClient('http://127.0.0.1:8791', async () => Response.json({
    postings: [{ posting_number: 'synthetic-1', status: 'sent_by_seller' }], cursor: '', has_next: false,
  }), () => { throw new Error('synthetic observer failure') })
  const result = await client.listFbsPostings(credentials, {
    filter: { since: '2026-12-01T00:00:00Z', to: '2026-12-14T00:00:00Z' }, sort_dir: 'ASC', cursor: '', limit: 10,
    with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false },
  })
  assert.equal((result.postings as Array<{ status: string }>)[0]?.status, 'sent_by_seller')
})

test('unfulfilled status contract rejects sent_by_seller and logs only bounded redacted upstream diagnostics', async () => {
  const legalStatuses = [
    'awaiting_packaging', 'awaiting_registration', 'acceptance_in_progress', 'awaiting_approve',
    'awaiting_deliver', 'arbitration', 'client_arbitration', 'not_accepted', 'delivering', 'driver_pickup',
  ]
  const requests: Array<{ path: string; statuses: string[]; clientId?: string; apiKey?: string }> = []
  let invalidRequestCount = 0
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk.toString()
    const body = JSON.parse(raw) as { filter: { statuses: string[] } }
    const statuses = body.filter.statuses
    requests.push({ path: request.url ?? '', statuses,
      clientId: typeof request.headers['client-id'] === 'string' ? request.headers['client-id'] : undefined,
      apiKey: typeof request.headers['api-key'] === 'string' ? request.headers['api-key'] : undefined })
    if (statuses.some(status => !legalStatuses.includes(status))) {
      invalidRequestCount += 1
      response.writeHead(400, { 'content-type': 'application/json' })
      const message = invalidRequestCount === 1
        ? `Invalid argument: filter.statuses: sent_by_seller; buyer Alice Example; address 123 Test Street; order ORDER-PII-987; account ACCOUNT-PII-456; email fixture+69b1145a03334875@example.invalid; phone +1 202 555 0134; key ${credentials.apiKey}\u0001${'x'.repeat(300)}`
        : 'Rejected buyer Alice Example at 123 Test Street; order ORDER-PII-987; account ACCOUNT-PII-456'
      response.end(JSON.stringify({ code: 3, message, buyer_name: 'Synthetic Buyer' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ postings: [], cursor: '', has_next: false }))
  })
  const origin = await listenLoopback(server)
  try {
    const observations: Array<Record<string, unknown>> = []
    const client = testClient(origin, undefined, event => observations.push(event))
    const base = { sort_dir: 'ASC' as const, limit: 100, cursor: '', with: { analytics_data: false, financial_data: false, barcodes: false, legal_info: false as const } }
    const response = await client.listFbsUnfulfilled(credentials, { ...base, filter: { cutoff_from: '2026-12-01T00:00:00Z', cutoff_to: '2026-12-14T00:00:00Z', statuses: legalStatuses } })
    assert.deepEqual(response.postings, [])
    await assert.rejects(client.listFbsUnfulfilled(credentials, { ...base, filter: { delivering_date_from: '2026-12-01T00:00:00Z', delivering_date_to: '2026-12-14T00:00:00Z', statuses: ['delivering', 'sent_by_seller'] } }),
      (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_request_rejected' && error.upstreamStatus === 400)

    const failed = observations[1]!
    assert.equal(failed.upstreamCode, '3')
    assert.equal(failed.upstreamMessage, 'Invalid argument: statuses must contain only valid Ozon enum values.')
    await assert.rejects(client.listFbsUnfulfilled(credentials, { ...base, filter: { delivering_date_from: '2026-12-01T00:00:00Z', delivering_date_to: '2026-12-14T00:00:00Z', statuses: ['delivering', 'sent_by_seller'] } }),
      (error: unknown) => error instanceof AppError && error.code === 'channel_ozon_request_rejected')
    assert.equal(observations.at(-1)?.upstreamMessage, null)
    assert.deepEqual(requests.map(item => item.path), [
      '/v4/posting/fbs/unfulfilled/list', '/v4/posting/fbs/unfulfilled/list', '/v4/posting/fbs/unfulfilled/list',
    ])
    assert.deepEqual(requests[0]?.statuses, legalStatuses)
    assert.equal(requests[1]?.statuses.includes('sent_by_seller'), true)
    const logged = JSON.stringify(observations)
    for (const secret of [credentials.clientId, credentials.apiKey, 'Alice Example', 'Synthetic Buyer', '123 Test Street', 'ORDER-PII-987', 'ACCOUNT-PII-456', 'fixture+69b1145a03334875@example.invalid', '+1 202 555 0134', 'https://']) {
      assert.equal(logged.includes(secret), false)
    }
  } finally {
    await closeServer(server)
  }
})
