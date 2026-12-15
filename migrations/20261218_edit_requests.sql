-- ============================================================
-- 20261218_edit_requests.sql
-- Edit: personal shopping requests from the Index.
--
-- A visitor asks for brands, shops or pieces. The Worker saves the request
-- here with the service role and emails the poda inbox. Tracy's shortlist
-- lives in the shortlist column. Obinna approves it in Admin > Edits, and
-- the Worker emails the customer the edit.
--
-- The public cannot read, insert or change anything in this table. Only the
-- admin can, from the admin screen. Customer emails stay private.
--
-- Safe to re-run. It deletes nothing.
-- Needs public.is_admin() from SUPABASE_FOUNDATION.sql.
-- ============================================================

create table if not exists public.edit_requests (
  id          uuid primary key default gen_random_uuid(),
  email       text not null check (char_length(email) between 3 and 200),
  request     text not null check (char_length(request) between 3 and 1000),
  status      text not null default 'new' check (status in ('new', 'researching', 'ready', 'sent')),
  -- Each pick: name, link, type, why, found, uncertainty, include (bool),
  -- candidate ('' | 'pending' | 'added' | 'passed'), candidateWhy.
  shortlist   jsonb not null default '[]'::jsonb,
  -- A line from Obinna at the top of the email. Optional.
  note        text not null default '',
  created_at  timestamptz not null default now(),
  due_at      timestamptz not null default (now() + interval '24 hours'),
  approved_at timestamptz,
  sent_at     timestamptz
);

create index if not exists edit_requests_status_created_idx
  on public.edit_requests (status, created_at desc);

alter table public.edit_requests enable row level security;

drop policy if exists "Admin full access to edit requests" on public.edit_requests;
create policy "Admin full access to edit requests"
  on public.edit_requests for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
