/* ============================================================
   edits.js — Admin > Edits: personal shopping requests.

   Treat a named piece or brand as a clue to taste. Use the Index as a
   starting point and propose considered new brands, pieces and stores.
   If the request appears to ask only for an exact item, flag it for Obinna
   to clarify; do not invent preferences. Obinna reviews every recommendation.

   A request comes in from the Index. Tracy researches and fills in a
   shortlist of 3 to 5 picks. Obinna reviews it here and approves it: one
   button emails the edit to the visitor. Nothing is sent without that click.

   Where Tracy says she found each pick is recorded as "viewed" or "not
   viewed", so a private or blocked source is never reported as checked.

   When the Index is thin for a request, a pick can be flagged as a candidate
   for the Index. Candidates wait here for approval. A customer
   recommendation never becomes an Index entry on its own, and customer
   emails never appear anywhere public.

   Data: public.edit_requests (admin read and write only).
   Send: POST /api/edit-send with the admin session.
   ============================================================ */
(function () {
  "use strict";

  const STATUS = { new: "new", researching: "tracy researching", ready: "ready for your review", sent: "sent" };
  const TYPES = ["brand", "store", "reworked brand", "archive store", "piece", "other"];
  const SEEN = { viewed: "viewed", "not viewed": "not viewed" };

  const S = { rows: [], openId: null, loaded: false, error: "", note: "", studies: null, picker: false, msgs: {} };

  const db = () => window.PodaDB.getClient();
  const main = () => document.getElementById("adminMain");

  function esc(v) {
    return String(v ?? "")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  }
  function when(iso) {
    if (!iso) return "";
    return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }
  function hoursLeft(row) {
    if (row.status === "sent") return "";
    const ms = Date.parse(row.due_at) - Date.now();
    if (ms <= 0) return "overdue";
    const h = Math.floor(ms / 3600000);
    return h >= 1 ? `due in ${h}h` : `due in ${Math.max(1, Math.round(ms / 60000))}m`;
  }
  const picksOf = r => (Array.isArray(r.shortlist) ? r.shortlist : []);
  const included = r => picksOf(r).filter(p => p.include !== false && p.name);
  const openRow = () => S.rows.find(r => r.id === S.openId) || null;

  async function load() {
    S.error = "";
    try {
      const { data, error } = await db().from("edit_requests").select("*").order("created_at", { ascending: false });
      if (error) throw error;
      S.rows = data || [];
      S.loaded = true;
    } catch (e) {
      console.error("Could not load edit requests:", e);
      S.error = "Could not load requests. Run migrations/20261218_edit_requests.sql in Supabase, then refresh.";
    }
    if (!S.openId || !openRow()) {
      const first = S.rows.find(r => r.status !== "sent") || S.rows[0];
      S.openId = first ? first.id : null;
    }
  }

  async function saveRow(row, patch) {
    const { error } = await db().from("edit_requests").update(patch).eq("id", row.id);
    if (error) throw error;
    Object.assign(row, patch);
  }

  /* —— views —— */
  function counts() {
    const c = { new: 0, researching: 0, ready: 0, sent: 0 };
    S.rows.forEach(r => { c[r.status] = (c[r.status] || 0) + 1; });
    const cands = S.rows.reduce((n, r) => n + picksOf(r).filter(p => p.candidate === "pending").length, 0);
    return { ...c, cands };
  }

  function pipeline() {
    const c = counts();
    const cell = (label, n, hot) => `<div class="ed-pipe__c${hot ? " is-hot" : ""}"><small>${label}</small><b>${n}</b></div>`;
    return `<div class="ed-pipe">${cell("new", c.new, c.new > 0)}${cell("tracy researching", c.researching)}${cell("ready for review", c.ready, c.ready > 0)}${cell("sent", c.sent)}${cell("index candidates", c.cands, c.cands > 0)}</div>`;
  }

  function listHTML() {
    if (!S.rows.length) return `<p class="rel-note">No requests yet. They appear here as soon as someone sends one from the Index.</p>`;
    return `<div class="ed-list">${S.rows.map(r => `
      <button type="button" class="ed-row${r.id === S.openId ? " is-on" : ""}${r.status === "sent" ? " is-dim" : ""}" data-ed-open="${esc(r.id)}">
        <span class="ed-row__q">${esc(String(r.request).slice(0, 90))}</span>
        <span class="ed-row__m">${esc(r.email)} · ${esc(when(r.created_at))}${hoursLeft(r) ? ` · ${esc(hoursLeft(r))}` : ""}</span>
        <span class="ed-tag ed-tag--${esc(r.status)}">${esc(STATUS[r.status] || r.status)}</span>
      </button>`).join("")}</div>`;
  }

  // One pick is a card: photo on the left, the words on the right, full width
  // and wrapping, so nothing is cut off. The sourcing details sit in a small
  // grid underneath.
  function pickHTML(p, i, locked) {
    const dis = locked ? " disabled" : "";
    const key = (k, v) => `data-ed-pick="${i}" data-k="${k}"${dis}`;
    const opts = (list, cur) => list.map(([v, t]) => `<option value="${esc(v)}"${(cur || "") === v ? " selected" : ""}>${esc(t)}</option>`).join("");
    const msg = S.msgs[i] ? `<p class="ed-fine ed-pick__msg">${esc(S.msgs[i])}</p>` : "";
    return `<div class="ed-pick">
      <div class="ed-pick__img">
        ${p.image ? `<img src="${esc(p.image)}" alt="" />` : `<div class="ed-pick__none">no photo yet</div>`}
        ${locked ? "" : `<label class="ed-up">upload photo<input type="file" accept="image/*" data-ed-file="${i}" hidden /></label>`}
      </div>
      <div class="ed-pick__main">
        <div class="ed-pick__head">
          <label class="ed-inc"><input type="checkbox" ${key("include")}${p.include !== false ? " checked" : ""} /><span>${i + 1} · in the edit</span></label>
          <span class="ed-src">${p.source === "index" ? "from the Index" : "from a link"}</span>
          ${locked ? "" : `<button type="button" class="ed-x" data-ed-rm="${i}" aria-label="Remove pick">×</button>`}
        </div>
        <label class="ed-f"><span>name</span><textarea class="ed-big" rows="1" ${key("name")} placeholder="@handle or brand">${esc(p.name || "")}</textarea></label>
        <div class="ed-pick__row">
          <label class="ed-f ed-f--s"><span>type</span><select ${key("type")}>${opts([["", "choose"]].concat(TYPES.map(t => [t, t])), p.type)}</select></label>
          <label class="ed-f ed-f--grow"><span>link</span><input type="text" ${key("link")} value="${esc(p.link || "")}" placeholder="https://…" /></label>
          ${locked ? "" : `<button type="button" class="admin-newitem ed-getphoto" data-ed-getphoto="${i}">get photo</button>`}
        </div>
        <label class="ed-f"><span>why it fits</span><textarea rows="1" ${key("why")} placeholder="one line, in poda's voice">${esc(p.why || "")}</textarea></label>
        <div class="ed-pick__grid">
          <label class="ed-f"><span>where tracy found it</span><input type="text" ${key("found")} value="${esc(p.found || "")}" placeholder="Index entry, @account, web…" /></label>
          <label class="ed-f"><span>she opened it?</span><select ${key("seen")}>${opts([["", "choose"], ["viewed", "viewed"], ["not viewed", "not viewed"]], p.seen)}</select></label>
          <label class="ed-f"><span>uncertainty</span><input type="text" ${key("uncertainty")} value="${esc(p.uncertainty || "")}" placeholder="none, or what to confirm" /></label>
          <label class="ed-f"><span>index candidate</span><select ${key("candidate")}>${opts([["", "no"], ["pending", "yes, for approval"], ["added", "added"], ["passed", "passed"]], p.candidate)}</select></label>
        </div>
        ${msg}
      </div>
    </div>`;
  }

  /* —— Pick from the Index: your own entries, with their photos —— */
  function entryName(st) {
    const handle = String(st.instagram || "").replace(/^@+/, "");
    const title = String(st.title || "").trim().replace(/^@+/, "");
    if (handle && (!title || title.toLowerCase() === handle.toLowerCase())) return "@" + handle;
    return st.title || "Untitled";
  }
  function entryCover(st) { return st.coverImage || (Array.isArray(st.images) && st.images[0]) || ""; }
  async function loadStudies() {
    if (S.studies) return;
    try {
      const all = await window.PodaDB.getStudies();
      S.studies = (all || []).filter(st => st && st.kind && st.slug && st.status !== "draft");
    } catch (e) { S.studies = []; }
  }
  function pickerListHTML(q) {
    const needle = String(q || "").trim().toLowerCase();
    const list = (S.studies || []).filter(st => !needle || (entryName(st) + " " + (st.framing || "")).toLowerCase().includes(needle)).slice(0, 48);
    if (!list.length) return `<p class="ed-fine">${S.studies ? "Nothing in the Index matches." : "Loading the Index…"}</p>`;
    return list.map(st => `<button type="button" class="ed-tile" data-ed-index="${esc(st.id)}">
      <span class="ed-tile__img">${entryCover(st) ? `<img src="${esc(entryCover(st))}" alt="" loading="lazy" />` : ""}</span>
      <span class="ed-tile__n">${esc(entryName(st))}</span><span class="ed-tile__c">${esc(st.framing || "")}</span></button>`).join("");
  }
  function pickerHTML() {
    return `<div class="ed-picker"><div class="ed-picker__top"><input type="search" class="ed-picker__q" data-ed-pq placeholder="search your Index" /><button type="button" class="ed-x" data-ed-pclose aria-label="Close">×</button></div>
      <div class="ed-picker__list" id="edPickerList">${pickerListHTML("")}</div></div>`;
  }

  function detailHTML() {
    const r = openRow();
    if (!r) return `<div class="ed-card"><p class="rel-note">Pick a request on the left.</p></div>`;
    const locked = r.status === "sent";
    const picks = picksOf(r);
    const n = included(r).length;
    return `
      <div class="ed-card">
        <p class="ed-h">request</p>
        <p class="ed-req">${esc(r.request)}</p>
        <p class="ed-meta">from <a href="mailto:${esc(r.email)}">${esc(r.email)}</a> · received ${esc(when(r.created_at))} · ${locked ? `sent ${esc(when(r.sent_at))}` : `reply due ${esc(when(r.due_at))}`}</p>
        ${locked ? "" : `<label class="ed-f ed-f--row"><span>status</span>
          <select data-ed-status>${["new", "researching", "ready"].map(s => `<option value="${s}"${r.status === s ? " selected" : ""}>${esc(STATUS[s])}</option>`).join("")}</select></label>`}
      </div>
      <div class="ed-card">
        <p class="ed-fine">use named pieces and brands as starting points for discovery. if the request calls only for an exact item, flag it for obinna to clarify.</p>
        <p class="ed-h">tracy's shortlist · ${n} of 5 ticked${n > 5 ? " · too many, untick some" : ""}</p>
        ${picks.length ? picks.map((p, i) => pickHTML(p, i, locked)).join("") : `<p class="rel-note">No picks yet. Tracy adds 3 to 5, fewer when there are not enough good matches.</p>`}
        ${locked ? "" : `<div class="ed-addrow"><button type="button" class="admin-newitem" data-ed-addindex>+ from the Index</button><button type="button" class="admin-newitem" data-ed-add>+ from a link</button></div>${S.picker ? pickerHTML() : ""}`}
        <p class="ed-fine">only mark a source "viewed" if the page could be opened. "not viewed" means it was private or blocked.</p>
      </div>
      <div class="ed-card">
        <p class="ed-h">a line from you, at the top of the email · optional</p>
        <textarea class="ed-note" data-ed-note rows="2" maxlength="400"${locked ? " disabled" : ""} placeholder="say hi, or add context">${esc(r.note || "")}</textarea>
        ${locked ? "" : `<div class="ed-actions">
          <button type="button" class="admin-newitem" data-ed-save>Save</button>
          <button type="button" class="btn btn--primary" data-ed-send${n < 1 || n > 5 ? " disabled" : ""}>Approve and send edit →</button>
          <span class="ed-flash" role="status">${esc(S.note)}</span>
        </div>
        <p class="ed-fine">sends the edit to ${esc(r.email)}. replies come to the poda inbox.</p>`}
      </div>`;
  }

  function candidatesHTML() {
    const list = [];
    S.rows.forEach(r => picksOf(r).forEach((p, i) => { if (p.candidate === "pending") list.push({ r, p, i }); }));
    if (!list.length) return "";
    return `<div class="ed-card ed-cands"><p class="ed-h">index candidates from tracy · ${list.length} waiting for you</p>
      <p class="ed-fine">nothing is public until you add it. add it with the usual Index flow, then mark it added here. no customer details are shown.</p>
      ${list.map(({ r, p, i }) => `<div class="ed-cand">
        ${p.image ? `<img class="ed-cand__img" src="${esc(p.image)}" alt="" />` : ""}<div><b>${esc(p.name)}</b> ${p.link ? `<a href="${esc(p.link)}" target="_blank" rel="noopener">${esc(p.link)} ↗</a>` : ""} <span class="ed-ty">${esc(p.type || "")}</span>
        <p>${esc(p.why || "")}</p>
        <p class="ed-fine">source: ${esc(p.found || "not recorded")}${p.seen ? ` · ${esc(SEEN[p.seen] || p.seen)}` : ""}</p></div>
        <div class="ed-cand__b"><button type="button" class="admin-newitem" data-ed-cand="added" data-r="${esc(r.id)}" data-i="${i}">Added to Index</button>
        <button type="button" class="admin-newitem" data-ed-cand="passed" data-r="${esc(r.id)}" data-i="${i}">Pass</button></div></div>`).join("")}</div>`;
  }

  function render() {
    const el = main();
    if (!el) return;
    el.innerHTML = `
      <div class="section-bar section-bar--admin"><span class="section-bar__label">Edits</span><span class="section-bar__title">Personal shopping requests</span></div>
      ${S.error ? `<p class="field-error">${esc(S.error)}</p>` : ""}
      <p class="rel-note">Each request is answered within a day. Tracy builds the shortlist, you approve it, and one button emails the visitor. Customer emails and requests stay in this admin only.</p>
      ${S.loaded ? pipeline() : ""}
      ${S.loaded ? `<div class="ed-cols"><div>${listHTML()}</div><div>${detailHTML()}${candidatesHTML()}</div></div>` : `<p class="status-message">Loading requests…</p>`}`;
  }

  /* —— actions —— */
  async function authedPost(path, body) {
    const session = await window.PodaDB.getSession();
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${session ? session.access_token : ""}` },
      body: JSON.stringify(body)
    });
    const out = await res.json().catch(() => ({}));
    return { ok: res.ok && out.ok, out };
  }

  function flash(text) {
    S.note = text;
    const f = main() && main().querySelector(".ed-flash");
    if (f) f.textContent = text;
  }

  /* —— Photos: from the pasted link, or uploaded by hand —— */
  async function saveDataUrl(dataUrl, mime) {
    const blob = await (await fetch(dataUrl)).blob();
    const ext = (mime || "image/jpeg").split("/")[1].replace("jpeg", "jpg");
    return window.PodaDB.uploadNoteMedia(new File([blob], `edit-pick.${ext}`, { type: mime || "image/jpeg" }));
  }
  const IG_POST = /instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]+/i;
  async function getPhoto(row, i) {
    const list = picksOf(row).slice();
    const pick = list[i];
    const url = String((pick && pick.link) || "").trim();
    if (!pick) return;
    if (!/^https:\/\//i.test(url)) { S.msgs[i] = "Paste a link that starts with https:// first."; render(); return; }
    S.msgs[i] = "Reading the link…"; render();
    try {
      const isIg = IG_POST.test(url);
      const res = await window.PodaDB.adminPost(isIg ? "/api/ig-fetch" : "/api/link-image", { url });
      if (!res.image) throw new Error(res.why || res.error || "No photo found.");
      S.msgs[i] = "Saving the photo…"; render();
      pick.image = await saveDataUrl(res.image, res.mime);
      if (!pick.name) pick.name = isIg ? (res.handle ? "@" + res.handle : "") : (res.title || "");
      list[i] = pick; row.shortlist = list;
      delete S.msgs[i];
    } catch (e) {
      S.msgs[i] = `Could not get the photo: ${e.message || "try again"}. Upload one instead.`;
    }
    render();
  }
  async function uploadPhoto(row, i, file) {
    if (!file) return;
    S.msgs[i] = "Saving the photo…"; render();
    try {
      const list = picksOf(row).slice();
      list[i] = { ...list[i], image: await window.PodaDB.uploadNoteMedia(file) };
      row.shortlist = list;
      delete S.msgs[i];
    } catch (e) { S.msgs[i] = e.message || "Could not save the photo."; }
    render();
  }

  async function onClick(e) {
    const t = e.target;
    const open = t.closest("[data-ed-open]");
    if (open) { S.openId = open.dataset.edOpen; S.note = ""; render(); return; }

    const row = openRow();
    if (t.closest("[data-ed-add]") && row) {
      const list = picksOf(row).slice();
      list.push({ source: "link", name: "", link: "", image: "", type: "", why: "", found: "", seen: "", uncertainty: "", include: true, candidate: "" });
      row.shortlist = list;
      render();
      return;
    }
    if (t.closest("[data-ed-addindex]") && row) {
      S.picker = !S.picker;
      render();
      if (S.picker) { await loadStudies(); const l = document.getElementById("edPickerList"); if (l) l.innerHTML = pickerListHTML(""); }
      return;
    }
    if (t.closest("[data-ed-pclose]")) { S.picker = false; render(); return; }
    const tile = t.closest("[data-ed-index]");
    if (tile && row) {
      const st = (S.studies || []).find(x => x.id === tile.dataset.edIndex);
      if (!st) return;
      const list = picksOf(row).slice();
      const nm = entryName(st);
      list.push({
        source: "index", studyId: st.id, name: st.framing ? `${nm} — ${st.framing}` : nm,
        link: `${location.origin}/index/${st.slug}`, image: entryCover(st), type: "piece",
        why: "", found: "Index entry", seen: "viewed", uncertainty: "", include: true, candidate: ""
      });
      row.shortlist = list;
      render();
      return;
    }
    const gp = t.closest("[data-ed-getphoto]");
    if (gp && row) { await getPhoto(row, Number(gp.dataset.edGetphoto)); return; }
    const rm = t.closest("[data-ed-rm]");
    if (rm && row) { row.shortlist = picksOf(row).filter((_, i) => i !== Number(rm.dataset.edRm)); render(); return; }

    if (t.closest("[data-ed-save]") && row) {
      try { await saveRow(row, { shortlist: picksOf(row), note: row.note || "" }); flash("saved."); }
      catch (err) { console.error(err); flash("could not save."); }
      return;
    }

    const cand = t.closest("[data-ed-cand]");
    if (cand) {
      const r = S.rows.find(x => x.id === cand.dataset.r);
      if (!r) return;
      const list = picksOf(r).map((p, i) => i === Number(cand.dataset.i) ? { ...p, candidate: cand.dataset.edCand } : p);
      try { await saveRow(r, { shortlist: list }); } catch (err) { console.error(err); }
      render();
      return;
    }

    if (t.closest("[data-ed-send]") && row) {
      const picks = included(row);
      if (picks.length < 3 && !window.confirm(`This edit has ${picks.length} pick${picks.length === 1 ? "" : "s"}. Aim for 3 to 5. Send it anyway to ${row.email}?`)) return;
      if (picks.length >= 3 && !window.confirm(`Send this edit to ${row.email}? It goes out now.`)) return;
      const btn = t.closest("[data-ed-send]");
      btn.disabled = true;
      flash("sending…");
      try {
        // Save first, so the Worker sends exactly what is on screen.
        await saveRow(row, { shortlist: picksOf(row), note: row.note || "", status: "ready" });
        const { ok, out } = await authedPost("/api/edit-send", { id: row.id });
        if (!ok) throw new Error(out.error || "The email service returned an error.");
        await load();
        S.note = "";
        render();
      } catch (err) {
        console.error(err);
        btn.disabled = false;
        flash(err.message || "could not send.");
      }
    }
  }

  async function onChange(e) {
    const row = openRow();
    if (!row) return;
    const t = e.target;
    if (t.matches("[data-ed-file]")) { await uploadPhoto(row, Number(t.dataset.edFile), t.files && t.files[0]); return; }
    if (t.matches("[data-ed-status]")) {
      try { await saveRow(row, { status: t.value }); render(); } catch (err) { console.error(err); flash("could not save."); }
      return;
    }
    if (t.matches("[data-ed-pick]")) {
      const i = Number(t.dataset.edPick);
      const list = picksOf(row).slice();
      list[i] = { ...list[i], [t.dataset.k]: t.type === "checkbox" ? t.checked : t.value };
      row.shortlist = list;
      if (t.dataset.k === "include") render();
    }
  }
  function onInput(e) {
    const row = openRow();
    if (!row) return;
    const t = e.target;
    if (t.matches("[data-ed-note]")) row.note = t.value;
    if (t.matches("[data-ed-pq]")) {
      const l = document.getElementById("edPickerList");
      if (l) l.innerHTML = pickerListHTML(t.value);
      return;
    }
    if (t.matches("[data-ed-pick]") && (t.type === "text" || t.tagName === "TEXTAREA")) {
      const i = Number(t.dataset.edPick);
      const list = picksOf(row).slice();
      list[i] = { ...list[i], [t.dataset.k]: t.value };
      row.shortlist = list;
    }
  }

  let bound = false;
  function bind() {
    if (bound) return;
    bound = true;
    const el = main();
    el.addEventListener("click", onClick);
    el.addEventListener("change", onChange);
    el.addEventListener("input", onInput);
  }

  async function renderEdits() {
    bind();
    const tabs = document.getElementById("adminTabs");
    if (tabs) tabs.hidden = true;
    render();
    await load();
    render();
  }

  window.PodaEdits = { render: renderEdits };
})();
