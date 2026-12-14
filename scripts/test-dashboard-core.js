/* Run: node scripts/test-dashboard-core.js
   Checks the dashboard arithmetic against the acceptance tests in
   admin-dashboard-spec.md. No database needed. */
const assert = require("assert");
const C = require("../dashboard-core.js");

let passed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log("ok   ", name); }
  catch (e) { console.error("FAIL ", name, "\n     ", e.message); process.exitCode = 1; }
}
const at = (ymd, hm = "12:00") => C.etMidnight(ymd).getTime() + (Number(hm.split(":")[0]) * 60 + Number(hm.split(":")[1])) * 60000;
const iso = ms => new Date(ms).toISOString();

/* ---- New York weeks ---- */
t("week of Mon 2026-12-14 runs to Sun 12-20, midnight to midnight ET", () => {
  const p = C.weekFor(new Date(at("2026-12-16")));
  assert.equal(p.startYmd, "2026-12-14");
  assert.equal(p.endYmd, "2026-12-20");
  assert.equal(p.start.toISOString(), "2026-12-14T05:00:00.000Z");
  assert.equal(p.end.toISOString(), "2026-12-21T05:00:00.000Z");
});
t("Sunday 23:59 ET is still the same week; Monday 00:00 starts the next", () => {
  const p = C.weekFor(new Date(at("2026-12-20", "23:59")));
  assert.equal(p.startYmd, "2026-12-14");
  assert.equal(C.weekFor(new Date(at("2026-12-21", "00:00"))).startYmd, "2026-12-21");
});
t("a week across the March clock change still ends at Monday midnight ET", () => {
  const p = C.periodFromStart("2027-03-08");
  assert.equal(C.etParts(p.start).h, 0);
  assert.equal(C.etParts(p.end).h, 0);
  assert.equal(C.etParts(p.end).d, 15);
});
t("weekdays elapsed: Mon 1, Wed 3, weekend 5", () => {
  const p = C.periodFromStart("2026-12-14");
  assert.equal(C.weekdaysElapsed(p, new Date(at("2026-12-14", "10:30"))), 1);
  assert.equal(C.weekdaysElapsed(p, new Date(at("2026-12-16"))), 3);
  assert.equal(C.weekdaysElapsed(p, new Date(at("2026-12-20"))), 5);
});

/* ---- Status and pace ---- */
t("status thresholds: 100 achieved, 80 near, below, null unavailable", () => {
  assert.equal(C.status(30, 30), "ACHIEVED");
  assert.equal(C.status(24, 30), "NEAR TARGET");
  assert.equal(C.status(23, 30), "BELOW TARGET");
  assert.equal(C.status(null, 30), "UNAVAILABLE");
  assert.equal(C.status(0, 30), "BELOW TARGET");
  assert.equal(C.attainment(null, 30), null);
});
t("pace compares with target pro-rated by weekdays and is not a status", () => {
  assert.equal(C.pace(7, 30, 1, true).state, "on pace");
  assert.equal(C.pace(0, 5, 1, true).state, "behind pace");
  assert.equal(C.pace(0, 1, 1, false), null);
});

/* ---- Pipeline ---- */
const P = C.periodFromStart("2026-12-14");
const NOW = new Date(at("2026-12-14", "10:30")).getTime();
const mk = (id, handle, stage, since) => ({ id, handle, stage, stage_changed_at: iso(at(since)), created_at: iso(at(since)) });
const ev = (id, c, type, day, extra = {}) => ({ id, agent_contact_id: c, event_type: type, occurred_at: iso(at(day)), ...extra });

// The seeded pipeline: 2 undecided, 5 draft ready, 8 contacted.
const contacts = [
  mk("u1", "siawaseinterior", "undecided", "2026-12-14"), mk("u2", "lukesnyc", "undecided", "2026-12-14"),
  ...["thriftshopbychua", "3amdenim", "abublunt", "grievance_lab", "soourceph"].map((h, i) => mk("d" + i, h, "draft_ready", "2026-12-12")),
  mk("c0", "arcoa.design", "contacted", "2026-11-19"), mk("c1", "ethansemporium_", "contacted", "2026-11-19"),
  ...["grocerycopenhagen", "gr10k", "aategois", "hooman.log", "postarchiveproduct", "outoffstore_th"].map((h, i) => mk("c" + (i + 2), h, "contacted", "2026-12-09"))
];
const events = [
  ...contacts.slice(0, 2).map((c, i) => ev("e-u" + i, c.id, "discovered", "2026-12-14")),
  ...contacts.slice(2, 7).flatMap((c, i) => [ev("e-d" + i, c.id, "discovered", "2026-12-12"), ev("e-dr" + i, c.id, "draft_ready", "2026-12-12")]),
  ...contacts.slice(7).flatMap((c, i) => [ev("e-c" + i, c.id, "discovered", "2026-12-09"), ev("e-s" + i, c.id, "sent", i < 2 ? "2026-11-19" : "2026-12-09")])
];

t("board opens on the seed: undecided 2, draft ready 5, contacted 8, rest 0", () => {
  const cols = C.columnStats(contacts, events);
  assert.deepEqual(cols.map(c => c.count), [2, 5, 8, 0, 0, 0, 0, 0, 0, 0]);
});
t("contacted 8 and replied 0 is a real 0%; later columns with a 0 before show a dash", () => {
  const cols = C.columnStats(contacts, events);
  const by = Object.fromEntries(cols.map(c => [c.stage, c]));
  assert.equal(by.replied.conversion, 0);
  assert.equal(by.interested.conversion, null);   // previous column ever = 0: dash, never 0 or NaN
  assert.equal(by.contacted.conversion, Math.round((8 / 13) * 100));
});
t("seeded sends predate the week: scorecard counts 0, not the 8", () => {
  const log = [{ imported_at: iso(at("2026-12-14", "09:00")) }];
  const a = C.actuals(P, { contacts, events, importLog: log, studies: [] }, NOW);
  assert.equal(a.seller_outreach.value, 0);
});
t("no DM sync, or one older than 7 days: UNAVAILABLE, never 0", () => {
  assert.equal(C.actuals(P, { contacts, events, importLog: [], studies: [] }, NOW).seller_outreach.value, null);
  const old = [{ imported_at: iso(at("2026-12-01")) }];
  assert.equal(C.actuals(P, { contacts, events, importLog: old, studies: [] }, NOW).seller_outreach.value, null);
});
t("a first send in the week counts once; follow-ups never count", () => {
  const log = [{ imported_at: iso(at("2026-12-14", "09:00")) }];
  const more = [...events,
    ev("n1", "d1", "sent", "2026-12-14"), ev("n2", "d1", "follow_up_sent", "2026-12-16"), ev("n3", "d1", "follow_up_sent", "2026-12-17")];
  const a = C.actuals(P, { contacts, events: more, importLog: log, studies: [] }, NOW);
  assert.equal(a.seller_outreach.value, 1);
  assert.deepEqual(a.seller_outreach.rows, ["@3amdenim"]);
});
t("a seed send corrected by the exact DM time counts once, at the exact time", () => {
  const seed = ev("seed1", "c0", "sent", "2026-11-19");
  const fix = { id: "fix1", agent_contact_id: "c0", event_type: "sent", occurred_at: iso(at("2026-11-19", "16:41")), correction_of: "seed1" };
  const list = C.activeEvents([seed, fix]);
  assert.deepEqual(list.map(e => e.id), ["fix1"]);
});
t("column conversion uses ever-reached, so a card that moved on still counts", () => {
  const more = [...events, ev("r1", "c2", "replied", "2026-12-15")];
  const moved = contacts.map(c => c.id === "c2" ? { ...c, stage: "replied" } : c);
  const by = Object.fromEntries(C.columnStats(moved, more).map(c => [c.stage, c]));
  assert.equal(by.contacted.count, 7);
  assert.equal(by.contacted.ever, 8);
  assert.equal(by.replied.conversion, Math.round((1 / 8) * 100));
});
t("staleness: 25 days contacted is red, 5 days is neutral, 8 days amber", () => {
  assert.equal(C.staleness(contacts.find(c => c.id === "c0"), NOW), "red");
  assert.equal(C.staleness(contacts.find(c => c.id === "c2"), NOW), "");
  assert.equal(C.staleness({ ...contacts[9], stage_changed_at: iso(at("2026-12-06")) }, NOW), "amber");
  assert.equal(C.staleness({ ...contacts[2], stage_changed_at: iso(at("2026-12-10")) }, NOW), "amber");
});
t("a passed follow-up date is red in any stage", () => {
  assert.equal(C.staleness({ ...contacts[2], next_follow_up: "2026-12-10" }, NOW), "red");
});
t("an unclassified reply needs review until someone classifies it", () => {
  const list = [ev("a", "x", "replied", "2026-12-15", { needs_review: true })];
  assert.equal(C.needsReview(list), true);
  assert.equal(C.needsReview([...list, ev("b", "x", "interested", "2026-12-16")]), false);
});

/* ---- Money: dummy rows never count ---- */
const orders = [
  { status: "paid", price_cents: 20000, commission_cents: 4000, paid_at: iso(at("2026-12-15")), is_dummy: true },
  { status: "paid", price_cents: 30000, commission_cents: 6000, paid_at: iso(at("2026-12-16")), is_dummy: false },
  { status: "paid", price_cents: 10000, commission_cents: 2000, paid_at: iso(at("2026-12-17")), is_dummy: false, refunded_at: iso(at("2026-12-18")) }
];
t("dummy orders never count; refunds come off GMV and commission", () => {
  const m = C.money(orders, P);
  assert.equal(m.paidCount, 2);
  assert.equal(m.grossCents, 40000);
  assert.equal(m.gmvCents, 30000);
  assert.equal(m.commissionCents, 6000);
  assert.equal(m.aovCents, 20000);
});
t("no paid orders: AOV is null, GMV is a real 0", () => {
  const m = C.money([], P);
  assert.equal(m.gmvCents, 0);
  assert.equal(m.aovCents, null);
});
t("live inventory excludes dummy, hidden, sold-out and unaccepted pieces", () => {
  const base = { state: "accepted", is_available: true, is_hidden: false, quantity: 1, price_cents: 5000, is_dummy: false };
  const inv = C.liveInventory([base, { ...base, is_dummy: true }, { ...base, is_hidden: true }, { ...base, quantity: 0 }, { ...base, state: "submitted" }]);
  assert.equal(inv.count, 1);
  assert.equal(inv.valueCents, 5000);
});

/* ---- Content and reports ---- */
t("scheduled placements count in neither published number", () => {
  const items = [{ id: "i1", title: "3amdenim carousel" }];
  const placements = [
    { content_item_id: "i1", status: "published_verified", published_at: iso(at("2026-12-15")) },
    { content_item_id: "i1", status: "published_verified", published_at: iso(at("2026-12-15")) },
    { content_item_id: "i1", status: "scheduled", scheduled_for: iso(at("2026-12-16")) }
  ];
  const a = C.actuals(P, { items, placements, studies: [] }, NOW);
  assert.equal(a.published_posts.value, 1);
  assert.equal(a.published_posts.placements, 2);
});
t("weekly report: a real 0 when none exists; 1 when it does", () => {
  assert.equal(C.actuals(P, { reports: [], studies: [] }, NOW).weekly_report.value, 0);
  assert.equal(C.actuals(P, { reports: [{ period_start: "2026-12-14", report_number: 1 }], studies: [] }, NOW).weekly_report.value, 1);
});
t("a source that could not be read is UNAVAILABLE, not 0", () => {
  const a = C.actuals(P, { studies: null, items: null, placements: null, reports: null, events: null, contacts: null }, NOW);
  C.METRIC_ORDER.forEach(k => assert.equal(a[k].value, null, k));
});
t("Index cards counts entries created in the week", () => {
  const studies = [{ id: "a", created_at: iso(at("2026-12-14")) }, { id: "b", created_at: iso(at("2026-12-10")) }];
  assert.equal(C.actuals(P, { studies }, NOW).index_cards.value, 1);
});

console.log(`\n${passed} passed${process.exitCode ? ", some failed" : ", 0 failed"}`);
