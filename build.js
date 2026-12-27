#!/usr/bin/env node
/* ============================================================
   build.js — Cloudflare Worker (static assets) build step.

   This is a filter-and-copy step, not a bundler: it copies ONLY the
   files below into dist/, so internal planning docs, spreadsheets,
   and local sync artifacts (which all live in the repo root) never
   ship to the public site. Nothing here transforms file contents —
   home.html/index.html and every other page stay hand-authored,
   single-source files; this script never generates or duplicates
   page markup.

   dist/_worker.js (copied from the repo-root _worker.js below) is
   Cloudflare's Worker entry point — see wrangler.toml. Everything
   else in dist/ is served as static assets via the ASSETS binding.

   Run: node build.js
   ============================================================ */
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const OUT = path.join(ROOT, "dist");

// Allowlist: only files listed here are ever copied to dist/. Adding a
// new public page or script means adding it here — that's intentional,
// so nothing new can leak into the deployment by accident.
const INCLUDE = [
  "_worker.js",
  ".assetsignore",

  "index.html",
  "home.html",
  "admin.html",
  "archive.html",
  "seller.html",
  "drop.html", // redirect stub -> index.html (the Shop is the homepage)
  "shop.html",
  "folder.html",
  "item.html",
  "index-list.html", // served at /index by the Worker
  "inbox.html",
  "desk.css",
  "desk.js",
  "assets/inbox/the-partners.webp",
  "assets/inbox/echo-chamber.webp",
  "assets/inbox/after-hours.webp",
  "assets/inbox/rush-hour.webp",
  "assets/inbox/lowlife.webp",
  "assets/ground-floor/ground-floor-v3.mp4",
  "assets/ground-floor/ground-floor-poster.jpg",
  "note.html",
  "policies.html",
  "terms.html",
  "privacy.html",
  "build.html", // /build: the product case study, a simulated walkthrough only
  "how-it-works.html", // /how-it-works: the seller click-through
  "sell.html",
  // "source.html" is kept in the repo but off the site for now: add it back here to publish it.
  "study.html",
  "thanks.html",
  "unsubscribe.html",

  "style.css",
  "admin.css",
  "casestudy.css",
  "howitworks.css",

  "casestudy.js",
  "howitworks.js",
  "howitworks.interest.js",
  "script.js",
  "tz.js",
  "finance.js",
  "release.js",
  "pickboard.js",
  "inventory-upload.js",
  "dashboard-core.js",
  "dashboard.js",
  "layout.js",
  "shell.js",
  "folders.js",
  "lookbook.js",
  // Personal shopping requests are paused; source remains in the repository.
  "study.js",
  "submit.js",
  "apply.js",
  "sell-interest.js",
  "subscribe.js",
  "admin.js",
  "seller.js",
  "excel-export.js",
  "db.js",
  "marketplace-db.js",
  "supabase-config.js",
  "supabase.min.js",

  "logo-white.png",
  "logo-blue.png",
  "favicon.png",
  "assets/folders/poda-folder.svg",
  "assets/folders/poda-folder-unread.svg",
  "assets/folders/poda-notification-badge.svg",
  "assets/agents/agents-row.webp", // /build: the four-figure illustration, desktop
  "assets/agents/agent-questlove.webp", // /build: one crop per figure, for phones
  "assets/agents/agent-tracy.webp",
  "assets/agents/agent-magic.webp",
  "assets/agents/agent-tuck.webp",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
  "manifest.json",

  // Market Note Publishing Studio (Module 3) — vendored/committed, same
  // pattern as supabase.min.js above. poda-editor.bundle.js is built from
  // src/editor/** via `npm run build:editor`; see README.md.
  "poda-dompurify.min.js",
  "poda-editor.bundle.js"
];

function copyFile(name) {
  const src = path.join(ROOT, name);
  if (!fs.existsSync(src)) {
    console.warn(`(skip) not found: ${name}`);
    return false;
  }
  const dest = path.join(OUT, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let copied = 0;
INCLUDE.forEach(name => { if (copyFile(name)) copied++; });

console.log(`Build complete — ${copied}/${INCLUDE.length} file(s) copied to ${path.relative(ROOT, OUT)}/`);
