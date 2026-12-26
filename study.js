/* ============================================================
   study.js — Visual Study detail
   Renders a controlled editorial rhythm: full-bleed images,
   optional captions, and links back to the related Market Note
   and drop (The Edit).
   ============================================================ */
(function () {
  "use strict";

  function esc(v) {
    return String(v ?? "")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  }

  // Full-size viewer for the grid: arrows or swipe-free buttons, Esc to close.
  function bindLightbox(grid, images, captions) {
    if (!grid || !images.length) return;
    let at = 0;
    let box = null;

    function show(i) {
      at = (i + images.length) % images.length;
      box.querySelector("img").src = images[at];
      box.querySelector(".lb__cap").textContent = captions[at] || "";
      box.querySelector(".lb__count").textContent = `${at + 1} / ${images.length}`;
    }
    function close() {
      if (!box) return;
      document.removeEventListener("keydown", onKey);
      box.remove();
      box = null;
      document.body.style.overflow = "";
    }
    function onKey(e) {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight") show(at + 1);
      else if (e.key === "ArrowLeft") show(at - 1);
    }
    function open(i) {
      box = document.createElement("div");
      box.className = "lb";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      box.innerHTML = `
        <button type="button" class="lb__close" aria-label="Close">×</button>
        ${images.length > 1 ? `<button type="button" class="lb__nav lb__nav--prev" aria-label="Previous">‹</button>
        <button type="button" class="lb__nav lb__nav--next" aria-label="Next">›</button>` : ""}
        <img alt="" />
        <p class="lb__cap"></p><p class="lb__count"></p>`;
      box.addEventListener("click", e => {
        if (e.target.closest(".lb__close") || e.target === box) close();
        else if (e.target.closest(".lb__nav--prev")) show(at - 1);
        else if (e.target.closest(".lb__nav--next")) show(at + 1);
      });
      document.body.appendChild(box);
      document.body.style.overflow = "hidden";
      document.addEventListener("keydown", onKey);
      show(i);
    }
    grid.addEventListener("click", e => {
      const item = e.target.closest(".sg__item");
      if (item) open(Number(item.dataset.i));
    });
  }

  // "more" opens the insight text under the links row; "close" or a second
  // click on "more" shuts it. Both are real buttons, so keyboard and touch work.
  function bindInsights(page) {
    const more = page.querySelector("#saeMore");
    const panel = page.querySelector("#saeInsights");
    if (!more || !panel) return;
    function set(open) {
      panel.hidden = !open;
      more.setAttribute("aria-expanded", open ? "true" : "false");
      more.textContent = open ? "less" : "more";
    }
    more.addEventListener("click", () => set(panel.hidden));
    page.querySelector("#saeLess").addEventListener("click", () => { set(false); more.focus(); });
    panel.addEventListener("keydown", e => { if (e.key === "Escape") { set(false); more.focus(); } });
  }

  // "share" opens the phone's share sheet, so the link goes straight to Messages
  // or any app. Where there is no share sheet it copies the link instead. The link
  // is the entry's own address, whose preview card the server writes.
  function bindShare(page, study, handle) {
    const btn = page.querySelector("#saeShare");
    if (!btn) return;
    const url = study.slug && study.status === "published"
      ? `${window.location.origin}/index/${encodeURIComponent(study.slug)}`
      : window.location.href;
    const name = handle && (!study.title || String(study.title).replace(/^@+/, "").toLowerCase() === handle.toLowerCase())
      ? "@" + handle : (study.title || "poda Index");
    let timer = null;
    function say(text) {
      btn.textContent = text;
      clearTimeout(timer);
      timer = setTimeout(() => { btn.textContent = "share"; }, 2200);
    }
    async function copy() {
      try { await navigator.clipboard.writeText(url); say("link copied"); }
      catch (e) { window.prompt("Copy this link", url); }
    }
    btn.addEventListener("click", async () => {
      if (navigator.share) {
        try { await navigator.share({ title: `${name} · poda Index`, url }); }
        catch (e) { if (!e || e.name !== "AbortError") await copy(); }
        return;
      }
      await copy();
    });
  }

  async function load() {
    const page = document.getElementById("studyPage");
    const status = document.getElementById("studyStatus");
    const topbar = document.getElementById("studyTopbar");

    // An entry opens at /index/<name> or at study.html?id=<id>.
    const fromPath = window.location.pathname.match(/^\/index\/([^/]+)/);
    const key = fromPath ? decodeURIComponent(fromPath[1]) : new URLSearchParams(window.location.search).get("id");
    if (!key) { status.textContent = "Study not found."; return; }

    let studies = [];
    try { studies = await window.PodaDB.getStudies(); } catch (e) { status.textContent = "Could not load."; return; }
    const study = studies.find(s => s.id === key || (s.slug && s.slug === key));
    if (!study) { status.textContent = "Study not found."; return; }

    document.title = `${study.title || "Visual Study"} — poda`;
    if (topbar) topbar.textContent = study.title || "Visual Study";

    // A date-only value (2026-12-08) is read from its parts, so no time zone slips it back a day.
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(study.date || ""));
    const dateObj = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) : new Date(study.date);
    const date = study.date && !Number.isNaN(dateObj.getTime())
      ? dateObj.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" })
      : "";

    const images = Array.isArray(study.images) ? study.images : [];
    const captions = Array.isArray(study.captions) ? study.captions : [];

    // A compact grid of small crops. Tapping one opens the full image.
    const figures = images.length ? `
      <div class="sg" id="studyGrid">${images.map((url, i) => `
        <figure class="sg__cell">
          <button type="button" class="sg__item" data-i="${i}" aria-label="View image ${i + 1} of ${images.length}">
            <img src="${esc(url)}" alt="" loading="lazy" decoding="async" />
          </button>
          ${captions[i] ? `<figcaption>${esc(captions[i])}</figcaption>` : ""}
        </figure>`).join("")}
      </div>` : "";

    // An Index entry is a brand or reference poda picked. It names where the
    // images come from, links to the Instagram, and says plainly that poda
    // does not sell it or vouch for it.
    const isEntry = !!study.kind;
    const handle = /^[A-Za-z0-9._]{1,30}$/.test(study.instagram || "") ? study.instagram : "";
    // The counted link only works for a published entry, because the redirect
    // reads the public entry. A draft, which only the admin can open, links
    // straight to the Instagram so it can be checked before publishing.
    const goHref = handle
      ? (study.slug && study.status === "published" ? `/go/${encodeURIComponent(study.slug)}` : `https://www.instagram.com/${handle}/`)
      : "";
    // The Instagram post this entry came from, when the admin kept its link.
    const postHref = /^https:\/\/www\.instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]+\/$/.test(study.sourceUrl || "") ? study.sourceUrl : "";
    const contact = window.PODA_CONTACT_EMAIL || "";
    const removeHref = contact
      ? `mailto:${contact}?subject=${encodeURIComponent(`Removal request: ${study.title || "Index entry"}`)}`
      : "";
    // Optional research the admin pasted in. The text is always in the page;
    // the "more" button only shows or hides it, so it is readable without a click.
    const insights = isEntry ? String(study.tracyInsights || "").trim() : "";
    const entryExtras = isEntry ? `
        <footer class="sae">
          <div class="sae__row">
            <span class="sae__links">
              ${goHref ? `<a class="sae__ig" href="${esc(goHref)}" target="_blank" rel="noopener">@${esc(handle)} <span>on Instagram ↗</span></a>` : ""}
              ${postHref ? `<a class="sae__ig" href="${esc(postHref)}" target="_blank" rel="noopener"><span>View the post ↗</span></a>` : ""}
              <button type="button" class="sae__share" id="saeShare">share</button>
            </span>
            ${insights ? `<button type="button" class="sae__more" id="saeMore" aria-expanded="false" aria-controls="saeInsights">more</button>` : ""}
          </div>
          ${insights ? `<div class="sae__insights" id="saeInsights" role="region" aria-label="More about ${esc(study.title || "this entry")}" hidden>
            <p class="sae__insights-text">${esc(insights)}</p>
            <button type="button" class="sae__more sae__more--close" id="saeLess">close</button>
          </div>` : ""}
          <p class="sae__fine">poda features brands it finds interesting. It does not sell their pieces and is not affiliated with them unless it says so.${removeHref ? ` Own this work? <a href="${esc(removeHref)}">Ask us to remove it</a>.` : ""}</p>
        </footer>` : "";

    const related = [];
    if (study.relatedNoteId) related.push(`<a class="product-link" href="note.html?id=${encodeURIComponent(study.relatedNoteId)}">Read the related note →</a>`);
    if (window.PODA_PUBLIC_FOLDERS && study.relatedDropId) related.push(`<a class="product-link" href="folder.html?id=${encodeURIComponent(study.relatedDropId)}">Open the folder →</a>`);

    page.innerHTML = `
      <article class="study-article">
        <header class="study-article__header">
          <p class="study-article__eyebrow">
            <a href="/index">← Index</a>
            <span>${isEntry ? esc(date) : `${study.studyNumber ? `Vol. ${esc(String(study.studyNumber).padStart(2, "0"))}` : "Visual Study"}${date ? ` · ${esc(date)}` : ""}`}</span>
          </p>
          <h1 class="study-article__title">${esc(study.title || "Untitled study")}</h1>
          ${study.framing ? `<p class="study-article__framing">${esc(study.framing)}</p>` : ""}
        </header>
        <div class="study-article__body">
          ${figures || `<p class="status-message">Imagery for this study is being prepared.</p>`}
        </div>
        ${entryExtras}
        ${related.length ? `<div class="study-article__related">${related.join("")}</div>` : ""}
      </article>`;
    bindLightbox(page.querySelector("#studyGrid"), images, captions);
    bindInsights(page);
    bindShare(page, study, handle);
  }

  load();
})();
