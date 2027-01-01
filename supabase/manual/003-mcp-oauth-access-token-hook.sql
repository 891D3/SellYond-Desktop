-- Apply only after replacing the resource URL with the exact public MCP
-- endpoint, for example:
--   https://sellyond-test.<workers-subdomain>.workers.dev/mcp
--
-- This hook adds Sellyond-only claims to OAuth access tokens. It does not
-- grant database access and does not alter ordinary email/password sessions.

create or replace function public.sellyond_mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  claims jsonb := event -> 'claims';
  authentication_method text := event ->> 'authentication_method';
  client_identifier text := claims ->> 'client_id';
begin
  if client_identifier is not null
    and authentication_method in ('oauth_provider/authorization_code', 'token_refresh') then
    claims := pg_catalog.jsonb_set(
      claims,
      '{mcp_resource}',
      pg_catalog.to_jsonb('https://REPLACE_WITH_YOUR_PUBLIC_ORIGIN/mcp'::text),
      true
    );
    claims := pg_catalog.jsonb_set(
      claims,
      '{mcp_scopes}',
      '["system:status"]'::jsonb,
      true
    );
  end if;

  return pg_catalog.jsonb_build_object('claims', claims);
end;
$$;

revoke all on function public.sellyond_mcp_access_token_hook(jsonb) from public;
revoke all on function public.sellyond_mcp_access_token_hook(jsonb) from anon;
revoke all on function public.sellyond_mcp_access_token_hook(jsonb) from authenticated;
grant usage on schema public to supabase_auth_admin;
grant execute on function public.sellyond_mcp_access_token_hook(jsonb) to supabase_auth_admin;

-- In Supabase Dashboard:
-- Authentication > Hooks > Custom Access Token
-- select public.sellyond_mcp_access_token_hook
