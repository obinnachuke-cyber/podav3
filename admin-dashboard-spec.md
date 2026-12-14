# poda admin — operating dashboard spec

Build this in poda admin, replacing the current agent stack view. It is the
operating dashboard for Obinna and the poda agents: Tracy, Questlove, Magic,
Tuck and Lowe.

The dashboard must be computed from source records. Nobody should type weekly
totals into it. Agents and Obinna record events once, in the tables below;
the dashboard and Lowe calculate everything else from those events.

---

## 1. Non-negotiable rules

1. **Timezone:** every reporting period is Monday 00:00 through Sunday 23:59
   America/New_York. Store timestamps in UTC (`timestamptz`); convert only for
   period assignment and display. Every screen and export shows its period and
   data cutoff time in ET.
2. **Missing is not zero.** A metric with no source data is `null` and displays
   as `—` with status `UNAVAILABLE`. Never coerce null to 0 in storage, APIs
   or UI. A real zero (source checked, nothing happened) displays as `0`.
3. **Dummy data is excluded by flag, not by date.** Add `is_dummy boolean not
   null default false` to `suppliers`, `seller_applications`, `products` and
   `orders`. Mark every row existing on 2026-12-14 in those four tables
   `is_dummy = true` (5 suppliers, 5 applications, 29 products, 29 orders —
   all confirmed dummy by the founder). Every dashboard query, count, sum and
   list filters `is_dummy = false`. Admin gets a toggle, off by default,
   "show dummy records", for debugging only. New dummy/test records must be
   created with the flag on. Real baseline on 2026-12-14 is therefore:
   suppliers 0, applications 0, inventory 0, orders 0, revenue $0.
   Index entries (`studies`, 54 on 2026-12-14) are real and have no dummy flag.
4. **No Metricool.** Social data comes from Tuck's publishing records, native
   platform analytics, and screenshots/exports Obinna provides. Do not build a
   Metricool integration or a placeholder for one.
5. **No website analytics.** Dropped by the founder 2026-12-14. Do not build
   traffic/session/conversion panels or flag them missing. Instagram bio link
   taps are social data and stay.
6. **Drafts are not sends. Scheduled is not published. Activity is not
   impact.** Every funnel and scorecard definition below encodes this.
7. **Targets are founder-approved only.** A target row has status `proposed`
   until Obinna approves it in admin (or Lowe records his approval). Proposed
   targets never render as commitments.
8. **No buyer PII on the dashboard.** No buyer names, emails, shipping
   addresses, tracking numbers, invite tokens/codes or contact emails in any
   dashboard view, export or Lowe-facing query. Handles and supplier names are
   fine; they are operating data.
9. **History is append-only.** Weekly reports, metric snapshots, goal periods
   and founder decisions are never overwritten. Corrections are new rows that
   reference the row they correct, with a reason.
10. **Lowe is read-only against business data.** Lowe reads through the
    Supabase MCP connection (project-scoped, `read_only=true`, database tools
    only). The only write path Lowe needs is the narrow report-import in
    section 11. Do not give Lowe a service-role key or general write access.
11. **Instagram Messages is Lowe's outreach source.** @selectpoda Instagram
    Messages is connected to Lowe, verified live 2026-12-14. Lowe detects
    outreach events from the inbox and sends them in the import (section 11).
    Obinna never marks anything sent. Lowe never sends DMs. Only events,
    timestamps and short notes are stored, never DM message bodies. Manual
    event entry is a fallback for sends DMs cannot see: email, a personal
    account.
12. **Start state.** Reporting starts 2026-12-14 00:00 ET with zero on every
    business metric. The one exception is the real supplier pipeline in
    section 7, seeded with DM-verified events and their real dates. Seeded
    events count in cumulative stages and on the board, never in a period
    they did not occur in.

---

## 2. What already exists (build on it, do not duplicate)

Supabase tables verified 2026-12-14:

- `studies` — Index entries. `id`, `data` jsonb, `created_at`. The jsonb has:
  `id, slug, studyNumber, title, captions, coverImage, images, credit,
  instagram, kind, status, date, framing, sourceUrl, relatedDropId,
  relatedNoteId, releaseOrder, tracyInsights`. Tracy coverage = non-empty
  `data->>'tracyInsights'`; caption coverage = non-empty first caption.
- `suppliers` — `id, name, type (consignor|brand|boutique|poda),
  commission_bps, status (invited|active|paused|closed), contact_email,
  notes, instagram, created_at, updated_at`. Add `is_dummy`.
- `seller_applications` — `id, name, email, instagram, photo_paths, status
  (new|reviewed|accepted|declined|archived), seller_type
  (closet|store|brand), offering, notified_status, created_at`. Add
  `is_dummy`, plus `reviewed_at`, `decided_at`, and `agent_contact_id`
  (nullable FK) so an application can be attributed to outreach.
- `products` — `id, supplier_id, state
  (draft|submitted|accepted|declined|withdrawn), title, brand, category,
  color, material, condition, price_cents, proposed_price_cents, currency,
  commission_bps_override, quantity, is_unique, is_available, is_hidden,
  size, submitted_at, reviewed_at, created_at, updated_at`. Add `is_dummy`.
  "Live inventory" = `state='accepted' and is_available and not is_hidden
  and quantity > 0 and not is_dummy`.
- `orders` — `id, product_id, supplier_id, edit_id, status
  (pending|paid|expired|refunded), price_cents, shipping_cents,
  amount_total_cents, commission_cents, seller_payout_cents, stripe_fee_cents,
  payout_status (unpaid|paid|none), paid_at, shipped_at, delivered_at,
  refunded_at, payout_paid_at, created_at`. Add `is_dummy`.
- `payouts` — `id, supplier_id, amount_cents, currency, method, paid_at,
  voided_at, created_at`.
- `edits` / `edit_placements` — drops/edits and which products are placed in
  them. Status `draft|scheduled|live|archived`.
- `agent_contacts` — exists, empty. `id, handle, name, email, lane
  (closet|vintage|store|brand|other), stage (candidate|reference|passed|
  approved|drafted|contacted|replied|photos|accepted|listed|sold|paid|
  second_batch), source, index_study_id, why, evidence, note, pass_reason,
  draft, last_touch_at, next_follow_up, supplier_id, created_at, updated_at`.
  Keep it as the prospect record; extend per section 4.
- `agent_posts` — exists, empty, and too small for real publishing data
  (`channel` lacks facebook/tiktok/x; one row cannot hold one piece of
  content placed on four platforms). Replace with `content_items` +
  `content_placements` (section 4). Migrate nothing; it is empty. Keep the
  table or drop it, but the dashboard must not read it.

---

## 3. Dashboard screens

Left nav, in this order: **Overview · Scorecard · Agents · Supply · Index ·
Content · Shop · Trends · Next week · Reports · Data health.**
Style: poda identity — lowercase poda, white/off-white, black/charcoal,
restrained blue accent, monospaced uppercase labels, clear tables, simple
charts. Understandable in five minutes. Every number drills down to the rows
behind it. Every panel shows period, cutoff, source and last-updated.

### 3.1 Overview (the five-minute screen)
- Current period (Mon–Sun ET), days elapsed, cutoff timestamp.
- Five scorecard tiles (section 5) with target, actual, attainment %, variance,
  status color, and pace indicator (actual vs pro-rata expected by weekday).
- Funnel strip: contacted → replied → interested → applied → onboarded →
  submitted → live → sold, this period and cumulative, matching the Supply
  board columns.
- Commercial strip: live inventory count and retail value, orders paid, GMV,
  poda revenue, AOV. All zero-baseline aware; `—` when unavailable.
- Audience strip: followers per platform, follower growth, views, interactions,
  bio link taps, unique posts published.
- "Needs Obinna" queue: unapproved proposed goals, prospects awaiting
  CONTACT/INDEX/REFERENCE/PASS decision, drafts ready to send, follow-ups due,
  ambiguous replies to classify, applications awaiting review, products
  awaiting review, missing-data flags.
- Latest Lowe verdict: biggest win, biggest bottleneck, one thing to double
  down on, one thing to change, three priority actions (from the latest
  weekly report row; empty state until report #1).

### 3.2 Scorecard
One row per approved goal for the selected period: metric, owner agent,
target, actual, attainment, variance, status, pace, evidence link (the rows
counted). Period picker for past weeks. Status thresholds in section 5.
No overall score if any metric is UNAVAILABLE; if shown, cap each metric's
attainment at 100% before averaging.

### 3.3 Agents
One card per agent (Obinna, Tracy, Questlove, Magic, Tuck, Lowe) plus a
detail view each. Card: role, this week's owned goals with attainment,
activity counts, output counts, queue/blockers, last activity timestamp.
Detail definitions in section 6. This replaces the current agent stack view:
agents are shown by goals and evidence, not by chat links.

### 3.4 Supply
Default view is the **seller pipeline board**. Toggles: Table (the prospect
table) and Funnel (the stage table with lane breakdown). The board answers
one question at a glance: where is every individual seller, and what is the
next move.

**Columns**, left to right, exact order: Undecided · Draft ready · Contacted
· Replied · Interested · Applied · Onboarded · Submitted · Live · Sold. Every
prospect is one card in exactly one column, its current stage (section 7).
No seller appears twice. Passed, Reference and Closed (not interested) have
no column: a small side count, "Passed 4 · Reference 2 · Closed 1", expands
to a list on click.

**Column header:** stage name, count of cards, and conversion from the
previous column. Conversion = prospects ever reaching this stage / prospects
ever reaching the previous stage, from `outreach_events`, not from current
card positions. Previous stage 0 or unavailable → `—`, never 0% or NaN.
Counts stay visible while the column scrolls.

**Card:**
- Instagram handle as a link to `https://www.instagram.com/<handle>/`,
  opening in a new tab. The most important element on the card. Store the
  handle lowercased without `@` in `agent_contacts.handle`; normalize a full
  Instagram URL or an `@handle` to the bare handle on save.
- Lane tag: closet / vintage / store / brand / other.
- Days in current stage ("5d in Contacted"), from the `outreach_events` row
  that put the prospect in this stage.
- Last touch date and what it was: sent, follow-up, replied.
- Next action in plain words: decide: contact or pass · send draft ·
  awaiting reply · follow up · classify reply · review application · review
  products.
- Small "Index" link to `https://podapodapoda.co/index/<slug>` when linked.
- Follower count and country / US presence, small and muted, when known.
- A "needs review" mark on a Replied card whose reply Lowe could not
  classify.

**Drawer:** clicking the card body, anywhere except the Instagram link, opens
a drawer. Top: the Instagram link. Then every `outreach_events` row with
date, type, source and short note; the draft DM in the three-message sending
format with a copy button per message: 1) Index entry link, 2) DM text with
no links, 3) `https://podapodapoda.co/how-it-works`; the linked application,
the linked supplier record, and their products with states. A needs-review
reply shows interested / not interested buttons.

**Staleness color** on the card's left edge, measured in days in stage:
- Contacted, no reply: amber at 7–13 days, red at 14+.
- Draft ready, unsent: amber at 3+ days.
- Replied, no next step recorded: amber at 3+ days.
- `next_follow_up` date passed: red in any stage.
Everything else neutral. Cards sort by days in stage, descending, by default,
so the stalest seller is on top.

**How cards move: automatically, never by hand.** Obinna never marks
anything sent.
- Lowe reads @selectpoda Instagram Messages and sends detected events through
  the import in section 11. First outbound outreach DM → Contacted, with the
  real message timestamp. Later outbound → follow-up: the card stays where it
  is and last touch updates. Inbound reply after a send → Replied. Interested
  or not interested is classified from the reply; ambiguous replies stay in
  Replied, flagged for Obinna.
- Site events move cards, written by the system: seller application
  submitted → Applied; supplier status becomes active → Onboarded; first
  product submitted → Submitted; first product accepted and currently live →
  Live; first paid order → Sold. All exclude `is_dummy` rows. A prospect is
  linked to its application by normalized Instagram handle, else by
  `seller_applications.agent_contact_id`.
- Manual override, fallback only: dragging a card forward writes an
  `outreach_events` row with `source = manual` and `recorded_by = obinna`,
  for sends DMs cannot see: email, a personal account. Backward drags are
  refused; use Pass / Close, or a correction row (rule 9). The fallback is
  never the expected workflow.

**Controls:** search by handle; filter by lane; filter by staleness (all /
amber / red); sort by days in stage or last touch; Table toggle. Must work
at 50+ sellers: columns scroll vertically, the board scrolls horizontally.

**Also on this screen:** follow-ups due list (`next_follow_up` ≤ today, stage
Contacted or Replied) and the drafts-ready list.

### 3.5 Index
- Total entries, new this period, new per day chart, folder breakdown if
  folder is in `studies.data` (expose it if present; otherwise add
  `data.folder` going forward — current folder is "Folder 002 — ground floor").
- Tracy coverage: entries with Tracy note / total; entries with caption /
  total; list of entries missing either.
- Entries connected to a prospect (`agent_contacts.index_study_id`), entries
  used in content (`content_items.index_study_ids`), entries never used in
  content or outreach ("strong unused" list for Magic/Questlove).
- Most frequent brands/accounts/categories where the data supports it; if
  brand is not structured in `studies.data`, show account (`instagram`) counts
  and flag brand as unstructured rather than guessing from captions.

### 3.6 Content
- Unique content items published vs platform placements, this period, by
  platform (Instagram, TikTok, Facebook, X) and by format (store/brand
  feature, three-pick carousel, garment feature, styling comparison, Index
  content, shop/inventory, other).
- Per-platform account metrics for the period: views, viewers/reach as the
  platform names it, interactions, likes, comments, shares, saves, profile
  visits, bio/link taps, followers total, follower growth. Never sum reach or
  viewers across platforms or across days into "unique people".
- Post table: item, format, platform, published at (ET), live link, views,
  likes, comments, shares, saves, snapshot age (24h / 7d / lifetime), vs
  platform median for the period. Top 3 and bottom 3 highlighted.
- Pipeline: packages ready, scheduled placements with times, published
  awaiting verification, published verified live. Scheduled never counts as
  published.
- Missing-metrics flags per platform (e.g. TikTok publishing confirmed,
  analytics unavailable).

### 3.7 Shop
- Inventory bridge: beginning live, submitted, accepted, published/live, sold,
  removed/withdrawn/declined, ending live. Count and retail value
  (`price_cents` sum) at each step.
- Live inventory by supplier, brand, category, price band; age of live items
  (days since accepted); items live > 30/60/90 days.
- Orders: paid, refunded, expired, pending; GMV, poda commission revenue,
  poda-owned product revenue, shipping collected, Stripe fees, seller payouts
  owed/paid, AOV, refund rate. Definitions in section 8. GMV is never labeled
  revenue.
- Sell-through: sold / (sold + live) for the period cohort and cumulative.
- Fulfilment: paid-not-shipped count and oldest age, shipped-not-delivered,
  payout owed age. Counts and ages only, no buyer details.
- Principal bottleneck selector (A insufficient inventory, B insufficient
  desirable inventory, C audience/traffic, D conversion, E pricing,
  F onboarding friction, G other) stored on the weekly report, shown here.

### 3.8 Trends
Four-week table (extendable to 12) of: outreach contacted, responses,
response rate, interested, applications, onboarded, submissions, live
inventory (ending), Index cards, content packages, published unique posts,
placements, social views, interactions, bio link taps, follower growth,
orders paid, GMV, poda revenue. Week-over-week delta and % where both weeks
have data; `—` where either is unavailable. Only real periods; no invented
baselines, no backfill of dummy data.

### 3.9 Next week
Proposed goals table: workstream, owner, current target, actual, proposed
target, rationale, status (proposed/approved/rejected), approve/reject actions
for Obinna. Approving creates the goal rows for next period. Projected
outcomes are shown separately from committed activity targets, as ranges with
assumptions, only when a defensible baseline exists.

### 3.10 Reports
Archive of weekly reports: number, period, generated at, cutoff, executive
summary, full markdown body, scorecard snapshot, findings
(observation/hypothesis/recommendation with confidence), bottleneck,
priorities, decisions requested, founder decisions recorded. Read-only once
published; corrections appended.

### 3.11 Data health
Per source: last updated, rows this period, completeness, known gaps.
Sources: Supabase business tables, agent_contacts, content records, Instagram
native, Facebook Page, TikTok, X, Instagram Messages sync (Lowe), Magic package log.
Each gap states which metrics it blocks and the practical fix. This screen is
Lowe's `/loweaudit` made visible. Website analytics and Metricool must not
appear as gaps.

---

## 4. New / extended tables

### 4.1 `agent_goals` — one row per metric per period
`id uuid pk, period_start date, period_end date, metric_key text,
owner_agent text (obinna|tracy|questlove|magic|tuck|lowe), target numeric,
unit text, status text (proposed|approved|rejected|superseded),
proposed_by text, rationale text, approved_at timestamptz,
approved_by text, created_at, updated_at`
Unique on `(period_start, metric_key)` for approved rows. Metric keys are
fixed strings from section 5; the dashboard maps each key to its formula.
Never store actuals here — actuals are computed.

### 4.2 `outreach_events` — append-only funnel history
`id uuid pk, agent_contact_id fk, event_type text (discovered|decision_contact|
decision_index|decision_reference|decision_pass|draft_ready|sent|follow_up_sent|
replied|interested|not_interested|application_received|onboarded|
product_submitted|product_accepted|product_live|product_sold|paid_out|
closed), occurred_at timestamptz, recorded_by text (obinna|questlove|lowe|
system), source text (instagram_dm|manual|site|seed), note text,
needs_review boolean default false, correction_of uuid fk null, created_at`
Unique on `(agent_contact_id, event_type, occurred_at)`: imports are
idempotent and re-importing never double-counts. Lowe may write only
`sent|follow_up_sent|replied|interested|not_interested`; site events come from
the system. `note` is short and descriptive ("matched how-it-works link"),
never a quote of a message. Never store DM bodies.
Ambiguous reply: a `replied` event with `needs_review = true`, resolved when a
later `interested` or `not_interested` event exists for that prospect.
Stage on `agent_contacts` is the current state, derived from the events by a
database trigger; events are the history Lowe and the board count by period.
Seeded events are backfilled with real dates, `source = seed`, note starts
"backfilled". A seed event carries only a date; the exact DM timestamp from
Lowe's first import is inserted as a new row with `correction_of` pointing at
the seed row, and counts use the correcting row (rule 9).

### 4.3 Extend `agent_contacts`
Add: `decision text (contact|index|reference|pass)` + `decision_at`,
`discovered_at`, `draft_ready_at`, `contacted_at`, `replied_at`,
`interested_at`, `application_id fk seller_applications`,
`followers_count int`, `country text`, `us_presence boolean`, `index_url
text`. The DM draft text is the existing `draft` column; do not add a second.
`handle`: lowercased, no `@`, unique where not null; normalize on save.
Replace the `stage` check with: `undecided|draft_ready|contacted|replied|
interested|applied|onboarded|submitted|live|sold|passed|reference|closed`.
The table is empty, so no row migration. `stage` is the furthest-forward stage
reached; see section 7. One row per unique prospect. Prospects Lowe finds in
the inbox that are not yet in the table are created by the import with
`source = dm_detected`.

### 4.4 `content_items` — one row per unique piece of content
`id uuid pk, title text, format text (store_brand_feature|three_pick_carousel|
garment_feature|styling_comparison|index_content|shop_inventory|other),
owner_agent text default 'magic', package_ready_at timestamptz,
index_study_ids text[], featured_handles text[], caption text,
status text (idea|in_production|package_ready|approved|published|skipped),
created_at, updated_at`
A content package counts in the period `package_ready_at` falls in, once,
when status first reaches `package_ready` or beyond.

### 4.5 `content_placements` — one row per platform placement
`id uuid pk, content_item_id fk, platform text
(instagram|tiktok|facebook|x|other), account text, status text
(planned|scheduled|published_unverified|published_verified|failed|skipped),
scheduled_for timestamptz, published_at timestamptz, live_url text,
verified_at timestamptz, verified_by text, created_at, updated_at`
Published counts use `published_verified` (or published with a live_url Tuck
has checked) and `published_at` in period. Unique published posts = distinct
`content_item_id` with at least one verified placement in period; placements
count rows. Both numbers always shown side by side.

### 4.6 `social_metrics` — snapshots, never overwritten
`id uuid pk, platform text, account text, scope text (account|placement),
content_placement_id fk nullable, period_start date, period_end date,
snapshot_at timestamptz, snapshot_kind text (daily|weekly|24h|7d|lifetime|
manual), source text (native_api|native_app|tuck_summary|obinna_screenshot|
obinna_export), views int, viewers int, reach int, impressions int,
interactions int, likes int, comments int, shares int, saves int,
profile_visits int, link_taps int, followers_total int, followers_net int,
raw jsonb, created_at`
All metric columns nullable; null = not returned by the platform, not zero.
Report each metric under the platform's own name (Instagram returns Views and
Viewers; do not relabel as reach/impressions). Dashboard picks the latest
snapshot per (platform, scope, period or placement, snapshot_kind).

### 4.7 `weekly_reports`
`id uuid pk, report_number int unique, period_start date, period_end date,
generated_at timestamptz, cutoff_at timestamptz, executive_summary text,
body_markdown text, scorecard jsonb, funnel jsonb, findings jsonb,
bottleneck_code text, priorities jsonb, decisions_requested jsonb,
missing_metrics jsonb, sources jsonb, created_by text default 'lowe',
created_at`
`findings` items: `{label: observation|hypothesis|recommendation,
confidence: high|medium|low, finding, evidence, implication, action}`.

### 4.8 `founder_decisions`
`id uuid pk, decided_at timestamptz, decision text, context text,
related_report_id fk nullable, related_goal_id fk nullable, created_at`

### 4.9 `data_quality_flags`
`id uuid pk, source text, metric_keys text[], severity text
(blocking|degrading|info), description text, practical_fix text,
opened_at timestamptz, resolved_at timestamptz, created_at`

### 4.10 `metric_snapshots` (optional but recommended)
Nightly job writes one row per metric_key per day with computed value, so
trends survive later data corrections: `id, metric_key, as_of date,
period_start, period_end, value numeric, source text, created_at`.
If built, Lowe reads snapshots for history and live tables for the current
week, and any difference is a correction to explain, not silently absorb.

### 4.11 `import_log`
`id, imported_at timestamptz, kind text (report|outreach|mixed), inserted int,
skipped int, rejected int, newest_event_at timestamptz, created_at`
One row per Lowe import. Data health reads the latest `imported_at` as the DM
sync time.

---

## 5. Scorecard metrics — exact definitions

Period = Mon 00:00–Sun 23:59 ET. Attainment = actual / target × 100, rounded
to whole %. Variance = actual − target. Status: `ACHIEVED` ≥ 100%,
`NEAR TARGET` 80–<100%, `BELOW TARGET` < 80%, `UNAVAILABLE` when actual is
null. Mid-week, also show pace = actual vs target × (weekdays elapsed / 5)
for weekday-cadence metrics, labeled as pace, not status.

| metric_key | Owner | Definition of actual |
|---|---|---|
| `seller_outreach` | questlove (Lowe detects) | Distinct prospects whose first `sent` event has `occurred_at` in period. Follow-ups, drafts and seeded sends dated before the period are excluded. Source: Instagram Messages via Lowe's import, plus manual fallback events. A real `0` when the DM sync is fresh; null (UNAVAILABLE) only when the last import with outreach events is older than 7 days or a blocking data-health flag is open. |
| `index_cards` | tracy | `studies` rows with `created_at` in period. |
| `content_packages` | magic | `content_items` with `package_ready_at` in period. |
| `published_posts` | tuck | Distinct content items with ≥1 verified placement `published_at` in period. Placements shown alongside, never substituted. |
| `weekly_report` | lowe | 1 if a `weekly_reports` row exists for the period, else 0 (0 is real here; the source is the table itself). |

Seed approved goals, period 2026-12-14 → 2026-12-20 (founder-approved
2026-12-14): seller_outreach 50 (10/weekday), index_cards 30 (~6/weekday),
content_packages 5, published_posts 5 (~1/weekday), weekly_report 1.
Do not auto-carry targets into later periods; next period starts with
proposed rows only.

Secondary indicators (tracked, no target until Obinna sets one — do not
invent targets for response rate, conversion, sales or revenue):
response rate, interest rate, application rate, onboarded suppliers,
submissions, acceptance rate, live inventory, sell-through, orders, GMV,
poda revenue, AOV, follower growth, views, interactions, link taps,
Tracy coverage %, package-to-publish lag, draft-to-sent lag.

---

## 6. Agent goals and stats

### Obinna — Founder & Creative Director
Owns: decisions queue (prospect CONTACT/INDEX/REFERENCE/PASS, goal approvals,
application reviews, product reviews), supplier relationships, sending
outreach. Stats: decisions pending by type and age, drafts ready awaiting
send, follow-ups due, applications awaiting review (count + oldest age),
products awaiting review, goals awaiting approval. No numeric target; the
queue age is the signal.

### Tracy — Fashion Research Associate
Owns: Index research quality. Stats: new Index cards (shared scorecard
metric), cards with Tracy note added in period, Tracy coverage % overall and
on new cards, cards missing note, cards missing caption, entries connected to
prospects, entries used in content, unused entries older than 14 days.
Quality rule encoded in UI: a card is "complete" only with caption + Tracy
note + source link.

### Questlove — Supply & Discovery Associate
Owns: discovery and outreach preparation. Stats: prospects discovered in
period, by lane and source; mix % resale vs brand (operating target 60/40,
shown as mix, not scorecard); % within follower cap (≤15,000) and % US-based
or heavy US presence; decisions received; drafts ready; draft-ready awaiting
send (age); sent (detected), replies, interested; follow-ups due/done.
Questlove never sends; `sent`, reply and interest events are detected by
Lowe from the Instagram inbox.

### Magic — Content & Distribution Associate
Owns: content packages. Stats: packages ready in period (scorecard metric),
packages by format, ready-but-unpublished queue and age, package-to-publish
lag, % of packages built from Index entries, top/bottom performing formats
(from placement metrics at equivalent snapshot age).

### Tuck — Publishing Associate
Owns: publishing and the weekly publishing summary. Stats: unique posts
published (scorecard metric), placements by platform, scheduled upcoming,
published-unverified awaiting check, on-time % (published within 1 hour of
scheduled_for where scheduled), verified live links %, summary completeness
(every placement has platform, time ET, link, status). Facebook placements
only ever to the Selectpoda Page; Instagram account @selectpoda.

### Lowe — Performance Reporting & Strategy Analyst
Owns: the weekly report and data integrity. Stats: report delivered on time
(Sunday 18:00 ET), scorecard completeness (% metrics not UNAVAILABLE),
open data-quality flags by severity, proposed goals awaiting approval,
prior recommendations followed up (each report's actions checked in the next).
Lowe reads the Instagram inbox and records detected outreach events; last DM
sync age and ambiguous replies awaiting Obinna are stats. Lowe does not send
DMs, execute outreach, publish, or make creative decisions, and the
dashboard must not give Lowe controls that do.

---

## 7. Supplier funnel — exact stage definitions

Count unique prospects (`agent_contacts`) reaching each stage, by event date
for period counts and ever for cumulative. A prospect counts once per stage
no matter how many messages. Follow-ups are activity, never new funnel entry.

1. **Discovered** — `discovered` event / row created.
2. **Decided CONTACT** — decision = contact. (INDEX / REFERENCE / PASS shown
   as side counts; they leave the supplier funnel.)
3. **Draft ready** — `draft_ready` event.
4. **Contacted** — first `sent` event: the first outbound outreach DM Lowe
   detects in Instagram Messages, with its real timestamp, or a manual
   fallback event. Obinna does not confirm sends.
5. **Responded** — `replied` event: an inbound DM after the send.
6. **Interested** — `interested` event: positive intent, not just any reply.
   Classified by Lowe from the reply, or by Obinna on a flagged one.
7. **Applied** — linked `seller_applications` row, `is_dummy=false`.
8. **Onboarded** — linked `suppliers` row with status active (or invited →
   active transition date; store `suppliers.activated_at` when status first
   becomes active — add the column).
9. **Submitted** — ≥1 product `submitted_at` not null, `is_dummy=false`,
   under that supplier.
10. **Accepted** — ≥1 product state accepted.
11. **Live** — ≥1 product currently live per section 2 definition.
12. **Sold** — ≥1 paid order for that supplier, `is_dummy=false`.
13. **Paid out** — payout_status paid on ≥1 order or a payouts row.

Rates: response = responded/contacted; interest = interested/contacted;
application = applied/contacted; onboarding = onboarded/contacted; each also
shown stage-to-stage. Denominator 0 or unavailable → rate is `—`, never 0%.
Cohort view: prospects contacted in a period, followed forward — the funnel
must support filtering by contacted-period so conversion is not distorted by
mixing old and new prospects.

**Current stage.** `agent_contacts.stage` is the furthest-forward stage the
prospect has reached: undecided, draft_ready, contacted, replied,
interested, applied, onboarded, submitted, live, sold; plus passed, reference
and closed, which leave the board. A `sent` or `follow_up_sent` after a reply
updates last touch only and never moves a card back. `not_interested` or
`closed` → closed. A database trigger on `outreach_events` derives it, in
that one place. Board columns map one to one to these stages. Accepted and
Paid out exist in the funnel table only.

**Seed: the real pipeline, DM-verified 2026-12-14.**
- Undecided, 2: @siawaseinterior (rental-led, whether it sells unverified),
  @lukesnyc (personal/reference, not confirmed seller).
- Draft ready, 5: @thriftshopbychua (draft 2026-12-10), @3amdenim
  (2026-12-11), @abublunt (2026-12-12), @grievance_lab (2026-12-12),
  @soourceph (2026-12-12).
- Contacted, 8, no replies yet: @arcoa.design (sent 2026-11-19),
  @ethansemporium_ (sent 2026-11-19), @grocerycopenhagen, @gr10k, @aategois,
  @hooman.log, @postarchiveproduct, @outoffstore_th (all sent 2026-12-09).
- Replied through Sold: 0.

Seed rules. Seeded sends predate 2026-12-14, so the board and cumulative
counts include them and the Dec 14–20 scorecard does not. Contacted 8 and
Replied 0 is a real 0% response rate, not unavailable. Seed `sent` events
store 12:00 ET as a placeholder, `source = seed`, note "backfilled, date
only", corrected by Lowe's first import (section 4.2). For the 8 contacted
prospects, `draft_ready_at` is null unless a real date on or before the send
is known; draft-to-sent lag is computed only when `draft_ready_at` ≤ send.
Lane, followers and country stay empty until set; the card shows "lane?".
None of the 5 drafts counts as contacted until Lowe detects the send.

---

## 8. Shop and money definitions

All money in cents in storage, dollars in UI, USD unless `currency` says
otherwise. All filters `is_dummy=false`.

- **GMV** = sum `price_cents` of orders with status paid and `paid_at` in
  period, minus `price_cents` of orders refunded in period. Show gross paid
  and refunds as separate lines too.
- **Poda commission revenue** = sum `commission_cents` on the same paid orders,
  minus commission on refunded orders.
- **Poda-owned revenue** = sum `price_cents` of paid orders whose supplier
  type = poda, same refund treatment. Shown separately; never added into
  commission.
- **AOV** = GMV gross paid / paid order count. `—` if no paid orders.
- **Shipping collected, Stripe fees, seller payouts owed** (payout_status
  unpaid on paid orders), **payouts paid** (payouts table, voided excluded).
- **Refund rate** = refunded orders / paid orders in period.
- **Sell-through** = units sold in period / (units sold in period + live units
  at period end).
- **Inventory value** = sum `price_cents × quantity` of live products.
- **Acceptance rate** = products accepted / products reviewed
  (accepted + declined) in period.
- Order counts by status use status-change dates: paid_at, refunded_at;
  expired/pending by created_at. State this in the UI tooltip.

---

## 9. Social definitions

- Unique posts vs placements as in 4.5. Both always displayed.
- Account metrics come from `social_metrics` scope=account for the exact
  period; placement metrics from scope=placement snapshots. Compare posts at
  equivalent snapshot kind (24h vs 24h, 7d vs 7d); lifetime only labeled as
  lifetime, since older posts have had longer to accumulate.
- Engagement rate per post = interactions / views where both exist; account
  engagement shown as raw interactions plus per-post median. No invented
  denominators.
- Follower growth = followers_net for the period if the platform returns it,
  else followers_total(end) − followers_total(start) from snapshots, else `—`.
- Seed baseline (Instagram @selectpoda, 2026-12-07 → 2026-12-13, native):
  views 309, viewers 214, interactions 3 (likes 1, comments 1, shares 1,
  saves 0), profile visits 24, link taps 1, followers_total 6,
  followers_net null. One verified placement: 2026-12-11 15:00 ET,
  @3amdenim carousel, https://www.instagram.com/p/Dg0WXX9E3G6/ (lifetime to
  2026-12-14: views 304, likes 1, comments 1, shares 1).
- Seed scheduled placements: @abublunt carousel, Instagram, 2026-12-14
  12:00 ET; @postarchiveproduct carousel, Instagram, 2026-12-16 07:00 PM ET.
  Status scheduled until Tuck verifies live.
- TikTok/X: placements recorded by Tuck/Obinna confirmation; metrics only
  from screenshots/exports Obinna provides, stored as social_metrics with
  source noted. Absent metrics = flag, not zero.

---

## 10. How each number gets updated (the operating loop)

| Data | Written by | When | Where |
|---|---|---|---|
| Index entry created, caption, Tracy note | Obinna/PO via existing admin Index flow | At creation | `studies` (existing) |
| Prospect discovered, evidence, draft | Questlove (via admin form or import) | Same day as discovery/draft | `agent_contacts` + `outreach_events` |
| Prospect decision | Obinna | In dashboard queue | `agent_contacts.decision` + event |
| Outreach sent / follow-up / reply / interest | Lowe, detected from @selectpoda Instagram Messages; Obinna only for sends DMs cannot see and for ambiguous replies | With each Lowe import: weekly minimum, a daily outreach-only import recommended | `outreach_events` (via import, section 11) |
| Application, supplier, product, order, payout | Existing site flows | Automatic | Existing tables, `is_dummy=false` |
| Content package ready | Magic (or Tuck from Magic's brief) | When package is complete | `content_items.package_ready_at` |
| Scheduled / published / verified | Tuck | At scheduling; at publish; after live check | `content_placements` |
| Social metrics | Tuck summary + native analytics pull + Obinna screenshots | Weekly minimum, Sunday before 18:00 ET; 24h/7d snapshots per post where available | `social_metrics` |
| Goals proposed | Lowe | In Sunday report | `agent_goals` status proposed (via import, section 11) |
| Goals approved | Obinna | Dashboard Next week screen | `agent_goals` status approved |
| Weekly report, findings, flags | Lowe | Sunday 18:00 ET | `weekly_reports`, `data_quality_flags` (via import) |

If a row in this table stops being written, Data health must show it stale
within one period. Staleness thresholds: outreach events, content placements
and social metrics — no update in 7 days = degrading flag; scorecard metric
source stale = blocking flag and that metric renders UNAVAILABLE with the
reason, not zero. The DM sync is stale when no import carrying
outreach events has arrived in 7 days; seller_outreach is then UNAVAILABLE.
Every panel on Supply shows the time of the last DM sync.

---

## 11. Lowe's write path (build exactly this, nothing broader)

Lowe's Supabase access is read-only. Give Lowe one authenticated admin
endpoint (or an admin paste-import screen) accepting a single JSON payload,
validating it server-side, and inserting only into: `weekly_reports`,
`agent_goals` (status forced to `proposed`), `data_quality_flags`,
`founder_decisions` (only when the payload marks the decision as Obinna's,
with his words in `context`), and `outreach_events` with the prospect upsert
below. Reject any other table or field. Every import writes an `import_log`
row.

`report`, `proposed_goals`, `data_quality_flags` and `outreach_events` are each
optional, so Lowe can send an outreach-only import between Sunday reports.

**Outreach events.** Each item: `handle`, `event_type`, `occurred_at`,
`source`, optional `note`, optional `needs_review`. Lowe may send only
`sent`, `follow_up_sent`, `replied`, `interested`, `not_interested`; the
server rejects every other type. The server lowercases and strips the handle,
upserts the prospect by handle if missing (`source = dm_detected`, no
decision), inserts the event idempotently on `(agent_contact_id, event_type,
occurred_at)`, then lets the trigger set stage and dates. Lowe cannot set
stage, lane or any other prospect field. Timestamps with an offset are stored
as UTC. A first `sent` for a prospect that has a seed `sent` on the same ET
date becomes a correction (section 4.2). The response reports inserted,
skipped and rejected counts.

**Everything else.** Idempotent on `(report_number)` and `(period_start,
metric_key)` for proposed goals: re-import updates the proposed row, never an
approved one, never a published report.

Payload shape Lowe will send:

```json
{
  "report": {
    "report_number": 1,
    "period_start": "2026-12-14",
    "period_end": "2026-12-20",
    "generated_at": "2026-12-20T18:00:00-05:00",
    "cutoff_at": "2026-12-20T17:30:00-05:00",
    "executive_summary": "…",
    "body_markdown": "…",
    "scorecard": [{"metric_key": "index_cards", "target": 30, "actual": 31,
                   "attainment_pct": 103, "variance": 1, "status": "ACHIEVED"}],
    "funnel": {"contacted": null, "responded": null},
    "findings": [{"label": "observation", "confidence": "high",
                  "finding": "…", "evidence": "…", "implication": "…",
                  "action": "…"}],
    "bottleneck_code": "A",
    "priorities": {"biggest_win": "…", "biggest_bottleneck": "…",
                   "double_down": "…", "change": "…",
                   "actions": ["…", "…", "…"]},
    "decisions_requested": ["…"],
    "missing_metrics": ["seller_outreach"],
    "sources": ["supabase:studies", "instagram_native", "tuck_summary"]
  },
  "outreach_events": [
    {"handle": "3amdenim", "event_type": "sent",
     "occurred_at": "2026-12-15T11:02:41-05:00", "source": "instagram_dm",
     "note": "matched how-it-works link"},
    {"handle": "grocerycopenhagen", "event_type": "replied",
     "occurred_at": "2026-12-16T09:14:05-05:00", "source": "instagram_dm",
     "needs_review": true, "note": "reply unclear on interest"}
  ],
  "proposed_goals": [
    {"period_start": "2026-12-21", "period_end": "2026-12-27",
     "metric_key": "seller_outreach", "owner_agent": "questlove",
     "target": 50, "unit": "prospects", "rationale": "…"}
  ],
  "data_quality_flags": [
    {"source": "instagram_messages_sync", "metric_keys": ["seller_outreach"],
     "severity": "blocking", "description": "…", "practical_fix": "…"}
  ]
}
```

Nulls in the payload are meaningful (unavailable) and must be stored as null.

---

## 12. Acceptance tests

1. With only seed data, Overview shows Index 54 total / 7 new on 2026-12-14,
   suppliers 0, applications 0, live inventory 0, orders 0, GMV $0 — and the
   dummy toggle reveals 5/5/29/29.
2. Scorecard for 2026-12-14→20 shows targets 50/30/5/5/1. seller_outreach
   shows `0`, a real zero, because the seeded sends predate the period and the
   DM sync is fresh. A first `sent` event for @3amdenim dated in the period
   makes it 1 and writes exactly one event. With no import in 7 days it shows
   UNAVAILABLE, not 0.
3. A prospect messaged three times (sent + 2 follow-ups) counts once as
   contacted; follow-ups show as activity only.
4. One content item placed on Instagram + TikTok counts as 1 unique post,
   2 placements; scheduled placements count in neither published number.
5. A social metric the platform did not return renders `—`; a returned 0
   renders `0`.
6. Approving proposed goals creates next period's approved rows; proposed
   rows never appear on the Scorecard screen.
7. Importing the same Lowe payload twice creates one report, one set of
   proposed goals and one set of outreach events; the second import reports
   them all as skipped.
8. No buyer name, email, address, tracking number or invite code appears in
   any dashboard response.
9. Trends shows only periods with real data; dummy rows never appear in any
   week.
10. Every number on Overview clicks through to its underlying rows, with
    period and cutoff visible.
11. The board opens on the seed state: Undecided 2, Draft ready 5, Contacted
    8, every later column 0. @arcoa.design and @ethansemporium_ are red and
    sorted to the top of Contacted.
12. Every handle on every card links to `https://www.instagram.com/<handle>/`
    in a new tab; clicking the card body opens the drawer instead.
13. Importing a `sent` event for @3amdenim moves its card Draft ready →
    Contacted with the payload timestamp; importing the same payload again
    changes nothing.
14. A `replied` event moves the card to Replied and resets days in stage. A
    later `follow_up_sent` leaves it in Replied and updates last touch.
15. Column conversion uses cumulative events: after test 13, Contacted shows
    9 and the Replied conversion computes from 9. A previous stage of 0 shows
    `—`.
16. An import event for an unknown handle creates the prospect once, with
    `source = dm_detected` and no decision. A payload that tries to set
    stage, or sends a site event type, is rejected.
17. Dummy suppliers, applications, products and orders never move a card.
18. No DM message text is stored or displayed anywhere in admin.

---

## 13. Build order

1. `is_dummy` flags + exclusion everywhere (this alone fixes every current
   number).
2. `agent_goals` + Scorecard + seed goals.
3. `agent_contacts` extensions + `outreach_events` + `import_log` + the
   import endpoint's outreach-events path + Supply board + seed pipeline.
4. `content_items` / `content_placements` / `social_metrics` + Content
   screen + seed baseline and scheduled posts.
5. Index and Shop screens (read-only over existing tables).
6. Agents screen, Overview, Trends.
7. `weekly_reports` + the report, goals and flags paths of the import
   endpoint + Reports and Next week screens.
8. Data health + staleness flags.

Do not build: Metricool anything, website analytics, new agents, automated
outreach sending or DM sending by Lowe, DM message storage, automated
publishing changes, or target auto-increases.
