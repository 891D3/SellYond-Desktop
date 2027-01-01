-- 将旧桌面设置 ID 下的关键词复核与翻译幂等归并到 Ozon 持久化 ID。
-- 主键为 (organization_id,id)，同一备注 ID 不可能同时存在于两个门店；直接改归属保留原内容。
UPDATE keyword_review_notes SET store_id='ozon'
WHERE organization_id='local' AND store_id='ozon-local';

INSERT INTO dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,zh_intent_note,human_verified,updated_at)
SELECT organization_id,'ozon',query_norm,query_sample_ru,token_set_norm,zh_translation,zh_intent_note,human_verified,updated_at
FROM dim_term_translations
WHERE organization_id='local' AND store_id='ozon-local'
ON CONFLICT(organization_id,store_id,query_norm) DO UPDATE SET
    query_sample_ru=excluded.query_sample_ru,
    token_set_norm=excluded.token_set_norm,
    zh_translation=excluded.zh_translation,
    zh_intent_note=excluded.zh_intent_note,
    human_verified=excluded.human_verified,
    updated_at=excluded.updated_at
WHERE excluded.human_verified > dim_term_translations.human_verified
   OR (excluded.human_verified = dim_term_translations.human_verified
       AND coalesce(julianday(excluded.updated_at),0) > coalesce(julianday(dim_term_translations.updated_at),0));

DELETE FROM dim_term_translations
WHERE organization_id='local' AND store_id='ozon-local';
