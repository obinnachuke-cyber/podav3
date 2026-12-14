/* ============================================================
   dashboard-core.js — the arithmetic behind the admin Dashboard.

   Pure functions only: no page, no database. Everything the dashboard shows
   is computed here from source rows, so nobody types a weekly total.
   See admin-dashboard-spec.md for the definitions this follows.

   Rules this file enforces:
     * A period is Monday 00:00 to Sunday 23:59, America/New_York.
     * Missing is not zero: a metric with no source returns value null.
     * Dummy rows (is_dummy) never count.
     * A prospect counts once per stage, however many messages were sent.
   Works in the browser (window.PodaDashCore) and in Node for tests.
   ============================================================ */
(function (root) {
  "use strict";

  const TZ = "America/New_York";
  const DAY_MS = 86400000;

  /* ---------- New York time ---------- */
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "short"
  });

  function etParts(date) {
    const o = {};
    fmt.formatToParts(date).forEach(p => { o[p.type] = p.value; });
    return {
      y: +o.year, m: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second,
      wd: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(o.weekday)   // Monday = 0
    };
  }

  const pad = n => String(n).padStart(2, "0");
  const ymd = p => `${p.y}-${pad(p.m)}-${pad(p.d)}`;

  function addDaysYmd(s, n) {
    const [y, m, d] = s.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }

  // The instant when a New York calendar day starts. Tries both offsets so it
  // is right on either side of a daylight saving change.
  function etMidnight(s) {
    const [y, m, d] = s.split("-").map(Number);
    for (const off of [4, 5]) {
      const t = new Date(Date.UTC(y, m - 1, d, off));
      const p = etParts(t);
      if (p.y === y && p.m === m && p.d === d && p.h === 0) return t;
    }
    return new Date(Date.UTC(y, m - 1, d, 5));
  }

  // The Monday to Sunday week that holds `date`. end is exclusive.
  function weekFor(date) {
    const p = etParts(date);
    const startYmd = addDaysYmd(ymd(p), -p.wd);
    return periodFromStart(startYmd);
  }

  function periodFromStart(startYmd) {
    return {
      startYmd,
      endYmd: addDaysYmd(startYmd, 6),
      start: etMidnight(startYmd),
      end: etMidnight(addDaysYmd(startYmd, 7))
    };
  }

  const shiftWeek = (period, weeks) => periodFromStart(addDaysYmd(period.startYmd, weeks * 7));

  function inPeriod(iso, period) {
    const t = Date.parse(iso || "");
    return Number.isFinite(t) && t >= period.start.getTime() && t < period.end.getTime();
  }

  // Weekdays elapsed in the week, counting today: Mon 1 ... Fri 5, weekend 5.
  function weekdaysElapsed(period, now) {
    if (now < period.start) return 0;
    if (now >= period.end) return 5;
    return Math.min(5, etParts(now).wd + 1);
  }

  const todayYmd = now => ymd(etParts(now));

  /* ---------- Scorecard ---------- */
  const METRICS = {
    seller_outreach:  { label: "Seller outreach",  agent: "questlove", unit: "prospects", weekday: true },
    index_cards:      { label: "Index cards",      agent: "tracy",     unit: "cards",     weekday: true },
    content_packages: { label: "Content packages", agent: "magic",     unit: "packages",  weekday: true },
    published_posts:  { label: "Posts published",  agent: "tuck",      unit: "posts",     weekday: true },
    weekly_report:    { label: "Weekly report",    agent: "lowe",      unit: "report",    weekday: false }
  };
  const METRIC_ORDER = ["seller_outreach", "index_cards", "content_packages", "published_posts", "weekly_report"];

  function status(actual, target) {
    if (actual === null || actual === undefined) return "UNAVAILABLE";
    if (!(target > 0)) return "UNAVAILABLE";
    const pct = Math.round((actual / target) * 100);
    return pct >= 100 ? "ACHIEVED" : pct >= 80 ? "NEAR TARGET" : "BELOW TARGET";
  }

  const attainment = (actual, target) =>
    actual === null || actual === undefined || !(target > 0) ? null : Math.round((actual / target) * 100);

  // Pace is a mid-week hint, never a status: actual against target pro-rated by weekday.
  function pace(actual, target, days, weekday) {
    if (!weekday || actual === null || actual === undefined || !(target > 0) || days >= 5 || days <= 0) return null;
    const expected = (target * days) / 5;
    return { expected, state: actual >= expected ? "on pace" : "behind pace" };
  }

  /* ---------- Seller pipeline ---------- */
  const STAGES = ["undecided", "draft_ready", "contacted", "replied", "interested",
                  "applied", "onboarded", "submitted", "live", "sold"];
  const STAGE_LABEL = {
    undecided: "Undecided", draft_ready: "Draft ready", contacted: "Contacted", replied: "Replied",
    interested: "Interested", applied: "Applied", onboarded: "Onboarded", submitted: "Submitted",
    live: "Live", sold: "Sold", passed: "Passed", reference: "Reference", closed: "Closed"
  };
  // Which column an event takes a prospect to. Events not listed leave the column alone.
  const EVENT_RANK = {
    discovered: 0, draft_ready: 1, sent: 2, replied: 3, interested: 4,
    application_received: 5, onboarded: 6, product_submitted: 7, product_live: 8, product_sold: 9
  };

  // A correction replaces the row it points at: counts use the correcting row.
  function activeEvents(events) {
    const replaced = new Set(events.map(e => e.correction_of).filter(Boolean));
    return events.filter(e => !replaced.has(e.id));
  }

  function groupByContact(events) {
    const map = new Map();
    events.forEach(e => {
      if (!map.has(e.agent_contact_id)) map.set(e.agent_contact_id, []);
      map.get(e.agent_contact_id).push(e);
    });
    map.forEach(list => list.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at)));
    return map;
  }

  // Furthest column a prospect has ever reached. Reaching a later column counts
  // as having passed the earlier ones, so a seeded send needs no invented draft date.
  function reachedRank(list) {
    let r = 0;
    (list || []).forEach(e => { if (EVENT_RANK[e.event_type] > r) r = EVENT_RANK[e.event_type]; });
    return r;
  }

  // Column header numbers: cards now, prospects ever, conversion from the column before.
  function columnStats(contacts, events) {
    const by = groupByContact(activeEvents(events));
    const ranks = contacts.map(c => reachedRank(by.get(c.id)));
    const board = contacts.filter(c => STAGES.includes(c.stage));
    const everList = STAGES.map((_, i) => ranks.filter(r => r >= i).length);
    return STAGES.map((stage, i) => ({
      stage,
      label: STAGE_LABEL[stage],
      count: board.filter(c => c.stage === stage).length,
      ever: everList[i],
      conversion: i === 0 || everList[i - 1] === 0 ? null : Math.round((everList[i] / everList[i - 1]) * 100)
    }));
  }

  function sideCounts(contacts) {
    return {
      passed: contacts.filter(c => c.stage === "passed").length,
      reference: contacts.filter(c => c.stage === "reference").length,
      closed: contacts.filter(c => c.stage === "closed").length
    };
  }

  // Unique prospects that first reached each column inside a period.
  function firstReachedIn(contacts, events, period) {
    const by = groupByContact(activeEvents(events));
    const out = STAGES.map(() => 0);
    contacts.forEach(c => {
      const seen = new Set();
      (by.get(c.id) || []).forEach(e => {
        const r = EVENT_RANK[e.event_type];
        if (r === undefined || seen.has(r)) return;
        seen.add(r);
        if (inPeriod(e.occurred_at, period)) out[r] += 1;
      });
    });
    return out;
  }

  const daysBetween = (fromIso, now) => {
    const t = Date.parse(fromIso || "");
    return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY_MS)) : null;
  };

  const daysInStage = (c, now) => daysBetween(c.stage_changed_at || c.created_at, now);

  // Left-edge colour on a card: "red", "amber" or "".
  function staleness(c, now) {
    const today = todayYmd(new Date(now));
    if (c.next_follow_up && c.next_follow_up < today && STAGES.includes(c.stage)) return "red";
    const d = daysInStage(c, now);
    if (d === null) return "";
    if (c.stage === "contacted") return d >= 14 ? "red" : d >= 7 ? "amber" : "";
    if (c.stage === "draft_ready") return d >= 3 ? "amber" : "";
    if (c.stage === "replied") return !c.next_follow_up && d >= 3 ? "amber" : "";
    return "";
  }

  function nextAction(c, now, needsReview) {
    const d = daysInStage(c, now);
    switch (c.stage) {
      case "undecided": return c.decision === "contact" ? "write the draft" : "decide: contact or pass";
      case "draft_ready": return "send draft";
      case "contacted": return d !== null && d >= 7 ? "follow up" : "awaiting reply";
      case "replied": return needsReview ? "classify reply" : "decide next step";
      case "interested": return "wait for application";
      case "applied": return "review application";
      case "onboarded": return "wait for products";
      case "submitted": return "review products";
      case "live": return "watch for a sale";
      case "sold": return "pay out when due";
      default: return "";
    }
  }

  const TOUCH_LABEL = { sent: "sent", follow_up_sent: "follow-up", replied: "replied" };
  function lastTouch(list) {
    const touches = (list || []).filter(e => TOUCH_LABEL[e.event_type]);
    const e = touches[touches.length - 1];
    return e ? { at: e.occurred_at, label: TOUCH_LABEL[e.event_type] } : null;
  }

  // A reply Lowe could not classify, and nobody has since.
  function needsReview(list) {
    const arr = list || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].event_type === "interested" || arr[i].event_type === "not_interested") return false;
      if (arr[i].event_type === "replied" && arr[i].needs_review) return true;
    }
    return false;
  }

  /* ---------- Actuals for the scorecard ---------- */
  // Each returns { value, reason, rows }. value null means unavailable and says why.
  // data: { studies, contacts, events, importLog, items, placements, reports }.
  // A key that is null in data means that source could not be read.
  function actuals(period, data, now) {
    const out = {};
    const miss = (reason) => ({ value: null, reason, rows: [] });

    // Index cards: Index entries created in the period.
    if (!data.studies) out.index_cards = miss("Index entries could not be read.");
    else {
      const rows = data.studies.filter(s => inPeriod(s.created_at, period));
      out.index_cards = { value: rows.length, reason: "", rows: rows.map(s => (s.data && s.data.title) || s.id) };
    }

    // Seller outreach: first outbound DM per prospect, first outreach only.
    if (!data.events || !data.contacts) out.seller_outreach = miss("Outreach events could not be read.");
    else {
      const last = (data.importLog || []).map(r => Date.parse(r.imported_at)).filter(Number.isFinite).sort((a, b) => b - a)[0];
      const stale = last === undefined || now - last > 7 * DAY_MS;
      if (stale) {
        out.seller_outreach = miss(last === undefined
          ? "No Instagram DM sync yet. Import Lowe's events on the Supply screen."
          : "Last Instagram DM sync is more than 7 days old.");
      } else {
        const handle = new Map(data.contacts.map(c => [c.id, c.handle]));
        const by = groupByContact(activeEvents(data.events));
        const rows = [];
        by.forEach((list, id) => {
          const first = list.find(e => e.event_type === "sent");
          if (first && inPeriod(first.occurred_at, period)) rows.push("@" + (handle.get(id) || "unknown"));
        });
        out.seller_outreach = { value: rows.length, reason: "", rows };
      }
    }

    // Content packages: items whose package became ready in the period.
    if (!data.items) out.content_packages = miss("Content records could not be read.");
    else {
      const rows = data.items.filter(i => i.package_ready_at && inPeriod(i.package_ready_at, period));
      out.content_packages = { value: rows.length, reason: "", rows: rows.map(i => i.title) };
    }

    // Posts published: distinct items with a verified live placement published in the period.
    // Scheduled and unverified placements count in neither number.
    if (!data.placements || !data.items) out.published_posts = miss("Content records could not be read.");
    else {
      const ok = data.placements.filter(p => p.status === "published_verified" && p.published_at && inPeriod(p.published_at, period));
      const ids = new Set(ok.map(p => p.content_item_id));
      out.published_posts = {
        value: ids.size, reason: "", placements: ok.length,
        rows: [...ids].map(id => (data.items.find(i => i.id === id) || {}).title || id)
      };
    }

    // Weekly report: 1 if a report exists for the week. A real 0 when none does.
    if (!data.reports) out.weekly_report = miss("Reports could not be read.");
    else {
      const rows = data.reports.filter(r => r.period_start === period.startYmd);
      out.weekly_report = { value: rows.length ? 1 : 0, reason: "", rows: rows.map(r => "Report " + r.report_number) };
    }
    return out;
  }

  /* ---------- Shop and money ---------- */
  const real = rows => (rows || []).filter(r => !r.is_dummy);

  function liveInventory(products) {
    const live = real(products).filter(p => p.state === "accepted" && p.is_available && !p.is_hidden && p.quantity > 0);
    return {
      count: live.length,
      valueCents: live.reduce((s, p) => s + (Number(p.price_cents) || 0) * (Number(p.quantity) || 0), 0)
    };
  }

  // GMV, revenue and AOV for a period. Status changes are dated by paid_at and refunded_at.
  function money(orders, period) {
    const all = real(orders);
    const paid = all.filter(o => o.status === "paid" && o.paid_at && inPeriod(o.paid_at, period));
    const refunded = all.filter(o => o.refunded_at && inPeriod(o.refunded_at, period));
    const sum = (rows, k) => rows.reduce((s, o) => s + (Number(o[k]) || 0), 0);
    const gross = sum(paid, "price_cents");
    return {
      paidCount: paid.length,
      grossCents: gross,
      refundsCents: sum(refunded, "price_cents"),
      gmvCents: gross - sum(refunded, "price_cents"),
      commissionCents: sum(paid, "commission_cents") - sum(refunded, "commission_cents"),
      aovCents: paid.length ? Math.round(gross / paid.length) : null
    };
  }

  const api = {
    TZ, METRICS, METRIC_ORDER, STAGES, STAGE_LABEL, EVENT_RANK,
    etParts, etMidnight, addDaysYmd, weekFor, periodFromStart, shiftWeek, inPeriod, weekdaysElapsed, todayYmd,
    status, attainment, pace,
    activeEvents, groupByContact, reachedRank, columnStats, sideCounts, firstReachedIn,
    daysInStage, staleness, nextAction, lastTouch, needsReview,
    actuals, liveInventory, money, real
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PodaDashCore = api;
})(typeof window !== "undefined" ? window : globalThis);
