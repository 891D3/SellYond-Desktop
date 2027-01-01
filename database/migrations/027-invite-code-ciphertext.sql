-- 仅保存供 SystemManager 展示的 AEAD 密文 envelope；注册校验仍以 code_hash 为准。
-- 由项目所有者审阅并交运维手工应用；不得由应用启动、测试或 CI 自动执行。

begin;

alter table sellyond.invite_codes
  add column if not exists code_ciphertext bytea;

comment on column sellyond.invite_codes.code_ciphertext is
  '可选 AES-256-GCM 邀请码 envelope；NULL 表示历史码不可恢复。';

commit;
