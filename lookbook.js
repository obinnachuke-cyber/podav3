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

  // A folder is named like a file with no extension: lowercase, no spaces ("Jil Sander" reads thisisjilsander).
  function folderName(folder) {
    const name = String(folder.title || "folder").toLowerCase().replace(/[^a-z0-9]+/g, "") || "folder";
    return name.startsWith("thisis") ? name : "thisis" + name;
  }

  function folderTile(folder, members) {
    return `
      <button type="button" class="idx-folder" data-folder="${esc(folder.id)}" style="${scatter(folder.id)}" aria-haspopup="dialog">
        <span class="idx-folder__art" aria-hidden="true">
          <span class="idx-folder__back"></span>
          <span class="idx-folder__front"></span>
        </span>
        <span class="idx-folder__name">${esc(folderName(folder))}</span>
        <span class="idx-folder__count">${members.length} ${members.length === 1 ? "pick" : "picks"}</span>
      </button>`;
  }

  /* —— Inquire about a specific piece. A small desktop-style window in the grid, drawn like the
     Shop and Inbox windows (same classes). The visitor names a piece and leaves an email. The
     email goes on file the way the Inquire links do it (an INQUIRY on the subscribers list, not
     mailed unless they tick the box), then their email app opens with the question ready to send. —— */
  const INQ_CLOSED_KEY = "poda:indexInquiryClosed";
  const inquiryClosed = () => { try { return sessionStorage.getItem(INQ_CLOSED_KEY) === "1"; } catch (e) { return false; } };
  const closeInquiry = () => { try { sessionStorage.setItem(INQ_CLOSED_KEY, "1"); } catch (e) { /* stays closed until reload */ } };

  function inquiryCard() {
    return `
      <article class="idx-inq" data-inq>
        <div class="shop-empty__card idx-inq__card" role="group" aria-labelledby="idxInqTitle">
          <div class="shop-empty__bar idx-inq__bar"><span>poda inquire</span><button type="button" class="idx-inq__close" data-inq-close aria-label="Close">×</button></div>
          <form class="shop-empty__body" data-inq-form novalidate>
            <div class="shop-empty__intro">
              <span class="shop-empty__folder" aria-hidden="true">
                <i class="fc fc--b4"></i><i class="fc fc--b3"></i><i class="fc fc--b2"></i><i class="fc fc--b1"></i>
                <span class="fc fc--front"><b class="ftab">Ask</b></span>
              </span>
              <div>
                <h2 class="shop-empty__line" id="idxInqTitle">Ask about a piece.</h2>
                <p class="shop-empty__sub">Tell us which one. We'll look into it.</p>
              </div>
            </div>
            <div class="idx-inq__fields">
              <input class="idx-inq__field" name="piece" type="text" maxlength="160" autocomplete="off" placeholder="Which piece?" aria-label="Which piece">
              <input class="idx-inq__field" name="email" type="email" autocomplete="email" placeholder="Email" aria-label="Email address">
              <button class="idx-inq__send" type="submit">Send</button>
            </div>
            <label class="idx-inq__consent"><input type="checkbox" name="notes"><span>Email me new arrivals and notes. Unsubscribe anytime.</span></label>
            <p class="idx-inq__msg" data-inq-msg role="status" aria-live="polite"></p>
          </form>
        </div>
      </article>`;
  }

  async function sendInquiry(form) {
    const msg = form.querySelector("[data-inq-msg]");
    const send = form.querySelector(".idx-inq__send");
    const piece = form.piece.value.trim();
    const email = form.email.value.trim().toLowerCase();
    const say = (text, bad) => { msg.textContent = text; msg.classList.toggle("idx-inq__msg--bad", !!bad); };
    if (!piece) { say("Say which piece.", true); form.piece.focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { say("Enter a valid email.", true); form.email.focus(); return; }
    send.disabled = true; send.textContent = "Sending…"; say("");

    // On file first. A saving problem must never stop someone from asking.
    try {
      if (window.PodaDB && typeof window.PodaDB.subscribe === "function") {
        await window.PodaDB.subscribe(form.notes.checked
          ? { email, source: "index-inquiry", about: piece, consentNote: "Index inquiry, opted in to notes." }
          : { email, source: "index-inquiry", status: "INQUIRY", consent: false, about: piece });
      }
    } catch (e) { console.error("Could not save the inquiry email:", e); }

    // Then the question itself, as an email ready to send.
    const to = window.PODA_CONTACT_EMAIL || "";
    const href = to ? `mailto:${to}?subject=${encodeURIComponent("poda — inquiry: " + piece)}&body=${encodeURIComponent(
      `Hi poda,\n\nI saw this on the Index and I'm looking for it:\n• ${piece}\n\nCan you help?\n\nThanks!`)}` : "";
    const card = form.closest("[data-inq]");
    card.classList.add("idx-inq--sent");
    form.innerHTML = `
      <div class="shop-empty__intro">
        <span class="shop-empty__folder" aria-hidden="true">
          <i class="fc fc--b4"></i><i class="fc fc--b3"></i><i class="fc fc--b2"></i><i class="fc fc--b1"></i>
          <span class="fc fc--front"><b class="ftab">Ask</b></span>
        </span>
        <div>
          <h2 class="shop-empty__line">Got it.</h2>
          <p class="shop-empty__sub">${href ? `Your email app should open with your question. If it does not, <a href="${esc(href)}">open it here</a>.` : "We will email you."}</p>
        </div>
      </div>`;
    if (href) window.location.href = href;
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
          <span class="idx-win__title">${esc(folderName(folder))}</span>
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

    // The inquire window sits three rows down. A folder takes two slots, an entry one, so the
    // spot depends on how many columns the grid has right now (2, 3 or 6).
    const columnCount = () => getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length || 2;
    const inquireSpot = cols => {
      let slots = 0;
      for (let i = 0; i < tiles.length; i++) {
        if (slots >= cols * 3) return i;
        slots += tiles[i].f ? 2 : 1;
      }
      return tiles.length;
    };
    let drawnCols = 0;
    const draw = () => {
      drawnCols = columnCount();
      const html = tiles.map(t => t.f ? folderTile(t.f.folder, t.f.members) : studyCard(t.s));
      if (!inquiryClosed()) html.splice(inquireSpot(drawnCols), 0, inquiryCard());
      grid.innerHTML = html.join("");
    };
    draw();

    // A different column count moves the window to the new "three rows down".
    let resizeTimer = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (columnCount() !== drawnCols && !grid.querySelector(".idx-inq--sent")) draw(); }, 150);
    });

    grid.addEventListener("click", e => {
      if (e.target.closest("[data-inq-close]")) { closeInquiry(); grid.querySelector("[data-inq]")?.remove(); return; }
      const btn = e.target.closest("[data-folder]");
      if (!btn) return;
      const x = byId.get(btn.dataset.folder);
      if (x) openFolder(x.folder, x.members, btn);
    });
    grid.addEventListener("submit", e => {
      const form = e.target.closest("[data-inq-form]");
      if (!form) return;
      e.preventDefault();
      sendInquiry(form);
    });
  }

  load();
})();
