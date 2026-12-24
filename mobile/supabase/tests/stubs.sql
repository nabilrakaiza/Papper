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
-- Push notifications: a push goes only to a device whose auth session still exists.
create table auth.sessions(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, created_at timestamptz default now());
-- pg_net and pg_cron, which plain Postgres does not have. http_post records the
-- request instead of sending it; push_test.sql writes the answers itself.
create schema net; create schema cron;
create table net.http_request_queue(id bigint generated always as identity primary key, url text, body jsonb, headers jsonb, timeout_milliseconds int);
create table net._http_response(id bigint, status_code int, content text, timed_out boolean, error_msg text, created timestamptz default now());
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds int default 5000)
returns bigint language sql as $$ insert into net.http_request_queue(url, body, headers, timeout_milliseconds) values ($1, $2, $4, $5) returning id $$;
create table cron.job(jobid bigint generated always as identity primary key, jobname text unique, schedule text, command text);
create table cron.job_run_details(runid bigint generated always as identity primary key, jobid bigint, end_time timestamptz);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
$$ insert into cron.job(jobname, schedule, command) values ($1, $2, $3) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
-- Storage: the bucket and object tables the photo migration writes policies on.
create schema storage;
create table storage.buckets(id text primary key, name text not null unique, public boolean default false, file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now());
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text, owner_id text, metadata jsonb, created_at timestamptz default now(), unique (bucket_id, name));
alter table storage.objects enable row level security;
grant usage on schema storage to anon, authenticated;
grant select, insert, update, delete on storage.objects to anon, authenticated; -- as Supabase does; RLS decides
