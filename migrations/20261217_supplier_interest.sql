-- ============================================================
-- 20261217_supplier_interest.sql
-- Supplier interest capture for /how-it-works, tied to Questlove's pipeline.
--
--   1. normalize_email(): one rule for matching emails everywhere.
--   2. supplier_interests: one row per normalized email. It records the
--      original source and never loses it. supplier_interest_events keeps
--      the history. referral_visits counts link visits per prospect.
--   3. register_supplier_interest() and record_referral_visit(): called by
--      the Worker only (service role). The public cannot call them and
--      cannot read any of these tables.
--   4. supplier_interest_started(): the application page marks "started".
--   5. Triggers move an interest on when the person applies, is approved or
--      declined, or becomes a supplier. They never block an application.
--   6. interest_registered: a new outreach event, kept apart from replies.
--   7. agent_private.interest_metrics(): read-only numbers for Lowe.
--
-- Registering interest never creates a seller account, lists a product,
-- takes a payment, agrees terms or subscribes anyone to email. The table
-- refuses a subscribed flag by constraint.
--
-- Run AFTER 20261216_agent_api.sql. Safe to re-run. It deletes nothing.
-- ============================================================

do $$
begin
  if to_regclass('public.agent_contacts') is null or to_regclass('public.outreach_events') is null then
    raise exception 'Run 20261215_dashboard.sql and 20261216_agent_api.sql first.';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'agent_contacts' and column_name = 'referral_token') then
    raise exception 'agent_contacts.referral_token is missing. Run 20261216_agent_api.sql first.';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. One way to compare emails: lower case, no +tag, and no dots in gmail.
-- ------------------------------------------------------------
create or replace function public.normalize_email(p text) returns text
language plpgsql immutable as $$
declare e text := lower(btrim(coalesce(p, ''))); loc text; dom text;
begin
  if position('@' in e) < 2 then return e; end if;
  loc := split_part(e, '@', 1);
  dom := substring(e from position('@' in e) + 1);
  loc := split_part(loc, '+', 1);
  if dom in ('gmail.com', 'googlemail.com') then
    loc := replace(loc, '.', '');
    dom := 'gmail.com';
  end if;
  return loc || '@' || dom;
end $$;

-- ------------------------------------------------------------
-- 2. Tables.
-- ------------------------------------------------------------
create table if not exists public.supplier_interests (
  id                     uuid primary key default gen_random_uuid(),
  email                  text not null check (char_length(email) between 3 and 200),
  normalized_email       text not null unique,
  supplier_category      text check (supplier_category in ('closet', 'store', 'brand')),
  questlove_prospect_id  uuid references public.agent_contacts(id) on delete set null,
  referral_token         text,
  source                 text not null check (source in ('questlove_outreach', 'organic', 'direct', 'other')),
  status                 text not null default 'registered_interest'
                         check (status in ('registered_interest', 'application_started', 'applied', 'approved', 'declined', 'onboarded')),
  interest_token         uuid not null default gen_random_uuid() unique,
  submissions            int  not null default 1,
  registered_at          timestamptz not null default now(),
  application_started_at timestamptz,
  applied_at             timestamptz,
  decided_at             timestamptz,
  onboarded_at           timestamptz,
  contact_declined       boolean not null default false,
  newsletter_subscribed  boolean not null default false check (newsletter_subscribed = false),
  seller_application_id  uuid references public.seller_applications(id) on delete set null,
  supplier_id            uuid references public.suppliers(id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index if not exists supplier_interests_prospect_idx on public.supplier_interests (questlove_prospect_id);
create index if not exists supplier_interests_status_idx on public.supplier_interests (status, registered_at desc);

create table if not exists public.supplier_interest_events (
  id          uuid primary key default gen_random_uuid(),
  interest_id uuid not null references public.supplier_interests(id) on delete cascade,
  event       text not null check (event in ('registered', 'resubmitted', 'category_set', 'linked_prospect',
                                             'application_started', 'applied', 'approved', 'declined', 'onboarded')),
  at          timestamptz not null default now(),
  detail      text check (char_length(detail) <= 200)
);
create index if not exists supplier_interest_events_idx on public.supplier_interest_events (interest_id, at);

-- Attributed link visits. A visit is not proof the prospect opened it; it is
-- a visit to their link. No IP, no user agent, no email. session_key is a
-- random per-tab id so reloads count once.
create table if not exists public.referral_visits (
  id               uuid primary key default gen_random_uuid(),
  agent_contact_id uuid not null references public.agent_contacts(id) on delete cascade,
  session_key      text not null check (session_key ~ '^[A-Za-z0-9_-]{8,64}$'),
  visited_at       timestamptz not null default now(),
  unique (agent_contact_id, session_key)
);
create index if not exists referral_visits_time_idx on public.referral_visits (visited_at desc);

alter table public.supplier_interests       enable row level security;
alter table public.supplier_interest_events enable row level security;
alter table public.referral_visits          enable row level security;
drop policy if exists "Admin manages supplier interests" on public.supplier_interests;
create policy "Admin manages supplier interests" on public.supplier_interests for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists "Admin reads supplier interest events" on public.supplier_interest_events;
create policy "Admin reads supplier interest events" on public.supplier_interest_events for select to authenticated
  using (public.is_admin());
drop policy if exists "Admin reads referral visits" on public.referral_visits;
create policy "Admin reads referral visits" on public.referral_visits for select to authenticated
  using (public.is_admin());
-- No policy for anon: the public can neither read nor write these tables.

-- ------------------------------------------------------------
-- 3. A new outreach event, distinct from an Instagram reply.
-- ------------------------------------------------------------
alter table public.outreach_events drop constraint if exists outreach_events_event_type_check;
alter table public.outreach_events add constraint outreach_events_event_type_check
  check (event_type in (
    'discovered', 'qualified', 'queued', 'drafted',
    'decision_contact', 'decision_index', 'decision_reference', 'decision_pass',
    'draft_ready', 'sent', 'follow_up_sent', 'replied', 'interested', 'not_interested',
    'interest_registered',
    'applied', 'application_received', 'onboarded', 'submitted', 'product_submitted',
    'product_accepted', 'live', 'product_live', 'sold', 'product_sold', 'paid_out',
    'passed', 'deferred', 'dormant', 'closed'));

-- The first trigger (outreach_apply_event) leaves the stage alone for this
-- type. This one moves a prospect to Interested and clears the generic
-- "no reply yet" follow-up date. It never writes replied_at or interested_at:
-- an email registration is not an Instagram reply. A later stage is kept.
create or replace function public.outreach_interest_apply() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  c public.agent_contacts%rowtype;
  early text[] := array['undecided', 'draft_ready', 'contacted', 'replied',
                        'passed', 'reference', 'closed', 'deferred', 'dormant'];
begin
  if NEW.event_type <> 'interest_registered' then return null; end if;
  select * into c from public.agent_contacts where id = NEW.agent_contact_id for update;
  update public.agent_contacts set
    stage = case when c.stage = any(early) then 'interested' else c.stage end,
    stage_changed_at = case when c.stage = any(early) then NEW.occurred_at else c.stage_changed_at end,
    interest_registered_at = least(coalesce(c.interest_registered_at, NEW.occurred_at), NEW.occurred_at),
    next_follow_up = null,
    updated_at = now()
  where id = c.id;
  return null;
end $$;
drop trigger if exists outreach_events_interest on public.outreach_events;
create trigger outreach_events_interest after insert on public.outreach_events
  for each row execute function public.outreach_interest_apply();

-- ------------------------------------------------------------
-- 4. Registering interest. Worker only.
-- ------------------------------------------------------------
create or replace function public.register_supplier_interest(
  p_email text, p_category text, p_ref text, p_source_hint text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  e text := public.normalize_email(p_email);
  cat text := case when p_category in ('closet', 'store', 'brand') then p_category end;
  cid uuid; i public.supplier_interests%rowtype; created boolean := false;
  src text; lane text; c public.agent_contacts%rowtype;
begin
  if char_length(btrim(coalesce(p_email, ''))) > 200 or e !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_email');
  end if;
  if (select count(*) from public.supplier_interests where created_at > now() - interval '1 hour') >= 300 then
    return jsonb_build_object('ok', false, 'error', 'busy');
  end if;

  -- A bad or unknown token is ignored. The email is still recorded.
  if p_ref is not null and p_ref ~ '^[A-Za-z0-9]{20}$' then
    select id into cid from public.agent_contacts where referral_token = p_ref;
  end if;

  select * into i from public.supplier_interests where normalized_email = e for update;
  if not found then
    created := true;
    src := case when cid is not null then 'questlove_outreach'
                when p_source_hint = 'direct' then 'direct'
                when p_source_hint = 'organic' then 'organic'
                else 'other' end;
    insert into public.supplier_interests (email, normalized_email, supplier_category, referral_token, source)
      values (left(btrim(p_email), 200), e, cat, case when cid is not null then p_ref end, src)
      returning * into i;
    insert into public.supplier_interest_events (interest_id, event) values (i.id, 'registered');
  else
    update public.supplier_interests set submissions = submissions + 1, updated_at = now() where id = i.id;
    insert into public.supplier_interest_events (interest_id, event) values (i.id, 'resubmitted');
    if cat is not null and cat is distinct from i.supplier_category then
      update public.supplier_interests set supplier_category = cat where id = i.id;
      insert into public.supplier_interest_events (interest_id, event, detail) values (i.id, 'category_set', cat);
    end if;
  end if;
  if created and cat is not null then
    insert into public.supplier_interest_events (interest_id, event, detail) values (i.id, 'category_set', cat);
  end if;

  -- Attach to the prospect once. The first source is never rewritten.
  if cid is not null and i.questlove_prospect_id is null then
    update public.supplier_interests set questlove_prospect_id = cid, referral_token = coalesce(referral_token, p_ref) where id = i.id;
    insert into public.supplier_interest_events (interest_id, event) values (i.id, 'linked_prospect');
    i.questlove_prospect_id := cid;
  end if;

  -- No prospect at all: an unqualified inbound lead in the same pipeline.
  if i.questlove_prospect_id is null then
    lane := case coalesce(cat, i.supplier_category) when 'closet' then 'closet' when 'store' then 'store' when 'brand' then 'brand' else 'other' end;
    insert into public.agent_contacts (handle, source, stage, lane, note, inbound, discovered_at)
      values (null, 'inbound_' || i.source, 'undecided', lane, 'inbound lead, not qualified', true, now())
      returning * into c;
    update public.supplier_interests set questlove_prospect_id = c.id where id = i.id;
    insert into public.supplier_interest_events (interest_id, event) values (i.id, 'linked_prospect');
    insert into public.outreach_events (agent_contact_id, event_type, occurred_at, recorded_by, source, note)
      values (c.id, 'discovered', now() - interval '1 second', 'system', 'site', 'inbound interest');
    i.questlove_prospect_id := c.id;
  end if;

  -- One interest_registered event per prospect, flagged for Obinna to see.
  if not exists (select 1 from public.outreach_events where agent_contact_id = i.questlove_prospect_id and event_type = 'interest_registered') then
    insert into public.outreach_events (agent_contact_id, event_type, occurred_at, recorded_by, source, note, needs_review)
      values (i.questlove_prospect_id, 'interest_registered', now(), 'system', 'site', 'email registered on how-it-works', true);
  end if;

  -- They may have applied before registering (same email).
  perform public.link_interest_to_application(i.id);

  select * into i from public.supplier_interests where id = i.id;
  return jsonb_build_object('ok', true, 'created', created, 'attributed', cid is not null,
                            'token', i.interest_token, 'status', i.status, 'category', i.supplier_category);
end $$;
revoke all on function public.register_supplier_interest(text, text, text, text) from public, anon, authenticated;
grant execute on function public.register_supplier_interest(text, text, text, text) to service_role;

create or replace function public.record_referral_visit(p_ref text, p_session text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  if p_ref is null or p_ref !~ '^[A-Za-z0-9]{20}$' then return jsonb_build_object('valid', false); end if;
  select id into cid from public.agent_contacts where referral_token = p_ref;
  if cid is null then return jsonb_build_object('valid', false); end if;
  if p_session is not null and p_session ~ '^[A-Za-z0-9_-]{8,64}$' then
    insert into public.referral_visits (agent_contact_id, session_key) values (cid, p_session)
      on conflict (agent_contact_id, session_key) do nothing;
  end if;
  return jsonb_build_object('valid', true);
end $$;
revoke all on function public.record_referral_visit(text, text) from public, anon, authenticated;
grant execute on function public.record_referral_visit(text, text) to service_role;

-- The application page calls this when someone who registered interest starts.
-- The token is a random uuid only that browser holds.
create or replace function public.supplier_interest_started(p_token uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare i public.supplier_interests%rowtype;
begin
  select * into i from public.supplier_interests where interest_token = p_token for update;
  if not found or i.status <> 'registered_interest' then return false; end if;
  update public.supplier_interests set status = 'application_started', application_started_at = now(), updated_at = now() where id = i.id;
  insert into public.supplier_interest_events (interest_id, event) values (i.id, 'application_started');
  return true;
end $$;
revoke all on function public.supplier_interest_started(uuid) from public;
grant execute on function public.supplier_interest_started(uuid) to anon, authenticated;

-- ------------------------------------------------------------
-- 5. Following the person through the application and onboarding.
-- ------------------------------------------------------------
create or replace function public.link_interest_to_application(p_interest uuid) returns void
language plpgsql security definer set search_path = public as $$
declare i public.supplier_interests%rowtype; a public.seller_applications%rowtype;
begin
  select * into i from public.supplier_interests where id = p_interest for update;
  if not found or i.seller_application_id is not null then return; end if;
  select * into a from public.seller_applications
   where public.normalize_email(email) = i.normalized_email order by created_at limit 1;
  if not found then return; end if;
  update public.supplier_interests set seller_application_id = a.id,
    status = case when status in ('registered_interest', 'application_started') then 'applied' else status end,
    applied_at = coalesce(applied_at, a.created_at), updated_at = now() where id = i.id;
  insert into public.supplier_interest_events (interest_id, event, at) values (i.id, 'applied', a.created_at);
  if i.questlove_prospect_id is not null then
    update public.seller_applications set agent_contact_id = i.questlove_prospect_id where id = a.id and agent_contact_id is null;
    update public.agent_contacts set application_id = a.id where id = i.questlove_prospect_id and application_id is null;
    if not exists (select 1 from public.outreach_events where agent_contact_id = i.questlove_prospect_id and event_type = 'applied') then
      insert into public.outreach_events (agent_contact_id, event_type, occurred_at, recorded_by, source, note)
        values (i.questlove_prospect_id, 'applied', greatest(a.created_at, now() - interval '1 second'), 'system', 'site', 'seller application received');
    end if;
  end if;
end $$;
revoke all on function public.link_interest_to_application(uuid) from public, anon, authenticated;

create or replace function public.interest_on_application() returns trigger
language plpgsql security definer set search_path = public as $$
declare iid uuid;
begin
  begin
    if TG_OP = 'INSERT' then
      select id into iid from public.supplier_interests where normalized_email = public.normalize_email(NEW.email);
      if iid is not null then perform public.link_interest_to_application(iid); end if;
    elsif NEW.status is distinct from OLD.status then
      update public.supplier_interests set
        status = case when NEW.status = 'accepted' and status in ('registered_interest', 'application_started', 'applied') then 'approved'
                      when NEW.status = 'declined' and status in ('registered_interest', 'application_started', 'applied') then 'declined'
                      else status end,
        decided_at = case when NEW.status in ('accepted', 'declined') then coalesce(decided_at, now()) else decided_at end,
        updated_at = now()
       where seller_application_id = NEW.id
         and NEW.status in ('accepted', 'declined');
      insert into public.supplier_interest_events (interest_id, event)
        select id, case NEW.status when 'accepted' then 'approved' else 'declined' end
          from public.supplier_interests where seller_application_id = NEW.id and NEW.status in ('accepted', 'declined');
    end if;
  exception when others then
    -- Linking is a bonus. It must never stop an application from being saved.
    null;
  end;
  return NEW;
end $$;
drop trigger if exists seller_applications_interest on public.seller_applications;
create trigger seller_applications_interest after insert or update of status on public.seller_applications
  for each row execute function public.interest_on_application();

create or replace function public.interest_on_supplier() returns trigger
language plpgsql security definer set search_path = public as $$
declare i public.supplier_interests%rowtype;
begin
  begin
    if NEW.contact_email is null then return NEW; end if;
    select * into i from public.supplier_interests where normalized_email = public.normalize_email(NEW.contact_email) for update;
    if not found or i.status = 'onboarded' then return NEW; end if;
    update public.supplier_interests set status = 'onboarded', supplier_id = NEW.id, onboarded_at = now(), updated_at = now() where id = i.id;
    insert into public.supplier_interest_events (interest_id, event) values (i.id, 'onboarded');
    if i.questlove_prospect_id is not null then
      update public.agent_contacts set supplier_id = NEW.id where id = i.questlove_prospect_id and supplier_id is null;
      if not exists (select 1 from public.outreach_events where agent_contact_id = i.questlove_prospect_id and event_type = 'onboarded') then
        insert into public.outreach_events (agent_contact_id, event_type, occurred_at, recorded_by, source, note)
          values (i.questlove_prospect_id, 'onboarded', now(), 'system', 'site', 'supplier account created');
      end if;
    end if;
  exception when others then
    null;
  end;
  return NEW;
end $$;
drop trigger if exists suppliers_interest on public.suppliers;
create trigger suppliers_interest after insert or update of contact_email on public.suppliers
  for each row execute function public.interest_on_supplier();

-- ------------------------------------------------------------
-- 6. Read-only numbers for Lowe (and Questlove). Aggregates only: no
--    emails, no handles. A figure with nothing under it is null, not 0.
--    Conversions use the cohort they came from: prospects grouped by the
--    New York week they were first contacted.
-- ------------------------------------------------------------
create or replace function agent_private.interest_metrics() returns jsonb
language plpgsql set search_path = public as $$
declare
  today date := (now() at time zone 'America/New_York')::date;
  ws date := today - (extract(isodow from today)::int - 1);
  we date := ws + 7;
  res jsonb;
  function_note text := 'Link visits are visits to a prospect link, not proof the prospect opened it. Message variation is not recorded, so it is unavailable.';
begin
  with ct as (
    select c.id, c.discovery_source, c.supplier_id, (c.contacted_at at time zone 'America/New_York')::date as cdate,
           date_trunc('week', c.contacted_at at time zone 'America/New_York')::date as cweek
      from public.agent_contacts c where c.contacted_at is not null and c.handle is not null
  ),
  vis as (select agent_contact_id, count(*) n, min(visited_at) first_at from public.referral_visits group by 1),
  si as (
    select i.*, (i.source = 'questlove_outreach' and i.questlove_prospect_id is not null) as attributed
      from public.supplier_interests i
  ),
  prod as (
    select i.id as interest_id,
           count(*) filter (where p.state in ('submitted', 'accepted', 'declined') or p.submitted_at is not null) as submitted,
           count(*) filter (where p.state = 'accepted') as accepted,
           count(*) filter (where p.state = 'accepted' and p.is_available and not p.is_hidden and p.quantity > 0) as listed
      from si i join public.products p on p.supplier_id = i.supplier_id and not p.is_dummy
     where i.supplier_id is not null group by i.id
  ),
  sales as (
    select i.id as interest_id, count(*) n
      from si i join public.orders o on o.supplier_id = i.supplier_id and o.status = 'paid' and not o.is_dummy
     where i.supplier_id is not null group by i.id
  ),
  totals as (
    select
      (select count(*) from ct) contacted,
      (select count(*) from vis) visitors,
      (select coalesce(sum(n), 0) from vis) visits,
      (select count(*) from si) registered,
      (select count(*) from si where attributed) attributed_registered,
      (select count(*) from si where status <> 'registered_interest') started_or_more,
      (select count(*) from si where application_started_at is not null or seller_application_id is not null) started,
      (select count(*) from si where seller_application_id is not null) completed,
      (select count(*) from si where status in ('approved', 'onboarded')) approved,
      (select count(*) from si where status = 'onboarded') onboarded,
      (select coalesce(sum(submitted), 0) from prod) submitted,
      (select coalesce(sum(accepted), 0) from prod) accepted,
      (select coalesce(sum(listed), 0) from prod) listed,
      (select coalesce(sum(n), 0) from sales) transactions
  ),
  wk as (
    select
      (select count(*) from ct where cdate >= ws and cdate < we) contacted,
      (select count(distinct agent_contact_id) from public.referral_visits where (visited_at at time zone 'America/New_York')::date >= ws and (visited_at at time zone 'America/New_York')::date < we) visitors,
      (select count(*) from si where (registered_at at time zone 'America/New_York')::date >= ws and (registered_at at time zone 'America/New_York')::date < we) registered,
      (select count(*) from si where (application_started_at at time zone 'America/New_York')::date >= ws and (application_started_at at time zone 'America/New_York')::date < we) started,
      (select count(*) from si where (applied_at at time zone 'America/New_York')::date >= ws and (applied_at at time zone 'America/New_York')::date < we) completed,
      (select count(*) from si where (decided_at at time zone 'America/New_York')::date >= ws and (decided_at at time zone 'America/New_York')::date < we and status in ('approved', 'onboarded')) approved,
      (select count(*) from si where (onboarded_at at time zone 'America/New_York')::date >= ws and (onboarded_at at time zone 'America/New_York')::date < we) onboarded
  ),
  cohort as (
    select cweek,
           count(*) contacted,
           count(*) filter (where exists (select 1 from vis v where v.agent_contact_id = ct.id)) visited,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id)) registered,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id and si.seller_application_id is not null)) applied,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id and si.status in ('approved', 'onboarded'))) approved,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id and si.status = 'onboarded')) onboarded
      from ct where cweek >= ws - 49 group by cweek
  ),
  bysrc as (
    select coalesce(discovery_source, 'unknown') k, count(*) contacted,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id)) registered,
           count(*) filter (where exists (select 1 from si where si.attributed and si.questlove_prospect_id = ct.id and si.seller_application_id is not null)) applied
      from ct group by 1
  ),
  bycat as (
    select coalesce(supplier_category, 'unknown') k, count(*) registered,
           count(*) filter (where seller_application_id is not null) applied,
           count(*) filter (where status in ('approved', 'onboarded')) approved,
           count(*) filter (where status = 'onboarded') onboarded
      from si group by 1
  )
  select jsonb_build_object(
    'generated_at', now(), 'timezone', 'America/New_York', 'week_start', ws, 'week_end', ws + 6,
    'totals', (select to_jsonb(t) from totals t),
    'this_week', (select to_jsonb(w) from wk w),
    'conversion', jsonb_build_object(
      'interest_rate', (select case when contacted > 0 then round(attributed_registered::numeric / contacted, 4) end from totals),
      'application_conversion', (select case when registered > 0 then round(completed::numeric / registered, 4) end from totals),
      'onboarding_conversion', (select case when completed > 0 then round(onboarded::numeric / completed, 4) end from totals),
      'definition', jsonb_build_object(
        'interest_rate', 'attributed unique prospect registrations / unique prospects contacted',
        'application_conversion', 'unique completed applications / unique registered supplier interests',
        'onboarding_conversion', 'approved and onboarded suppliers / completed applications')),
    'cohorts', coalesce((select jsonb_agg(jsonb_build_object('cohort_week_start', cweek, 'contacted', contacted, 'link_visited', visited,
        'registered', registered, 'applied', applied, 'approved', approved, 'onboarded', onboarded,
        'interest_rate', case when contacted > 0 then round(registered::numeric / contacted, 4) end,
        'application_conversion', case when registered > 0 then round(applied::numeric / registered, 4) end,
        'onboarding_conversion', case when applied > 0 then round(onboarded::numeric / applied, 4) end) order by cweek desc) from cohort), '[]'::jsonb),
    'by_discovery_source', coalesce((select jsonb_agg(jsonb_build_object('discovery_source', k, 'contacted', contacted, 'registered', registered, 'applied', applied,
        'interest_rate', case when contacted > 0 then round(registered::numeric / contacted, 4) end) order by contacted desc) from bysrc), '[]'::jsonb),
    'by_supplier_category', coalesce((select jsonb_agg(jsonb_build_object('supplier_category', k, 'registered', registered, 'applied', applied,
        'approved', approved, 'onboarded', onboarded,
        'application_conversion', case when registered > 0 then round(applied::numeric / registered, 4) end) order by registered desc) from bycat), '[]'::jsonb),
    'by_message_variation', null,
    'notes', function_note
  ) into res;
  return res;
end $$;

-- ------------------------------------------------------------
-- Check afterwards (read-only):
--   select count(*) from public.agent_contacts where referral_token is null;     -- expect 0
--   select count(*) from public.supplier_interests;                              -- 0 until a visitor registers
-- ------------------------------------------------------------
