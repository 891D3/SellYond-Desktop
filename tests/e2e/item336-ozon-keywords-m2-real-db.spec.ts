import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from '@playwright/test'
import { CapabilityService } from '../../apps/server/src/capability-service.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { Database } from '../../apps/server/src/db.js'
import { OzonKeywordAnalysisService } from '../../apps/server/src/ozon-keyword-analysis-service.js'
import { OzonKeywordCollectorTokenService, createOzonKeywordsRouter, readWatchedSkus } from '../../apps/server/src/ozon-keywords-api.js'

type SyntheticFixture = {
  userA: string; userB: string; organizationA: string; organizationB: string; storeA: string; storeB: string
}

/** 真实 M1 表路径只验证关键词翻译持久化和服务端组织/店铺授权，不写平台设置。 */
test('real migration 029: translation persistence, tenant/store scope and human-verified collector protection', async () => {
  test.setTimeout(60_000)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  const fixture: SyntheticFixture = {
    userA: randomUUID(), userB: randomUUID(), organizationA: randomUUID(), organizationB: randomUUID(),
    storeA: randomUUID(), storeB: randomUUID(),
  }
  const suffix = randomUUID().replaceAll('-', '')
  const emailA = `m2-real-${suffix}-a@example.com`
  const emailB = `m2-real-${suffix}-b@example.com`
  const capabilityService = new CapabilityService(database)
  const platformSettingsBefore = await database.query<{ count: number }>('select count(*)::int as count from sellyond.platform_settings')
  let cleanupFailure: unknown = null

  try {
    await database.transaction(async (client) => {
      await client.query(
        `insert into sellyond.users(id,email,display_name,password_hash) values
         ($1,$2,'M2 synthetic A','synthetic-test-password-hash'),($3,$4,'M2 synthetic B','synthetic-test-password-hash')`,
        [fixture.userA, emailA, fixture.userB, emailB],
      )
      await client.query(
        `insert into sellyond.organizations(id,name,created_by) values
         ($1,'M2 synthetic organization A',$2),($3,'M2 synthetic organization B',$4)`,
        [fixture.organizationA, fixture.userA, fixture.organizationB, fixture.userB],
      )
      await client.query(
        `insert into sellyond.organization_settings(organization_id) values($1),($2)`, [fixture.organizationA, fixture.organizationB],
      )
      await client.query(
        `insert into sellyond.organization_members(organization_id,user_id,role,status) values
         ($1,$2,'member','active'),($1,$3,'admin','active'),($4,$3,'admin','active')`,
        [fixture.organizationA, fixture.userA, fixture.userB, fixture.organizationB],
      )
      await client.query(
        `insert into sellyond.organization_role_capability_configs(organization_id,catalog_version,config_version) values
         ($1,2,1),($2,2,1)`, [fixture.organizationA, fixture.organizationB],
      )
      await client.query(
        `insert into sellyond.organization_role_capabilities(organization_id,role,capability_code,enabled,config_version) values
         ($1,'member','ozon.keyword-analysis.view',true,1),
         ($1,'member','ozon.keyword-analysis.edit',true,1)`, [fixture.organizationA],
      )
      await client.query(
        `insert into sellyond.channel_accounts(id,organization_id,account_code,platform_type,account_name,
            fulfillment_mode,platform_account_name,platform_country,last_actor_id,last_actor_type) values
         ($1,$2,$3,'ozon','M2 synthetic store A','seller_managed_with_platform_line','M2 synthetic platform A','RU',$4,'user'),
         ($5,$6,$7,'ozon','M2 synthetic store B','seller_managed_with_platform_line','M2 synthetic platform B','RU',$8,'user')`,
        [fixture.storeA, fixture.organizationA, `M2A-${suffix}`, fixture.userA,
          fixture.storeB, fixture.organizationB, `M2B-${suffix}`, fixture.userB],
      )
      await client.query(`insert into sellyond.dim_skus(organization_id,store_id,sku,product_name,listing_status,is_watched) values($1,$2,$3,'M3 synthetic SKU','active',true),($4,$5,$6,'M3 foreign SKU','active',false)`, [fixture.organizationA, fixture.storeA, `M3-${suffix}`, fixture.organizationB, fixture.storeB, `M3-FOREIGN-${suffix}`])
      await client.query(`insert into sellyond.collection_runs(run_id,organization_id,store_id,source_type,snapshot_date,collector_version,status,started_at,finished_at) values($1,$2,$3,'daily_full',current_date,'m3-test','RUNNING',now()-interval '3 hours',null),($4,$2,$3,'daily_full',current_date,'m3-test','SUCCEEDED',now()-interval '4 hours',now()-interval '3 hours')`, [`m3-run-${suffix}`, fixture.organizationA, fixture.storeA, `m3-done-${suffix}`])
    })

    const analysis = new OzonKeywordAnalysisService(database, capabilityService)
    const storesA = await analysis.stores(fixture.userA, fixture.organizationA)
    assert.deepEqual(storesA.map((store) => store.id), [fixture.storeA])
    assert.equal(storesA[0]?.accountName, 'M2 synthetic store A')
    const filteredOverview = await analysis.overview(fixture.userA, fixture.organizationA, fixture.storeA, {
      from: new Date().toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10), sku: 'synthetic', term: 'synthetic',
      onlyOrderTerms: true, onlyEmbeddedTerms: true,
    })
    assert.deepEqual(filteredOverview.rows, [])
    await assert.rejects(analysis.stores(fixture.userA, fixture.organizationB), /not_authorized/)
    await assert.rejects(analysis.overview(fixture.userA, fixture.organizationA, fixture.storeB, {}), /not_found/)
    await assert.rejects(analysis.saveTranslation(fixture.userA, fixture.organizationB, fixture.storeB, {
      queryNorm: 'synthetic query', queryRu: 'synthetic query', translation: '跨租户禁止', intent: null,
    }), /not_authorized/)
    const skuCode = `M3-${suffix}`
    const images = await analysis.skuImages(fixture.userA, fixture.organizationA, fixture.storeA, [skuCode, `M3-FOREIGN-${suffix}`])
    assert.equal(images[skuCode]?.productImageUrl, null)
    assert.equal(images[`M3-FOREIGN-${suffix}`]?.productImageUrl, null)
    await assert.rejects(analysis.skuImages(fixture.userA, fixture.organizationB, fixture.storeB, [skuCode]), /not_authorized/)

    const timedOut = await analysis.timeOutRun(fixture.userA, fixture.organizationA, fixture.storeA, `m3-run-${suffix}`)
    assert.deepEqual(timedOut, { runId: `m3-run-${suffix}`, status: 'TIMED_OUT' })
    await assert.rejects(analysis.timeOutRun(fixture.userA, fixture.organizationA, fixture.storeA, `m3-done-${suffix}`), /not_found/)
    const timeoutAudit = await database.query<{ total: number }>(`select count(*)::int as total from sellyond.organization_audit_events where organization_id=$1 and action='ozon.keyword.collection_run.timed_out' and details->>'run_id'=$2`, [fixture.organizationA, `m3-run-${suffix}`])
    assert.equal(timeoutAudit.rows[0]?.total, 1)
    await analysis.createJob(fixture.userA, fixture.organizationA, fixture.storeA, { jobId: `m3-job-${suffix}`, sku: skuCode, queryRaw: 'синтетическая очередь', region: 'Москва', priority: 0, scheduledFor: new Date().toISOString().slice(0, 10) })
    assert.deepEqual(await analysis.cancelJob(fixture.userA, fixture.organizationA, fixture.storeA, `m3-job-${suffix}`), { jobId: `m3-job-${suffix}`, cancelled: true })
    await assert.rejects(analysis.createJob(fixture.userA, fixture.organizationA, fixture.storeB, { jobId: `m3-foreign-${suffix}`, sku: skuCode, queryRaw: 'foreign', region: 'Москва', priority: 0, scheduledFor: new Date().toISOString().slice(0, 10) }), /not_found/)

    const queryRu = 'синтетический чехол для телефона'
    const queryNorm = queryRu
    const humanTranslation = '人工确认的手机壳翻译'
    await analysis.saveTranslation(fixture.userA, fixture.organizationA, fixture.storeA, {
      queryNorm, queryRu, translation: humanTranslation, intent: '真实服务写入测试',
    })
    const storedBeforeCollector = await database.query<{ zh_translation: string; human_verified: boolean }>(
      `select zh_translation,human_verified from sellyond.dim_term_translations
       where organization_id=$1 and store_id=$2 and query_norm=$3`,
      [fixture.organizationA, fixture.storeA, queryNorm],
    )
    assert.deepEqual(storedBeforeCollector.rows[0], { zh_translation: humanTranslation, human_verified: true })

    const tokenSecret = `m2-real-${suffix}-collector-secret`
    const token = await new OzonKeywordCollectorTokenService(database, capabilityService, tokenSecret)
      .issue(fixture.userB, fixture.organizationA, fixture.storeA)
    const tokenService = new OzonKeywordCollectorTokenService(database, capabilityService, tokenSecret)
    const tokensBeforeRotation = await tokenService.list(fixture.userB, fixture.organizationA)
    assert.ok(tokensBeforeRotation.some((item) => item.id === token.id))
    const rotated = await tokenService.rotate(fixture.userB, fixture.organizationA, token.id)
    assert.ok(rotated.token.startsWith('ozkc_'))
    assert.equal(await tokenService.revoke(fixture.userB, fixture.organizationA, rotated.id), true)
    assert.equal(await tokenService.revoke(fixture.userB, fixture.organizationB, rotated.id), false)
    const collectorToken = await tokenService.issue(fixture.userB, fixture.organizationA, fixture.storeA)
    const consumeJobId = `m3-consume-${suffix}`
    await analysis.createJob(fixture.userA, fixture.organizationA, fixture.storeA, { jobId: consumeJobId, sku: skuCode, queryRaw: 'синтетическое потребление', region: 'Москва', priority: 1, scheduledFor: new Date().toISOString().slice(0, 10) })
    const foreignJobId = `m3-foreign-consume-${suffix}`
    await analysis.createJob(fixture.userB, fixture.organizationB, fixture.storeB, { jobId: foreignJobId, sku: `M3-FOREIGN-${suffix}`, queryRaw: 'чужая синтетическая очередь', region: 'Москва', priority: 1, scheduledFor: new Date().toISOString().slice(0, 10) })
    let lastDatabaseError = ''
    const trackQueryError = <T>(query: Promise<T>) => query.catch((error: unknown) => {
      lastDatabaseError = error instanceof Error ? error.message : 'unknown database operation error'
      throw error
    })
    const routerDatabase = {
      ping: () => database.ping(),
      query: (sql: string, values?: readonly unknown[]) => trackQueryError(database.query(sql, values)),
      transaction: <T>(work: (client: { query: (sql: string, values?: readonly unknown[]) => Promise<unknown> }) => Promise<T>) => database.transaction((client) => work({
        query: (sql, values) => trackQueryError(client.query(sql, values)),
      })),
    } as unknown as Database
    const collector = createOzonKeywordsRouter(routerDatabase, tokenSecret)
    const upsert = await collector.request('/translations/upsert', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${collectorToken.token}`,
        'content-type': 'application/json',
        'idempotency-key': `m2real-${suffix}`,
      },
      body: JSON.stringify({
        idempotency_key: `m2real-${suffix}`,
        schema_version: '1.0.0',
        items: [{ query_norm: queryNorm, query_sample_ru: queryRu, zh_translation: '采集器尝试替换的自动翻译', zh_intent_note: null }],
      }),
    })
    assert.equal(upsert.status, 200, `collector write failed: ${lastDatabaseError || JSON.stringify(await upsert.clone().json())}`)
    assert.deepEqual(await upsert.json(), { accepted_count: 0, deduped_count: 1, rejected_count: 0, errors: [] })
    const storedAfterCollector = await database.query<{ zh_translation: string; human_verified: boolean }>(
      `select zh_translation,human_verified from sellyond.dim_term_translations
       where organization_id=$1 and store_id=$2 and query_norm=$3`,
      [fixture.organizationA, fixture.storeA, queryNorm],
    )
    assert.deepEqual(storedAfterCollector.rows[0], { zh_translation: humanTranslation, human_verified: true })
    const rollbackSentinel = new Error('rollback watch union fixture')
    await assert.rejects(database.transaction(async (client) => {
      const watchSku = `M3-WATCH-UNION-${suffix}`
      const recentSku = `M3-RECENT-UNION-${suffix}`
      const edgeSku = `M3-EDGE-UNION-${suffix}`
      const oldSku = `M3-OLD-UNION-${suffix}`
      await client.query(`insert into sellyond.dim_skus(organization_id,store_id,sku,product_name,listing_status,is_watched) values
        ($1,$2,$3,'synthetic watch union','active',true),($1,$2,$4,'synthetic recent union','active',false),($1,$2,$5,'synthetic boundary union','active',false),($1,$2,$6,'synthetic old union','active',false)`,
        [fixture.organizationA, fixture.storeA, watchSku, recentSku, edgeSku, oldSku])
      await client.query(`insert into sellyond.optimization_batches(batch_id,organization_id,store_id,sku,effective_at,batch_type,changed_fields) values
        ('recent-one',$1,$2,$4,now()-interval '29 days','title',array['title']),('recent-two',$1,$2,$4,now()-interval '1 day','tags',array['tags']),('watched-batch',$1,$2,$3,now()-interval '2 days','title',array['title']),
        ('edge',$1,$2,$5,now()-interval '30 days','title',array['title']),('old',$1,$2,$6,now()-interval '30 days 1 second','title',array['title']),
        ('foreign',$7,$8,$9,now(),'title',array['title'])`,
        [fixture.organizationA, fixture.storeA, watchSku, recentSku, edgeSku, oldSku, fixture.organizationB, fixture.storeB, `M3-FOREIGN-${suffix}`])
      const union = await readWatchedSkus(client, fixture.organizationA, fixture.storeA)
      assert.equal(union.length, 4)
      for (const expectedSku of [watchSku, edgeSku, recentSku, skuCode]) assert.ok(union.includes(expectedSku))
      assert.equal(union.filter((sku) => sku === recentSku).length, 1, 'duplicate batches and the watched/batch union must dedupe')
      assert.ok(!union.includes(oldSku), 'a batch older than the exact 30-day boundary must be excluded')
      assert.ok(!union.includes(`M3-FOREIGN-${suffix}`), 'a same-window batch in another tenant/store must be excluded')
      throw rollbackSentinel
    }), (error: unknown) => error === rollbackSentinel)

    const pendingJobs = await collector.request('/jobs/pending', { headers: { authorization: `Bearer ${collectorToken.token}` } })
    assert.equal(pendingJobs.status, 200)
    const pendingPayload = await pendingJobs.json() as { watch_skus: string[]; serp_jobs: Array<{ job_id: string }> }
    const consumedBody = JSON.stringify(pendingPayload)
    assert.ok(consumedBody.includes(consumeJobId))
    assert.deepEqual(pendingPayload.watch_skus, [`M3-${suffix}`])
    assert.equal(pendingPayload.watch_skus.filter((sku) => sku === `M3-${suffix}`).length, 1)
    assert.ok(!pendingPayload.watch_skus.includes(`M3-FOREIGN-${suffix}`))
    assert.doesNotMatch(consumedBody, new RegExp(foreignJobId))
    const dispatched = await database.query<{ status: string }>(`select status from sellyond.serp_check_jobs where organization_id=$1 and store_id=$2 and job_id=$3`, [fixture.organizationA, fixture.storeA, consumeJobId])
    assert.equal(dispatched.rows[0]?.status, 'DISPATCHED')
    const secondPendingJobs = await collector.request('/jobs/pending', { headers: { authorization: `Bearer ${collectorToken.token}` } })
    assert.equal(secondPendingJobs.status, 200)
    assert.doesNotMatch(JSON.stringify(await secondPendingJobs.json()), new RegExp(consumeJobId))
    const foreignStillPending = await database.query<{ status: string }>(`select status from sellyond.serp_check_jobs where organization_id=$1 and store_id=$2 and job_id=$3`, [fixture.organizationB, fixture.storeB, foreignJobId])
    assert.equal(foreignStillPending.rows[0]?.status, 'PENDING')
    const tokenAudit = await database.query<{ total: number }>(`select count(*)::int as total from sellyond.organization_audit_events where organization_id=$1 and action like 'ozon.keyword.collector.%'`, [fixture.organizationA])
    assert.ok((tokenAudit.rows[0]?.total ?? 0) >= 3)
  } finally {
    try {
      await database.transaction(async (client) => {
        await client.query('delete from sellyond.organization_audit_events where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.idempotency_keys where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.serp_check_jobs where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.optimization_batches where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.collection_runs where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.dim_skus where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.ozon_keyword_collector_tokens where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.dim_term_translations where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.channel_accounts where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.organization_role_capabilities where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.organization_role_capability_configs where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.organization_settings where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.organization_members where organization_id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.organizations where id=any($1::uuid[])', [[fixture.organizationA, fixture.organizationB]])
        await client.query('delete from sellyond.users where id=any($1::uuid[])', [[fixture.userA, fixture.userB]])
      })
      const leftovers = await database.query<{ users: number; organizations: number; stores: number; translations: number; collector_tokens: number; audits: number; idempotency_keys: number; capabilities: number; configs: number; memberships: number; org_settings: number }>(
        `select
           (select count(*)::int from sellyond.users where id=any($1::uuid[])) as users,
           (select count(*)::int from sellyond.organizations where id=any($2::uuid[])) as organizations,
           (select count(*)::int from sellyond.channel_accounts where id=any($3::uuid[])) as stores,
           (select count(*)::int from sellyond.dim_term_translations where organization_id=any($2::uuid[])) as translations,
           (select count(*)::int from sellyond.ozon_keyword_collector_tokens where organization_id=any($2::uuid[])) as collector_tokens,
           (select count(*)::int from sellyond.organization_audit_events where organization_id=any($2::uuid[])) as audits,
           (select count(*)::int from sellyond.idempotency_keys where organization_id=any($2::uuid[])) as idempotency_keys,
           (select count(*)::int from sellyond.organization_role_capabilities where organization_id=any($2::uuid[])) as capabilities,
           (select count(*)::int from sellyond.organization_role_capability_configs where organization_id=any($2::uuid[])) as configs,
           (select count(*)::int from sellyond.organization_members where organization_id=any($2::uuid[])) as memberships,
           (select count(*)::int from sellyond.organization_settings where organization_id=any($2::uuid[])) as org_settings`,
        [[fixture.userA, fixture.userB], [fixture.organizationA, fixture.organizationB], [fixture.storeA, fixture.storeB]],
      )
      assert.deepEqual(leftovers.rows[0], {
        users: 0, organizations: 0, stores: 0, translations: 0, collector_tokens: 0, audits: 0,
        idempotency_keys: 0, capabilities: 0, configs: 0, memberships: 0, org_settings: 0,
      })
      const platformSettingsAfter = await database.query<{ count: number }>('select count(*)::int as count from sellyond.platform_settings')
      assert.deepEqual(platformSettingsAfter.rows, platformSettingsBefore.rows, 'synthetic P0 coverage must leave platform_settings unchanged')
      console.info('Item337 P0 synthetic cleanup verified', JSON.stringify({
        users: [fixture.userA, fixture.userB], organizations: [fixture.organizationA, fixture.organizationB],
        stores: [fixture.storeA, fixture.storeB], relatedRows: leftovers.rows[0],
      }))
    } catch (error) {
      cleanupFailure = error
    } finally {
      await database.close()
    }
    if (cleanupFailure) throw cleanupFailure
  }
})
