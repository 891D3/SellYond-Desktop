#!/usr/bin/env node
// 只读业务数据导出器。只允许经审批的 PREPROD_DATABASE_URL，绝不执行 DDL/DML。
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';

const outputDirectory = process.argv[2];
if (!outputDirectory) throw new Error('用法: node scripts/export-preprod-to-bundle.mjs <输出目录>');
const connectionString = process.env.PREPROD_DATABASE_URL;
if (!connectionString) throw new Error('必须通过 PREPROD_DATABASE_URL 提供只读预发连接配置');

// 固定允许表清单，明确排除认证、邀请、管理员、OAuth 与旧采集器令牌数据。
const tables = [
  ['organizations', 'id, name, created_at'],
  ['channel_accounts', 'id, organization_id, account_code, platform_type, account_name, currency, status, created_at'],
  ['products', 'id, organization_id, name, product_code, created_at'],
  ['skus', 'id, organization_id, product_id, sku_code, name, created_at'],
  ['channel_listings', 'id, organization_id, channel_account_id, external_product_id, external_listing_id, external_variant_id, seller_sku, status, created_at'],
  ['listing_components', 'id, organization_id, channel_listing_id, sku_id, quantity, created_at'],
  ['channel_listing_identifiers', 'id, organization_id, channel_account_id, channel_listing_id, identifier_type, identifier_value, is_primary, created_at'],
  ['channel_listing_current_details', 'organization_id, channel_listing_id, channel_account_id, (round(website_price * 100)::bigint) AS price_minor, currency_code AS currency, image_urls AS images, observed_at'],
  ['channel_order_postings', 'id, organization_id, channel_account_id, posting_number, order_number, raw_status, normalized_status, products_amount, currency_code, observed_at'],
  ['channel_order_items', 'id, organization_id, channel_account_id, posting_id, line_number, channel_listing_id, product_id, sku_id, quantity, unit_price, currency_code, product_snapshot, created_at'],
  ['channel_order_status_events', 'id, organization_id, channel_account_id, posting_id, from_raw_status, to_raw_status, from_normalized_status, to_normalized_status, transition_kind, is_regression, source, observed_at, created_at'],
  ['procurement_orders', 'id, organization_id, external_order_id, supplier_name_snapshot, currency_code, paid_total_amount, partial_refund_suspected, created_at'],
  ['procurement_order_lines', 'id, organization_id, procurement_order_id, source_row_number, sku_id, external_product_title, ordered_qty, line_goods_amount_net, source_line_missing, created_at'],
  ['collection_runs', 'run_id, organization_id, store_id, source_type, snapshot_date, collector_version, status, started_at, finished_at, stats_json'],
  ['dim_skus', 'organization_id, store_id, sku, offer_id, product_name, listing_status, is_watched, first_seen_at, updated_at'],
  ['fact_sku_window_snapshot', 'id, organization_id, store_id, run_id, sku, period_days, window_start, window_end, buyers_searched, buyers_seen, avg_position, search_to_card_cvr, search_to_order_cvr, ordered_items, (round(ordered_amount_cny * 100)::bigint) AS ordered_amount_minor, captured_at'],
  ['fact_query_window_snapshot', 'id, organization_id, store_id, run_id, sku, period_days, window_start, window_end, is_summary_row, rank_in_table, query_raw, query_norm, token_set_norm, buyers_searched, buyers_seen, avg_position, search_to_card_cvr, search_to_order_cvr, ordered_items, (round(ordered_amount_cny * 100)::bigint) AS ordered_amount_minor, captured_at'],
  ['fact_serp_check', 'id, organization_id, store_id, run_id, job_id, target_sku, query_norm, query_raw, region, platform, checked_at, found_in_top_n, rank_pos, has_warning, warning_text, relevance_score, ad_status, cpc_bid_cny, price_cny, rating, review_count, competitors_json'],
  ['dim_term_translations', 'organization_id, store_id, query_norm, query_sample_ru, token_set_norm, zh_translation, zh_intent_note, human_verified, updated_at'],
  ['optimization_batches', 'batch_id, organization_id, store_id, sku, effective_at, batch_type, changed_fields, target_keywords_json, removed_keywords_json, confounder_flags, hypothesis, review_note, created_at'],
  ['serp_check_jobs', 'job_id, organization_id, store_id, sku, query_raw, region, priority, status, scheduled_for, created_at'],
  ['idempotency_keys', 'organization_id, store_id, endpoint, idempotency_key, request_sha256, status_code, response_body, created_at, expires_at'],
];

const client = new pg.Client({ connectionString, application_name: 'sellyond-readonly-bundle-export' });
const output = [];
const rowCounts = {};
const manifest = { format_version: 1, exported_at: new Date().toISOString(), row_counts: rowCounts, amount_totals_minor: {}, amount_scale: 100, files_sha256: {} };
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  for (const [table, columns] of tables) {
    const result = await client.query(`SELECT ${columns} FROM sellyond.${table}`);
    rowCounts[table] = result.rowCount;
    for (const source of result.rows) {
      const data = { ...source };
      if (table === 'channel_accounts') { data.name = data.account_name; data.platform = data.platform_type; delete data.account_name; delete data.platform_type; delete data.account_code; }
      if (table === 'channel_listings') { data.offer_id = data.seller_sku; delete data.seller_sku; delete data.external_listing_id; delete data.external_variant_id; }
      if (table === 'channel_listing_identifiers') { delete data.channel_account_id; delete data.is_primary; }
      if (table === 'channel_listing_current_details') { data.images_json = JSON.stringify(data.images ?? []); data.warehouse_stock_details = '{}'; data.metric_source_state = '{}'; delete data.images; }
      if (table === 'products') { data.code = data.product_code; delete data.product_code; }
      if (table === 'skus') { data.code = data.sku_code; delete data.sku_code; }
      if (table === 'procurement_orders') { data.order_number = data.external_order_id; data.supplier_name = data.supplier_name_snapshot; data.currency = data.currency_code; data.total_amount_minor = Math.round(Number(data.paid_total_amount) * 100); delete data.external_order_id; delete data.supplier_name_snapshot; delete data.currency_code; delete data.paid_total_amount; }
      if (table === 'procurement_order_lines') { data.line_number = data.source_row_number; data.product_name = data.external_product_title; data.quantity = Math.round(Number(data.ordered_qty)); data.unit_amount_minor = Math.round(Number(data.line_goods_amount_net) * 100); delete data.source_row_number; delete data.external_product_title; delete data.ordered_qty; delete data.line_goods_amount_net; }
      if (table === 'channel_order_postings') { data.products_amount_minor = data.products_amount == null ? null : Math.round(Number(data.products_amount) * 100); delete data.products_amount; }
      if (table === 'channel_order_items') { data.unit_price_minor = data.unit_price == null ? null : Math.round(Number(data.unit_price) * 100); data.product_snapshot_json = JSON.stringify(data.product_snapshot ?? {}); delete data.unit_price; delete data.product_snapshot; }
      for (const [key, target] of Object.entries({ available_actions: 'available_actions_json', financial_data: 'financial_data_json', changed_fields: 'changed_fields_json', confounder_flags: 'confounder_flags_json' })) if (data[key] !== undefined) { data[target] = JSON.stringify(data[key]); delete data[key]; }
      for (const [key, value] of Object.entries(data)) if (value !== null && key.endsWith('_json') && typeof value !== 'string') data[key] = JSON.stringify(value);
      output.push(JSON.stringify({ table, data }));
    }
  }
  for (const [key, table, column] of [
    ['channel_order_postings.products_amount_minor', 'channel_order_postings', 'products_amount'],
    ['procurement_orders.total_amount_minor', 'procurement_orders', 'paid_total_amount'],
  ]) {
    const result = await client.query(`SELECT coalesce(sum(${column}), 0)::text AS total FROM sellyond.${table}`);
    manifest.amount_totals_minor[key] = Math.round(Number(result.rows[0].total) * manifest.amount_scale);
  }
  await mkdir(outputDirectory, { recursive: true });
  const jsonl = `${output.join('\n')}${output.length ? '\n' : ''}`;
  await writeFile(path.join(outputDirectory, 'data.jsonl'), jsonl, { mode: 0o600 });
  manifest.files_sha256['data.jsonl'] = createHash('sha256').update(jsonl, 'utf8').digest('hex');
  await writeFile(path.join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await client.query('ROLLBACK');
  process.stdout.write(`已导出 ${output.length} 条业务记录。\n`);
} finally {
  await client.end().catch(() => {});
}
