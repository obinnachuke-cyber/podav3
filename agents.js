/* ============================================================
   agents.js — the admin's Agents section.

   Five small tabs, one per area of the plan:
     Queue      what needs you today, from every area below
     Research   Index entries in, candidate suppliers out, you triage
     Supply     the supplier pipeline: message, follow up, intake
     Growth     the post queue and the audience numbers
     Reporting  the supplier funnel, orders and money

   The agents are Claude sessions. This file gives each one a brief to copy
   in, and a box to paste its JSON answer back into. The tables are
   agent_contacts and agent_posts (migrations/20261130_agents.sql); both
   answer only to the admin. Nothing here sends a message: you send, the
   agents draft and track.

   Loaded before admin.js. It touches admin.js globals (adminMain,
   escapeHTML, metricCard) only when a function runs.
   ============================================================ */
(function () {
  "use strict";

  const A = () => window.PodaMarketplace;
  const D = () => window.PodaDB;
  const esc = v => escapeHTML(v);
  const db = () => D().getClient();

  const DAY_MS = 86400000;
  const FOLLOW_UP_DAYS = 4;
  const DIRECTION_KEY = "poda_agents_direction";

  const LANES = { closet: "Private closet", vintage: "Vintage seller", store: "Store", brand: "Brand", other: "Other" };
  // The supplier line, in order. candidate, reference and passed sit outside it.
  const LINE = ["approved", "drafted", "contacted", "replied", "photos", "accepted", "listed", "sold", "paid", "second_batch"];
  const STAGE_LABEL = {
    candidate: "Candidate", reference: "Reference only", passed: "Passed", approved: "Approved",
    drafted: "Message ready", contacted: "Contacted", replied: "Replied", photos: "Photos in",
    accepted: "Accepted", listed: "Listed", sold: "Sold", paid: "Paid", second_batch: "Second batch"
  };
  const WAITING = ["contacted", "replied", "photos"];   // stages where a follow-up date matters
  const CHANNELS = {
    instagram_post: "Instagram post", instagram_story: "Instagram story", email: "Email", dm: "Direct message", other: "Other"
  };
  const POST_STATUS = { idea: "Idea", ready: "Ready for you", approved: "Approved", posted: "Posted", skipped: "Skipped" };
  const TABS = [
    { key: "queue", label: "Queue" },
    { key: "research", label: "Research" },
    { key: "supply", label: "Supply" },
    { key: "growth", label: "Growth" },
    { key: "reporting", label: "Reporting" }
  ];

  const S = {
    tab: "queue",
    bound: false,
    contacts: [], posts: [], studies: [], suppliers: [],
    orders: null, reviewCount: null, subs: [], clicks: null,
    notice: null
  };

  /* ============================================================
     Pure helpers (no page, no database): also exposed for tests
     ============================================================ */
  function cleanHandle(v) {
    let h = String(v || "").trim();
    h = h.replace(/^(https?:\/\/)?(www\.)?instagram\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "");
    return /^[A-Za-z0-9._]{1,30}$/.test(h) ? h : "";
  }

  function cleanEmail(v) {
    const e = String(v || "").trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : "";
  }

  // Text from a JSON field that may be a string, a list or missing.
  function text(v) {
    if (Array.isArray(v)) return v.map(text).filter(Boolean).join("\n");
    return String(v == null ? "" : v).trim();
  }

  // Claude's answer may come wrapped in a code fence or a sentence.
  // Take the first list in it.
  function parseLoose(raw) {
    const s = String(raw || "").trim();
    const a = s.indexOf("[");
    const b = s.lastIndexOf("]");
    if (a < 0 || b < a) throw new Error("No JSON list found. Paste the list Claude returned, starting with [.");
    let list;
    try { list = JSON.parse(s.slice(a, b + 1)); }
    catch (e) { throw new Error("That is not valid JSON. Ask Claude to return only the JSON list."); }
    if (!Array.isArray(list)) throw new Error("Expected a JSON list.");
    return list.filter(x => x && typeof x === "object");
  }

  function localYmd(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const today = () => localYmd(new Date());
  const inDays = n => localYmd(new Date(Date.now() + n * DAY_MS));
  const rank = stage => LINE.indexOf(stage);
  const money = cents => `$${((Number(cents) || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const since = (iso, days) => { const t = Date.parse(iso || ""); return Number.isFinite(t) && t >= Date.now() - days * DAY_MS; };

  // Cumulative counts: a supplier at "accepted" also counts as contacted and replied.
  function funnel(contacts) {
    const at = stage => contacts.filter(c => rank(c.stage) >= rank(stage)).length;
    const rows = [
      ["Found", contacts.length], ["Approved", at("approved")], ["Contacted", at("contacted")],
      ["Replied", at("replied")], ["Sent photos", at("photos")], ["Accepted", at("accepted")],
      ["Second batch", at("second_batch")]
    ];
    return rows.map(([label, n], i) => ({
      label, n, pct: i && rows[i - 1][1] ? Math.round((n / rows[i - 1][1]) * 100) : null
    }));
  }

  // The short default message: you are in the lookbook, start here.
  // Nothing about terms or prices: the onboarding page carries those.
  function buildMessage(c, links) {
    const hi = c.name ? `Hi ${c.name},` : "Hi,";
    const who = c.handle ? `@${c.handle}` : "you";
    return [
      hi,
      "",
      `${who} is now part of the poda lookbook: ${links.entry}`,
      "",
      `poda sells selected one of a kind pieces from a small group of closets and sellers. If you would consider selling through poda, start here: ${links.onboard}`
    ].join("\n");
  }

  function linkify(value) {
    return esc(value).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  }

  /* ============================================================
     Data
     ============================================================ */
  const isMissingTable = e => !!e && (e.code === "42P01" || e.code === "PGRST205" || /agent_(contacts|posts)|schema cache/i.test(e.message || ""));

  async function loadBase() {
    const c = db();
    const [contacts, posts, studies] = await Promise.all([
      c.from("agent_contacts").select("*").order("created_at", { ascending: false }).limit(5000),
      c.from("agent_posts").select("*").order("created_at", { ascending: false }).limit(2000),
      D().getStudies().catch(() => [])
    ]);
    if (contacts.error) throw contacts.error;
    if (posts.error) throw posts.error;
    S.contacts = contacts.data || [];
    S.posts = posts.data || [];
    S.studies = studies || [];
  }

  // Extra reads that only some tabs need. A failed read leaves its card out.
  async function loadExtras(tab) {
    if (tab === "queue" || tab === "reporting") S.orders = await A().getOrders().catch(() => null);
    if (tab === "queue") S.reviewCount = await A().getReviewQueue().then(r => r.length).catch(() => null);
    if (tab === "supply") S.suppliers = await A().getSuppliers().catch(() => []);
    if (tab === "growth") {
      S.subs = await D().getSubscribers().catch(() => []);
      S.clicks = await A().getIndexClicks().catch(() => null);
    }
  }

  async function updateContact(id, patch) {
    const row = { ...patch, updated_at: new Date().toISOString() };
    const { data, error } = await db().from("agent_contacts").update(row).eq("id", id).select().single();
    if (error) throw error;
    const i = S.contacts.findIndex(x => x.id === id);
    if (i >= 0) S.contacts[i] = data;
    return data;
  }

  async function updatePost(id, patch) {
    const row = { ...patch, updated_at: new Date().toISOString() };
    const { data, error } = await db().from("agent_posts").update(row).eq("id", id).select().single();
    if (error) throw error;
    const i = S.posts.findIndex(x => x.id === id);
    if (i >= 0) S.posts[i] = data;
    return data;
  }

  const entries = () => S.studies.filter(s => s.kind)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  const links = c => {
    const s = S.studies.find(x => x.id === c.index_study_id);
    const entry = s && s.slug && s.status === "published"
      ? `${location.origin}/index/${s.slug}`
      : `${location.origin}/lookbook.html`;
    return { entry, onboard: `${location.origin}/sell` };
  };

  function readDirection() {
    try { return localStorage.getItem(DIRECTION_KEY) || ""; } catch (e) { return ""; }
  }

  async function copyText(value) {
    try { await navigator.clipboard.writeText(value); return true; }
    catch (e) { window.prompt("Copy this text:", value); return false; }
  }

  /* ============================================================
     Briefs: the text you paste into Claude
     ============================================================ */
  function researchBrief() {
    const refs = entries().map(s => {
      const caps = (s.captions || []).filter(Boolean).slice(0, 6).join("; ");
      return `- ${s.title || "Untitled"} | ${s.instagram ? "@" + s.instagram : "no handle"} | ${s.kind}${caps ? " | captions: " + caps : ""}`;
    }).join("\n") || "- none yet";
    const have = S.contacts.filter(c => c.handle).map(c => "@" + c.handle).join(", ") || "none";
    const passes = S.contacts.filter(c => c.stage === "passed")
      .map(c => `- ${c.handle ? "@" + c.handle : c.name || "unnamed"}: ${c.pass_reason || "no reason given"}`)
      .slice(0, 40).join("\n") || "- none yet";
    return [
      "You are Research for poda, a curated online consignment store for menswear: minimal pieces, workwear and archive sportswear.",
      "",
      "Your job is to find Instagram accounts that could supply pieces to poda. A good supplier posts one of a kind clothing that fits the references below and shows regular stock.",
      "",
      "DIRECTION",
      readDirection() || "none written yet",
      "",
      "REFERENCES FROM THE PODA INDEX",
      refs,
      "",
      "ALREADY IN THE PIPELINE, DO NOT REPEAT",
      have,
      "",
      "PASSED, WITH THE REASON. APPLY THESE TO THIS BATCH",
      passes,
      "",
      "RULES",
      "- Find 30 candidates close to the references: tagged sellers, collaborators, shop links and accounts carrying comparable pieces.",
      "- Use public pages only. Do not invent handles, emails or prices. Leave a field empty when you do not know it.",
      "- Give one or two real posts or items as evidence for each candidate, and one sentence on how it connects to a reference.",
      "- Flag an account that is a strong reference but a weak supplier, for example when stock is too expensive or mostly sold.",
      "",
      "RETURN",
      "Only a JSON list, with no other text. Each item:",
      '{"handle":"","name":"","lane":"closet|vintage|store|brand|other","why":"","evidence":"","email":""}'
    ].join("\n");
  }

  function outreachBrief() {
    const todo = S.contacts.filter(c => c.stage === "approved" && !c.draft);
    if (!todo.length) return "";
    const list = todo.map(c => {
      const l = links(c);
      return [
        `- @${c.handle || "unknown"} | ${c.name || ""} | ${LANES[c.lane] || "Other"}`,
        `  why: ${c.why || "none"}`,
        `  evidence: ${(c.evidence || "none").replace(/\n/g, " ")}`,
        `  lookbook link: ${l.entry}`
      ].join("\n");
    }).join("\n");
    return [
      "You are Supply for poda, a curated online consignment store for menswear. Write one outreach message per account below.",
      "",
      "Each message:",
      "- is for an Instagram DM or an email, under 60 words, plain and warm, with no hype and no parentheses",
      "- tells them they are part of the poda lookbook and gives their lookbook link",
      "- mentions one real piece from their evidence",
      `- ends by pointing them to onboarding: ${links({}).onboard}`,
      "- says nothing about commission, prices or terms",
      "",
      "ACCOUNTS",
      list,
      "",
      "RETURN",
      "Only a JSON list, with no other text. Each item:",
      '{"handle":"","message":""}'
    ].join("\n");
  }

  async function growthBrief() {
    const products = (await A().getAllProducts().catch(() => []))
      .filter(p => p.state === "accepted" && p.is_available !== false && !p.is_hidden)
      .map(p => `- ${[p.brand, p.title].filter(Boolean).join(" ")}${p.price_cents ? ` | ${money(p.price_cents)}` : ""}${p.size ? ` | size ${p.size}` : ""}`)
      .join("\n") || "- no live pieces";
    const index = entries().filter(s => s.status === "published" && s.slug)
      .map(s => `- ${s.title}: ${location.origin}/index/${s.slug}`).join("\n") || "- none";
    const recent = S.posts.slice(0, 15)
      .map(p => `- ${p.title} | ${CHANNELS[p.channel] || p.channel} | ${POST_STATUS[p.status]}${p.result_note ? ` | result: ${p.result_note}` : ""}`)
      .join("\n") || "- none yet";
    return [
      "You are Growth for poda, a curated online consignment store for menswear. The founder makes the content: photos, video and writing. You pair it with listings, audiences and timing.",
      "",
      "LIVE PIECES",
      products,
      "",
      "SHOP",
      `${location.origin}/index.html?view=shop`,
      "",
      "LOOKBOOK ENTRIES",
      index,
      "",
      "RECENT POSTS AND RESULTS",
      recent,
      "",
      "TASK",
      "Propose up to 7 posts for the next two weeks. Each links to a live piece or a lookbook entry, names the audience it should reach and picks a day. Write the caption in a plain voice with no hype and no parentheses. Prefer what worked in the results above.",
      "",
      "RETURN",
      "Only a JSON list, with no other text. Each item:",
      '{"title":"","channel":"instagram_post|instagram_story|email|dm|other","caption":"","link":"","audience":"","scheduled_for":"YYYY-MM-DD"}'
    ].join("\n");
  }

  /* ============================================================
     Views. Each returns HTML for the body of its tab.
     ============================================================ */
  const field = (label, inner, full) =>
    `<div class="field${full ? " field--full" : ""}"><label>${esc(label)}</label>${inner}</div>`;

  const opt = (value, label, current) =>
    `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;

  function noticeHTML() {
    if (!S.notice) return "";
    return `<p class="rel-note" style="color:${S.notice.bad ? "#b3541e" : "var(--text-dim)"}">${esc(S.notice.msg)}</p>`;
  }

  function bar(label, title) {
    return `<div class="section-bar section-bar--admin"><span class="section-bar__label">${esc(label)}</span><span class="section-bar__title">${esc(title)}</span></div>`;
  }

  /* —— Queue —— */
  function viewQueue() {
    const c = S.contacts;
    const t = today();
    const triage = c.filter(x => x.stage === "candidate");
    const toSend = c.filter(x => x.stage === "approved" || x.stage === "drafted");
    const due = c.filter(x => WAITING.includes(x.stage) && x.next_follow_up && x.next_follow_up <= t);
    const answer = c.filter(x => x.stage === "replied" || x.stage === "photos");
    const posts = S.posts.filter(p => p.status === "ready");
    const unshipped = S.orders ? S.orders.filter(o => o.status === "paid" && !o.conflict && !o.shipped_at) : [];

    // [count, singular, plural, where Open goes]
    const items = [
      [triage.length, "candidate to triage", "candidates to triage", "tab:research"],
      [toSend.length, "message to send", "messages to send", "tab:supply"],
      [due.length, "follow-up due", "follow-ups due", "tab:supply"],
      [answer.length, "supplier waiting on you", "suppliers waiting on you", "tab:supply"],
      [S.reviewCount || 0, "piece awaiting review", "pieces awaiting review", "supply:review"],
      [posts.length, "post ready for approval", "posts ready for approval", "tab:growth"],
      [unshipped.length, "paid order not shipped", "paid orders not shipped", "supply:orders"]
    ].filter(i => i[0]).map(([n, one, many, go]) => ({ n, text: n === 1 ? one : many, go }));

    const named = [
      ...due.map(x => `@${x.handle || x.name}: follow up, last touched ${x.last_touch_at ? new Date(x.last_touch_at).toLocaleDateString() : "never"}`),
      ...toSend.map(x => `@${x.handle || x.name}: ${x.stage === "drafted" ? "message ready to send" : "needs a message"}`),
      ...answer.map(x => `@${x.handle || x.name}: ${x.stage === "photos" ? "sent photos, needs a yes or no" : "replied, needs your answer"}`)
    ].slice(0, 12);

    return `
      ${bar("Agents", "Queue")}
      <p class="rel-note">One place for what needs you. Each line opens the tab where you act on it.</p>
      <section class="metrics-grid metrics-grid--admin" style="margin:14px 0;">
        ${metricCard("Candidates", triage.length)}
        ${metricCard("To send", toSend.length)}
        ${metricCard("Follow-ups due", due.length)}
        ${metricCard("Waiting on you", answer.length)}
      </section>
      ${items.length ? items.map(i => `
        <div class="rel-row">
          <div class="rel-row__main"><p class="rel-row__title">${i.n} ${esc(i.text)}</p></div>
          <div class="rel-actions"><button type="button" class="btn" data-ag="goto" data-to="${i.go}">Open</button></div>
        </div>`).join("") : `<p class="admin-empty">Nothing needs you right now.</p>`}
      ${named.length ? `<section class="rel-block" style="margin-top:22px;">
        <div class="section-bar"><span class="section-bar__title">Next actions</span></div>
        <ul class="rel-check">${named.map(n => `<li>${esc(n)}</li>`).join("")}</ul></section>` : ""}`;
  }

  /* —— Research —— */
  function candidateRow(c) {
    return `
      <div class="rel-row" data-id="${esc(c.id)}">
        <div class="rel-row__main">
          <p class="rel-row__title">${c.handle ? `<a href="https://instagram.com/${encodeURIComponent(c.handle)}" target="_blank" rel="noopener">@${esc(c.handle)}</a>` : esc(c.name || "No handle")}
            ${c.name && c.handle ? `<span class="rel-row__meta"> ${esc(c.name)}</span>` : ""}</p>
          <p class="rel-row__meta">${esc(LANES[c.lane] || "Other")}${c.email ? ` · ${esc(c.email)}` : ""}</p>
          ${c.why ? `<p class="rel-row__meta">${esc(c.why)}</p>` : ""}
          ${c.evidence ? `<p class="rel-row__meta ag-pre">${linkify(c.evidence)}</p>` : ""}
        </div>
        <div class="rel-actions">
          <button type="button" class="btn btn--primary" data-ag="triage" data-id="${esc(c.id)}" data-to="approved">Contact</button>
          <button type="button" class="btn" data-ag="triage" data-id="${esc(c.id)}" data-to="reference">Reference only</button>
          <button type="button" class="btn" data-ag="triage" data-id="${esc(c.id)}" data-to="passed">Pass</button>
        </div>
      </div>`;
  }

  function viewResearch() {
    const ents = entries();
    const withIg = ents.filter(s => s.instagram).length;
    const cands = S.contacts.filter(c => c.stage === "candidate");
    const passed = S.contacts.filter(c => c.stage === "passed");
    const refs = S.contacts.filter(c => c.stage === "reference");
    return `
      ${bar("Agents", "Research")}
      <p class="rel-note">Research reads your Index: ${ents.length} entr${ents.length === 1 ? "y" : "ies"}, ${withIg} with an Instagram handle. Write the direction, copy the brief into Claude, paste the candidates back.</p>

      <section class="rel-block" style="margin-top:16px;">
        <div class="section-bar"><span class="section-bar__title">1. Direction</span></div>
        <div class="field field--full"><textarea id="agDirection" rows="3" placeholder="What are you looking for? For example: muted technical jackets, older workwear, archive sportswear. Not streetwear.">${esc(readDirection())}</textarea></div>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">2. Brief</span></div>
        <div class="rel-actions"><button type="button" class="btn btn--primary" data-ag="research-brief">Copy research brief</button></div>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">3. Candidates back from Claude</span></div>
        <div class="field field--full"><textarea id="agCandIn" rows="4" placeholder="Paste the JSON list here"></textarea></div>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn btn--primary" data-ag="research-import">Import candidates</button></div>
        <div class="field-grid" style="margin-top:14px;">
          ${field("Add one by hand: Instagram handle", `<input id="agAddHandle" placeholder="@handle" />`)}
          ${field("Lane", `<select id="agAddLane">${Object.entries(LANES).map(([k, v]) => opt(k, v, "other")).join("")}</select>`)}
          ${field("Why", `<input id="agAddWhy" placeholder="Why this account fits" />`, true)}
        </div>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn" data-ag="add-candidate">Add candidate</button></div>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">4. Triage: ${cands.length}</span></div>
        ${cands.length ? cands.map(candidateRow).join("") : `<p class="admin-empty">No candidates waiting.</p>`}
      </section>

      ${passed.length || refs.length ? `<section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Already decided</span></div>
        <p class="rel-note">${refs.length} reference only. ${passed.length} passed. Pass reasons go into the next brief.</p>
        ${passed.slice(0, 12).map(c => `<p class="rel-row__meta">@${esc(c.handle || c.name)}: ${esc(c.pass_reason || "no reason")}</p>`).join("")}
      </section>` : ""}`;
  }

  /* —— Supply —— */
  function contactRow(c) {
    const due = WAITING.includes(c.stage) && c.next_follow_up && c.next_follow_up <= today();
    const linked = S.studies.find(s => s.id === c.index_study_id);
    return `
      <details class="ag-row" data-id="${esc(c.id)}">
        <summary>
          <strong>${c.handle ? "@" + esc(c.handle) : esc(c.name || "No handle")}</strong>
          <span class="rel-badge">${esc(STAGE_LABEL[c.stage] || c.stage)}</span>
          <span class="rel-row__meta">${esc(LANES[c.lane] || "Other")}${c.next_follow_up ? ` · follow up ${esc(c.next_follow_up)}` : ""}</span>
          ${due ? `<span class="rel-badge rel-badge--warn">Due</span>` : ""}
        </summary>
        <div class="ag-row__body">
          ${c.why ? `<p class="rel-row__meta">${esc(c.why)}</p>` : ""}
          ${c.evidence ? `<p class="rel-row__meta ag-pre">${linkify(c.evidence)}</p>` : ""}
          <div class="field-grid">
            ${field("Name", `<input data-f="name" value="${esc(c.name || "")}" />`)}
            ${field("Email", `<input data-f="email" type="email" value="${esc(c.email || "")}" />`)}
            ${field("Stage", `<select data-f="stage">${[...LINE, "reference", "passed"].map(s => opt(s, STAGE_LABEL[s], c.stage)).join("")}</select>`)}
            ${field("Next follow-up", `<input data-f="next_follow_up" type="date" value="${esc(c.next_follow_up || "")}" />`)}
            ${field("Index entry they are in", `<select data-f="index_study_id"><option value="">None linked</option>${entries().map(s => opt(s.id, `${s.title || "Untitled"}${s.status === "published" ? "" : " draft"}`, c.index_study_id)).join("")}</select>`)}
            ${field("Linked supplier", `<select data-f="supplier_id"><option value="">None</option>${S.suppliers.map(s => opt(s.id, s.name, c.supplier_id)).join("")}</select>`)}
            ${field("Message", `<textarea data-f="draft" rows="6" placeholder="Empty means the default message is used">${esc(c.draft || "")}</textarea>`, true)}
            ${field("Notes", `<textarea data-f="note" rows="2">${esc(c.note || "")}</textarea>`, true)}
          </div>
          ${linked ? "" : `<p class="rel-note">No index entry linked. The message points to the lookbook page. Add an entry under Index and link it here to send their own page.</p>`}
          <div class="rel-actions" style="margin-top:10px;">
            <button type="button" class="btn btn--primary" data-ag="save-contact" data-id="${esc(c.id)}">Save</button>
            <button type="button" class="btn" data-ag="copy-message" data-id="${esc(c.id)}">Copy message</button>
            <button type="button" class="btn" data-ag="default-message" data-id="${esc(c.id)}">Use default message</button>
            <button type="button" class="btn" data-ag="mark-sent" data-id="${esc(c.id)}">Mark sent</button>
            <button type="button" class="btn" data-ag="next-stage" data-id="${esc(c.id)}">Next stage</button>
            ${c.handle ? `<a class="btn" href="https://instagram.com/${encodeURIComponent(c.handle)}" target="_blank" rel="noopener">Open Instagram</a>` : ""}
          </div>
        </div>
      </details>`;
  }

  function viewSupply() {
    const inLine = S.contacts.filter(c => rank(c.stage) >= 0);
    const groups = LINE.map(stage => ({ stage, rows: inLine.filter(c => c.stage === stage) })).filter(g => g.rows.length);
    const needMsg = S.contacts.filter(c => c.stage === "approved" && !c.draft).length;
    return `
      ${bar("Agents", "Supply")}
      <p class="rel-note">The supplier pipeline. You send the messages. The default message tells them they are in the lookbook and points to onboarding. Mark sent sets the next follow-up ${FOLLOW_UP_DAYS} days out.</p>

      <section class="rel-block" style="margin-top:16px;">
        <div class="section-bar"><span class="section-bar__title">Messages from Claude</span></div>
        <p class="rel-note">${needMsg} approved without a message. Copy the brief for a personal message on each, or skip it and use the default.</p>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn" data-ag="outreach-brief">Copy outreach brief</button></div>
        <div class="field field--full" style="margin-top:10px;"><textarea id="agDraftIn" rows="3" placeholder="Paste the JSON list of messages here"></textarea></div>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn" data-ag="drafts-import">Import messages</button></div>
      </section>

      ${groups.length ? groups.map(g => `
        <section class="rel-block">
          <div class="section-bar"><span class="section-bar__title">${esc(STAGE_LABEL[g.stage])}: ${g.rows.length}</span></div>
          ${g.rows.map(contactRow).join("")}
        </section>`).join("") : `<p class="admin-empty">Nobody in the pipeline yet. Contact a candidate in Research and they appear here.</p>`}`;
  }

  /* —— Growth —— */
  function postRow(p) {
    const next = { idea: ["ready", "Mark ready"], ready: ["approved", "Approve"], approved: ["posted", "Mark posted"] }[p.status];
    return `
      <div class="rel-row" data-id="${esc(p.id)}">
        <div class="rel-row__main">
          <p class="rel-row__title">${esc(p.title)}</p>
          <p class="rel-row__meta">${esc(CHANNELS[p.channel] || p.channel)}${p.scheduled_for ? ` · ${esc(p.scheduled_for)}` : ""}${p.audience ? ` · ${esc(p.audience)}` : ""}</p>
          ${p.link ? `<p class="rel-row__meta">${linkify(p.link)}</p>` : ""}
          ${p.caption ? `<p class="rel-row__meta ag-pre">${esc(p.caption)}</p>` : ""}
          ${p.status === "posted" || p.status === "approved" ? `<div class="field" style="margin-top:6px;"><input data-f="result_note" placeholder="What happened: clicks, replies, signups" value="${esc(p.result_note || "")}" /></div>` : ""}
        </div>
        <div class="rel-actions">
          ${next ? `<button type="button" class="btn btn--primary" data-ag="post-status" data-id="${esc(p.id)}" data-to="${next[0]}">${next[1]}</button>` : ""}
          ${p.status === "posted" || p.status === "approved" ? `<button type="button" class="btn" data-ag="post-save" data-id="${esc(p.id)}">Save result</button>` : ""}
          ${p.status !== "skipped" && p.status !== "posted" ? `<button type="button" class="btn" data-ag="post-status" data-id="${esc(p.id)}" data-to="skipped">Skip</button>` : ""}
          <button type="button" class="btn" data-ag="post-delete" data-id="${esc(p.id)}">Delete</button>
        </div>
      </div>`;
  }

  function viewGrowth() {
    const subs = (S.subs || []).filter(s => (s.status || "ACTIVE") === "ACTIVE");
    const w = subs.filter(s => since(s.createdAt, 7)).length;
    const m = subs.filter(s => since(s.createdAt, 30)).length;
    const bySource = {};
    subs.filter(s => since(s.createdAt, 30)).forEach(s => { const k = s.source || "unknown"; bySource[k] = (bySource[k] || 0) + 1; });
    const topSources = Object.entries(bySource).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k} ${n}`).join(", ");
    const clicks = S.clicks ? Object.values(S.clicks).reduce((a, b) => a + b, 0) : null;
    const groups = ["ready", "approved", "idea", "posted", "skipped"]
      .map(st => ({ st, rows: S.posts.filter(p => p.status === st) })).filter(g => g.rows.length);
    const published = entries().filter(s => s.status === "published" && s.slug);
    return `
      ${bar("Agents", "Growth")}
      <p class="rel-note">You make the content. Growth pairs it with a listing and an audience, queues it for your approval and keeps score.</p>
      <section class="metrics-grid metrics-grid--admin" style="margin:14px 0;">
        ${metricCard("Subscribers", subs.length)}
        ${metricCard("New, 7 days", w)}
        ${metricCard("New, 30 days", m, topSources ? `By source: ${topSources}` : "")}
        ${metricCard("Index Instagram clicks", clicks === null ? "n/a" : clicks)}
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Plan with Claude</span></div>
        <div class="rel-actions"><button type="button" class="btn" data-ag="growth-brief">Copy growth brief</button></div>
        <div class="field field--full" style="margin-top:10px;"><textarea id="agPostIn" rows="3" placeholder="Paste the JSON list of posts here"></textarea></div>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn" data-ag="growth-import">Import posts</button></div>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Add a post</span></div>
        <div class="field-grid">
          ${field("Title", `<input id="agPostTitle" />`)}
          ${field("Channel", `<select id="agPostChannel">${Object.entries(CHANNELS).map(([k, v]) => opt(k, v, "instagram_post")).join("")}</select>`)}
          ${field("Link", `<input id="agPostLink" list="agLinks" placeholder="A listing or lookbook page" /><datalist id="agLinks">${published.map(s => `<option value="${esc(location.origin + "/index/" + s.slug)}">${esc(s.title)}</option>`).join("")}</datalist>`)}
          ${field("Day", `<input id="agPostDay" type="date" />`)}
          ${field("Audience", `<input id="agPostAudience" placeholder="Who should this reach" />`, true)}
          ${field("Caption", `<textarea id="agPostCaption" rows="3"></textarea>`, true)}
        </div>
        <div class="rel-actions" style="margin-top:8px;"><button type="button" class="btn btn--primary" data-ag="add-post">Add to queue</button></div>
      </section>

      ${groups.length ? groups.map(g => `
        <section class="rel-block">
          <div class="section-bar"><span class="section-bar__title">${esc(POST_STATUS[g.st])}: ${g.rows.length}</span></div>
          ${g.rows.map(postRow).join("")}
        </section>`).join("") : `<p class="admin-empty">The queue is empty.</p>`}`;
  }

  /* —— Reporting —— */
  function viewReporting() {
    const rows = funnel(S.contacts);
    const week = S.contacts.filter(c => since(c.created_at, 7)).length;
    const touched = S.contacts.filter(c => since(c.last_touch_at, 7)).length;
    let money30 = "";
    if (S.orders && window.PodaFinance) {
      const F = window.PodaFinance;
      const s = F.summarize(S.orders, { from: Date.now() - 30 * DAY_MS, to: Date.now() + 1 });
      const owed = F.totalsOwed(F.balances(S.orders));
      const unshipped = S.orders.filter(o => o.status === "paid" && !o.conflict && !o.shipped_at).length;
      money30 = `
        <section class="metrics-grid metrics-grid--admin" style="margin:14px 0;">
          ${metricCard("Sales, 30 days", s.sales)}
          ${metricCard("Merchandise, 30 days", money(s.gross))}
          ${metricCard("poda kept, 30 days", money(s.net), "After Stripe fees")}
          ${metricCard("Owed to sellers now", money(owed.ready), "Past the return window")}
          ${metricCard("Paid, not shipped", unshipped)}
        </section>`;
    } else {
      money30 = `<p class="rel-note">Order numbers are not available yet.</p>`;
    }
    return `
      ${bar("Agents", "Reporting")}
      <p class="rel-note">The numbers that show whether the supplier flywheel turns.</p>
      <div class="table-wrap" style="margin-top:14px;"><table class="admin-table">
        <thead><tr><th>Supplier funnel</th><th>Count</th><th>Of the step before</th></tr></thead>
        <tbody>${rows.map(r => `<tr><td class="cell-strong">${esc(r.label)}</td><td class="cell-mono">${r.n}</td><td class="cell-mono">${r.pct === null ? "—" : r.pct + "%"}</td></tr>`).join("")}</tbody>
      </table></div>
      <p class="rel-note">Last 7 days: ${week} found, ${touched} touched.</p>
      <section class="rel-block" style="margin-top:22px;">
        <div class="section-bar"><span class="section-bar__title">Orders and money</span></div>
        ${money30}
      </section>`;
  }

  const VIEWS = { queue: viewQueue, research: viewResearch, supply: viewSupply, growth: viewGrowth, reporting: viewReporting };

  /* ============================================================
     Drawing
     ============================================================ */
  function showTabs() {
    const el = document.getElementById("adminTabs");
    if (!el) return;
    el.hidden = false;
    el.innerHTML = TABS.map(t =>
      `<button type="button" class="admin-nav__link${t.key === S.tab ? " active" : ""}" data-ag-tab="${t.key}">${esc(t.label)}</button>`
    ).join("");
    el.onclick = e => { const b = e.target.closest("[data-ag-tab]"); if (b) render(b.dataset.agTab); };
  }

  // Redraw the open tab from memory. Rows that were open stay open.
  // keepForms puts unsaved typing back, for actions that only show a notice.
  function redraw(keepForms) {
    const open = Array.from(adminMain.querySelectorAll("details[open][data-id]")).map(d => d.dataset.id);
    const typed = {};
    if (keepForms) {
      adminMain.querySelectorAll("details[open][data-id]").forEach(d => {
        typed[d.dataset.id] = Array.from(d.querySelectorAll("[data-f]")).map(el => [el.dataset.f, el.value]);
      });
    }
    adminMain.innerHTML = noticeHTML() + VIEWS[S.tab]();
    open.forEach(id => {
      const d = adminMain.querySelector(`details[data-id="${id}"]`);
      if (!d) return;
      d.open = true;
      (typed[id] || []).forEach(([k, v]) => { const el = d.querySelector(`[data-f="${k}"]`); if (el) el.value = v; });
    });
  }

  function say(msg, bad, keepForms) { S.notice = { msg, bad: !!bad }; redraw(keepForms); }

  async function render(tab) {
    if (tab) { S.tab = tab; S.notice = null; }
    bindOnce();
    showTabs();
    adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
    try {
      await loadBase();
    } catch (e) {
      adminMain.innerHTML = isMissingTable(e)
        ? `<div class="section-bar"><span class="section-bar__title">Database update needed</span></div>
           <p class="rel-note">The Agents section needs two new tables. In Supabase, SQL editor, run <strong>migrations/20261130_agents.sql</strong> from the repository, then reload this page. It is repeatable and deletes nothing.</p>`
        : `<p class="admin-empty">Could not load: ${esc(e.message || e)}</p>`;
      return;
    }
    await loadExtras(S.tab);
    redraw();
  }

  /* ============================================================
     Actions
     ============================================================ */
  const val = id => { const el = document.getElementById(id); return el ? el.value : ""; };

  // The form values of one open contact row, shaped for the database.
  function readRow(id) {
    const box = adminMain.querySelector(`details[data-id="${id}"]`);
    const g = k => { const el = box && box.querySelector(`[data-f="${k}"]`); return el ? el.value : ""; };
    return {
      name: g("name").trim() || null,
      email: cleanEmail(g("email")) || null,
      stage: g("stage") || "approved",
      next_follow_up: g("next_follow_up") || null,
      index_study_id: g("index_study_id") || null,
      supplier_id: g("supplier_id") || null,
      draft: g("draft").trim() || null,
      note: g("note").trim() || null
    };
  }

  async function importCandidates() {
    const list = parseLoose(val("agCandIn"));
    const have = new Set(S.contacts.map(c => (c.handle || "").toLowerCase()).filter(Boolean));
    const rows = [];
    let skipped = 0;
    list.forEach(it => {
      const handle = cleanHandle(it.handle || it.instagram);
      if (!handle || have.has(handle.toLowerCase())) { skipped++; return; }
      have.add(handle.toLowerCase());
      rows.push({
        handle, name: text(it.name) || null, email: cleanEmail(it.email) || null,
        lane: LANES[it.lane] ? it.lane : "other", why: text(it.why) || null,
        evidence: text(it.evidence) || null, source: "research", stage: "candidate"
      });
    });
    if (rows.length) {
      const { data, error } = await db().from("agent_contacts").insert(rows).select();
      if (error) throw error;
      S.contacts = [...(data || []), ...S.contacts];
    }
    say(`Added ${rows.length} candidate${rows.length === 1 ? "" : "s"}. Skipped ${skipped} already in the pipeline or without a valid handle.`);
  }

  async function addCandidate() {
    const handle = cleanHandle(val("agAddHandle"));
    if (!handle) { say("Enter a valid Instagram handle.", true); return; }
    if (S.contacts.some(c => (c.handle || "").toLowerCase() === handle.toLowerCase())) { say(`@${handle} is already in the pipeline.`, true); return; }
    const lane = val("agAddLane");
    const { data, error } = await db().from("agent_contacts").insert({
      handle, lane: LANES[lane] ? lane : "other", why: val("agAddWhy").trim() || null, source: "manual", stage: "candidate"
    }).select().single();
    if (error) throw error;
    S.contacts.unshift(data);
    say(`Added @${handle}.`);
  }

  async function triage(id, to) {
    const patch = { stage: to };
    if (to === "passed") {
      const reason = window.prompt("Why pass? A few words. Research applies it to the next batch.", "");
      if (reason === null) return;
      patch.pass_reason = reason.trim() || null;
    }
    await updateContact(id, patch);
    redraw();
  }

  async function importDrafts() {
    const list = parseLoose(val("agDraftIn"));
    let n = 0, missed = 0;
    for (const it of list) {
      const handle = cleanHandle(it.handle);
      const c = S.contacts.find(x => (x.handle || "").toLowerCase() === handle.toLowerCase());
      const message = text(it.message);
      if (!c || !message) { missed++; continue; }
      await updateContact(c.id, { draft: message, stage: c.stage === "approved" ? "drafted" : c.stage });
      n++;
    }
    say(`Saved ${n} message${n === 1 ? "" : "s"}. ${missed} did not match an account.`);
  }

  async function markSent(id) {
    const c = S.contacts.find(x => x.id === id);
    const patch = { ...readRow(id), last_touch_at: new Date().toISOString(), next_follow_up: inDays(FOLLOW_UP_DAYS) };
    // First send moves the supplier to Contacted. Later sends only reset the clock.
    if (rank(c.stage) < rank("contacted")) patch.stage = "contacted";
    else patch.stage = c.stage;
    await updateContact(id, patch);
    say(`Marked sent. Follow-up set for ${patch.next_follow_up}.`);
  }

  async function nextStage(id) {
    const c = S.contacts.find(x => x.id === id);
    const i = rank(c.stage);
    if (i < 0 || i >= LINE.length - 1) { say("No next stage.", true); return; }
    const to = LINE[i + 1];
    const patch = { ...readRow(id), stage: to };
    if (to === "contacted") { patch.last_touch_at = new Date().toISOString(); patch.next_follow_up = inDays(FOLLOW_UP_DAYS); }
    await updateContact(id, patch);
    redraw();
  }

  async function importPosts() {
    const list = parseLoose(val("agPostIn"));
    const rows = list.map(it => ({
      title: text(it.title), channel: CHANNELS[it.channel] ? it.channel : "other",
      caption: text(it.caption) || null, link: text(it.link) || null, audience: text(it.audience) || null,
      scheduled_for: /^\d{4}-\d{2}-\d{2}$/.test(text(it.scheduled_for)) ? text(it.scheduled_for) : null,
      status: "ready"
    })).filter(r => r.title);
    if (!rows.length) { say("No posts with a title found.", true); return; }
    const { data, error } = await db().from("agent_posts").insert(rows).select();
    if (error) throw error;
    S.posts = [...(data || []), ...S.posts];
    say(`Added ${rows.length} post${rows.length === 1 ? "" : "s"} to the queue as ready for you.`);
  }

  async function addPost() {
    const title = val("agPostTitle").trim();
    if (!title) { say("A post needs a title.", true); return; }
    const { data, error } = await db().from("agent_posts").insert({
      title, channel: val("agPostChannel") || "other", caption: val("agPostCaption").trim() || null,
      link: val("agPostLink").trim() || null, audience: val("agPostAudience").trim() || null,
      scheduled_for: val("agPostDay") || null, status: "idea"
    }).select().single();
    if (error) throw error;
    S.posts.unshift(data);
    say("Added to the queue.");
  }

  async function onClick(e) {
    const el = e.target.closest("[data-ag]");
    if (!el || !adminMain.contains(el)) return;
    const act = el.dataset.ag;
    const id = el.dataset.id;
    try {
      switch (act) {
        case "goto": {
          const to = el.dataset.to || "";
          if (to.startsWith("tab:")) await render(to.slice(4));
          else if (to.startsWith("supply:") && window.PodaRelease) window.PodaRelease.showSupply(to.slice(7));
          break;
        }
        case "research-brief": say((await copyText(researchBrief())) ? "Research brief copied. Paste it into Claude." : "Copy the brief from the box.", false, true); break;
        case "research-import": await importCandidates(); break;
        case "add-candidate": await addCandidate(); break;
        case "triage": await triage(id, el.dataset.to); break;
        case "outreach-brief": {
          const b = outreachBrief();
          if (!b) { say("No approved contacts are waiting for a message.", true); break; }
          say((await copyText(b)) ? "Outreach brief copied. Paste it into Claude." : "Copy the brief from the box.", false, true);
          break;
        }
        case "drafts-import": await importDrafts(); break;
        case "save-contact": await updateContact(id, readRow(id)); say("Saved."); break;
        case "copy-message": {
          const c = S.contacts.find(x => x.id === id);
          const row = readRow(id);
          const msg = row.draft || buildMessage({ ...c, ...row }, links({ ...c, ...row }));
          say((await copyText(msg)) ? "Message copied." : "Copy the message from the box.", false, true);
          break;
        }
        case "default-message": {
          const c = S.contacts.find(x => x.id === id);
          const row = readRow(id);
          const box = adminMain.querySelector(`details[data-id="${id}"] [data-f="draft"]`);
          if (box) box.value = buildMessage({ ...c, ...row }, links({ ...c, ...row }));
          break;
        }
        case "mark-sent": await markSent(id); break;
        case "next-stage": await nextStage(id); break;
        case "growth-brief": say((await copyText(await growthBrief())) ? "Growth brief copied. Paste it into Claude." : "Copy the brief from the box.", false, true); break;
        case "growth-import": await importPosts(); break;
        case "add-post": await addPost(); break;
        case "post-status": await updatePost(id, { status: el.dataset.to }); redraw(); break;
        case "post-save": {
          const input = adminMain.querySelector(`[data-id="${id}"] [data-f="result_note"]`);
          await updatePost(id, { result_note: input && input.value.trim() ? input.value.trim() : null });
          say("Saved.");
          break;
        }
        case "post-delete": {
          if (!window.confirm("Delete this post?")) break;
          const { error } = await db().from("agent_posts").delete().eq("id", id);
          if (error) throw error;
          S.posts = S.posts.filter(p => p.id !== id);
          redraw();
          break;
        }
        default: break;
      }
    } catch (err) {
      console.error("Agents action failed:", err);
      say(err.message || "That did not work.", true);
    }
  }

  function onInput(e) {
    if (e.target && e.target.id === "agDirection") {
      try { localStorage.setItem(DIRECTION_KEY, e.target.value); } catch (err) { /* storage can be blocked */ }
    }
  }

  function bindOnce() {
    if (S.bound) return;
    S.bound = true;
    adminMain.addEventListener("click", onClick);
    adminMain.addEventListener("input", onInput);
  }

  window.PodaAgents = {
    render,
    // Exposed so the pure parts can be tested without a page.
    _t: { cleanHandle, cleanEmail, parseLoose, funnel, buildMessage, text, rank }
  };
})();
