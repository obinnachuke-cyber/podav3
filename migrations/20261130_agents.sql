-- ============================================================
-- 20261130_agents.sql
-- What the admin Agents section needs from the database:
--   * agent_contacts: one row per person or account poda is courting as a
--     supplier, with a stage that runs from candidate to second batch
--   * agent_posts: the growth queue, one row per planned post or email
--
-- Both tables answer only to the admin. Run it AFTER
-- MARKETPLACE_APPLY_PART1.sql (it defines is_admin() and suppliers).
-- Safe to re-run. It adds two tables and deletes nothing.
-- ============================================================

do $$
begin
  if to_regprocedure('public.is_admin()') is null then
    raise exception 'public.is_admin() is missing. Run MARKETPLACE_APPLY_PART1.sql first.';
  end if;
  if to_regclass('public.suppliers') is null then
    raise exception 'public.suppliers is missing. Run MARKETPLACE_APPLY_PART1.sql first.';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Contacts: the supplier pipeline.
--    stage runs: candidate -> approved -> drafted -> contacted -> replied
--    -> photos -> accepted -> listed -> sold -> paid -> second_batch.
--    reference and passed sit outside the line.
-- ------------------------------------------------------------
create table if not exists public.agent_contacts (
  id              uuid primary key default gen_random_uuid(),
  handle          text,
  name            text,
  email           text,
  lane            text not null default 'other'
                  check (lane in ('closet', 'vintage', 'store', 'brand', 'other')),
  stage           text not null default 'candidate'
                  check (stage in ('candidate', 'reference', 'passed', 'approved', 'drafted',
                                   'contacted', 'replied', 'photos', 'accepted', 'listed',
                                   'sold', 'paid', 'second_batch')),
  source          text not null default 'manual',
  index_study_id  text,
  why             text,
  evidence        text,
  note            text,
  pass_reason     text,
  draft           text,
  last_touch_at   timestamptz,
  next_follow_up  date,
  supplier_id     uuid references public.suppliers(id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- One row per Instagram handle, so a re-imported candidate list never doubles up.
create unique index if not exists agent_contacts_handle_idx
  on public.agent_contacts (lower(handle)) where handle is not null;
create index if not exists agent_contacts_stage_idx on public.agent_contacts (stage);

alter table public.agent_contacts enable row level security;
drop policy if exists "Admin manages agent contacts" on public.agent_contacts;
create policy "Admin manages agent contacts"
  on public.agent_contacts for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ------------------------------------------------------------
-- 2. Posts: the growth queue.
--    status runs: idea -> ready -> approved -> posted, or skipped.
-- ------------------------------------------------------------
create table if not exists public.agent_posts (
  id             uuid primary key default gen_random_uuid(),
  title          text not null,
  channel        text not null default 'instagram_post'
                 check (channel in ('instagram_post', 'instagram_story', 'email', 'dm', 'other')),
  caption        text,
  link           text,
  audience       text,
  scheduled_for  date,
  status         text not null default 'idea'
                 check (status in ('idea', 'ready', 'approved', 'posted', 'skipped')),
  result_note    text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists agent_posts_status_idx on public.agent_posts (status);

alter table public.agent_posts enable row level security;
drop policy if exists "Admin manages agent posts" on public.agent_posts;
create policy "Admin manages agent posts"
  on public.agent_posts for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ------------------------------------------------------------
-- Check afterwards (read-only):
--   select count(*) from public.agent_contacts;
--   select count(*) from public.agent_posts;
-- ------------------------------------------------------------
