/* ============================================================
   layout.js — shared site chrome (header nav + footer)
   Centralizes navigation so the vocabulary lives in ONE place
   (brief §14/§20). Runs on any page that includes an
   .app-sidebar and/or .site-footer; fills them in and marks the
   active link based on the current filename. The hard-coded nav
   in each HTML file stays as a no-JS fallback and is replaced
   here on load.
   ============================================================ */
(function () {
  "use strict";


  // Contextual return navigation. A detail link remembers the actual source
  // history entry instead of guessing its parent from the detail's URL.
  // Session data is tab-local and never added to shareable article URLs.
  function bindContextualBack() {
    const pendingKey = "poda:detail-navigation";
    const origin = window.location.origin;
    function url(value) {
      try {
        const u = new URL(value, window.location.href);
        return u.origin === origin && /^https?:$/.test(u.protocol) ? u : null;
      } catch (_) { return null; }
    }
    function kind(u) {
      if (!u) return "";
      const p = u.pathname.replace(/\/$/, "") || "/";
      if (p === "/" || p === "/index.html" || p === "/shop" || p === "/shop.html")
        return u.searchParams.get("view") === "shop" || p.startsWith("/shop") ? "Shop" : "Home";
      if (p === "/index" || p === "/index-list" || p === "/index-list.html" || p === "/lookbook" || p === "/lookbook.html") return "Index";
      if (p.startsWith("/index/") || p === "/study" || p === "/study.html") return "Index entry";
      if (p === "/note" || p === "/note.html") return "Note";
      if (p === "/inbox" || p === "/inbox.html") return "Inbox";
      if (p === "/archive" || p === "/archive.html") return "Archive";
      if (p === "/folder" || p === "/folder.html") return "Folder";
      return "";
    }
    function key(u) {
      if (!u) return "";
      const k = kind(u);
      let p = u.pathname.replace(/\/$/, "") || "/";
      if (k === "Home" || k === "Shop") p = "/";
      else if (k === "Index") p = "/index";
      else p = p.replace(/\.html$/, "");
      const q = new URLSearchParams(u.search);
      if (k === "Shop") q.set("view", "shop");
      q.sort();
      return p + "?" + q.toString();
    }
    function state() {
      return history.state && typeof history.state === "object" ? history.state : {};
    }
    function saveState(change) {
      try { history.replaceState({ ...state(), ...change }, "", location.href); return true; }
      catch (_) { return false; }
    }
    function readPending() {
      try { return JSON.parse(sessionStorage.getItem(pendingKey) || "null"); }
      catch (_) { return null; }
    }
    function writePending(value) {
      try { if (value) sessionStorage.setItem(pendingKey, JSON.stringify(value)); else sessionStorage.removeItem(pendingKey); }
      catch (_) { /* direct referrer fallback still works */ }
    }
    const current = url(location.href);
    const currentKind = kind(current);
    const isDetail = ["Index entry", "Note", "Folder"].includes(currentKind);
    const ref = document.referrer ? url(document.referrer) : null;
    let incoming = state().podaIncoming;
    const pending = readPending();
    if (pending && Date.now() - pending.at < 120000 &&
        key(current) === pending.to && ref && key(ref) === key(url(pending.from))) {
      incoming = { from: pending.from, to: pending.to, tracked: true };
      saveState({ podaIncoming: incoming });
      writePending(null);
    } else if (!incoming && isDetail && ref && kind(ref) && key(ref) !== key(current)) {
      // E.g. open in a new tab: a normal link back, never history.back().
      incoming = { from: ref.href, to: key(current), tracked: false };
    }
    const source = incoming && incoming.to === key(current) ? url(incoming.from) : null;
    const validSource = source && kind(source) && key(source) !== key(current);
    function backLink(a) {
      if (!a || !validSource) return;
      if (a.dataset.podaBack === "1") return;
      a.href = source.href;
      a.textContent = ["Index entry", "Note"].includes(kind(source)) ? "← Back" : "← " + kind(source);
      a.dataset.podaBack = "1";
    }
    if (validSource && (isDetail || (currentKind === "Shop" && incoming.tracked))) {
      const update = () => {
        if (currentKind === "Index entry") backLink(document.querySelector(".study-article__eyebrow > a:first-child"));
        else if (currentKind === "Note") backLink(document.querySelector(".note-article__eyebrow > a:first-child"));
        else if (currentKind === "Folder") backLink(document.querySelector(".folder-page__back"));
        else if (currentKind === "Shop") {
          const heading = document.querySelector("#shopPage .shop-name");
          if (heading && !heading.parentElement.querySelector("[data-poda-back]")) {
            const a = document.createElement("a");
            a.className = "folder-page__back";
            backLink(a);
            heading.before(a);
          }
        }
      };
      update();
      // Detail content is rendered after an asynchronous database request;
      // Shop may also refresh its markup while the page is open.
      const main = document.querySelector("main") || document.body;
      const observer = new MutationObserver(update);
      observer.observe(main, { childList: true, subtree: true });
      // The Shop mount may be outside the first (hidden) landing main.
      const shop = document.getElementById("shopPage");
      if (shop && !main.contains(shop)) observer.observe(shop, { childList: true, subtree: true });
    }

    const filterSelectors = [".ff-filters button[aria-pressed='true']", ".ff-dflt button[aria-pressed='true']", ".menu button[data-filter][aria-pressed='true']"];
    function rememberFilters() {
      return filterSelectors.map(selector => {
        const buttons = [...document.querySelectorAll(selector)];
        const button = buttons.find(b => b.getClientRects().length);
        return button ? button.dataset.f || button.dataset.df || button.dataset.filter || "" : "";
      });
    }
    function restoreFilters(values) {
      if (!values) return;
      [".ff-filters button[data-f]", ".ff-dflt button[data-df]", ".menu button[data-filter]"].forEach((selector, i) => {
        const button = [...document.querySelectorAll(selector)].find(b => b.getClientRects().length &&
          (b.dataset.f || b.dataset.df || b.dataset.filter) === values[i]);
        if (button && button.getAttribute("aria-pressed") !== "true") button.click();
      });
    }

    // Only ordinary same-tab navigation is tracked. External links, downloads,
    // header navigation, and modified clicks retain normal browser behavior.
    document.addEventListener("click", event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const a = event.target.closest("a[href]");
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      if (a.dataset.podaBack === "1" && validSource && incoming.tracked && history.length > 1) {
        event.preventDefault();
        history.back();
        return;
      }
      if (!kind(current) || !a.closest("main, #shopPage, #buildingPage, #folderPage, .ff-panel")) return;
      const destination = url(a.href);
      const toKind = kind(destination);
      if (!["Index entry", "Note", "Folder"].includes(toKind) &&
          !(toKind === "Shop" && a.matches(".ed-shop__link"))) return;
      if (key(destination) === key(current)) return;
      const panel = a.closest(".ff-panel");
      const snapshot = {
        target: key(destination), cls: a.className,
        top: a.getBoundingClientRect().top, y: window.scrollY,
        panel: !!panel, panelY: panel ? panel.scrollTop : 0,
        filters: rememberFilters()
      };
      saveState({ podaDeparture: snapshot });
      writePending({ from: location.href, to: snapshot.target, at: Date.now() });
    });

    // Native BFCache preserves the entire page, including its filters and
    // scroll position. When the browser rebuilds an async feed instead,
    // wait for the actual entry and restore its viewport position.
    const nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
    const snapshot = nav && nav.type === "back_forward" && state().podaDeparture;
    if (snapshot) {
      let stopped = false, timer = 0;
      const start = Date.now();
      window.addEventListener("pageshow", event => {
        if (event.persisted) { stopped = true; clearTimeout(timer); }
      });
      const restore = () => {
        if (stopped) return;
        if (snapshot.panel) {
          const panel = document.querySelector(".ff-panel");
          const opener = document.querySelector("[data-feed-open]");
          if (panel && panel.hidden && opener) opener.click();
        }
        restoreFilters(snapshot.filters);
        const links = [...document.querySelectorAll("main a[href], .ff-panel a[href]")].filter(a =>
          key(url(a.href)) === snapshot.target && a.getClientRects().length);
        const chosen = links.find(a => a.className === snapshot.cls) || links[0];
        if (chosen) {
          const panel = snapshot.panel && chosen.closest(".ff-panel");
          const position = () => {
            if (panel) panel.scrollTop += chosen.getBoundingClientRect().top - snapshot.top;
            else window.scrollTo({ top: window.scrollY + chosen.getBoundingClientRect().top - snapshot.top, behavior: "instant" });
          };
          position();
          requestAnimationFrame(position);
          return;
        }
        if (Date.now() - start < 7500) timer = setTimeout(restore, 120);
        else window.scrollTo({ top: snapshot.y, behavior: "instant" });
      };
      timer = setTimeout(restore, 80);
    }
  }

  // Primary navigation — the one source of truth for the site's structure.
  const PRIMARY = [
    { href: "index.html?view=shop", label: "Shop", floor: "G" },
    { href: "/index",           label: "Index", floor: "01" },
    { href: "inbox.html",        label: "Inbox", floor: "02" }
  ];
  // Sell with poda lives in the blue footer only, not in the header.
  const SELL = { href: "sell.html", label: "Sell with poda" };
  // The 3D folder homepage. index.html shows the Shop while a release is live,
  // so the folders need their own way in: ?view=home always shows them. On
  // desktop the link sits with Seller login and Admin; on phones it is in the
  // menu.
  const FOLDERS_HREF = "index.html?view=home";

  // "seller" marks the link that turns into "My Closet" for a signed-in seller.
  // Public folders switch: keep in step with PUBLIC_FOLDERS in folders.js.
  const PUBLIC_FOLDERS = false;
  window.PODA_PUBLIC_FOLDERS = PUBLIC_FOLDERS; // note.html, study.js and script.js read this
  const SECONDARY = [
    ...(PUBLIC_FOLDERS ? [
      { href: "archive.html", label: "Archive" },
      { href: FOLDERS_HREF, label: "Folders" }
    ] : []),
    { href: "seller.html", label: "Seller login", seller: true },
    { href: "admin.html", label: "Admin" }
  ];

  // Footer only, so the header stays short.
  const FOOTER_EXTRA = [
    { href: "policies.html", label: "Shipping & returns" },
    { href: "terms.html", label: "Terms" },
    { href: "privacy.html", label: "Privacy" }
  ];

  const SOCIAL = [
    { href: "https://instagram.com/podacapital", label: "Instagram" },
    { href: "https://x.com/podacap",             label: "X" }
  ];

  function currentFile() {
    // An Index entry lives at /index/<name> but is the study page.
    const here = window.location.pathname;
    if (here.indexOf("/index/") === 0) return "study.html";
    if (here === "/index") return "/index";
    // The live site drops the .html from the address, so put it back to compare.
    let file = (here.split("/").pop() || "index.html").toLowerCase();
    if (file.indexOf(".") === -1) file += ".html";
    return file;
  }

  // Map detail pages back onto their section so the nav highlights correctly.
  function activeFileFor(file) {
    if (file === "item.html") return "index.html";
    // The Shop is the homepage; old shop.html links redirect there.
    if (file === "shop.html") return "index.html";
    if (file === "note.html") return "inbox.html";
    // A study opens from the Index.
    if (file === "study.html" || file === "index-list.html") return "/index";
    // A release page lights up nothing at first: folders.js marks Shop only for
    // the release that is in Shop now, and Archive for a past one.
    return file;
  }

  function linkHTML(item, active) {
    const isActive = item.href.split("?")[0] === active && !(item.label === "Shop" && ["building", "home"].includes(document.body.dataset.landing));
    const seller = item.seller ? " data-seller-link" : "";
    return `<a href="${item.href}"${isActive ? ' class="is-active" aria-current="page"' : ""}${seller}>${item.label}</a>`;
  }

  function renderHeader(active) {
    const header = document.querySelector(".site-header");
    const inner = header && header.querySelector(".site-header__inner");
    if (!header || !inner || header.classList.contains("site-header--admin")) return;

    const floorIndex = PRIMARY.findIndex(item => item.href.split("?")[0] === active);
    const current = PRIMARY[floorIndex];
    const floorLabel = current ? current.floor + " - " + current.label : "Floors";
    // Root-relative targets also work from /index/<entry>.
    const targetHref = item => item.href.startsWith("/") ? item.href : "/" + item.href;
    function arrow(direction, destination) {
      const icon = '<span class="poda-elevator__chevron" aria-hidden="true"></span>';
      const classes = "poda-elevator__arrow poda-elevator__arrow--" + direction;
      if (!destination) return `<span class="${classes} is-disabled" aria-hidden="true">${icon}</span>`;
      const label = (direction === "up" ? "Up to " : "Down to ") + destination.floor + " - " + destination.label;
      return `<a class="${classes}" href="${targetHref(destination)}" aria-label="${label}" title="${label}">${icon}</a>`;
    }
    header.classList.add("site-header--elevator");
    document.body.classList.toggle("poda-elevator-page", !!current);
    inner.innerHTML = `
      <a class="site-logo" href="/"><img src="/logo-blue.png" alt="poda" /></a>
      <div class="poda-elevator">
        <button type="button" class="poda-elevator__floor" id="navToggle" aria-label="${floorLabel}. Open floor directory" aria-controls="podaFloorDirectory" aria-expanded="false">
          <span>${floorLabel}</span><span class="poda-elevator__caret" aria-hidden="true"></span>
        </button>
        <nav class="site-nav poda-elevator__directory" id="podaFloorDirectory" aria-label="Floor directory" hidden>
          ${PRIMARY.slice().reverse().map(item => `<a href="${item.href}"${item === current ? ' class="is-active" aria-current="page"' : ""}><span class="poda-elevator__number">${item.floor}</span><span>${item.label}</span></a>`).join("")}
        </nav>
        ${current ? `<nav class="poda-elevator__arrows" aria-label="Elevator navigation">
          ${arrow("up", PRIMARY[floorIndex + 1])}
          ${arrow("down", PRIMARY[floorIndex - 1])}
        </nav>` : ""}
      </div>
    `;
    // Preserve the site's existing relative href values for release-page 
    // active-link detection; resolve them from the root on nested Index URLs.
    if (location.pathname.startsWith("/index/")) {
      inner.querySelectorAll(".poda-elevator__directory a").forEach(a => {
        const href = a.getAttribute("href");
        if (!href.startsWith("/")) a.href = "/" + href;
      });
    }
  }

  // Floor directory is accessible with keyboard, touch and pointer.
  function bindMobileNav() {
    document.addEventListener("click", event => {
      const header = document.querySelector(".site-header--elevator");
      if (!header) return;
      const toggle = event.target.closest("#navToggle");
      const directory = header.querySelector("#podaFloorDirectory");
      if (toggle && header.contains(toggle)) {
        const open = directory.hidden;
        directory.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        return;
      }
      if (!directory.hidden && (!event.target.closest(".poda-elevator") || event.target.closest(".poda-elevator__directory a"))) {
        closeMobileNav(header);
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const header = document.querySelector(".site-header--elevator");
      const directory = header && header.querySelector("#podaFloorDirectory");
      if (directory && !directory.hidden) {
        closeMobileNav(header);
        header.querySelector("#navToggle").focus();
      }
    });
  }
  function closeMobileNav(header) {
    const toggle = header.querySelector("#navToggle");
    const directory = header.querySelector("#podaFloorDirectory");
    if (directory) directory.hidden = true;
    if (toggle) toggle.setAttribute("aria-expanded", "false");
  }

  function renderFooter() {
    const footer = document.querySelector(".site-footer");
    if (!footer) return;

    // Folder-desktop homepage: Sell with poda and the social links, nothing else.
    if (footer.dataset.variant === "minimal") {
      footer.innerHTML = `
        <nav class="footer-links footer-links--standalone" aria-label="Footer">
          ${[SELL, ...SECONDARY, ...FOOTER_EXTRA].map(i => `<a href="${i.href}"${i.seller ? " data-seller-link" : ""}>${i.label}</a>`).join("")}
          ${SOCIAL.map(s => `<a href="${s.href}" target="_blank" rel="noopener">${s.label} ↗</a>`).join("")}
        </nav>
      `;
      return;
    }

    footer.innerHTML = `
      <div class="footer-top">
        <div class="footer-brand-block">
          <img class="footer-brand" src="logo-blue.png" alt="poda" />
          <span class="footer-tag">Curated clothing</span>
          <span class="footer-tag">New York + Washington, DC + Los Angeles</span>
        </div>
        <nav class="footer-nav" aria-label="Footer">
          ${PRIMARY.concat(SELL, SECONDARY, FOOTER_EXTRA).map(i => `<a href="${i.href}"${i.seller ? " data-seller-link" : ""}>${i.label}</a>`).join("")}
        </nav>
        <nav class="footer-links" aria-label="Social">
          ${SOCIAL.map(s => `<a href="${s.href}" target="_blank" rel="noopener">${s.label} ↗</a>`).join("")}
        </nav>
      </div>
      <div class="footer-signup">
        <span class="footer-tag">Sign up for new arrivals &amp; notes</span>
        <div data-poda-subscribe="footer"></div>
      </div>
      <div class="footer-bottom">
        <span>© ${new Date().getFullYear()} poda</span>
      </div>
      <div class="footer-status">PODA SYSTEM ONLINE</div>
    `;
    if (window.PodaSubscribe) {
      const el = footer.querySelector("[data-poda-subscribe]");
      if (el) window.PodaSubscribe.mount(el, { source: "footer", compact: true });
    }
  }

  // Accepted sellers get a clear way back to their closet. Only runs on
  // pages that load the marketplace data layer, and only for a signed-in
  // supplier (admins can read every supplier row, so the role is checked
  // rather than just "has a supplier").
  async function addClosetLink() {
    const db = window.PodaDB;
    const market = window.PodaMarketplace;
    if (!db || !db.isConfigured || !market) return;
    try {
      const profile = await market.myProfile();
      if (!profile || profile.role !== "supplier") return;
      // Every "Seller login" link, in the header, the menu and the footer,
      // becomes "My Closet" for a signed-in supplier.
      document.querySelectorAll("[data-seller-link]").forEach(a => { a.textContent = "My Closet"; });
    } catch (e) { /* no closet link is better than a broken header */ }
  }

  // The loading screen (style.css) stays up until the page has its content:
  // the fonts are in (or 0.8 seconds have passed) and no "Loading…" / "Opening…"
  // placeholder is left. It always lifts after 4 seconds, so a slow request
  // never traps anyone. It does not wait for every image.
  function releaseLoader() {
    const root = document.documentElement;
    if (root.classList.contains("poda-ready")) return;
    const started = Date.now();
    let fontsIn = !document.fonts;
    if (document.fonts) {
      const done = () => { fontsIn = true; };
      document.fonts.ready.then(done);
      setTimeout(done, 800);
    }
    const waiting = () => [...document.querySelectorAll("main .status-message, main [aria-live]")]
      .some(el => /^\s*(loading|opening)\b/i.test(el.textContent || ""));
    const check = () => {
      if ((fontsIn && !waiting()) || Date.now() - started > 4000) {
        requestAnimationFrame(() => { root.classList.add("poda-ready"); if (window.performance && performance.mark) performance.mark("poda-ready"); });
      } else {
        setTimeout(check, 80);
      }
    };
    check();
  }
  // Coming back with the Back button restores the page as it was: no loader.
  window.addEventListener("pageshow", e => {
    if (e.persisted) document.documentElement.classList.add("poda-ready");
  });

  function init() {
    const active = activeFileFor(currentFile());
    renderHeader(active);
    renderFooter();
    bindMobileNav();
    addClosetLink();
    releaseLoader();
  }

  // index.html chooses between the Shop and the folder homepage first, so
  // the header and footer are drawn for the right one. The timeout means a
  // failed script can never leave the page without a header.
  function boot() {
    bindContextualBack();
    const ready = window.PODA_LANDING_READY;
    if (!ready) { init(); return; }
    Promise.race([ready, new Promise(resolve => setTimeout(resolve, 4000))]).then(init);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
