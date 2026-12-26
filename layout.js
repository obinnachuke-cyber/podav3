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

  // Primary navigation — the one source of truth for the site's structure.
  const PRIMARY = [
    { href: "index.html?view=shop", label: "Shop" },
    { href: "inbox.html",        label: "Inbox" },
    { href: "/index",           label: "Index" },
    { href: "archive.html",      label: "Archive" }
  ];
  // Sell with poda lives in the blue footer only, not in the header.
  const SELL = { href: "sell.html", label: "Sell with poda" };
  // The 3D folder homepage. index.html shows the Shop while a release is live,
  // so the folders need their own way in: ?view=home always shows them. On
  // desktop the link sits with Seller login and Admin; on phones it is in the
  // menu.
  const FOLDERS_HREF = "index.html?view=home";

  // "seller" marks the link that turns into "My Closet" for a signed-in seller.
  const SECONDARY = [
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
    const isActive = item.href.split("?")[0] === active && !(item.label === "Shop" && document.body.dataset.landing === "building");
    const seller = item.seller ? " data-seller-link" : "";
    return `<a href="${item.href}"${isActive ? ' class="is-active" aria-current="page"' : ""}${seller}>${item.label}</a>`;
  }

  function renderHeader(active) {
    // The header bar is white on every page, so it always gets the blue logo.
    const logo = "logo-blue.png";
    const header = document.querySelector(".site-header");
    const inner = header && header.querySelector(".site-header__inner");
    if (!header || !inner) return;

    // The folder-desktop homepage (index.html) gets a stripped header: the
    // logo, and on the right the links that do not belong to a folder. It IS
    // the homepage, so there is no separate "Home" link.
    if (header.dataset.variant === "minimal") {
      const homeLinks = SECONDARY;
      inner.innerHTML = `
        <a class="site-logo" href="index.html"><img src="${logo}" alt="poda" /></a>
        <nav class="site-header__utility site-header__utility--home" aria-label="More from poda">
          ${homeLinks.map(i => linkHTML(i, active)).join("")}
        </nav>
      `;
      return;
    }

    inner.innerHTML = `
      <a class="site-logo" href="index.html"><img src="${logo}" alt="poda" /></a>
      <nav class="site-nav" aria-label="Primary">
        ${PRIMARY.map(i => linkHTML(i, active)).join("")}
        <a class="site-nav__folders" href="${FOLDERS_HREF}">Folders</a>
        <a class="site-nav__seller" href="seller.html" data-seller-link>Seller login</a>
      </nav>
      <div class="site-header__utility">
        <a class="site-header__folders" href="${FOLDERS_HREF}">Folders</a>
        ${SECONDARY.map(i => linkHTML(i, active)).join("")}
        <button type="button" class="site-header__menu" id="navToggle" aria-label="Open menu" aria-expanded="false">Menu</button>
      </div>
    `;
  }

  // —— Mobile menu: one delegated handler covers every page's header. ——
  function bindMobileNav() {
    document.addEventListener("click", event => {
      const toggle = event.target.closest("#navToggle");
      if (toggle) {
        const header = document.querySelector(".site-header");
        if (!header) return;
        const isOpen = header.classList.toggle("is-open");
        toggle.setAttribute("aria-expanded", String(isOpen));
        toggle.textContent = isOpen ? "Close" : "Menu";
        return;
      }
      if (event.target.closest(".site-nav a")) {
        const openHeader = document.querySelector(".site-header.is-open");
        if (openHeader) closeMobileNav(openHeader);
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const openHeader = document.querySelector(".site-header.is-open");
      if (openHeader) closeMobileNav(openHeader);
    });
  }

  function closeMobileNav(header) {
    header.classList.remove("is-open");
    const toggle = document.getElementById("navToggle");
    if (toggle) {
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = "Menu";
    }
  }

  function renderFooter() {
    const footer = document.querySelector(".site-footer");
    if (!footer) return;

    // Folder-desktop homepage: Sell with poda and the social links, nothing else.
    if (footer.dataset.variant === "minimal") {
      footer.innerHTML = `
        <nav class="footer-links footer-links--standalone" aria-label="Footer">
          <a href="${SELL.href}">${SELL.label}</a>
          ${SOCIAL.map(s => `<a href="${s.href}" target="_blank" rel="noopener">${s.label} ↗</a>`).join("")}
        </nav>
      `;
      return;
    }

    footer.innerHTML = `
      <div class="footer-top">
        <div class="footer-brand-block">
          <img class="footer-brand" src="logo-blue.png" alt="poda" />
          <span class="footer-tag">Selective retail / market intelligence</span>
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
        <span class="footer-tag">Sign up to hear about the next drop &amp; updates</span>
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
