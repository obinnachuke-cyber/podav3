/* ============================================================
   Poda Capital — Admin (Closet OS)
   Vanilla JS over a shared Supabase database (via window.PodaDB).

   Poda is a curated consignment retailer: interesting closets supply
   inventory, Poda selects the strongest pieces into recurring drops.
   An item moves through five stages:

     CLOSET     the owner has it; not offered for sale
     AVAILABLE  the owner is willing to sell it
     SELECTED   Poda picked it for an upcoming drop
     LIVE       it's for sale in the current drop
     SOLD       it sold

   Consignors don't log in (admin-managed): the admin enters each
   closet's items and moves them through the workflow here.
   ============================================================ */

"use strict";

/* —— Constants —— */
const CATEGORIES = ["Shirt", "Jacket", "Pants", "Denim", "Knit", "Shoe", "Bag", "Accessory", "Other"];
const CONDITIONS = ["New", "Excellent", "Very Good", "Good", "Fair"];
const STATUSES = ["Closet", "Available", "Selected", "Live", "Sold"];

// —— Overhaul additions ——
// Source of supply (brief §2): drives the "source mix" metrics + card labels.
const SOURCE_TYPES = ["brand", "vintage", "closet"];
const SOURCE_LABELS = { brand: "Independent Brand", vintage: "Vintage Seller", closet: "Private Closet" };

// Transaction type (brief §2/§9): decides which CTA the product shows.
const TRANSACTION_TYPES = ["poda_sale", "assisted", "partner", "sourcing"];
const TRANSACTION_LABELS = {
  poda_sale: "Purchase through poda",
  assisted:  "Request to purchase",
  partner:   "View at partner",
  sourcing:  "Source something similar"
};

// Default Poda commission (30–35% range in the brief). Per-item overridable.
const DEFAULT_COMMISSION_PCT = 32;

// Lifecycle is linear: Closet → Available → Selected → Live → Sold.
// You can move one step forward or back from the card/row dropdown.
const STAGE_INDEX = { Closet: 0, Available: 1, Selected: 2, Live: 3, Sold: 4 };

const TRANSITIONS = {
  Closet:    ["Closet", "Available"],
  Available: ["Closet", "Available", "Selected"],
  Selected:  ["Available", "Selected", "Live"],
  Live:      ["Selected", "Live", "Sold"],
  Sold:      ["Live", "Sold"]
};

// Fields owned by each stage (dot-paths). Cleared when an item is reverted
// below that stage so the data is re-entered on the way back up. (Closet /
// Available are the base — closet + availability info is never auto-cleared.)
const STAGE_FIELDS = {
  Selected: ["dropNumber", "dateSelected", "pricing.currentListPrice"],
  Live:     ["dateLive", "verified"],
  Sold:     ["dateSold", "soldActuals.finalSalePrice"]
};

// Inputs required to legitimately sit at each stage. Any reached-stage
// requirement left blank is flagged on the card.
const REQUIRED_FIELDS = {
  Selected: [["dropNumber", "Drop #"], ["pricing.currentListPrice", "List Price"]],
  Sold:     [["soldActuals.finalSalePrice", "Sold Price"]]
};

/* —— App state —— */
const state = {
  items: [],
  view: "dashboard",
  editingId: null,        // id being edited, or null for a new item
  draftImages: [],        // images in the open modal
  draftPrimary: "",       // primary image (data URL / URL) in the open modal
  filters: { status: "All", category: "All", owner: "All", brand: "" }
};

/* ============================================================
   Storage
   ============================================================ */
async function loadItems() {
  return await window.PodaDB.getItems();
}

function getItemById(id) {
  return state.items.find(item => item.id === id) || null;
}

async function upsertItem(item) {
  const index = state.items.findIndex(existing => existing.id === item.id);
  if (index >= 0) state.items[index] = item;
  else state.items.push(item);
  try {
    await window.PodaDB.upsertItem(item);
  } catch (error) {
    alert("Could not save to the database. Check your connection and try again.");
    throw error;
  }
}

async function deleteItemById(id) {
  state.items = state.items.filter(item => item.id !== id);
  try {
    await window.PodaDB.deleteItem(id);
  } catch (error) {
    alert("Could not delete from the database. Check your connection and try again.");
    throw error;
  }
}

/* —— Blank item factory (keeps the data model in one place) —— */
function blankItem() {
  return {
    id: "",
    images: [],
    primaryImage: "",
    brand: "",
    brandCode: "",
    itemCode: "",            // PODA-[drop]-[cat]-[seq], e.g. PODA-001-FW-001
    itemName: "",
    category: "",
    size: "",
    measurements: "",        // free text, e.g. "Chest 21in, Length 28in"
    material: "",
    color: "",
    condition: "",
    conditionNotes: "",
    season: "",              // era / season when known
    status: "Closet",

    // —— Source / supply (brief §2) ——
    sourceType: "brand",     // brand | vintage | closet
    sourceName: "",          // e.g. "Independent Brand 01"

    // —— Transaction (brief §2/§9): drives which CTA shows ——
    transactionType: "poda_sale", // poda_sale | assisted | partner | sourcing
    externalUrl: "",         // partner link when transactionType === "partner"

    // —— Closet / consignment ——
    closetOwner: "",         // which closet this piece belongs to
    ownerMinPayout: 0,       // amount the owner is comfortable receiving
    commissionPercent: DEFAULT_COMMISSION_PCT,

    // —— Selection / drop ——
    dropNumber: "",          // e.g. "001"
    verified: false,         // Poda has the piece in hand + checked it

    // —— Copy ——
    publicDescription: "",
    selectionReason: "",     // "Why poda selected it" (brief §9)
    privateNotes: "",

    // —— Stage dates ——
    dateAdded: new Date().toISOString().slice(0, 10),
    dateSelected: "",
    dateLive: "",
    dateSold: "",

    // Poda's list price lives in pricing.currentListPrice; the final sale
    // price lives in soldActuals.finalSalePrice. Kept as sub-objects so the
    // existing Excel/backup tooling keeps working unchanged.
    pricing: { currentListPrice: 0 },
    soldActuals: { finalSalePrice: 0 }
  };
}

/* ============================================================
   Calculations — single source of truth
   ============================================================ */
function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function daysBetween(startDate, endDate) {
  const start = new Date(startDate);
  const end = new Date(endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return Math.floor((end - start) / 86400000);
}

/**
 * calc(item) — every derived consignment figure for one item.
 * commission is Poda's cut; the owner payout is what's left for the closet.
 */
function calc(item) {
  const p  = item.pricing || {};
  const sa = item.soldActuals || {};

  const listPrice = num(p.currentListPrice);
  const pct = item.commissionPercent === undefined || item.commissionPercent === null || item.commissionPercent === ""
    ? DEFAULT_COMMISSION_PCT
    : num(item.commissionPercent);
  const frac = pct / 100;

  // Expected (while Selected / Live), from the list price.
  const expectedCommission = listPrice * frac;
  const expectedOwnerPayout = listPrice - expectedCommission;

  // Actual (once Sold), from the final sale price.
  const soldPrice = num(sa.finalSalePrice);
  const finalCommission = soldPrice * frac;       // Poda revenue on this piece
  const ownerPayout = soldPrice - finalCommission; // owed to the closet owner

  const today = new Date().toISOString().slice(0, 10);
  const soldDate = item.dateSold || sa.dateSold;
  const daysToSell = (item.dateLive && soldDate) ? daysBetween(item.dateLive, soldDate) : null;
  const daysLive = (item.dateLive && item.status === "Live") ? daysBetween(item.dateLive, today) : null;

  return {
    listPrice, pct,
    expectedCommission, expectedOwnerPayout,
    soldPrice, finalCommission, ownerPayout,
    daysToSell, daysLive
  };
}

/* ============================================================
   Dashboard metrics — across all items
   ============================================================ */
function dashboardMetrics(items) {
  const byStatus = status => items.filter(item => item.status === status);
  const available = byStatus("Available");
  const selected  = byStatus("Selected");
  const live      = byStatus("Live");
  const sold       = byStatus("Sold");

  const gmv = sold.reduce((sum, item) => sum + calc(item).soldPrice, 0);
  const podaRevenue = sold.reduce((sum, item) => sum + calc(item).finalCommission, 0);
  const owedToConsignors = sold.reduce((sum, item) => sum + calc(item).ownerPayout, 0);
  const avgSalePrice = sold.length ? gmv / sold.length : 0;

  // Sell-through across pieces that reached the store (live + sold).
  const throughDenom = sold.length + live.length;
  const sellThroughRate = throughDenom > 0 ? sold.length / throughDenom : 0;

  const daysList = sold.map(item => calc(item).daysToSell).filter(v => v !== null);
  const avgDaysToSell = daysList.length ? daysList.reduce((s, v) => s + v, 0) / daysList.length : 0;

  const closets = new Set(items.map(item => (item.closetOwner || "").trim()).filter(Boolean));

  return {
    totalItems: items.length,
    closets: closets.size,
    availableCount: available.length,
    selectedCount: selected.length,
    liveCount: live.length,
    soldCount: sold.length,
    gmv, podaRevenue, owedToConsignors, avgSalePrice,
    sellThroughRate, avgDaysToSell
  };
}

/* ============================================================
   Formatting helpers
   ============================================================ */
function formatMoney(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD", maximumFractionDigits: 0
  }).format(num(value));
}

function formatMoney2(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2
  }).format(num(value));
}

function formatPercent(fraction) {
  return `${(num(fraction) * 100).toFixed(1)}%`;
}

function escapeHTML(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function statusBadgeClass(status) {
  const map = {
    "Closet":    "badge--draft",
    "Available": "badge--available",
    "Selected":  "badge--selected",
    "Live":      "badge--listed",
    "Sold":      "badge--sold"
  };
  return map[status] || "badge--draft";
}

function statusBadge(status) {
  return `<span class="badge ${statusBadgeClass(status)}">${escapeHTML(status || "—")}</span>`;
}

function dropLabel(item) {
  const n = String(item.dropNumber || "").trim();
  return n ? `Drop ${n}` : "—";
}

function primaryImageUrl(item) {
  if (item.primaryImage) return item.primaryImage;
  if (Array.isArray(item.images) && item.images.length) return item.images[0];
  return "";
}

function thumbCell(item) {
  const url = primaryImageUrl(item);
  if (!url) return `<span class="table-thumb table-thumb--empty">No img</span>`;
  return `<img class="table-thumb" src="${escapeHTML(url)}" alt="" loading="lazy" />`;
}

/* —— Inline status dropdown (only valid transitions; locked when stuck) —— */
function statusSelect(item) {
  const allowed = TRANSITIONS[item.status] || [item.status];
  const options = allowed.map(status =>
    `<option value="${escapeHTML(status)}"${status === item.status ? " selected" : ""}>${escapeHTML(status)}</option>`
  ).join("");
  const locked = allowed.length <= 1 ? " disabled" : "";
  return `<select class="status-select" data-status-for="${escapeHTML(item.id)}"${locked} aria-label="Status">${options}</select>`;
}

/* ============================================================
   Item ID generation — PODA-YY-BRAND-CATEGORY-###
   ============================================================ */
function makeBrandCode(brand) {
  return String(brand || "").toUpperCase().replace(/\s+/g, "").slice(0, 8);
}

function generateItemId(item) {
  const yy = String(new Date().getFullYear()).slice(-2);
  const brandCode = (item.brandCode || makeBrandCode(item.brand) || "UNK").toUpperCase().replace(/\s+/g, "");
  const category = (item.category || "ITEM").toUpperCase();
  const prefix = `PODA-${yy}-${brandCode}-${category}-`;

  let max = 0;
  for (const existing of state.items) {
    if (existing.id && existing.id.startsWith(prefix) && existing.id !== item.id) {
      const tail = Number(existing.id.slice(prefix.length));
      if (Number.isFinite(tail) && tail > max) max = tail;
    }
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

/* ============================================================
   View routing
   ============================================================ */
const adminMain = document.getElementById("adminMain");

function setView(view) {
  state.view = view;
  document.querySelectorAll(".admin-nav__link").forEach(link => {
    link.classList.toggle("active", link.dataset.view === view);
  });
  renderCurrentView();
}

function renderCurrentView() {
  // Primary navigation: release (current release workspace), releases,
  // supply, subscribers, settings. Each is implemented in release.js, which
  // also drives the local tabs under Supply and Subscribers. The older
  // per-stage item views (Closets/Available/Selected/Live/Sold), Drops and
  // Edits are no longer reachable from the navigation; their records are
  // untouched, and the legacy items list lives under Settings.
  const renderers = {
    release:   () => window.PodaRelease.renderCurrent(),
    releases:  () => window.PodaRelease.renderAll(),
    index:     () => window.PodaRelease.renderIndex(),
    dashboard: () => window.PodaDashboard.render(),
    supply:   () => window.PodaRelease.renderSupply(),
    subscribers: () => window.PodaRelease.renderSubscribersArea(),
    settings:  () => window.PodaRelease.renderSettings(),
    // Targets for the local tabs / Settings (not top-level nav entries)
    legacyItems: renderAllItems,
    notesLibrary: renderNotes,
    subscribersList: renderSubscribers,
    suppliers: renderSuppliers,
    review: renderReviewQueue,
    marketplaceInventory: renderMarketplaceInventory
  };
  (renderers[state.view] || renderers.release)();
}

function sectionBar(label, title, withAction = true) {
  return `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">${escapeHTML(label)}</span>
      <span class="section-bar__title">${escapeHTML(title)}</span>
      ${withAction ? `<button type="button" class="admin-newitem section-bar__action" data-new-item>+ New Item</button>` : ""}
    </div>
  `;
}

/* ============================================================
   View: Dashboard
   ============================================================ */
function metricCard(label, value, note) {
  return `
    <article class="metric-card">
      <span>${escapeHTML(label)}</span>
      <strong>${value}</strong>
      ${note ? `<small>${escapeHTML(note)}</small>` : ""}
    </article>
  `;
}

// Prepended above the legacy metrics below — additive, per the "replace
// only once proven" rule. Fire-and-forget, same as the other marketplace
// views; renderDashboard() itself stays synchronous for the legacy half.
async function renderMarketplaceSummary() {
  const box = document.getElementById("marketplaceSummary");
  if (!box || !window.PodaMarketplace) return;

  let queue = [], allProducts = [], suppliers = [];
  try {
    [queue, allProducts, suppliers] = await Promise.all([
      window.PodaMarketplace.getReviewQueue(),
      window.PodaMarketplace.getAllProducts(),
      window.PodaMarketplace.getSuppliers()
    ]);
  } catch (e) { return; }

  const holds = allProducts.filter(p => p.state === "accepted" && !p.is_available);
  const pendingPrices = allProducts.filter(p => p.proposed_price_cents !== null && p.proposed_price_cents !== undefined);
  const notOnboarded = suppliers.filter(s => s.status === "invited");

  const needsYou = [
    ...queue.map(p => ({ label: `${(p.suppliers || {}).name || "—"} — ${p.title || "Untitled"}`, note: "submitted", view: "review" })),
    ...holds.map(p => ({ label: `${(p.suppliers || {}).name || "—"} — ${p.title || "Untitled"}`, note: "⚠ changed since live", view: "marketplaceInventory" })),
    ...pendingPrices.map(p => ({ label: `${(p.suppliers || {}).name || "—"} — ${p.title || "Untitled"}`, note: "price change pending", view: "marketplaceInventory" }))
  ];

  box.innerHTML = `
    <section class="metrics-grid metrics-grid--admin" aria-label="Marketplace summary" style="margin-bottom:16px;">
      ${metricCard("Awaiting Review", queue.length)}
      ${metricCard("Changed Since Live", holds.length)}
      ${metricCard("Price Changes Pending", pendingPrices.length)}
      ${metricCard("Suppliers Not Onboarded", notOnboarded.length)}
    </section>
    ${needsYou.length ? `
      <div class="section-bar"><span class="section-bar__title">Needs You</span></div>
      <div class="table-wrap"><table class="admin-table"><tbody>
        ${needsYou.map(n => `
          <tr data-go-view="${n.view}">
            <td class="cell-strong">${escapeHTML(n.label)}</td>
            <td>${escapeHTML(n.note)}</td>
          </tr>
        `).join("")}
      </tbody></table></div>
    ` : ""}
  `;

  box.querySelectorAll("[data-go-view]").forEach(row => {
    row.style.cursor = "pointer";
    row.addEventListener("click", () => setView(row.dataset.goView));
  });
}

function renderDashboard() {
  const m = dashboardMetrics(state.items);

  const metrics = [
    metricCard("Closets", m.closets),
    metricCard("Items Tracked", m.totalItems),
    metricCard("Available", m.availableCount),
    metricCard("Selected", m.selectedCount),
    metricCard("Live", m.liveCount),
    metricCard("Sold", m.soldCount),
    metricCard("GMV", formatMoney(m.gmv)),
    metricCard("Poda Revenue", formatMoney(m.podaRevenue), "commission on sold"),
    metricCard("Owed to Consignors", formatMoney(m.owedToConsignors)),
    metricCard("Avg Sale Price", formatMoney(m.avgSalePrice)),
    metricCard("Sell-Through", formatPercent(m.sellThroughRate)),
    metricCard("Avg Days to Sell", m.avgDaysToSell ? m.avgDaysToSell.toFixed(0) : "0")
  ].join("");

  const recent = [...state.items].slice(-6).reverse();

  const recentTable = recent.length
    ? `
      <div class="table-wrap">
        <table class="admin-table">
          <thead>
            <tr><th></th><th>Item ID</th><th>Closet</th><th>Brand</th><th>Name</th><th>Status</th><th>Drop</th></tr>
          </thead>
          <tbody>
            ${recent.map(item => `
              <tr data-edit-id="${escapeHTML(item.id)}">
                <td>${thumbCell(item)}</td>
                <td class="cell-mono">${escapeHTML(item.id)}</td>
                <td>${escapeHTML(item.closetOwner || "—")}</td>
                <td class="cell-strong">${escapeHTML(item.brand)}</td>
                <td>${escapeHTML(item.itemName)}</td>
                <td>${statusBadge(item.status)}</td>
                <td class="cell-mono">${escapeHTML(dropLabel(item))}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    `
    : `<p class="admin-empty">No items yet. Use “+ New Item” to add your first piece.</p>`;

  adminMain.innerHTML = `
    ${sectionBar("Admin", "Dashboard")}
    <div id="marketplaceSummary"></div>
    <div class="section-bar"><span class="section-bar__title">Legacy Inventory (Closets pipeline)</span></div>
    <section class="metrics-grid metrics-grid--admin" aria-label="Dashboard metrics">${metrics}</section>
    <div class="section-bar"><span class="section-bar__title">Recently Updated</span></div>
    ${recentTable}
  `;
  renderMarketplaceSummary();
}

/* ============================================================
   View: Closets — grouped by closet owner
   ============================================================ */
function renderClosets() {
  const owners = [...new Set(state.items.map(i => (i.closetOwner || "").trim()).filter(Boolean))].sort();

  const cards = owners.map(owner => {
    const items = state.items.filter(i => (i.closetOwner || "").trim() === owner);
    const count = s => items.filter(i => i.status === s).length;
    const owed = items.filter(i => i.status === "Sold").reduce((sum, i) => sum + calc(i).ownerPayout, 0);

    return `
      <article class="closet-owner-card" data-owner="${escapeHTML(owner)}">
        <div class="closet-owner-card__head">
          <h3 class="closet-owner-card__name">${escapeHTML(owner)}</h3>
          <span class="closet-owner-card__count">${items.length} piece${items.length === 1 ? "" : "s"}</span>
        </div>
        <dl class="item-ledger">
          <div class="item-ledger__row"><dt>Available</dt><dd>${count("Available")}</dd></div>
          <div class="item-ledger__row"><dt>Selected</dt><dd>${count("Selected")}</dd></div>
          <div class="item-ledger__row"><dt>Live</dt><dd>${count("Live")}</dd></div>
          <div class="item-ledger__row"><dt>Sold</dt><dd>${count("Sold")}</dd></div>
          <div class="item-ledger__row"><dt>Payout owed</dt><dd>${formatMoney(owed)}</dd></div>
        </dl>
      </article>
    `;
  }).join("");

  adminMain.innerHTML = `
    ${sectionBar("Admin", "Closets")}
    ${owners.length
      ? `<section class="closet-owner-grid">${cards}</section>`
      : `<p class="admin-empty">No closets yet. Add a piece and set its <strong>Closet Owner</strong> to start a closet.</p>`
    }
  `;
}

/* ============================================================
   Filter helpers (Available / All Items)
   ============================================================ */
function ownerValues() {
  return [...new Set(state.items.map(i => (i.closetOwner || "").trim()).filter(Boolean))].sort();
}

function filterBar(showStatus) {
  const statusOptions = showStatus
    ? `<label class="field" style="max-width:180px">
        <span class="filter-label">Status</span>
        <select class="status-select" data-filter="status">
          ${["All", ...STATUSES].map(s => `<option value="${escapeHTML(s)}"${state.filters.status === s ? " selected" : ""}>${escapeHTML(s)}</option>`).join("")}
        </select>
      </label>` : "";

  return `
    <section class="controls" aria-label="Filters">
      ${statusOptions}
      <label class="field" style="max-width:180px">
        <span class="filter-label">Closet</span>
        <select class="status-select" data-filter="owner">
          ${["All", ...ownerValues()].map(o => `<option value="${escapeHTML(o)}"${state.filters.owner === o ? " selected" : ""}>${escapeHTML(o)}</option>`).join("")}
        </select>
      </label>
      <label class="field" style="max-width:180px">
        <span class="filter-label">Category</span>
        <select class="status-select" data-filter="category">
          ${["All", ...CATEGORIES].map(c => `<option value="${escapeHTML(c)}"${state.filters.category === c ? " selected" : ""}>${escapeHTML(c)}</option>`).join("")}
        </select>
      </label>
      <label class="search-wrap" style="flex:1 1 180px">
        <span class="visually-hidden">Brand filter</span>
        <input type="search" data-filter="brand" placeholder="Filter by brand…" value="${escapeHTML(state.filters.brand)}" autocomplete="off" />
      </label>
    </section>
  `;
}

function applyFilters(items, { useStatus } = {}) {
  const f = state.filters;
  return items.filter(item => {
    if (useStatus && f.status !== "All" && item.status !== f.status) return false;
    if (f.owner !== "All" && (item.closetOwner || "").trim() !== f.owner) return false;
    if (f.category !== "All" && item.category !== f.category) return false;
    if (f.brand && !String(item.brand).toLowerCase().includes(f.brand.toLowerCase())) return false;
    return true;
  });
}

/* ============================================================
   View: Available inventory — the selection screen
   ============================================================ */
function renderAvailable() {
  const items = applyFilters(state.items.filter(i => i.status === "Available"), { useStatus: false });

  const rows = items.map(item => {
    const d = calc(item);
    return `
      <tr data-edit-id="${escapeHTML(item.id)}">
        <td>${thumbCell(item)}</td>
        <td>${escapeHTML(item.closetOwner || "—")}</td>
        <td class="cell-strong">${escapeHTML(item.brand)}</td>
        <td>${escapeHTML(item.itemName)}</td>
        <td>${escapeHTML(item.category || "—")}</td>
        <td>${escapeHTML(item.size || "—")}</td>
        <td class="cell-num">${item.ownerMinPayout ? formatMoney(item.ownerMinPayout) : "—"}</td>
        <td data-no-edit>${statusSelect(item)}</td>
      </tr>
    `;
  }).join("");

  adminMain.innerHTML = `
    ${sectionBar("Admin", "Available Inventory")}
    <p class="admin-hint">Everything a closet owner is currently willing to sell. Set an item to <strong>Selected</strong> to pull it into a drop, then add its drop number and list price.</p>
    ${filterBar(false)}
    ${state.items.filter(i => i.status === "Available").length === 0
      ? `<p class="admin-empty">Nothing marked Available yet.</p>`
      : `<div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th></th><th>Closet</th><th>Brand</th><th>Name</th><th>Category</th><th>Size</th>
                <th class="cell-num">Min Payout</th><th>Move</th>
              </tr>
            </thead>
            <tbody>${rows || `<tr><td colspan="8" class="admin-empty">No items match these filters.</td></tr>`}</tbody>
          </table>
        </div>`
    }
  `;
}

/* ============================================================
   Item card — shared across Selected / Live / Sold
   ============================================================ */
function itemImageBlock(item) {
  const url = primaryImageUrl(item);
  const inner = url
    ? `<img src="${escapeHTML(url)}" alt="" loading="lazy" />`
    : `<div class="image-placeholder">No image</div>`;
  return `<div class="item-image${url ? "" : " item-image--empty"}">${inner}</div>`;
}

function ledgerHtml(pairs) {
  return pairs.map(([label, value]) =>
    `<div class="item-ledger__row"><dt>${escapeHTML(label)}</dt><dd>${value}</dd></div>`
  ).join("");
}

function cardSection(title, pairs, extra = "") {
  return `
    <div class="card-section">
      <p class="card-section__title">${escapeHTML(title)}</p>
      <dl class="item-ledger">${ledgerHtml(pairs)}</dl>
      ${extra}
    </div>
  `;
}

function metaLine(item) {
  const bits = [item.size, item.condition, item.color].map(v => String(v || "").trim()).filter(Boolean);
  return bits.length ? `<p class="card-meta">${escapeHTML(bits.join(" · "))}</p>` : "";
}

// Required inputs still blank for the stages this item has reached.
function gapsFor(item) {
  const reached = STAGE_INDEX[item.status] ?? 0;
  const gaps = [];

  Object.entries(REQUIRED_FIELDS).forEach(([stage, fields]) => {
    if ((STAGE_INDEX[stage] ?? 0) > reached) return;
    fields.forEach(([path, label]) => {
      const value = getByPath(item, path);
      if (value === undefined || value === null || value === "") gaps.push(label);
    });
  });

  if (reached >= STAGE_INDEX.Live) {
    if (!primaryImageUrl(item)) gaps.push("Photo");
    if (!item.verified) gaps.push("Verify");
  }
  if (reached >= STAGE_INDEX.Selected && !(item.closetOwner || "").trim()) gaps.push("Closet Owner");

  return gaps;
}

function gapsBlock(item) {
  const gaps = gapsFor(item);
  if (!gaps.length) return "";
  return `
    <div class="card-gaps">
      <span class="card-gaps__label">⚠ Missing</span>
      ${gaps.map(g => `<span class="flag">${escapeHTML(g)}</span>`).join("")}
    </div>
  `;
}

// One card used by Selected / Live / Sold.
function itemCard(item) {
  const d = calc(item);
  const stage = STAGE_INDEX[item.status] ?? 0;

  const closet = cardSection("Closet", [
    ["Owner", escapeHTML(item.closetOwner || "—")],
    ["Min Payout", item.ownerMinPayout ? formatMoney(item.ownerMinPayout) : "—"],
    ["Commission", `${num(d.pct)}%`]
  ]);

  let selection = "";
  if (stage >= STAGE_INDEX.Selected) {
    selection = cardSection("Selection", [
      ["Drop", escapeHTML(dropLabel(item))],
      ["List Price", formatMoney(d.listPrice)],
      ["Exp. Commission", formatMoney(d.expectedCommission)],
      ["Exp. Owner Payout", formatMoney(d.expectedOwnerPayout)],
      ["Verified", item.verified ? "Yes" : "No"]
    ]);
  }

  let sale = "";
  if (stage >= STAGE_INDEX.Sold) {
    sale = cardSection("Sale", [
      ["Sold Price", formatMoney(d.soldPrice)],
      ["Poda Commission", formatMoney(d.finalCommission)],
      ["Owner Payout", `<span class="cell-pos">${formatMoney(d.ownerPayout)}</span>`],
      ["Date Sold", escapeHTML(item.dateSold || "—")],
      ["Days to Sell", d.daysToSell === null ? "—" : String(d.daysToSell)]
    ]);
  }

  return `
    <article class="item-card" data-edit-id="${escapeHTML(item.id)}">
      ${itemImageBlock(item)}
      <div class="item-body">
        <div class="item-body__hero">
          <p class="brand">${escapeHTML(item.brand || "Unknown Brand")}</p>
          <div class="item-body__title-row">
            <h2 class="item-title">${escapeHTML(item.itemName || "Untitled Item")}</h2>
            ${statusBadge(item.status)}
          </div>
          ${metaLine(item)}
        </div>
        ${gapsBlock(item)}
        ${closet}
        ${selection}
        ${sale}
        <div class="closet-card__status" data-no-edit>${statusSelect(item)}</div>
      </div>
    </article>
  `;
}

/* ============================================================
   View: Selected — grouped by drop
   ============================================================ */
function renderSelected() {
  const items = state.items.filter(i => i.status === "Selected");
  adminMain.innerHTML = `
    ${sectionBar("Admin", "Selected")}
    <p class="admin-hint">Pieces picked for a drop. Once you physically have and verify one, set it to <strong>Live</strong> to publish it.</p>
    ${items.length
      ? `<div class="closet-grid">${items.map(itemCard).join("")}</div>`
      : `<p class="admin-empty">Nothing selected yet. Pull pieces in from <strong>Available</strong>.</p>`
    }
  `;
}

/* ============================================================
   View: Live — the current store
   ============================================================ */
function renderLive() {
  const items = state.items.filter(i => i.status === "Live");
  adminMain.innerHTML = `
    ${sectionBar("Admin", "Live")}
    <p class="admin-hint">Currently for sale on the public Drop. Set to <strong>Sold</strong> and enter the final price to record a sale.</p>
    ${items.length
      ? `<div class="closet-grid">${items.map(itemCard).join("")}</div>`
      : `<p class="admin-empty">Nothing live yet.</p>`
    }
  `;
}

/* ============================================================
   View: Sold — realized figures + payouts
   ============================================================ */
function renderSold() {
  const items = state.items.filter(i => i.status === "Sold");

  const gmv = items.reduce((sum, i) => sum + calc(i).soldPrice, 0);
  const revenue = items.reduce((sum, i) => sum + calc(i).finalCommission, 0);
  const owed = items.reduce((sum, i) => sum + calc(i).ownerPayout, 0);
  const days = items.map(i => calc(i).daysToSell).filter(v => v !== null);
  const avgDays = days.length ? days.reduce((s, v) => s + v, 0) / days.length : 0;

  adminMain.innerHTML = `
    ${sectionBar("Admin", "Sold")}
    <div class="summary-bar">
      <div><span>Items Sold</span><strong>${items.length}</strong></div>
      <div><span>GMV</span><strong>${formatMoney(gmv)}</strong></div>
      <div><span>Poda Revenue</span><strong>${formatMoney(revenue)}</strong></div>
      <div><span>Owed to Consignors</span><strong>${formatMoney(owed)}</strong></div>
      <div><span>Avg Days to Sell</span><strong>${avgDays ? avgDays.toFixed(0) : "0"}</strong></div>
    </div>
    ${items.length
      ? `<div class="closet-grid">${items.map(itemCard).join("")}</div>`
      : `<p class="admin-empty">No sold items yet.</p>`
    }
  `;
}

/* ============================================================
   View: All Items — full filterable table
   ============================================================ */
function renderAllItems() {
  const rows = applyFilters(state.items, { useStatus: true }).map(item => {
    const d = calc(item);
    return `
      <tr data-edit-id="${escapeHTML(item.id)}">
        <td>${thumbCell(item)}</td>
        <td class="cell-mono">${escapeHTML(item.id)}</td>
        <td>${escapeHTML(item.closetOwner || "—")}</td>
        <td class="cell-strong">${escapeHTML(item.brand)}</td>
        <td>${escapeHTML(item.itemName)}</td>
        <td data-no-edit>${statusSelect(item)}</td>
        <td class="cell-mono">${escapeHTML(dropLabel(item))}</td>
        <td class="cell-num">${d.listPrice ? formatMoney(d.listPrice) : "—"}</td>
        <td class="cell-num">${item.status === "Sold" ? formatMoney(d.soldPrice) : "—"}</td>
      </tr>
    `;
  }).join("");

  adminMain.innerHTML = `
    ${sectionBar("Admin", "All Items")}
    ${filterBar(true)}
    ${state.items.length === 0
      ? `<p class="admin-empty">No items yet.</p>`
      : `<div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th></th><th>Item ID</th><th>Closet</th><th>Brand</th><th>Name</th>
                <th>Status</th><th>Drop</th><th class="cell-num">List</th><th class="cell-num">Sold</th>
              </tr>
            </thead>
            <tbody>${rows || `<tr><td colspan="9" class="admin-empty">No items match these filters.</td></tr>`}</tbody>
          </table>
        </div>`
    }
  `;
}

/* ============================================================
   Modal — form building
   ============================================================ */
const modalOverlay = document.getElementById("modalOverlay");
const modalContent = document.getElementById("modalContent");

function dataFieldAttr(opts) {
  return opts.field ? ` data-field="${opts.field}"` : "";
}

function textField(label, name, value, opts = {}) {
  const attrs = [
    opts.readonly ? "readonly" : "",
    opts.required ? "required" : "",
    opts.type ? `type="${opts.type}"` : `type="text"`,
    opts.id ? `id="${opts.id}"` : "",
    opts.placeholder ? `placeholder="${escapeHTML(opts.placeholder)}"` : ""
  ].filter(Boolean).join(" ");
  const requiredMark = opts.required ? ` <span class="req">*</span>` : "";
  return `
    <div class="field${opts.full ? " field--full" : ""}${opts.calc ? " field--calc" : ""}"${dataFieldAttr(opts)}>
      <label for="${opts.id || name}">${escapeHTML(label)}${requiredMark}</label>
      <input name="${name}" ${attrs} value="${escapeHTML(value ?? "")}" />
    </div>
  `;
}

function numberField(label, name, value, opts = {}) {
  const display = (value === null || value === undefined || value === "") ? "" : value;
  return textField(label, name, display, { ...opts, type: "number" });
}

function dateField(label, name, value, opts = {}) {
  return textField(label, name, value, { ...opts, type: "date" });
}

function selectField(label, name, value, options, opts = {}) {
  const optionHtml = ["", ...options].map(option =>
    `<option value="${escapeHTML(option)}"${option === value ? " selected" : ""}>${option ? escapeHTML(option) : "—"}</option>`
  ).join("");
  return `
    <div class="field${opts.full ? " field--full" : ""}"${dataFieldAttr(opts)}>
      <label for="${name}">${escapeHTML(label)}</label>
      <select name="${name}" id="${name}">${optionHtml}</select>
    </div>
  `;
}

function textareaField(label, name, value, opts = {}) {
  return `
    <div class="field field--full"${dataFieldAttr(opts)}>
      <label for="${name}">${escapeHTML(label)}</label>
      <textarea name="${name}" id="${name}">${escapeHTML(value ?? "")}</textarea>
    </div>
  `;
}

function checkboxField(label, name, checked) {
  return `
    <div class="field field--check">
      <input type="checkbox" name="${name}" id="${name}"${checked ? " checked" : ""} />
      <label for="${name}">${escapeHTML(label)}</label>
    </div>
  `;
}

function calcField(label, id, value) {
  return `
    <div class="field field--calc">
      <label>${escapeHTML(label)}</label>
      <output id="${id}">${value}</output>
    </div>
  `;
}

// Datalist of existing closet owners so the admin can reuse a closet quickly.
function ownerDatalist() {
  const owners = ownerValues();
  return `<datalist id="ownerList">${owners.map(o => `<option value="${escapeHTML(o)}"></option>`).join("")}</datalist>`;
}

function buildForm(item) {
  const d = calc(item);

  return `
    <form id="itemForm" novalidate>
      <p class="field-error" id="formError" hidden></p>
      ${ownerDatalist()}

      <!-- Status (locked — change from the item card/row) -->
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Status</span></div>
        <div class="form-section">
          <div class="toggle-group toggle-group--wrap" role="group" aria-label="Status (locked)">
            ${STATUSES.map(stage =>
              `<button type="button" class="toggle${item.status === stage ? " active" : ""}" disabled>${escapeHTML(stage)}</button>`
            ).join("")}
          </div>
          <input type="hidden" name="status" id="statusInput" value="${escapeHTML(item.status)}" />
          <p class="status-locked-hint">Status is changed from the item card, not here.</p>
        </div>
      </section>

      <!-- Images -->
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Images</span></div>
        <div class="form-section">
          <label class="image-dropzone" for="imageInput">
            <span class="image-dropzone__hint">＋ Add photos</span>
            <input type="file" id="imageInput" accept="image/*" multiple hidden />
          </label>
          <div class="image-strip" id="imageStrip"></div>
        </div>
      </section>

      <!-- Item identity -->
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Item</span></div>
        <div class="field-grid">
          ${textField("Brand", "brand", item.brand)}
          ${textField("Item Name", "itemName", item.itemName)}
          ${selectField("Category", "category", item.category, CATEGORIES)}
          ${textField("Size", "size", item.size)}
          ${textField("Measurements", "measurements", item.measurements, { placeholder: "e.g. Chest 21in · Length 28in" })}
          ${textField("Material", "material", item.material, { placeholder: "e.g. Wool / nylon" })}
          ${textField("Color", "color", item.color)}
          ${textField("Season / Era", "season", item.season, { placeholder: "e.g. FW03, when known" })}
          ${selectField("Condition", "condition", item.condition, CONDITIONS)}
          ${textField("Condition Notes", "conditionNotes", item.conditionNotes, { placeholder: "Any flaws / wear" })}
          ${textareaField("Public Description", "publicDescription", item.publicDescription)}
          ${textareaField("Why poda selected it", "selectionReason", item.selectionReason)}
          ${textareaField("Private Notes", "privateNotes", item.privateNotes)}
        </div>
      </section>

      <!-- Source & transaction (drives the public CTA) -->
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Source &amp; Transaction</span></div>
        <div class="field-grid">
          ${selectField("Source Type", "sourceType", item.sourceType, SOURCE_TYPES)}
          ${textField("Source Name", "sourceName", item.sourceName, { placeholder: "e.g. Independent Brand 01" })}
          ${selectField("Transaction Type", "transactionType", item.transactionType, TRANSACTION_TYPES)}
          ${textField("Partner URL", "externalUrl", item.externalUrl, { placeholder: "Only for 'partner' items" })}
          ${textField("Item ID", "itemCode", item.itemCode, { placeholder: "PODA-001-FW-001" })}
        </div>
      </section>

      <!-- Closet / consignment (base) -->
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Closet</span></div>
        <div class="field-grid">
          <div class="field">
            <label for="closetOwner">Closet Owner</label>
            <input name="closetOwner" id="closetOwner" list="ownerList" value="${escapeHTML(item.closetOwner ?? "")}" placeholder="Whose closet?" />
          </div>
          ${numberField("Owner Min Payout", "ownerMinPayout", item.ownerMinPayout)}
          ${numberField("Commission %", "commissionPercent", item.commissionPercent, { placeholder: String(DEFAULT_COMMISSION_PCT) })}
        </div>
      </section>

      <!-- Selection / pricing (Selected stage) -->
      <section class="form-card" data-stage="Selected">
        <div class="section-bar"><span class="section-bar__title">Selection &amp; Pricing</span></div>
        <div class="field-grid">
          ${textField("Drop #", "dropNumber", item.dropNumber, { placeholder: "e.g. 001" })}
          ${dateField("Date Selected", "dateSelected", item.dateSelected)}
          ${numberField("Poda List Price", "pricing.currentListPrice", item.pricing.currentListPrice, { required: true, placeholder: "Required" })}
          ${calcField("Poda Commission", "calcCommission", formatMoney2(d.expectedCommission))}
          ${calcField("Owner Payout", "calcOwnerPayout", formatMoney2(d.expectedOwnerPayout))}
        </div>
      </section>

      <!-- Verification / go-live (Live stage) -->
      <section class="form-card" data-stage="Live">
        <div class="section-bar"><span class="section-bar__title">Verification</span></div>
        <div class="field-grid">
          ${checkboxField("Verified — in hand, condition & measurements checked", "verified", item.verified)}
          ${dateField("Date Live", "dateLive", item.dateLive)}
        </div>
      </section>

      <!-- Sale (Sold stage) -->
      <section class="form-card" data-stage="Sold">
        <div class="section-bar"><span class="section-bar__title">Sale</span></div>
        <div class="field-grid">
          ${dateField("Date Sold", "dateSold", item.dateSold)}
          ${numberField("Final Sold Price", "soldActuals.finalSalePrice", item.soldActuals.finalSalePrice)}
          ${calcField("Poda Commission", "calcFinalCommission", formatMoney2(d.finalCommission))}
          ${calcField("Owner Payout", "calcFinalOwnerPayout", formatMoney2(d.ownerPayout))}
          ${calcField("Days to Sell", "calcDaysToSell", d.daysToSell === null ? "—" : d.daysToSell)}
        </div>
      </section>
    </form>
  `;
}

/* ============================================================
   Modal — open / close / image handling
   ============================================================ */
function openModal(itemId = null) {
  const editing = itemId ? getItemById(itemId) : null;
  const item = editing ? structuredClone(editing) : blankItem();

  state.editingId = itemId;
  state.draftImages = Array.isArray(item.images) ? [...item.images] : [];
  state.draftPrimary = item.primaryImage || (state.draftImages[0] || "");

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">${editing ? "Edit Item" : "New Item"}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">${buildForm(item)}</div>
    <div class="modal-foot">
      ${editing ? `<button type="button" class="btn btn--danger" id="deleteItemBtn">Delete</button>` : ""}
      <button type="button" class="btn" id="cancelBtn">Cancel</button>
      <button type="button" class="btn btn--primary" id="saveItemBtn">Save Item</button>
    </div>
  `;

  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";

  bindModalEvents();
  renderImageStrip();
  applyStageVisibility(item.status);
  recalcForm();
}

function closeModal() {
  modalOverlay.hidden = true;
  modalContent.innerHTML = "";
  document.body.style.overflow = "";
  state.editingId = null;
  state.draftImages = [];
  state.draftPrimary = "";
}

function renderImageStrip() {
  const strip = document.getElementById("imageStrip");
  if (!strip) return;
  strip.innerHTML = state.draftImages.map((src, index) => {
    const isPrimary = src === state.draftPrimary;
    return `
      <div class="image-thumb${isPrimary ? " is-primary" : ""}" data-image-index="${index}" title="Click to set primary">
        <img src="${escapeHTML(src)}" alt="" />
        ${isPrimary ? `<span class="image-thumb__tag">Primary</span>` : ""}
        <button type="button" class="image-thumb__remove" data-remove-index="${index}" aria-label="Remove image">×</button>
      </div>
    `;
  }).join("");
}

const MAX_IMAGE_DIM = 1200;
const IMAGE_QUALITY = 0.72;

function compressImage(file) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.width, img.height));
        const width = Math.round(img.width * scale);
        const height = Math.round(img.height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        try {
          canvas.getContext("2d").drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL("image/jpeg", IMAGE_QUALITY));
        } catch (error) {
          console.error("Image compression failed, storing original:", error);
          resolve(reader.result);
        }
      };
      img.onerror = () => resolve(reader.result);
      img.src = reader.result;
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function handleImageUpload(event) {
  const files = [...event.target.files];
  if (!files.length) return;

  for (const file of files) {
    const dataUrl = await compressImage(file);
    if (!dataUrl) continue;
    try {
      const url = await window.PodaDB.uploadImage(dataUrl);
      state.draftImages.push(url);
      if (!state.draftPrimary) state.draftPrimary = url;
      renderImageStrip();
    } catch (error) {
      alert("Image upload failed. Please try again.");
    }
  }

  event.target.value = "";
}

/* ============================================================
   Modal — read form / live recalc / save
   ============================================================ */
function setByPath(object, path, value) {
  const keys = path.split(".");
  let cursor = object;
  for (let i = 0; i < keys.length - 1; i++) {
    if (typeof cursor[keys[i]] !== "object" || cursor[keys[i]] === null) cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
}

function getByPath(object, path) {
  return path.split(".").reduce((node, key) => (node == null ? undefined : node[key]), object);
}

function clearStageFields(item, stage) {
  const defaults = blankItem();
  (STAGE_FIELDS[stage] || []).forEach(path => setByPath(item, path, getByPath(defaults, path)));
}

function readForm() {
  const base = state.editingId ? structuredClone(getItemById(state.editingId)) : blankItem();
  base.images = [...state.draftImages];
  base.primaryImage = state.draftPrimary;

  const form = document.getElementById("itemForm");
  form.querySelectorAll("input[name], select[name], textarea[name]").forEach(element => {
    const name = element.getAttribute("name");
    if (!name) return;

    let value;
    if (element.type === "checkbox") value = element.checked;
    else if (element.type === "number") value = element.value === "" ? null : Number(element.value);
    else value = element.value;

    setByPath(base, name, value);
  });

  return base;
}

function recalcForm() {
  const item = readForm();
  const d = calc(item);

  const outputs = {
    calcCommission: formatMoney2(d.expectedCommission),
    calcOwnerPayout: formatMoney2(d.expectedOwnerPayout),
    calcFinalCommission: formatMoney2(d.finalCommission),
    calcFinalOwnerPayout: formatMoney2(d.ownerPayout),
    calcDaysToSell: d.daysToSell === null ? "—" : String(d.daysToSell)
  };
  Object.entries(outputs).forEach(([id, value]) => {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
  });
}

function handleFormInput() {
  recalcForm();
}

// Show/hide stage cards: a stage card stays hidden until the item reaches it.
function applyStageVisibility(status) {
  const form = document.getElementById("itemForm");
  if (!form) return;

  const current = STAGE_INDEX[status] ?? 0;
  form.querySelectorAll("[data-stage]").forEach(card => {
    card.hidden = (STAGE_INDEX[card.dataset.stage] ?? 0) > current;
  });
}

async function saveItem() {
  const item = readForm();
  const errorBox = document.getElementById("formError");

  const missing = [];
  if (!item.brand.trim()) missing.push("Brand");
  if (!item.itemName.trim()) missing.push("Item Name");
  if (!item.category) missing.push("Category");
  const stage = STAGE_INDEX[item.status] ?? 0;
  if (stage >= STAGE_INDEX.Selected && !String(item.dropNumber || "").trim()) missing.push("Drop #");
  if (stage >= STAGE_INDEX.Selected && !(num(item.pricing.currentListPrice) > 0)) missing.push("List Price");
  if (stage >= STAGE_INDEX.Sold && !(num(item.soldActuals.finalSalePrice) > 0)) missing.push("Sold Price");

  if (missing.length) {
    errorBox.textContent = `Missing required field(s): ${missing.join(", ")}.`;
    errorBox.hidden = false;
    modalContent.querySelector(".modal-body").scrollTop = 0;
    return;
  }

  item.brandCode = item.brandCode || makeBrandCode(item.brand);
  if (!item.id) item.id = generateItemId(item);

  try {
    await upsertItem(item);
  } catch (error) {
    return;
  }
  closeModal();
  renderCurrentView();
}

/* ============================================================
   Event wiring
   ============================================================ */
function bindModalEvents() {
  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("cancelBtn").addEventListener("click", closeModal);
  document.getElementById("saveItemBtn").addEventListener("click", saveItem);

  const deleteBtn = document.getElementById("deleteItemBtn");
  if (deleteBtn) {
    deleteBtn.addEventListener("click", async () => {
      if (confirm("Delete this item permanently?")) {
        try {
          await deleteItemById(state.editingId);
        } catch (error) {
          return;
        }
        closeModal();
        renderCurrentView();
      }
    });
  }

  document.getElementById("imageInput").addEventListener("change", handleImageUpload);

  const form = document.getElementById("itemForm");
  form.addEventListener("input", handleFormInput);
  form.addEventListener("change", handleFormInput);

  document.getElementById("imageStrip").addEventListener("click", event => {
    const removeBtn = event.target.closest("[data-remove-index]");
    if (removeBtn) {
      event.stopPropagation();
      const index = Number(removeBtn.dataset.removeIndex);
      const removed = state.draftImages.splice(index, 1)[0];
      if (removed === state.draftPrimary) state.draftPrimary = state.draftImages[0] || "";
      renderImageStrip();
      return;
    }
    const thumb = event.target.closest("[data-image-index]");
    if (thumb) {
      state.draftPrimary = state.draftImages[Number(thumb.dataset.imageIndex)];
      renderImageStrip();
    }
  });
}

function bindMainEvents() {
  adminMain.addEventListener("change", onBulkChange);
  adminMain.addEventListener("click", event => {
    if (event.target.closest("[data-bulk-all]")) { bulkSetAll(event.target.closest("[data-bulk-all]").checked); return; }
    if (event.target.closest("[data-bulk-check]")) { bulkUpdate(); return; }
    if (event.target.closest("[data-bulk-accept]")) { reviewBulkAccept(); return; }
    if (event.target.closest("[data-new-item]")) { openModal(null); return; }
    if (event.target.closest("[data-new-note]")) { openNoteModal(null); return; }
    if (event.target.closest("[data-new-drop]")) { openDropModal(null); return; }
    if (event.target.closest("[data-new-study]")) { openStudyModal(null); return; }
    if (event.target.closest("[data-new-index-folder]")) { openIndexFolderModal(null); return; }
    if (event.target.closest("[data-new-supplier]")) { openSupplierModal(null); return; }
    if (event.target.closest("[data-new-edit]")) { createNewEdit(); return; }
    if (event.target.closest("[data-back-to-edits]")) { renderEdits(); return; }
    if (event.target.closest("[data-new-folder-update]")) { addFolderUpdate(); return; }
    if (event.target.closest("[data-save-edit-details]")) { saveEditDetails(); return; }
    if (event.target.closest("[data-export-subscribers]")) { exportSubscribersCSV(); return; }
    if (event.target.closest("[data-add-subscriber]")) { addSubscriberByHand(); return; }
    // Invite sits inside a [data-no-edit] cell (so it doesn't open the row
    // modal), so it must be handled before the no-edit guard below.
    const inviteBtn = event.target.closest("[data-supplier-invite]");
    if (inviteBtn) { createInvite(inviteBtn.dataset.supplierInvite); return; }

    if (event.target.closest("[data-no-edit]")) return;

    const sendBtn = event.target.closest("[data-send-note]");
    if (sendBtn) { openSendModal(sendBtn.dataset.sendNote); return; }

    const noteRow = event.target.closest("[data-note-edit]");
    if (noteRow) { openNoteModal(noteRow.dataset.noteEdit); return; }

    const dropRow = event.target.closest("[data-drop-edit]");
    if (dropRow) { openDropModal(dropRow.dataset.dropEdit); return; }

    const indexFolderRow = event.target.closest("[data-index-folder-edit]");
    if (indexFolderRow) { openIndexFolderModal(indexFolderRow.dataset.indexFolderEdit); return; }

    const studyRow = event.target.closest("[data-study-edit]");
    if (studyRow) { openStudyModal(studyRow.dataset.studyEdit); return; }

    const supplierRow = event.target.closest("[data-supplier-edit]");
    if (supplierRow) { openSupplierModal(supplierRow.dataset.supplierEdit); return; }

    const acceptBtn = event.target.closest("[data-accept-product]");
    if (acceptBtn) { reviewAccept(acceptBtn.dataset.acceptProduct); return; }

    const declineBtn = event.target.closest("[data-decline-product]");
    if (declineBtn) { reviewDecline(declineBtn.dataset.declineProduct); return; }

    const changesBtn = event.target.closest("[data-request-changes]");
    if (changesBtn) { reviewRequestChanges(changesBtn.dataset.requestChanges); return; }

    const clearHoldBtn = event.target.closest("[data-clear-hold]");
    if (clearHoldBtn) { clearHold(clearHoldBtn.dataset.clearHold); return; }

    const approvePriceBtn = event.target.closest("[data-approve-price]");
    if (approvePriceBtn) { approvePrice(approvePriceBtn.dataset.approvePrice); return; }

    const editOpenBtn = event.target.closest("[data-edit-open]");
    if (editOpenBtn) { renderEditBuilder(editOpenBtn.dataset.editOpen); return; }

    const addPlacementBtn = event.target.closest("[data-add-placement]");
    if (addPlacementBtn) { addPlacementToCurrentEdit(addPlacementBtn.dataset.addPlacement); return; }

    const removePlacementBtn = event.target.closest("[data-remove-placement]");
    if (removePlacementBtn) { removePlacementFromCurrentEdit(removePlacementBtn.dataset.removePlacement); return; }

    const toggleUpdateBtn = event.target.closest("[data-toggle-update-published]");
    if (toggleUpdateBtn) { toggleFolderUpdate(toggleUpdateBtn.dataset.toggleUpdatePublished); return; }

    const removeUpdateBtn = event.target.closest("[data-remove-update]");
    if (removeUpdateBtn) { removeFolderUpdate(removeUpdateBtn.dataset.removeUpdate); return; }

    const attachNoteBtn = event.target.closest("[data-attach-note]");
    if (attachNoteBtn) { attachNoteToCurrentEdit(attachNoteBtn.dataset.attachNote); return; }

    const detachNoteBtn = event.target.closest("[data-detach-note]");
    if (detachNoteBtn) { detachNoteFromEdit(detachNoteBtn.dataset.detachNote); return; }

    const attachStudyBtn = event.target.closest("[data-attach-study]");
    if (attachStudyBtn) { attachStudyToCurrentEdit(attachStudyBtn.dataset.attachStudy); return; }
    const saveFolderCaptionBtn = event.target.closest("[data-edit-folder-caption]");
    if (saveFolderCaptionBtn) { saveLegacyFolderCaption(saveFolderCaptionBtn.dataset.editFolderCaption); return; }

    const detachStudyBtn = event.target.closest("[data-detach-study]");
    if (detachStudyBtn) { detachStudyFromEdit(detachStudyBtn.dataset.detachStudy); return; }

    const row = event.target.closest("[data-edit-id]");
    if (row) openModal(row.dataset.editId);
  });

  // Inline status change — drives the whole lifecycle.
  adminMain.addEventListener("change", async event => {
    const editStatusEl = event.target.closest("[data-edit-status-for]");
    if (editStatusEl) {
      try { await window.PodaMarketplace.updateEdit(editStatusEl.dataset.editStatusFor, { status: editStatusEl.value }); }
      catch (e) { alert(e.message || "Could not change status."); }
      renderEditBuilder(editStatusEl.dataset.editStatusFor);
      return;
    }

    const subStatusEl = event.target.closest("[data-subscriber-status-for]");
    if (subStatusEl) {
      const id = subStatusEl.dataset.subscriberStatusFor;
      const newStatus = subStatusEl.value;
      const sub = subscriberState.subscribers.find(s => s.id === id);
      if (!sub) return;
      try {
        const patch = { status: newStatus };
        if (newStatus === "UNSUBSCRIBED") patch.unsubscribedAt = new Date().toISOString();
        // Promoting someone to ACTIVE by hand: record that it was done by hand and when,
        // so the export does not show an active subscriber with no consent on file.
        if (newStatus === "ACTIVE" && !sub.consent) {
          patch.consent = true;
          patch.consentAt = new Date().toISOString();
          patch.consentNote = "set to active by hand in admin";
        }
        const merged = await window.PodaDB.updateSubscriber(id, patch);
        Object.assign(sub, merged);
      } catch (error) {
        alert("Could not update the subscriber. Check your connection and try again.");
      }
      renderCurrentView();
      return;
    }

    const statusEl = event.target.closest("[data-status-for]");
    if (statusEl) {
      const item = getItemById(statusEl.dataset.statusFor);
      if (item) {
        const oldStatus = item.status;
        const newStatus = statusEl.value;
        const allowed = TRANSITIONS[oldStatus] || [];

        if (!allowed.includes(newStatus)) { renderCurrentView(); return; }

        const oldIndex = STAGE_INDEX[oldStatus] ?? 0;
        const newIndex = STAGE_INDEX[newStatus] ?? 0;
        const today = new Date().toISOString().slice(0, 10);

        if (newIndex > oldIndex) {
          // Moving forward — auto-stamp the stage date if not already set.
          if (newStatus === "Selected" && !item.dateSelected) item.dateSelected = today;
          if (newStatus === "Live" && !item.dateLive) item.dateLive = today;
          if (newStatus === "Sold" && !item.dateSold) item.dateSold = today;
        } else if (newIndex < oldIndex) {
          // Reverting — clear every stage above the new one so it's re-entered.
          if (STAGE_INDEX.Sold > newIndex) clearStageFields(item, "Sold");
          if (STAGE_INDEX.Live > newIndex) clearStageFields(item, "Live");
          if (STAGE_INDEX.Selected > newIndex) clearStageFields(item, "Selected");
        }

        item.status = newStatus;
        try {
          await upsertItem(item);
        } catch (error) {
          state.items = await loadItems();
        }
        renderCurrentView();
      }
      return;
    }

    const filterEl = event.target.closest("[data-filter]");
    if (filterEl && filterEl.dataset.filter !== "brand") {
      state.filters[filterEl.dataset.filter] = filterEl.value;
      renderCurrentView();
    }
  });

  adminMain.addEventListener("input", event => {
    const filterEl = event.target.closest('[data-filter="brand"]');
    if (filterEl) {
      state.filters.brand = filterEl.value;
      renderCurrentView();
    }
  });
}

function bindGlobalEvents() {
  document.querySelectorAll(".admin-nav__link").forEach(link => {
    link.addEventListener("click", () => setView(link.dataset.view));
  });

  modalOverlay.addEventListener("click", event => {
    if (event.target === modalOverlay) closeModal();
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !modalOverlay.hidden) closeModal();
  });
}

/* ============================================================
   Authentication — login screen gates the whole admin app
   ============================================================ */
const loginGate = document.getElementById("loginGate");
const adminApp = document.getElementById("adminApp");
let appStarted = false;

function showLogin() {
  loginGate.hidden = false;
  adminApp.hidden = true;
}

async function startApp() {
  if (appStarted) return;
  appStarted = true;
  loginGate.hidden = true;
  adminApp.hidden = false;
  [state.items, noteState.notes, dropState.drops, studyState.studies, subscriberState.subscribers, supplierState.suppliers] = await Promise.all([
    loadItems(),
    window.PodaDB.getNotes().catch(() => []),
    window.PodaDB.getDrops ? window.PodaDB.getDrops().catch(() => []) : Promise.resolve([]),
    window.PodaDB.getStudies ? window.PodaDB.getStudies().catch(() => []) : Promise.resolve([]),
    window.PodaDB.getSubscribers ? window.PodaDB.getSubscribers().catch(() => []) : Promise.resolve([]),
    window.PodaMarketplace ? window.PodaMarketplace.getSuppliers().catch(() => []) : Promise.resolve([])
  ]);
  // Convert already-public folders to always-on shopping using admin RLS.
  // Draft and archived releases are not touched.
  try {
    if (window.PodaMarketplace) await window.PodaMarketplace.enableAlwaysOnShop();
  } catch (error) {
    console.warn("Could not enable always-on Shop:", error);
    window.PodaShopMigrationError = error.message || "Could not update public folders.";
  }
  // Straight into the release being prepared.
  setView("release");
}

function bindAuthEvents() {
  const loginForm = document.getElementById("loginForm");
  const loginError = document.getElementById("loginError");

  // Pre-fill the username so the saved login is always the admin account.
  const loginUsername = document.getElementById("loginUsername");
  if (loginUsername && !loginUsername.value) loginUsername.value = window.PODA_ADMIN_EMAIL || "";

  loginForm.addEventListener("submit", async event => {
    event.preventDefault();
    loginError.hidden = true;

    // The email field exists so a password manager can save the login.
    // It is pre-filled with the admin email; fall back to the config value if cleared.
    const typed = document.getElementById("loginUsername").value.trim();
    const email = typed || window.PODA_ADMIN_EMAIL;
    const password = document.getElementById("loginPassword").value;
    const button = document.getElementById("loginBtn");

    button.disabled = true;
    try {
      await window.PodaDB.signIn(email, password);
      await startApp();
    } catch (error) {
      loginError.textContent = error && error.message ? error.message : "Sign in failed. Check your email and password.";
      loginError.hidden = false;
      console.error("Login error:", error);
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById("logoutBtn").addEventListener("click", async () => {
    await window.PodaDB.signOut();
    window.location.reload();
  });

  document.getElementById("exportExcelBtn").addEventListener("click", exportToExcel);
  document.getElementById("backupBtn").addEventListener("click", downloadBackup);
  document.getElementById("restoreBtn").addEventListener("click",
    () => document.getElementById("restoreInput").click());
  document.getElementById("restoreInput").addEventListener("change", restoreFromFile);
}

/* ============================================================
   Download the inventory workbook (Excel).
   ============================================================ */
async function exportToExcel() {
  if (!window.PodaExcel) {
    alert("Excel export isn't loaded yet. Refresh the page and try again.");
    return;
  }
  const button = document.getElementById("exportExcelBtn");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Building…";
  try {
    const date = new Date().toISOString().slice(0, 10);
    await window.PodaExcel.download(state.items, `poda_capital_inventory_${date}.xlsx`);
  } catch (error) {
    console.error("Excel export failed:", error);
    alert("Could not build the Excel file. See the console for details.");
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

/* ============================================================
   JSON backup + restore — full-fidelity safety net.
   ============================================================ */
function downloadBackup() {
  const payload = {
    type: "poda-backup",
    version: 2,
    exportedAt: new Date().toISOString(),
    count: state.items.length,
    items: state.items
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `poda_backup_${date}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function restoreFromFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;

  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch (error) {
    alert("That file isn't valid JSON. Choose a Poda backup file (.json).");
    return;
  }

  const list = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
  if (!list) {
    alert("This doesn't look like a Poda backup (no items found).");
    return;
  }

  const items = list.filter(item => item && typeof item.id === "string" && item.id);
  if (!items.length) {
    alert("No valid items were found in that backup.");
    return;
  }

  if (!confirm(`Restore ${items.length} item(s) from this backup?\nAny existing item with the same ID will be overwritten.`)) {
    return;
  }

  let restored = 0, failed = 0;
  for (const item of items) {
    try {
      await window.PodaDB.upsertItem(item);
      restored++;
    } catch (error) {
      console.error("Restore failed for item", item.id, error);
      failed++;
    }
  }

  state.items = await loadItems();
  renderCurrentView();
  alert(`Restored ${restored} item(s).${failed ? ` ${failed} failed — see console.` : ""}`);
}

/* ============================================================
   Market Notes — Poda's public buy / sell / watch brain
   ============================================================ */
const NOTE_CATEGORIES = ["buy", "sell", "watch"];

const noteState = { notes: [] };

function blankNote() {
  return {
    id: "",
    title: "",
    subtitle: "",
    slug: "",
    body: "",                // legacy plain-text content (pre-Studio notes only — never written to by the Studio)
    contentJson: null,       // Tiptap JSON — canonical content for notes written in the Studio
    websiteHtml: "",         // sanitized HTML, regenerated from contentJson on every save
    emailHtml: "",           // email-safe HTML, regenerated from contentJson on every save
    coverImage: "",
    coverImageAlt: "",
    category: "buy",        // "buy" | "sell" | "watch"
    substackUrl: "",
    status: "draft",        // "draft" | "published"
    emailSubject: "",
    emailPreviewText: "",
    publishedAt: "",
    createdAt: new Date().toISOString(),
    updatedAt: ""
  };
}

// Slugs are validated against the already-loaded note list client-side
// (same approach as generateNoteId() below) rather than a DB constraint —
// notes.data is a single JSONB blob per row, so there's no schema-level
// place to enforce this without a migration.
function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function isSlugTaken(slug, excludeId) {
  return noteState.notes.some(n => n.slug && n.slug === slug && n.id !== excludeId);
}

function generateNoteId() {
  const yy = String(new Date().getFullYear()).slice(-2);
  const existing = noteState.notes
    .map(n => Number((n.id || "").replace(/^NOTE-\d{2}-/, "")))
    .filter(Number.isFinite);
  const next = existing.length ? Math.max(...existing) + 1 : 1;
  return `NOTE-${yy}-${String(next).padStart(3, "0")}`;
}

function noteDateLabel(note) {
  const d = note.publishedAt || note.createdAt;
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function categoryBadge(category) {
  const c = String(category || "").toLowerCase();
  const cls = { buy: "badge--available", sell: "badge--selected", watch: "badge--listed" }[c] || "badge--draft";
  return `<span class="badge ${cls}">${escapeHTML(c ? c.toUpperCase() : "—")}</span>`;
}

function renderNotes() {
  const notes = noteState.notes;

  const rows = notes.map(note => `
    <tr data-note-edit="${escapeHTML(note.id)}">
      <td class="cell-mono">${escapeHTML(note.id)}</td>
      <td>${categoryBadge(note.category)}</td>
      <td class="cell-strong">${escapeHTML(note.title || "Untitled")}</td>
      <td>${escapeHTML(note.subtitle || "—")}</td>
      <td><span class="badge ${note.status === "published" ? "badge--listed" : "badge--draft"}">${escapeHTML(note.status)}</span></td>
      <td>${escapeHTML(noteDateLabel(note))}</td>
      <td>
        <a class="card-link" href="note.html?id=${encodeURIComponent(note.id)}" target="_blank" rel="noopener"
           onclick="event.stopPropagation()">View ↗</a>
        ${note.status === "published"
          ? `<button type="button" class="card-link" data-send-note="${escapeHTML(note.id)}">Send ↗</button>`
          : ""}
      </td>
    </tr>
  `).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Research</span>
      <span class="section-bar__title">Inbox</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-note>+ New Note</button>
    </div>
    ${notes.length === 0
      ? `<p class="admin-empty">No notes yet. Use "+ New Note" to write your first one.</p>`
      : `<div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr><th>ID</th><th>Type</th><th>Title</th><th>Subtitle</th><th>Status</th><th>Date</th><th></th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`
    }
  `;
}

/* ============================================================
   Send Market Note by email (Module 2 — Resend, via /api/notes-send)
   ============================================================ */
let sendModalState = null;

function sendModalExcerpt(note, maxLen = 220) {
  const source = note.subtitle || note.body || "";
  const text = String(source).replace(/\s+/g, " ").trim();
  if (!text) return "Read the latest from poda.";
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

function activeSubscriberCount() {
  return subscriberState.subscribers.filter(
    s => s.status === "ACTIVE" && String(s.email || "").trim()
  ).length;
}

function openSendModal(noteId) {
  const note = noteState.notes.find(n => n.id === noteId);
  if (!note) return;

  sendModalState = { noteId, phase: "preview", result: null, error: null, confirmText: "" };
  renderSendModal(note);

  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";
}

function renderSendModal(note) {
  const s = sendModalState;
  const subject = note.title ? `poda Inbox: ${note.title}` : "poda Inbox";
  const excerpt = sendModalExcerpt(note);
  const activeCount = activeSubscriberCount();

  const previewHTML = `
    <div class="send-preview">
      <p class="send-preview__meta">Subject: <strong>${escapeHTML(subject)}</strong></p>
      <div class="send-preview__card">
        ${note.coverImage ? `<img src="${escapeHTML(note.coverImage)}" alt="" class="send-preview__image" />` : ""}
        <h3 class="send-preview__title">${escapeHTML(note.title || "Untitled")}</h3>
        <p class="send-preview__excerpt">${escapeHTML(excerpt)}</p>
        <span class="btn btn--primary send-preview__btn">Read the full note →</span>
      </div>
      <p class="send-preview__plain">Plain-text fallback is generated automatically from the same content.</p>
    </div>
  `;

  let actionHTML = "";
  if (s.phase === "preview") {
    actionHTML = `
      <div class="send-actions">
        <button type="button" class="btn" id="sendTestBtn">Send test to me</button>
        <button type="button" class="btn btn--primary" id="startBroadcastBtn">Send to active subscribers</button>
      </div>
      <p class="send-note-meta">${activeCount} active subscriber${activeCount === 1 ? "" : "s"} would receive this.</p>
      ${s.error ? `<p class="field-error">${escapeHTML(s.error)}</p>` : ""}
      ${s.result && s.result.mode === "test"
        ? `<p class="field-success">Test sent to ${escapeHTML(s.result.to || "")}.</p>`
        : ""}
    `;
  } else if (s.phase === "confirm") {
    actionHTML = `
      <div class="send-confirm">
        <p class="send-confirm__warning">This sends a real email to <strong>${activeCount}</strong> active subscriber${activeCount === 1 ? "" : "s"}. This cannot be undone.</p>
        <label class="field field--full">
          <span>Type SEND to confirm</span>
          <input type="text" id="sendConfirmInput" autocomplete="off" value="${escapeHTML(s.confirmText)}" />
        </label>
        ${s.priorSend
          ? `<p class="field-error">Already sent as a broadcast on ${escapeHTML(new Date(s.priorSend.created_at).toLocaleString())} (${s.priorSend.succeeded}/${s.priorSend.attempted} delivered).
              <label style="display:block;margin-top:6px;"><input type="checkbox" id="sendOverrideBox" /> Send again anyway</label></p>`
          : ""}
        ${s.error ? `<p class="field-error">${escapeHTML(s.error)}</p>` : ""}
        <div class="send-actions">
          <button type="button" class="btn" id="cancelBroadcastBtn">Cancel</button>
          <button type="button" class="btn btn--primary" id="confirmBroadcastBtn" disabled>Confirm &amp; send</button>
        </div>
      </div>
    `;
  } else if (s.phase === "sending") {
    actionHTML = `<p class="send-note-meta">Sending…</p>`;
  } else if (s.phase === "done") {
    const r = s.result || {};
    actionHTML = `
      <div class="send-result">
        <p class="field-success">
          Broadcast ${escapeHTML(r.status || "completed")} — ${r.succeeded || 0} sent, ${r.failed || 0} failed
          ${r.skipped ? `, ${r.skipped} skipped (no email)` : ""}.
        </p>
        <div class="send-actions"><button type="button" class="btn" id="closeSendBtn">Close</button></div>
      </div>
    `;
  }

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">Send: ${escapeHTML(note.title || "Untitled")}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      ${previewHTML}
      ${actionHTML}
    </div>
  `;

  bindSendModalButtons(note);
}

/* Binds fresh listeners to this render's buttons. Since renderSendModal()
   fully replaces modalContent.innerHTML on every phase change, the previous
   render's buttons (and their listeners) are discarded with them — this must
   be called again after every render, exactly like bindModalEvents() does
   for the item editor. Never delegate to the persistent #modalContent
   container here, or listeners (and their closured `note`) would stack up
   across separate modal opens. */
function bindSendModalButtons(note) {
  const byId = id => document.getElementById(id);

  byId("modalClose")?.addEventListener("click", () => {
    closeModal();
    sendModalState = null;
  });

  byId("sendTestBtn")?.addEventListener("click", async () => {
    const btn = byId("sendTestBtn");
    btn.disabled = true;
    btn.textContent = "Sending…";
    sendModalState.error = null;
    try {
      const result = await window.PodaDB.sendNoteEmail({ noteId: note.id, mode: "test" });
      if (!result.ok) throw new Error(result.error || "Test send failed.");
      sendModalState.result = result;
    } catch (e) {
      sendModalState.error = e.message || "Test send failed.";
    }
    renderSendModal(note);
  });

  byId("startBroadcastBtn")?.addEventListener("click", () => {
    sendModalState.phase = "confirm";
    sendModalState.confirmText = "";
    sendModalState.priorSend = null;
    sendModalState.error = null;
    renderSendModal(note);
  });

  byId("cancelBroadcastBtn")?.addEventListener("click", () => {
    sendModalState.phase = "preview";
    renderSendModal(note);
  });

  byId("sendConfirmInput")?.addEventListener("input", event => {
    sendModalState.confirmText = event.target.value;
    const confirmBtn = byId("confirmBroadcastBtn");
    if (confirmBtn) confirmBtn.disabled = event.target.value.trim() !== "SEND";
  });

  byId("confirmBroadcastBtn")?.addEventListener("click", async () => {
    const btn = byId("confirmBroadcastBtn");
    if (btn.disabled) return;
    btn.disabled = true;
    sendModalState.phase = "sending";
    renderSendModal(note);

    const override = !!byId("sendOverrideBox")?.checked;
    try {
      const result = await window.PodaDB.sendNoteEmail({
        noteId: note.id,
        mode: "broadcast",
        confirm: "SEND",
        override
      });
      if (result.httpStatus === 409) {
        sendModalState.phase = "confirm";
        sendModalState.priorSend = result.priorSend;
        sendModalState.error = result.error;
      } else if (!result.ok) {
        sendModalState.phase = "confirm";
        sendModalState.error = result.error || "Send failed.";
      } else {
        sendModalState.phase = "done";
        sendModalState.result = result;
      }
    } catch (e) {
      sendModalState.phase = "confirm";
      sendModalState.error = "Network error — please try again.";
    }
    renderSendModal(note);
  });

  byId("closeSendBtn")?.addEventListener("click", () => {
    closeModal();
    sendModalState = null;
  });
}

/* ============================================================
   Subscribers — email list (Module 1: capture only, no sending)
   ============================================================ */
const subscriberState = { subscribers: [] };
const SUBSCRIBER_STATUSES = ["ACTIVE", "INQUIRY", "UNSUBSCRIBED", "SUPPRESSED"];

function subscriberStatusBadgeClass(status) {
  const map = {
    ACTIVE: "badge--available",
    INQUIRY: "badge--draft",
    UNSUBSCRIBED: "badge--draft",
    SUPPRESSED: "badge--sold"
  };
  return map[status] || "badge--draft";
}

function subscriberDateLabel(sub) {
  const d = sub.createdAt;
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function subscriberStatusSelect(sub) {
  const options = SUBSCRIBER_STATUSES.map(status =>
    `<option value="${escapeHTML(status)}"${status === sub.status ? " selected" : ""}>${escapeHTML(status)}</option>`
  ).join("");
  return `<select class="status-select" data-subscriber-status-for="${escapeHTML(sub.id)}" aria-label="Subscriber status">${options}</select>`;
}

function renderSubscribers() {
  const subs = subscriberState.subscribers;
  const activeCount = subs.filter(s => s.status === "ACTIVE").length;
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recentCount = subs.filter(s => s.createdAt && new Date(s.createdAt).getTime() >= weekAgo).length;

  const rows = subs.map(sub => `
    <tr data-no-edit>
      <td class="cell-strong">${escapeHTML(sub.email || "—")}</td>
      <td>${escapeHTML(sub.firstName || "—")}</td>
      <td>${escapeHTML(sub.source || "—")}</td>
      <td><span class="badge ${subscriberStatusBadgeClass(sub.status)}">${escapeHTML(sub.status || "—")}</span></td>
      <td>${escapeHTML(subscriberDateLabel(sub))}</td>
      <td data-no-edit>${subscriberStatusSelect(sub)}</td>
    </tr>
  `).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Audience</span>
      <span class="section-bar__title">Subscribers</span>
      <button type="button" class="admin-newitem section-bar__action" data-export-subscribers>Export CSV</button>
    </div>
    <p class="subscriber-stats">
      ${activeCount} active subscriber${activeCount === 1 ? "" : "s"} · ${recentCount} in the last 7 days
    </p>
    <form class="sub-add" id="subAddForm" novalidate onsubmit="return false">
      <input type="email" id="subAddEmail" placeholder="email" autocomplete="off" aria-label="Email to add" />
      <input type="text" id="subAddName" placeholder="first name (optional)" autocomplete="off" aria-label="First name" />
      <input type="text" id="subAddHow" placeholder="how they agreed, e.g. replied yes" autocomplete="off" aria-label="How they agreed" />
      <button type="button" class="btn btn--primary" data-add-subscriber>Add to the list</button>
      <span class="sub-add__msg" id="subAddMsg" role="status"></span>
    </form>
    ${subs.length === 0
      ? `<p class="admin-empty">No subscribers yet.</p>`
      : `<div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr><th>Email</th><th>First name</th><th>Source</th><th>Status</th><th>Signed up</th><th></th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`
    }
  `;
}

// Add one person to the list by hand. The "how they agreed" note is required and is stored
// on the record, so every hand-added address has a reason on file.
async function addSubscriberByHand() {
  const emailEl = document.getElementById("subAddEmail");
  const nameEl = document.getElementById("subAddName");
  const howEl = document.getElementById("subAddHow");
  const msgEl = document.getElementById("subAddMsg");
  if (!emailEl || !howEl || !msgEl) return;
  const say = text => { msgEl.textContent = text; };

  const email = emailEl.value.trim().toLowerCase();
  const how = howEl.value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { say("Enter a valid email."); return; }
  if (!how) { say("Say how they agreed. It is saved with the address."); return; }

  // Already on file? Promote an inquiry, but never re-add someone who unsubscribed or was suppressed.
  const existing = subscriberState.subscribers.find(s => (s.email || "").toLowerCase() === email);
  try {
    if (existing) {
      if (existing.status === "ACTIVE") { say("Already on the list."); return; }
      if (existing.status !== "INQUIRY") { say(`Not added: this address is ${existing.status.toLowerCase()}.`); return; }
      const merged = await window.PodaDB.updateSubscriber(existing.id, {
        status: "ACTIVE", consent: true, consentAt: new Date().toISOString(), consentNote: how
      });
      Object.assign(existing, merged);
    } else {
      const res = await window.PodaDB.subscribe({
        email, firstName: nameEl.value.trim(), source: "manual", status: "ACTIVE", consent: true, consentNote: how
      });
      if (res.duplicate) { say("That address is already saved."); return; }
      subscriberState.subscribers = await window.PodaDB.getSubscribers();
    }
  } catch (error) {
    say("Could not save. Check your connection and try again.");
    return;
  }
  renderCurrentView();
}

function subscribersToCSV(subs) {
  const header = ["email", "firstName", "source", "status", "consent", "consentAt", "consentNote", "createdAt"];
  const escapeCSV = value => {
    const str = String(value ?? "");
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const lines = [header.join(",")];
  subs.forEach(sub => {
    lines.push(header.map(key => escapeCSV(sub[key])).join(","));
  });
  return lines.join("\n");
}

function exportSubscribersCSV() {
  const csv = subscribersToCSV(subscriberState.subscribers);
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `poda_subscribers_${date}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ============================================================
   Market Note Publishing Studio (Module 3 — Tiptap)

   Canonical content lives in note.contentJson (Tiptap JSON, via
   window.PodaEditor — poda-editor.bundle.js, built from src/editor/**).
   note.websiteHtml / note.emailHtml are regenerated from it on every
   save; nothing here ever writes to the legacy `body` field. Notes
   saved before this module existed have no contentJson — the first
   time one is opened here, its legacy body is converted (in memory
   only, not persisted until Save) so the admin sees real content
   instead of a blank editor.
   ============================================================ */
const noteStudioOverlay = document.getElementById("noteStudioOverlay");
let studio = null;

function defaultEmailSubject(note) {
  return note.title ? `poda Inbox: ${note.title}` : "poda Inbox";
}

// One-way, in-memory upgrade of the old "[img: url]" plain-text body
// convention into Tiptap JSON — mirrors the parsing note.html has always
// used for legacy notes. Only ever runs when opening a note that has no
// contentJson yet; the original `body` field is left untouched.
function legacyBodyToContentJSON(body) {
  const IMG_TAG = /^\[img:\s*(https?:\/\/[^\]]+)\]$/i;
  const blocks = String(body || "").split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  const content = [];
  blocks.forEach(block => {
    const lines = block.split("\n").map(l => l.trim());
    if (lines.length === 1 && IMG_TAG.test(lines[0])) {
      content.push({ type: "podaImage", attrs: { src: lines[0].match(IMG_TAG)[1], alt: "", caption: "", display: "standard", align: "center" } });
      return;
    }
    const text = lines.filter(l => !IMG_TAG.test(l)).join(" ");
    if (text) content.push({ type: "paragraph", content: [{ type: "text", text }] });
  });
  if (!content.length) content.push({ type: "paragraph" });
  return { type: "doc", content };
}

function setStudioStatus(kind, message) {
  const el = document.getElementById("studioSaveStatus");
  if (!el) return;
  el.className = `note-studio__status${kind ? ` note-studio__status--${kind}` : ""}`;
  el.textContent = message || "";
}

function studioBeforeUnload(event) {
  if (studio && studio.dirty) {
    event.preventDefault();
    event.returnValue = "";
  }
}

function studioMarkDirty() {
  if (!studio) return;
  studio.dirty = true;
  scheduleAutosave();
}

function scheduleAutosave() {
  if (!studio) return;
  if (studio.autosaveTimer) clearTimeout(studio.autosaveTimer);
  // Only autosave a note that already has an id (i.e. already saved once
  // manually) — keeps the first save a deliberate action (no empty
  // duplicate drafts from autosave) and is safe with a single admin
  // account (no concurrent-edit conflicts to reconcile).
  if (!studio.note.id) return;
  studio.autosaveTimer = setTimeout(() => { saveStudioNote({ silent: true }); }, 4000);
}

function computeDerivedFields(note) {
  const json = note.contentJson;
  if (json && window.PodaEditor) {
    note.websiteHtml = window.PodaEditor.renderWebsiteHTML(json);
    note.emailHtml = window.PodaEditor.renderEmailHTML(json);
    if (!note.emailPreviewText) note.emailPreviewText = window.PodaEditor.extractPlainText(json, 150);
  }
  if (!note.emailSubject) note.emailSubject = defaultEmailSubject(note);
}

function refreshStudioPreviewSource() {
  if (!studio) return;
  if (studio.editorHandle) studio.note.contentJson = studio.editorHandle.getJSON();
  computeDerivedFields(studio.note);
}

function buildWebsitePreviewDoc(note) {
  const dateStr = new Date(note.publishedAt || Date.now())
    .toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  return `<!doctype html>
<html><head><base href="${escapeHTML(window.location.origin)}/" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="style.css" /></head>
<body><main class="portal-shell"><div class="note-page"><article class="note-article">
${note.coverImage ? `<div class="note-article__cover"><img src="${escapeHTML(note.coverImage)}" alt="${escapeHTML(note.coverImageAlt || "")}" /></div>` : ""}
<header class="note-article__header">
  <p class="note-article__eyebrow"><span>${note.category ? escapeHTML(String(note.category).toUpperCase()) + " · " : ""}${escapeHTML(dateStr)}</span></p>
  <h1 class="note-article__title">${escapeHTML(note.title || "Untitled")}</h1>
  ${note.subtitle ? `<p class="note-article__subtitle">${escapeHTML(note.subtitle)}</p>` : ""}
</header>
<div class="note-article__body">${note.websiteHtml || "<p>Nothing to preview yet — write some content first.</p>"}</div>
</article></div></main></body></html>`;
}

// Mirrors the outer shell _worker.js's buildEmail() sends (header, cover
// image, unsubscribe footer) so this preview matches the real send as
// closely as possible; the %%SITE_URL%% token product cards embed for
// internal item links is resolved here (and by _worker.js at send time).
function buildEmailPreviewDoc(note) {
  const siteUrl = window.location.origin;
  const bodyHtml = (note.emailHtml || "<p>Nothing to preview yet — write some content first.</p>")
    .split("%%SITE_URL%%").join(siteUrl);
  const issueLabel = note.issueNumber ? `No. ${escapeHTML(String(note.issueNumber))}` : "Market Note";
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f5f3;font-family:Georgia,'Times New Roman',serif;color:#090909;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f3;padding:32px 0;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #26262a;">
<tr><td style="padding:24px 28px 20px;font-family:'Courier New',monospace;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#555555;">poda &middot; ${issueLabel}</td></tr>
${note.coverImage ? `<tr><td style="padding:0 28px 20px;"><img src="${escapeHTML(note.coverImage)}" alt="${escapeHTML(note.coverImageAlt || "")}" width="100%" style="display:block;max-width:100%;border:1px solid #26262a;" /></td></tr>` : ""}
<tr><td style="padding:0 28px 8px;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.1;font-weight:600;color:#090909;">${escapeHTML(note.title || "poda")}</td></tr>
${note.emailPreviewText ? `<tr><td style="padding:0 28px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:#666666;">${escapeHTML(note.emailPreviewText)}</td></tr>` : ""}
<tr><td style="padding:0 28px 28px;">${bodyHtml}</td></tr>
<tr><td style="padding:20px 28px;border-top:1px solid #26262a;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.08em;color:#999790;">
poda &mdash; curated clothing<br /><a href="#" style="color:#999790;">Unsubscribe (preview)</a>
</td></tr></table></td></tr></table></body></html>`;
}

let livePreviewTimer = null;
function updateLivePreview() {
  if (!studio || studio.mode !== "edit") return;
  const pane = document.getElementById("studioLivePreview");
  if (!pane || !window.matchMedia("(min-width: 1440px)").matches) return;
  clearTimeout(livePreviewTimer);
  livePreviewTimer = setTimeout(() => {
    if (!studio) return;
    refreshStudioPreviewSource();
    const iframe = pane.querySelector("iframe");
    if (iframe) iframe.srcdoc = buildWebsitePreviewDoc(studio.note);
  }, 500);
}

function applyStudioMode(mode) {
  studio.mode = mode;
  document.getElementById("studioBody").classList.toggle("note-studio__body--edit", mode === "edit");
  document.getElementById("studioMeasure").hidden = mode !== "edit";
  const websiteFrame = document.getElementById("studioWebsiteFrame");
  const emailFrame = document.getElementById("studioEmailFrame");
  websiteFrame.hidden = mode !== "website";
  emailFrame.hidden = mode !== "email";

  if (mode !== "edit") refreshStudioPreviewSource();
  if (mode === "website") websiteFrame.srcdoc = buildWebsitePreviewDoc(studio.note);
  if (mode === "email") emailFrame.srcdoc = buildEmailPreviewDoc(studio.note);
  if (mode === "edit") updateLivePreview();

  document.querySelectorAll(".note-studio__mode-btn").forEach(btn => {
    btn.classList.toggle("note-studio__mode-btn--active", btn.dataset.studioMode === mode);
  });
}

function renderStudioActions() {
  const note = studio.note;
  const canSend = note.status === "published" && !!note.id;
  const actions = document.getElementById("studioActions");
  // A note that is already live keeps editing in a private working revision:
  // "Save" stores it without touching the live page; "Publish changes" goes live.
  const live = isLivePublished(note);
  actions.innerHTML = `
    <button type="button" class="btn" id="studioSaveBtn" ${studio.saving ? "disabled" : ""}>${live ? "Save changes (not live)" : "Save Draft"}</button>
    ${live
      ? `<button type="button" class="btn btn--primary" id="studioPublishBtn" ${studio.saving ? "disabled" : ""}>Publish changes</button>
         <button type="button" class="btn" id="studioUnpublishBtn" ${studio.saving ? "disabled" : ""}>Unpublish</button>`
      : (note.status === "published"
          ? `<button type="button" class="btn" id="studioUnpublishBtn" ${studio.saving ? "disabled" : ""}>Unpublish</button>`
          : `<button type="button" class="btn btn--primary" id="studioPublishBtn" ${studio.saving ? "disabled" : ""}>Publish</button>`)}
    <button type="button" class="btn" id="studioSendBtn" ${canSend ? "" : "disabled"} title="${canSend ? "" : "Publish the note first"}">Send Test / Broadcast…</button>
    ${note.id ? `<a class="btn" href="note.html?id=${encodeURIComponent(note.id)}" target="_blank" rel="noopener">View ↗</a>` : ""}
    ${studio.saveError ? `<p class="field-error">${escapeHTML(studio.saveError)}</p>` : ""}
  `;

  document.getElementById("studioSaveBtn").addEventListener("click", () => saveStudioNote({}));
  const publishBtn = document.getElementById("studioPublishBtn");
  if (publishBtn) publishBtn.addEventListener("click", () => saveStudioNote({ publish: true }));
  const unpublishBtn = document.getElementById("studioUnpublishBtn");
  if (unpublishBtn) unpublishBtn.addEventListener("click", () => saveStudioNote({ unpublish: true }));
  const sendBtn = document.getElementById("studioSendBtn");
  if (sendBtn && canSend) sendBtn.addEventListener("click", () => openSendModal(note.id));
}

function renderSettingsPanel(panel) {
  const note = studio.note;
  panel.innerHTML = `
    <h3>Note settings</h3>
    <div class="field">
      <label>Type</label>
      <div class="toggle-group" role="group">
        ${NOTE_CATEGORIES.map(cat =>
          `<button type="button" class="toggle pe-chip${note.category === cat ? " pe-chip--active" : ""}" data-studio-cat="${cat}">${cat.toUpperCase()}</button>`
        ).join("")}
      </div>
    </div>
    <label class="field">
      <span class="pe-field__label">Slug</span>
      <input class="pe-field__input" id="studioSlugInput" type="text" value="${escapeHTML(note.slug || "")}" placeholder="auto-generated-from-title" />
    </label>
    <p class="field-error" id="studioSlugError" hidden></p>

    <h3>Cover image</h3>
    <div id="studioCoverField"></div>
    <label class="field">
      <span class="pe-field__label">Cover image alt text</span>
      <input class="pe-field__input" id="studioCoverAltInput" type="text" value="${escapeHTML(note.coverImageAlt || "")}" />
    </label>

    <h3>Email</h3>
    <label class="field">
      <span class="pe-field__label">Email subject</span>
      <input class="pe-field__input" id="studioEmailSubjectInput" type="text" value="${escapeHTML(note.emailSubject || "")}" placeholder="${escapeHTML(defaultEmailSubject(note))}" />
    </label>
    <label class="field">
      <span class="pe-field__label">Preview text</span>
      <textarea class="pe-field__input" id="studioEmailPreviewInput" rows="2">${escapeHTML(note.emailPreviewText || "")}</textarea>
    </label>

    <h3>Other</h3>
    <label class="field">
      <span class="pe-field__label">Substack article URL (optional)</span>
      <input class="pe-field__input" id="studioSubstackInput" type="text" value="${escapeHTML(note.substackUrl || "")}" placeholder="https://…" />
    </label>
    <p class="field-error" id="studioMetaHint" style="color:var(--text-faint);">
      ${note.publishedAt ? `Published ${escapeHTML(note.publishedAt)}` : "Not yet published."}
      ${note.updatedAt ? ` · Last saved ${escapeHTML(new Date(note.updatedAt).toLocaleString())}` : ""}
    </p>

    <h3>Danger zone</h3>
    <button type="button" class="btn btn--danger" id="studioDeleteBtn" ${note.id ? "" : "hidden"}>Delete Note</button>
  `;

  panel.querySelectorAll("[data-studio-cat]").forEach(btn => {
    btn.addEventListener("click", () => {
      note.category = btn.dataset.studioCat;
      panel.querySelectorAll("[data-studio-cat]").forEach(b => b.classList.toggle("pe-chip--active", b === btn));
      studioMarkDirty();
    });
  });

  const slugInput = document.getElementById("studioSlugInput");
  slugInput.addEventListener("input", () => {
    note.slug = slugify(slugInput.value);
    if (slugInput.value !== note.slug) slugInput.value = note.slug;
    const err = document.getElementById("studioSlugError");
    if (isSlugTaken(note.slug, note.id)) {
      err.textContent = `"${note.slug}" is already used by another note.`;
      err.hidden = false;
    } else {
      err.hidden = true;
    }
    studioMarkDirty();
  });

  document.getElementById("studioCoverAltInput").addEventListener("input", e => { note.coverImageAlt = e.target.value; studioMarkDirty(); });
  document.getElementById("studioEmailSubjectInput").addEventListener("input", e => { note.emailSubject = e.target.value; studioMarkDirty(); });
  document.getElementById("studioEmailPreviewInput").addEventListener("input", e => { note.emailPreviewText = e.target.value; studioMarkDirty(); });
  document.getElementById("studioSubstackInput").addEventListener("input", e => { note.substackUrl = e.target.value; studioMarkDirty(); });

  renderCoverImageField(document.getElementById("studioCoverField"));

  const deleteBtn = document.getElementById("studioDeleteBtn");
  if (deleteBtn) {
    deleteBtn.addEventListener("click", async () => {
      if (!confirm("Delete this note permanently? This cannot be undone.")) return;
      try {
        await window.PodaDB.deleteNote(note.id);
        noteState.notes = noteState.notes.filter(n => n.id !== note.id);
      } catch (e) {
        alert("Could not delete the note. Check your connection and try again.");
        return;
      }
      studio.dirty = false;
      closeNoteStudio();
    });
  }
}

function renderCoverImageField(container) {
  const note = studio.note;
  if (note.coverImage) {
    container.innerHTML = `
      <img src="${escapeHTML(note.coverImage)}" alt="" style="max-width:100%;display:block;margin-bottom:8px;border:1px solid var(--border);" />
      <button type="button" class="btn btn--small" id="studioCoverReplace">Replace cover image</button>
    `;
    document.getElementById("studioCoverReplace").addEventListener("click", () => startCoverUpload(container));
  } else {
    container.innerHTML = `
      <button type="button" class="btn btn--small" id="studioCoverUpload">Upload cover image</button>
      <input type="file" id="studioCoverInput" accept="image/jpeg,image/png,image/webp" hidden />
      <p class="pe-image__error" id="studioCoverError" hidden></p>
    `;
    document.getElementById("studioCoverUpload").addEventListener("click", () => startCoverUpload(container));
  }
}

function startCoverUpload(container) {
  let input = document.getElementById("studioCoverInput");
  if (!input) {
    input = document.createElement("input");
    input.type = "file";
    input.id = "studioCoverInput";
    input.accept = "image/jpeg,image/png,image/webp";
    input.hidden = true;
    container.appendChild(input);
  }
  input.onchange = async () => {
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    const check = window.PodaEditor.validateImageFile(file);
    const errorEl = document.getElementById("studioCoverError");
    if (!check.ok) {
      if (errorEl) { errorEl.textContent = check.error; errorEl.hidden = false; }
      return;
    }
    try {
      const url = await window.PodaDB.uploadNoteMedia(file, {});
      studio.note.coverImage = url;
      studioMarkDirty();
      renderCoverImageField(container);
    } catch (e) {
      if (errorEl) { errorEl.textContent = e.message || "Upload failed."; errorEl.hidden = false; }
    }
  };
  input.click();
}

function renderStudioShell() {
  noteStudioOverlay.innerHTML = `
    <div class="note-studio__topbar">
      <button type="button" class="note-studio__back" data-studio-close>← Back</button>
      <span class="note-studio__status" id="studioSaveStatus"></span>
      <div class="note-studio__modes">
        <button type="button" class="note-studio__mode-btn note-studio__mode-btn--active" data-studio-mode="edit">Edit</button>
        <button type="button" class="note-studio__mode-btn" data-studio-mode="website">Website Preview</button>
        <button type="button" class="note-studio__mode-btn" data-studio-mode="email">Email Preview</button>
      </div>
      <button type="button" class="btn note-studio__settings-toggle" data-studio-settings-toggle aria-label="Note settings">Settings</button>
    </div>
    <div class="note-studio__body note-studio__body--edit" id="studioBody">
      <div class="note-studio__canvas">
        <div class="note-studio__measure" id="studioMeasure">
          <div class="pe-title-block">
            <input type="text" id="studioTitleInput" class="pe-title-block__title" placeholder="Note title" value="${escapeHTML(studio.note.title || "")}" />
            <input type="text" id="studioSubtitleInput" class="pe-title-block__subtitle" placeholder="Subtitle / dek (optional)" value="${escapeHTML(studio.note.subtitle || "")}" />
          </div>
          <div id="studioEditorMount"></div>
        </div>
        <iframe class="note-studio__preview-frame" id="studioWebsiteFrame" title="Website preview" hidden></iframe>
        <iframe class="note-studio__preview-frame" id="studioEmailFrame" title="Email preview" hidden></iframe>
      </div>
      <div class="note-studio__live-preview" id="studioLivePreview"><iframe title="Live website preview"></iframe></div>
      <aside class="note-studio__panel" id="studioPanel" hidden></aside>
    </div>
    <div class="note-studio__actions" id="studioActions"></div>
  `;

  document.querySelector("[data-studio-close]").addEventListener("click", closeNoteStudio);
  document.querySelectorAll("[data-studio-mode]").forEach(btn => {
    btn.addEventListener("click", () => applyStudioMode(btn.dataset.studioMode));
  });
  document.querySelector("[data-studio-settings-toggle]").addEventListener("click", () => {
    const panel = document.getElementById("studioPanel");
    panel.hidden = !panel.hidden;
  });

  document.getElementById("studioTitleInput").addEventListener("input", e => {
    studio.note.title = e.target.value;
    studioMarkDirty();
    updateLivePreview();
  });
  document.getElementById("studioSubtitleInput").addEventListener("input", e => {
    studio.note.subtitle = e.target.value;
    studioMarkDirty();
    updateLivePreview();
  });

  renderSettingsPanel(document.getElementById("studioPanel"));
  renderStudioActions();

  studio.editorHandle = window.PodaEditor.mount(document.getElementById("studioEditorMount"), {
    content: studio.note.contentJson,
    uploadImage: (file, opts) => window.PodaDB.uploadNoteMedia(file, opts || {}),
    getProducts: () => state.items,
    itemUrl: id => `item.html?id=${encodeURIComponent(id)}`,
    onUpdate: () => { studioMarkDirty(); updateLivePreview(); },
    onNotice: message => setStudioStatus("", message),
  });
}

// A note is "live published" when the version the public can read is
// published. Edits to such a note are kept as a private working revision
// (note_revisions) until "Publish changes", so a half-typed edit or an
// autosave can never reach the live page.
function isLivePublished(note) {
  const live = note && note.id ? noteState.notes.find(n => n.id === note.id) : null;
  return !!live && live.status === "published";
}

// `preset` seeds a NEW note (e.g. { folderId } when created inside a release).
async function openNoteModal(noteId = null, preset = null) {
  const editing = noteId ? noteState.notes.find(n => n.id === noteId) : null;
  let note = editing ? structuredClone(editing) : { ...blankNote(), ...(preset || {}) };
  let hasRevision = false;
  if (editing && editing.status === "published" && window.PodaDB.getNoteRevision) {
    const revision = await window.PodaDB.getNoteRevision(noteId);
    if (revision) {
      delete revision._revisionAt;
      note = revision;
      hasRevision = true;
    }
  }
  if (!note.contentJson) note.contentJson = legacyBodyToContentJSON(note.body);

  studio = {
    note,
    mode: "edit",
    dirty: false,
    saving: false,
    saveError: null,
    autosaveTimer: null,
    editorHandle: null,
  };

  renderStudioShell();
  if (hasRevision) setStudioStatus("", "Unpublished changes loaded — the live note is unchanged");
  noteStudioOverlay.hidden = false;
  document.body.style.overflow = "hidden";
  window.addEventListener("beforeunload", studioBeforeUnload);
}

function closeNoteStudio() {
  if (studio && studio.dirty) {
    if (!window.confirm("You have unsaved changes. Leave without saving?")) return;
  }
  if (studio) {
    if (studio.autosaveTimer) clearTimeout(studio.autosaveTimer);
    if (studio.editorHandle) studio.editorHandle.destroy();
  }
  window.removeEventListener("beforeunload", studioBeforeUnload);
  studio = null;
  noteStudioOverlay.hidden = true;
  noteStudioOverlay.innerHTML = "";
  document.body.style.overflow = "";
  // Return to wherever the studio was opened from (a release workspace sets
  // this); otherwise fall back to the notes library.
  const back = window.studioReturnTo;
  window.studioReturnTo = null;
  if (typeof back === "function") back(); else renderNotes();
}

async function saveStudioNote(opts) {
  if (!studio || studio.saving) return;
  const note = studio.note;

  if (!String(note.title || "").trim()) {
    setStudioStatus("error", "Title is required.");
    return;
  }
  if (!note.slug) note.slug = slugify(note.title);
  if (!note.slug) {
    setStudioStatus("error", "Slug is required.");
    return;
  }
  if (isSlugTaken(note.slug, note.id)) {
    setStudioStatus("error", `Slug "${note.slug}" is already used by another note.`);
    return;
  }

  studio.saving = true;
  studio.saveError = null;
  renderStudioActions();
  setStudioStatus("saving", "Saving…");

  if (studio.editorHandle) note.contentJson = studio.editorHandle.getJSON();
  computeDerivedFields(note);

  if (!note.id) note.id = generateNoteId();

  // Editing a note that is live and not publishing/unpublishing it: write a
  // private working revision and leave the live note exactly as it is.
  const toRevision = isLivePublished(note) && !opts.publish && !opts.unpublish;

  if (opts.publish) {
    note.status = "published";
    if (!note.publishedAt) note.publishedAt = new Date().toISOString().slice(0, 10);
    // Which release a note belongs to is decided in the release workspace and
    // saved straight to the live record; a working revision must not undo it.
    const liveNow = noteState.notes.find(n => n.id === note.id);
    if (liveNow) note.folderId = liveNow.folderId || "";
  } else if (opts.unpublish) {
    note.status = "draft";
  }
  note.updatedAt = new Date().toISOString();

  try {
    if (toRevision) await window.PodaDB.saveNoteRevision(note.id, note);
    else await window.PodaDB.upsertNote(note);
  } catch (e) {
    studio.saving = false;
    studio.saveError = "Save failed — check your connection and try again.";
    setStudioStatus("error", "Save failed");
    renderStudioActions();
    return;
  }

  studio.saving = false;
  studio.dirty = false;

  if (!toRevision) {
    // The live record changed (draft saved, published or unpublished), so any
    // older working revision is now superseded.
    await window.PodaDB.deleteNoteRevision(note.id);
    const idx = noteState.notes.findIndex(n => n.id === note.id);
    if (idx >= 0) noteState.notes[idx] = structuredClone(note);
    else noteState.notes.unshift(structuredClone(note));
  }

  if (toRevision) {
    setStudioStatus("saved", opts.silent ? "Autosaved privately — live note unchanged" : "Saved — not live until you Publish changes");
  } else
  setStudioStatus("saved", opts.silent ? "Autosaved" : (opts.publish ? "Published" : opts.unpublish ? "Unpublished" : "Saved"));
  renderStudioActions();
  const deleteBtn = document.getElementById("studioDeleteBtn");
  if (deleteBtn) deleteBtn.hidden = !note.id;
}

/* ============================================================
   Drops & Visual Studies (overhaul) — modeled on Notes
   ============================================================ */
const DROP_STATUSES = ["In Assembly", "Live", "Archived"];
const dropState = { drops: [] };
const studyState = { studies: [], folders: null };   // folders load the first time the Index view opens
const supplierState = { suppliers: [] };
const SUPPLIER_TYPES = ["consignor", "brand", "boutique", "poda"];
const SUPPLIER_DEFAULT_BPS = { consignor: 2500, brand: 1500, boutique: 1500, poda: 0 };
const SUPPLIER_STATUSES = ["invited", "active", "paused", "closed"];

function blankDrop() {
  return {
    id: "", number: "", title: "", thesis: "", question: "",
    status: "In Assembly", releaseDate: "", coverImage: "",
    marketNoteId: "", visualStudyId: ""
  };
}
function blankStudy() {
  return {
    id: "", studyNumber: "", title: "", framing: "", date: "",
    coverImage: "", images: [], captions: [],
    relatedNoteId: "", relatedDropId: ""
  };
}
function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}
function linesToArray(value) {
  return String(value || "").split("\n").map(s => s.trim()).filter(Boolean);
}

/* —— Drops view —— */
function renderDrops() {
  const rows = dropState.drops.map(d => `
    <tr data-drop-edit="${escapeHTML(d.id)}">
      <td class="cell-mono">${escapeHTML(d.number || "—")}</td>
      <td class="cell-strong">${escapeHTML(d.title || "Untitled")}</td>
      <td>${escapeHTML(d.thesis || "—")}</td>
      <td><span class="badge">${escapeHTML(d.status || "—")}</span></td>
      <td>${escapeHTML(d.releaseDate || "—")}</td>
    </tr>
  `).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Store</span>
      <span class="section-bar__title">Drops</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-drop>+ New Drop</button>
    </div>
    ${dropState.drops.length === 0
      ? `<p class="admin-empty">No drops yet. Create Drop 001 to give The Edit a thesis and title.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th>No.</th><th>Title</th><th>Thesis</th><th>Status</th><th>Release</th></tr></thead>
          <tbody>${rows}</tbody></table></div>`}
  `;
}

function buildDropForm(d) {
  return `
    <form id="dropForm" novalidate>
      <p class="field-error" id="dropFormError" hidden></p>
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Drop</span></div>
        <div class="field-grid">
          ${textField("Number", "number", d.number, { placeholder: "e.g. 001" })}
          ${selectField("Status", "status", d.status, DROP_STATUSES)}
          ${textField("Title", "title", d.title, { full: true, placeholder: "e.g. The current edit" })}
          ${textField("Opening question", "question", d.question, { full: true, placeholder: "e.g. After hype, what remains?" })}
          ${textareaField("Thesis", "thesis", d.thesis)}
          ${dateField("Release date", "releaseDate", d.releaseDate)}
          ${textField("Cover image URL", "coverImage", d.coverImage, { full: true, placeholder: "https://…" })}
          ${textField("Related Note ID", "marketNoteId", d.marketNoteId, { placeholder: "optional" })}
          ${textField("Related Visual Study ID", "visualStudyId", d.visualStudyId, { placeholder: "optional" })}
        </div>
      </section>
    </form>
  `;
}

function openDropModal(dropId = null) {
  const editing = dropId ? dropState.drops.find(d => d.id === dropId) : null;
  const d = editing ? structuredClone(editing) : blankDrop();

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">${editing ? "Edit Drop" : "New Drop"}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">${buildDropForm(d)}</div>
    <div class="modal-foot">
      ${editing ? `<button type="button" class="btn btn--danger" id="deleteDropBtn">Delete</button>` : ""}
      <button type="button" class="btn" id="cancelDropBtn">Cancel</button>
      <button type="button" class="btn btn--primary" id="saveDropBtn">Save Drop</button>
    </div>
  `;
  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";

  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("cancelDropBtn").addEventListener("click", closeModal);
  document.getElementById("saveDropBtn").addEventListener("click", () => saveDrop(dropId));
  const del = document.getElementById("deleteDropBtn");
  if (del) del.addEventListener("click", async () => {
    if (!confirm("Delete this drop permanently?")) return;
    try { await window.PodaDB.deleteDrop(dropId); dropState.drops = dropState.drops.filter(x => x.id !== dropId); }
    catch (e) { alert("Could not delete the drop."); return; }
    closeModal(); renderDrops();
  });
}

function readSimpleForm(formId, base) {
  const form = document.getElementById(formId);
  form.querySelectorAll("input[name], select[name], textarea[name]").forEach(el => {
    const key = el.getAttribute("name");
    if (!key) return;
    base[key] = el.type === "checkbox" ? el.checked : el.value;
  });
  return base;
}

async function saveDrop(existingId) {
  const base = existingId
    ? structuredClone(dropState.drops.find(d => d.id === existingId) || blankDrop())
    : blankDrop();
  const d = readSimpleForm("dropForm", base);
  const errorBox = document.getElementById("dropFormError");

  if (!String(d.number).trim()) { errorBox.textContent = "Drop number is required."; errorBox.hidden = false; return; }
  if (!d.id) d.id = genId("drop");

  try { await window.PodaDB.upsertDrop(d); }
  catch (e) { alert("Could not save the drop."); return; }

  const idx = dropState.drops.findIndex(x => x.id === d.id);
  if (idx >= 0) dropState.drops[idx] = d; else dropState.drops.unshift(d);
  closeModal(); renderDrops();
}

/* —— Studies view —— */
function renderStudies() {
  const rows = studyState.studies.map(s => `
    <tr data-study-edit="${escapeHTML(s.id)}">
      <td class="cell-mono">${escapeHTML(s.studyNumber || "—")}</td>
      <td class="cell-strong">${escapeHTML(s.title || "Untitled")}</td>
      <td>${escapeHTML(s.framing || "—")}</td>
      <td>${escapeHTML((s.images || []).length + " img")}</td>
      <td>${escapeHTML(s.date || "—")}</td>
      <td><a class="card-link" href="study.html?id=${encodeURIComponent(s.id)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">View ↗</a></td>
    </tr>
  `).join("");

  // Index folders load once, then the view redraws with them.
  if (studyState.folders === null) {
    studyState.folders = [];
    if (window.PodaDB.getIndexFolders) window.PodaDB.getIndexFolders().then(f => { studyState.folders = f; renderStudies(); }).catch(() => {});
  }

  adminMain.innerHTML = `
    ${indexFoldersHTML()}
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Index</span>
      <span class="section-bar__title">Visual Studies</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-study>+ New Study</button>
    </div>
    ${studyState.studies.length === 0
      ? `<p class="admin-empty">No visual studies yet. A study gives the current thesis its images.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th>No.</th><th>Title</th><th>Framing</th><th>Images</th><th>Date</th><th></th></tr></thead>
          <tbody>${rows}</tbody></table></div>`}
  `;
}

function buildStudyForm(s) {
  return `
    <form id="studyForm" novalidate>
      <p class="field-error" id="studyFormError" hidden></p>
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Study</span></div>
        <div class="field-grid">
          ${textField("Number", "studyNumber", s.studyNumber, { placeholder: "e.g. 001" })}
          ${dateField("Date", "date", s.date)}
          ${textField("Title", "title", s.title, { full: true })}
          ${textareaField("Framing (one sentence)", "framing", s.framing)}
          ${textField("Cover image URL", "coverImage", s.coverImage, { full: true, placeholder: "https://…" })}
          ${textareaField("Image URLs — one per line", "imagesText", (s.images || []).join("\n"))}
          ${textareaField("Captions — one per line, matching images", "captionsText", (s.captions || []).join("\n"))}
          ${textField("Related Note ID", "relatedNoteId", s.relatedNoteId, { placeholder: "optional" })}
          ${textField("Related Drop ID", "relatedDropId", s.relatedDropId, { placeholder: "optional" })}
        </div>
      </section>
    </form>
  `;
}

function openStudyModal(studyId = null) {
  const editing = studyId ? studyState.studies.find(s => s.id === studyId) : null;
  const s = editing ? structuredClone(editing) : blankStudy();

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">${editing ? "Edit Study" : "New Study"}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">${buildStudyForm(s)}</div>
    <div class="modal-foot">
      ${editing ? `<button type="button" class="btn btn--danger" id="deleteStudyBtn">Delete</button>` : ""}
      <button type="button" class="btn" id="cancelStudyBtn">Cancel</button>
      <button type="button" class="btn btn--primary" id="saveStudyBtn">Save Study</button>
    </div>
  `;
  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";

  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("cancelStudyBtn").addEventListener("click", closeModal);
  document.getElementById("saveStudyBtn").addEventListener("click", () => saveStudy(studyId));
  const del = document.getElementById("deleteStudyBtn");
  if (del) del.addEventListener("click", async () => {
    if (!confirm("Delete this study permanently?")) return;
    try { await window.PodaDB.deleteStudy(studyId); studyState.studies = studyState.studies.filter(x => x.id !== studyId); }
    catch (e) { alert("Could not delete the study."); return; }
    closeModal(); renderStudies();
  });
}

async function saveStudy(existingId) {
  const base = existingId
    ? structuredClone(studyState.studies.find(s => s.id === existingId) || blankStudy())
    : blankStudy();
  const s = readSimpleForm("studyForm", base);
  const errorBox = document.getElementById("studyFormError");

  // Convert the textarea fields into arrays.
  s.images = linesToArray(s.imagesText); delete s.imagesText;
  s.captions = linesToArray(s.captionsText); delete s.captionsText;

  if (!String(s.title).trim()) { errorBox.textContent = "Title is required."; errorBox.hidden = false; return; }
  if (!s.id) s.id = genId("study");

  try { await window.PodaDB.upsertStudy(s); }
  catch (e) { alert("Could not save the study."); return; }

  const idx = studyState.studies.findIndex(x => x.id === s.id);
  if (idx >= 0) studyState.studies[idx] = s; else studyState.studies.unshift(s);
  closeModal(); renderStudies();
}

/* —— Index folders. A folder is a studies row with kind "folder" (see INDEX_FOLDERS.md). —— */
const indexEntries = () => studyState.studies.filter(s => s.kind && s.slug);

// A member is written as an entry id, slug or @handle; this finds the entries behind them.
function indexFolderMembers(folder, list = indexEntries()) {
  const out = [];
  for (const raw of folder.members || []) {
    const key = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
    if (!key) continue;
    const hit = list.find(e => String(e.id).toLowerCase() === key || String(e.slug || "").toLowerCase() === key)
      || list.find(e => String(e.instagram || "").toLowerCase() === key);
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

// The date a folder sits at: the average of its entries' dates.
function indexFolderDate(picks) {
  const times = picks.map(p => Date.parse(p.date)).filter(Number.isFinite);
  if (!times.length) return "";
  return new Date(times.reduce((a, b) => a + b, 0) / times.length).toISOString().slice(0, 10);
}

// The Folders block: a New Folder button and a table of the folders. Used by the Index tab
// (release.js draws that tab) and by the older Visual Studies view below.
function indexFoldersHTML() {
  const folders = studyState.folders || [];
  return `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Index</span>
      <span class="section-bar__title">Folders</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-index-folder>+ New Folder</button>
    </div>
    ${folders.length === 0
      ? `<p class="admin-empty">No folders yet. A folder groups Index entries and sits among them at their average date.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th>Folder</th><th>Picks</th><th>Sits at</th><th>Status</th></tr></thead>
          <tbody>${folders.map(f => {
            const picks = indexFolderMembers(f);
            return `<tr data-index-folder-edit="${escapeHTML(f.id)}">
              <td class="cell-strong">${escapeHTML(f.title || "Untitled")}</td>
              <td>${picks.length} of ${(f.members || []).length}</td>
              <td>${escapeHTML(indexFolderDate(picks) || "—")}</td>
              <td>${escapeHTML(f.status === "draft" ? "Draft" : "Published")}</td>
            </tr>`;
          }).join("")}</tbody></table></div>`}`;
}

// Redraw after a folder is saved or deleted. The Index tab is drawn by release.js.
function redrawIndexView() {
  if (window.PodaRelease && window.PodaRelease.renderIndex) return window.PodaRelease.renderIndex();
  return renderStudies();
}

function openIndexFolderModal(folderId) {
  const editing = folderId ? studyState.folders.find(f => f.id === folderId) : null;
  const f = editing ? structuredClone(editing) : { kind: "folder", title: "", note: "", status: "published", members: [] };
  const entries = indexEntries();

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">${editing ? "Edit Folder" : "New Folder"}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <form id="indexFolderForm" novalidate>
        <p class="field-error" id="indexFolderError" hidden></p>
        <section class="form-card">
          <div class="field-grid">
            ${textField("Folder name", "title", f.title, { full: true, placeholder: "e.g. Helmut Lang" })}
            ${textareaField("One line about it (optional)", "note", f.note)}
            ${selectField("Status", "status", f.status === "draft" ? "draft" : "published", ["published", "draft"])}
            ${textareaField("Entries — one per line: slug or @handle", "membersText", (f.members || []).join("\n"), { full: true })}
          </div>
          <p class="field-hint" id="indexFolderMatch"></p>
          <input type="search" id="indexFolderFind" placeholder="Search entries to add…" style="width:100%;margin:8px 0" />
          <div id="indexFolderPick" style="max-height:220px;overflow:auto;border:1px solid var(--border,#ccc)"></div>
        </section>
      </form>
    </div>
    <div class="modal-foot">
      ${editing ? `<button type="button" class="btn btn--danger" id="deleteIndexFolderBtn">Delete</button>` : ""}
      <button type="button" class="btn" id="cancelIndexFolderBtn">Cancel</button>
      <button type="button" class="btn btn--primary" id="saveIndexFolderBtn">Save Folder</button>
    </div>`;
  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";

  const area = document.getElementById("membersText");
  const match = document.getElementById("indexFolderMatch");
  const refreshMatch = () => {
    const lines = linesToArray(area.value);
    const picks = indexFolderMembers({ members: lines }, entries);
    const date = indexFolderDate(picks);
    match.textContent = `${picks.length} of ${lines.length} found${date ? `, sits at ${date}` : ""}.`;
  };
  const drawPicker = () => {
    const needle = document.getElementById("indexFolderFind").value.trim().toLowerCase();
    const chosen = new Set(indexFolderMembers({ members: linesToArray(area.value) }, entries).map(e => e.id));
    document.getElementById("indexFolderPick").innerHTML = entries
      .filter(e => !needle || `${e.slug} ${e.instagram || ""} ${e.framing || ""}`.toLowerCase().includes(needle))
      .slice(0, 80).map(e => `
        <button type="button" data-pick="${escapeHTML(e.slug)}" style="display:flex;gap:8px;width:100%;padding:8px 10px;border:0;border-bottom:1px solid #ddd;background:${chosen.has(e.id) ? "#e8ecff" : "#fff"};color:#15151A;font:inherit;font-size:13px;text-align:left;cursor:pointer;align-items:center">
          ${(e.coverImage || (e.images || [])[0]) ? `<img src="${escapeHTML(e.coverImage || e.images[0])}" alt="" loading="lazy" style="width:44px;height:55px;object-fit:cover;flex:none;background:#f2f1ed">` : `<span style="width:44px;height:55px;flex:none;background:#f2f1ed"></span>`}
          <b style="color:#15151A;white-space:nowrap">${chosen.has(e.id) ? "✓ " : ""}@${escapeHTML(e.instagram || e.slug)}</b><span style="color:#4A4A47">${escapeHTML(e.framing || "")}</span><small style="margin-left:auto;color:#6b6b73;white-space:nowrap">${escapeHTML(e.date || "")}</small>
        </button>`).join("") || `<p style="padding:8px;color:#15151A;background:#fff;margin:0">Nothing matches.</p>`;
  };
  area.addEventListener("input", () => { refreshMatch(); drawPicker(); });
  document.getElementById("indexFolderFind").addEventListener("input", drawPicker);
  document.getElementById("indexFolderPick").addEventListener("click", e => {
    const b = e.target.closest("[data-pick]");
    if (!b) return;
    const lines = linesToArray(area.value);
    const at = lines.indexOf(b.dataset.pick);
    if (at >= 0) lines.splice(at, 1); else lines.push(b.dataset.pick);
    area.value = lines.join("\n");
    refreshMatch(); drawPicker();
  });
  refreshMatch(); drawPicker();

  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("cancelIndexFolderBtn").addEventListener("click", closeModal);
  document.getElementById("saveIndexFolderBtn").addEventListener("click", () => saveIndexFolder(folderId));
  const del = document.getElementById("deleteIndexFolderBtn");
  if (del) del.addEventListener("click", async () => {
    if (!confirm("Delete this folder? The entries inside stay in the Index.")) return;
    try { await window.PodaDB.deleteStudy(folderId); studyState.folders = studyState.folders.filter(x => x.id !== folderId); }
    catch (e) { alert("Could not delete the folder."); return; }
    closeModal(); redrawIndexView();
  });
}

async function saveIndexFolder(existingId) {
  const base = existingId
    ? structuredClone(studyState.folders.find(x => x.id === existingId))
    : { kind: "folder" };
  const f = readSimpleForm("indexFolderForm", base);
  const errorBox = document.getElementById("indexFolderError");
  f.kind = "folder";
  f.members = linesToArray(f.membersText); delete f.membersText;
  if (!String(f.title || "").trim()) { errorBox.textContent = "Folder name is required."; errorBox.hidden = false; return; }
  if (!indexFolderMembers(f).length) { errorBox.textContent = "None of those entries were found in the Index."; errorBox.hidden = false; return; }
  if (!f.id) f.id = genId("folder");
  try { await window.PodaDB.upsertStudy(f); }
  catch (e) { alert("Could not save the folder."); return; }
  const idx = studyState.folders.findIndex(x => x.id === f.id);
  if (idx >= 0) studyState.folders[idx] = f; else studyState.folders.unshift(f);
  closeModal(); redrawIndexView();
}

/* ============================================================
   View: Suppliers
   Real relational rows (see marketplace-db.js / MARKETPLACE_SETUP.md),
   not the { id, data } jsonb pattern the rest of this file uses — RLS on
   the suppliers table itself blocks a supplier from ever writing their
   own commission rate or status, regardless of what this UI sends.
   ============================================================ */
function formatBps(bps) {
  return `${(Number(bps || 0) / 100).toFixed(bps % 100 ? 1 : 0)}%`;
}

function renderSuppliers() {
  if (!window.PodaMarketplace) {
    adminMain.innerHTML = `<p class="admin-empty">marketplace-db.js isn't loaded.</p>`;
    return;
  }

  const rows = supplierState.suppliers.map(s => `
    <tr data-supplier-edit="${escapeHTML(s.id)}">
      <td class="cell-strong">${escapeHTML(s.name)}</td>
      <td><span class="badge">${escapeHTML(s.type)}</span></td>
      <td class="cell-mono">${formatBps(s.commission_bps)}</td>
      <td><span class="badge">${escapeHTML(s.status)}</span></td>
      <td>${escapeHTML(s.contact_email || "—")}${s.instagram
        ? `<br /><a data-no-edit href="https://instagram.com/${encodeURIComponent(s.instagram)}" target="_blank" rel="noopener noreferrer">@${escapeHTML(s.instagram)}</a>`
        : ""}</td>
      <td>
        <button type="button" class="btn" data-no-edit data-supplier-invite="${escapeHTML(s.id)}">
          + Invite
        </button>
      </td>
    </tr>
  `).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Supply</span>
      <span class="section-bar__title">Suppliers</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-supplier>+ New Supplier</button>
    </div>
    ${supplierState.suppliers.length === 0
      ? `<p class="admin-empty">No suppliers yet. Your own inventory should be the first one — a "poda" supplier at 0%.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th>Name</th><th>Type</th><th>Rate</th><th>Status</th><th>Contact</th><th></th></tr></thead>
          <tbody>${rows}</tbody></table></div>`}
    <p class="admin-empty" id="inviteLinkBox" style="margin-top:14px;"></p>
  `;
}

/* ============================================================
   View: Applications (Sell with poda)
   Rows and photos are private: the table and the `applications`
   bucket only answer to the admin session. Photos are shown through
   one-hour signed links.
   ============================================================ */
let applicationsFilter = "new";   // new | accepted | declined | all

async function renderApplications() {
  const M = window.PodaMarketplace;
  if (!M || !M.getApplications) {
    adminMain.innerHTML = `<p class="admin-empty">marketplace-db.js isn't loaded.</p>`;
    return;
  }
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;

  let apps;
  try {
    apps = await M.getApplications();
  } catch (e) {
    const missing = /seller_applications|relation|schema cache/i.test((e && e.message) || "");
    adminMain.innerHTML = `<p class="admin-empty">${missing
      ? "Applications aren't set up yet. Run SELLER_APPLICATIONS_APPLY.sql in the Supabase SQL editor."
      : "Could not load applications."}</p>`;
    return;
  }

  // Anything that is not accepted or declined is still waiting on a decision.
  const bucket = a => (a.status === "accepted" || a.status === "declined") ? a.status : "new";
  const TYPE_LABEL = { closet: "Personal closet", store: "Store / vintage seller", brand: "Brand" };

  // One signed-link request covers every photo on the page.
  const allPaths = apps.flatMap(a => a.photo_paths || []);
  const urlByPath = new Map();
  try {
    const urls = await M.getApplicationPhotoUrls(allPaths);
    allPaths.forEach((p, i) => urlByPath.set(p, urls[i]));
  } catch (e) { /* cards still show, without photos */ }

  const card = a => {
    const b = bucket(a);
    const ig = a.instagram
      ? `<a href="https://instagram.com/${encodeURIComponent(a.instagram.replace(/^@/, ""))}" target="_blank" rel="noopener">${escapeHTML(a.instagram)}</a>`
      : "";
    const photos = (a.photo_paths || []).map((p, i) => {
      const u = urlByPath.get(p);
      return u ? `<a href="${escapeHTML(u)}" target="_blank" rel="noopener"><img src="${escapeHTML(u)}" alt="${escapeHTML(a.name)} photo ${i + 1}" loading="lazy" /></a>` : "";
    }).join("");
    const decided = b !== "new";
    return `
      <article class="app-card app-card--${b}" data-app="${escapeHTML(a.id)}">
        <div class="app-card__head">
          <h3 class="app-card__name">${escapeHTML(a.name)}</h3>
          <span class="badge">${decided ? escapeHTML(b) : escapeHTML(TYPE_LABEL[a.seller_type] || "application")}</span>
        </div>
        ${decided && a.seller_type ? `<p class="app-card__meta">${escapeHTML(TYPE_LABEL[a.seller_type] || a.seller_type)}</p>` : ""}
        <p class="app-card__meta">
          <a href="mailto:${escapeHTML(a.email)}">${escapeHTML(a.email)}</a>${ig ? ` · ${ig}` : ""} · ${escapeHTML(new Date(a.created_at).toLocaleDateString())}
        </p>
        ${a.offering ? `<p class="app-card__offering">${escapeHTML(a.offering)}</p>` : ""}
        <div class="app-card__photos">${photos || `<span class="admin-empty">No photos.</span>`}</div>
        ${decided ? (a.notified_status === a.status
          ? `<p class="app-card__notice">Email sent to ${escapeHTML(a.email)}</p>`
          : `<p class="app-card__notice app-card__notice--warn">Email not sent yet <button type="button" class="pb-link" data-app-email>Send now</button></p>`) : ""}
        <div class="app-card__actions">
          ${decided
            ? `<button type="button" class="btn" data-app-status="new">Undo</button>`
            : `<button type="button" class="btn btn--primary" data-app-status="accepted">Accept</button>
               <button type="button" class="btn app-decline" data-app-status="declined">Decline</button>`}
          <button type="button" class="btn app-delete" data-app-delete>Delete</button>
        </div>
      </article>`;
  };

  const counts = () => ({
    new: apps.filter(a => bucket(a) === "new").length,
    accepted: apps.filter(a => bucket(a) === "accepted").length,
    declined: apps.filter(a => bucket(a) === "declined").length,
    all: apps.length
  });

  function draw() {
    const c = counts();
    const shown = apps
      .filter(a => applicationsFilter === "all" || bucket(a) === applicationsFilter)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const tab = (key, label) =>
      `<button type="button" class="app-filter${applicationsFilter === key ? " is-active" : ""}" data-app-filter="${key}" aria-pressed="${applicationsFilter === key}"><b>${c[key]}</b> ${label}</button>`;
    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__label">Supply</span>
        <span class="section-bar__title">Applications</span>
      </div>
      <div class="app-filters" role="group" aria-label="Filter applications">
        ${tab("new", "To review")}${tab("accepted", "Accepted")}${tab("declined", "Declined")}${tab("all", "All")}
      </div>
      ${shown.length ? `<div class="app-list" id="appList">${shown.map(card).join("")}</div>`
        : `<p class="admin-empty">${apps.length ? "Nothing here." : "No applications yet."}</p>`}`;
  }
  draw();

  // One listener on the page area; draw() replaces the markup but not this.
  adminMain.onclick = async e => {
    const filter = e.target.closest("[data-app-filter]");
    if (filter) { applicationsFilter = filter.dataset.appFilter; draw(); return; }

    const el = e.target.closest("article[data-app]");
    if (!el) return;
    const app = apps.find(a => a.id === el.dataset.app);
    const statusBtn = e.target.closest("[data-app-status]");
    const delBtn = e.target.closest("[data-app-delete]");
    const emailBtn = e.target.closest("[data-app-email]");
    if (!app || (!statusBtn && !delBtn && !emailBtn)) return;

    // Sends the result email and records it on the card. Never throws:
    // a failed email leaves the decision in place with a "Send now" link.
    const sendResult = async () => {
      const r = await emailApplicationDecision(app.id);
      if (r.ok) {
        app.notified_status = app.status;
        if (app.status === "accepted" && !r.account) {
          alert(`The email to ${app.email} went out without an account link, because no unused invite exists for that address. Create one under Suppliers and send the invite from there.`);
        }
      } else alert(`Saved, but the email to ${app.email} did not send: ${r.error}`);
    };

    try {
      if (emailBtn) {
        emailBtn.disabled = true;
        await sendResult();
        draw();
      } else if (statusBtn) {
        const next = statusBtn.dataset.appStatus;
        const emails = next === "accepted" || next === "declined";
        if (next === "accepted") {
          // Accepting creates the account: the supplier (or reuses theirs), then
          // an invite for their email. Only then is the decision saved and the
          // email sent, so the email always has the link to lead them in.
          const choice = await askAcceptApplicant(app);
          if (!choice) return;
          el.querySelectorAll("button").forEach(b => { b.disabled = true; });
          let supplierId = choice.supplierId;
          if (!supplierId) {
            const created = await M.createSupplier({
              name: choice.name,
              type: choice.type,
              commissionBps: choice.bps,
              contactEmail: app.email,
              notes: `From the Sell with poda application of ${new Date(app.created_at).toLocaleDateString()}.`
            });
            supplierId = created.id;
          }
          await M.createSupplierInvite(supplierId, app.email);
        } else {
          if (emails && !confirm(`Decline ${app.name} and email ${app.email}?`)) return;
          el.querySelectorAll("button").forEach(b => { b.disabled = true; });
        }
        await M.setApplicationStatus(app.id, next);
        app.status = next;   // update in place: no reload, the list just redraws
        if (emails) await sendResult();
        draw();
      } else {
        if (!confirm(`Delete ${app.name}'s application and photos? This cannot be undone.`)) return;
        el.querySelectorAll("button").forEach(b => { b.disabled = true; });
        await M.deleteApplication(app);
        apps.splice(apps.indexOf(app), 1);
        draw();
      }
    } catch (err) {
      alert(err && err.message ? err.message : "That didn't work.");
      draw();
    }
  };
}

/* ============================================================
   View: Orders (Supply > Orders)
   Every sale made through Stripe checkout. The money is frozen on the order
   when the buyer clicks Buy: the price, poda's commission and the seller's
   share. Here the admin sees who to ship to, marks an order shipped, marks
   the seller paid (poda pays sellers by hand), and records a refund when a
   payment arrived for a piece that was already gone.
   ============================================================ */
let ordersFilter = "action";   // action | paid | checkout

async function renderOrders() {
  const M = window.PodaMarketplace;
  if (!M || !M.getOrders) {
    adminMain.innerHTML = `<p class="admin-empty">marketplace-db.js isn't loaded.</p>`;
    return;
  }
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;

  let orders;
  try {
    orders = await M.getOrders();
  } catch (e) {
    const missing = /orders|relation|schema cache/i.test((e && e.message) || "");
    adminMain.innerHTML = `<p class="admin-empty">${missing
      ? "Orders aren't set up yet. Run migrations/20261111_checkout.sql in the Supabase SQL editor."
      : "Could not load orders."}</p>`;
    return;
  }

  const money = (cents, currency) =>
    new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format((cents || 0) / 100);
  const inCheckout = o => o.status === "pending" && Date.parse(o.hold_expires_at) > Date.now();
  const needsAction = o => o.status === "paid" && (o.conflict || !o.shipped_at || o.payout_status === "unpaid");
  const matches = {
    action: needsAction,
    paid: o => o.status === "paid" || o.status === "refunded",
    checkout: inCheckout
  };
  const statusLabel = o =>
    o.status === "paid" ? "Paid"
      : o.status === "refunded" ? "Refunded"
      : o.status === "pending" ? (inCheckout(o) ? "In checkout" : "Abandoned")
      : "Expired";
  const addressText = a => {
    if (!a) return "";
    const region = [a.state, a.postal_code].filter(Boolean).join(" ");
    return [a.line1, a.line2, [a.city, region].filter(Boolean).join(", "), a.country].filter(Boolean).join(", ");
  };

  const card = o => {
    const sellerLine = o.payout_status === "none"
      ? "poda's own piece, no seller share"
      : `Seller share ${money(o.seller_payout_cents, o.currency)} · poda keeps ${money(o.commission_cents, o.currency)}`;
    const seller = (o.suppliers && o.suppliers.name) || "Unknown seller";
    const paid = o.status === "paid";
    // A payment that arrived for a piece already gone is refunded, never
    // shipped or paid out, so it offers no other actions.
    const normal = paid && !o.conflict;
    const buyer = [o.buyer_name, o.buyer_email].filter(Boolean).join(" · ");
    const addr = addressText(o.shipping_address);
    // Tax is whatever the total holds beyond the price and shipping.
    const taxCents = paid && o.amount_total_cents ? o.amount_total_cents - o.price_cents - (o.shipping_cents || 0) : 0;
    const shipForm = `
      <details class="order-ship">
        <summary class="btn btn--primary">Mark shipped…</summary>
        <div class="order-ship__form">
          <label>Carrier
            <select data-order-carrier>
              <option value="">Choose a carrier</option>
              ${["USPS", "UPS", "FedEx", "DHL", "Other"].map(c => `<option value="${c}">${c}</option>`).join("")}
            </select>
          </label>
          <label>Tracking number
            <input type="text" data-order-tracking maxlength="60" autocomplete="off" placeholder="Optional" />
          </label>
          <div class="order-ship__buttons">
            <button type="button" class="btn btn--primary" data-order-act="ship-email"${o.buyer_email ? "" : " disabled"}>Mark shipped and email buyer</button>
            <button type="button" class="btn" data-order-act="ship">Mark shipped, no email</button>
          </div>
          ${o.buyer_email ? "" : `<p class="app-card__meta">This order has no buyer email.</p>`}
        </div>
      </details>`;
    const shippedLine = o.shipped_at
      ? `<p class="app-card__meta">Shipped ${escapeHTML(new Date(o.shipped_at).toLocaleDateString())}${o.carrier ? ` · ${escapeHTML(o.carrier)}` : ""}${o.tracking_number ? ` ${escapeHTML(o.tracking_number)}` : ""}${o.shipped_email_sent_at ? " · buyer emailed" : " · buyer not emailed"}${o.delivered_at ? ` · Delivered ${escapeHTML(new Date(o.delivered_at).toLocaleDateString())}` : ""}</p>`
      : "";
    return `
      <article class="app-card${o.conflict && paid ? " app-card--declined" : ""}" data-order="${escapeHTML(o.id)}">
        <div class="app-card__head">
          <h3 class="app-card__name">${escapeHTML([o.brand, o.title].filter(Boolean).join(" — "))}</h3>
          <span class="badge">${escapeHTML(statusLabel(o))}</span>
        </div>
        ${o.conflict && paid ? `<p class="app-card__notice app-card__notice--warn">Refund needed. This payment arrived after the hold ran out and the piece was already sold. Refund the buyer in Stripe, then mark it refunded here.</p>` : ""}
        <p class="app-card__meta">
          ${money(o.price_cents, o.currency)}${paid ? ` + ${money(o.shipping_cents, o.currency)} shipping` : ""}${taxCents > 0 ? ` + ${money(taxCents, o.currency)} tax` : ""} · ${escapeHTML(seller)} · ${escapeHTML(new Date(o.paid_at || o.created_at).toLocaleString())}
        </p>
        <p class="app-card__meta">${escapeHTML(sellerLine)}</p>
        ${paid ? `<p class="app-card__offering">${buyer ? escapeHTML(buyer) : "No buyer details"}<br>${addr ? escapeHTML(addr) : "No address collected"}</p>` : ""}
        ${normal ? shippedLine : ""}
        ${paid || o.status === "refunded" ? `
        <div class="app-card__actions">
          ${normal ? (o.shipped_at
            ? `${o.delivered_at
                 ? `<button type="button" class="btn" data-order-act="undeliver">Undo delivered</button>`
                 : `<button type="button" class="btn btn--primary" data-order-act="deliver">Mark delivered</button>
                    <button type="button" class="btn" data-order-act="unship">Undo shipped</button>`}
               ${o.buyer_email ? `<button type="button" class="btn" data-order-act="resend">Email buyer again</button>` : ""}`
            : shipForm) : ""}
          ${normal && o.payout_status === "unpaid" ? `<button type="button" class="btn btn--primary" data-order-act="pay">Mark seller paid</button>` : ""}
          ${normal && o.payout_status === "paid" ? `<button type="button" class="btn" data-order-act="unpay">Seller paid · Undo</button>` : ""}
          ${paid ? `<button type="button" class="btn app-decline" data-order-act="refund-stripe">Refund buyer in Stripe</button>` : ""}
          ${normal ? `<button type="button" class="btn app-decline" data-order-act="refund-paid">Record refund made elsewhere</button>` : ""}
          ${paid && o.conflict ? `<button type="button" class="btn app-decline" data-order-act="refund">Mark refunded</button>` : ""}
        </div>` : ""}
        ${inCheckout(o) ? `
        <p class="app-card__meta">Held until ${escapeHTML(new Date(o.hold_expires_at).toLocaleTimeString())}. The hold frees itself then.</p>
        <div class="app-card__actions">
          <button type="button" class="btn app-decline" data-order-act="release">Release hold now</button>
        </div>` : ""}
      </article>`;
  };

  const counts = () => ({
    action: orders.filter(matches.action).length,
    paid: orders.filter(matches.paid).length,
    checkout: orders.filter(matches.checkout).length
  });

  function draw() {
    const c = counts();
    const shown = orders.filter(matches[ordersFilter]);
    const tab = (key, label) =>
      `<button type="button" class="app-filter${ordersFilter === key ? " is-active" : ""}" data-order-filter="${key}" aria-pressed="${ordersFilter === key}"><b>${c[key]}</b> ${label}</button>`;
    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__label">Supply</span>
        <span class="section-bar__title">Orders</span>
      </div>
      <div class="app-filters" role="group" aria-label="Filter orders">
        ${tab("action", "Needs action")}${tab("paid", "All sales")}${tab("checkout", "In checkout")}
      </div>
      ${shown.length ? `<div class="app-list">${shown.map(card).join("")}</div>`
        : `<p class="admin-empty">${orders.length ? "Nothing here." : "No orders yet."}</p>`}`;
  }
  draw();

  // One listener on the page area; draw() replaces the markup but not this.
  adminMain.onclick = async e => {
    const filter = e.target.closest("[data-order-filter]");
    if (filter) { ordersFilter = filter.dataset.orderFilter; draw(); return; }

    const btn = e.target.closest("[data-order-act]");
    const el = btn && btn.closest("article[data-order]");
    const order = el && orders.find(o => o.id === el.dataset.order);
    if (!btn || !order) return;

    const act = btn.dataset.orderAct;
    const now = new Date().toISOString();

    // Carrier and tracking as typed on this card. A tracking number with no
    // carrier is filed under Other, as the server does.
    const typedTracking = ((el.querySelector("[data-order-tracking]") || {}).value || "").trim();
    const typedCarrier = ((el.querySelector("[data-order-carrier]") || {}).value || "") || (typedTracking ? "Other" : "");

    // Mark shipped and email the buyer. The Worker sends the email and saves
    // the order, so nothing is marked shipped if the email fails.
    if (act === "ship-email" || act === "resend") {
      const carrier = act === "resend" ? (order.carrier || "") : typedCarrier;
      const tracking = act === "resend" ? (order.tracking_number || "") : typedTracking;
      el.querySelectorAll("button").forEach(b => { b.disabled = true; });
      const result = await emailOrderShipped(order.id, carrier, tracking);
      if (result.ok) {
        Object.assign(order, {
          shipped_at: result.shipped_at || order.shipped_at || now,
          carrier: carrier || null,
          tracking_number: tracking || null,
          shipped_email_sent_at: now
        });
      } else {
        alert(result.error);
      }
      draw();
      return;
    }

    // Refund the buyer through Stripe, then mark the order. The Worker does
    // both, so a failed refund leaves the order untouched.
    if (act === "refund-stripe") {
      const total = money(order.amount_total_cents || (order.price_cents + (order.shipping_cents || 0)), order.currency);
      const owedBack = order.payout_status === "paid"
        ? `\n\nThe seller has already been paid ${money(order.seller_payout_cents, order.currency)} for this order, so you will need to recover that from them. It will show under Payouts as money to recover.`
        : "";
      if (!confirm(`Refund ${total} to ${order.buyer_email || "the buyer"} in Stripe?\n\nThe whole payment goes back to their card, including shipping and any tax. Stripe keeps its processing fee. This cannot be undone.${owedBack}`)) return;
      el.querySelectorAll("button").forEach(b => { b.disabled = true; });
      const result = await refundOrderInStripe(order.id);
      if (result.ok) {
        Object.assign(order, { status: "refunded", refunded_at: result.refunded_at || now });
        // Say plainly whether the buyer was told, since the refund is done either way.
        if (result.buyer_email === "no_email") alert("Refunded. This order has no buyer email, so the buyer was not emailed. Write to them yourself.");
        else if (result.buyer_email === "failed") alert("Refunded, but the email to the buyer did not send. Write to them yourself.");
      } else {
        alert(result.error);
      }
      draw();
      return;
    }

    const patches = {
      // The new tracking columns are only written when something was typed,
      // so marking shipped works even before the tracking migration is run.
      ship: { shipped_at: now, ...(typedCarrier || typedTracking ? { carrier: typedCarrier || null, tracking_number: typedTracking || null } : {}) },
      unship: { shipped_at: null },
      release: { status: "expired" },
      deliver: { delivered_at: now },
      undeliver: { delivered_at: null },
      pay: { payout_status: "paid", payout_paid_at: now },
      unpay: { payout_status: "unpaid", payout_paid_at: null },
      refund: { status: "refunded", refunded_at: now },
      "refund-paid": { status: "refunded", refunded_at: now }
    };
    const patch = patches[act];
    if (!patch) return;
    if (act === "pay" && !confirm(`Mark ${order.suppliers ? order.suppliers.name : "the seller"} paid ${money(order.seller_payout_cents, order.currency)}? Only do this after you have sent the money.`)) return;
    // Frees a piece held by a buyer who left. Only the unpaid hold is cancelled.
    if (act === "release" && !confirm("Free this piece now?\n\nOnly do this if the buyer did not pay. Check Stripe, Transactions, first. A buyer still on the payment page could pay after this, and that payment would need a refund.")) return;
    if (act === "refund" && !confirm("Mark this order refunded? Only do this after you have refunded the buyer in Stripe.")) return;
    if (act === "refund-paid") {
      const owedBack = order.payout_status === "paid"
        ? `\n\nThe seller has already been paid ${money(order.seller_payout_cents, order.currency)} for this order, so you will need to recover that from them. It will show under Payouts as money to recover.`
        : "";
      if (!confirm(`Record this order as refunded? Only do this after you have refunded the buyer in Stripe. It stops counting as a sale.${owedBack}`)) return;
    }

    el.querySelectorAll("button").forEach(b => { b.disabled = true; });
    try {
      Object.assign(order, await M.updateOrder(order.id, patch));
    } catch (err) {
      alert(err && err.message ? err.message : "That didn't work.");
    }
    draw();
  };
}

/* ============================================================
   View: Payouts (Supply > Payouts)
   The money in one place: what came in for a period, what poda keeps, and
   what each seller is owed. Every figure comes from finance.js, which holds
   the rules. Recording a payout is one step in the database (create_payout),
   so a batch is paid in full or not at all, and a mistake can be voided.
   poda still sends the money by hand; this records that it was sent.
   ============================================================ */
// Days after an order is delivered before its seller counts as ready to pay.
// Delivery is recorded with Mark delivered in Orders. Change it with the
// not-as-described window in policies.html.
const PAYOUT_HOLD_DAYS = 3;
const PAYOUT_METHODS = ["Zelle", "Venmo", "PayPal", "Bank transfer", "Cash", "Check", "Other"];
let payoutsRange = "month";        // month | lastMonth | last30 | all
let payoutsOpenSeller = null;      // the seller whose Pay out panel is open

function downloadCsv(filename, text) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function renderPayouts() {
  const M = window.PodaMarketplace;
  const F = window.PodaFinance;
  if (!M || !M.getPayouts || !F) {
    adminMain.innerHTML = `<p class="admin-empty">The payouts code isn't loaded.</p>`;
    return;
  }
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;

  let orders = [];
  let payouts = [];
  const load = async () => { [orders, payouts] = await Promise.all([M.getOrders(), M.getPayouts()]); };
  try {
    await load();
  } catch (e) {
    const missing = /payouts|orders|relation|schema cache/i.test((e && e.message) || "");
    adminMain.innerHTML = `<p class="admin-empty">${missing
      ? "Payouts aren't set up yet. Run migrations/20261111_checkout.sql and then migrations/20261113_payouts.sql in the Supabase SQL editor."
      : "Could not load payouts."}</p>`;
    return;
  }

  const money = cents => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format((cents || 0) / 100);
  const dateOf = iso => (iso ? new Date(iso).toLocaleDateString() : "");
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const nameOf = id => {
    const hit = orders.find(o => o.supplier_id === id && o.suppliers && o.suppliers.name);
    return hit ? hit.suppliers.name : "Seller";
  };

  const card = (label, value, sub, cls) => `
    <div class="fin-card${cls ? ` ${cls}` : ""}">
      <div class="fin-card__label">${escapeHTML(label)}</div>
      <div class="fin-card__value">${escapeHTML(value)}</div>
      ${sub ? `<div class="fin-card__sub">${escapeHTML(sub)}</div>` : ""}
    </div>`;

  // The Pay out panel for one seller: their unpaid orders as checkboxes. Only
  // the ones that are ready start checked.
  function payPanel(r, now) {
    const rows = r.ready.orders.concat(r.window.orders, r.notShipped.orders);
    const items = rows.map(o => {
      const st = F.payoutState(o, PAYOUT_HOLD_DAYS, now);
      const ready = st.state === "ready";
      const label = ready ? "Ready" : st.state === "window" ? `In window until ${dateOf(new Date(st.eligibleAt).toISOString())}` : "Not delivered";
      return `
        <label class="fin-pay__row">
          <input type="checkbox" data-pay-order="${escapeHTML(o.id)}" data-cents="${Number(o.seller_payout_cents) || 0}" data-ready="${ready ? 1 : 0}"${ready ? " checked" : ""} />
          <span class="fin-pay__piece">${escapeHTML([o.brand, o.title].filter(Boolean).join(" — ") || "Untitled")}</span>
          <em class="${ready ? "" : "fin-pay__wait"}">${escapeHTML(label)}</em>
          <b>${money(o.seller_payout_cents)}</b>
        </label>`;
    }).join("");
    return `
      <div class="fin-pay" data-pay-panel="${escapeHTML(r.supplierId)}">
        <p class="fin-pay__intro">Send ${escapeHTML(r.name)} the money first, then record it here. Only the checked orders are included.</p>
        <div class="fin-pay__list">${items}</div>
        <div class="fin-pay__form">
          <label>Method
            <select data-pay-method>${PAYOUT_METHODS.map(m => `<option>${m}</option>`).join("")}</select>
          </label>
          <label>Reference
            <input type="text" data-pay-reference maxlength="120" autocomplete="off" placeholder="For example a Zelle confirmation" />
          </label>
          <label>Note
            <input type="text" data-pay-note maxlength="300" autocomplete="off" placeholder="Optional" />
          </label>
        </div>
        <p class="fin-pay__warn" data-pay-warn hidden></p>
        <button type="button" class="btn btn--primary" data-pay-submit>Record payout of <span data-pay-total>${money(0)}</span></button>
      </div>`;
  }

  // Keeps the total, the warning and the button in step with the ticks.
  function refreshPayPanel() {
    const panel = adminMain.querySelector("[data-pay-panel]");
    if (!panel) return;
    const boxes = Array.from(panel.querySelectorAll("[data-pay-order]")).filter(b => b.checked);
    const total = boxes.reduce((sum, b) => sum + (Number(b.dataset.cents) || 0), 0);
    const early = boxes.filter(b => b.dataset.ready !== "1").length;
    panel.querySelector("[data-pay-total]").textContent = money(total);
    panel.querySelector("[data-pay-submit]").disabled = boxes.length === 0 || total <= 0;
    const warn = panel.querySelector("[data-pay-warn]");
    warn.hidden = early === 0;
    warn.textContent = early
      ? `${plural(early, "checked order")} ${early === 1 ? "is" : "are"} still in the return window or not shipped. Paying early means you cannot easily get the money back if it is refunded.`
      : "";
  }

  function draw() {
    const now = Date.now();
    const range = F.rangeFor(payoutsRange, now);
    const sum = F.summarize(orders, range);
    const list = F.balances(orders, { holdDays: PAYOUT_HOLD_DAYS, now });
    const owed = F.totalsOwed(list);
    const period = payoutsRange === "all"
      ? "All time"
      : `${dateOf(new Date(range.from).toISOString())} to ${dateOf(new Date(range.to - 1).toISOString())}`;

    const chip = (key, label) =>
      `<button type="button" class="app-filter${payoutsRange === key ? " is-active" : ""}" data-pay-range="${key}" aria-pressed="${payoutsRange === key}">${label}</button>`;

    const sellerRow = r => {
      const open = payoutsOpenSeller === r.supplierId;
      const unpaid = r.ready.cents + r.window.cents + r.notShipped.cents;
      return `
        <tr>
          <td class="cell-strong">${escapeHTML(r.name)}</td>
          <td>${r.sales}</td>
          <td>${money(r.ready.cents)}</td>
          <td>${money(r.window.cents)}</td>
          <td>${money(r.notShipped.cents)}</td>
          <td>${money(r.paid)}</td>
          <td>${r.clawback.cents ? `<span class="fin-warn">${money(r.clawback.cents)}</span>` : "—"}</td>
          <td>${unpaid > 0 ? `<button type="button" class="btn${r.ready.cents ? " btn--primary" : ""}" data-pay-open="${escapeHTML(r.supplierId)}">${open ? "Close" : "Pay out…"}</button>` : ""}</td>
        </tr>
        ${open ? `<tr><td colspan="8">${payPanel(r, now)}</td></tr>` : ""}`;
    };

    const historyRow = p => `
      <tr class="${p.voided_at ? "fin-voided" : ""}">
        <td>${escapeHTML(dateOf(p.paid_at))}</td>
        <td class="cell-strong">${escapeHTML(nameOf(p.supplier_id))}</td>
        <td>${money(p.amount_cents)}</td>
        <td>${escapeHTML(p.method || "")}</td>
        <td>${escapeHTML(p.reference || "")}</td>
        <td>${orders.filter(o => o.payout_id === p.id).length}</td>
        <td>${escapeHTML(p.note || "")}</td>
        <td>${p.voided_at ? `Voided ${escapeHTML(dateOf(p.voided_at))}` : `<button type="button" class="btn" data-pay-void="${escapeHTML(p.id)}">Void</button>`}</td>
      </tr>`;

    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__label">Supply</span>
        <span class="section-bar__title">Payouts</span>
      </div>
      ${orders.length >= 5000 ? `<p class="app-card__notice app-card__notice--warn">Only the latest 5,000 orders are loaded, so these totals may be incomplete.</p>` : ""}

      <div class="app-filters" role="group" aria-label="Period">
        ${chip("month", "This month")}${chip("lastMonth", "Last month")}${chip("last30", "Last 30 days")}${chip("all", "All time")}
      </div>
      <h3 class="fin-h">Sales <span>${escapeHTML(period)}</span></h3>
      <div class="fin-grid">
        ${card("Gross sales", money(sum.gross), plural(sum.sales, "sale"))}
        ${card("Shipping collected", money(sum.shipping))}
        ${card("Tax collected", money(sum.tax), "Passed on, not poda's revenue")}
        ${card("poda keeps", money(sum.kept), "Commission, plus poda's own pieces")}
        ${card("Stripe fees", money(sum.fees), `Recorded on ${sum.feesRecorded} of ${sum.sales} sales`, sum.feesRecorded < sum.sales ? "fin-card--warn" : "")}
        ${card("Net to poda", money(sum.net), "Kept + shipping − Stripe fees", "fin-card--net")}
      </div>

      <h3 class="fin-h">Owed to sellers <span>right now</span></h3>
      <div class="fin-grid">
        ${card("Ready to pay", money(owed.ready), `Delivered over ${PAYOUT_HOLD_DAYS} days ago`, owed.ready > 0 ? "fin-card--net" : "")}
        ${card("In the return window", money(owed.window), "Delivered, still waiting it out")}
        ${card("Not delivered yet", money(owed.notShipped), "Mark delivered in Orders")}
        ${card("Paid out", money(sum.paidOut), period)}
        ${owed.clawback > 0 ? card("To recover from sellers", money(owed.clawback), "Refunded after the seller was paid", "fin-card--warn") : ""}
        ${sum.refundedCount ? card("Refunds", money(sum.refundedCents), `${plural(sum.refundedCount, "order")} in ${period.toLowerCase()}`) : ""}
        ${sum.awaitingRefund ? card("Waiting for a refund", String(sum.awaitingRefund), "Open Orders, Needs action", "fin-card--warn") : ""}
      </div>

      <h3 class="fin-h">By seller</h3>
      ${list.length ? `
      <div class="table-wrap"><table class="admin-table">
        <thead><tr><th>Seller</th><th>Sales</th><th>Ready</th><th>In window</th><th>Not delivered</th><th>Paid out</th><th>To recover</th><th></th></tr></thead>
        <tbody>${list.map(sellerRow).join("")}</tbody>
      </table></div>` : `<p class="admin-empty">No seller sales yet.</p>`}

      <h3 class="fin-h">Payout history</h3>
      ${payouts.length ? `
      <div class="table-wrap"><table class="admin-table">
        <thead><tr><th>Date</th><th>Seller</th><th>Amount</th><th>Method</th><th>Reference</th><th>Orders</th><th>Note</th><th></th></tr></thead>
        <tbody>${payouts.map(historyRow).join("")}</tbody>
      </table></div>` : `<p class="admin-empty">No payouts recorded yet.</p>`}

      <div class="fin-actions">
        <button type="button" class="btn" data-fin-csv="sales">Download sales (CSV)</button>
        <button type="button" class="btn" data-fin-csv="payouts">Download payouts (CSV)</button>
      </div>

      <details class="fin-how">
        <summary>How these numbers are worked out</summary>
        <ul>
          <li><b>Sales</b> are paid orders that are not waiting for a refund, counted by the day they were paid.</li>
          <li><b>Gross sales</b> is the price of the pieces. Shipping and tax are collected on top.</li>
          <li><b>Tax</b> is whatever the order total holds beyond the price and shipping. It is passed on and never counted as revenue.</li>
          <li><b>poda keeps</b> the commission on a consigned piece and the whole price on its own pieces.</li>
          <li><b>Stripe fees</b> come out of poda's share. Sellers are never charged them. Sales made before fees were recorded have none, which the card shows.</li>
          <li><b>Net to poda</b> is what poda keeps, plus shipping collected, minus Stripe fees. The real cost of shipping is not tracked, so it is not taken off.</li>
          <li>A <b>refunded</b> order stops being a sale. It appears on its own line, never in the totals.</li>
          <li>A seller is <b>ready to pay</b> once their order was marked delivered and ${PAYOUT_HOLD_DAYS} days have passed with no issue raised. Until then it is <b>in the return window</b>, or <b>not delivered</b>. Check Stripe for a dispute before you pay.</li>
          <li><b>To recover</b> is money paid to a seller for an order that was refunded afterwards.</li>
        </ul>
      </details>`;
    refreshPayPanel();
  }
  draw();

  // One listener on the page area; draw() replaces the markup but not this.
  adminMain.onclick = async e => {
    const range = e.target.closest("[data-pay-range]");
    if (range) { payoutsRange = range.dataset.payRange; draw(); return; }

    const open = e.target.closest("[data-pay-open]");
    if (open) {
      payoutsOpenSeller = payoutsOpenSeller === open.dataset.payOpen ? null : open.dataset.payOpen;
      draw();
      return;
    }

    if (e.target.closest("[data-pay-order]")) { refreshPayPanel(); return; }

    const csv = e.target.closest("[data-fin-csv]");
    if (csv) {
      const now = Date.now();
      const r = F.rangeFor(payoutsRange, now);
      const stamp = new Date(now).toISOString().slice(0, 10);
      if (csv.dataset.finCsv === "sales") {
        const inPeriod = orders.filter(o => F.inRange(o.paid_at, r.from, r.to) || (o.refunded_at && F.inRange(o.refunded_at, r.from, r.to)));
        downloadCsv(`poda-sales-${payoutsRange}-${stamp}.csv`, F.salesCsv(inPeriod));
      } else {
        downloadCsv(`poda-payouts-${stamp}.csv`, F.payoutsCsv(payouts, nameOf));
      }
      return;
    }

    const submit = e.target.closest("[data-pay-submit]");
    if (submit) {
      const panel = submit.closest("[data-pay-panel]");
      const ids = Array.from(panel.querySelectorAll("[data-pay-order]")).filter(b => b.checked).map(b => b.dataset.payOrder);
      const total = Array.from(panel.querySelectorAll("[data-pay-order]")).filter(b => b.checked).reduce((s, b) => s + (Number(b.dataset.cents) || 0), 0);
      const seller = nameOf(panel.dataset.payPanel);
      if (!ids.length) return;
      if (!confirm(`Record a payout of ${money(total)} to ${seller} for ${plural(ids.length, "order")}? Only do this after you have sent the money.`)) return;
      submit.disabled = true;
      try {
        await M.createPayout(
          panel.dataset.payPanel, ids,
          panel.querySelector("[data-pay-method]").value,
          panel.querySelector("[data-pay-reference]").value,
          panel.querySelector("[data-pay-note]").value
        );
        payoutsOpenSeller = null;
      } catch (err) {
        alert(err && err.message ? err.message : "That didn't work.");
      }
      try { await load(); } catch (err) { /* keep what is on screen */ }
      draw();
      return;
    }

    const voidBtn = e.target.closest("[data-pay-void]");
    if (voidBtn) {
      const payout = payouts.find(p => p.id === voidBtn.dataset.payVoid);
      if (!payout) return;
      if (!confirm(`Void the ${money(payout.amount_cents)} payout to ${nameOf(payout.supplier_id)}? Its orders go back to unpaid. Only do this if the money was not actually sent.`)) return;
      voidBtn.disabled = true;
      try {
        await M.voidPayout(payout.id);
      } catch (err) {
        alert(err && err.message ? err.message : "That didn't work.");
      }
      try { await load(); } catch (err) { /* keep what is on screen */ }
      draw();
    }
  };
}

// Asks the Worker to email the buyer that the order shipped, and to save the
// tracking on the order. The Worker reads the buyer from the database itself.
async function refundOrderInStripe(orderId) {
  try {
    const session = await window.PodaDB.getSession();
    const res = await fetch("/api/order-refund", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session ? session.access_token : ""}`
      },
      body: JSON.stringify({ order_id: orderId })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return { ok: true, refunded_at: body.refunded_at, buyer_email: body.buyer_email };
    return { ok: false, error: body.error || `The server returned ${res.status}.` };
  } catch (e) {
    return { ok: false, error: "Could not reach the server." };
  }
}

async function emailOrderShipped(orderId, carrier, trackingNumber) {
  try {
    const session = await window.PodaDB.getSession();
    const res = await fetch("/api/order-shipped", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session ? session.access_token : ""}`
      },
      body: JSON.stringify({ order_id: orderId, carrier, tracking_number: trackingNumber })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return { ok: true, shipped_at: body.shipped_at };
    return { ok: false, error: body.error || `The email service returned ${res.status}.` };
  } catch (e) {
    return { ok: false, error: "Could not reach the email service." };
  }
}

function blankSupplier() {
  return { name: "", type: "consignor", commission_bps: SUPPLIER_DEFAULT_BPS.consignor, contact_email: "", notes: "" };
}

function buildSupplierForm(s, isNew) {
  return `
    <form id="supplierForm" novalidate>
      <p class="field-error" id="supplierFormError" hidden></p>
      <section class="form-card">
        <div class="section-bar"><span class="section-bar__title">Supplier</span></div>
        <div class="field-grid">
          ${textField("Name", "name", s.name, { full: true, placeholder: "e.g. Maya R." })}
          ${selectField("Type", "type", s.type, SUPPLIER_TYPES)}
          ${numberField("Commission to poda (bps)", "commission_bps", s.commission_bps, { placeholder: "2500 = 25%" })}
          ${isNew ? "" : selectField("Status", "status", s.status, SUPPLIER_STATUSES)}
          ${textField("Contact email", "contact_email", s.contact_email, { placeholder: "required: sale and shipping emails go here" })}
          ${textareaField("Notes", "notes", s.notes)}
        </div>
      </section>
    </form>
  `;
}

function openSupplierModal(supplierId) {
  const editing = supplierId ? supplierState.suppliers.find(x => x.id === supplierId) : null;
  const s = editing ? structuredClone(editing) : blankSupplier();

  modalContent.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">${editing ? "Edit Supplier" : "New Supplier"}</h2>
      <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
    </div>
    <div class="modal-body">${buildSupplierForm(s, !editing)}</div>
    <div class="modal-foot">
      <button type="button" class="btn" id="cancelSupplierBtn">Cancel</button>
      <button type="button" class="btn btn--primary" id="saveSupplierBtn">Save Supplier</button>
    </div>
  `;
  modalOverlay.hidden = false;
  document.body.style.overflow = "hidden";

  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("cancelSupplierBtn").addEventListener("click", closeModal);
  document.getElementById("saveSupplierBtn").addEventListener("click", () => saveSupplier(supplierId));

  // Picking a type fills in the default rate, but only for a brand-new
  // supplier — an existing one's rate was deliberately agreed/overridden.
  if (!editing) {
    document.querySelector('#supplierForm [name="type"]').addEventListener("change", event => {
      document.querySelector('#supplierForm [name="commission_bps"]').value =
        SUPPLIER_DEFAULT_BPS[event.target.value] ?? 0;
    });
  }
}

async function saveSupplier(existingId) {
  const form = document.getElementById("supplierForm");
  const errorBox = document.getElementById("supplierFormError");
  const name = form.querySelector('[name="name"]').value.trim();
  const type = form.querySelector('[name="type"]').value;
  const bps = Number(form.querySelector('[name="commission_bps"]').value);
  const contactEmail = form.querySelector('[name="contact_email"]').value.trim();
  const notes = form.querySelector('[name="notes"]').value.trim();
  const statusField = form.querySelector('[name="status"]');

  if (!name) { errorBox.textContent = "Name is required."; errorBox.hidden = false; return; }
  // Every seller needs an email: it is where sale, shipping and payout emails go.
  // poda's own pieces have no seller to notify, so that type is exempt.
  if (type !== "poda" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    errorBox.textContent = "A valid contact email is required. Sale and shipping emails go to it."; errorBox.hidden = false; return;
  }
  if (!Number.isFinite(bps) || bps < 0 || bps > 10000) {
    errorBox.textContent = "Commission must be a number between 0 and 10000 (basis points)."; errorBox.hidden = false; return;
  }

  try {
    if (existingId) {
      const patch = { name, type, commissionBps: bps, contactEmail, notes };
      if (statusField) patch.status = statusField.value;
      const updated = await window.PodaMarketplace.updateSupplier(existingId, patch);
      const idx = supplierState.suppliers.findIndex(x => x.id === existingId);
      if (idx >= 0) supplierState.suppliers[idx] = updated;
    } else {
      const created = await window.PodaMarketplace.createSupplier({ name, type, commissionBps: bps, contactEmail, notes });
      supplierState.suppliers.push(created);
    }
  } catch (e) {
    errorBox.textContent = e && e.message ? e.message : "Could not save the supplier.";
    errorBox.hidden = false;
    return;
  }

  closeModal(); renderSuppliers();
}

// Ask the worker to email the invite. The worker reads the recipient from the
// database itself; the browser only sends the token.
// Emails the applicant their accept / decline result. The Worker reads the
// recipient and decision from the database; only the id is sent.
async function emailApplicationDecision(id) {
  try {
    const session = await window.PodaDB.getSession();
    const res = await fetch("/api/application-decision", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session ? session.access_token : ""}`
      },
      body: JSON.stringify({ id })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return { ok: true, to: body.to, account: !!body.account };
    const detail = typeof body.detail === "string" ? ` (${body.detail})` : "";
    return { ok: false, error: (body.error || `The email service returned ${res.status}.`) + detail };
  } catch (e) {
    return { ok: false, error: "Could not reach the email service." };
  }
}

// Accepting an applicant also sets up their account: a supplier record and an
// invite for the email they applied with, so the acceptance email can lead
// them straight into creating their password. This dialog asks for the three
// things that matter first, above all the commission, which is stored on every
// order. If a supplier with this email already exists it is reused, so its
// agreed rate is never overwritten. Resolves with
// { supplierId } or { name, type, bps }, or null when cancelled.
const APPLICANT_TYPE_TO_SUPPLIER = { closet: "consignor", store: "boutique", brand: "brand" };

async function askAcceptApplicant(app) {
  const M = window.PodaMarketplace;
  let suppliers = [];
  try { suppliers = await M.getSuppliers(); } catch (e) { /* treated as none found */ }
  const want = String(app.email || "").trim().toLowerCase();
  const existing = suppliers.find(s => String(s.contact_email || "").trim().toLowerCase() === want);

  const type = APPLICANT_TYPE_TO_SUPPLIER[app.seller_type] || "consignor";
  const pct = bps => `${(Number(bps) / 100).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}%`;

  return new Promise(resolve => {
    const body = existing
      ? `<p class="rel-note">${escapeHTML(existing.name)} is already a supplier with this email: ${escapeHTML(existing.type)}, ${pct(existing.commission_bps)} to poda. They get a new account link at ${escapeHTML(app.email)}. Their rate stays as it is.</p>`
      : `<p class="rel-note">This sets up ${escapeHTML(app.name)}'s account and emails them the link to create their password. poda keeps the commission below on every sale, and the seller keeps the rest.</p>
         <p class="field-error" id="acceptError" hidden></p>
         <div class="field-grid">
           ${textField("Seller name", "name", app.name, { full: true })}
           ${selectField("Type", "type", type, SUPPLIER_TYPES.filter(t => t !== "poda"))}
           ${numberField("Commission to poda (bps)", "bps", SUPPLIER_DEFAULT_BPS[type], { placeholder: "2500 = 25%" })}
         </div>
         <p class="send-note-meta" id="acceptPct">${pct(SUPPLIER_DEFAULT_BPS[type])} to poda</p>`;

    modalContent.innerHTML = `
      <div class="modal-head">
        <h2 class="modal-title">Accept ${escapeHTML(app.name)}</h2>
        <button type="button" class="modal-close" id="modalClose" aria-label="Close">×</button>
      </div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot">
        <button type="button" class="btn" id="acceptCancel">Cancel</button>
        <button type="button" class="btn btn--primary" id="acceptGo">Accept and email the link</button>
      </div>`;
    modalOverlay.hidden = false;
    document.body.style.overflow = "hidden";

    const done = value => { closeModal(); resolve(value); };
    document.getElementById("modalClose").addEventListener("click", () => done(null));
    document.getElementById("acceptCancel").addEventListener("click", () => done(null));

    const typeEl = modalContent.querySelector('[name="type"]');
    const bpsEl = modalContent.querySelector('[name="bps"]');
    const pctEl = document.getElementById("acceptPct");
    const showPct = () => { if (pctEl) pctEl.textContent = `${pct(bpsEl.value || 0)} to poda`; };
    if (typeEl) typeEl.addEventListener("change", () => { bpsEl.value = SUPPLIER_DEFAULT_BPS[typeEl.value] ?? 0; showPct(); });
    if (bpsEl) bpsEl.addEventListener("input", showPct);

    document.getElementById("acceptGo").addEventListener("click", () => {
      if (existing) { done({ supplierId: existing.id }); return; }
      const name = modalContent.querySelector('[name="name"]').value.trim();
      const bps = Number(bpsEl.value);
      const err = document.getElementById("acceptError");
      const fail = message => { err.textContent = message; err.hidden = false; };
      if (!name) return fail("Enter the seller's name.");
      if (!Number.isInteger(bps) || bps < 0 || bps > 10000) return fail("Commission must be a whole number between 0 and 10000 (2500 = 25%).");
      done({ name, type: typeEl.value, bps });
    });
  });
}

async function emailInvite(token) {
  try {
    const session = await window.PodaDB.getSession();
    const res = await fetch("/api/send-invite", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session ? session.access_token : ""}`
      },
      body: JSON.stringify({ token })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return { ok: true, to: body.to };
    const detail = typeof body.detail === "string" ? ` (${body.detail})` : "";
    return { ok: false, error: (body.error || `The email service returned ${res.status}.`) + detail };
  } catch (e) {
    return { ok: false, error: "Could not reach the email service." };
  }
}

// Shows the result under the Suppliers table: whether the email went out,
// plus the link as a backup that can be copied or re-sent.
function renderInviteBox(box, { email, link, token, status }) {
  const statusHTML = status.ok
    ? `<span class="invite-link__status invite-link__status--ok">Emailed to ${escapeHTML(status.to || email)}</span>`
    : `<span class="invite-link__status invite-link__status--warn">The invite was created but the email did not send: ${escapeHTML(status.error)} Copy the link below and send it yourself.</span>`;

  box.innerHTML = `
    ${statusHTML}
    <span class="invite-link__label">Backup link for ${escapeHTML(email)}</span>
    <span class="invite-link__row">
      <input type="text" class="invite-link__input" readonly value="${escapeHTML(link)}" />
      <button type="button" class="btn" data-no-edit data-copy-invite>Copy</button>
      <button type="button" class="btn" data-no-edit data-resend-invite>Resend email</button>
    </span>`;

  const input = box.querySelector(".invite-link__input");
  input.addEventListener("focus", () => input.select());

  box.querySelector("[data-copy-invite]").addEventListener("click", async event => {
    try { await navigator.clipboard.writeText(link); event.target.textContent = "Copied"; }
    catch (e) { input.select(); }
  });

  box.querySelector("[data-resend-invite]").addEventListener("click", async event => {
    const btn = event.target;
    btn.disabled = true;
    btn.textContent = "Sending…";
    const result = await emailInvite(token);
    renderInviteBox(box, { email, link, token, status: result });
  });
}

async function createInvite(supplierId) {
  const email = prompt("Email address to invite:");
  if (!email) return;
  const box = document.getElementById("inviteLinkBox");

  let invite;
  try {
    invite = await window.PodaMarketplace.createSupplierInvite(supplierId, email.trim());
  } catch (e) {
    alert(e && e.message ? e.message : "Could not create the invite.");
    return;
  }

  // Short link when the invite has a code; the old uuid link otherwise.
  const link = invite.code
    ? `${window.location.origin}/join/${invite.code}`
    : `${window.location.origin}/seller.html?invite=${invite.token}`;
  if (box) {
    box.innerHTML = `<span class="invite-link__status">Sending the invite email…</span>`;
  }
  const status = await emailInvite(invite.token);
  if (box) renderInviteBox(box, { email: email.trim(), link, token: invite.token, status });
}

/* ============================================================
   View: Review Queue
   One decision at a time: Accept (-> live-eligible), Request changes
   (-> back to the supplier's drafts with a note), Decline (terminal
   unless they edit and resubmit — products_guard allows that).
   ============================================================ */
function dollarsAdmin(cents) {
  return cents === null || cents === undefined ? "—" : "$" + (cents / 100).toFixed(2);
}

function splitLine(priceCents, bps) {
  if (priceCents === null || priceCents === undefined) return "";
  const podaCut = Math.round(priceCents * bps / 10000);
  const supplierCut = priceCents - podaCut;
  return `poda keeps ${dollarsAdmin(podaCut)} · supplier keeps ${dollarsAdmin(supplierCut)}`;
}

let reviewQueueCache = [];

/* —— Bulk accept in the Review Queue —— */
function bulkBarHTML() {
  const sellers = new Map();
  reviewQueueCache.forEach(p => {
    const e = sellers.get(p.supplier_id) || { name: (p.suppliers || {}).name || "Unknown", n: 0 };
    e.n += 1;
    sellers.set(p.supplier_id, e);
  });
  const options = [...sellers].map(([id, e]) =>
    `<option value="${escapeHTML(id)}">${escapeHTML(e.name)}: ${e.n}</option>`).join("");
  return `
    <div class="bulk-bar">
      <label class="bulk-all"><input type="checkbox" data-bulk-all /> Select all</label>
      <select data-bulk-seller aria-label="Select all from one seller">
        <option value="">Select all from…</option>${options}
      </select>
      <span class="bulk-count" id="bulkCount">0 selected</span>
      <button type="button" class="btn btn--primary" data-bulk-accept disabled>Accept selected</button>
    </div>`;
}

function bulkBoxes() { return [...adminMain.querySelectorAll("[data-bulk-check]")]; }

function bulkUpdate() {
  const boxes = bulkBoxes();
  const n = boxes.filter(b => b.checked).length;
  const count = document.getElementById("bulkCount");
  if (count) count.textContent = `${n} selected`;
  const btn = adminMain.querySelector("[data-bulk-accept]");
  if (btn) { btn.disabled = n === 0; btn.textContent = n ? `Accept ${n} selected` : "Accept selected"; }
  const all = adminMain.querySelector("[data-bulk-all]");
  if (all) { all.checked = n > 0 && n === boxes.length; all.indeterminate = n > 0 && n < boxes.length; }
}

function bulkSetAll(on) { bulkBoxes().forEach(b => { b.checked = on; }); bulkUpdate(); }

function onBulkChange(event) {
  const sel = event.target.closest("[data-bulk-seller]");
  if (!sel || !sel.value) return;
  const ids = new Set(reviewQueueCache.filter(p => p.supplier_id === sel.value).map(p => p.id));
  bulkBoxes().forEach(b => { b.checked = ids.has(b.dataset.bulkCheck); });
  bulkUpdate();
}

async function reviewBulkAccept() {
  const ids = bulkBoxes().filter(b => b.checked).map(b => b.dataset.bulkCheck);
  if (!ids.length) return;
  if (!confirm(`Accept ${ids.length} ${ids.length === 1 ? "piece" : "pieces"}? Accepting does not publish them.`)) return;
  const btn = adminMain.querySelector("[data-bulk-accept]");
  if (btn) { btn.disabled = true; btn.textContent = "Accepting…"; }
  let failed = 0;
  for (const id of ids) {
    try { await window.PodaMarketplace.acceptProduct(id); } catch (e) { failed += 1; }
  }
  await renderReviewQueue();
  if (window.PodaPickBoard) window.PodaPickBoard.mountNeedsYou();
  if (failed) alert(`${failed} could not be accepted. They are still in the queue.`);
}

async function renderReviewQueue() {
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
  try { reviewQueueCache = await window.PodaMarketplace.getReviewQueue(); }
  catch (e) { reviewQueueCache = []; }

  if (reviewQueueCache.length === 0) {
    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__label">Supply</span>
        <span class="section-bar__title">Review Queue</span>
      </div>
      <p class="admin-empty">Nothing waiting on you right now.</p>
    `;
    return;
  }

  const cards = reviewQueueCache.map(p => {
    const supplier = p.suppliers || {};
    const bps = p.commission_bps_override ?? supplier.commission_bps ?? 0;
    const thumb = p.product_images && p.product_images[0]
      ? `<img src="${escapeHTML(window.PodaMarketplace.productImageUrl(p.product_images[0].path))}" alt="" style="width:100%;aspect-ratio:3/4;object-fit:cover;" />`
      : `<div class="image-placeholder" style="aspect-ratio:3/4;">poda</div>`;

    return `
      <article class="form-card" style="display:grid;grid-template-columns:160px 1fr;gap:16px;margin-bottom:16px;position:relative;">
        <label class="bulk-check"><input type="checkbox" data-bulk-check="${escapeHTML(p.id)}" aria-label="Select this piece" /></label>
        <div>${thumb}</div>
        <div>
          <p style="margin:0;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:var(--text-dim);">
            ${escapeHTML(supplier.name || "—")} · ${escapeHTML(supplier.type || "—")}
          </p>
          <h3 style="margin:4px 0;">${escapeHTML(p.title || "Untitled")}</h3>
          <p style="margin:0 0 4px;">${escapeHTML(p.brand || "")} ${p.condition ? "· " + escapeHTML(p.condition) : ""}</p>
          <p class="cell-mono" style="margin:0 0 8px;">${dollarsAdmin(p.price_cents)}
            ${p.proposed_price_cents !== null && p.proposed_price_cents !== undefined ? ` → proposed ${dollarsAdmin(p.proposed_price_cents)}` : ""}
          </p>
          <p style="margin:0 0 12px;font-size:12px;color:var(--text-dim);">${splitLine(p.price_cents, bps)}</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn--primary" data-accept-product="${escapeHTML(p.id)}">Accept</button>
            <button type="button" class="btn" data-request-changes="${escapeHTML(p.id)}">Request changes</button>
            <button type="button" class="btn btn--danger" data-decline-product="${escapeHTML(p.id)}">Decline</button>
          </div>
        </div>
      </article>
    `;
  }).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Supply</span>
      <span class="section-bar__title">Review Queue</span>
      <span class="badge">${reviewQueueCache.length} waiting</span>
    </div>
    ${bulkBarHTML()}
    ${cards}
  `;
}

async function reviewAccept(id) {
  try { await window.PodaMarketplace.acceptProduct(id); } catch (e) { alert(e.message || "Could not accept."); return; }
  renderReviewQueue();
}

async function reviewDecline(id) {
  const note = prompt("Reason for declining (shown to the supplier):") || "";
  try { await window.PodaMarketplace.declineProduct(id, note); } catch (e) { alert(e.message || "Could not decline."); return; }
  renderReviewQueue();
}

async function reviewRequestChanges(id) {
  const note = prompt("What needs to change? (sent back to the supplier)") || "";
  if (!note.trim()) return;
  try { await window.PodaMarketplace.requestChanges(id, note); } catch (e) { alert(e.message || "Could not send that back."); return; }
  renderReviewQueue();
}

/* ============================================================
   View: Marketplace Inventory
   Every product, every supplier — the relational-schema counterpart
   to the old Closet/Available/Selected/Live/Sold tabs. Filtering
   replaces navigating; this is one table, not five.
   ============================================================ */
let marketplaceInventoryCache = [];

async function renderMarketplaceInventory() {
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
  try { marketplaceInventoryCache = await window.PodaMarketplace.getAllProducts(); }
  catch (e) { marketplaceInventoryCache = []; }

  const rows = marketplaceInventoryCache.map(p => {
    const supplier = p.suppliers || {};
    const availability = p.state === "accepted"
      ? (p.is_hidden ? "Hidden by seller"
        : (p.is_available ? "Available" : "Unavailable (re-review)"))
      : "—";
    const thumb = p.product_images && p.product_images[0]
      ? `<img class="seller-thumb" src="${escapeHTML(window.PodaMarketplace.productImageUrl(p.product_images[0].path))}" alt="" />`
      : `<div class="seller-thumb seller-thumb--empty">No photo</div>`;
    return `
      <tr>
        <td>${thumb}</td>
        <td class="cell-strong">${escapeHTML(p.title || "Untitled")}${p.brand ? `<span class="cell-sub">${escapeHTML(p.brand)}</span>` : ""}</td>
        <td class="cell-strong">${escapeHTML(supplier.name || "—")}${supplier.type && supplier.type !== "poda" ? `<span class="cell-sub">${escapeHTML(supplier.type)}</span>` : ""}</td>
        <td><span class="badge badge--${escapeHTML(p.state)}">${escapeHTML(p.state)}</span></td>
        <td>${escapeHTML(availability)}</td>
        <td class="cell-mono">${dollarsAdmin(p.price_cents)}</td>
        <td>
          <div class="cell-actions">
            ${p.state === "accepted" && !p.is_available ? `<button type="button" class="btn" data-clear-hold="${escapeHTML(p.id)}">Clear hold</button>` : ""}
            ${p.proposed_price_cents !== null && p.proposed_price_cents !== undefined ? `<button type="button" class="btn" data-approve-price="${escapeHTML(p.id)}">Approve $${(p.proposed_price_cents / 100).toFixed(2)}</button>` : ""}
          </div>
        </td>
      </tr>
    `;
  }).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Supply</span>
      <span class="section-bar__title">Marketplace Inventory</span>
    </div>
    ${marketplaceInventoryCache.length === 0
      ? `<p class="admin-empty">No products yet.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th></th><th>Piece</th><th>Supplier</th><th>State</th><th>Availability</th><th>Price</th><th></th></tr></thead>
          <tbody>${rows}</tbody></table></div>`}
  `;
}

async function clearHold(id) {
  try { await window.PodaMarketplace.clearAvailabilityHold(id); } catch (e) { alert(e.message || "Could not clear."); return; }
  renderMarketplaceInventory();
}

async function approvePrice(id) {
  try { await window.PodaMarketplace.approveProposedPrice(id); } catch (e) { alert(e.message || "Could not approve."); return; }
  renderMarketplaceInventory();
}

/* ============================================================
   View: Edits (release-folder builder)
   Four independent states live here, deliberately not collapsed into
   one: the folder's own status (draft/scheduled/live/archived), each
   placement's product (approval lives on the product, availability
   too), and each piece of attached content's own publish flag
   (folder_updates.published; notes/studies keep their own status).
   ============================================================ */
let currentEditId = null;
const EDIT_STATUSES = ["draft", "live", "archived"];

async function renderEdits() {
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
  let edits = [];
  try { edits = await window.PodaMarketplace.getEdits(); } catch (e) { edits = []; }

  const rows = edits.map(e => `
    <tr>
      <td class="cell-mono">${escapeHTML(e.number ?? "—")}</td>
      <td class="cell-strong">${escapeHTML(e.title)}</td>
      <td><span class="badge">${escapeHTML(e.status)}</span></td>
      <td><button type="button" class="btn" data-edit-open="${escapeHTML(e.id)}">Open</button></td>
    </tr>
  `).join("");

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <span class="section-bar__label">Publish</span>
      <span class="section-bar__title">Edits</span>
      <button type="button" class="admin-newitem section-bar__action" data-new-edit>+ New Edit</button>
    </div>
    ${edits.length === 0
      ? `<p class="admin-empty">No release folders yet.</p>`
      : `<div class="table-wrap"><table class="admin-table">
          <thead><tr><th>No.</th><th>Title</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows}</tbody></table></div>`}
  `;
}

async function createNewEdit() {
  const title = prompt("Title for this release folder:");
  if (!title || !title.trim()) return;
  try {
    const created = await window.PodaMarketplace.createEdit({ title: title.trim() });
    await renderEditBuilder(created.id);
  } catch (e) { alert(e.message || "Could not create the folder."); }
}

async function renderEditBuilder(editId) {
  currentEditId = editId;
  adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;

  const [edit, placements, accepted, updates] = await Promise.all([
    window.PodaMarketplace.getEdit(editId),
    window.PodaMarketplace.getPlacements(editId),
    window.PodaMarketplace.getAcceptedProducts(),
    window.PodaMarketplace.getFolderUpdates(editId)
  ]);

  const placedIds = new Set(placements.map(p => p.product_id));
  const eligible = accepted.filter(p => !placedIds.has(p.id));

  const eligibleHTML = eligible.map(p => `
    <div class="upload-thumb" style="width:100%;aspect-ratio:auto;padding:8px;display:block;">
      <p style="margin:0 0 2px;" class="cell-strong">${escapeHTML(p.title || "Untitled")}</p>
      <p style="margin:0 0 6px;font-size:11px;color:var(--text-dim);">${escapeHTML((p.suppliers || {}).name || "—")}</p>
      <button type="button" class="btn" data-add-placement="${escapeHTML(p.id)}">+ Add to folder →</button>
    </div>
  `).join("") || `<p class="admin-empty">Nothing accepted and unplaced right now.</p>`;

  const placedHTML = placements.map(p => {
    const prod = p.products || {};
    return `
      <div class="form-card" style="margin-bottom:10px;">
        <p style="margin:0 0 4px;" class="cell-strong">${p.position + 1}. ${escapeHTML(p.editorial_title || prod.title || "Untitled")}</p>
        <p style="margin:0 0 6px;font-size:11px;color:var(--text-dim);">
          ${escapeHTML((prod.suppliers || {}).name || "—")} · supplier wrote: "${escapeHTML(prod.title || "")}"
        </p>
        <button type="button" class="btn" data-remove-placement="${escapeHTML(p.id)}">Remove from folder</button>
      </div>
    `;
  }).join("") || `<p class="admin-empty">Nothing placed yet — add from the eligible list.</p>`;

  const updatesHTML = updates.map(u => `
    <div class="form-card" style="margin-bottom:10px;">
      <p style="margin:0 0 8px;">${escapeHTML(u.body)}</p>
      <button type="button" class="btn" data-toggle-update-published="${escapeHTML(u.id)}">
        ${u.published ? "Unpublish" : "Publish"}
      </button>
      <button type="button" class="btn btn--danger" data-remove-update="${escapeHTML(u.id)}">Delete</button>
    </div>
  `).join("") || `<p class="admin-empty">No updates posted yet.</p>`;

  const publishedNotes = noteState.notes.filter(n => n.status === "published");
  const notesHTML = publishedNotes.map(n => {
    const attached = n.folderId === editId;
    return `
      <div class="form-card" style="margin-bottom:8px;">
        <p style="margin:0 0 6px;" class="cell-strong">${escapeHTML(n.title || "Untitled")}</p>
        ${attached
          ? `<button type="button" class="btn" data-detach-note="${escapeHTML(n.id)}">Detach</button>`
          : `<button type="button" class="btn" data-attach-note="${escapeHTML(n.id)}">Attach to this folder</button>`}
      </div>
    `;
  }).join("") || `<p class="admin-empty">No published notes yet.</p>`;

  const studiesHTML = studyState.studies.map(s => {
    const attached = s.relatedDropId === editId;
    return `
      <div class="form-card" style="margin-bottom:8px;">
        <p style="margin:0 0 6px;" class="cell-strong">${escapeHTML(s.title || "Untitled")}</p>
        ${attached
          ? `<label class="rel-picker-caption">Folder caption<input maxlength="280" data-legacy-folder-caption="${escapeHTML(s.id)}" value="${escapeHTML(s.folderCaption || "")}" /></label><button type="button" class="btn" data-edit-folder-caption="${escapeHTML(s.id)}">Save caption</button> <button type="button" class="btn" data-detach-study="${escapeHTML(s.id)}">Detach</button>`
          : `<label class="rel-picker-caption">Folder caption (optional)<input maxlength="280" data-legacy-folder-caption="${escapeHTML(s.id)}" placeholder="Short observation" /></label><button type="button" class="btn" data-attach-study="${escapeHTML(s.id)}">Attach to this folder</button>`}
      </div>
    `;
  }).join("") || `<p class="admin-empty">No visual studies yet.</p>`;

  adminMain.innerHTML = `
    <div class="section-bar section-bar--admin">
      <button type="button" class="btn" data-back-to-edits>← Edits</button>
      <span class="section-bar__title">${escapeHTML(edit.title)}</span>
      <select data-edit-status-for="${escapeHTML(edit.id)}" style="margin-left:auto;">
        ${EDIT_STATUSES.map(s => `<option value="${s}"${s === (edit.status === "scheduled" ? "live" : edit.status) ? " selected" : ""}>${s}</option>`).join("")}
      </select>
    </div>
    <p style="font-size:12px;color:var(--text-dim);margin:0 0 20px;">
      Draft folders stay private. Live folders make approved, available products eligible for Shop immediately.
      Archived folders remain browsable but leave the current Shop.
    </p>

    <form class="form-card" id="editDetailsForm" novalidate style="margin-bottom:28px;">
      <div class="section-bar"><span class="section-bar__title">Folder details</span></div>
      <div class="field-grid">
        ${textField("Folder number", "number", edit.number ?? "", { id: "editNumber", placeholder: "e.g. 4 → shows as Folder 004" })}
        ${textField("Title", "title", edit.title, { id: "editTitle", full: true })}
        ${textareaField("Standfirst — one or two sentences", "standfirst", edit.standfirst)}
      </div>
      <button type="button" class="btn btn--primary" data-save-edit-details>Save details</button>
    </form>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;">
      <section>
        <div class="section-bar"><span class="section-bar__title">Eligible (accepted, unplaced)</span></div>
        ${eligibleHTML}
      </section>
      <section>
        <div class="section-bar"><span class="section-bar__title">In this folder</span></div>
        ${placedHTML}
      </section>
    </div>

    <section style="margin-top:28px;">
      <div class="section-bar section-bar--admin">
        <span class="section-bar__title">Updates</span>
        <button type="button" class="admin-newitem section-bar__action" data-new-folder-update>+ New update</button>
      </div>
      ${updatesHTML}
    </section>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:28px;">
      <section>
        <div class="section-bar"><span class="section-bar__title">Market Notes</span></div>
        ${notesHTML}
      </section>
      <section>
        <div class="section-bar"><span class="section-bar__title">Visual Studies</span></div>
        ${studiesHTML}
      </section>
    </div>
  `;
}

// <input type="datetime-local"> wants local "YYYY-MM-DDTHH:mm", not an ISO/UTC string.
function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function saveEditDetails() {
  const form = document.getElementById("editDetailsForm");
  if (!form) return;
  const val = name => form.querySelector(`[name="${name}"]`).value.trim();

  const numberRaw = val("number");
  const number = numberRaw === "" ? null : Number(numberRaw);
  if (numberRaw !== "" && (!Number.isInteger(number) || number < 1)) {
    alert("Folder number must be a whole number, 1 or higher.");
    return;
  }
  const title = val("title");
  if (!title) { alert("A folder needs a title."); return; }

  try {
    await window.PodaMarketplace.updateEdit(currentEditId, {
      number,
      title,
      standfirst: val("standfirst")
    });
  } catch (e) { alert(e.message || "Could not save the folder details."); return; }
  renderEditBuilder(currentEditId);
}

async function addPlacementToCurrentEdit(productId) {
  try { await window.PodaMarketplace.addPlacement(currentEditId, productId); }
  catch (e) { alert(e.message || "Could not add that piece."); }
  renderEditBuilder(currentEditId);
}

async function removePlacementFromCurrentEdit(placementId) {
  try { await window.PodaMarketplace.removePlacement(placementId); }
  catch (e) { alert(e.message || "Could not remove that piece."); }
  renderEditBuilder(currentEditId);
}

async function addFolderUpdate() {
  const body = prompt("Update text:");
  if (!body || !body.trim()) return;
  try { await window.PodaMarketplace.createFolderUpdate(currentEditId, body.trim()); }
  catch (e) { alert(e.message || "Could not post that update."); }
  renderEditBuilder(currentEditId);
}

async function toggleFolderUpdate(id) {
  try {
    const updates = await window.PodaMarketplace.getFolderUpdates(currentEditId);
    const u = updates.find(x => x.id === id);
    await window.PodaMarketplace.updateFolderUpdate(id, { published: !(u && u.published) });
  } catch (e) { alert(e.message || "Could not change that."); }
  renderEditBuilder(currentEditId);
}

async function removeFolderUpdate(id) {
  if (!confirm("Delete this update?")) return;
  try { await window.PodaMarketplace.deleteFolderUpdate(id); }
  catch (e) { alert(e.message || "Could not delete that."); }
  renderEditBuilder(currentEditId);
}

// Notes/studies attach via a plain jsonb key on their existing row (see
// MARKETPLACE_SETUP.md Step 9) — written through the same upsertNote()/
// upsertStudy() the regular editors already use, no new table.
async function attachNoteToCurrentEdit(noteId) {
  const note = noteState.notes.find(n => n.id === noteId);
  if (!note) return;
  if (note.folderId !== currentEditId) note.folderAddedAt = new Date().toISOString();
  note.folderId = currentEditId;
  try { await window.PodaDB.upsertNote(note); } catch (e) { alert("Could not attach that note."); }
  renderEditBuilder(currentEditId);
}

async function detachNoteFromEdit(noteId) {
  const note = noteState.notes.find(n => n.id === noteId);
  if (!note) return;
  note.folderId = "";
  delete note.folderAddedAt;
  try { await window.PodaDB.upsertNote(note); } catch (e) { alert("Could not detach that note."); }
  renderEditBuilder(currentEditId);
}

async function attachStudyToCurrentEdit(studyId) {
  const study = studyState.studies.find(s => s.id === studyId);
  if (!study) return;
  if (study.relatedDropId !== currentEditId) study.folderAddedAt = new Date().toISOString();
  study.relatedDropId = currentEditId;
  study.folderCaption = legacyFolderCaptionValue(studyId);
  try { await window.PodaDB.upsertStudy(study); } catch (e) { alert("Could not attach that study."); }
  renderEditBuilder(currentEditId);
}

function legacyFolderCaptionValue(id) {
  const el = [...adminMain.querySelectorAll("[data-legacy-folder-caption]")].find(el => el.dataset.legacyFolderCaption === id);
  return el ? el.value.trim().slice(0, 280) : "";
}

async function saveLegacyFolderCaption(id) {
  const s = studyState.studies.find(x => x.id === id && x.relatedDropId === currentEditId);
  if (!s) return;
  const next = { ...s, folderCaption: legacyFolderCaptionValue(id) };
  try { await window.PodaDB.upsertStudy(next); Object.assign(s, next); }
  catch (e) { alert(e.message || "Could not save caption."); return; }
  renderEditBuilder(currentEditId);
}

async function detachStudyFromEdit(studyId) {
  const study = studyState.studies.find(s => s.id === studyId);
  if (!study) return;
  study.relatedDropId = "";
  delete study.folderCaption;
  delete study.folderAddedAt;
  try { await window.PodaDB.upsertStudy(study); } catch (e) { alert("Could not detach that study."); }
  renderEditBuilder(currentEditId);
}

/* ============================================================
   Init
   ============================================================ */
async function init() {
  if (!window.PodaDB || !window.PodaDB.isConfigured) {
    alert("The database is not configured yet. See SUPABASE_SETUP.md.");
  }

  bindGlobalEvents();
  bindMainEvents();
  bindAuthEvents();

  const session = window.PodaDB ? await window.PodaDB.getSession() : null;
  if (session) {
    await startApp();
  } else {
    showLogin();
  }
}

init();
