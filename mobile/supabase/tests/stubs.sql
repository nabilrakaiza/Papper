-- Supabase pieces the migrations expect, for replaying them on plain Postgres.
-- Run once on an empty database, as a superuser, before the first migration.
create role anon nologin; create role authenticated nologin; create role service_role nologin; create role supabase_admin nologin;
create schema auth; create schema extensions;
create extension pgcrypto schema extensions; create extension "uuid-ossp" schema extensions;
create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb, created_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true),''),'authenticated') $$;
grant usage on schema auth to anon, authenticated; grant execute on function auth.uid(), auth.role() to anon, authenticated;
grant usage on schema public to anon, authenticated;
-- MFA: auth.jwt() carries the session's `aal`, and auth.mfa_factors lists enrolled factors.
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true),''),'{}')::jsonb $$;
grant execute on function auth.jwt() to anon, authenticated;
create table auth.mfa_factors(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, factor_type text not null default 'totp', status text not null default 'unverified', created_at timestamptz default now());
