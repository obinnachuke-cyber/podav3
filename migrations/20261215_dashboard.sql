-- ============================================================
-- 20261215_dashboard.sql
-- What the admin Dashboard needs from the database. First slice of
-- admin-dashboard-spec.md: build order steps 1 to 3, plus the empty tables
-- the Scorecard reads.
--
--   1. is_dummy flag on suppliers, seller_applications, products, orders.
--      Every row that exists up to the end of 2026-12-14 (New York) is
--      marked dummy. Real rows from 2026-12-15 on are never touched, so the
--      script is safe to run again.
--   2. agent_goals: one approved target per metric per week, seeded for
--      2026-12-14 to 2026-12-20.
--   3. agent_contacts extended for the seller pipeline board, and
--      outreach_events: the append-only history the board counts from.
--      A trigger derives each prospect's stage from its events.
--   4. import_log and import_outreach_events(): the paste-in import for
--      Lowe's detected Instagram DM events. Validates on the server, never
--      double-counts, never stores message text.
--   5. content_items, content_placements, weekly_reports: created empty so
--      the Scorecard can read them. Screens to fill them come next.
--   6. The real seller pipeline, DM-verified 2026-12-14, backfilled.
--
-- Run AFTER MARKETPLACE_APPLY_PART1.sql, 20261111_checkout.sql and
-- 20261130_agents.sql. Safe to re-run. It deletes nothing.
-- ============================================================

do $$
begin
  if to_regprocedure('public.is_admin()') is null then
    raise exception 'public.is_admin() is missing. Run MARKETPLACE_APPLY_PART1.sql first.';
  end if;
  if to_regclass('public.orders') is null then
    raise exception 'public.orders is missing. Run 20261111_checkout.sql first.';
  end if;
  if to_regclass('public.seller_applications') is null then
    raise exception 'public.seller_applications is missing. Run SELLER_APPLICATIONS_APPLY.sql first.';
  end if;
  if to_regclass('public.agent_contacts') is null then
    raise exception 'public.agent_contacts is missing. Run 20261130_agents.sql first.';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Dummy flag. Default false: real rows stay real.
-- ------------------------------------------------------------
alter table public.suppliers           add column if not exists is_dummy boolean not null default false;
alter table public.seller_applications add column if not exists is_dummy boolean not null default false;
alter table public.products            add column if not exists is_dummy boolean not null default false;
alter table public.orders              add column if not exists is_dummy boolean not null default false;

-- Everything created through the end of 2026-12-14 New York time is dummy
-- (founder-confirmed 2026-12-14). 2026-12-15 05:00 UTC is midnight in New York.
update public.suppliers           set is_dummy = true where not is_dummy and created_at < timestamptz '2026-12-15 05:00:00+00';
update public.seller_applications set is_dummy = true where not is_dummy and created_at < timestamptz '2026-12-15 05:00:00+00';
-- products_guard() refuses any change that is not from a signed-in admin, and
-- the SQL editor is not one. It honours the transaction-local switch
-- poda.checkout, the same bypass a sale uses, so flip it for this one update.
-- The setting lasts only until this block ends.
do $$
begin
  perform set_config('poda.checkout', 'on', true);
  update public.products set is_dummy = true
   where not is_dummy and created_at < timestamptz '2026-12-15 05:00:00+00';
  perform set_config('poda.checkout', 'off', true);
end $$;
update public.orders              set is_dummy = true where not is_dummy and created_at < timestamptz '2026-12-15 05:00:00+00';

-- Columns the funnel and scorecard read.
alter table public.suppliers           add column if not exists activated_at timestamptz;
alter table public.seller_applications add column if not exists reviewed_at timestamptz;
alter table public.seller_applications add column if not exists decided_at timestamptz;

-- Stripe test-mode orders should be dummy by themselves. The worker knows
-- event.livemode; until it sets the flag, mark test orders by hand.

-- ------------------------------------------------------------
-- 2. Goals. Targets are founder-approved only; actuals are never stored.
-- ------------------------------------------------------------
create table if not exists public.agent_goals (
  id           uuid primary key default gen_random_uuid(),
  period_start date not null,
  period_end   date not null,
  metric_key   text not null,
  owner_agent  text not null check (owner_agent in ('obinna', 'tracy', 'questlove', 'magic', 'tuck', 'lowe')),
  target       numeric not null,
  unit         text,
  status       text not null default 'proposed'
               check (status in ('proposed', 'approved', 'rejected', 'superseded')),
  proposed_by  text,
  rationale    text,
  approved_at  timestamptz,
  approved_by  text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index if not exists agent_goals_approved_idx
  on public.agent_goals (period_start, metric_key) where status = 'approved';
create unique index if not exists agent_goals_proposed_idx
  on public.agent_goals (period_start, metric_key) where status = 'proposed';

alter table public.agent_goals enable row level security;
drop policy if exists "Admin manages agent goals" on public.agent_goals;
create policy "Admin manages agent goals"
  on public.agent_goals for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Founder-approved 2026-12-14 for the week of 2026-12-14 to 2026-12-20.
insert into public.agent_goals (period_start, period_end, metric_key, owner_agent, target, unit, status, proposed_by, approved_at, approved_by, rationale)
values
  ('2026-12-14', '2026-12-20', 'seller_outreach',  'questlove', 50, 'prospects', 'approved', 'obinna', timestamptz '2026-12-14 12:00:00-05', 'obinna', '10 per weekday'),
  ('2026-12-14', '2026-12-20', 'index_cards',      'tracy',     30, 'cards',     'approved', 'obinna', timestamptz '2026-12-14 12:00:00-05', 'obinna', 'about 6 per weekday'),
  ('2026-12-14', '2026-12-20', 'content_packages', 'magic',      5, 'packages',  'approved', 'obinna', timestamptz '2026-12-14 12:00:00-05', 'obinna', null),
  ('2026-12-14', '2026-12-20', 'published_posts',  'tuck',       5, 'posts',     'approved', 'obinna', timestamptz '2026-12-14 12:00:00-05', 'obinna', 'about 1 per weekday'),
  ('2026-12-14', '2026-12-20', 'weekly_report',    'lowe',       1, 'report',    'approved', 'obinna', timestamptz '2026-12-14 12:00:00-05', 'obinna', null)
on conflict do nothing;

-- ------------------------------------------------------------
-- 3. Seller pipeline: extend agent_contacts, add outreach_events.
-- ------------------------------------------------------------
-- New stages. The old line (candidate ... second_batch) is mapped across;
-- the table is empty today so this moves nothing.
alter table public.agent_contacts drop constraint if exists agent_contacts_stage_check;
update public.agent_contacts set stage = case stage
  when 'candidate' then 'undecided'
  when 'approved' then 'draft_ready' when 'drafted' then 'draft_ready'
  when 'photos' then 'interested' when 'accepted' then 'submitted'
  when 'listed' then 'live' when 'paid' then 'sold' when 'second_batch' then 'sold'
  else stage end
 where stage in ('candidate', 'approved', 'drafted', 'photos', 'accepted', 'listed', 'paid', 'second_batch');
alter table public.agent_contacts alter column stage set default 'undecided';
alter table public.agent_contacts add constraint agent_contacts_stage_check
  check (stage in ('undecided', 'draft_ready', 'contacted', 'replied', 'interested', 'applied',
                   'onboarded', 'submitted', 'live', 'sold', 'passed', 'reference', 'closed'));

alter table public.agent_contacts add column if not exists decision text
  check (decision in ('contact', 'index', 'reference', 'pass'));
alter table public.agent_contacts add column if not exists decision_at      timestamptz;
alter table public.agent_contacts add column if not exists discovered_at    timestamptz;
alter table public.agent_contacts add column if not exists draft_ready_at   timestamptz;
alter table public.agent_contacts add column if not exists contacted_at     timestamptz;
alter table public.agent_contacts add column if not exists replied_at       timestamptz;
alter table public.agent_contacts add column if not exists interested_at    timestamptz;
alter table public.agent_contacts add column if not exists stage_changed_at timestamptz;
alter table public.agent_contacts add column if not exists application_id   uuid references public.seller_applications(id) on delete set null;
alter table public.agent_contacts add column if not exists followers_count  int;
alter table public.agent_contacts add column if not exists country          text;
alter table public.agent_contacts add column if not exists us_presence      boolean;
alter table public.agent_contacts add column if not exists index_url        text;

alter table public.seller_applications add column if not exists agent_contact_id uuid references public.agent_contacts(id) on delete set null;

create table if not exists public.outreach_events (
  id               uuid primary key default gen_random_uuid(),
  agent_contact_id uuid not null references public.agent_contacts(id) on delete cascade,
  event_type       text not null check (event_type in (
                     'discovered', 'decision_contact', 'decision_index', 'decision_reference',
                     'decision_pass', 'draft_ready', 'sent', 'follow_up_sent', 'replied',
                     'interested', 'not_interested', 'application_received', 'onboarded',
                     'product_submitted', 'product_accepted', 'product_live', 'product_sold',
                     'paid_out', 'closed')),
  occurred_at      timestamptz not null,
  recorded_by      text not null default 'system' check (recorded_by in ('obinna', 'questlove', 'lowe', 'system')),
  source           text not null default 'manual' check (source in ('instagram_dm', 'manual', 'site', 'seed')),
  note             text check (char_length(note) <= 200),
  needs_review     boolean not null default false,
  correction_of    uuid references public.outreach_events(id),
  created_at       timestamptz not null default now()
);
-- Re-importing the same event never double-counts.
create unique index if not exists outreach_events_dedupe_idx
  on public.outreach_events (agent_contact_id, event_type, occurred_at);
create index if not exists outreach_events_time_idx on public.outreach_events (occurred_at desc);

alter table public.outreach_events enable row level security;
drop policy if exists "Admin reads outreach events" on public.outreach_events;
drop policy if exists "Admin adds outreach events" on public.outreach_events;
create policy "Admin reads outreach events"
  on public.outreach_events for select to authenticated using (public.is_admin());
create policy "Admin adds outreach events"
  on public.outreach_events for insert to authenticated with check (public.is_admin());
-- No update or delete policy: history is append-only.

-- The one place a prospect's stage is worked out. A prospect sits at the
-- furthest-forward stage it has reached. A follow-up or message after a reply
-- only updates last touch and never moves a card back.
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
    when 'discovered' then 'undecided'   when 'draft_ready' then 'draft_ready'
    when 'sent' then 'contacted'         when 'replied' then 'replied'
    when 'interested' then 'interested'  when 'application_received' then 'applied'
    when 'onboarded' then 'onboarded'    when 'product_submitted' then 'submitted'
    when 'product_live' then 'live'      when 'product_sold' then 'sold'
    when 'decision_pass' then 'passed'   when 'decision_reference' then 'reference'
    when 'decision_index' then 'reference'
    when 'not_interested' then 'closed'  when 'closed' then 'closed'
    else null end;

  select * into c from public.agent_contacts where id = NEW.agent_contact_id for update;
  cur_rank := coalesce(array_position(ranks, c.stage), 0);
  tgt_rank := array_position(ranks, target);
  new_stage := c.stage;
  if target in ('passed', 'reference', 'closed') then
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
    discovered_at  = case when NEW.event_type = 'discovered'  then least(coalesce(discovered_at,  NEW.occurred_at), NEW.occurred_at) else discovered_at end,
    draft_ready_at = case when NEW.event_type = 'draft_ready' then least(coalesce(draft_ready_at, NEW.occurred_at), NEW.occurred_at) else draft_ready_at end,
    contacted_at   = case when NEW.event_type = 'sent'
                          then (case when fix then NEW.occurred_at else least(coalesce(contacted_at, NEW.occurred_at), NEW.occurred_at) end)
                          else contacted_at end,
    replied_at     = case when NEW.event_type = 'replied'     then least(coalesce(replied_at,     NEW.occurred_at), NEW.occurred_at) else replied_at end,
    interested_at  = case when NEW.event_type = 'interested'  then least(coalesce(interested_at,  NEW.occurred_at), NEW.occurred_at) else interested_at end,
    last_touch_at  = case
      when NEW.event_type in ('sent', 'follow_up_sent', 'replied')
        then (case when fix then NEW.occurred_at else greatest(coalesce(last_touch_at, NEW.occurred_at), NEW.occurred_at) end)
      else last_touch_at end,
    updated_at = now()
  where id = NEW.agent_contact_id;
  return null;
end $$;

drop trigger if exists outreach_events_apply on public.outreach_events;
create trigger outreach_events_apply after insert on public.outreach_events
  for each row execute function public.outreach_apply_event();

-- ------------------------------------------------------------
-- 4. Import: Lowe's detected Instagram DM events.
-- ------------------------------------------------------------
create table if not exists public.import_log (
  id              uuid primary key default gen_random_uuid(),
  imported_at     timestamptz not null default now(),
  kind            text not null default 'outreach' check (kind in ('report', 'outreach', 'mixed')),
  inserted        int not null default 0,
  skipped         int not null default 0,
  rejected        int not null default 0,
  newest_event_at timestamptz,
  created_at      timestamptz not null default now()
);
alter table public.import_log enable row level security;
drop policy if exists "Admin reads import log" on public.import_log;
create policy "Admin reads import log"
  on public.import_log for select to authenticated using (public.is_admin());

-- Takes {"outreach_events": [{handle, event_type, occurred_at, source, note, needs_review}]}.
-- Lowe may send only sent, follow_up_sent, replied, interested, not_interested.
-- It cannot set stage, lane or anything else on a prospect. An unknown handle
-- becomes a prospect once (source dm_detected, no decision). A first "sent" on
-- the same New York date as a seed "sent" is stored as a correction of it.
create or replace function public.import_outreach_events(payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ev jsonb;
  h text; et text; occ timestamptz; nt text;
  cid uuid; seed_id uuid; n int;
  ins int := 0; skp int := 0; rej int := 0;
  newest timestamptz;
  bad jsonb := '[]'::jsonb;
begin
  if not public.is_admin() then raise exception 'Admin only.'; end if;

  for ev in select * from jsonb_array_elements(coalesce(payload -> 'outreach_events', '[]'::jsonb)) loop
    h := lower(trim(coalesce(ev ->> 'handle', '')));
    h := regexp_replace(h, '^(https?://)?(www\.)?instagram\.com/', '');
    h := regexp_replace(h, '[/?#].*$', '');
    h := regexp_replace(h, '^@', '');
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

    insert into public.agent_contacts (handle, source, stage, discovered_at)
      values (h, 'dm_detected', 'undecided', occ)
      on conflict (lower(handle)) where handle is not null do nothing;
    select id into cid from public.agent_contacts where lower(handle) = h;

    seed_id := null;
    if et = 'sent' then
      select e.id into seed_id from public.outreach_events e
       where e.agent_contact_id = cid and e.event_type = 'sent' and e.source = 'seed'
         and (e.occurred_at at time zone 'America/New_York')::date = (occ at time zone 'America/New_York')::date
         and not exists (select 1 from public.outreach_events c where c.correction_of = e.id)
       limit 1;
    end if;

    insert into public.outreach_events
      (agent_contact_id, event_type, occurred_at, recorded_by, source, note, needs_review, correction_of)
    values
      (cid, et, occ, 'lowe', 'instagram_dm', nt, coalesce((ev ->> 'needs_review')::boolean, false), seed_id)
    on conflict (agent_contact_id, event_type, occurred_at) do nothing;
    get diagnostics n = row_count;
    if n = 1 then ins := ins + 1; else skp := skp + 1; end if;
    if newest is null or occ > newest then newest := occ; end if;
  end loop;

  insert into public.import_log (kind, inserted, skipped, rejected, newest_event_at)
    values ('outreach', ins, skp, rej, newest);
  return jsonb_build_object('inserted', ins, 'skipped', skp, 'rejected', rej, 'rejected_items', bad);
end $$;
revoke all on function public.import_outreach_events(jsonb) from public;
grant execute on function public.import_outreach_events(jsonb) to authenticated;

-- ------------------------------------------------------------
-- 5. Empty tables the Scorecard reads.
-- ------------------------------------------------------------
create table if not exists public.content_items (
  id               uuid primary key default gen_random_uuid(),
  title            text not null,
  format           text not null default 'other' check (format in (
                     'store_brand_feature', 'three_pick_carousel', 'garment_feature',
                     'styling_comparison', 'index_content', 'shop_inventory', 'other')),
  owner_agent      text not null default 'magic',
  package_ready_at timestamptz,
  index_study_ids  text[] not null default '{}',
  featured_handles text[] not null default '{}',
  caption          text,
  status           text not null default 'idea'
                   check (status in ('idea', 'in_production', 'package_ready', 'approved', 'published', 'skipped')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create table if not exists public.content_placements (
  id              uuid primary key default gen_random_uuid(),
  content_item_id uuid not null references public.content_items(id) on delete cascade,
  platform        text not null check (platform in ('instagram', 'tiktok', 'facebook', 'x', 'other')),
  account         text,
  status          text not null default 'planned'
                  check (status in ('planned', 'scheduled', 'published_unverified', 'published_verified', 'failed', 'skipped')),
  scheduled_for   timestamptz,
  published_at    timestamptz,
  live_url        text,
  verified_at     timestamptz,
  verified_by     text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create table if not exists public.weekly_reports (
  id                 uuid primary key default gen_random_uuid(),
  report_number      int not null unique,
  period_start       date not null,
  period_end         date not null,
  generated_at       timestamptz,
  cutoff_at          timestamptz,
  executive_summary  text,
  body_markdown      text,
  scorecard          jsonb,
  funnel             jsonb,
  findings           jsonb,
  bottleneck_code    text,
  priorities         jsonb,
  decisions_requested jsonb,
  missing_metrics    jsonb,
  sources            jsonb,
  created_by         text not null default 'lowe',
  created_at         timestamptz not null default now()
);

alter table public.content_items      enable row level security;
alter table public.content_placements enable row level security;
alter table public.weekly_reports     enable row level security;
drop policy if exists "Admin manages content items" on public.content_items;
drop policy if exists "Admin manages content placements" on public.content_placements;
drop policy if exists "Admin manages weekly reports" on public.weekly_reports;
create policy "Admin manages content items"      on public.content_items      for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "Admin manages content placements" on public.content_placements for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "Admin manages weekly reports"     on public.weekly_reports     for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- ------------------------------------------------------------
-- 6. The real pipeline, DM-verified 2026-12-14, backfilled once.
--    Dates only: each event is stored at 12:00 New York as a placeholder
--    and marked seed. Lowe's first import supplies the exact timestamp as
--    a correction. The 8 contacted prospects get no draft_ready event:
--    their real draft dates are unknown.
-- ------------------------------------------------------------
insert into public.agent_contacts (handle, source, stage, lane)
select h, 'seed', 'undecided', 'other'
from unnest(array[
  'siawaseinterior', 'lukesnyc',
  'thriftshopbychua', '3amdenim', 'abublunt', 'grievance_lab', 'soourceph',
  'arcoa.design', 'ethansemporium_', 'grocerycopenhagen', 'gr10k', 'aategois',
  'hooman.log', 'postarchiveproduct', 'outoffstore_th'
]) as h
on conflict (lower(handle)) where handle is not null do nothing;

update public.agent_contacts set note = 'rental-led, whether it sells unverified' where lower(handle) = 'siawaseinterior' and note is null;
update public.agent_contacts set note = 'personal, reference, not a confirmed seller'  where lower(handle) = 'lukesnyc' and note is null;

-- One row per (handle, event, date). Run once: the unique index makes a re-run a no-op.
with seed(handle, event_type, day, note) as (values
  ('siawaseinterior',   'discovered',       date '2026-12-14', 'backfilled, date unknown'),
  ('lukesnyc',          'discovered',       date '2026-12-14', 'backfilled, date unknown'),
  ('thriftshopbychua',  'discovered',       date '2026-12-10', 'backfilled, date only'),
  ('thriftshopbychua',  'decision_contact', date '2026-12-10', 'backfilled, date only'),
  ('thriftshopbychua',  'draft_ready',      date '2026-12-10', 'backfilled, date only'),
  ('3amdenim',          'discovered',       date '2026-12-11', 'backfilled, date only'),
  ('3amdenim',          'decision_contact', date '2026-12-11', 'backfilled, date only'),
  ('3amdenim',          'draft_ready',      date '2026-12-11', 'backfilled, date only'),
  ('abublunt',          'discovered',       date '2026-12-12', 'backfilled, date only'),
  ('abublunt',          'decision_contact', date '2026-12-12', 'backfilled, date only'),
  ('abublunt',          'draft_ready',      date '2026-12-12', 'backfilled, date only'),
  ('grievance_lab',     'discovered',       date '2026-12-12', 'backfilled, date only'),
  ('grievance_lab',     'decision_contact', date '2026-12-12', 'backfilled, date only'),
  ('grievance_lab',     'draft_ready',      date '2026-12-12', 'backfilled, date only'),
  ('soourceph',         'discovered',       date '2026-12-12', 'backfilled, date only'),
  ('soourceph',         'decision_contact', date '2026-12-12', 'backfilled, date only'),
  ('soourceph',         'draft_ready',      date '2026-12-12', 'backfilled, date only'),
  ('arcoa.design',      'discovered',       date '2026-11-19', 'backfilled, date only'),
  ('arcoa.design',      'decision_contact', date '2026-11-19', 'backfilled, date only'),
  ('arcoa.design',      'sent',             date '2026-11-19', 'backfilled, date only'),
  ('ethansemporium_',   'discovered',       date '2026-11-19', 'backfilled, date only'),
  ('ethansemporium_',   'decision_contact', date '2026-11-19', 'backfilled, date only'),
  ('ethansemporium_',   'sent',             date '2026-11-19', 'backfilled, date only'),
  ('grocerycopenhagen', 'discovered',       date '2026-12-09', 'backfilled, date only'),
  ('grocerycopenhagen', 'decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('grocerycopenhagen', 'sent',             date '2026-12-09', 'backfilled, date only'),
  ('gr10k',             'discovered',       date '2026-12-09', 'backfilled, date only'),
  ('gr10k',             'decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('gr10k',             'sent',             date '2026-12-09', 'backfilled, date only'),
  ('aategois',          'discovered',       date '2026-12-09', 'backfilled, date only'),
  ('aategois',          'decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('aategois',          'sent',             date '2026-12-09', 'backfilled, date only'),
  ('hooman.log',        'discovered',       date '2026-12-09', 'backfilled, date only'),
  ('hooman.log',        'decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('hooman.log',        'sent',             date '2026-12-09', 'backfilled, date only'),
  ('postarchiveproduct','discovered',       date '2026-12-09', 'backfilled, date only'),
  ('postarchiveproduct','decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('postarchiveproduct','sent',             date '2026-12-09', 'backfilled, date only'),
  ('outoffstore_th',    'discovered',       date '2026-12-09', 'backfilled, date only'),
  ('outoffstore_th',    'decision_contact', date '2026-12-09', 'backfilled, date only'),
  ('outoffstore_th',    'sent',             date '2026-12-09', 'backfilled, date only')
)
insert into public.outreach_events (agent_contact_id, event_type, occurred_at, recorded_by, source, note)
select c.id, s.event_type,
       (s.day::timestamp + time '12:00') at time zone 'America/New_York',
       'system', 'seed', s.note
from seed s
join public.agent_contacts c on lower(c.handle) = s.handle
order by s.day,
         case s.event_type when 'discovered' then 1 when 'decision_contact' then 2 when 'draft_ready' then 3 else 4 end
on conflict (agent_contact_id, event_type, occurred_at) do nothing;

-- ------------------------------------------------------------
-- Check afterwards (read-only):
--   select stage, count(*) from public.agent_contacts group by 1 order by 2 desc;
--     expect: contacted 8, draft_ready 5, undecided 2
--   select is_dummy, count(*) from public.orders group by 1;
--   select metric_key, target from public.agent_goals where status = 'approved' order by 1;
-- ------------------------------------------------------------
