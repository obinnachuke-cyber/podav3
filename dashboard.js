/* ============================================================
   dashboard.js — the admin Dashboard.

   Four screens, first slice of admin-dashboard-spec.md:
     Overview     the five-minute screen
     Scorecard    each approved weekly goal against its computed actual
     Supply       the seller pipeline board
     Data health  which sources are fresh and which numbers they block

   Nothing here is typed in. Every number is computed by dashboard-core.js
   from the source tables (migrations/20261215_dashboard.sql). Dummy rows are
   left out unless the debug toggle is on. No buyer details are ever read.

   Loaded after dashboard-core.js and before admin.js. It uses the admin.js
   globals adminMain and escapeHTML only when a function runs.
   ============================================================ */
(function () {
  "use strict";

  const C = () => window.PodaDashCore;
  const D = () => window.PodaDB;
  const db = () => D().getClient();
  const esc = v => escapeHTML(v);

  const SITE = "https://podapodapoda.co";
  const DAY_MS = 86400000;
  const TABS = [
    { key: "overview", label: "Overview" },
    { key: "scorecard", label: "Scorecard" },
    { key: "supply", label: "Supply" },
    { key: "health", label: "Data health" }
  ];
  const LANES = { closet: "closet", vintage: "vintage", store: "store", brand: "brand", other: "other" };
  const EVENT_LABEL = {
    discovered: "Found", decision_contact: "Decided: contact", decision_index: "Decided: Index only",
    decision_reference: "Decided: reference", decision_pass: "Decided: pass", draft_ready: "Draft ready",
    sent: "First message sent", follow_up_sent: "Follow-up sent", replied: "Replied", interested: "Interested",
    not_interested: "Not interested", application_received: "Applied", onboarded: "Onboarded",
    product_submitted: "Submitted a product", product_accepted: "Product accepted", product_live: "Product live",
    product_sold: "Product sold", paid_out: "Paid out", closed: "Closed"
  };

  const S = {
    tab: "overview", bound: false, notice: null,
    period: null,                 // the week shown on Scorecard
    showDummy: false,
    data: null, loadedAt: null,
    f: { q: "", lane: "", stale: "", sort: "days", view: "board" },
    drawer: null, sideOpen: null, panel: null   // panel: "add" | "import" | null
  };

  /* ============================================================
     Small helpers
     ============================================================ */
  const missingTable = e => !!e && (e.code === "42P01" || e.code === "PGRST205" || /schema cache|does not exist/i.test(e.message || ""));

  const etDate = (iso, withTime) => {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "—";
    return new Date(t).toLocaleString("en-US", {
      timeZone: C().TZ, month: "short", day: "numeric",
      ...(withTime ? { hour: "numeric", minute: "2-digit" } : {})
    });
  };
  const etStamp = d => d.toLocaleString("en-US", { timeZone: C().TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
  const money = cents => `$${((Number(cents) || 0) / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const num = v => (v === null || v === undefined ? "—" : String(v));
  const pctText = v => (v === null || v === undefined ? "—" : v + "%");

  const igUrl = h => `https://www.instagram.com/${encodeURIComponent(h)}/`;

  function cleanHandle(v) {
    let h = String(v || "").trim();
    h = h.replace(/^(https?:\/\/)?(www\.)?instagram\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "");
    return /^[A-Za-z0-9._]{1,30}$/.test(h) ? h.toLowerCase() : "";
  }

  async function copyText(value) {
    try { await navigator.clipboard.writeText(value); return true; }
    catch (e) { window.prompt("Copy this text:", value); return false; }
  }

  /* ============================================================
     Data. Each read returns null on failure so one broken source
     makes its own numbers unavailable and nothing else.
     ============================================================ */
  async function read(query) {
    try {
      const r = await query;
      if (r.error) throw r.error;
      return r.data || [];
    } catch (e) { console.warn("Dashboard read failed:", e && e.message); return null; }
  }

  async function load() {
    const c = db();
    const probe = await c.from("agent_goals").select("id").limit(1);
    if (probe.error) throw probe.error;

    const [goals, contacts, events, importLog, studies, items, placements, reports, orders, products, applications, suppliers] = await Promise.all([
      read(c.from("agent_goals").select("*").order("period_start", { ascending: false }).limit(500)),
      read(c.from("agent_contacts").select("id,handle,name,lane,stage,decision,decision_at,source,index_study_id,index_url,why,note,pass_reason,draft,last_touch_at,next_follow_up,discovered_at,draft_ready_at,contacted_at,replied_at,interested_at,stage_changed_at,followers_count,country,us_presence,application_id,supplier_id,created_at").limit(5000)),
      read(c.from("outreach_events").select("*").order("occurred_at", { ascending: true }).limit(20000)),
      read(c.from("import_log").select("*").order("imported_at", { ascending: false }).limit(50)),
      read(c.from("studies").select("id,created_at,data").limit(5000)),
      read(c.from("content_items").select("id,title,format,package_ready_at,status").limit(5000)),
      read(c.from("content_placements").select("id,content_item_id,platform,status,published_at,scheduled_for,live_url").limit(10000)),
      read(c.from("weekly_reports").select("id,report_number,period_start,period_end,generated_at,executive_summary,priorities").order("report_number", { ascending: false }).limit(200)),
      // No buyer details: only the columns the arithmetic needs.
      read(c.from("orders").select("id,status,price_cents,commission_cents,paid_at,refunded_at,created_at,shipped_at,is_dummy").limit(5000)),
      read(c.from("products").select("id,state,is_available,is_hidden,quantity,price_cents,is_dummy").limit(10000)),
      read(c.from("seller_applications").select("id,status,created_at,is_dummy").limit(5000)),
      read(c.from("suppliers").select("id,status,created_at,is_dummy").limit(5000))
    ]);
    // Index folders live in the studies table but are not entries: leave them out of every count.
    const entryRows = Array.isArray(studies) ? studies.filter(r => !(r.data && r.data.kind === "folder")) : studies;
    S.data = { goals, contacts, events, importLog, studies: entryRows, items, placements, reports, orders, products, applications, suppliers };
    S.loadedAt = new Date();
  }

  // Dummy rows are left out. The debug toggle puts them back for checking.
  const live = rows => (rows ? (S.showDummy ? rows.map(r => ({ ...r, is_dummy: false })) : rows) : rows);
  const dummyCount = rows => (rows || []).filter(r => r.is_dummy).length;

  const studyOf = c => (S.data.studies || []).find(s => s.id === c.index_study_id);
  function indexLink(c) {
    const s = studyOf(c);
    const slug = s && s.data && s.data.slug;
    if (slug && s.data.status === "published") return `${SITE}/index/${slug}`;
    return c.index_url || "";
  }

  function computed() {
    const d = S.data, core = C(), now = Date.now();
    const period = core.weekFor(new Date(now));
    const shown = S.period || period;
    const act = core.actuals(shown, {
      studies: d.studies, contacts: d.contacts, events: d.events, importLog: d.importLog,
      items: d.items, placements: d.placements, reports: d.reports
    }, now);
    return { now, current: period, shown, act };
  }

  /* ============================================================
     Shared pieces
     ============================================================ */
  const PILL = { ACHIEVED: "p-grn", "NEAR TARGET": "p-amb", "BELOW TARGET": "p-red", UNAVAILABLE: "p-grey" };

  function noticeHTML() {
    if (!S.notice) return "";
    return `<p class="rel-note" style="color:${S.notice.bad ? "#b4382c" : "inherit"};margin:0 0 14px;" role="status">${esc(S.notice.msg)}</p>`;
  }

  function sourceLine(text, cx) {
    return `<p class="dash-source">${esc(text)} · ${esc(cx.shown.startYmd)} to ${esc(cx.shown.endYmd)} ET · data as of ${esc(etStamp(S.loadedAt))}</p>`;
  }

  function periodHead(cx, label) {
    const days = C().weekdaysElapsed(cx.shown, cx.now);
    return `
      <div class="dash-head">
        <div>
          <span class="dash-eyebrow">${esc(label)}</span>
          <h2 class="dash-h">${esc(fmtDay(cx.shown.startYmd))} – ${esc(fmtDay(cx.shown.endYmd))}</h2>
        </div>
        <div class="dash-eyebrow dash-head__r">Eastern time · ${cx.shown.startYmd === cx.current.startYmd ? `weekday ${days} of 5 · ` : ""}data as of ${esc(etStamp(S.loadedAt))}</div>
      </div>`;
  }
  const fmtDay = ymd => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });

  function tile(goal, cx) {
    const meta = C().METRICS[goal.metric_key] || { label: goal.metric_key, weekday: false };
    const a = cx.act[goal.metric_key] || { value: null, reason: "No source for this metric yet.", rows: [] };
    const st = C().status(a.value, goal.target);
    const pct = C().attainment(a.value, goal.target);
    const days = C().weekdaysElapsed(cx.shown, cx.now);
    const pace = cx.shown.startYmd === cx.current.startYmd ? C().pace(a.value, goal.target, days, meta.weekday) : null;
    const rows = a.rows || [];
    return `
      <article class="dash-tile">
        <span class="dash-eyebrow">${esc(meta.label)} · ${esc(goal.owner_agent)}</span>
        <div class="dash-big">${esc(num(a.value))} <small>/ ${esc(goal.target)}</small></div>
        <div class="dash-bar"><i style="width:${Math.min(100, pct || 0)}%"></i></div>
        <span class="dash-pill ${PILL[st]}">${esc(st)}</span>${pace ? ` <span class="dash-pace">${esc(pace.state)}</span>` : ""}
        ${a.value === null && a.reason ? `<p class="dash-reason">${esc(a.reason)}</p>` : ""}
        ${a.placements !== undefined ? `<p class="dash-reason">${esc(a.placements)} placements</p>` : ""}
        ${rows.length ? `<details class="dash-rows"><summary>${rows.length} row${rows.length === 1 ? "" : "s"} counted</summary><ul>${rows.slice(0, 60).map(r => `<li>${esc(r)}</li>`).join("")}</ul></details>` : ""}
      </article>`;
  }

  /* ============================================================
     Overview
     ============================================================ */
  function viewOverview() {
    const d = S.data, core = C(), cx = computed();
    const goals = (d.goals || []).filter(g => g.status === "approved" && g.period_start === cx.shown.startYmd)
      .sort((a, b) => core.METRIC_ORDER.indexOf(a.metric_key) - core.METRIC_ORDER.indexOf(b.metric_key));
    const contacts = d.contacts || [], events = d.events || [];

    const cols = core.columnStats(contacts, events);
    const firstIn = core.firstReachedIn(contacts, events, cx.shown);
    const funnelStages = ["contacted", "replied", "interested", "applied", "onboarded", "submitted", "live", "sold"];
    const funnel = funnelStages.map(s => {
      const i = core.STAGES.indexOf(s);
      return `<div><span class="dash-eyebrow">${esc(core.STAGE_LABEL[s])}</span><b>${cols[i].ever}</b><small>${firstIn[i]} this week</small></div>`;
    }).join("");

    const orders = live(d.orders), products = live(d.products), apps = live(d.applications);
    const m = orders ? core.money(orders, cx.shown) : null;
    const inv = products ? core.liveInventory(products) : null;
    const studies = d.studies;
    const newIdx = studies ? studies.filter(s => core.inPeriod(s.created_at, cx.shown)).length : null;

    const today = core.todayYmd(new Date(cx.now));
    const by = core.groupByContact(core.activeEvents(events));
    const review = contacts.filter(c => core.needsReview(by.get(c.id))).length;
    const followUps = contacts.filter(c => ["contacted", "replied"].includes(c.stage) && c.next_follow_up && c.next_follow_up <= today).length;
    const health = healthRows();
    const queue = [
      ["Drafts ready to send", cols[1].count, "supply"],
      ["Prospects waiting for your decision", cols[0].count, "supply"],
      ["Replies Lowe could not classify", review, "supply"],
      ["Follow-ups due", followUps, "supply"],
      ["Applications to review", apps ? apps.filter(a => a.status === "new").length : null, ""],
      ["Products to review", products ? products.filter(p => p.state === "submitted").length : null, ""],
      ["Goals for next week to approve", (d.goals || []).filter(g => g.status === "proposed").length, "scorecard"],
      ["Missing data", health.filter(h => h.status === "blocking" || h.status === "degrading").length, "health"]
    ].map(([label, n, to]) => `
      <li>${to ? `<button type="button" class="dash-link" data-dash="goto" data-to="${to}">${esc(label)}</button>` : `<span>${esc(label)}</span>`}
        <span class="dash-n${n ? " dash-n--on" : ""}">${esc(num(n))}</span></li>`).join("");

    const latest = (d.reports || [])[0];
    const pr = latest && latest.priorities;
    const verdict = latest
      ? `<div class="dash-card-box"><span class="dash-eyebrow">Report ${esc(latest.report_number)} · ${esc(latest.period_start)} to ${esc(latest.period_end)}</span>
          ${pr ? `<ul class="dash-verdict"><li><b>Biggest win</b> ${esc(pr.biggest_win)}</li><li><b>Biggest bottleneck</b> ${esc(pr.biggest_bottleneck)}</li><li><b>Double down</b> ${esc(pr.double_down)}</li><li><b>Change</b> ${esc(pr.change)}</li></ul>
          ${(pr.actions || []).length ? `<ol class="dash-actions">${pr.actions.map(a => `<li>${esc(a)}</li>`).join("")}</ol>` : ""}` : `<p class="rel-note">${esc(latest.executive_summary || "")}</p>`}</div>`
      : `<div class="dash-empty">No report yet. Lowe's first one is due Sunday at 6 PM ET: the biggest win, the biggest bottleneck, what to double down on, what to change, and three actions for the week.</div>`;

    const dummyTotals = dummyCount(d.orders) + dummyCount(d.products) + dummyCount(d.applications) + dummyCount(d.suppliers);
    const strip = (label, value, note) => `<div><span class="dash-eyebrow">${esc(label)}</span><b>${value}</b>${note ? `<small>${esc(note)}</small>` : ""}</div>`;

    return `
      ${periodHead(cx, "Overview · this week")}
      ${goals.length ? `<div class="dash-tiles">${goals.map(g => tile(g, cx)).join("")}</div>`
        : `<div class="dash-empty">No approved goals for this week. Approve next week's goals on the Scorecard.</div>`}
      ${sourceLine("Source: approved goals, computed from the records", cx)}

      <h3 class="dash-eyebrow dash-sec">Seller pipeline</h3>
      <div class="dash-funnel">${funnel}</div>
      ${sourceLine("Source: prospects and outreach events; counts are prospects who ever reached each stage", cx)}

      <div class="dash-two">
        <div>
          <h3 class="dash-eyebrow dash-sec">Shop</h3>
          <div class="dash-card-box"><div class="dash-strip">
            ${strip("Live pieces", inv ? inv.count : "—", inv ? money(inv.valueCents) + " at retail" : "")}
            ${strip("Orders paid", m ? m.paidCount : "—")}
            ${strip("Sales (GMV)", m ? money(m.gmvCents) : "—")}
            ${strip("poda revenue", m ? money(m.commissionCents) : "—", "commission only")}
            ${strip("Avg order", m && m.aovCents !== null ? money(m.aovCents) : "—")}
          </div></div>
          ${sourceLine(`Source: orders and products, test data excluded${dummyTotals && !S.showDummy ? ` · ${dummyTotals} dummy records hidden` : ""}`, cx)}

          <h3 class="dash-eyebrow dash-sec">Index</h3>
          <div class="dash-card-box"><div class="dash-strip">
            ${strip("Entries", studies ? studies.length : "—")}
            ${strip("New this week", num(newIdx))}
          </div></div>

          <h3 class="dash-eyebrow dash-sec">Audience</h3>
          <div class="dash-card-box"><div class="dash-strip">
            ${strip("Followers", "—")}${strip("Views", "—")}${strip("Interactions", "—")}${strip("Link taps", "—")}
          </div><p class="dash-reason">No social numbers recorded yet. They show here once Tuck's post records and platform analytics are added. Missing is shown as a dash, never zero.</p></div>
        </div>
        <div>
          <h3 class="dash-eyebrow dash-sec">Needs you</h3>
          <div class="dash-card-box"><ul class="dash-queue">${queue}</ul></div>
          <h3 class="dash-eyebrow dash-sec">Lowe's verdict</h3>
          ${verdict}
        </div>
      </div>

      <label class="dash-debug"><input type="checkbox" data-dash="dummy" ${S.showDummy ? "checked" : ""} /> Show dummy records <span>for debugging only</span></label>`;
  }

  /* ============================================================
     Scorecard
     ============================================================ */
  function viewScorecard() {
    const d = S.data, core = C(), cx = computed();
    const goals = (d.goals || []).filter(g => g.status === "approved" && g.period_start === cx.shown.startYmd)
      .sort((a, b) => core.METRIC_ORDER.indexOf(a.metric_key) - core.METRIC_ORDER.indexOf(b.metric_key));
    const days = core.weekdaysElapsed(cx.shown, cx.now);
    const isNow = cx.shown.startYmd === cx.current.startYmd;

    const rows = goals.map(g => {
      const meta = core.METRICS[g.metric_key] || { label: g.metric_key, weekday: false };
      const a = cx.act[g.metric_key] || { value: null, reason: "No source for this metric yet.", rows: [] };
      const st = core.status(a.value, g.target);
      const pct = core.attainment(a.value, g.target);
      const variance = a.value === null ? null : a.value - g.target;
      const pace = isNow ? core.pace(a.value, g.target, days, meta.weekday) : null;
      return `
        <tr>
          <td class="cell-strong">${esc(meta.label)}</td>
          <td>${esc(g.owner_agent)}</td>
          <td class="cell-mono">${esc(g.target)}</td>
          <td class="cell-mono">${esc(num(a.value))}</td>
          <td class="cell-mono">${esc(pctText(pct))}</td>
          <td class="cell-mono">${variance === null ? "—" : (variance > 0 ? "+" : "") + variance}</td>
          <td><span class="dash-pill ${PILL[st]}">${esc(st)}</span>${a.value === null && a.reason ? `<div class="dash-reason">${esc(a.reason)}</div>` : ""}</td>
          <td>${pace ? esc(pace.state) : "—"}</td>
          <td>${(a.rows || []).length ? `<details class="dash-rows"><summary>${a.rows.length} rows</summary><ul>${a.rows.slice(0, 80).map(r => `<li>${esc(r)}</li>`).join("")}</ul></details>` : "—"}</td>
        </tr>`;
    }).join("");

    const proposed = (d.goals || []).filter(g => g.status === "proposed");
    const proposedHTML = proposed.length ? `
      <h3 class="dash-eyebrow dash-sec">Proposed for approval</h3>
      <p class="rel-note">Lowe proposes. Nothing here counts as a commitment until you approve it.</p>
      <div class="table-wrap"><table class="admin-table"><thead><tr><th>Week</th><th>Metric</th><th>Owner</th><th>Target</th><th>Why</th><th></th></tr></thead><tbody>
        ${proposed.map(g => `<tr><td class="cell-mono">${esc(g.period_start)}</td><td>${esc((core.METRICS[g.metric_key] || {}).label || g.metric_key)}</td><td>${esc(g.owner_agent)}</td><td class="cell-mono">${esc(g.target)}</td><td>${esc(g.rationale || "")}</td>
          <td><button type="button" class="btn" data-dash="goal" data-id="${esc(g.id)}" data-to="approved">Approve</button> <button type="button" class="btn" data-dash="goal" data-id="${esc(g.id)}" data-to="rejected">Reject</button></td></tr>`).join("")}
      </tbody></table></div>` : "";

    return `
      ${periodHead(cx, "Scorecard")}
      <div class="rel-actions" style="margin:6px 0 16px;">
        <button type="button" class="btn" data-dash="week" data-n="-1">← Earlier week</button>
        <button type="button" class="btn" data-dash="week" data-n="0">This week</button>
        <button type="button" class="btn" data-dash="week" data-n="1">Later week →</button>
      </div>
      ${goals.length ? `<div class="table-wrap"><table class="admin-table">
        <thead><tr><th>Metric</th><th>Owner</th><th>Target</th><th>Actual</th><th>Attained</th><th>Variance</th><th>Status</th><th>Pace</th><th>Evidence</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
        : `<div class="dash-empty">No approved goals for this week.</div>`}
      <p class="rel-note">Actual is computed, never typed. A dash means the source is missing or stale, and it is not the same as zero. Pace compares with the target pro-rated by weekdays and is a hint, not a status. Status: Achieved 100% and over, Near target 80 to 99%, Below target under 80%.</p>
      ${sourceLine("Source: approved goals against the records", cx)}
      ${proposedHTML}`;
  }

  /* ============================================================
     Supply: the seller pipeline board
     ============================================================ */
  function prospects() {
    const core = C(), d = S.data, now = Date.now();
    const by = core.groupByContact(core.activeEvents(d.events || []));
    const f = S.f;
    let list = (d.contacts || []).map(c => {
      const evs = by.get(c.id) || [];
      return {
        c, evs,
        days: core.daysInStage(c, now),
        stale: core.staleness(c, now),
        review: core.needsReview(evs),
        touch: core.lastTouch(evs)
      };
    });
    const q = f.q.trim().toLowerCase().replace(/^@/, "");
    if (q) list = list.filter(p => (p.c.handle || "").toLowerCase().includes(q) || (p.c.name || "").toLowerCase().includes(q));
    if (f.lane) list = list.filter(p => p.c.lane === f.lane);
    if (f.stale === "amber") list = list.filter(p => p.stale === "amber");
    if (f.stale === "red") list = list.filter(p => p.stale === "red");
    if (f.stale === "any") list = list.filter(p => p.stale);
    const key = f.sort === "touch"
      ? p => (p.touch ? Date.parse(p.touch.at) : 0)
      : p => -(p.days === null ? 0 : p.days);
    list.sort((a, b) => key(a) - key(b));
    return list;
  }

  function cardHTML(p, now) {
    const c = p.c, core = C();
    const idx = indexLink(c);
    const stageName = core.STAGE_LABEL[c.stage] || c.stage;
    const meta = [c.followers_count ? `${Number(c.followers_count).toLocaleString("en-US")} followers` : "", c.country || "", c.us_presence ? "US presence" : ""].filter(Boolean).join(" · ");
    return `
      <article class="dash-card${p.stale ? " dash-card--" + p.stale : ""}" data-dash-card="${esc(c.id)}" tabindex="0" role="button" aria-label="Open @${esc(c.handle)}">
        <a class="dash-card__handle" href="${esc(igUrl(c.handle))}" target="_blank" rel="noopener">@${esc(c.handle)}</a>
        <div class="dash-card__row"><span class="dash-lane">${esc(LANES[c.lane] || "other")}</span>
          <span class="dash-card__days">${p.days === null ? "—" : p.days + "d"} in ${esc(stageName)}</span></div>
        <div class="dash-card__line">${p.touch ? `Last touch ${esc(etDate(p.touch.at))}: ${esc(p.touch.label)}` : "No message yet"}</div>
        <div class="dash-card__next">${esc(core.nextAction(c, now, p.review))}${p.review ? ` <span class="dash-flag">needs review</span>` : ""}</div>
        ${idx ? `<a class="dash-card__index" href="${esc(idx)}" target="_blank" rel="noopener">Index</a>` : ""}
        ${meta ? `<div class="dash-card__meta">${esc(meta)}</div>` : ""}
      </article>`;
  }

  function viewSupply() {
    const core = C(), d = S.data, now = Date.now();
    const list = prospects();
    const cols = core.columnStats(d.contacts || [], d.events || []);
    const side = core.sideCounts(d.contacts || []);
    const f = S.f;

    const toolbar = `
      <div class="dash-toolbar">
        <input type="search" placeholder="Search handle" value="${esc(f.q)}" data-dash-f="q" aria-label="Search handle" />
        <select data-dash-f="lane" aria-label="Lane"><option value="">All lanes</option>${Object.keys(LANES).map(l => `<option value="${l}"${f.lane === l ? " selected" : ""}>${l}</option>`).join("")}</select>
        <select data-dash-f="stale" aria-label="Staleness">${[["", "All"], ["any", "Amber and red"], ["amber", "Amber"], ["red", "Red"]].map(([v, l]) => `<option value="${v}"${f.stale === v ? " selected" : ""}>${l}</option>`).join("")}</select>
        <select data-dash-f="sort" aria-label="Sort"><option value="days"${f.sort === "days" ? " selected" : ""}>Longest in stage first</option><option value="touch"${f.sort === "touch" ? " selected" : ""}>Oldest touch first</option></select>
        <select data-dash-f="view" aria-label="View"><option value="board"${f.view === "board" ? " selected" : ""}>Board</option><option value="table"${f.view === "table" ? " selected" : ""}>Table</option></select>
        <button type="button" class="btn" data-dash="panel" data-to="add">+ Add prospect</button>
        <button type="button" class="btn" data-dash="panel" data-to="import">Import Lowe's events</button>
      </div>`;

    const sideRow = ["passed", "reference", "closed"].map(k => `<button type="button" class="dash-link" data-dash="side" data-to="${k}">${esc(core.STAGE_LABEL[k])} ${side[k]}</button>`).join(" · ");
    const sideList = S.sideOpen ? `<ul class="dash-sidelist">${(d.contacts || []).filter(c => c.stage === S.sideOpen).map(c =>
      `<li><a href="${esc(igUrl(c.handle))}" target="_blank" rel="noopener">@${esc(c.handle)}</a> <span>${esc(c.pass_reason || c.note || "")}</span></li>`).join("") || "<li>None</li>"}</ul>` : "";

    let body;
    if (f.view === "table") {
      body = `<div class="table-wrap"><table class="admin-table"><thead><tr><th>Handle</th><th>Lane</th><th>Stage</th><th>In stage</th><th>Last touch</th><th>Next action</th></tr></thead><tbody>
        ${list.map(p => `<tr data-dash-card="${esc(p.c.id)}" style="cursor:pointer"><td class="cell-strong"><a href="${esc(igUrl(p.c.handle))}" target="_blank" rel="noopener">@${esc(p.c.handle)}</a></td><td>${esc(p.c.lane)}</td><td>${esc(core.STAGE_LABEL[p.c.stage] || p.c.stage)}</td><td class="cell-mono">${p.days === null ? "—" : p.days + "d"}</td><td>${p.touch ? esc(etDate(p.touch.at) + ": " + p.touch.label) : "—"}</td><td>${esc(core.nextAction(p.c, now, p.review))}</td></tr>`).join("")}
      </tbody></table></div>`;
    } else {
      body = `<div class="dash-board">${cols.map(col => {
        const cards = list.filter(p => p.c.stage === col.stage);
        return `<section class="dash-col" aria-label="${esc(col.label)}">
          <header class="dash-col__h"><b>${esc(col.label)}</b><span class="dash-col__n">${col.count}</span>
            <small>${col.conversion === null ? "—" : col.conversion + "% of " + esc(core.STAGE_LABEL[core.STAGES[core.STAGES.indexOf(col.stage) - 1]] || "")}</small></header>
          <div class="dash-col__b">${cards.map(p => cardHTML(p, now)).join("") || `<p class="dash-col__empty">None</p>`}</div>
        </section>`;
      }).join("")}</div>`;
    }

    return `
      <div class="dash-head"><div><span class="dash-eyebrow">Supply</span><h2 class="dash-h">Seller pipeline</h2></div>
        <div class="dash-eyebrow dash-head__r">${esc(lastSyncText())}</div></div>
      ${panelHTML()}
      ${toolbar}
      <p class="dash-side">${sideRow}</p>${sideList}
      ${body}
      <p class="rel-note">Cards move on their own: Lowe's Instagram DM events move a prospect to Contacted and Replied, and site events will move them on. Conversion under a column is the share of prospects who ever reached the column before it. ${S.data.contacts && S.data.contacts.some(c => c.source === "seed") ? "Seeded prospects carry the date of their first message and no exact time until Lowe's first import." : ""}</p>
      ${drawerHTML()}`;
  }

  function lastSyncText() {
    const last = (S.data.importLog || [])[0];
    return last ? `Last Instagram DM sync ${etStamp(new Date(last.imported_at))}` : "No Instagram DM sync yet";
  }

  function panelHTML() {
    if (S.panel === "add") return `
      <div class="dash-panel"><b>Add a prospect</b>
        <div class="dash-form">
          <label>Instagram handle<input id="dashAddHandle" placeholder="@handle or profile link" /></label>
          <label>Lane<select id="dashAddLane">${Object.keys(LANES).map(l => `<option value="${l}">${l}</option>`).join("")}</select></label>
          <label class="dash-wide">Why they fit<input id="dashAddWhy" /></label>
        </div>
        <div class="rel-actions"><button type="button" class="btn btn--primary" data-dash="add">Add</button><button type="button" class="btn" data-dash="panel" data-to="">Cancel</button></div></div>`;
    if (S.panel === "import") return `
      <div class="dash-panel"><b>Import Lowe's detected events</b>
        <p class="rel-note">Paste Lowe's JSON. Only <code>outreach_events</code> are read here: sent, follow_up_sent, replied, interested, not_interested. Re-importing never double-counts, and message text is never stored.</p>
        <textarea id="dashImportIn" rows="6" placeholder='{"outreach_events":[{"handle":"3amdenim","event_type":"sent","occurred_at":"2026-12-15T11:02:41-05:00","source":"instagram_dm","note":"matched how-it-works link"}]}'></textarea>
        <div class="rel-actions"><button type="button" class="btn btn--primary" data-dash="import">Import</button><button type="button" class="btn" data-dash="panel" data-to="">Cancel</button></div></div>`;
    return "";
  }

  /* ---------- Drawer ---------- */
  function drawerHTML() {
    if (!S.drawer) return "";
    const core = C(), d = S.data;
    const c = (d.contacts || []).find(x => x.id === S.drawer);
    if (!c) return "";
    const evs = core.activeEvents(d.events || []).filter(e => e.agent_contact_id === c.id)
      .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
    const by = core.groupByContact(core.activeEvents(d.events || []));
    const review = core.needsReview(by.get(c.id));
    const idx = indexLink(c);
    const published = (d.studies || []).filter(s => s.data && s.data.slug && s.data.status === "published")
      .sort((a, b) => String(b.data.date || "").localeCompare(String(a.data.date || "")));
    const app = c.application_id ? (d.applications || []).find(a => a.id === c.application_id) : null;
    const prods = c.supplier_id ? (d.products || []).filter(p => p.supplier_id === c.supplier_id) : [];
    const msg = (n, label, value) => `
      <div class="dash-msg"><span class="dash-eyebrow">${n}. ${esc(label)}</span><pre>${esc(value || "—")}</pre>
        ${value ? `<button type="button" class="btn" data-dash="copy" data-text="${esc(value)}">Copy</button>` : ""}</div>`;

    return `
      <div class="dash-scrim" data-dash="close"></div>
      <aside class="dash-drawer" role="dialog" aria-label="@${esc(c.handle)}">
        <div class="dash-drawer__top">
          <a class="dash-drawer__handle" href="${esc(igUrl(c.handle))}" target="_blank" rel="noopener">@${esc(c.handle)} ↗</a>
          <button type="button" class="btn" data-dash="close">Close</button>
        </div>
        <p class="rel-note">${esc(core.STAGE_LABEL[c.stage] || c.stage)} · ${esc(c.lane)} · ${esc(core.nextAction(c, Date.now(), review) || "")}${c.why ? " · " + esc(c.why) : ""}${c.note ? " · " + esc(c.note) : ""}</p>

        ${c.stage === "undecided" ? `
          <div class="dash-block"><b>Decide</b><div class="rel-actions">
            <button type="button" class="btn btn--primary" data-dash="decide" data-id="${esc(c.id)}" data-to="contact">Contact</button>
            <button type="button" class="btn" data-dash="decide" data-id="${esc(c.id)}" data-to="index">Index only</button>
            <button type="button" class="btn" data-dash="decide" data-id="${esc(c.id)}" data-to="reference">Reference</button>
            <button type="button" class="btn" data-dash="decide" data-id="${esc(c.id)}" data-to="pass">Pass</button></div></div>` : ""}

        ${review ? `<div class="dash-block"><b>This reply is unclear</b><div class="rel-actions">
            <button type="button" class="btn" data-dash="classify" data-id="${esc(c.id)}" data-to="interested">Interested</button>
            <button type="button" class="btn" data-dash="classify" data-id="${esc(c.id)}" data-to="not_interested">Not interested</button></div></div>` : ""}

        <div class="dash-block"><b>Sending format</b>
          ${msg(1, "Index entry link", idx)}
          ${msg(2, "DM text, no links", c.draft)}
          ${msg(3, "How it works", SITE + "/how-it-works")}
          <label class="dash-field">Draft DM<textarea id="dashDraft" rows="4">${esc(c.draft || "")}</textarea></label>
          <div class="rel-actions">
            <button type="button" class="btn" data-dash="save-draft" data-id="${esc(c.id)}">Save draft</button>
            ${c.stage === "undecided" && c.decision === "contact" ? `<button type="button" class="btn btn--primary" data-dash="draft-ready" data-id="${esc(c.id)}">Draft is ready</button>` : ""}
          </div>
        </div>

        <div class="dash-block"><b>Details</b>
          <div class="dash-form">
            <label>Lane<select id="dashLane">${Object.keys(LANES).map(l => `<option value="${l}"${c.lane === l ? " selected" : ""}>${l}</option>`).join("")}</select></label>
            <label>Followers<input id="dashFollowers" type="number" min="0" value="${esc(c.followers_count == null ? "" : c.followers_count)}" /></label>
            <label>Country<input id="dashCountry" value="${esc(c.country || "")}" /></label>
            <label>Next follow-up<input id="dashFollow" type="date" value="${esc(c.next_follow_up || "")}" /></label>
            <label class="dash-wide">Index entry<select id="dashStudy"><option value="">None</option>${published.map(s => `<option value="${esc(s.id)}"${c.index_study_id === s.id ? " selected" : ""}>${esc(s.data.title || s.id)}</option>`).join("")}</select></label>
          </div>
          <div class="rel-actions"><button type="button" class="btn" data-dash="save-details" data-id="${esc(c.id)}">Save details</button></div>
        </div>

        <div class="dash-block"><b>Linked records</b>
          <p class="rel-note">Application: ${app ? esc(app.status) : "none linked"}. Supplier: ${c.supplier_id ? "linked" : "none linked"}.${prods.length ? " Products: " + ["submitted", "accepted", "declined"].map(s => prods.filter(p => p.state === s).length + " " + s).join(", ") + "." : ""}</p>
        </div>

        <div class="dash-block"><b>Timeline</b>
          <ul class="dash-timeline">${evs.map(e => `<li><span class="cell-mono">${esc(etDate(e.occurred_at, true))}</span> ${esc(EVENT_LABEL[e.event_type] || e.event_type)}
            <small>${esc(e.source)}${e.note ? " · " + esc(e.note) : ""}${e.needs_review ? " · needs review" : ""}</small></li>`).join("") || "<li>No events yet.</li>"}</ul>
          <div class="rel-actions">
            <button type="button" class="btn" data-dash="log" data-id="${esc(c.id)}" data-to="sent">Log a first message sent outside Instagram</button>
            <button type="button" class="btn" data-dash="log" data-id="${esc(c.id)}" data-to="replied">Log a reply</button>
          </div>
          <p class="rel-note">Fallback only, for email or a personal account. Instagram messages are detected by Lowe, so do not log those by hand.</p>
        </div>
      </aside>`;
  }

  /* ============================================================
     Data health
     ============================================================ */
  function healthRows() {
    const d = S.data, now = Date.now();
    const rows = [];
    const ago = iso => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? Math.floor((now - t) / DAY_MS) : null; };

    const biz = [d.orders, d.products, d.applications, d.suppliers];
    rows.push({
      source: "Supabase business tables", status: biz.every(Boolean) ? "ok" : "blocking",
      detail: biz.every(Boolean)
        ? `${(d.orders || []).length - dummyCount(d.orders)} real orders, ${(d.products || []).length - dummyCount(d.products)} real products. Hidden as dummy: ${dummyCount(d.suppliers)} suppliers, ${dummyCount(d.applications)} applications, ${dummyCount(d.products)} products, ${dummyCount(d.orders)} orders.`
        : "One of orders, products, applications or suppliers could not be read.",
      blocks: "Shop and money numbers", fix: "Run migrations/20261215_dashboard.sql, then reload."
    });

    const lastEvent = (d.events || []).filter(e => e.source !== "seed").map(e => e.occurred_at).sort().pop();
    rows.push({
      source: "Outreach events", status: !d.events ? "blocking" : "ok",
      detail: !d.events ? "Could not be read." : `${d.events.length} events. Latest real one: ${lastEvent ? etDate(lastEvent, true) : "none yet"}.`,
      blocks: "Seller pipeline board, funnel", fix: "Run the migration."
    });

    const log = (d.importLog || [])[0];
    const age = log ? ago(log.imported_at) : null;
    rows.push({
      source: "Instagram DM sync (Lowe)",
      status: !log ? "blocking" : age > 7 ? "blocking" : age > 2 ? "degrading" : "ok",
      detail: !log ? "No import yet." : `Last import ${etStamp(new Date(log.imported_at))}, ${age} day${age === 1 ? "" : "s"} ago.`,
      blocks: "Seller outreach goal, replies, interest", fix: "Paste Lowe's outreach_events on the Supply screen. A daily import keeps this fresh."
    });

    rows.push({
      source: "Content records", status: !d.items || !d.placements ? "blocking" : (d.items.length ? "ok" : "info"),
      detail: !d.items ? "Could not be read." : `${d.items.length} items, ${(d.placements || []).length} placements.${d.items.length ? "" : " Nothing recorded yet, so packages and posts show a real zero."}`,
      blocks: "Content packages, posts published", fix: "Screens to record packages and placements come in the next slice."
    });
    rows.push({
      source: "Social metrics", status: "degrading", detail: "Not built yet. No follower, view or interaction numbers are stored.",
      blocks: "Audience strip", fix: "Add the social metrics table and Tuck's weekly summary in the next slice."
    });
    rows.push({
      source: "Weekly reports", status: !d.reports ? "blocking" : (d.reports.length ? "ok" : "info"),
      detail: !d.reports ? "Could not be read." : `${d.reports.length} reports.${d.reports.length ? "" : " The first is due Sunday at 6 PM ET."}`,
      blocks: "Weekly report goal, Lowe's verdict", fix: "The report import path comes in the next slice."
    });
    return rows;
  }

  function viewHealth() {
    const cx = computed();
    const rows = healthRows();
    const pill = { ok: "p-grn", info: "p-grey", degrading: "p-amb", blocking: "p-red" };
    return `
      ${periodHead(cx, "Data health")}
      <div class="table-wrap"><table class="admin-table"><thead><tr><th>Source</th><th>Status</th><th>What we see</th><th>Blocks</th><th>Practical fix</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td class="cell-strong">${esc(r.source)}</td><td><span class="dash-pill ${pill[r.status]}">${esc(r.status)}</span></td><td>${esc(r.detail)}</td><td>${esc(r.blocks)}</td><td>${esc(r.status === "ok" ? "—" : r.fix)}</td></tr>`).join("")}
      </tbody></table></div>
      <p class="rel-note">Blocking means a goal shows unavailable. Degrading means a panel is partial. Info means nothing is wrong, the source is just empty. A source with no update in 7 days is flagged here within a week.</p>`;
  }

  /* ============================================================
     Rendering
     ============================================================ */
  const VIEWS = { overview: viewOverview, scorecard: viewScorecard, supply: viewSupply, health: viewHealth };

  function showTabs() {
    const el = document.getElementById("adminTabs");
    if (!el) return;
    el.hidden = false;
    el.innerHTML = TABS.map(t => `<button type="button" class="admin-nav__link${t.key === S.tab ? " active" : ""}" data-dash-tab="${t.key}">${esc(t.label)}</button>`).join("");
    el.onclick = e => { const b = e.target.closest("[data-dash-tab]"); if (b) render(b.dataset.dashTab); };
  }

  function redraw() {
    const main = adminMain;
    const board = main.querySelector(".dash-board");
    const keep = board ? board.scrollLeft : 0;
    const top = main.scrollTop;
    main.innerHTML = `<div class="dash">${noticeHTML()}${VIEWS[S.tab]()}</div>`;
    const nb = main.querySelector(".dash-board");
    if (nb) nb.scrollLeft = keep;
    main.scrollTop = top;
  }

  function say(msg, bad) { S.notice = { msg, bad: !!bad }; redraw(); }

  async function render(tab) {
    if (tab) { S.tab = tab; S.notice = null; S.drawer = null; S.panel = null; }
    bindOnce();
    showTabs();
    adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
    try {
      await load();
    } catch (e) {
      adminMain.innerHTML = missingTable(e)
        ? `<div class="dash"><div class="section-bar"><span class="section-bar__title">Database update needed</span></div>
           <p class="rel-note">The Dashboard needs new tables and columns. In Supabase, SQL editor, run <strong>migrations/20261215_dashboard.sql</strong> from the repository, then reload this page. It marks everything created up to the end of 2026-12-14 as dummy, adds the weekly goals and the seller pipeline, and deletes nothing. It is safe to run twice.</p></div>`
        : `<p class="admin-empty">Could not load: ${esc((e && e.message) || e)}</p>`;
      return;
    }
    redraw();
  }

  /* ============================================================
     Actions
     ============================================================ */
  async function insertEvent(contactId, type, extra) {
    const row = {
      agent_contact_id: contactId, event_type: type, occurred_at: new Date().toISOString(),
      recorded_by: "obinna", source: "manual", ...extra
    };
    const { error } = await db().from("outreach_events").insert(row);
    if (error) throw error;
  }

  async function reloadKeep(msg) {
    await load();
    S.notice = msg ? { msg, bad: false } : null;
    redraw();
  }

  const val = id => { const el = document.getElementById(id); return el ? el.value : ""; };

  async function onClick(e) {
    const card = e.target.closest("[data-dash-card]");
    if (card && !e.target.closest("a") && !e.target.closest("[data-dash]")) {
      S.drawer = card.dataset.dashCard; redraw();
      return;
    }
    const el = e.target.closest("[data-dash]");
    if (!el || !adminMain.contains(el)) return;
    const act = el.dataset.dash, id = el.dataset.id;
    try {
      switch (act) {
        case "goto": await render(el.dataset.to); break;
        case "week": {
          const cx = computed();
          const n = Number(el.dataset.n);
          S.period = n === 0 ? null : C().shiftWeek(cx.shown, n);
          redraw(); break;
        }
        case "dummy": S.showDummy = el.checked; redraw(); break;
        case "side": S.sideOpen = S.sideOpen === el.dataset.to ? null : el.dataset.to; redraw(); break;
        case "panel": S.panel = el.dataset.to || null; redraw(); break;
        case "close": S.drawer = null; redraw(); break;
        case "copy": say((await copyText(el.dataset.text)) ? "Copied." : "Copy the text from the box.", false); break;
        case "goal": {
          const approve = el.dataset.to === "approved";
          const patch = approve
            ? { status: "approved", approved_at: new Date().toISOString(), approved_by: "obinna", updated_at: new Date().toISOString() }
            : { status: "rejected", updated_at: new Date().toISOString() };
          const { error } = await db().from("agent_goals").update(patch).eq("id", id);
          if (error) throw error;
          await reloadKeep(approve ? "Goal approved." : "Goal rejected.");
          break;
        }
        case "decide": {
          const to = el.dataset.to;
          let note = null;
          if (to === "pass") {
            note = (window.prompt("Why pass? One line, kept for next time.") || "").trim();
            if (!note) break;
            await db().from("agent_contacts").update({ pass_reason: note }).eq("id", id);
          }
          await insertEvent(id, "decision_" + to, note ? { note } : {});
          S.drawer = to === "contact" ? id : null;
          await reloadKeep("Saved.");
          break;
        }
        case "classify": {
          const to = el.dataset.to;
          await insertEvent(id, to, { note: "classified by Obinna" });
          await reloadKeep("Saved.");
          break;
        }
        case "save-draft": {
          const { error } = await db().from("agent_contacts").update({ draft: val("dashDraft").trim() || null, updated_at: new Date().toISOString() }).eq("id", id);
          if (error) throw error;
          await reloadKeep("Draft saved.");
          break;
        }
        case "draft-ready": {
          const text = val("dashDraft").trim();
          if (!text) { say("Write the DM text first.", true); break; }
          await db().from("agent_contacts").update({ draft: text }).eq("id", id);
          await insertEvent(id, "draft_ready", {});
          await reloadKeep("Marked draft ready.");
          break;
        }
        case "save-details": {
          const patch = {
            lane: val("dashLane") || "other",
            followers_count: val("dashFollowers") === "" ? null : Math.max(0, parseInt(val("dashFollowers"), 10) || 0),
            country: val("dashCountry").trim() || null,
            next_follow_up: val("dashFollow") || null,
            index_study_id: val("dashStudy") || null,
            updated_at: new Date().toISOString()
          };
          const { error } = await db().from("agent_contacts").update(patch).eq("id", id);
          if (error) throw error;
          await reloadKeep("Details saved.");
          break;
        }
        case "log": {
          const type = el.dataset.to;
          if (!window.confirm(type === "sent"
            ? "Log a first message sent outside Instagram, now? Instagram messages are detected by Lowe."
            : "Log a reply received now?")) break;
          await insertEvent(id, type, { note: "logged by hand, outside Instagram" });
          await reloadKeep("Logged.");
          break;
        }
        case "add": {
          const handle = cleanHandle(val("dashAddHandle"));
          if (!handle) { say("Enter a valid Instagram handle.", true); break; }
          if ((S.data.contacts || []).some(c => (c.handle || "").toLowerCase() === handle)) { say("That handle is already on the board.", true); break; }
          const { data, error } = await db().from("agent_contacts").insert({
            handle, lane: val("dashAddLane") || "other", why: val("dashAddWhy").trim() || null, source: "manual", stage: "undecided"
          }).select("id").single();
          if (error) throw error;
          await insertEvent(data.id, "discovered", {});
          S.panel = null;
          await reloadKeep(`Added @${handle}.`);
          break;
        }
        case "import": {
          let payload;
          try { payload = JSON.parse(val("dashImportIn")); } catch (err) { say("That is not valid JSON.", true); break; }
          if (!payload || !Array.isArray(payload.outreach_events)) { say("No outreach_events list found in that JSON.", true); break; }
          const { data, error } = await db().rpc("import_outreach_events", { payload: { outreach_events: payload.outreach_events } });
          if (error) throw error;
          S.panel = null;
          await reloadKeep(`Imported ${data.inserted} new, ${data.skipped} already there, ${data.rejected} rejected.`);
          break;
        }
        default: break;
      }
    } catch (err) {
      console.error("Dashboard action failed:", err);
      say(err.message || "That did not work.", true);
    }
  }

  function onChange(e) {
    const f = e.target.dataset && e.target.dataset.dashF;
    if (f) { S.f[f] = e.target.value; redraw(); }
  }

  let typing = null;
  function onInput(e) {
    if (!(e.target.dataset && e.target.dataset.dashF === "q")) return;
    S.f.q = e.target.value;
    clearTimeout(typing);
    typing = setTimeout(() => {
      redraw();
      const box = adminMain.querySelector('[data-dash-f="q"]');
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }, 160);
  }

  function onKey(e) {
    if (e.key === "Escape" && S.drawer) { S.drawer = null; redraw(); return; }
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("[data-dash-card]") && !e.target.closest("a:focus")) {
      e.preventDefault(); S.drawer = e.target.dataset.dashCard; redraw();
    }
  }

  function bindOnce() {
    if (S.bound) return;
    S.bound = true;
    adminMain.addEventListener("click", e => { if (adminMain.querySelector(".dash")) onClick(e); });
    adminMain.addEventListener("change", e => { if (adminMain.querySelector(".dash")) onChange(e); });
    adminMain.addEventListener("input", e => { if (adminMain.querySelector(".dash")) onInput(e); });
    adminMain.addEventListener("keydown", e => { if (adminMain.querySelector(".dash")) onKey(e); });
  }

  window.PodaDashboard = { render, _t: { cleanHandle } };
})();
