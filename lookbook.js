/* ============================================================
   lookbook.js — Visual Studies index
   Reads the studies table and renders a study-card grid.
   ============================================================ */
(function () {
  "use strict";

  function esc(v) {
    return String(v ?? "")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  }

  function studyDate(s) {
    if (!s.date) return "";
    return new Date(s.date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  }

  function cover(s) {
    const url = s.coverImage || (Array.isArray(s.images) && s.images[0]) || "";
    return url
      ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" />`
      : `<div class="image-placeholder">poda</div>`;
  }

  // An entry named for its Instagram account reads as @handle. One with its
  // own brand title keeps that title.
  function entryTitle(s) {
    const handle = String(s.instagram || "").replace(/^@+/, "");
    const title = String(s.title || "").trim().replace(/^@+/, "");
    if (handle && (!title || title.toLowerCase() === handle.toLowerCase())) return "@" + handle;
    return s.title || "Untitled study";
  }

  function studyCard(s) {
    const href = s.kind && s.slug ? `/index/${encodeURIComponent(s.slug)}` : `study.html?id=${encodeURIComponent(s.id)}`;
    return `
      <a class="study-card${s.kind ? " study-card--entry" : ""}" href="${href}">
        <div class="study-card__image">${cover(s)}</div>
        <div class="study-card__meta">
          ${s.kind ? "" : `<span class="study-card__num">${s.studyNumber ? `Vol. ${esc(String(s.studyNumber).padStart(2, "0"))}` : "Visual Study"}${studyDate(s) ? ` · ${esc(studyDate(s))}` : ""}</span>`}
          <h2 class="study-card__title">${esc(s.kind ? entryTitle(s) : (s.title || "Untitled study"))}</h2>
          ${s.framing ? `<p class="study-card__framing">${esc(s.framing)}</p>` : ""}
        </div>
      </a>`;
  }

  /* ============================================================
     Folders. A folder is a row in the studies table with kind "folder":
       { id, kind:"folder", title, note, status, members:[id | slug | @handle, …] }
     It sits in the grid at the average date of its members, and opens as a
     window over the page with those entries grouped inside. See INDEX_FOLDERS.md.
     ============================================================ */
  function dateMs(s) {
    const t = Date.parse(s && s.date);
    return Number.isFinite(t) ? t : null;
  }

  // A member can be written as an entry id, its slug or its @handle.
  function resolveMembers(folder, entries) {
    const out = [];
    for (const raw of Array.isArray(folder.members) ? folder.members : []) {
      const key = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
      if (!key) continue;
      const hit = entries.find(e => String(e.id).toLowerCase() === key || String(e.slug || "").toLowerCase() === key)
        || entries.find(e => String(e.instagram || "").toLowerCase() === key);
      if (hit && !out.includes(hit)) out.push(hit);
    }
    return out;
  }

  // Small stable offsets from the id, so folders look scattered but never move between visits.
  function scatter(id) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const f = n => ((h >>> n) % 1000) / 1000 - 0.5;
    return `--dx:${Math.round(f(0) * 28)}px;--dy:${Math.round(f(7) * 24)}px;--rot:${(f(14) * 4).toFixed(1)}deg`;
  }

  function folderTile(folder, members) {
    const peek = members.slice(0, 3).map((m, i) => {
      const url = m.coverImage || (Array.isArray(m.images) && m.images[0]) || "";
      return url ? `<img class="idx-folder__peek idx-folder__peek--${i}" src="${esc(url)}" alt="" loading="lazy" decoding="async" />` : "";
    }).join("");
    return `
      <button type="button" class="idx-folder" data-folder="${esc(folder.id)}" style="${scatter(folder.id)}" aria-haspopup="dialog">
        <span class="idx-folder__art" aria-hidden="true">
          ${peek}
          <span class="idx-folder__back"></span>
          <span class="idx-folder__front"></span>
        </span>
        <span class="idx-folder__name">${esc(folder.title || "Folder")}</span>
        <span class="idx-folder__count">${members.length} ${members.length === 1 ? "pick" : "picks"}</span>
      </button>`;
  }

  let windowEl = null;
  let windowOpener = null;

  function closeFolder() {
    if (!windowEl) return;
    windowEl.remove();
    windowEl = null;
    document.body.style.overflow = "";
    if (windowOpener) windowOpener.focus();
  }

  function openFolder(folder, members, opener) {
    closeFolder();
    windowOpener = opener;
    windowEl = document.createElement("div");
    windowEl.className = "idx-win-root";
    windowEl.innerHTML = `
      <div class="idx-win" role="dialog" aria-modal="true" aria-label="${esc(folder.title || "Folder")}">
        <div class="idx-win__bar">
          <span class="idx-win__title">${esc(folder.title || "Folder")}</span>
          <span class="idx-win__count">${members.length} ${members.length === 1 ? "pick" : "picks"}</span>
          <button type="button" class="idx-win__close" data-win-close aria-label="Close">✕</button>
        </div>
        ${folder.note ? `<p class="idx-win__note">${esc(folder.note)}</p>` : ""}
        <div class="idx-win__body study-grid">${members.map(studyCard).join("")}</div>
      </div>`;
    windowEl.addEventListener("click", e => { if (e.target === windowEl || e.target.closest("[data-win-close]")) closeFolder(); });
    document.body.appendChild(windowEl);
    document.body.style.overflow = "hidden";
    windowEl.querySelector("[data-win-close]").focus();
  }

  document.addEventListener("keydown", e => { if (e.key === "Escape") closeFolder(); });

  async function load() {
    const grid = document.getElementById("lookbookGrid");
    const status = document.getElementById("lookbookStatus");
    if (!grid) return;

    let rows = [];
    try {
      rows = await window.PodaDB.getStudyRows();
    } catch (e) {
      if (status) status.textContent = "Could not load studies — try refreshing.";
      return;
    }
    const studies = rows.filter(s => s.kind !== "folder");
    const folders = rows.filter(s => s.kind === "folder" && s.status !== "draft");

    if (!studies.length) {
      grid.innerHTML = `<div class="empty-x-box">X</div>`;
      return;
    }

    // Each folder lands before the first entry that is older than the average date of its members.
    const placed = folders.map(f => {
      const members = resolveMembers(f, studies);
      const times = members.map(dateMs).filter(t => t !== null);
      const at = times.length ? times.reduce((a, b) => a + b, 0) / times.length : dateMs(f);
      return { folder: f, members, at };
    }).filter(x => x.members.length && x.at !== null);

    const tiles = [];
    const pending = placed.slice().sort((a, b) => b.at - a.at);
    for (const s of studies) {
      const t = dateMs(s);
      while (pending.length && t !== null && pending[0].at >= t) tiles.push({ f: pending.shift() });
      tiles.push({ s });
    }
    pending.forEach(f => tiles.push({ f }));

    // Keep folders apart: a folder that lands right after another slides one entry later.
    for (let i = 1; i < tiles.length; i++) {
      if (!(tiles[i].f && tiles[i - 1].f)) continue;
      let j = i + 1;
      while (j < tiles.length && tiles[j].f) j++;
      if (j >= tiles.length) break;
      tiles.splice(j, 0, tiles.splice(i, 1)[0]);   // move it just past the next entry
      i--;                                          // check the tile that took its place
    }

    const byId = new Map(placed.map(x => [x.folder.id, x]));
    grid.innerHTML = tiles.map(t => t.f ? folderTile(t.f.folder, t.f.members) : studyCard(t.s)).join("");
    grid.addEventListener("click", e => {
      const btn = e.target.closest("[data-folder]");
      if (!btn) return;
      const x = byId.get(btn.dataset.folder);
      if (x) openFolder(x.folder, x.members, btn);
    });
  }

  load();
})();
