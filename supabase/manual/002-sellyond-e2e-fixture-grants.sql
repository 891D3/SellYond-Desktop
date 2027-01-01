-- Required only for the local E2E fixture setup, which provisions synthetic
-- Auth users, one dedicated organization, and one membership through HTTPS.
-- This does not change RLS policies and does not grant access to business tables.
-- Safe to run again: GRANT is additive and idempotent.

begin;

grant select, insert, update on table
  public.organizations,
  public.organization_members
to service_role;

commit;
