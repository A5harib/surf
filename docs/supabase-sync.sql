-- surf sync: one row per profile holding its encrypted session (cookies + localStorage).
-- Run once in the Supabase SQL editor, then on each machine:
--   SURF_SYNC_SUPABASE_URL=https://<project>.supabase.co
--   SURF_SYNC_SUPABASE_KEY=<service_role key, or anon key with the policy below>
--   SURF_SYNC_PASSPHRASE=<same passphrase on every machine>
--   surf sync push   /   surf sync pull
--
-- payload_b64 is AES-256-GCM ciphertext (key from scrypt over the passphrase), so Supabase never sees a cookie.
-- hash is an HMAC of the session, not a plain digest, so it reveals nothing about cookie values either.
-- Pulls read hash first (about 80 bytes) and fetch payload_b64 only when it changed.

create table if not exists public.surf_sessions (
  profile_name text primary key,
  hash         text not null,
  cookie_count int  not null default 0,
  origin_count int  not null default 0,
  payload_b64  text not null,
  updated_at   timestamptz not null default now(),
  updated_by   text
);

-- RLS: keep it on. With the service_role key, RLS is bypassed and no policy is needed.
-- That key is full admin access to the project: keep it on machines you own, never in a browser.
alter table public.surf_sessions enable row level security;

-- Optional, only if you use the anon (or a scoped) key instead of service_role.
-- Anyone holding that key can then read and overwrite every row, so the passphrase is the only thing
-- protecting the sessions. Prefer an authenticated role scoped to your user where you can.
-- create policy "surf sync anon" on public.surf_sessions
--   for all to anon using (true) with check (true);
