-- ============================================================
-- 20261216_agent_api.sql
-- Lets the five agents write their daily progress into the one admin
-- Dashboard, and lets Obinna edit anything they wrote.
--
--   1. payouts.is_dummy, existing payouts marked dummy.
--   2. Goals: outreach_prepared added; any Index-cards goal of 7 removed.
--   3. Prospect fields: score, qualification, reference posts, draft
--      messages, queue. Stages deferred and dormant.
--   4. More outreach event types; the stage trigger knows them.
--   5. New tables: agent_credentials, agent_events (idempotency), agent_runs,
--      agent_instructions, agent_revisions, social_metrics,
--      data_quality_flags, founder_decisions, audit_log.
--   6. content_items / content_placements / weekly_reports extended;
--      platforms limited to Instagram and Facebook.
--   7. Founder-wins: when Obinna edits a field, agents can no longer
--      overwrite it; their version is stored as a revision to accept or reject.
--   8. Audit trail on every record.
--   9. agent_call(): the ONE function the Worker calls for /api/agent/*.
--      The agent token is checked here against a stored hash. The Worker
--      uses the public anon key, so no service-role key exists anywhere in
--      the agent path. The helper functions live in schema agent_private,
--      which the API cannot reach.
--  10. admin_issue_agent_token() / admin_revoke_agent_token(): admin only.
--  11. Real state seeded: Instagram numbers Dec 7 to 13, the live post and
--      two scheduled posts, follow-up dates.
--
-- Run AFTER 20261215_dashboard.sql. Safe to re-run. It deletes only a
-- goal row of "Index cards 7", if one exists.
-- ============================================================

do $$
begin
  if to_regclass('public.agent_goals') is null or to_regclass('public.outreach_events') is null then
    raise exception 'Run 20261215_dashboard.sql first.';
  end if;
  if to_regclass('public.studies') is null then
    raise exception 'public.studies is missing. Run SUPABASE_FOUNDATION.sql first.';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Dummy flag on payouts.
-- ------------------------------------------------------------
do $$
begin
  if to_regclass('public.payouts') is not null then
    alter table public.payouts add column if not exists is_dummy boolean not null default false;
    update public.payouts set is_dummy = true
     where not is_dummy and created_at < timestamptz '2026-12-15 05:00:00+00';
  end if;
end $$;

-- ------------------------------------------------------------
-- 2. Goals.
-- ------------------------------------------------------------
delete from public.agent_goals where metric_key = 'index_cards' and target = 7;

insert into public.agent_goals (period_start, period_end, metric_key, owner_agent, target, unit, status, proposed_by, approved_at, approved_by, rationale)
values ('2026-12-14', '2026-12-20', 'outreach_prepared', 'questlove', 50, 'drafts', 'approved', 'obinna',
        timestamptz '2026-12-14 12:00:00-05', 'obinna', 'drafts written, ready to send')
on conflict do nothing;

-- ------------------------------------------------------------
-- 3. Prospect fields.
-- ------------------------------------------------------------
alter table public.agent_contacts drop constraint if exists agent_contacts_stage_check;
alter table public.agent_contacts add constraint agent_contacts_stage_check
  check (stage in ('undecided', 'draft_ready', 'contacted', 'replied', 'interested', 'applied',
                   'onboarded', 'submitted', 'live', 'sold', 'passed', 'reference', 'closed',
                   'deferred', 'dormant'));

alter table public.agent_contacts add column if not exists discovery_source       text;
alter table public.agent_contacts add column if not exists origin_index_account   text;
alter table public.agent_contacts add column if not exists origin_index_card      text;
alter table public.agent_contacts add column if not exists score_aesthetic        int  check (score_aesthetic  between 0 and 35);
alter table public.agent_contacts add column if not exists score_inventory        int  check (score_inventory  between 0 and 30);
alter table public.agent_contacts add column if not exists score_evidence         int  check (score_evidence   between 0 and 20);
alter table public.agent_contacts add column if not exists score_accessibility    int  check (score_accessibility between 0 and 15);
alter table public.agent_contacts add column if not exists score_total            int;
alter table public.agent_contacts add column if not exists score_justification    text;
alter table public.agent_contacts add column if not exists qualification_reason   text;
alter table public.agent_contacts add column if not exists reference_post_urls    text[] not null default '{}';
alter table public.agent_contacts add column if not exists draft_messages         jsonb;
alter table public.agent_contacts add column if not exists draft_edited_by_founder boolean not null default false;
alter table public.agent_contacts add column if not exists queue_date             date;
alter table public.agent_contacts add column if not exists queue_rank             int;
alter table public.agent_contacts add column if not exists queue_status           text not null default 'queued'
  check (queue_status in ('queued', 'approved', 'passed'));
alter table public.agent_contacts add column if not exists allocation_bucket      text;
alter table public.agent_contacts add column if not exists founder_locked         text[] not null default '{}';
alter table public.agent_contacts add column if not exists interest_registered_at timestamptz;
alter table public.agent_contacts add column if not exists inbound                boolean not null default false;
create index if not exists agent_contacts_queue_idx on public.agent_contacts (queue_date, queue_rank);

-- Opaque outreach token for the how-it-works link: 20 random hex characters.
-- It holds no handle, name or email and cannot be guessed from the one before.
alter table public.agent_contacts add column if not exists referral_token text
  default substr(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 1, 20);
update public.agent_contacts
   set referral_token = substr(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 1, 20)
 where referral_token is null;
create unique index if not exists agent_contacts_referral_token_idx on public.agent_contacts (referral_token);

-- ------------------------------------------------------------
-- 4. Event types and the stage trigger.
-- ------------------------------------------------------------
alter table public.outreach_events drop constraint if exists outreach_events_event_type_check;
alter table public.outreach_events add constraint outreach_events_event_type_check
  check (event_type in (
    'discovered', 'qualified', 'queued', 'drafted',
    'decision_contact', 'decision_index', 'decision_reference', 'decision_pass',
    'draft_ready', 'sent', 'follow_up_sent', 'replied', 'interested', 'not_interested',
    'applied', 'application_received', 'onboarded', 'submitted', 'product_submitted',
    'product_accepted', 'live', 'product_live', 'sold', 'product_sold', 'paid_out',
    'passed', 'deferred', 'dormant', 'closed'));
alter table public.outreach_events drop constraint if exists outreach_events_source_check;
alter table public.outreach_events add constraint outreach_events_source_check
  check (source in ('instagram_dm', 'manual', 'site', 'seed', 'api'));
alter table public.outreach_events drop constraint if exists outreach_events_recorded_by_check;
alter table public.outreach_events add constraint outreach_events_recorded_by_check
  check (recorded_by in ('obinna', 'questlove', 'lowe', 'tracy', 'magic', 'tuck', 'system'));

create or replace function public.outreach_apply_event() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  ranks text[] := array['undecided','draft_ready','contacted','replied','interested',
                        'applied','onboarded','submitted','live','sold'];
  c public.agent_contacts%rowtype;
  target text;
  cur_rank int;
  tgt_rank int;
  new_stage text;
  fix boolean := NEW.correction_of is not null;
begin
  target := case NEW.event_type
    when 'discovered' then 'undecided'   when 'qualified' then 'undecided'
    when 'draft_ready' then 'draft_ready' when 'drafted' then 'draft_ready'
    when 'sent' then 'contacted'         when 'replied' then 'replied'
    when 'interested' then 'interested'
    when 'applied' then 'applied'        when 'application_received' then 'applied'
    when 'onboarded' then 'onboarded'
    when 'submitted' then 'submitted'    when 'product_submitted' then 'submitted'
    when 'live' then 'live'              when 'product_live' then 'live'
    when 'sold' then 'sold'              when 'product_sold' then 'sold'
    when 'decision_pass' then 'passed'   when 'passed' then 'passed'
    when 'decision_reference' then 'reference' when 'decision_index' then 'reference'
    when 'deferred' then 'deferred'      when 'dormant' then 'dormant'
    when 'not_interested' then 'closed'  when 'closed' then 'closed'
    else null end;   -- queued, follow_up_sent, decision_contact, paid_out: no stage move

  select * into c from public.agent_contacts where id = NEW.agent_contact_id for update;
  cur_rank := coalesce(array_position(ranks, c.stage), 0);
  tgt_rank := array_position(ranks, target);
  new_stage := c.stage;
  if target in ('passed', 'reference', 'closed', 'deferred', 'dormant') then
    new_stage := target;
  elsif tgt_rank is not null and tgt_rank > cur_rank then
    new_stage := target;
  end if;

  update public.agent_contacts set
    stage = new_stage,
    stage_changed_at = case
      when new_stage <> c.stage then NEW.occurred_at
      when fix and NEW.event_type = 'sent' and c.stage = 'contacted' then NEW.occurred_at
      else stage_changed_at end,
    decision = case NEW.event_type
      when 'decision_contact' then 'contact' when 'decision_index' then 'index'
      when 'decision_reference' then 'reference' when 'decision_pass' then 'pass'
      else decision end,
    decision_at = case when NEW.event_type like 'decision_%' then NEW.occurred_at else decision_at end,
    discovered_at  = case when NEW.event_type = 'discovered' then least(coalesce(discovered_at, NEW.occurred_at), NEW.occurred_at) else discovered_at end,
    draft_ready_at = case when NEW.event_type in ('draft_ready', 'drafted') then least(coalesce(draft_ready_at, NEW.occurred_at), NEW.occurred_at) else draft_ready_at end,
    contacted_at   = case when NEW.event_type = 'sent'
                          then (case when fix then NEW.occurred_at else least(coalesce(contacted_at, NEW.occurred_at), NEW.occurred_at) end)
                          else contacted_at end,
    replied_at     = case when NEW.event_type = 'replied'    then least(coalesce(replied_at,    NEW.occurred_at), NEW.occurred_at) else replied_at end,
    interested_at  = case when NEW.event_type = 'interested' then least(coalesce(interested_at, NEW.occurred_at), NEW.occurred_at) else interested_at end,
    last_touch_at  = case
      when NEW.event_type in ('sent', 'follow_up_sent', 'replied')
        then (case when fix then NEW.occurred_at else greatest(coalesce(last_touch_at, NEW.occurred_at), NEW.occurred_at) end)
      else last_touch_at end,
    -- Day 5 follow-up: set once on a new send unless a date is already there.
    -- A follow-up or a reply clears it. Seeded history never sets one.
    next_follow_up = case
      when NEW.source = 'seed' then next_follow_up
      when NEW.event_type = 'sent' and next_follow_up is null
        then ((NEW.occurred_at at time zone 'America/New_York')::date + 5)
      when NEW.event_type in ('follow_up_sent', 'replied') then null
      else next_follow_up end,
    updated_at = now()
  where id = NEW.agent_contact_id;
  return null;
end $$;

-- ------------------------------------------------------------
-- 5. New tables. Every one answers only to the admin.
-- ------------------------------------------------------------
create table if not exists public.agent_credentials (
  agent        text primary key check (agent in ('questlove', 'tracy', 'magic', 'tuck', 'lowe')),
  token_hash   bytea not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

create table if not exists public.agent_events (
  agent      text not null,
  event_id   text not null,
  route      text not null,
  response   jsonb not null,
  created_at timestamptz not null default now(),
  primary key (agent, event_id)
);

create table if not exists public.agent_runs (
  id          uuid primary key default gen_random_uuid(),
  agent       text not null check (agent in ('questlove', 'tracy', 'magic', 'tuck', 'lowe')),
  started_at  timestamptz,
  finished_at timestamptz,
  status      text not null default 'ok' check (status in ('ok', 'partial', 'failed', 'skipped')),
  summary     text,
  counts      jsonb not null default '{}'::jsonb,
  errors      jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists agent_runs_agent_idx on public.agent_runs (agent, created_at desc);

create table if not exists public.agent_instructions (
  agent        text primary key check (agent in ('questlove', 'tracy', 'magic', 'tuck', 'lowe')),
  instructions text not null default '',
  updated_at   timestamptz not null default now(),
  updated_by   text not null default 'obinna'
);
insert into public.agent_instructions (agent) values ('questlove'), ('tracy'), ('magic'), ('tuck'), ('lowe')
  on conflict do nothing;

create table if not exists public.agent_revisions (
  id             uuid primary key default gen_random_uuid(),
  entity_type    text not null,
  entity_id      text not null,
  field          text not null,
  current_value  jsonb,
  proposed_value jsonb,
  proposed_by    text not null,
  event_id       text,
  status         text not null default 'proposed' check (status in ('proposed', 'accepted', 'rejected')),
  created_at     timestamptz not null default now(),
  resolved_at    timestamptz
);
create index if not exists agent_revisions_entity_idx on public.agent_revisions (entity_type, entity_id, status);

create table if not exists public.social_metrics (
  id            uuid primary key default gen_random_uuid(),
  platform      text not null check (platform in ('instagram', 'facebook')),
  account       text not null,
  period_start  date not null,
  period_end    date not null,
  metric_key    text not null,
  placement_key text,
  value         numeric check (value is null or value >= 0),   -- null means unavailable, never zero
  source        text not null default 'api' check (source in ('api', 'manual', 'seed')),
  recorded_by   text not null,
  note          text check (char_length(note) <= 200),
  recorded_at   timestamptz not null default now(),
  founder_locked text[] not null default '{}'
);
create unique index if not exists social_metrics_key_idx
  on public.social_metrics (platform, account, metric_key, period_start, period_end, coalesce(placement_key, ''));

create table if not exists public.data_quality_flags (
  id            uuid primary key default gen_random_uuid(),
  code          text not null,
  entity_type   text,
  entity_id     text,
  message       text not null,
  raised_by     text not null,
  status        text not null default 'open' check (status in ('open', 'resolved', 'dismissed')),
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz
);
create unique index if not exists data_quality_flags_open_idx
  on public.data_quality_flags (code, coalesce(entity_type, ''), coalesce(entity_id, '')) where status = 'open';

-- Dismiss, snooze or resolve an item on Needs You or Data Health for good.
-- item_key is stable (for example followup:handle), so an agent import
-- cannot bring a dismissed item back.
create table if not exists public.founder_decisions (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('needs_you', 'data_health', 'recommendation', 'queue')),
  item_key    text not null,
  decision    text not null check (decision in ('dismissed', 'snoozed', 'resolved', 'approved', 'passed', 'done')),
  until_at    timestamptz,
  note        text,
  decided_at  timestamptz not null default now(),
  unique (kind, item_key)
);

create table if not exists public.audit_log (
  id          uuid primary key default gen_random_uuid(),
  entity_type text not null,
  entity_id   text not null,
  actor       text not null,
  action      text not null check (action in ('created', 'changed', 'deleted')),
  changes     jsonb,
  at          timestamptz not null default now()
);
create index if not exists audit_log_entity_idx on public.audit_log (entity_type, entity_id, at desc);
create index if not exists audit_log_actor_idx on public.audit_log (actor, at desc);

do $$
declare t text;
begin
  foreach t in array array['agent_credentials','agent_events','agent_runs','agent_instructions','agent_revisions',
                           'social_metrics','data_quality_flags','founder_decisions','audit_log'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

drop policy if exists "Admin reads agent credentials" on public.agent_credentials;
create policy "Admin reads agent credentials" on public.agent_credentials for select to authenticated using (public.is_admin());
drop policy if exists "Admin reads agent events" on public.agent_events;
create policy "Admin reads agent events" on public.agent_events for select to authenticated using (public.is_admin());
drop policy if exists "Admin reads agent runs" on public.agent_runs;
create policy "Admin reads agent runs" on public.agent_runs for select to authenticated using (public.is_admin());
drop policy if exists "Admin reads audit log" on public.audit_log;
create policy "Admin reads audit log" on public.audit_log for select to authenticated using (public.is_admin());
drop policy if exists "Admin manages agent instructions" on public.agent_instructions;
create policy "Admin manages agent instructions" on public.agent_instructions for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "Admin manages agent revisions" on public.agent_revisions;
create policy "Admin manages agent revisions" on public.agent_revisions for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "Admin manages social metrics" on public.social_metrics;
create policy "Admin manages social metrics" on public.social_metrics for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "Admin manages data quality flags" on public.data_quality_flags;
create policy "Admin manages data quality flags" on public.data_quality_flags for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "Admin manages founder decisions" on public.founder_decisions;
create policy "Admin manages founder decisions" on public.founder_decisions for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- ------------------------------------------------------------
-- 6. Content and reports extended.
-- ------------------------------------------------------------
alter table public.content_items add column if not exists key text;
alter table public.content_items add column if not exists founder_locked text[] not null default '{}';
create unique index if not exists content_items_key_idx on public.content_items (key) where key is not null;

alter table public.content_placements add column if not exists key text;
alter table public.content_placements add column if not exists founder_locked text[] not null default '{}';
create unique index if not exists content_placements_key_idx on public.content_placements (key) where key is not null;
alter table public.content_placements drop constraint if exists content_placements_platform_check;
alter table public.content_placements add constraint content_placements_platform_check
  check (platform in ('instagram', 'facebook'));

alter table public.weekly_reports add column if not exists recommendations jsonb not null default '[]'::jsonb;
alter table public.weekly_reports add column if not exists founder_note text;
create unique index if not exists weekly_reports_period_idx on public.weekly_reports (period_start);

-- ------------------------------------------------------------
-- 7. Founder wins. A BEFORE UPDATE trigger records which fields Obinna
--    changed. Agents (the API sets poda.actor) never trip it.
-- ------------------------------------------------------------
create or replace function public.founder_lock() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cols text[] := TG_ARGV;
  c text;
  locked text[] := coalesce(OLD.founder_locked, '{}');
begin
  if coalesce(current_setting('poda.actor', true), '') <> '' or not public.is_admin() then
    return NEW;
  end if;
  foreach c in array cols loop
    if (to_jsonb(NEW) -> c) is distinct from (to_jsonb(OLD) -> c) and not (c = any(locked)) then
      locked := locked || c;
    end if;
  end loop;
  NEW.founder_locked := locked;
  if TG_TABLE_NAME = 'agent_contacts' and ('draft_messages' = any(locked) or 'draft' = any(locked)) then
    NEW.draft_edited_by_founder := true;
  end if;
  return NEW;
end $$;

drop trigger if exists agent_contacts_founder_lock on public.agent_contacts;
create trigger agent_contacts_founder_lock before update on public.agent_contacts
  for each row execute function public.founder_lock(
    'lane', 'followers_count', 'country', 'discovery_source', 'qualification_reason', 'score_justification',
    'reference_post_urls', 'draft_messages', 'draft', 'queue_date', 'queue_rank', 'allocation_bucket',
    'note', 'next_follow_up', 'why');
drop trigger if exists content_items_founder_lock on public.content_items;
create trigger content_items_founder_lock before update on public.content_items
  for each row execute function public.founder_lock('title', 'format', 'caption', 'index_study_ids', 'featured_handles', 'package_ready_at');
drop trigger if exists content_placements_founder_lock on public.content_placements;
create trigger content_placements_founder_lock before update on public.content_placements
  for each row execute function public.founder_lock('account', 'scheduled_for', 'published_at', 'live_url');
drop trigger if exists social_metrics_founder_lock on public.social_metrics;
create trigger social_metrics_founder_lock before update on public.social_metrics
  for each row execute function public.founder_lock('value');

-- Index entries keep their fields inside studies.data, so the list of
-- founder-edited fields lives there too, under data.founderEdited.
create or replace function public.studies_founder_lock() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  watched text[] := array['title', 'slug', 'framing', 'tracyInsights', 'instagram', 'category', 'relatedDropId'];
  c text;
  locked jsonb := coalesce(OLD.data -> 'founderEdited', '[]'::jsonb);
begin
  if coalesce(current_setting('poda.actor', true), '') <> '' or not public.is_admin() then
    return NEW;
  end if;
  foreach c in array watched loop
    if (NEW.data -> c) is distinct from (OLD.data -> c) and not (locked ? c) then
      locked := locked || to_jsonb(c);
    end if;
  end loop;
  NEW.data := NEW.data || jsonb_build_object('founderEdited', locked);
  return NEW;
end $$;
drop trigger if exists studies_founder_lock on public.studies;
create trigger studies_founder_lock before update on public.studies
  for each row execute function public.studies_founder_lock();

-- ------------------------------------------------------------
-- 8. Audit trail: who changed what and when, on every record.
-- ------------------------------------------------------------
create or replace function public.audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  actor text := nullif(current_setting('poda.actor', true), '');
  skip text[] := array['updated_at', 'founder_locked', 'draft_edited_by_founder', 'stage_changed_at'];
  k text;
  diff jsonb := '{}'::jsonb;
  newj jsonb;
  oldj jsonb;
  rid text;
begin
  if actor is null then
    actor := case when public.is_admin() then 'obinna' else 'system' end;
  end if;
  if TG_OP = 'DELETE' then
    insert into public.audit_log (entity_type, entity_id, actor, action) values (TG_TABLE_NAME, (to_jsonb(OLD) ->> 'id'), actor, 'deleted');
    return OLD;
  end if;
  newj := to_jsonb(NEW);
  rid := newj ->> 'id';
  if TG_OP = 'INSERT' then
    insert into public.audit_log (entity_type, entity_id, actor, action) values (TG_TABLE_NAME, rid, actor, 'created');
    return NEW;
  end if;
  oldj := to_jsonb(OLD);
  -- Index entries keep everything in one data column: log the keys inside it
  -- that changed, not the whole blob.
  if TG_TABLE_NAME = 'studies' then
    for k in select jsonb_object_keys(coalesce(newj -> 'data', '{}'::jsonb) || coalesce(oldj -> 'data', '{}'::jsonb)) loop
      if k not in ('images', 'captions', 'founderEdited') and (newj -> 'data' -> k) is distinct from (oldj -> 'data' -> k) then
        diff := diff || jsonb_build_object(k, jsonb_build_object(
          'from', case when jsonb_typeof(oldj -> 'data' -> k) = 'string' then to_jsonb(left(oldj -> 'data' ->> k, 400)) else oldj -> 'data' -> k end,
          'to',   case when jsonb_typeof(newj -> 'data' -> k) = 'string' then to_jsonb(left(newj -> 'data' ->> k, 400)) else newj -> 'data' -> k end));
      end if;
    end loop;
    skip := skip || array['data'];
  end if;
  for k in select jsonb_object_keys(newj) loop
    if not (k = any(skip)) and (newj -> k) is distinct from (oldj -> k) then
      diff := diff || jsonb_build_object(k, jsonb_build_object(
        'from', case when jsonb_typeof(oldj -> k) = 'string' then to_jsonb(left(oldj ->> k, 400)) else oldj -> k end,
        'to',   case when jsonb_typeof(newj -> k) = 'string' then to_jsonb(left(newj ->> k, 400)) else newj -> k end));
    end if;
  end loop;
  if diff <> '{}'::jsonb then
    insert into public.audit_log (entity_type, entity_id, actor, action, changes) values (TG_TABLE_NAME, rid, actor, 'changed', diff);
  end if;
  return NEW;
end $$;

do $$
declare t text;
begin
  foreach t in array array['agent_contacts','agent_goals','content_items','content_placements',
                           'social_metrics','weekly_reports','studies'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_audit', t);
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.audit_row()', t || '_audit', t);
  end loop;
end $$;

-- ------------------------------------------------------------
-- 9. The agent API. Helpers first, in a schema the API cannot reach.
-- ------------------------------------------------------------
create schema if not exists agent_private;
revoke all on schema agent_private from public;

create or replace function agent_private.fail(msg text) returns void
language plpgsql as $$ begin raise exception '%', msg using errcode = 'P0400'; end $$;

create or replace function agent_private.norm_handle(t text) returns text
language sql immutable as $$
  select regexp_replace(regexp_replace(regexp_replace(lower(trim(coalesce(t, ''))),
    '^(https?://)?(www\.)?instagram\.com/', ''), '[/?#].*$', ''), '^@', '')
$$;

-- Trimmed text, null when blank, error when too long.
create or replace function agent_private.t(p jsonb, k text, mx int) returns text
language plpgsql as $$
declare v text;
begin
  if p is null or not (p ? k) or jsonb_typeof(p -> k) = 'null' then return null; end if;
  if jsonb_typeof(p -> k) <> 'string' then perform agent_private.fail(k || ' must be text'); end if;
  v := nullif(trim(p ->> k), '');
  if v is not null and char_length(v) > mx then perform agent_private.fail(k || ' is longer than ' || mx || ' characters'); end if;
  return v;
end $$;

create or replace function agent_private.i(p jsonb, k text, lo int, hi int) returns int
language plpgsql as $$
declare v text;
begin
  if p is null or not (p ? k) or jsonb_typeof(p -> k) = 'null' then return null; end if;
  v := p ->> k;
  if jsonb_typeof(p -> k) <> 'number' or v !~ '^-?[0-9]+$' then perform agent_private.fail(k || ' must be a whole number'); end if;
  if v::numeric < lo or v::numeric > hi then perform agent_private.fail(k || ' must be between ' || lo || ' and ' || hi); end if;
  return v::int;
end $$;

create or replace function agent_private.d(p jsonb, k text) returns date
language plpgsql as $$
begin
  if p is null or not (p ? k) or jsonb_typeof(p -> k) = 'null' then return null; end if;
  return (p ->> k)::date;
exception when others then
  perform agent_private.fail(k || ' must be a date like 2026-12-14');
  return null;
end $$;

create or replace function agent_private.ts(p jsonb, k text) returns timestamptz
language plpgsql as $$
begin
  if p is null or not (p ? k) or jsonb_typeof(p -> k) = 'null' then return null; end if;
  return (p ->> k)::timestamptz;
exception when others then
  perform agent_private.fail(k || ' must be a timestamp like 2026-12-14T15:00:00-05:00');
  return null;
end $$;

-- Writes a field either directly or, when Obinna owns it, as a revision.
-- Returns how many revisions were stored. `tbl` has founder_locked and id.
create or replace function agent_private.apply_fields(
  tbl text, rid text, cur jsonb, locked text[], extra_locked boolean, extra_cols text[],
  v jsonb, p_actor text, p_event text
) returns int
language plpgsql set search_path = public as $$
declare
  k text; sets text[] := '{}'; revs int := 0;
begin
  for k in select jsonb_object_keys(v) loop
    if (cur -> k) is not distinct from (v -> k) then continue; end if;
    if k = any(coalesce(locked, '{}')) or (extra_locked and k = any(extra_cols)) then
      -- The flat draft text mirrors draft_messages; one revision is enough.
      if k = 'draft' and v ? 'draft_messages' then continue; end if;
      if not exists (select 1 from public.agent_revisions r
                      where r.entity_type = tbl and r.entity_id = rid and r.field = k
                        and r.status = 'proposed' and r.proposed_value is not distinct from (v -> k)) then
        insert into public.agent_revisions (entity_type, entity_id, field, current_value, proposed_value, proposed_by, event_id)
        values (tbl, rid, k, cur -> k, v -> k, p_actor, p_event);
        revs := revs + 1;
      end if;
    else
      sets := sets || format('%I = (jsonb_populate_record(null::public.%I, $2)).%I', k, tbl, k);
    end if;
  end loop;
  if array_length(sets, 1) > 0 then
    execute format('update public.%I set %s, updated_at = now() where id::text = $1', tbl, array_to_string(sets, ', '))
      using rid, v;
  end if;
  return revs;
end $$;

-- One outreach event in. The only place an agent event is written.
create or replace function agent_private.ingest_event(
  p_handle text, p_type text, p_occ timestamptz, p_by text, p_source text,
  p_note text, p_review boolean, p_create boolean
) returns text
language plpgsql set search_path = public as $$
declare cid uuid; seed_id uuid; n int;
begin
  select id into cid from public.agent_contacts where lower(handle) = p_handle;
  if cid is null then
    if not p_create then
      perform agent_private.fail('Unknown handle ' || p_handle || '. POST /api/agent/prospects first.');
    end if;
    insert into public.agent_contacts (handle, source, stage, discovered_at)
      values (p_handle, 'dm_detected', 'undecided', p_occ)
      on conflict (lower(handle)) where handle is not null do nothing;
    select id into cid from public.agent_contacts where lower(handle) = p_handle;
  end if;
  seed_id := null;
  if p_type = 'sent' then
    -- A first send on the same New York date as a date-only seed is the same send.
    select e.id into seed_id from public.outreach_events e
     where e.agent_contact_id = cid and e.event_type = 'sent' and e.source = 'seed'
       and (e.occurred_at at time zone 'America/New_York')::date = (p_occ at time zone 'America/New_York')::date
       and not exists (select 1 from public.outreach_events c where c.correction_of = e.id)
     limit 1;
  end if;
  insert into public.outreach_events
    (agent_contact_id, event_type, occurred_at, recorded_by, source, note, needs_review, correction_of)
  values (cid, p_type, p_occ, p_by, p_source, p_note, p_review, seed_id)
  on conflict (agent_contact_id, event_type, occurred_at) do nothing;
  get diagnostics n = row_count;
  return case when n = 1 then 'inserted' else 'skipped' end;
end $$;

-- The admin paste-in import now shares that one function.
create or replace function public.import_outreach_events(payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ev jsonb; h text; et text; occ timestamptz; nt text;
  ins int := 0; skp int := 0; rej int := 0;
  newest timestamptz; bad jsonb := '[]'::jsonb; r text;
begin
  if not public.is_admin() then raise exception 'Admin only.'; end if;
  for ev in select * from jsonb_array_elements(coalesce(payload -> 'outreach_events', '[]'::jsonb)) loop
    h := agent_private.norm_handle(ev ->> 'handle');
    et := ev ->> 'event_type';
    begin occ := (ev ->> 'occurred_at')::timestamptz; exception when others then occ := null; end;
    nt := left(nullif(trim(coalesce(ev ->> 'note', '')), ''), 200);
    if h !~ '^[a-z0-9._]{1,30}$'
       or et is null or et not in ('sent', 'follow_up_sent', 'replied', 'interested', 'not_interested')
       or occ is null then
      rej := rej + 1;
      bad := bad || jsonb_build_array(jsonb_build_object('handle', ev ->> 'handle', 'event_type', et));
      continue;
    end if;
    r := agent_private.ingest_event(h, et, occ, 'lowe', 'instagram_dm', nt, coalesce((ev ->> 'needs_review')::boolean, false), true);
    if r = 'inserted' then ins := ins + 1; else skp := skp + 1; end if;
    if newest is null or occ > newest then newest := occ; end if;
  end loop;
  insert into public.import_log (kind, inserted, skipped, rejected, newest_event_at)
    values ('outreach', ins, skp, rej, newest);
  return jsonb_build_object('inserted', ins, 'skipped', skp, 'rejected', rej, 'rejected_items', bad);
end $$;
revoke all on function public.import_outreach_events(jsonb) from public;
grant execute on function public.import_outreach_events(jsonb) to authenticated;

-- ---------- POST /api/agent/prospects (Questlove) ----------
create or replace function agent_private.h_prospects(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  h text := agent_private.norm_handle(p ->> 'handle');
  c public.agent_contacts%rowtype;
  v jsonb := '{}'::jsonb;
  created boolean := false;
  revs int := 0;
  lane text; st text; msgs jsonb; m1 text; m2 text; m3 text; urls jsonb; u text;
  s1 int; s2 int; s3 int; s4 int;
  tx text; n int; scored boolean;
  had_draft boolean;
begin
  if h !~ '^[a-z0-9._]{1,30}$' then
    perform agent_private.fail('handle is required: the Instagram username without @, using a-z, 0-9, dot and underscore');
  end if;
  lane := agent_private.t(p, 'lane', 20);
  if lane is not null and lane not in ('closet', 'vintage', 'store', 'brand', 'other') then
    perform agent_private.fail('lane must be closet, vintage, store, brand or other');
  end if;
  st := agent_private.t(p, 'status', 20);
  if st is not null and st not in ('undecided', 'draft_ready') then
    perform agent_private.fail('status must be undecided or draft_ready. Later stages come from outreach events.');
  end if;

  -- Draft: three messages. 1 Index link, 2 text with no links, 3 the how-it-works link.
  if p ? 'draft_messages' and jsonb_typeof(p -> 'draft_messages') <> 'null' then
    msgs := p -> 'draft_messages';
    if jsonb_typeof(msgs) <> 'array' or jsonb_array_length(msgs) <> 3
       or exists (select 1 from jsonb_array_elements(msgs) e where jsonb_typeof(e) <> 'string') then
      perform agent_private.fail('draft_messages must be an array of exactly 3 strings');
    end if;
    m1 := trim(msgs ->> 0); m2 := trim(msgs ->> 1); m3 := trim(msgs ->> 2);
    if least(char_length(m1), char_length(m2), char_length(m3)) < 1 or greatest(char_length(m1), char_length(m2), char_length(m3)) > 1000 then
      perform agent_private.fail('each draft message must be 1 to 1000 characters');
    end if;
    if m1 !~* 'podapodapoda\.co/(index|go)/' then
      perform agent_private.fail('draft message 1 must contain the seller''s Index link (https://podapodapoda.co/index/...)');
    end if;
    if m2 ~* '(https?://|www\.|[a-z0-9-]+\.(co|com|io|net|org|me|shop|store)\b)' then
      perform agent_private.fail('draft message 2 must be text with no links');
    end if;
    if m3 !~ 'https://podapodapoda\.co/how-it-works' then
      perform agent_private.fail('draft message 3 must contain https://podapodapoda.co/how-it-works');
    end if;
    v := v || jsonb_build_object('draft_messages', jsonb_build_array(m1, m2, m3),
                                 'draft', m1 || E'\n\n' || m2 || E'\n\n' || m3);
  end if;
  if st = 'draft_ready' and not (v ? 'draft_messages') and not exists
       (select 1 from public.agent_contacts x where lower(x.handle) = h and x.draft_messages is not null) then
    perform agent_private.fail('status draft_ready needs draft_messages');
  end if;

  -- Score: four parts or none. Total is always the sum.
  s1 := agent_private.i(p, 'score_aesthetic', 0, 35);
  s2 := agent_private.i(p, 'score_inventory', 0, 30);
  s3 := agent_private.i(p, 'score_evidence', 0, 20);
  s4 := agent_private.i(p, 'score_accessibility', 0, 15);
  scored := s1 is not null or s2 is not null or s3 is not null or s4 is not null;
  if scored then
    if s1 is null or s2 is null or s3 is null or s4 is null then
      perform agent_private.fail('send all four score parts: score_aesthetic (35), score_inventory (30), score_evidence (20), score_accessibility (15)');
    end if;
    v := v || jsonb_build_object('score_aesthetic', s1, 'score_inventory', s2, 'score_evidence', s3,
                                 'score_accessibility', s4, 'score_total', s1 + s2 + s3 + s4);
  end if;
  tx := agent_private.t(p, 'score_justification', 1200);
  if tx is not null then v := v || jsonb_build_object('score_justification', tx); end if;
  tx := agent_private.t(p, 'qualification_reason', 800);
  if tx is not null then v := v || jsonb_build_object('qualification_reason', tx); end if;

  if p ? 'reference_post_urls' and jsonb_typeof(p -> 'reference_post_urls') <> 'null' then
    urls := p -> 'reference_post_urls';
    if jsonb_typeof(urls) <> 'array' or jsonb_array_length(urls) > 10 then
      perform agent_private.fail('reference_post_urls must be a list of up to 10 Instagram post links');
    end if;
    for u in select jsonb_array_elements_text(urls) loop
      if u !~ '^https://(www\.)?instagram\.com/(p|reel|tv)/[A-Za-z0-9_-]+/?' then
        perform agent_private.fail('reference_post_urls must be https://www.instagram.com/p/... links');
      end if;
    end loop;
    v := v || jsonb_build_object('reference_post_urls', (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements(urls) x));
  end if;

  if lane is not null then v := v || jsonb_build_object('lane', lane); end if;
  if p ? 'followers' and jsonb_typeof(p -> 'followers') <> 'null' then
    v := v || jsonb_build_object('followers_count', agent_private.i(p, 'followers', 0, 1000000000));
  end if;
  tx := agent_private.t(p, 'country', 60);                if tx is not null then v := v || jsonb_build_object('country', tx); end if;
  tx := agent_private.t(p, 'discovery_source', 80);       if tx is not null then v := v || jsonb_build_object('discovery_source', tx); end if;
  tx := agent_private.t(p, 'origin_index_account', 60);   if tx is not null then v := v || jsonb_build_object('origin_index_account', tx); end if;
  tx := agent_private.t(p, 'origin_index_card', 120);     if tx is not null then v := v || jsonb_build_object('origin_index_card', tx); end if;
  tx := agent_private.t(p, 'allocation_bucket', 40);      if tx is not null then v := v || jsonb_build_object('allocation_bucket', tx); end if;
  if p ? 'queue_date' and jsonb_typeof(p -> 'queue_date') <> 'null' then
    v := v || jsonb_build_object('queue_date', agent_private.d(p, 'queue_date'));
  end if;
  if p ? 'queue_rank' and jsonb_typeof(p -> 'queue_rank') <> 'null' then
    v := v || jsonb_build_object('queue_rank', agent_private.i(p, 'queue_rank', 1, 10000));
  end if;

  select * into c from public.agent_contacts where lower(handle) = h for update;
  if not found then
    created := true;
    insert into public.agent_contacts (handle, source, stage, lane)
      values (h, 'questlove', 'undecided', coalesce(lane, 'other'))
      returning * into c;
    perform agent_private.ingest_event(h, 'discovered', clock_timestamp(), a, 'api', null, false, false);
  end if;
  had_draft := c.draft_messages is not null;

  -- Message 3 always carries this prospect's own link: how-it-works?ref=token.
  if v ? 'draft_messages' then
    m3 := regexp_replace(v -> 'draft_messages' ->> 2, 'https://podapodapoda\.co/how-it-works(\?ref=[A-Za-z0-9]+)?',
                         'https://podapodapoda.co/how-it-works?ref=' || c.referral_token);
    v := v || jsonb_build_object('draft_messages', jsonb_build_array(v -> 'draft_messages' ->> 0, v -> 'draft_messages' ->> 1, m3),
                                 'draft', (v -> 'draft_messages' ->> 0) || E'\n\n' || (v -> 'draft_messages' ->> 1) || E'\n\n' || m3);
  end if;

  if v <> '{}'::jsonb then
    revs := agent_private.apply_fields('agent_contacts', c.id::text, to_jsonb(c), c.founder_locked,
                                       c.draft_edited_by_founder, array['draft_messages', 'draft'], v, a, p ->> 'event_id');
  end if;

  if scored and c.score_total is null then
    perform agent_private.ingest_event(h, 'qualified', clock_timestamp(), a, 'api', null, false, false);
  end if;
  if (v ? 'queue_date') then
    perform agent_private.ingest_event(h, 'queued', clock_timestamp(), a, 'api', null, false, false);
  end if;
  if (st = 'draft_ready' or (st is null and v ? 'draft_messages')) and not had_draft then
    perform agent_private.ingest_event(h, 'drafted', clock_timestamp(), a, 'api', null, false, false);
  end if;

  select * into c from public.agent_contacts where id = c.id;
  return jsonb_build_object('ok', true, 'status', case when created then 201 else 200 end,
    'created', created, 'revisions_stored', revs,
    'prospect', jsonb_build_object('id', c.id, 'handle', c.handle, 'stage', c.stage, 'lane', c.lane,
      'score_total', c.score_total, 'queue_date', c.queue_date, 'queue_rank', c.queue_rank,
      'draft_edited_by_founder', c.draft_edited_by_founder,
      'outreach_link', 'https://podapodapoda.co/how-it-works?ref=' || c.referral_token,
      'instagram_url', 'https://www.instagram.com/' || c.handle || '/'));
end $$;

-- ---------- POST /api/agent/outreach-events (Questlove, Lowe) ----------
create or replace function agent_private.h_events(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  items jsonb; ev jsonb; h text; et text; occ timestamptz; nt text; allowed text[]; review boolean;
  ins int := 0; skp int := 0; r text;
begin
  allowed := case a
    when 'questlove' then array['discovered', 'qualified', 'queued', 'drafted', 'passed', 'deferred', 'dormant']
    else array['sent', 'follow_up_sent', 'replied', 'interested', 'not_interested',
               'applied', 'onboarded', 'submitted', 'live', 'sold'] end;
  items := case when jsonb_typeof(p -> 'events') = 'array' then p -> 'events' else jsonb_build_array(p) end;
  if jsonb_array_length(items) < 1 or jsonb_array_length(items) > 500 then
    perform agent_private.fail('send 1 to 500 events');
  end if;
  for ev in select * from jsonb_array_elements(items) loop
    h := agent_private.norm_handle(ev ->> 'handle');
    et := ev ->> 'event_type';
    if h !~ '^[a-z0-9._]{1,30}$' then perform agent_private.fail('handle is required, without @'); end if;
    if et is null or not (et = any(allowed)) then
      perform agent_private.fail('event_type for ' || a || ' must be one of: ' || array_to_string(allowed, ', '));
    end if;
    occ := coalesce(agent_private.ts(ev, 'occurred_at'), now());
    if occ > now() + interval '10 minutes' then perform agent_private.fail('occurred_at cannot be in the future'); end if;
    if occ < timestamptz '2025-01-01' then perform agent_private.fail('occurred_at is too old to be right'); end if;
    nt := agent_private.t(ev, 'note', 200);
    -- Site-side outcomes from Lowe are facts to confirm, not approvals.
    review := et in ('applied', 'onboarded', 'submitted', 'live', 'sold')
              or coalesce((ev ->> 'needs_review')::boolean, false);
    r := agent_private.ingest_event(h, et, occ, a,
           case when a = 'lowe' and et in ('sent', 'follow_up_sent', 'replied', 'interested', 'not_interested') then 'instagram_dm' else 'api' end,
           nt, review, a = 'lowe');
    if r = 'inserted' then ins := ins + 1; else skp := skp + 1; end if;
  end loop;
  return jsonb_build_object('ok', true, 'status', case when ins > 0 then 201 else 200 end, 'inserted', ins, 'skipped_duplicates', skp);
end $$;

-- ---------- POST /api/agent/index-entries (Tracy) ----------
create or replace function agent_private.h_index(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  slug text := lower(trim(coalesce(p ->> 'slug', '')));
  s public.studies%rowtype;
  v jsonb := '{}'::jsonb; cur jsonb; locked jsonb; k text; revs int := 0; created boolean := false;
  tx text; hnd text;
begin
  if slug !~ '^[a-z0-9][a-z0-9-]{1,80}$' then
    perform agent_private.fail('slug is required: lowercase letters, numbers and hyphens');
  end if;
  tx := agent_private.t(p, 'caption', 1500);      if tx is not null then v := v || jsonb_build_object('framing', tx); end if;
  tx := agent_private.t(p, 'more_note', 4000);    if tx is not null then v := v || jsonb_build_object('tracyInsights', tx); end if;
  tx := agent_private.t(p, 'title', 140);         if tx is not null then v := v || jsonb_build_object('title', tx); end if;
  tx := agent_private.t(p, 'category', 60);       if tx is not null then v := v || jsonb_build_object('category', tx); end if;
  tx := agent_private.t(p, 'folder', 120);        if tx is not null then v := v || jsonb_build_object('relatedDropId', tx); end if;
  if p ? 'seller_handle' and jsonb_typeof(p -> 'seller_handle') <> 'null' then
    hnd := agent_private.norm_handle(p ->> 'seller_handle');
    if hnd !~ '^[a-z0-9._]{1,30}$' then perform agent_private.fail('seller_handle must be an Instagram username'); end if;
    v := v || jsonb_build_object('instagram', hnd);
  end if;

  select * into s from public.studies where id = slug or data ->> 'slug' = slug limit 1 for update;
  if not found then
    created := true;
    if not (v ? 'title') then
      if v ? 'instagram' then v := v || jsonb_build_object('title', '@' || (v ->> 'instagram'));
      else perform agent_private.fail('title is required for a new Index entry'); end if;
    end if;
    -- New entries are always drafts. Only Obinna publishes.
    insert into public.studies (id, data)
      values (slug, jsonb_build_object('id', slug, 'slug', slug, 'status', 'draft', 'studyNumber', '',
                'date', to_char(now() at time zone 'America/New_York', 'YYYY-MM-DD'),
                'images', '[]'::jsonb, 'captions', '[]'::jsonb, 'createdBy', a) || v);
  else
    locked := coalesce(s.data -> 'founderEdited', '[]'::jsonb);
    cur := s.data;
    for k in select jsonb_object_keys(v) loop
      if (cur -> k) is not distinct from (v -> k) then continue; end if;
      if locked ? k then
        if not exists (select 1 from public.agent_revisions r where r.entity_type = 'studies' and r.entity_id = s.id
                        and r.field = k and r.status = 'proposed' and r.proposed_value is not distinct from (v -> k)) then
          insert into public.agent_revisions (entity_type, entity_id, field, current_value, proposed_value, proposed_by, event_id)
          values ('studies', s.id, k, cur -> k, v -> k, a, p ->> 'event_id');
          revs := revs + 1;
        end if;
      else
        update public.studies set data = data || jsonb_build_object(k, v -> k) where id = s.id;
      end if;
    end loop;
  end if;
  select * into s from public.studies where id = slug or data ->> 'slug' = slug limit 1;
  return jsonb_build_object('ok', true, 'status', case when created then 201 else 200 end,
    'created', created, 'revisions_stored', revs,
    'entry', jsonb_build_object('id', s.id, 'slug', s.data ->> 'slug', 'status', s.data ->> 'status',
                                'founder_edited_fields', coalesce(s.data -> 'founderEdited', '[]'::jsonb)));
end $$;

-- ---------- POST /api/agent/content (Magic) ----------
create or replace function agent_private.h_content(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  ckey text := lower(trim(coalesce(p ->> 'key', '')));
  c public.content_items%rowtype;
  v jsonb := '{}'::jsonb; st text; fmt text; tx text; created boolean := false; revs int := 0;
  arr jsonb; x text; ready timestamptz;
begin
  if ckey !~ '^[a-z0-9][a-z0-9._:-]{2,100}$' then
    perform agent_private.fail('key is required: your own stable id for this package, lowercase, 3 to 100 characters');
  end if;
  tx := agent_private.t(p, 'title', 200);    if tx is not null then v := v || jsonb_build_object('title', tx); end if;
  tx := agent_private.t(p, 'caption', 2200); if tx is not null then v := v || jsonb_build_object('caption', tx); end if;
  fmt := agent_private.t(p, 'format', 40);
  if fmt is not null then
    if fmt not in ('store_brand_feature', 'three_pick_carousel', 'garment_feature', 'styling_comparison', 'index_content', 'shop_inventory', 'other') then
      perform agent_private.fail('format must be store_brand_feature, three_pick_carousel, garment_feature, styling_comparison, index_content, shop_inventory or other');
    end if;
    v := v || jsonb_build_object('format', fmt);
  end if;
  st := agent_private.t(p, 'status', 30);
  if st is not null and st not in ('idea', 'in_production', 'package_ready') then
    perform agent_private.fail('status must be idea, in_production or package_ready. Approval and publishing are not yours.');
  end if;
  ready := agent_private.ts(p, 'package_ready_at');
  if ready is not null then
    if ready > now() + interval '10 minutes' then perform agent_private.fail('package_ready_at cannot be in the future'); end if;
    v := v || jsonb_build_object('package_ready_at', ready);
  end if;
  foreach x in array array['index_study_ids', 'featured_handles'] loop
    if p ? x and jsonb_typeof(p -> x) <> 'null' then
      arr := p -> x;
      if jsonb_typeof(arr) <> 'array' or jsonb_array_length(arr) > 30 then perform agent_private.fail(x || ' must be a list of up to 30'); end if;
      if x = 'featured_handles' then
        arr := (select coalesce(jsonb_agg(agent_private.norm_handle(e)), '[]'::jsonb) from jsonb_array_elements_text(arr) e);
      end if;
      v := v || jsonb_build_object(x, arr);
    end if;
  end loop;

  select * into c from public.content_items where content_items.key = ckey for update;
  if not found then
    created := true;
    if not (v ? 'title') then perform agent_private.fail('title is required for a new package'); end if;
    st := coalesce(st, 'idea');
    insert into public.content_items (key, title, owner_agent, status, package_ready_at)
      values (ckey, v ->> 'title', a, st, case when st = 'package_ready' then coalesce(ready, now()) end)
      returning * into c;
    v := v - 'title' - 'package_ready_at';
  elsif st is not null and c.status in ('idea', 'in_production', 'package_ready') and st <> c.status then
    v := v || jsonb_build_object('status', st);
    if st = 'package_ready' and c.package_ready_at is null and not (v ? 'package_ready_at') then
      v := v || jsonb_build_object('package_ready_at', now());
    end if;
  end if;
  if v <> '{}'::jsonb then
    revs := agent_private.apply_fields('content_items', c.id::text, to_jsonb(c), c.founder_locked, false, '{}', v, a, p ->> 'event_id');
  end if;
  select * into c from public.content_items where id = c.id;
  return jsonb_build_object('ok', true, 'status', case when created then 201 else 200 end, 'created', created,
    'revisions_stored', revs,
    'content', jsonb_build_object('id', c.id, 'key', c.key, 'status', c.status, 'package_ready_at', c.package_ready_at));
end $$;

-- ---------- POST /api/agent/placements (Tuck) ----------
create or replace function agent_private.h_placements(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  pkey text := lower(trim(coalesce(p ->> 'key', '')));
  pl public.content_placements%rowtype;
  ci public.content_items%rowtype;
  v jsonb := '{}'::jsonb; plat text; st text; acct text; url text; sched timestamptz; pub timestamptz;
  created boolean := false; revs int := 0; post_re text;
begin
  if pkey !~ '^[a-z0-9][a-z0-9._:-]{2,100}$' then
    perform agent_private.fail('key is required: your own stable id for this placement, lowercase, 3 to 100 characters');
  end if;
  plat := agent_private.t(p, 'platform', 20);
  st := agent_private.t(p, 'status', 30);
  if st is not null and st not in ('scheduled', 'published_verified', 'failed') then
    perform agent_private.fail('status must be scheduled, published_verified or failed');
  end if;
  url := agent_private.t(p, 'live_url', 400);
  sched := agent_private.ts(p, 'scheduled_for');
  pub := agent_private.ts(p, 'published_at');
  acct := agent_private.t(p, 'account', 80);

  select * into pl from public.content_placements where content_placements.key = pkey for update;
  if not found then
    created := true;
    if plat is null or plat not in ('instagram', 'facebook') then perform agent_private.fail('platform must be instagram or facebook'); end if;
    if st is null then perform agent_private.fail('status is required for a new placement'); end if;
    if p ? 'content_item_id' then
      select * into ci from public.content_items where id::text = p ->> 'content_item_id';
    else
      select * into ci from public.content_items where content_items.key = lower(trim(coalesce(p ->> 'content_key', '')));
    end if;
    if ci.id is null then perform agent_private.fail('content_key (or content_item_id) must name an existing package. POST /api/agent/content first.'); end if;
    insert into public.content_placements (key, content_item_id, platform, account, status)
      values (pkey, ci.id, plat, coalesce(acct, case plat when 'instagram' then 'selectpoda' else 'Selectpoda' end), 'planned')
      returning * into pl;
  else
    if plat is not null and plat <> pl.platform then perform agent_private.fail('platform cannot change on an existing placement'); end if;
  end if;

  if st is not null then
    if pl.status = 'published_verified' and st <> 'published_verified' then
      perform agent_private.fail('a verified post cannot go back to ' || st);
    end if;
    if st = 'scheduled' and coalesce(sched, pl.scheduled_for) is null then perform agent_private.fail('scheduled needs scheduled_for'); end if;
    if st = 'published_verified' then
      if url is null and pl.live_url is null then perform agent_private.fail('published_verified needs the live_url of the post'); end if;
      post_re := case pl.platform
           when 'instagram' then '^https://(www\.)?instagram\.com/(p|reel|tv)/[A-Za-z0-9_-]+/?'
           else '^https://(www\.|m\.)?facebook\.com/.+' end;
      if coalesce(url, pl.live_url) !~ post_re then
        perform agent_private.fail('live_url must be a real ' || pl.platform || ' post link');
      end if;
      if coalesce(pub, pl.published_at) is null then perform agent_private.fail('published_verified needs published_at'); end if;
      if coalesce(pub, pl.published_at) > now() + interval '10 minutes' then perform agent_private.fail('published_at cannot be in the future'); end if;
    end if;
    v := v || jsonb_build_object('status', st);
    if st = 'published_verified' then v := v || jsonb_build_object('verified_at', now(), 'verified_by', a); end if;
  end if;
  if url is not null then v := v || jsonb_build_object('live_url', url); end if;
  if sched is not null then v := v || jsonb_build_object('scheduled_for', sched); end if;
  if pub is not null then v := v || jsonb_build_object('published_at', pub); end if;
  if acct is not null and not created then v := v || jsonb_build_object('account', acct); end if;

  if v <> '{}'::jsonb then
    revs := agent_private.apply_fields('content_placements', pl.id::text, to_jsonb(pl), pl.founder_locked, false, '{}', v, a, p ->> 'event_id');
  end if;
  select * into pl from public.content_placements where id = pl.id;
  if pl.status = 'published_verified' then
    update public.content_items set status = 'published', updated_at = now() where id = pl.content_item_id and status <> 'published';
  end if;
  return jsonb_build_object('ok', true, 'status', case when created then 201 else 200 end, 'created', created,
    'revisions_stored', revs,
    'placement', jsonb_build_object('id', pl.id, 'key', pl.key, 'platform', pl.platform, 'status', pl.status,
      'scheduled_for', pl.scheduled_for, 'published_at', pl.published_at, 'live_url', pl.live_url));
end $$;

-- ---------- POST /api/agent/social-metrics (Lowe, Tuck) ----------
create or replace function agent_private.h_metrics(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  plat text := agent_private.t(p, 'platform', 20);
  acct text := coalesce(agent_private.t(p, 'account', 80), case agent_private.t(p, 'platform', 20) when 'facebook' then 'Selectpoda' else 'selectpoda' end);
  ps date := agent_private.d(p, 'period_start');
  pe date := agent_private.d(p, 'period_end');
  pk text := agent_private.t(p, 'placement_key', 100);
  m jsonb := p -> 'metrics';
  k text; val jsonb; num numeric; cur public.social_metrics%rowtype;
  ins int := 0; upd int := 0; revs int := 0; unavailable int := 0; keys text[];
begin
  if plat is null or plat not in ('instagram', 'facebook') then perform agent_private.fail('platform must be instagram or facebook'); end if;
  if ps is null or pe is null or pe < ps or pe - ps > 31 then perform agent_private.fail('period_start and period_end are required, at most 31 days apart'); end if;
  if ps > (now() at time zone 'America/New_York')::date then perform agent_private.fail('period_start cannot be in the future'); end if;
  if m is null or jsonb_typeof(m) <> 'object' or m = '{}'::jsonb then
    perform agent_private.fail('metrics must be an object like {"views": 309, "viewers": null}. Use null when a number is unavailable, never 0.');
  end if;
  keys := array['views', 'viewers', 'interactions', 'likes', 'comments', 'shares', 'saves', 'profile_visits', 'bio_link_taps', 'followers', 'reach'];
  for k in select jsonb_object_keys(m) loop
    if not (k = any(keys)) then perform agent_private.fail('unknown metric ' || k || '. Allowed: ' || array_to_string(keys, ', ')); end if;
    val := m -> k;
    if jsonb_typeof(val) = 'null' then
      num := null;
    elsif jsonb_typeof(val) = 'number' then
      num := (m ->> k)::numeric;
      if num < 0 then perform agent_private.fail(k || ' cannot be negative'); end if;
    else
      perform agent_private.fail(k || ' must be a number or null');
    end if;
    select * into cur from public.social_metrics s
     where s.platform = plat and s.account = acct and s.metric_key = k and s.period_start = ps and s.period_end = pe
       and coalesce(s.placement_key, '') = coalesce(pk, '') for update;
    if not found then
      insert into public.social_metrics (platform, account, period_start, period_end, metric_key, placement_key, value, source, recorded_by, note)
        values (plat, acct, ps, pe, k, pk, num, 'api', a, agent_private.t(p, 'note', 200));
      ins := ins + 1;
    elsif cur.value is distinct from num then
      if 'value' = any(cur.founder_locked) or cur.source = 'manual' then
        if not exists (select 1 from public.agent_revisions r where r.entity_type = 'social_metrics' and r.entity_id = cur.id::text
                        and r.status = 'proposed' and r.proposed_value is not distinct from to_jsonb(num)) then
          insert into public.agent_revisions (entity_type, entity_id, field, current_value, proposed_value, proposed_by, event_id)
          values ('social_metrics', cur.id::text, 'value', to_jsonb(cur.value), to_jsonb(num), a, p ->> 'event_id');
          revs := revs + 1;
        end if;
      else
        update public.social_metrics set value = num, recorded_by = a, recorded_at = now(), source = 'api' where id = cur.id;
        upd := upd + 1;
      end if;
    end if;
    if num is null then unavailable := unavailable + 1; end if;
  end loop;
  return jsonb_build_object('ok', true, 'status', case when ins > 0 then 201 else 200 end,
    'inserted', ins, 'updated', upd, 'revisions_stored', revs, 'unavailable', unavailable);
end $$;

-- ---------- POST /api/agent/goals (Lowe proposes only) ----------
create or replace function agent_private.h_goals(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  items jsonb; g jsonb; ps date := agent_private.d(p, 'period_start'); pe date;
  mk text; tgt numeric; owner text; n int := 0;
  owners jsonb := '{"seller_outreach":"questlove","outreach_prepared":"questlove","index_cards":"tracy",
                    "content_packages":"magic","published_posts":"tuck","weekly_report":"lowe"}';
begin
  if ps is null then perform agent_private.fail('period_start is required (a Monday)'); end if;
  if extract(isodow from ps) <> 1 then perform agent_private.fail('period_start must be a Monday'); end if;
  pe := ps + 6;
  items := case when jsonb_typeof(p -> 'goals') = 'array' then p -> 'goals' else null end;
  if items is null or jsonb_array_length(items) < 1 or jsonb_array_length(items) > 12 then
    perform agent_private.fail('goals must be a list of 1 to 12 like {"metric_key":"index_cards","target":30,"rationale":"..."}');
  end if;
  for g in select * from jsonb_array_elements(items) loop
    mk := g ->> 'metric_key';
    if mk is null or not (owners ? mk) then
      perform agent_private.fail('metric_key must be one of: ' || (select string_agg(k, ', ') from jsonb_object_keys(owners) k));
    end if;
    if jsonb_typeof(g -> 'target') <> 'number' or (g ->> 'target')::numeric < 0 or (g ->> 'target')::numeric > 100000 then
      perform agent_private.fail('target must be a number from 0 to 100000');
    end if;
    tgt := (g ->> 'target')::numeric;
    owner := owners ->> mk;
    -- Always a proposal. An approved goal is never touched here.
    insert into public.agent_goals (period_start, period_end, metric_key, owner_agent, target, status, proposed_by, rationale)
      values (ps, pe, mk, owner, tgt, 'proposed', a, agent_private.t(g, 'rationale', 400))
      on conflict (period_start, metric_key) where status = 'proposed'
      do update set target = excluded.target, rationale = excluded.rationale, proposed_by = excluded.proposed_by, updated_at = now();
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'status', 201, 'proposed', n, 'note', 'Proposals only. Obinna approves them in the Dashboard.');
end $$;

-- ---------- POST /api/agent/reports (Lowe) ----------
create or replace function agent_private.h_reports(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  ps date := agent_private.d(p, 'period_start'); pe date := agent_private.d(p, 'period_end');
  r public.weekly_reports%rowtype; created boolean := false; num int; recs jsonb := '[]'::jsonb; x jsonb; i int := 0;
  body text := agent_private.t(p, 'body_markdown', 60000);
  summ text := agent_private.t(p, 'executive_summary', 3000);
begin
  if ps is null or pe is null or pe < ps or pe - ps > 8 then perform agent_private.fail('period_start and period_end are required (one week)'); end if;
  if body is null then perform agent_private.fail('body_markdown is required'); end if;
  -- Buyer data never belongs in a report.
  if coalesce(body, '') || ' ' || coalesce(summ, '') ~* '[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z]{2,}' then
    perform agent_private.fail('reports cannot contain email addresses. Buyer personal data stays out of the Dashboard.');
  end if;
  if p ? 'recommendations' and jsonb_typeof(p -> 'recommendations') = 'array' then
    for x in select * from jsonb_array_elements(p -> 'recommendations') loop
      i := i + 1;
      recs := recs || jsonb_build_array(jsonb_build_object(
        'id', 'r' || i, 'text', left(coalesce(case when jsonb_typeof(x) = 'string' then x #>> '{}' else x ->> 'text' end, ''), 500), 'status', 'open'));
    end loop;
  end if;
  select * into r from public.weekly_reports where period_start = ps for update;
  if not found then
    created := true;
    select coalesce(max(report_number), 0) + 1 into num from public.weekly_reports;
    insert into public.weekly_reports (report_number, period_start, period_end, generated_at, cutoff_at, executive_summary, body_markdown,
        scorecard, funnel, findings, bottleneck_code, priorities, decisions_requested, missing_metrics, sources, recommendations, created_by)
      values (coalesce(agent_private.i(p, 'report_number', 1, 100000), num), ps, pe, coalesce(agent_private.ts(p, 'generated_at'), now()),
        agent_private.ts(p, 'cutoff_at'), summ, body, p -> 'scorecard', p -> 'funnel', p -> 'findings',
        agent_private.t(p, 'bottleneck_code', 60), p -> 'priorities', p -> 'decisions_requested', p -> 'missing_metrics', p -> 'sources', recs, a)
      returning * into r;
  else
    -- Same week again: the new text replaces the old (the audit log keeps the old).
    -- Recommendations Obinna already acted on keep their status.
    update public.weekly_reports set executive_summary = summ, body_markdown = body, generated_at = coalesce(agent_private.ts(p, 'generated_at'), now()),
        cutoff_at = coalesce(agent_private.ts(p, 'cutoff_at'), cutoff_at), scorecard = coalesce(p -> 'scorecard', scorecard),
        funnel = coalesce(p -> 'funnel', funnel), findings = coalesce(p -> 'findings', findings),
        bottleneck_code = coalesce(agent_private.t(p, 'bottleneck_code', 60), bottleneck_code),
        priorities = coalesce(p -> 'priorities', priorities), decisions_requested = coalesce(p -> 'decisions_requested', decisions_requested),
        missing_metrics = coalesce(p -> 'missing_metrics', missing_metrics), sources = coalesce(p -> 'sources', sources),
        recommendations = case when jsonb_array_length(recs) > 0 and not exists
          (select 1 from jsonb_array_elements(weekly_reports.recommendations) q where q ->> 'status' <> 'open') then recs else weekly_reports.recommendations end
      where id = r.id returning * into r;
  end if;
  return jsonb_build_object('ok', true, 'status', case when created then 201 else 200 end, 'created', created,
    'report', jsonb_build_object('id', r.id, 'report_number', r.report_number, 'period_start', r.period_start, 'period_end', r.period_end));
end $$;

-- ---------- POST /api/agent/runs (every agent, every run) ----------
create or replace function agent_private.h_runs(a text, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  run_id uuid; st text := coalesce(agent_private.t(p, 'status', 20), 'ok'); f jsonb; fl int := 0; fcode text;
begin
  if st not in ('ok', 'partial', 'failed', 'skipped') then perform agent_private.fail('status must be ok, partial, failed or skipped'); end if;
  insert into public.agent_runs (agent, started_at, finished_at, status, summary, counts, errors)
    values (a, agent_private.ts(p, 'started_at'), coalesce(agent_private.ts(p, 'finished_at'), now()), st,
            agent_private.t(p, 'summary', 1000),
            case when jsonb_typeof(p -> 'counts') = 'object' then p -> 'counts' else '{}'::jsonb end,
            case when jsonb_typeof(p -> 'errors') = 'array' then p -> 'errors' else '[]'::jsonb end)
    returning agent_runs.id into run_id;
  if jsonb_typeof(p -> 'flags') = 'array' then
    for f in select * from jsonb_array_elements(p -> 'flags') loop
      fcode := left(coalesce(f ->> 'code', 'agent_flag'), 60);
      insert into public.data_quality_flags (code, entity_type, entity_id, message, raised_by)
        values (fcode, left(f ->> 'entity_type', 40), left(f ->> 'entity_id', 120), left(coalesce(f ->> 'message', fcode), 300), a)
        on conflict (code, coalesce(entity_type, ''), coalesce(entity_id, '')) where status = 'open' do nothing;
      fl := fl + 1;
    end loop;
  end if;
  return jsonb_build_object('ok', true, 'status', 201, 'run_id', run_id, 'flags_raised', fl);
end $$;

-- ---------- GET /api/agent/state ----------
create or replace function agent_private.h_state(a text) returns jsonb
language plpgsql set search_path = public as $$
declare
  today date := (now() at time zone 'America/New_York')::date;
  ws date;
  im jsonb;
begin
  -- Supplier-interest numbers come from 20261217. Until it runs, they are absent.
  begin
    execute 'select agent_private.interest_metrics()' into im;
  exception when undefined_function then im := null;
  end;
  ws := today - (extract(isodow from today)::int - 1);
  return jsonb_build_object('ok', true, 'status', 200, 'agent', a, 'generated_at', now(),
    'timezone', 'America/New_York', 'today', today, 'week_start', ws, 'week_end', ws + 6,
    'approved_goals', coalesce((select jsonb_agg(jsonb_build_object('period_start', g.period_start, 'period_end', g.period_end,
        'metric_key', g.metric_key, 'owner_agent', g.owner_agent, 'target', g.target, 'unit', g.unit, 'approved_at', g.approved_at)
        order by g.period_start desc, g.metric_key)
      from public.agent_goals g where g.status = 'approved' and g.period_end >= ws - 14), '[]'::jsonb),
    'pipeline', coalesce((select jsonb_agg(jsonb_build_object('handle', c.handle, 'stage', c.stage, 'lane', c.lane,
        'followers', c.followers_count, 'country', c.country, 'decision', c.decision, 'score_total', c.score_total,
        'contacted_at', c.contacted_at, 'replied_at', c.replied_at, 'last_touch_at', c.last_touch_at,
        'next_follow_up', c.next_follow_up, 'queue_date', c.queue_date, 'queue_rank', c.queue_rank, 'queue_status', c.queue_status,
        'allocation_bucket', c.allocation_bucket, 'draft_edited_by_founder', c.draft_edited_by_founder,
        'founder_locked_fields', c.founder_locked, 'outreach_link', 'https://podapodapoda.co/how-it-works?ref=' || c.referral_token,
        'interest_registered_at', c.interest_registered_at, 'instagram_url', 'https://www.instagram.com/' || c.handle || '/')
        order by c.handle)
      from (select * from public.agent_contacts where handle is not null order by updated_at desc limit 2000) c), '[]'::jsonb),
    'todays_queue', coalesce((select jsonb_agg(jsonb_build_object('handle', c.handle, 'rank', c.queue_rank, 'queue_status', c.queue_status,
        'stage', c.stage, 'allocation_bucket', c.allocation_bucket) order by c.queue_rank nulls last, c.handle)
      from public.agent_contacts c where c.queue_date = today), '[]'::jsonb),
    'founder_edits', coalesce((select jsonb_agg(jsonb_build_object('entity_type', l.entity_type, 'entity_id', l.entity_id,
        'fields', (select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(coalesce(l.changes, '{}'::jsonb)) k), 'at', l.at) order by l.at desc)
      from (select * from public.audit_log where actor = 'obinna' and action = 'changed' and at > now() - interval '14 days'
            order by at desc limit 200) l), '[]'::jsonb),
    'supplier_interest', case when a in ('lowe', 'questlove') then im end,
    'pending_revisions', (select count(*) from public.agent_revisions r where r.status = 'proposed' and r.proposed_by = a),
    'dismissals', coalesce((select jsonb_agg(jsonb_build_object('kind', d.kind, 'item_key', d.item_key, 'decision', d.decision, 'until', d.until_at))
      from public.founder_decisions d where d.decision in ('dismissed', 'snoozed', 'resolved')), '[]'::jsonb),
    'instructions', coalesce((select i.instructions from public.agent_instructions i where i.agent = a), ''),
    'allowed_routes', case a
      when 'questlove' then jsonb_build_array('prospects', 'outreach-events', 'runs')
      when 'tracy' then jsonb_build_array('index-entries', 'runs')
      when 'magic' then jsonb_build_array('content', 'runs')
      when 'tuck' then jsonb_build_array('placements', 'social-metrics', 'runs')
      else jsonb_build_array('outreach-events', 'social-metrics', 'goals', 'reports', 'runs') end);
end $$;

-- ---------- The one public door ----------
create or replace function public.agent_call(p_token text, p_route text, p_payload jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a text; ev text; prev public.agent_events%rowtype; res jsonb; allowed text[];
begin
  if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 200 then
    return jsonb_build_object('ok', false, 'status', 401, 'error', 'Missing or invalid agent credential.');
  end if;
  select agent into a from public.agent_credentials
   where token_hash = sha256(convert_to(p_token, 'utf8')) and revoked_at is null;
  if a is null then
    return jsonb_build_object('ok', false, 'status', 401, 'error', 'Missing or invalid agent credential.');
  end if;
  update public.agent_credentials set last_used_at = now() where agent = a;

  allowed := case p_route
    when 'prospects'       then array['questlove']
    when 'outreach-events' then array['questlove', 'lowe']
    when 'index-entries'   then array['tracy']
    when 'content'         then array['magic']
    when 'placements'      then array['tuck']
    when 'social-metrics'  then array['lowe', 'tuck']
    when 'goals'           then array['lowe']
    when 'reports'         then array['lowe']
    when 'runs'            then array['questlove', 'tracy', 'magic', 'tuck', 'lowe']
    when 'state'           then array['questlove', 'tracy', 'magic', 'tuck', 'lowe']
    else null end;
  if allowed is null then
    return jsonb_build_object('ok', false, 'status', 404, 'error', 'Unknown route.');
  end if;
  if not (a = any(allowed)) then
    return jsonb_build_object('ok', false, 'status', 403, 'error', a || ' may not use ' || p_route || '. Agents write only their own section.');
  end if;
  p_payload := coalesce(p_payload, '{}'::jsonb);
  if jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('ok', false, 'status', 400, 'error', 'Body must be a JSON object.');
  end if;

  perform set_config('poda.actor', a, true);

  if p_route = 'state' then
    return agent_private.h_state(a);
  end if;

  ev := p_payload ->> 'event_id';
  if ev is null or ev !~ '^[A-Za-z0-9._:-]{8,120}$' then
    return jsonb_build_object('ok', false, 'status', 400, 'error', 'event_id is required: your own unique id for this write, 8 to 120 characters (letters, numbers . _ : -). Send the same id to retry safely.');
  end if;
  select * into prev from public.agent_events where agent = a and event_id = ev;
  if found then
    if prev.route <> p_route then
      return jsonb_build_object('ok', false, 'status', 409, 'error', 'event_id was already used on ' || prev.route || '.');
    end if;
    return prev.response || jsonb_build_object('replayed', true);
  end if;

  begin
    res := case p_route
      when 'prospects'       then agent_private.h_prospects(a, p_payload)
      when 'outreach-events' then agent_private.h_events(a, p_payload)
      when 'index-entries'   then agent_private.h_index(a, p_payload)
      when 'content'         then agent_private.h_content(a, p_payload)
      when 'placements'      then agent_private.h_placements(a, p_payload)
      when 'social-metrics'  then agent_private.h_metrics(a, p_payload)
      when 'goals'           then agent_private.h_goals(a, p_payload)
      when 'reports'         then agent_private.h_reports(a, p_payload)
      when 'runs'            then agent_private.h_runs(a, p_payload)
    end;
    insert into public.agent_events (agent, event_id, route, response) values (a, ev, p_route, res);
  exception
    when sqlstate 'P0400' then
      return jsonb_build_object('ok', false, 'status', 400, 'error', sqlerrm);
    when unique_violation then
      -- A second copy of the same event_id arrived at the same moment.
      select * into prev from public.agent_events where agent = a and event_id = ev;
      if found then return prev.response || jsonb_build_object('replayed', true); end if;
      return jsonb_build_object('ok', false, 'status', 409, 'error', 'Conflicting write. Retry with the same event_id.');
    when others then
      return jsonb_build_object('ok', false, 'status', 500, 'error', 'The write failed and was rolled back.');
  end;
  return res;
end $$;

revoke all on function public.agent_call(text, text, jsonb) from public;
grant execute on function public.agent_call(text, text, jsonb) to anon, authenticated;

-- ------------------------------------------------------------
-- 10. Tokens. Admin only. The plain token is returned once and never kept.
-- ------------------------------------------------------------
create or replace function public.admin_issue_agent_token(p_agent text) returns text
language plpgsql security definer set search_path = public as $$
declare tok text;
begin
  if not public.is_admin() then raise exception 'Admin only.'; end if;
  if p_agent not in ('questlove', 'tracy', 'magic', 'tuck', 'lowe') then raise exception 'Unknown agent.'; end if;
  tok := 'poda_' || p_agent || '_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.agent_credentials (agent, token_hash, created_at, last_used_at, revoked_at)
    values (p_agent, sha256(convert_to(tok, 'utf8')), now(), null, null)
    on conflict (agent) do update set token_hash = excluded.token_hash, created_at = now(), last_used_at = null, revoked_at = null;
  return tok;
end $$;
revoke all on function public.admin_issue_agent_token(text) from public;
grant execute on function public.admin_issue_agent_token(text) to authenticated;

create or replace function public.admin_revoke_agent_token(p_agent text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admin only.'; end if;
  update public.agent_credentials set revoked_at = now() where agent = p_agent and revoked_at is null;
end $$;
revoke all on function public.admin_revoke_agent_token(text) from public;
grant execute on function public.admin_revoke_agent_token(text) to authenticated;

-- ------------------------------------------------------------
-- 11. Real state, seeded once.
-- ------------------------------------------------------------
-- Day 5 follow-up due 2026-12-14 for the six prospects contacted 2026-12-09.
update public.agent_contacts set next_follow_up = date '2026-12-14'
 where lower(handle) in ('grocerycopenhagen', 'gr10k', 'aategois', 'hooman.log', 'postarchiveproduct', 'outoffstore_th')
   and next_follow_up is null;

-- Instagram @selectpoda, 7 to 13 December 2026. Anything not listed is not
-- known and stays blank: no zero was ever recorded for it.
insert into public.social_metrics (platform, account, period_start, period_end, metric_key, value, source, recorded_by, note)
values
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'views',          309, 'seed', 'obinna', 'founder-read 2026-12-14'),
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'viewers',        214, 'seed', 'obinna', 'founder-read 2026-12-14'),
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'interactions',     3, 'seed', 'obinna', 'founder-read 2026-12-14'),
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'profile_visits',  24, 'seed', 'obinna', 'founder-read 2026-12-14'),
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'bio_link_taps',    1, 'seed', 'obinna', 'founder-read 2026-12-14'),
  ('instagram', 'selectpoda', '2026-12-07', '2026-12-13', 'followers',        6, 'seed', 'obinna', 'founder-read 2026-12-14')
on conflict do nothing;

-- One post live, two scheduled. package_ready_at is unknown for all three and
-- left blank, so none of them is counted as a package for the week of 14 Dec.
insert into public.content_items (key, title, format, owner_agent, status, featured_handles)
values
  ('3amdenim-carousel',           '@3amdenim carousel',           'store_brand_feature', 'magic', 'published',     array['3amdenim']),
  ('abublunt-carousel',           '@abublunt carousel',           'store_brand_feature', 'magic', 'package_ready', array['abublunt']),
  ('postarchiveproduct-carousel', '@postarchiveproduct carousel', 'store_brand_feature', 'magic', 'package_ready', array['postarchiveproduct'])
on conflict do nothing;

insert into public.content_placements (key, content_item_id, platform, account, status, scheduled_for, published_at, live_url, verified_at, verified_by)
select 'ig-selectpoda-2026-12-11-3amdenim', c.id, 'instagram', 'selectpoda', 'published_verified',
       null, timestamptz '2026-12-11 15:00:00-05', 'https://www.instagram.com/p/Dg0WXX9E3G6/', timestamptz '2026-12-14 12:00:00-05', 'obinna'
  from public.content_items c where c.key = '3amdenim-carousel'
on conflict do nothing;
insert into public.content_placements (key, content_item_id, platform, account, status, scheduled_for)
select 'ig-selectpoda-2026-12-14-abublunt', c.id, 'instagram', 'selectpoda', 'scheduled', timestamptz '2026-12-14 12:00:00-05'
  from public.content_items c where c.key = 'abublunt-carousel'
on conflict do nothing;
insert into public.content_placements (key, content_item_id, platform, account, status, scheduled_for)
select 'ig-selectpoda-2026-12-16-postarchiveproduct', c.id, 'instagram', 'selectpoda', 'scheduled', timestamptz '2026-12-16 19:00:00-05'
  from public.content_items c where c.key = 'postarchiveproduct-carousel'
on conflict do nothing;

-- ------------------------------------------------------------
-- Check afterwards (read-only):
--   select metric_key, target from public.agent_goals where status = 'approved' and period_start = '2026-12-14' order by 1;
--     expect 6: content_packages 5, index_cards 30, outreach_prepared 50, published_posts 5, seller_outreach 50, weekly_report 1
--   select status, count(*) from public.content_placements group by 1;
--   select metric_key, value from public.social_metrics order by 1;
-- Then, in the Dashboard, Agents tab, press "Create token" for each agent.
-- ------------------------------------------------------------
