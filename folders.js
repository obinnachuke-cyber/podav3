/* ============================================================
   folders.js — the public release-folder experience.

   One release = one biweekly folder (an `edits` row). It fills up over two
   weeks (Market Note, imagery, updates) and its products appear in Shop at
   the scheduled drop time.

   Whether a drop is open is decided by the DATABASE clock: the
   public_releases / public_products views only return a release's products
   once its drop time has passed (or it was manually launched). Nothing in
   this file is a gate — the JavaScript below only displays what the database
   returned, and re-asks at the moment a drop is due.

   One file, several pages, detected by the element present:
     • #homeFolders (retired)       — the old folder-desktop homepage; no page uses it now
     • #shopPage    (index.html)   — the release currently in Shop; the Shop is the homepage
     • #folderPage  (folder.html)  — one release: the drop with its Feed, or the countdown and Feed
     • #archiveGrid (archive.html) — past releases
   The admin reuses renderFolder() for its private preview.

   Requires: supabase.min.js, supabase-config.js, db.js, marketplace-db.js
   (tz.js optional: drop times then show in the release's own timezone)
   ============================================================ */
(function () {
  "use strict";

  // The ORIGINAL horizontal folder art — both share one 1024×1024 canvas,
  // so swapping between them never shifts the folder.
  const ART = {
    base:   "assets/folders/poda-folder.svg",
    unread: "assets/folders/poda-folder-unread.svg"
  };
  const SEEN_KEY = "poda:folderSeen:v1";
  const SELLER_LABELS = {
    consignor: "Private closet",
    brand:     "Independent brand",
    boutique:  "Boutique",
    poda:      "poda"
  };
  const MAX_TIMEOUT = 2147483000; // setTimeout's ceiling (~24.8 days)

  /* —— Small helpers —— */
  function esc(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  }

  function market() {
    return window.PodaMarketplace;
  }

  function folderName(folder) {
    return folder.number == null
      ? "Folder"
      : `Folder ${String(folder.number).padStart(3, "0")}`;
  }

  function fmtDate(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  function fmtDateTime(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " · " +
      d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }

  // "Nov 6, 9:00 AM EST" — in the release's own timezone when we know it.
  function fmtDrop(folder) {
    if (!folder.publish_at) return "";
    if (window.PodaTZ) return window.PodaTZ.formatInZone(folder.publish_at, folder.drop_timezone, true);
    return fmtDateTime(folder.publish_at);
  }

  // When this release's drop happened / will happen (ms), or NaN.
  function dropMoment(folder) {
    return Date.parse(folder.launched_at || folder.publish_at || "");
  }

  // The server clock minus this browser's clock, from a fresh response.
  function clockSkew(rows) {
    const server = rows && rows[0] ? Date.parse(rows[0].server_now) : NaN;
    return Number.isFinite(server) ? server - Date.now() : 0;
  }

  // Release lifecycle in visitor-facing words.
  function stateInfo(folder) {
    if (folder.status === "archived") return { mod: "closed", label: "Closed" };
    if (folder.drop_open) {
      return folder.is_shop
        ? { mod: "live", label: "In Shop now" }
        : { mod: "closed", label: "Dropped" };
    }
    const due = folder.publish_at ? Date.parse(folder.publish_at) : NaN;
    if (Number.isFinite(due)) return { mod: "open", label: `Open · drop ${fmtDate(folder.publish_at)}` };
    return { mod: "open", label: "Open" };
  }

  // Past = archived, or dropped and since replaced in Shop by a newer drop.
  function isPast(folder) {
    return folder.status === "archived" || (folder.drop_open && !folder.is_shop);
  }

  /* —— "New material" tracking. A single localStorage map of
     key → last-opened time (key is a folder id, "inbox" or "shop"). Storage
     can be blocked (private mode, embedded browsers); then we show no dots
     rather than a dot that can never clear. —— */
  function readSeen() {
    try {
      const raw = localStorage.getItem(SEEN_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
      return null; // storage unavailable
    }
  }

  function markSeen(key) {
    try {
      const seen = readSeen();
      if (!seen) return;
      seen[key] = new Date().toISOString();
      localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    } catch (e) { /* non-fatal */ }
  }

  // Shop shows a dot when a drop has happened since the visitor last looked.
  function isShopUnread(shop, seen) {
    if (!seen || !shop) return false;
    const opened = seen.shop ? Date.parse(seen.shop) : NaN;
    if (!Number.isFinite(opened)) return true;
    return (dropMoment(shop) || 0) > opened;
  }

  /* —— The folder art. The SVG canvas is square with generous padding, so a
     fixed-aspect window crops it to the folder (and the dot) — the asset
     files themselves stay untouched. —— */
  function folderArt(unread) {
    return `<span class="folder-art${unread ? " folder-art--unread" : ""}" aria-hidden="true">` +
      `<img src="${unread ? ART.unread : ART.base}" alt="" decoding="async" /></span>`;
  }

  // Release date for the Archive: the drop day, with the year.
  function fmtReleaseDate(folder) {
    const t = dropMoment(folder);
    if (!Number.isFinite(t)) return "";
    return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  function folderTile(folder) {
    const name = folderName(folder);
    const released = fmtReleaseDate(folder);
    return `
      <a class="folder-tile" href="folder.html?id=${encodeURIComponent(folder.id)}" aria-label="${esc(`${name}, ${folder.title}`)}">
        ${folderArt(false)}
        <span class="folder-tile__no">${esc(name)}</span>
        <span class="folder-tile__label">${esc(folder.title)}</span>
        ${released ? `<span class="folder-tile__date">${esc(released)}</span>` : ""}
      </a>`;
  }

  // Swap a static tile between the plain and red-dot folder art.
  function setUnread(tile, unread) {
    if (!tile) return;
    const art = tile.querySelector(".folder-art");
    const img = art && art.querySelector("img");
    if (img) img.src = unread ? ART.unread : ART.base;
    if (art) art.classList.toggle("folder-art--unread", unread);
    const name = tile.dataset.name || "";
    tile.setAttribute("aria-label", unread ? `${name} — new material` : name);
    // The 3D folder homepage: raise the red stack on this folder and mark its
    // index entry.
    tile.classList.toggle("is-unread", !!unread);
    const scene = document.querySelector(`[data-scene="${tile.dataset.folder}"]`);
    if (scene) scene.classList.toggle("is-unread", !!unread);
  }

  // Hovering or focusing a folder in the 3D scene lights its index entry, and
  // the other way round, so the two always read as one control.
  function bindFolderScene(root) {
    if (!root) return;
    const targets = root.querySelectorAll("[data-scene], [data-folder]");
    const keyOf = el => el.dataset.scene || el.dataset.folder;
    const set = (key, on) => {
      root.querySelectorAll("[data-scene], [data-folder]").forEach(el => {
        if (keyOf(el) === key) el.classList.toggle("is-active", on);
      });
    };
    targets.forEach(el => {
      const key = keyOf(el);
      el.addEventListener("mouseenter", () => set(key, true));
      el.addEventListener("mouseleave", () => set(key, false));
      el.addEventListener("focus", () => set(key, true));
      el.addEventListener("blur", () => set(key, false));
    });
  }

  // Touch: slide a finger across the row and each folder lifts and fans open
  // as the finger passes over it, with a light buzz where the phone supports
  // it and a slight tilt of the whole row toward the finger. Lifting the
  // finger leaves the last folder raised and its index entry lit; a plain
  // tap still opens a folder straight away. Vertical drags are left to the
  // browser (touch-action: pan-y in style.css), so the page still scrolls.
  function bindFolderDrag(root) {
    const scene = root && root.querySelector(".fscene");
    const row = scene && scene.querySelector(".frow");
    if (!scene || !row) return;

    const DRAG_THRESHOLD = 8;   // px of sideways travel before a touch counts as a drag
    const MAX_TILT = 7;         // degrees the row turns from one edge to the other
    let down = null;            // the touch in progress: { id, x }
    let dragging = false;
    let lastKey = null;
    let swallowClick = false;   // a finished drag must not also open a folder

    const setActive = key => {
      root.querySelectorAll("[data-scene], [data-folder]").forEach(el => {
        const k = el.dataset.scene || el.dataset.folder;
        el.classList.toggle("is-active", !!key && k === key);
      });
    };
    const stackAt = (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el && el.closest ? el.closest(".fstack") : null;
    };
    const tiltTo = x => {
      const box = scene.getBoundingClientRect();
      const ratio = box.width ? (x - box.left) / box.width - 0.5 : 0;
      row.style.setProperty("--tilt", `${Math.max(-0.5, Math.min(0.5, ratio)) * 2 * MAX_TILT}deg`);
    };

    scene.addEventListener("pointerdown", e => {
      if (e.pointerType === "mouse") return;   // mouse keeps the hover behaviour
      down = { id: e.pointerId, x: e.clientX };
      dragging = false;
    });

    scene.addEventListener("pointermove", e => {
      if (!down || e.pointerId !== down.id) return;
      if (!dragging && Math.abs(e.clientX - down.x) < DRAG_THRESHOLD) return;
      dragging = true;
      tiltTo(e.clientX);
      const stack = stackAt(e.clientX, e.clientY);
      const key = stack ? stack.dataset.scene : null;
      if (key && key !== lastKey) {
        lastKey = key;
        setActive(key);
        if (navigator.vibrate) navigator.vibrate(8);
      }
    });

    const end = e => {
      if (!down || e.pointerId !== down.id) return;
      if (dragging) {
        swallowClick = true;
        setTimeout(() => { swallowClick = false; }, 350);
        row.style.setProperty("--tilt", "0deg");
      }
      down = null;
      dragging = false;
    };
    scene.addEventListener("pointerup", end);
    scene.addEventListener("pointercancel", end);

    // Capture phase, so it runs before the folder link's own navigation.
    scene.addEventListener("click", e => {
      if (swallowClick) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }

  function setSub(tile, text) {
    const el = tile && tile.querySelector(".folder-tile__state");
    if (el && text) el.textContent = text;
  }

  // The next drop still to come: open, scheduled for a future moment.
  function pickUpcoming(folders, nowMs) {
    return folders
      .filter(f => !f.drop_open && f.status !== "archived" && f.publish_at && Date.parse(f.publish_at) > nowMs)
      .sort((a, b) => Date.parse(a.publish_at) - Date.parse(b.publish_at))[0] || null;
  }

  /* ============================================================
     Homepage — five fixed folders (markup lives in index.html so the links
     work with no JS). This only adds live state: what is in Shop, the
     past-release count, and the red dot on Shop and Inbox.
     ============================================================ */
  async function bootHome(root) {
    const tile = key => root.querySelector(`[data-folder="${key}"]`);
    let folders, activity;
    try {
      [folders, activity] = await Promise.all([
        market().getPublicFolders(),
        market().getPublicActivity()
      ]);
    } catch (error) {
      console.error("Could not load folders:", error);
      return; // the static folders still work
    }

    const seen = readSeen();
    const shop = folders.find(f => f.is_shop) || null;
    const upcoming = pickUpcoming(folders, Date.now() + clockSkew(folders));

    setSub(tile("shop"), shop
      ? `${folderName(shop)} · In Shop now`
      : upcoming ? `Next drop ${fmtDate(upcoming.publish_at)}` : "Opening soon");
    setUnread(tile("shop"), isShopUnread(shop, seen));

    const past = folders.filter(isPast).length;
    setSub(tile("archive"), past ? `${past} past release${past === 1 ? "" : "s"}` : "Past releases");

    const inboxOpened = seen && seen.inbox ? Date.parse(seen.inbox) : NaN;
    setUnread(tile("inbox"), !!seen && activity.inbox > 0 && !(inboxOpened >= activity.inbox));
  }

  /* ============================================================
     Archive — past releases
     ============================================================ */
  async function bootArchive(mount) {
    let folders;
    try {
      folders = (await market().getPublicFolders()).filter(isPast);
    } catch (error) {
      console.error("Could not load folders:", error);
      mount.innerHTML = `<p class="status-message">Could not load the archive — try refreshing.</p>`;
      return;
    }
    mount.innerHTML = folders.length
      ? folders.map(folderTile).join("")
      : `<p class="status-message">Nothing archived yet. Finished releases are kept here, complete with their writing, imagery and drop.</p>`;
  }

  /* ============================================================
     Release rendering (shared by the folder page, Shop and admin preview)
     ============================================================ */
  function draftChip(isDraft, text) {
    return isDraft ? `<span class="folder-chip">${esc(text || "Draft")}</span>` : "";
  }

  function noteRow(note) {
    const thumb = note.coverImage
      ? `<img src="${esc(note.coverImage)}" alt="" loading="lazy" decoding="async" />`
      : `<div class="inbox-thumb__placeholder"></div>`;
    const cat = String(note.category || "").toLowerCase();
    const tag = cat ? `<span class="inbox-row__tag inbox-row__tag--${esc(cat)}">${esc(cat.toUpperCase())}</span>` : "";
    const date = note.publishedAt || note.createdAt;
    return `
      <a class="inbox-row" href="note.html?id=${encodeURIComponent(note.id)}">
        <div class="inbox-thumb">${thumb}</div>
        <div class="inbox-row__body">
          <span class="inbox-row__from">${note.issueNumber ? `No. ${esc(String(note.issueNumber))}` : "poda"} ${tag} ${draftChip(note.status !== "published")}</span>
          <span class="inbox-row__title">${esc(note.title || "Untitled")}</span>
          ${note.subtitle ? `<span class="inbox-row__preview">${esc(note.subtitle)}</span>` : ""}
        </div>
        <span class="inbox-row__date">${esc(date ? fmtDate(date) : "")}</span>
      </a>`;
  }

  function studyCard(study) {
    const images = Array.isArray(study.images) ? study.images : [];
    const url = study.coverImage || images[0] || "";
    const img = url
      ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" />`
      : `<div class="image-placeholder">poda</div>`;
    return `
      <a class="study-card" href="study.html?id=${encodeURIComponent(study.id)}">
        <div class="study-card__image">${img}</div>
        <div class="study-card__meta">
          <span class="study-card__num">${images.length} image${images.length === 1 ? "" : "s"} ${draftChip(study.status !== "published")}</span>
          <h3 class="study-card__title">${esc(study.title || "Untitled")}</h3>
          ${study.framing ? `<p class="study-card__framing">${esc(study.framing)}</p>` : ""}
        </div>
      </a>`;
  }

  function updateItem(update) {
    const image = update.image_path
      ? `<img class="folder-update__image" src="${esc(market().noteMediaUrl(update.image_path))}" alt="" loading="lazy" decoding="async" />`
      : "";
    return `
      <li class="folder-update">
        <span class="folder-update__meta">poda · ${esc(fmtDateTime(update.created_at))} ${draftChip(update.published === false)}</span>
        <p class="folder-update__body">${esc(update.body)}</p>
        ${image}
      </li>`;
  }

  function formatPrice(product) {
    if (product.price_cents == null) return "";
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency: product.currency || "USD", maximumFractionDigits: 0
    }).format(product.price_cents / 100);
  }

  function sellerLabel(product) {
    return product.supplier_name || SELLER_LABELS[product.supplier_type] || "";
  }

  function inquiryHref(folder, product) {
    const email = window.PODA_CONTACT_EMAIL || "";
    const what = [product.brand, product.title].filter(Boolean).join(" ");
    if (!email) return `https://instagram.com/${window.PODA_INSTAGRAM || "podacapital"}`;
    const subject = `poda — ${folderName(folder)}: ${what}`;
    const body = `Hi poda,\n\nI'm interested in this piece from ${folderName(folder)}:\n• ${what}\n` +
      (formatPrice(product) ? `• ${formatPrice(product)}\n` : "") + `\nIs it still available?\n\nThanks!`;
    return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  // An Index tile or the line above the grid: a mail to poda about an item that
  // is not poda's own. Without an address it falls back to Instagram.
  function indexInquiryHref(folder, study) {
    const email = window.PODA_CONTACT_EMAIL || "";
    if (!email) return `https://instagram.com/${window.PODA_INSTAGRAM || "podacapital"}`;
    const handle = study ? String(study.instagram || "").replace(/^@+/, "") : "";
    const name = study ? (handle ? "@" + handle : (study.title || "an item")) : "";
    const link = study && study.kind && study.slug ? `${window.location.origin}/index/${encodeURIComponent(study.slug)}` : "";
    const subject = `poda — ${folderName(folder)} Index${name ? ": " + name : ""}`;
    const body = study
      ? `Hi poda,\n\nI saw this in the Index for ${folderName(folder)}:\n• ${name}\n${link ? "• " + link + "\n" : ""}\nCan you tell me more, or help me find it?\n\nThanks!`
      : `Hi poda,\n\nI have a question about ${folderName(folder)} and its Index.\n\nThanks!`;
    return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  // The pieces on the page, by product id, so a click on a card can open its
  // detail view. Filled in as the cards are drawn.
  const PIECES = new Map();

  // Buy buttons are off for visitors until PODA_CHECKOUT_ENABLED is true in
  // supabase-config.js. For testing, opening any page with ?checkout_test=1
  // turns Buy on in that one browser tab and ?checkout_test=0 turns it off.
  // This only shows or hides the button. The server decides what can be bought.
  // True in a tab opened with ?checkout_test=1. Only then do error messages
  // include the technical reason, so a visitor never sees it.
  function checkoutTestMode() {
    try { return sessionStorage.getItem("poda:checkoutTest") === "1"; }
    catch (e) { return false; }
  }

  function checkoutOn() {
    if (window.PODA_CHECKOUT_ENABLED === true) return true;
    try {
      const flag = new URLSearchParams(window.location.search).get("checkout_test");
      if (flag === "1") sessionStorage.setItem("poda:checkoutTest", "1");
      if (flag === "0") sessionStorage.removeItem("poda:checkoutTest");
      return sessionStorage.getItem("poda:checkoutTest") === "1";
    } catch (e) {
      return false;   // storage blocked: stay on Inquire
    }
  }

  // One product card, used identically in Shop, on a release page and in the
  // admin preview, so available / sold / unavailable look the same everywhere.
  function productCard(folder, product, opts) {
    const availability = product.availability || (product.is_available ? "available" : "unavailable");
    const available = availability === "available";
    const labels = { available: "Available", held: "Held", sold: "Sold", unavailable: "Unavailable" };
    const path = Array.isArray(product.image_paths) ? product.image_paths[0] : "";
    const img = path
      ? `<img src="${esc(market().productImageUrl(path))}" alt="${esc(product.title || "")}" loading="lazy" decoding="async" />`
      : `<div class="image-placeholder">poda</div>`;
    const details = formatPrice(product);
    const seller = sellerLabel(product);
    const preview = opts && opts.preview;
    // The photo and the name open the detail view. Not in the admin's private
    // preview, which has no product ids.
    const openable = !preview && !!product.product_id;
    if (openable) PIECES.set(product.product_id, { folder, product });
    const openAttrs = openable
      ? ` data-open="${esc(product.product_id)}" role="button" tabindex="0" aria-label="${esc(`View details: ${product.title || "Untitled"}`)}"`
      : "";
    return `
      <article class="catalog-card${available ? "" : " catalog-card--sold"}" data-availability="${esc(availability)}">
        <div class="catalog-card__image${path ? "" : " catalog-card__image--empty"}${available ? "" : " catalog-card__image--sold"}"${openAttrs}>
          ${img}
          <span class="catalog-card__status catalog-card__status--${available ? "available" : "sold"}">${labels[availability]}</span>
        </div>
        <div class="catalog-card__meta">
          <div class="catalog-card__meta-row">
            <span class="catalog-card__brand">${esc(product.brand || seller)}</span>
            ${product.brand && seller ? `<span class="catalog-card__id">${esc(seller)}</span>` : ""}
          </div>
          <h3 class="catalog-card__name"${openAttrs}>${esc(product.title || "Untitled")}</h3>
          ${details ? `<p class="catalog-card__details">${esc(details)}</p>` : ""}
          ${available && !preview ? (checkoutOn() && product.product_id && product.checkout_allowed !== false ? `
          <div class="catalog-card__actions">
            <button type="button" class="folder-buy" data-buy="${esc(product.product_id)}">Buy →</button>
            <a class="product-link folder-inquire" href="${esc(inquiryHref(folder, product))}">Ask a question</a>
          </div>` : `<a class="product-link folder-inquire" href="${esc(inquiryHref(folder, product))}">Inquire →</a>`) : ""}
        </div>
      </article>`;
  }

  // The drop is the culmination: until the database says it is open the
  // products are not returned at all, so this only renders what it was given.
  function dropSection(folder, products, opts) {
    const preview = opts && opts.preview;
    if (preview) {
      const when = folder.publish_at ? `at ${fmtDrop(folder)}` : "when a drop is scheduled";
      return `
        <p class="folder-banner">Preview — these products are private and appear in Shop ${esc(when)}.</p>
        ${products.length
          ? `<div class="items-grid">${products.map(p => productCard(folder, p, opts)).join("")}</div>`
          : `<p class="status-message">No products selected yet.</p>`}`;
    }
    if (folder.drop_open) {
      return products.length
        ? `<div class="items-grid">${products.map(p => productCard(folder, p)).join("")}</div>`
        : `<p class="status-message">The drop is live — pieces are being placed.</p>`;
    }
    if (folder.status === "archived") {
      return `<p class="folder-locked">This release is closed. Its drop never opened.</p>`;
    }
    const when = folder.publish_at
      ? `The drop opens ${fmtDrop(folder)}.`
      : "The drop date hasn't been set yet.";
    return `
      <div class="folder-locked">
        <span class="folder-locked__label">Locked</span>
        <p>${esc(when)} Pieces from invited sellers, brands, boutiques and private closets will appear in Shop.</p>
      </div>`;
  }

  function section(id, number, title, bodyHTML, countText) {
    return `
      <section class="folder-section" id="${id}">
        <div class="section-bar">
          <span class="section-bar__label">${String(number).padStart(2, "0")}</span>
          <span class="section-bar__title">${esc(title)}</span>
          ${countText ? `<span class="folder-section__count">${esc(countText)}</span>` : ""}
        </div>
        ${bodyHTML}
      </section>`;
  }

  // opts.preview: render the release as the admin sees it — drafts included
  // and flagged, products shown before the drop. Public pages never pass it.
  function renderFolder(mount, folder, content, opts) {
    const preview = !!(opts && opts.preview);
    const state = stateInfo(folder);
    const notes = content.notes.slice().sort((a, b) =>
      (Date.parse(b.publishedAt || b.createdAt) || 0) - (Date.parse(a.publishedAt || a.createdAt) || 0));
    const { studies, updates, products } = content;

    // Contents list: only sections that have material, plus the drop.
    const parts = [];
    if (notes.length) parts.push({
      id: "notes", title: notes.length === 1 ? "Market Note" : "Market Notes",
      count: String(notes.length),
      html: `<div class="inbox-list">${notes.map(noteRow).join("")}</div>`
    });
    if (studies.length) parts.push({
      id: "imagery", title: "Index", count: String(studies.length),
      html: `<div class="study-grid">${studies.map(studyCard).join("")}</div>`
    });
    if (updates.length) parts.push({
      id: "updates", title: "Updates", count: String(updates.length),
      html: `<ul class="folder-updates">${updates.map(updateItem).join("")}</ul>`
    });
    parts.push({
      id: "drop", title: "The Drop",
      count: (folder.drop_open || preview) ? String(products.length) : state.label,
      html: dropSection(folder, products, opts)
    });

    const index = parts.map((p, i) =>
      `<a href="#${p.id}"><span>${String(i + 1).padStart(2, "0")}</span>${esc(p.title)}<em>${esc(p.count)}</em></a>`
    ).join("");

    const justOpened = parts.length === 1 && state.mod === "open" && !preview
      ? `<p class="status-message">This release was just opened. Material arrives over the next two weeks — check back.</p>`
      : "";

    mount.innerHTML = `
      <article class="folder-page">
        ${preview || (opts && opts.landing) ? "" : `<a class="folder-page__back" href="index.html">← Home</a>`}
        <header class="folder-head">
          ${folderArt(false)}
          <div class="folder-head__text">
            <p class="folder-head__no">${esc(folderName(folder).toUpperCase())}
              <span class="folder-state folder-state--${state.mod}">${esc(state.label)}</span></p>
            <h1 class="folder-head__title">${esc(folder.title)}</h1>
            ${folder.standfirst ? `<p class="folder-head__standfirst">${esc(folder.standfirst)}</p>` : ""}
          </div>
        </header>
        <nav class="folder-index" aria-label="Contents">${index}</nav>
        ${justOpened}
        ${parts.map((p, i) => section(p.id, i + 1, p.title, p.html, p.count)).join("")}
      </article>`;
  }

  /* ============================================================
     Folder page — folder.html?id=…
     ============================================================ */
  // The header is drawn by layout.js, which may finish before or after the
  // release loads, so keep looking for the link for a couple of seconds.
  function markNavSection(href) {
    if (!href) return;
    let tries = 0;
    const timer = setInterval(() => {
      const link = document.querySelector(`.site-nav a[href="${href}"]`);
      if (link) {
        link.classList.add("is-active");
        link.setAttribute("aria-current", "page");
        clearInterval(timer);
      } else if (++tries > 20) clearInterval(timer);
    }, 100);
  }

  async function bootFolder(mount) {
    const notFound = message => {
      mount.innerHTML = `
        <div class="product-error">
          <p>${esc(message)}</p>
          <a class="product-link" href="index.html">← Home</a>
        </div>`;
    };

    let folder = null;
    try {
      const id = new URLSearchParams(window.location.search).get("id");
      folder = id ? await market().getPublicFolder(id) : null;
    } catch (error) {
      console.error("Could not load folder:", error);
      notFound("Could not load this release — try refreshing.");
      return;
    }
    if (!folder) { notFound("This release isn't available."); return; }

    // Light up the header link this release belongs to: Shop while it is in
    // Shop, Archive once it is past. A release still being built lights none.
    markNavSection(folder.drop_open && folder.is_shop ? "index.html?view=shop" : isPast(folder) ? "archive.html" : "");

    document.title = `${folderName(folder)} — ${folder.title} — poda`;
    let content = { notes: [], studies: [], updates: [], products: [] };
    try { content = await market().getPublicFolderContent(folder.id); }
    catch (error) { console.error("Could not load the folder content:", error); }

    // The same layouts as the homepage: a folder with an open drop shows the
    // drop and a Feed (live if it is in Shop, past if not); a folder whose drop
    // has not opened shows the countdown and the feed.
    const isPastFolder = folder.status === "archived" || (folder.drop_open && !folder.is_shop);
    const back = isPastFolder
      ? `<a class="folder-page__back" href="archive.html">← Archive</a>`
      : `<a class="folder-page__back" href="index.html">← Home</a>`;
    bindFeedUI(mount);
    if (folder.drop_open) {
      mount.innerHTML = liveFolderHTML(folder, content, { kind: folder.is_shop ? "live" : "past", back });
      markSeen(folder.id);
      openPieceFromUrl();
    } else {
      mountBuilding(mount, folder, content, clockSkew([folder]), { back });
    }
    applyFeedHash(mount);
  }

  /* ============================================================
     Feed — the one stream that carries a folder's updates, notes and image
     sets, newest first. Every post reads as a file: .txt for an update,
     .doc for a note, .jpg for an image set. On the live page it opens from a
     Feed bar (a sheet on a phone, a side panel on desktop); on the building
     page it is the page. Everything shown here is already public data.
     ============================================================ */
  function pad(n, width) { return String(n).padStart(width, "0"); }

  function ts(value) {
    const t = Date.parse(value || "");
    return Number.isFinite(t) ? t : 0;
  }

  // "new-work-uniform": a safe, short piece of a filename.
  function fileSlug(text, max) {
    return String(text || "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
      .slice(0, max || 28).replace(/-+$/, "");
  }

  // Notes and sets store date-only strings; showing those through a timezone
  // would slip them back a day, so they are formatted from their parts.
  function fmtStamp(iso) {
    if (!iso) return "";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
    if (m) {
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
        .toLocaleDateString("en-US", { month: "short", day: "numeric" });
    }
    return fmtDateTime(iso);
  }

  // When the drop opened (a manual launch wins over the scheduled time).
  function fmtOpened(folder) {
    const iso = folder.launched_at || folder.publish_at;
    if (!iso) return "";
    if (window.PodaTZ) return window.PodaTZ.formatInZone(iso, folder.drop_timezone, true);
    return fmtDateTime(iso);
  }

  // Plain-text pieces of a note's published HTML, for the in-feed preview.
  // The HTML is only parsed into an inert document and read as text.
  function notePreview(note) {
    let thesis = "";
    let paras = [];
    if (note.websiteHtml) {
      try {
        const doc = new DOMParser().parseFromString(note.websiteHtml, "text/html");
        const th = doc.querySelector("[data-poda-thesis] .note-article__thesis-body");
        thesis = th ? th.textContent.trim() : "";
        doc.querySelectorAll("[data-poda-thesis]").forEach(el => el.remove());
        paras = Array.from(doc.querySelectorAll("p")).map(p => p.textContent.trim()).filter(Boolean);
      } catch (e) { /* fall back to the plain body below */ }
    }
    if (!paras.length && note.body) {
      paras = String(note.body).split(/\n+/).map(s => s.trim()).filter(Boolean);
    }
    const words = (thesis + " " + paras.join(" ")).trim().split(/\s+/).filter(Boolean).length;
    let excerpt = paras.join(" ");
    if (excerpt.length > 340) excerpt = excerpt.slice(0, 340).replace(/\s+\S*$/, "") + "…";
    return { thesis, excerpt, minutes: words ? Math.max(1, Math.round(words / 220)) : 0 };
  }

  /* —— Lookbook grid with gaps. The images fill a grid in order, but now and
     then a cell is skipped so white space opens up. The pattern comes from a
     seed (the set's id), so a set always looks the same, on every visit and
     every device. At most cols - 1 cells are skipped at a time, so a whole row
     is never left blank. —— */
  const LOOKBOOK_MAX = 9;

  function seededRandom(seed) {
    let h = 2166136261;
    const str = String(seed);
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return function () {
      h += 0x6D2B79F5;
      let t = h;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Where each of `count` images sits: { col, row }, both starting at 1.
  function lookbookCells(count, cols, seed) {
    const rand = seededRandom(seed);
    const cells = [];
    let pos = 0;
    for (let i = 0; i < count; i++) {
      // After the first image, sometimes leave one cell (less often two) empty.
      if (i > 0 && rand() < 0.3) pos += Math.min(cols - 1, rand() < 0.2 ? 2 : 1);
      cells.push({ col: (pos % cols) + 1, row: Math.floor(pos / cols) + 1 });
      pos++;
    }
    return cells;
  }

  // One list from three kinds of post. seenMs is null when this browser cannot
  // store anything, in which case nothing is marked new.
  function buildFeed(content, seenMs) {
    const entries = [];
    (content.updates || [])
      .slice().sort((a, b) => ts(a.created_at) - ts(b.created_at))
      .forEach((u, i) => entries.push({
        type: "updates", ext: "txt", iso: u.created_at, date: ts(u.created_at),
        name: `update_${pad(i + 1, 2)}.txt`, update: u
      }));
    (content.notes || []).forEach(n => {
      const iso = n.publishedAt || n.createdAt;
      entries.push({
        type: "notes", ext: "doc", iso, date: ts(iso), note: n,
        name: `note_${n.issueNumber ? pad(n.issueNumber, 3) + "_" : ""}${fileSlug(n.slug || n.title, 34) || "untitled"}.doc`
      });
    });
    (content.studies || []).forEach(s => {
      const iso = s.date || s.createdAt;
      entries.push({
        type: "lookbook", ext: "idx", iso, date: ts(iso), study: s,
        // Entries carry a day, not a time. Within a day, the later-added entry has
        // the higher releaseOrder, and one without an order is the newest.
        order: s.releaseOrder == null ? Infinity : Number(s.releaseOrder) || 0,
        name: `index${s.studyNumber ? "_" + pad(s.studyNumber, 2) : ""}_${fileSlug(s.title, 30) || "untitled"}.idx`
      });
    });
    // Newest first. Same-day Index entries fall back to the order they were added.
    entries.sort((a, b) => (b.date - a.date) || ((b.order || 0) === (a.order || 0) ? 0 : (b.order || 0) > (a.order || 0) ? 1 : -1));
    entries.forEach(e => { e.isNew = seenMs != null && e.date > seenMs; });
    return entries;
  }

  function feedSeenMs(folder) {
    const seen = readSeen();
    if (!seen) return null;
    const t = seen["feed:" + folder.id] ? Date.parse(seen["feed:" + folder.id]) : 0;
    return Number.isFinite(t) ? t : 0;
  }

  function feedEntryHTML(e) {
    const head = `
      <div class="ff-eh">
        <span class="ff-x ff-x--${e.ext}">${e.ext.toUpperCase()}</span>
        <span class="ff-fn">${esc(e.name)}</span>
        <time>${esc(fmtStamp(e.iso))}</time>
        ${e.isNew ? `<em class="ff-new">NEW</em>` : ""}
      </div>`;
    const cls = `ff-entry${e.isNew ? " is-new" : ""}`;

    if (e.update) {
      const u = e.update;
      const img = u.image_path
        ? `<img class="ff-upimg" src="${esc(market().noteMediaUrl(u.image_path))}" alt="" loading="lazy" decoding="async" />`
        : "";
      return `<article class="${cls}" data-type="updates">${head}<p class="ff-tx">${esc(u.body)}</p>${img}</article>`;
    }

    if (e.note) {
      const n = e.note;
      const p = notePreview(n);
      const cat = String(n.category || "").toUpperCase();
      const href = `note.html?id=${encodeURIComponent(n.id)}`;
      let lead = n.subtitle || p.excerpt || "";
      if (lead.length > 160) lead = lead.slice(0, 160).replace(/\s+\S*$/, "") + "…";
      const hasPreview = !!(p.thesis || p.excerpt);
      return `
        <article class="${cls}" data-type="notes">${head}
          <div class="ff-nb">
            ${cat ? `<span class="ff-tag">${esc(cat)}</span>` : ""}
            <h3 class="ff-nt">${esc(n.title || "Untitled")}</h3>
            ${lead ? `<p class="ff-nl">${esc(lead)}</p>` : ""}
            ${hasPreview ? `
            <div class="ff-prev" hidden>
              ${p.thesis ? `<div class="ff-thesis"><b>THESIS</b><p>${esc(p.thesis)}</p></div>` : ""}
              ${p.excerpt ? `<p class="ff-ex">${esc(p.excerpt)}</p>` : ""}
              <a class="ff-cta" href="${href}"><span>Open full note</span><span aria-hidden="true">→</span></a>
            </div>` : ""}
          </div>
          <div class="ff-ef">
            <span>${p.minutes ? `${p.minutes} min` : ""}</span>
            ${hasPreview
              ? `<button type="button" class="ff-toggle" aria-expanded="false">Preview ▾</button>`
              : `<a href="${href}">Open note →</a>`}
          </div>
        </article>`;
    }

    // An index post: its images laid out on a grid, with some cells left
    // empty on purpose. One image (or none) is shown as a single wide picture.
    const s = e.study;
    const images = (Array.isArray(s.images) ? s.images : []).filter(Boolean);
    const shown = images.slice(0, LOOKBOOK_MAX);
    // An Index entry has its own short link; a plain set opens by id.
    const href = s.kind && s.slug ? `/index/${encodeURIComponent(s.slug)}` : `study.html?id=${encodeURIComponent(s.id)}`;
    const handle = /^[A-Za-z0-9._]{1,30}$/.test(s.instagram || "") ? s.instagram : "";
    let visual;
    if (shown.length <= 1) {
      const url = shown[0] || s.coverImage || "";
      visual = `<a class="ff-im" href="${href}">${url
        ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" />`
        : `<span class="ff-im__empty">poda</span>`}</a>`;
    } else {
      const cols = shown.length >= 4 ? 3 : 2;
      const cells = lookbookCells(shown.length, cols, s.id || s.title);
      visual = `<div class="ff-lb" style="--cols:${cols}">${shown.map((url, i) =>
        `<a class="ff-lb__i" href="${href}" style="grid-column:${cells[i].col};grid-row:${cells[i].row}">` +
        `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" /></a>`).join("")}</div>`;
    }
    const more = images.length > shown.length ? ` · ${images.length - shown.length} more` : "";
    return `
      <article class="${cls}" data-type="lookbook">${head}
        ${visual}
        <p class="ff-cap">${esc(s.title || "Untitled")}${s.framing ? ` · ${esc(s.framing)}` : ""}${handle ? ` · @${esc(handle)}` : ""}</p>
        <p class="ff-files">${shown.slice(0, 4).map((_, i) => `image_${pad(i + 1, 2)}.jpg`).join("  ")}${shown.length > 4 ? "  …" : ""}</p>
        <div class="ff-ef"><span>${images.length} image${images.length === 1 ? "" : "s"}${more}</span><a href="${href}">Open index →</a></div>
      </article>`;
  }

  /* —— Building page: Index entries laid out like the Index page, grouped by
     day, week or month. The unit is whichever puts the most entries per group
     near four, so a busy week reads by the day and a slow quarter by the month. —— */
  const IX_TARGET = 4;
  const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

  // Date-only strings are read from their parts so no timezone slips them a day.
  function ixDate(s) {
    const raw = s.date || s.createdAt || "";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw));
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(raw);
    return Number.isNaN(d.getTime()) ? new Date(0) : d;
  }

  const IX_UNITS = {
    day: d => new Date(d.getFullYear(), d.getMonth(), d.getDate()),
    // Weeks start on Monday.
    week: d => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)),
    month: d => new Date(d.getFullYear(), d.getMonth(), 1)
  };

  function ixGroups(entries) {
    if (!entries.length) return [];
    const dated = entries.map(e => ({ e, d: ixDate(e.study) }));
    let best = null;
    ["day", "week", "month"].forEach(unit => {
      const keys = new Set(dated.map(x => IX_UNITS[unit](x.d).getTime()));
      const gap = Math.abs(entries.length / keys.size - IX_TARGET);
      if (!best || gap < best.gap) best = { unit, gap };   // a tie keeps the finer unit
    });
    const map = new Map();
    dated.forEach(x => {
      const start = IX_UNITS[best.unit](x.d);
      const k = start.getTime();
      if (!map.has(k)) map.set(k, { start, unit: best.unit, items: [] });
      map.get(k).items.push(x.e);
    });
    return [...map.values()].sort((a, b) => b.start - a.start);
  }

  function ixMarker(g) {
    const d = g.start, thisYear = new Date().getFullYear();
    const year = d.getFullYear() !== thisYear ? String(d.getFullYear()) : "";
    if (g.unit === "month") return `<b>${MONTHS[d.getMonth()]}</b><small>${d.getFullYear()}</small>`;
    const top = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
    return g.unit === "week"
      ? `<b>${top}</b><small>${year ? "Week of " + year : "Week of"}</small>`
      : `<b>${top}</b><small>${year || WEEKDAYS[d.getDay()]}</small>`;
  }

  // One tile: the same picture crop and small caption as an Index page entry.
  function ixTile(e, folder) {
    const s = e.study;
    const url = s.coverImage || (Array.isArray(s.images) && s.images.filter(Boolean)[0]) || "";
    const href = s.kind && s.slug ? `/index/${encodeURIComponent(s.slug)}` : `study.html?id=${encodeURIComponent(s.id)}`;
    const handle = String(s.instagram || "").replace(/^@+/, "");
    const title = String(s.title || "").trim().replace(/^@+/, "");
    const name = handle && (!title || title.toLowerCase() === handle.toLowerCase()) ? "@" + handle : (s.title || "Untitled");
    return `
      <div class="ff-ixc">
        <a class="study-card study-card--entry" href="${href}">
          <div class="study-card__image">${url
            ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" />`
            : `<div class="image-placeholder">poda</div>`}</div>
          <div class="study-card__meta">
            <h3 class="study-card__title">${esc(name)}</h3>
            ${s.framing ? `<p class="study-card__framing">${esc(s.framing)}</p>` : ""}
          </div>
        </a>
        <a class="ff-inq" href="${esc(indexInquiryHref(folder, s))}">Inquire →</a>
      </div>`;
  }

  function ixGroupHTML(g, folder) {
    return `
      <section class="ff-entry ff-ixg" data-type="lookbook">
        <div class="ff-ixg__mk">${ixMarker(g)}</div>
        <div class="ff-ixg__grid">${g.items.map(i => ixTile(i, folder)).join("")}</div>
      </section>`;
  }

  // The homepage is a folder journal, not a global Index. Its entries keep
  // their actual placement/publish dates, and are interleaved before rendering.
  const ED_ZONE = "America/New_York";
  function editorialDay(iso) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ""))) return iso;
    if (!ts(iso)) return "";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ED_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(iso));
    const v = k => parts.find(p => p.type === k).value;
    return `${v("year")}-${v("month")}-${v("day")}`;
  }

  function editorialTime(iso) {
    if (!iso || /^\d{4}-\d{2}-\d{2}$/.test(iso) || !ts(iso)) return "";
    return new Intl.DateTimeFormat("en-US", { timeZone: ED_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  }

  function editorialDateLabel(day) {
    if (!day) return "Undated";
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" })
      .format(new Date(day + "T12:00:00Z"));
  }

  function editorialStamp(iso) {
    const time = editorialTime(iso);
    return time ? `<time class="ed-time" datetime="${esc(iso)}">${esc(time)}</time>` : "";
  }

  function newestStamp(a, b) { return ts(a) > ts(b) ? a : (b || a); }

  function buildEditorialFeed(content, folder) {
    const entries = [];
    (content.studies || []).filter(s => s.relatedDropId === folder.id).forEach(s => {
      const iso = newestStamp(s.folderAddedAt, s.publishedAt || s.date || s.createdAt);
      entries.push({ type: "lookbook", iso, study: s, order: Number(s.releaseOrder) || 0 });
    });
    (content.notes || []).filter(n => n.folderId === folder.id).forEach(n => {
      const iso = newestStamp(n.folderAddedAt, n.publishedAt || n.createdAt);
      entries.push({ type: "notes", iso, note: n });
    });
    (content.updates || []).forEach(u => entries.push({ type: "updates", iso: u.created_at, update: u }));
    const previews = Array.isArray(content.productPreviews) ? content.productPreviews :
      (folder.drop_open ? (content.products || []).filter(p => p.is_available || p.availability === "available" || p.availability === "sold")
        .map(p => ({ ...p, added_at: editorialDay(folder.launched_at || folder.publish_at) })) : []);
    previews.forEach(p => entries.push({ type: "products", iso: p.added_at || p.created_at, product: p, order: Number(p.position) || 0 }));
    entries.forEach(e => { e.day = editorialDay(e.iso); e.date = ts(e.iso); });
    return entries.sort((a, b) => b.day.localeCompare(a.day) || b.date - a.date || (b.order || 0) - (a.order || 0));
  }

  function editorialText(value, limit) {
    const s = String(value || "").replace(/\s+/g, " ").trim();
    if (s.length <= limit) return s;
    const cropped = s.slice(0, limit);
    return (cropped.replace(/\s+\S*$/, "") || cropped) + "…";
  }

  function editorialIndexHTML(e, folder) {
    const s = e.study;
    const images = [...new Set([s.coverImage, ...(Array.isArray(s.images) ? s.images : [])].filter(Boolean))];
    const shown = images.slice(0, 3);
    const href = s.kind && s.slug ? `/index/${encodeURIComponent(s.slug)}` : `study.html?id=${encodeURIComponent(s.id)}`;
    const handle = String(s.instagram || "").replace(/^@+/, "");
    const title = String(s.title || "").trim();
    const name = handle && (!title || title.replace(/^@+/, "").toLowerCase() === handle.toLowerCase()) ? "@" + handle : (title || (handle ? "@" + handle : "Index"));
    const caption = s.folderCaption || "";
    return `<article class="ff-entry ed-index${shown.length > 1 ? " ed-index--multi" : ""}" data-type="lookbook">
      <a class="ed-index__images ed-index__images--${shown.length || 1}" href="${href}" aria-label="Open ${esc(name)}">
        ${shown.length ? shown.map((url, i) => `<img src="${esc(url)}" alt="${esc(name + (shown.length > 1 ? " — image " + (i + 1) : ""))}" loading="lazy" decoding="async">`).join("") : `<span class="ed-index__empty">No image</span>`}
      </a>
      <div class="ed-index__info"><a class="ed-index__name" href="${href}">${esc(name)}</a>${editorialStamp(e.iso)}</div>
      ${s.framing ? `<p class="ed-framing">${esc(s.framing)}</p>` : ""}
      ${caption ? `<p class="ed-caption">${esc(caption)}</p>` : ""}
      <div class="ed-index__links"><a class="ed-inquire" href="${esc(indexInquiryHref(folder, s))}"><span aria-hidden="true" class="ed-search"></span> inquire</a>${images.length > shown.length ? `<a class="ed-link" href="${href}">+${images.length - shown.length} images →</a>` : ""}</div>
    </article>`;
  }

  function editorialNoteHTML(e, align) {
    const n = e.note, p = notePreview(n);
    const href = `note.html?id=${encodeURIComponent(n.id)}`;
    const raw = String(n.category || "").toLowerCase();
    const label = ({ buy: "Bullish", sell: "Bearish", bullish: "Bullish", bearish: "Bearish", watch: "Watch", exit: "Exit" })[raw] || "Notes";
    const lead = editorialText(n.subtitle || p.thesis || p.excerpt, 180);
    const excerpt = editorialText(p.excerpt, 180);
    return `<article class="ff-entry ed-note ed-align--${align}" data-type="notes">
      <div class="ed-entry-head"><span>Market Note / ${esc(label)}</span>${editorialStamp(e.iso)}</div>
      <a class="ed-note__body${n.coverImage ? " ed-note__body--art" : ""}" href="${href}">
        ${n.coverImage ? `<img class="ed-note__art" src="${esc(n.coverImage)}" alt="${esc(n.coverImageAlt || n.title || "Market note")}" loading="lazy" decoding="async">` : ""}
        <div class="ed-note__copy"><h2>${esc(n.title || "Untitled")}</h2>
          ${lead ? `<p class="ed-note__lead">${esc(lead)}</p>` : ""}
          ${excerpt && excerpt !== lead && n.subtitle ? `<p class="ed-note__excerpt">${esc(excerpt)}</p>` : ""}
          <span class="ed-link">Read note →</span>
        </div>
      </a>
    </article>`;
  }

  function editorialUpdateHTML(e, align) {
    const u = e.update;
    return `<article class="ff-entry ed-update ed-align--${align}" data-type="updates">
      <div class="ed-entry-head"><span class="ed-user">@poda</span>${editorialStamp(e.iso)}</div>
      <p>${esc(u.body || "")}</p>
      ${u.image_path ? `<img src="${esc(market().noteMediaUrl(u.image_path))}" alt="Update from poda" loading="lazy" decoding="async">` : ""}
    </article>`;
  }

  function editorialShopHTML(entries, align) {
    return `<article class="ff-entry ed-shop ed-align--${align}" data-type="products">
      <div class="ed-shop__title"><span>SHOP / NEW PIECES</span>${editorialStamp(entries[0].iso)}</div>
      <div class="ed-shop__grid" style="--ed-shop-cols:${Math.min(entries.length, 4)}">
        ${entries.map(e => {
          const p = e.product, path = Array.isArray(p.image_paths) ? p.image_paths[0] : "";
          return `<div class="ed-shop__piece">${path ? `<img src="${esc(market().productImageUrl(path))}" alt="${esc(p.title || "")}" loading="lazy" decoding="async">` : `<span class="ed-shop__empty">No image</span>`}
            <p>${esc(p.title || "Untitled")}</p>${editorialStamp(e.iso)}</div>`;
        }).join("")}
      </div>
      <a class="ed-shop__link" href="index.html?view=shop">Visit shop →</a>
    </article>`;
  }

  // Only group consecutive posts of the same kind within the same day. A
  // note, update or shop window therefore appears exactly where its time falls.
  function editorialDayHTML(day, entries, folder, dayIndex) {
    let html = "", i = 0, block = dayIndex;
    while (i < entries.length) {
      const entry = entries[i], align = block++ % 2 ? "right" : "left";
      if (entry.study) {
        const run = [];
        while (i < entries.length && entries[i].study && run.length < 3) run.push(entries[i++]);
        html += `<div class="ed-index-run ed-index-run--${run.length} ed-align--${align}">${run.map(e => editorialIndexHTML(e, folder)).join("")}</div>`;
      } else if (entry.product) {
        const run = [];
        while (i < entries.length && entries[i].product && run.length < 4) run.push(entries[i++]);
        html += editorialShopHTML(run, align);
      } else {
        html += entry.note ? editorialNoteHTML(entry, align) : editorialUpdateHTML(entry, align);
        i++;
      }
    }
    return `<section class="ed-day" data-editorial-day>
      <div class="ed-day__date">${day ? `<time datetime="${esc(day)}">${esc(editorialDateLabel(day))}</time>` : "Undated"}</div>
      <div class="ed-day__posts">${html}</div>
    </section>`;
  }

  function buildingFeedHTML(entries, folder) {
    const filters = [["all", "All"], ["lookbook", "Index"], ["notes", "Notes"], ["updates", "Updates"], ["products", "Shop"]];
    const days = new Map();
    entries.forEach(e => { if (!days.has(e.day)) days.set(e.day, []); days.get(e.day).push(e); });
    return `<div class="ff-feed ed-feed" data-feed>
      <div class="ff-filters" role="group" aria-label="Filter the feed">
        ${filters.map(([key, label], i) => `<button type="button" data-f="${key}" aria-pressed="${i === 0}"${i === 0 ? ' class="on"' : ""}>${label}</button>`).join("")}
        <span class="ff-order">Newest ↓</span>
      </div>
      <div class="ed-timeline">${[...days].map(([day, items], i) => editorialDayHTML(day, items, folder, i)).join("")}</div>
      <p class="ff-empty"${entries.length ? " hidden" : ""}>Nothing posted yet.</p>
    </div>`;
  }

  function feedHTML(entries) {
    const filters = [["all", "All"], ["notes", "Notes"], ["lookbook", "Index"], ["updates", "Updates"]];
    return `
      <div class="ff-feed" data-feed>
        <div class="ff-filters" role="group" aria-label="Filter the feed">
          ${filters.map(([key, label], i) =>
            `<button type="button" data-f="${key}" aria-pressed="${i === 0}"${i === 0 ? ' class="on"' : ""}>${label}</button>`).join("")}
          <span class="ff-order">Newest ↓</span>
        </div>
        ${entries.length ? `<div class="ff-rail">${entries.map(feedEntryHTML).join("")}</div>` : ""}
        <p class="ff-empty"${entries.length ? " hidden" : ""}>Nothing posted yet. Updates, notes and images appear here as they are published.</p>
      </div>`;
  }

  function applyFeedFilter(feed, key) {
    let shown = 0;
    feed.querySelectorAll(".ff-entry").forEach(el => {
      const on = key === "all" || el.dataset.type === key;
      el.hidden = !on;
      if (on) shown++;
    });
    feed.querySelectorAll("[data-editorial-day]").forEach(day => {
      day.hidden = !day.querySelector(".ff-entry:not([hidden])");
    });
    const empty = feed.querySelector(".ff-empty");
    if (empty) {
      const hasAny = !!feed.querySelector(".ff-entry");
      empty.textContent = hasAny
        ? "Nothing of this kind yet."
        : "Nothing posted yet. Updates, notes and images appear here as they are published.";
      empty.hidden = shown > 0;
    }
    feed.querySelectorAll(".ff-filters button").forEach(b => {
      const on = b.dataset.f === key;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  }

  function openFeed(root, opener) {
    const panel = root.querySelector(".ff-panel");
    if (!panel) return;
    root.__ffOpener = opener || null;
    panel.hidden = false;
    const dim = root.querySelector(".ff-dim");
    if (dim) dim.hidden = false;
    document.documentElement.classList.add("ff-lock");
    root.querySelectorAll("[data-feed-open]").forEach(b => b.setAttribute("aria-expanded", "true"));
    if (panel.dataset.seenKey) markSeen(panel.dataset.seenKey);
    root.querySelectorAll(".ff-count").forEach(el => { el.hidden = true; }); // read now
    const close = panel.querySelector("[data-feed-close]");
    if (close) close.focus();
  }

  function closeFeed(root) {
    const panel = root.querySelector(".ff-panel");
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    const dim = root.querySelector(".ff-dim");
    if (dim) dim.hidden = true;
    document.documentElement.classList.remove("ff-lock");
    root.querySelectorAll("[data-feed-open]").forEach(b => b.setAttribute("aria-expanded", "false"));
    if (root.__ffOpener && root.__ffOpener.focus) root.__ffOpener.focus();
  }

  // One delegated listener on the mount point, so it survives the page
  // re-rendering at the drop moment.
  function bindFeedUI(mount) {
    if (mount.dataset.ffBound) return;
    mount.dataset.ffBound = "1";

    mount.addEventListener("click", event => {
      const root = mount.querySelector("[data-ff-root]");
      if (!root) return;

      const opener = event.target.closest("[data-feed-open]");
      if (opener) { openFeed(root, opener); return; }
      if (event.target.closest("[data-feed-close]") || event.target.closest(".ff-dim")) { closeFeed(root); return; }

      const filter = event.target.closest(".ff-filters button[data-f]");
      if (filter) { applyFeedFilter(filter.closest("[data-feed]"), filter.dataset.f); return; }

      const toggle = event.target.closest(".ff-toggle");
      if (toggle) {
        const entry = toggle.closest(".ff-entry");
        const prev = entry.querySelector(".ff-prev");
        const open = prev.hidden;       // about to open
        prev.hidden = !open;
        entry.querySelector(".ff-nb").classList.toggle("is-open", open);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? "Collapse ▴" : "Preview ▾";
        return;
      }

      const dropFilter = event.target.closest(".ff-dflt button[data-df]");
      if (dropFilter) {
        const key = dropFilter.dataset.df;
        root.querySelectorAll(".items-grid .catalog-card").forEach(card => {
          const a = card.dataset.availability || "unavailable";
          card.hidden = !(key === "all" || a === key);
        });
        dropFilter.parentElement.querySelectorAll("button").forEach(b => {
          const on = b === dropFilter;
          b.classList.toggle("on", on);
          b.setAttribute("aria-pressed", String(on));
        });
      }
    });

    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      if (pieceIsOpen()) return;   // Escape closes the piece first, the Feed on the next press
      const root = mount.querySelector("[data-ff-root]");
      if (root) closeFeed(root);
    });
  }

  // A small timer for the top right of a building folder. Nothing at all
  // until a drop date is set: the page is not the drop yet.
  function timerHTML(folder, closed) {
    if (closed) {
      return `<div class="ff-timer"><span class="ff-timer__lb">Closed · the drop never opened</span></div>`;
    }
    if (!folder.publish_at) return "";
    const cell = (unit, label) => `<b data-u="${unit}">00</b>${label}`;
    return `
      <div class="ff-timer" data-cd="${esc(folder.publish_at)}" role="timer" aria-label="Time until the drop opens">
        <span class="ff-timer__lb">Drops ${esc(fmtDrop(folder))}</span>
        <span class="ff-timer__n">${cell("d", "d")} ${cell("h", "h")} ${cell("m", "m")} ${cell("s", "s")}</span>
      </div>`;
  }

  function startCountdown(root, skew) {
    const el = root.querySelector("[data-cd]");
    if (!el) return;
    const target = Date.parse(el.dataset.cd);
    if (!Number.isFinite(target)) return;
    const set = (unit, value) => {
      const node = el.querySelector(`[data-u="${unit}"]`);
      if (node) node.textContent = pad(value, 2);
    };
    let timer = null;
    // Only reload if the visitor actually watches the timer reach zero. A page
    // that loads already at zero must not reload itself in a loop while the
    // database catches up.
    const watching = target - (Date.now() + skew) > 0;
    const tick = () => {
      const ms = target - (Date.now() + skew);
      const s = Math.max(0, Math.floor(ms / 1000));
      set("d", Math.floor(s / 86400));
      set("h", Math.floor((s % 86400) / 3600));
      set("m", Math.floor((s % 3600) / 60));
      set("s", s % 60);
      if (ms <= 0) {
        clearInterval(timer);
        // The drop is due: reload a moment later, when the database has opened it.
        if (watching) setTimeout(() => window.location.reload(), 1500);
      }
    };
    tick();
    timer = setInterval(tick, 1000);
  }

  // A short line from a post, for the Feed bar.
  function entrySnippet(e) {
    const text = e.update ? e.update.body : e.note ? e.note.title : e.study ? e.study.title : "";
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    return clean.length > 44 ? clean.slice(0, 44).replace(/\s+\S*$/, "") + "…" : clean;
  }

  const STATE_LABELS = { live: "Live", building: "Building", past: "Past" };

  function folderHeadHTML(folder, kind, extra) {
    const num = folder.number == null ? "FOLDER" : `FOLDER ${pad(folder.number, 3)}`;
    return `
      <header class="ff-head">
        <span class="ff-tab">${esc(num)}</span>
        <span class="ff-state ff-state--${kind}">${STATE_LABELS[kind] || "Live"}</span>
        <h1 class="ff-title">${esc(folder.title)}</h1>
        ${extra || ""}
      </header>`;
  }

  // A folder whose drop is open: the header, the Feed bar, the drop grid and
  // the Feed sheet or panel. Used by the Shop (kind "live") and by folder.html
  // for the current drop and for past drops (kind "past").
  // opts: kind, back (HTML above the header), afterDrop and footer (HTML below).
  function liveFolderHTML(folder, content, opts) {
    const o = opts || {};
    const kind = o.kind || "live";
    const products = content.products || [];
    const entries = buildFeed(content, feedSeenMs(folder));
    const newCount = entries.filter(e => e.isNew).length;
    const availOf = p => p.availability || (p.is_available ? "available" : "unavailable");
    const left = products.filter(p => availOf(p) === "available").length;
    const sold = products.filter(p => availOf(p) === "sold").length;
    const opened = folder.drop_open ? fmtOpened(folder) : "";
    const meta = [
      opened ? `Opened ${opened}` : "",
      products.length ? `${products.length} piece${products.length === 1 ? "" : "s"}` : ""
    ].filter(Boolean).join(" · ");
    const countText = newCount > 9 ? "9+" : String(newCount);
    return `
      <div class="ff-root" data-ff-root>
        <article class="folder-page shop-page ff-page">
          ${o.back || ""}
          ${folderHeadHTML(folder, kind, meta ? `<p class="ff-meta">${esc(meta)}</p>` : "")}
          <button type="button" class="ff-bar" data-feed-open aria-expanded="false" aria-controls="ffPanel">
            <b>FEED</b>
            <span class="ff-bar__lt">${esc(entries[0] ? `${entries[0].name} · ${entrySnippet(entries[0])}` : "Updates, notes and index")}</span>
            ${newCount ? `<span class="ff-count">${countText} NEW</span>` : ""}
            <i aria-hidden="true">▾</i>
          </button>
          <section class="ff-drop">
            ${products.length ? `
            <div class="ff-dflt" role="group" aria-label="Filter the pieces">
              <button type="button" data-df="all" aria-pressed="true" class="on">All ${products.length}</button>
              <button type="button" data-df="available" aria-pressed="false">Available ${left}</button>
              <button type="button" data-df="sold" aria-pressed="false">Sold ${sold}</button>
              <span class="ff-left">${left} of ${products.length} left</span>
            </div>
            <div class="items-grid">${products.map(p => productCard((o.folderById && o.folderById.get(p.edit_id)) || folder, p)).join("")}</div>`
              : `<p class="status-message">No pieces available right now.</p>`}
          </section>
          ${o.afterDrop || ""}
          ${o.footer || ""}
        </article>
        <button type="button" class="ff-edge" data-feed-open aria-expanded="false" aria-controls="ffPanel">
          <span>FEED</span>${newCount ? `<b class="ff-count">${countText}</b>` : ""}
        </button>
        <div class="ff-dim" hidden></div>
        <aside class="ff-panel" id="ffPanel" role="dialog" aria-label="Feed" data-seen-key="${esc("feed:" + folder.id)}" hidden>
          <div class="ff-ph">
            <span class="ff-ph__t">Feed<small>${esc(folderName(folder))}</small></span>
            <button type="button" class="ff-close" data-feed-close aria-label="Close the feed">✕</button>
          </div>
          ${feedHTML(entries)}
        </aside>
      </div>`;
  }

  // A folder whose drop has not opened: the countdown and sealed tiles beside
  // the feed. A folder that was archived without ever opening shows a closed
  // notice in place of the countdown. opts.back is HTML above the header.
  function groundFloorBannerHTML() {
    return `
      <section class="ff-ground" aria-labelledby="groundFloorTitle">
        <div class="ff-ground__media">
          <video class="ff-ground__video" data-ground-video muted loop playsinline webkit-playsinline ${window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "" : "autoplay"} preload="auto"
            disablepictureinpicture disableremoteplayback width="814" height="560"
            poster="/assets/ground-floor/ground-floor-poster.jpg" aria-label="Ground Floor visual film">
            <source src="/assets/ground-floor/ground-floor-v3.mp4" type="video/mp4">
          </video>
          <h1 class="page-name ff-ground__label" id="groundFloorTitle">Ground Floor.jpg</h1>
        </div>
      </section>`;
  }

  function mountGroundFloorBanner(mount) {
    const video = mount.querySelector("[data-ground-video]");
    if (!video) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    video.defaultMuted = true;
    video.muted = true;
    video.playsInline = true;
    video.autoplay = !reduced.matches;
    // iOS in particular needs an inline, default-muted autoplay video. If
    // playback was blocked while loading, try again once it's visible and
    // on the first normal touch/keyboard interaction (no player controls).
    const play = () => {
      if (!video.isConnected || reduced.matches || document.visibilityState === "hidden" || !video.paused) return;
      try { const result = video.play(); if (result && result.catch) result.catch(() => {}); }
      catch (_) { /* some mobile policies require a gesture */ }
    };
    const gesture = () => {
      if (!video.isConnected || !video.paused) { removeGesture(); return; }
      play();
    };
    const removeGesture = () => {
      document.removeEventListener("touchend", gesture);
      document.removeEventListener("pointerup", gesture);
      document.removeEventListener("keydown", gesture);
    };
    video.addEventListener("playing", removeGesture, { once: true });
    video.addEventListener("loadedmetadata", play, { once: true });
    video.addEventListener("canplay", play, { once: true });
    window.addEventListener("pageshow", play);
    document.addEventListener("visibilitychange", play);
    document.addEventListener("touchend", gesture, { passive: true });
    document.addEventListener("pointerup", gesture, { passive: true });
    document.addEventListener("keydown", gesture);
    play();
    requestAnimationFrame(play);
    setTimeout(play, 900);
  }

  function buildingFolderHTML(folder, content, opts) {
    const o = opts || {};
    const closed = folder.status === "archived" && !folder.drop_open;
    const entries = buildEditorialFeed(content, folder);
    return `
      <div class="ff-root" data-ff-root>
        <article class="folder-page ff-page ff-page--building">
          ${o.back || ""}
          ${folder.drop_open || o.preview ? "" : timerHTML(folder, closed)}
          ${o.landing ? groundFloorBannerHTML() : `
          <header class="ff-head ff-head--b">
            <div class="ff-head__row">
              <h1 class="ff-tab ff-tab--title">${esc(folder.number == null ? folder.title : `${pad(folder.number, 3)} - ${folder.title}`)}</h1>
              ${closed ? `<span class="ff-state ff-state--past">${STATE_LABELS.past}</span>` : ""}
            </div>
            ${folder.standfirst ? `<p class="ff-stand">${esc(folder.standfirst)}</p>` : ""}
          </header>`}
          <section class="ff-bmain${o.landing ? " ff-bmain--ground" : ""}">
            ${buildingFeedHTML(entries, folder)}
          </section>
        </article>
      </div>`;
  }

  function mountBuilding(mount, folder, content, skew, opts) {
    mount.innerHTML = buildingFolderHTML(folder, content, opts);
    const signup = mount.querySelector("[data-ff-signup]");
    if (signup && window.PodaSubscribe) window.PodaSubscribe.mount(signup, { source: "folder-" + folder.id, compact: true, button: "notify me →" });
    bindFeedUI(mount);
    startCountdown(mount, skew);
    if (window.PodaEdit) window.PodaEdit.mount();
    startLookingSwap(mount);
    mountGroundFloorBanner(mount);
    markSeen(folder.id);
    markSeen("feed:" + folder.id);
  }

  // "items / brands / trends we're looking at": the highlighted word swaps on
  // a loop. The highlight is locked to the widest word so the text around it
  // never moves. Stops itself once the heading leaves the page; holds still
  // for visitors who ask for reduced motion.
  function startLookingSwap(mount) {
    const el = mount.querySelector("[data-ff-swap]");
    if (!el) return;
    el.dataset.swapping = "1";
    const words = ["items", "brands", "trends"];
    let i = 0;
    const lock = () => {
      el.style.minWidth = "";
      const keep = el.textContent;
      let widest = 0;
      words.forEach(w => { el.textContent = w; widest = Math.max(widest, el.getBoundingClientRect().width); });
      el.textContent = keep;
      el.style.minWidth = Math.ceil(widest) + "px";
    };
    lock();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(lock);
    window.addEventListener("resize", () => { if (document.body.contains(el)) lock(); });
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setInterval(() => {
      if (!document.body.contains(el)) { clearInterval(timer); return; }
      el.classList.add("is-out");
      setTimeout(() => {
        i = (i + 1) % words.length;
        el.textContent = words[i];
        el.classList.remove("is-out");
      }, 260);
    }, 2200);
  }

  // Old links such as folder.html?id=…#updates (from the Inbox) now open the
  // Feed on that kind of post. #drop scrolls to the drop.
  const HASH_FILTER = { updates: "updates", notes: "notes", imagery: "lookbook", lookbook: "lookbook", products: "products", feed: "all" };

  function applyFeedHash(mount) {
    const name = (window.location.hash || "").replace("#", "");
    const root = mount.querySelector("[data-ff-root]");
    if (!name || !root) return;
    if (name === "drop") {
      const drop = root.querySelector(".ff-drop");
      if (drop) drop.scrollIntoView();
      return;
    }
    const key = HASH_FILTER[name];
    if (!key) return;
    const feed = root.querySelector("[data-feed]");
    if (feed) applyFeedFilter(feed, key);
    if (root.querySelector(".ff-panel")) openFeed(root, null);      // the drop layouts
    else {
      const main = root.querySelector(".ff-bmain");                  // the building layout
      if (main) main.scrollIntoView();
    }
  }

  /* ============================================================
     Shop — the release currently in Shop, and the next drop if one is
     scheduled. The page re-asks the database at the drop moment (using the
     server's clock, not this browser's), and again when a hidden tab becomes
     visible — but the products themselves only ever come from the database.
     ============================================================ */
  function bootShop(mount) {
    let timer = null;
    let lastLoad = 0;
    bindFeedUI(mount);

    function upcomingNotice(upcoming) {
      if (!upcoming) return "";
      return `
        <p class="shop-next">
          <span class="folder-locked__label">Next drop</span>
          ${esc(folderName(upcoming))} — ${esc(upcoming.title)} · ${esc(fmtDrop(upcoming))}
          · <a class="product-link" href="folder.html?id=${encodeURIComponent(upcoming.id)}">See the folder →</a>
        </p>`;
    }

    // Nothing is live: a blank page with one square card in the middle, laid
    // out like the How it works card, and a slot for the notification list.
    function emptyShopHTML() {
      return `
        <article class="shop-empty">
          <div class="apply-card shop-empty__card">
            <span class="apply-tab shop-empty__tab" aria-hidden="true">poda</span>
            <div class="apply-card__body shop-empty__body">
              <h1 class="shop-empty__line">no pieces available.</h1>
              <p class="shop-empty__sub">check back for new pieces.</p>
              <div class="shop-empty__signup" data-shop-signup></div>
            </div>
          </div>
        </article>`;
    }

    function render(shop, upcoming, content, folders, catalogComplete) {
      document.body.classList.toggle("shop-empty-page", !shop || !content.products.length);
      // The page name, small and grey, like the other pages.
      const pageName = `<h1 class="page-name shop-name">Shop</h1>`;
      if (!shop || !content.products.length) {
        mount.innerHTML = pageName + (!catalogComplete ? `<p class="status-message">Shop inventory could not load. <button type="button" data-shop-retry>Try again</button></p>` : emptyShopHTML());
        const retry = mount.querySelector("[data-shop-retry]");
        if (retry) retry.addEventListener("click", load);
        const signup = mount.querySelector("[data-shop-signup]");
        if (signup && window.PodaSubscribe) window.PodaSubscribe.mount(signup, { source: "shop-empty", compact: true });
        landed();
        return;
      }
      // The live page is the drop and nothing else. The updates, notes and
      // lookbook sit behind a Feed bar (a sheet on a phone, a side tab and
      // panel on desktop).
      mount.innerHTML = pageName + liveFolderHTML(shop, content, {
        kind: "live",
        folderById: new Map((folders || []).map(f => [f.id, f])),
        afterDrop: "",
        footer: `<p class="shop-footer"><a class="product-link" href="archive.html">Past releases →</a></p>`
      });
      openPieceFromUrl();
      landed();
    }

    // The loading screen on index.html lifts once the first view is drawn.
    function landed() { if (window.__landingReady) window.__landingReady(); }

    function schedule(upcoming, skew) {
      clearTimeout(timer);
      if (!upcoming) { timer = setTimeout(load, 60000); return; }
      // Server time of the drop minus server "now" = how long to wait, whatever
      // this browser's clock says. +750ms so we ask just after it opens.
      const wait = Date.parse(upcoming.publish_at) - (Date.now() + skew) + 750;
      const delay = wait > 0 ? Math.min(wait, MAX_TIMEOUT) : 3000; // boundary: retry shortly
      timer = setTimeout(load, Math.min(delay, 60000));
    }

    async function load() {
      clearTimeout(timer);
      let folders;
      try {
        folders = await market().getPublicFolders();
      } catch (error) {
        console.error("Could not load Shop:", error);
        if (!mount.querySelector(".shop-page")) {
          mount.innerHTML = `<p class="status-message">Could not load Shop — try refreshing.</p>`;
        }
        landed();
        timer = setTimeout(load, 30000); // transient failure: try again
        return;
      }
      lastLoad = Date.now();
      const skew = clockSkew(folders);
      const active = (folders || []).filter(f => f.status === "live" || f.status === "scheduled");
      // The current editorial folder may already have pieces in Shop, even
      // if its old scheduled drop has not occurred. Active releases share
      // the storefront; archived/draft placements are excluded.
      const shop = pickBuilding(active, Date.now() + skew) || active.find(f => f.is_shop) || active[0] || null;
      const upcoming = pickUpcoming(active, Date.now() + skew);
      const [content, catalog] = await Promise.all([
        shop ? market().getPublicFolderContent(shop.id) : Promise.resolve({ notes: [], studies: [], updates: [], products: [] }),
        market().getShopProducts(active)
      ]);
      const byId = new Map();
      const folderOrder = new Map(active.map((f, i) => [f.id, i]));
      const availabilityRank = { available: 0, held: 1, sold: 2, unavailable: 3 };
      // Prefer a current-folder placement, and dedupe products reused in
      // several public folders. Keep any checkout-eligible placement usable.
      for (const p of catalog.products) {
        if (!p.product_id || !folderOrder.has(p.edit_id)) continue;
        const old = byId.get(p.product_id);
        const priority = p.edit_id === shop?.id ? -1 : folderOrder.get(p.edit_id);
        const oldPriority = old && (old.edit_id === shop?.id ? -1 : folderOrder.get(old.edit_id));
        if (!old || priority < oldPriority) byId.set(p.product_id, { ...p });
        if (old && (old.checkout_allowed === true || p.checkout_allowed === true)) byId.get(p.product_id).checkout_allowed = true;
      }
      content.products = [...byId.values()].sort((a,b) =>
        (availabilityRank[a.availability] ?? 3) - (availabilityRank[b.availability] ?? 3) ||
        (folderOrder.get(a.edit_id) ?? 999) - (folderOrder.get(b.edit_id) ?? 999) || (a.position ?? 0) - (b.position ?? 0));
      // A visitor reading the Feed should not have it closed under them by a
      // background refresh: keep the open panel until they close it.
      if (shop && mount.dataset.shopId === shop.id && (mount.querySelector(".ff-panel:not([hidden])") || document.querySelector("#pieceDetail:not([hidden])"))) {
        schedule(upcoming, skew);
        return;
      }
      const currentFilter = mount.querySelector(".ff-dflt button[aria-pressed='true']")?.dataset.df;
      render(shop, upcoming, content, folders, catalog.complete);
      if (currentFilter && currentFilter !== "all") {
        const button = [...mount.querySelectorAll(".ff-dflt button[data-df]")].find(b => b.dataset.df === currentFilter);
        if (button) button.click();
      }
      mount.dataset.shopId = shop ? shop.id : "";
      if (shop) markSeen("shop");
      schedule(upcoming, skew);
    }

    // A tab left open in the background may have slept through the drop.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && Date.now() - lastLoad > 20000) load();
    });

    load();
  }

  // The release being built: opened to the public, not yet dropped, not
  // archived. A scheduled drop wins, soonest first; otherwise the newest.
  // Drafts never reach this list, because the public view does not return them.
  function pickBuilding(folders, nowMs) {
    const open = (folders || []).filter(f => f.status !== "archived" && !f.drop_open);
    const scheduled = open
      .filter(f => f.publish_at && Date.parse(f.publish_at) > nowMs)
      .sort((a, b) => Date.parse(a.publish_at) - Date.parse(b.publish_at));
    return scheduled[0] || open[0] || null;
  }

  // The release being built, shown as the homepage: a countdown to the drop,
  // sealed tiles where the products will be, and the feed as the page. The
  // products themselves stay locked until the database opens the drop; the
  // countdown reloads the page at that moment so it flips to Shop.
  async function bootBuilding(mount, folder, folders) {
    document.title = `${folderName(folder)} — ${folder.title} — poda`;
    let content = { notes: [], studies: [], updates: [], products: [] };
    try { content = await market().getPublicFolderContent(folder.id); }
    catch (error) { console.error("Could not load the building folder:", error); }

    mountBuilding(mount, folder, content, clockSkew(folders), { landing: true });
  }

  /* ============================================================
     Landing (index.html) — one address, three views.
       - a release is in Shop              -> the Shop is the homepage
       - none in Shop, one is being built  -> that folder is the homepage
       - none in Shop, none being built    -> the folder homepage (five folders)
     ?view=shop always shows the Shop; ?view=home always shows the five
     folders. If the data can't be loaded the five folders are shown, because
     their links are static. The header and footer are drawn by layout.js
     after this decides, so the page never flashes the wrong one.
     ============================================================ */
  async function bootLanding() {
    const homeEl = document.getElementById("landingHome");
    const shopEl = document.getElementById("landingShop");
    const buildingEl = document.getElementById("landingBuilding");
    // ?view=shop always shows the Shop; ?view=home always shows the five
    // folders, even while a release is live or being built.
    const view = new URLSearchParams(window.location.search).get("view");
    const forceShop = view === "shop";
    const forceHome = view === "home";

    let folders = null;
    if (window.PodaDB && window.PodaDB.isConfigured && market()) {
      try { folders = await market().getPublicFolders(); }
      catch (error) { console.error("Could not load the landing view:", error); }
    }
    // The root stays editorial even when the drop opens; Shop remains its
    // own destination. Prefer an open building folder, then the current drop.
    const shopFolder = (folders || []).find(f => f.is_shop) || null;
    const showShop = forceShop && !forceHome;
    const building = (showShop || forceHome || !buildingEl)
      ? null
      : (pickBuilding(folders, Date.now() + clockSkew(folders)) || shopFolder);
    const showBuilding = !!building;
    const showHome = !showShop && !showBuilding;

    // Header and footer take their look from the view: the stripped one is
    // only for the five-folder homepage.
    const header = document.getElementById("siteHeader");
    const footer = document.getElementById("siteFooter");
    document.body.classList.toggle("site-body", showHome);
    if (showHome) {
      if (header) header.dataset.variant = "minimal";
      if (footer) { footer.dataset.variant = "minimal"; footer.classList.remove("portal-shell"); }
    }
    (showShop ? shopEl : showBuilding ? buildingEl : homeEl).hidden = false;
    document.body.dataset.landing = showShop ? "shop" : showBuilding ? "building" : "home";
    if (window.__landingResolve) window.__landingResolve();

    if (showShop) {
      if (folders || (window.PodaDB && window.PodaDB.isConfigured && market())) bootShop(document.getElementById("shopPage"));
      else document.getElementById("shopPage").innerHTML = `<p class="status-message">This page is unavailable right now.</p>`;
      return;
    }

    if (showBuilding) {
      await bootBuilding(document.getElementById("buildingPage"), building, folders);
      if (window.__landingReady) window.__landingReady();
      return;
    }

    // The hover link between the scene and the index needs no data.
    bindFolderScene(homeEl);
    bindFolderDrag(homeEl);
    if (folders) bootHome(document.getElementById("homeFolders"));
    if (window.__landingReady) window.__landingReady();

    // Waiting on a scheduled drop: reload at the drop moment, by the server's
    // clock, so a visitor on the folder homepage lands on the Shop.
    if (folders) {
      const upcoming = pickUpcoming(folders, Date.now() + clockSkew(folders));
      if (upcoming) {
        const wait = Date.parse(upcoming.publish_at) - (Date.now() + clockSkew(folders)) + 1500;
        if (wait > 0) setTimeout(() => window.location.reload(), Math.min(wait, MAX_TIMEOUT));
      }
    }
  }

  /* —— Boot —— */
  // Shared with other pages (the Inbox marks itself opened; the admin
  // renders the private preview with the same markup the public sees).
  function renderEditorialPreview(mount, folder, content) {
    mount.innerHTML = buildingFolderHTML(folder, content, { landing: true, preview: true });
    bindFeedUI(mount);
    mountGroundFloorBanner(mount);
  }

  window.PodaFolders = { markSeen, renderFolder, renderEditorialPreview, stateInfo, folderName };

  /* ============================================================
     Piece detail. A tap on a card opens every photo, the size, condition,
     measurements and the seller's notes, with Buy inside. It shows only what
     the public view already returns. ?piece=<id> opens one directly, so a
     piece can be shared.
     ============================================================ */

  const AVAILABILITY_NOTES = {
    held: "Someone is checking out with this piece right now. It may be available again in a few minutes.",
    sold: "This piece has sold.",
    unavailable: "This piece is not available right now."
  };

  function detailSpecs(product) {
    const rows = [
      ["Size", product.size], ["Condition", product.condition], ["Measurements", product.measurements],
      ["Material", product.material], ["Color", product.color], ["Category", product.category]
    ].filter(([, value]) => value && String(value).trim());
    return rows.length
      ? `<dl class="pd-specs">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`
      : "";
  }

  function pieceDetailHTML(entry, opts) {
    const { folder, product } = entry;
    const title = product.title || "Untitled";
    const availability = product.availability || (product.is_available ? "available" : "unavailable");
    const available = availability === "available";
    const labels = { available: "Available", held: "Held", sold: "Sold", unavailable: "Unavailable" };
    const paths = Array.isArray(product.image_paths) ? product.image_paths : [];
    const seller = sellerLabel(product);
    const price = formatPrice(product);

    const slides = paths.length
      ? paths.map((p, i) => `
          <div class="pd-slide"><img src="${esc(market().productImageUrl(p))}" alt="${esc(`${title}, photo ${i + 1} of ${paths.length}`)}" loading="${i ? "lazy" : "eager"}" decoding="async" /></div>`).join("")
      : `<div class="pd-slide pd-slide--empty">poda</div>`;
    const steppers = paths.length > 1
      ? `<span class="pd-count" aria-live="polite">1 / ${paths.length}</span>
         <button type="button" class="pd-arrow pd-arrow--prev" data-pd-step="-1" aria-label="Previous photo">‹</button>
         <button type="button" class="pd-arrow pd-arrow--next" data-pd-step="1" aria-label="Next photo">›</button>`
      : "";

    let actions = "";
    if (available && !opts.noBuy) {
      actions = checkoutOn() && product.product_id && product.checkout_allowed !== false
        ? `<div class="catalog-card__actions pd-actions">
             <button type="button" class="folder-buy" data-buy="${esc(product.product_id)}">Buy →</button>
             <a class="product-link folder-inquire" href="${esc(inquiryHref(folder, product))}">Ask a question</a>
           </div>`
        : `<div class="pd-actions"><a class="product-link folder-inquire" href="${esc(inquiryHref(folder, product))}">Inquire →</a></div>`;
    }

    return `
      <div class="pd-gallery">
        <div class="pd-track" tabindex="0" aria-label="Photos of ${esc(title)}">${slides}</div>
        ${steppers}
      </div>
      <div class="pd-info">
        <p class="pd-brand">${esc(product.brand || seller)}${product.brand && seller ? ` <span>${esc(seller)}</span>` : ""}</p>
        <h2 class="pd-title" id="pdTitle">${esc(title)}</h2>
        ${price ? `<p class="pd-price">${esc(price)}</p>` : ""}
        <p class="pd-status pd-status--${esc(availability)}">${esc(labels[availability] || "")}</p>
        ${AVAILABILITY_NOTES[availability] ? `<p class="pd-note">${esc(AVAILABILITY_NOTES[availability])}</p>` : ""}
        ${actions}
        ${detailSpecs(product)}
        ${product.condition_notes ? `<p class="pd-text"><b>Condition notes</b>${esc(product.condition_notes)}</p>` : ""}
        ${product.copy ? `<p class="pd-text"><b>About this piece</b>${esc(product.copy)}</p>` : ""}
        <p class="pd-policy">Final sale unless a piece is not as described. Payments by Stripe: poda never sees your card number.
          <a href="policies.html">Shipping and returns</a></p>
      </div>`;
  }

  function detailRoot() {
    let root = document.getElementById("pieceDetail");
    if (!root) {
      root = document.createElement("div");
      root.id = "pieceDetail";
      root.className = "pd-root";
      root.hidden = true;
      root.innerHTML = `
        <div class="pd-dim" data-pd-close></div>
        <section class="pd" role="dialog" aria-modal="true" aria-labelledby="pdTitle" tabindex="-1"></section>`;
      document.body.appendChild(root);
    }
    return root;
  }

  function setPieceParam(id) {
    try {
      const url = new URL(window.location.href);
      if (id) url.searchParams.set("piece", id); else url.searchParams.delete("piece");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (e) { /* the address bar is a convenience only */ }
  }

  let detailOpener = null;

  function openPiece(id, opener) {
    const entry = PIECES.get(id);
    if (!entry) return;
    const root = detailRoot();
    const panel = root.querySelector(".pd");
    // A click inside the admin's preview must never offer a real purchase.
    const noBuy = !!(opener && opener.closest && opener.closest(".rel-preview"));
    panel.innerHTML = `<button type="button" class="pd-close" data-pd-close aria-label="Close">✕</button>${pieceDetailHTML(entry, { noBuy })}`;
    detailOpener = opener || null;
    root.hidden = false;
    document.documentElement.classList.add("pd-lock");
    panel.scrollTop = 0;
    const close = panel.querySelector(".pd-close");
    if (close) close.focus();
    setPieceParam(id);
  }

  function closePiece() {
    const root = document.getElementById("pieceDetail");
    if (!root || root.hidden) return;
    root.hidden = true;
    document.documentElement.classList.remove("pd-lock");
    setPieceParam(null);
    if (detailOpener && detailOpener.focus && document.contains(detailOpener)) detailOpener.focus();
    detailOpener = null;
  }

  function pieceIsOpen() {
    const root = document.getElementById("pieceDetail");
    return !!root && !root.hidden;
  }

  // Opens the piece named in ?piece=…, once its card has been drawn.
  function openPieceFromUrl() {
    const id = new URLSearchParams(window.location.search).get("piece");
    if (id && PIECES.has(id) && !pieceIsOpen()) openPiece(id, null);
  }

  function bindDetail() {
    document.addEventListener("click", event => {
      const opener = event.target.closest("[data-open]");
      if (opener) { openPiece(opener.dataset.open, opener); return; }
      if (event.target.closest("[data-pd-close]")) { closePiece(); return; }
      const step = event.target.closest("[data-pd-step]");
      if (step) {
        const track = step.closest(".pd-gallery").querySelector(".pd-track");
        track.scrollBy({ left: Number(step.dataset.pdStep) * track.clientWidth, behavior: "smooth" });
      }
    });

    document.addEventListener("keydown", event => {
      const opener = event.target.closest && event.target.closest("[data-open]");
      if (opener && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        openPiece(opener.dataset.open, opener);
        return;
      }
      if (!pieceIsOpen()) return;
      if (event.key === "Escape") { closePiece(); return; }
      if (event.key === "Tab") {
        // Keep Tab inside the open dialog.
        const focusable = Array.from(document.querySelectorAll("#pieceDetail .pd button:not([hidden]), #pieceDetail .pd a[href], #pieceDetail .pd [tabindex='0']"))
          .filter(el => !el.disabled && el.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });

    // Scroll events do not bubble, so listen in the capture phase.
    document.addEventListener("scroll", event => {
      const track = event.target;
      if (!track || !track.classList || !track.classList.contains("pd-track")) return;
      const count = track.parentElement.querySelector(".pd-count");
      if (!count) return;
      const total = track.children.length;
      const index = Math.min(total - 1, Math.max(0, Math.round(track.scrollLeft / (track.clientWidth || 1))));
      count.textContent = `${index + 1} / ${total}`;
    }, true);
  }

  /* ============================================================
     Buy. One click takes a 30-minute hold on the piece and opens Stripe's
     payment page (POST /api/checkout, handled in _worker.js). The Worker
     decides whether the piece can be bought; this only shows the result.
     ============================================================ */
  const BUY_MESSAGES = {
    held: "Someone is checking out with this piece right now. Try again in a few minutes.",
    sold: "This piece just sold.",
    unavailable: "This piece is no longer available.",
    slow_down: "Too many tries. Wait a moment and try again.",
    fallback: "Could not start checkout. Try again, or message poda on Instagram."
  };

  function showBuyMessage(btn, text) {
    const actions = btn.closest(".catalog-card__actions") || btn.parentElement;
    let msg = actions.parentElement.querySelector(".folder-buy__msg");
    if (!msg) {
      msg = document.createElement("p");
      msg.className = "folder-buy__msg";
      msg.setAttribute("role", "status");
      actions.insertAdjacentElement("afterend", msg);
    }
    msg.textContent = text;
  }

  // Free the held piece now instead of waiting for the hold to run out.
  function cancelHold(orderId) {
    if (!orderId) return;
    fetch("/api/checkout-cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ order_id: orderId }),
      keepalive: true
    }).catch(() => { /* the hold runs out by itself */ });
  }

  // Stripe.js is loaded only when someone clicks Buy, so it never slows the page.
  let stripeJsPromise = null;
  function loadStripeJs() {
    if (window.Stripe) return Promise.resolve(window.Stripe);
    if (!stripeJsPromise) {
      stripeJsPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://js.stripe.com/v3/";
        script.onload = () => (window.Stripe ? resolve(window.Stripe) : reject(new Error("Stripe missing")));
        script.onerror = () => { stripeJsPromise = null; reject(new Error("Stripe.js blocked")); };
        document.head.appendChild(script);
      });
    }
    return stripeJsPromise;
  }

  // The payment form, inside a panel on top of the site. Closing it without
  // paying releases the piece. Paying sends the buyer on to thanks.html.
  async function openPayModal(data) {
    const Stripe = await loadStripeJs();
    const stripe = Stripe(data.publishable_key);

    const overlay = document.createElement("div");
    overlay.className = "pay-modal";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Checkout");
    overlay.innerHTML = `
      <div class="pay-modal__panel">
        <button type="button" class="pay-modal__close" aria-label="Close checkout">Close</button>
        <div class="pay-modal__mount"></div>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("pay-modal-open");

    let checkout = null;
    let finished = false;
    const close = () => {
      if (finished) return;
      finished = true;
      document.removeEventListener("keydown", onKey);
      try { if (checkout) checkout.destroy(); } catch (e) { /* already gone */ }
      overlay.remove();
      document.body.classList.remove("pay-modal-open");
      // A paid order is untouched by this: only a pending one has a session to expire.
      cancelHold(data.order_id);
    };
    const onKey = event => { if (event.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    overlay.querySelector(".pay-modal__close").addEventListener("click", close);
    overlay.addEventListener("click", event => { if (event.target === overlay) close(); });

    try {
      checkout = await stripe.initEmbeddedCheckout({
        fetchClientSecret: async () => data.client_secret,
        // Once paid, the page is about to move to thanks.html. Stop treating
        // a close as a cancel.
        onComplete: () => { finished = true; document.removeEventListener("keydown", onKey); }
      });
      checkout.mount(overlay.querySelector(".pay-modal__mount"));
    } catch (error) {
      finished = true;
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      document.body.classList.remove("pay-modal-open");
      throw error;
    }
  }

  function bindBuy() {
    document.addEventListener("click", async event => {
      const btn = event.target.closest("[data-buy]");
      if (!btn || btn.disabled) return;
      // The admin's "What's public now" preview reuses these cards. A click
      // there must never start a real checkout.
      if (btn.closest(".rel-preview")) return;
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Opening checkout…";
      let outcome = "fallback";
      let detail = "";
      try {
        const res = await fetch("/api/checkout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ product_id: btn.dataset.buy })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.client_secret && data.publishable_key) {
          // The payment form opens inside the site. Put the button back first:
          // the buyer may close the form and want to try again.
          btn.disabled = false;
          btn.textContent = label;
          try {
            await openPayModal(data);
            return;
          } catch (error) {
            console.error("Could not open the payment form:", error);
            cancelHold(data.order_id);
            outcome = "fallback";
            detail = "stripe.js did not load";
          }
        } else if (res.ok && data.url) {
          window.location.assign(data.url);   // leave the button as it is while the page changes
          return;
        } else {
          outcome = data.error || "fallback";
          const missing = Array.isArray(data.missing) && data.missing.length ? `, missing ${data.missing.join(" ")}` : "";
          const why = data.why ? `: ${data.why}` : "";
          detail = `${res.status} ${data.error || "no reply from the server"}${missing}${why}`;
        }
      } catch (error) {
        console.error("Checkout request failed:", error);
        detail = "network error";
      }
      let text = BUY_MESSAGES[outcome] || BUY_MESSAGES.fallback;
      if (checkoutTestMode()) text += ` [${detail}]`;
      showBuyMessage(btn, text);
      if (outcome === "sold" || outcome === "unavailable") { btn.hidden = true; return; }
      btn.disabled = false;
      btn.textContent = label;
    });
    // The Back button restores this page frozen mid-click. Reload it so the
    // pieces and the Buy buttons are current.
    window.addEventListener("pageshow", event => { if (event.persisted) window.location.reload(); });
  }

  // Stripe sends a buyer who backs out to ?checkout=cancelled&order=…
  // Free the piece now instead of making everyone wait for the hold to run out.
  function handleCheckoutReturn() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("checkout") !== "cancelled") return;
    const order = params.get("order") || "";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(order)) {
      fetch("/api/checkout-cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ order_id: order })
      }).catch(() => { /* the hold runs out by itself */ });
    }
    params.delete("checkout");
    params.delete("order");
    const query = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (query ? "?" + query : "") + window.location.hash);

    const note = document.createElement("p");
    note.className = "checkout-note";
    note.setAttribute("role", "status");
    note.textContent = "Checkout cancelled. The piece has been released.";
    const main = document.querySelector("main");
    if (main) main.parentNode.insertBefore(note, main);
  }

  function start() {
    handleCheckoutReturn();
    // index.html carries both the folder homepage and the Shop.
    if (document.getElementById("landingHome") && document.getElementById("landingShop")) {
      bootLanding().catch(error => {
        console.error("Landing failed:", error);
        const homeEl = document.getElementById("landingHome");
        if (homeEl) homeEl.hidden = false;
        if (window.__landingResolve) window.__landingResolve();
        if (window.__landingReady) window.__landingReady();
      });
      return;
    }
    const home = document.getElementById("homeFolders");
    const archive = document.getElementById("archiveGrid");
    const page = document.getElementById("folderPage");
    const shop = document.getElementById("shopPage");
    if (!home && !archive && !page && !shop) return;

    const ready = window.PodaDB && window.PodaDB.isConfigured && market();
    if (!ready) {
      // The home folders are static links and still work; the other pages
      // have nothing to show without data.
      const target = archive || page || shop;
      if (target) target.innerHTML = `<p class="status-message">This page is unavailable right now.</p>`;
      return;
    }
    if (home) bootHome(home);
    if (archive) bootArchive(archive);
    if (page) bootFolder(page);
    if (shop) bootShop(shop);
  }

  /* ============================================================
     Inquire. Every Inquire and Ask a question link asks for an email first,
     so each person who asks is saved. The email goes in the subscribers list
     as an INQUIRY: on file, not mailed, unless they tick Market Notes. Then
     the link opens as before. Once saved on this device it is not asked again.
     ============================================================ */
  const INQ_KEY = "poda:inquiryEmail";
  const INQ_LINK = "a.folder-inquire, a.ff-inq";

  function savedInquiryEmail() {
    try { return localStorage.getItem(INQ_KEY) || ""; } catch (e) { return ""; }
  }

  // What the visitor is asking about, read from the mail subject.
  function inquiryAbout(href) {
    const m = /[?&]subject=([^&]*)/.exec(href || "");
    if (!m) return "";
    try { return decodeURIComponent(m[1]).replace(/^poda — /, ""); } catch (e) { return ""; }
  }

  function openInquiryGate(href) {
    const about = inquiryAbout(href);
    const overlay = document.createElement("div");
    overlay.className = "inq";
    overlay.innerHTML = `
      <form class="inq__card" role="dialog" aria-modal="true" aria-labelledby="inqT" novalidate>
        <button type="button" class="inq__x" aria-label="Close">×</button>
        <h2 class="inq__t" id="inqT">where can we reach you?</h2>
        ${about ? `<p class="inq__about">${esc(about)}</p>` : ""}
        <input class="inq__email" type="email" placeholder="email" aria-label="Email address" autocomplete="email" required />
        <label class="inq__opt"><input type="checkbox" /><span>also send me poda's Market Notes. unsubscribe anytime.</span></label>
        <p class="inq__msg" role="alert" hidden></p>
        <button class="inq__go" type="submit">continue →</button>
      </form>`;
    document.body.appendChild(overlay);
    const form = overlay.querySelector("form");
    const input = overlay.querySelector(".inq__email");
    const opt = overlay.querySelector(".inq__opt input");
    const msg = overlay.querySelector(".inq__msg");
    const go = overlay.querySelector(".inq__go");
    const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = e => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    overlay.querySelector(".inq__x").addEventListener("click", close);
    overlay.addEventListener("click", e => { if (e.target === overlay) close(); });
    setTimeout(() => input.focus(), 30);

    form.addEventListener("submit", async e => {
      e.preventDefault();
      const email = input.value.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        msg.textContent = "enter a valid email.";
        msg.hidden = false;
        input.setAttribute("aria-invalid", "true");
        return;
      }
      go.disabled = true;
      go.textContent = "saving…";
      try {
        if (window.PodaDB && typeof window.PodaDB.subscribe === "function") {
          await window.PodaDB.subscribe(opt.checked
            ? { email, source: "inquiry", about }
            : { email, source: "inquiry", status: "INQUIRY", consent: false, about });
        }
      } catch (error) {
        // A saving problem must never block someone from asking about a piece.
        console.error("Could not save the inquiry email:", error);
      }
      try { localStorage.setItem(INQ_KEY, email); } catch (error) { /* ask again next time */ }
      close();
      window.location.href = href;
    });
  }

  function bindInquiry() {
    document.addEventListener("click", e => {
      const link = e.target.closest && e.target.closest(INQ_LINK);
      if (!link || savedInquiryEmail()) return;
      if (e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      openInquiryGate(link.getAttribute("href"));
    });
  }

  bindBuy();
  bindDetail();
  bindInquiry();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
