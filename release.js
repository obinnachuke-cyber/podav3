/* ============================================================
   release.js — the admin's release workspace.

   Primary admin navigation:
     Current Release  — the one release being prepared (explicit is_working
                        flag), with Contents / Settings / Preview / Activity
     All Releases     — switch the working release, create, archive
     Supply           — Review Queue / Inventory / Suppliers (existing views)
     Subscribers      — subscribers, plus the notes library with email send
     Settings         — account, request handling, legacy data

   A release is an `edits` row. Its drop is the DATABASE's call: products
   appear in Shop when edits.publish_at <= now() (or after a manual launch).
   Nothing here is the gate; this file only writes the schedule.

   This file is loaded BEFORE admin.js and only touches admin.js globals
   (adminMain, modalContent, noteState, escapeHTML, textField, …) when a
   function runs, after admin.js has loaded.
   ============================================================ */
(function () {
  "use strict";

  const A = () => window.PodaMarketplace;
  const D = () => window.PodaDB;
  const T = () => window.PodaTZ;
  const esc = v => escapeHTML(v);

  const R = {
    tab: "contents",     // contents | settings | preview | activity
    previewMode: "private",
    supplyTab: "review",
    subsTab: "subscribers",
    data: null,          // the loaded workspace (see loadWorkspace)
    modal: null,         // state of the open modal, if any
    bound: false
  };

  /* ============================================================
     Small helpers
     ============================================================ */
  function releaseLabel(r) {
    return r.number == null ? "Release" : `Folder ${String(r.number).padStart(3, "0")}`;
  }

  function fmtLocal(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-US", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit"
    });
  }

  function fmtZone(iso, zone) {
    return T() ? T().formatInZone(iso, zone, true) : fmtLocal(iso);
  }

  function setNotice(message, bad) {
    const el = document.getElementById("relNotice");
    if (!el) { if (message) alert(message); return; }
    el.textContent = message || "";
    el.style.color = bad ? "#b3541e" : "var(--text-dim)";
  }

  // The admin's own reading of a release's state. Display only: what
  // visitors actually see is decided by the database (public_releases).
  function stateOf(r) {
    const now = Date.now();
    const due = r.publish_at ? Date.parse(r.publish_at) : NaN;
    const dropped = !!r.launched_at || (Number.isFinite(due) && due <= now);
    if (r.status === "archived") return { key: "archived", label: "Archived", dropped };
    if (r.status === "draft") return { key: "draft", label: "Draft — private", dropped: false };
    if (dropped) return { key: "dropped", label: "Dropped", dropped: true };
    if (Number.isFinite(due)) return { key: "scheduled", label: "Drop scheduled", dropped: false };
    return { key: "open", label: "Open — no drop scheduled", dropped: false };
  }

  function showTabs(items, active, onPick) {
    const el = document.getElementById("adminTabs");
    if (!el) return;
    el.hidden = false;
    el.innerHTML = items.map(i =>
      `<button type="button" class="admin-nav__link${i.key === active ? " active" : ""}" data-rel-tab="${i.key}">${esc(i.label)}</button>`
    ).join("");
    el.onclick = e => {
      const b = e.target.closest("[data-rel-tab]");
      if (b) onPick(b.dataset.relTab);
    };
  }

  function hideTabs() {
    const el = document.getElementById("adminTabs");
    if (!el) return;
    el.hidden = true;
    el.innerHTML = "";
    el.onclick = null;
  }

  function migrationNeeded(error) {
    hideTabs();
    adminMain.innerHTML = `
      <div class="section-bar"><span class="section-bar__title">Database update needed</span></div>
      <p class="rel-note">The release workspace needs a one-time database update that hasn't been applied yet.</p>
      <p class="rel-note">In Supabase → SQL editor, run <strong>migrations/20261028_release_workspace.sql</strong> from the repository, then reload this page. It's repeatable and deletes nothing.</p>
      <p class="rel-note">Detail: ${esc(error && error.message ? error.message : String(error))}</p>`;
  }

  function isSchemaError(e) {
    return !!e && (e.code === "42703" || e.code === "42P01" || e.code === "PGRST204" || e.code === "PGRST205" ||
      /is_working|does not exist|schema cache|Could not find/i.test(e.message || ""));
  }

  // iPhone photos arrive as HEIC or as very large files, and screenshots as
  // big PNGs. Those are redrawn as a JPEG no wider than 2400 px, so any photo
  // from a phone or a computer uploads without the person resizing it first.
  // Ordinary files under 4 MB are sent untouched.
  //
  // With { crop45: true } the photo is cut to the largest 4:5 rectangle that
  // fits inside it, centred, so nothing is shrunk or zoomed beyond that one
  // cut and the file matches the 4:5 frame the Index shows it in.
  const MAX_PHOTO_SIDE = 2400;
  const FRAME = 4 / 5;
  async function preparePhoto(file, opts) {
    const crop45 = !!(opts && opts.crop45);
    const name = file.name || "photo";
    const isHeic = /heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(name);
    const knownType = /^image\/(png|jpe?g|webp|gif|avif)$/i.test(file.type);
    if (!isHeic && !knownType) throw new Error(`${name}: that is not a photo.`);
    if (/gif/i.test(file.type)) return file;                      // keep animation as it is
    if (!crop45 && !isHeic && file.size <= 4 * 1024 * 1024) return file;

    let picture = null;
    try { picture = await createImageBitmap(file); } catch (e) { picture = null; }
    if (!picture) {
      // Safari opens HEIC through an image element when createImageBitmap cannot.
      picture = await new Promise(resolve => {
        const href = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(href); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(href); resolve(null); };
        img.src = href;
      });
    }
    if (!picture) {
      throw new Error(isHeic
        ? `${name}: this browser cannot open HEIC photos. Choose it from Photos on the iPhone, or use Safari.`
        : `${name}: could not read that image.`);
    }
    const width = picture.width || picture.naturalWidth;
    const height = picture.height || picture.naturalHeight;

    // The part of the original that is kept: all of it, or the largest 4:5.
    let sx = 0, sy = 0, sw = width, sh = height;
    if (crop45) {
      if (width / height > FRAME) { sw = Math.round(height * FRAME); sx = Math.round((width - sw) / 2); }   // too wide: trim the sides
      else { sh = Math.round(width / FRAME); sy = Math.round((height - sh) / 2); }                          // too tall: trim top and bottom
      // Already 4:5 to within a pixel or two, a normal file: send it untouched.
      if (sw >= width - 2 && sh >= height - 2 && !isHeic && file.size <= 4 * 1024 * 1024) {
        if (picture.close) picture.close();
        return file;
      }
    }
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(sw, sh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";                                       // PNG transparency becomes white
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(picture, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    if (picture.close) picture.close();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.88));
    if (!blob) throw new Error(`${name}: could not convert that image.`);
    return new File([blob], name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  }

  // Validate and upload one image to the note-media bucket (admin only).
  async function uploadImageFile(original, opts) {
    const file = await preparePhoto(original, opts);
    if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name}: images must be under 10 MB.`);
    return D().uploadNoteMedia(file, {});
  }

  async function logEvent(event, detail) {
    if (R.data) await A().addReleaseEvent(R.data.release.id, event, detail);
  }

  /* ============================================================
     Current Release
     ============================================================ */
  async function renderCurrent() {
    hideTabs();
    adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
    bindOnce();
    let release;
    try {
      release = await A().getWorkingRelease();
      if (!release) {
        // No explicit working release yet: offer the newest unfinished one.
        const all = await A().getEdits();
        release = all.find(r => r.status !== "archived") || null;
        if (release) await A().setWorkingRelease(release.id);
      }
    } catch (e) {
      if (isSchemaError(e)) { migrationNeeded(e); return; }
      adminMain.innerHTML = `<p class="admin-empty">Could not load releases: ${esc(e.message || e)}</p>`;
      return;
    }
    if (!release) { renderFirstRelease(); return; }
    await renderWorkspace(release.id);
  }

  function renderFirstRelease() {
    adminMain.innerHTML = `
      <div class="section-bar"><span class="section-bar__title">Create your first release</span></div>
      <p class="rel-note">A release is one biweekly folder. You'll add its note, index, updates and products here, then schedule its drop into Shop.</p>
      ${newReleaseFormHTML(1)}`;
  }

  function newReleaseFormHTML(suggestedNumber) {
    return `
      <form class="form-card" id="relNewForm" novalidate style="margin-top:14px;">
        <div class="field-grid">
          ${textField("Release number", "number", suggestedNumber, { id: "relNewNumber", type: "number" })}
          ${textField("Title", "title", "", { id: "relNewTitle", full: true, placeholder: "e.g. The New Work Uniform" })}
        </div>
        <p class="field-error" id="relNewError" hidden></p>
        <button type="button" class="btn btn--primary" data-rel="create-release">Create release</button>
      </form>`;
  }

  async function createRelease() {
    const number = parseInt(document.getElementById("relNewNumber").value, 10);
    const title = document.getElementById("relNewTitle").value.trim();
    const err = document.getElementById("relNewError");
    if (!Number.isInteger(number) || number < 1 || !title) {
      err.textContent = "Enter a release number (1 or higher) and a title.";
      err.hidden = false;
      return;
    }
    try {
      const created = await A().createEdit({ number, title });
      await A().setWorkingRelease(created.id);
      R.data = { release: created };
      await logEvent("created", { number, title });
      R.tab = "contents";
      await renderWorkspace(created.id);
      if (state.view !== "release") setView("release");
    } catch (e) {
      err.textContent = e.message || "Could not create the release.";
      err.hidden = false;
    }
  }

  async function loadWorkspace(id) {
    const [release, placements, updates, publicList] = await Promise.all([
      A().getEdit(id),
      A().getPlacementsFull(id),
      A().getFolderUpdates(id),
      A().getPublicFolders().catch(() => [])
    ]);
    const pub = publicList.find(f => f.id === id) || null;
    const shop = publicList.find(f => f.is_shop) || null;
    R.data = {
      release, placements, updates, pub, publicList,
      shopId: shop ? shop.id : null,
      shop,
      notes: noteState.notes.filter(n => n.folderId === id),
      studies: studyState.studies
        .filter(s => s.relatedDropId === id)
        .sort((a, b) => (a.releaseOrder ?? 999) - (b.releaseOrder ?? 999))
    };
    return R.data;
  }

  async function renderWorkspace(id) {
    const keepScroll = window.scrollY;
    try {
      await loadWorkspace(id || R.data.release.id);
    } catch (e) {
      if (isSchemaError(e)) { migrationNeeded(e); return; }
      adminMain.innerHTML = `<p class="admin-empty">Could not load this release: ${esc(e.message || e)}</p>`;
      return;
    }
    const d = R.data;
    const r = d.release;
    const st = stateOf(r);
    const inShop = d.shopId === r.id;
    const tabs = [["contents", "Contents"], ["settings", "Settings"], ["preview", "Preview"], ["activity", "Activity"]];

    adminMain.innerHTML = `
      <div class="rel-head">
        <h2 class="rel-head__title">${esc(releaseLabel(r))} — ${esc(r.title || "Untitled")}</h2>
        ${r.is_working ? `<span class="rel-badge rel-badge--on">Working release</span>` : `<span class="rel-badge">Not the working release</span>`}
        ${inShop ? `<span class="rel-badge rel-badge--on">In Shop now</span>` : ""}
        <span class="rel-badge${st.key === "draft" ? "" : " rel-badge--on"}">${esc(st.label)}</span>
      </div>
      <p class="rel-note" id="relNotice" role="status"></p>
      <div class="rel-tabs" role="tablist">
        ${tabs.map(([k, label]) => `<button type="button" class="rel-tab${R.tab === k ? " active" : ""}" data-rel-ws-tab="${k}">${label}</button>`).join("")}
      </div>
      <div id="relBody"></div>`;

    const body = document.getElementById("relBody");
    if (R.tab === "contents") renderContents(body);
    else if (R.tab === "settings") renderSettingsTab(body);
    else if (R.tab === "preview") await renderPreview(body);
    else renderActivity(body);
    window.scrollTo(0, keepScroll);
    if (window.PodaPickBoard) window.PodaPickBoard.mountNeedsYou();
  }

  /* ============================================================
     Contents
     ============================================================ */
  function addMenuHTML() {
    return `
      <div class="rel-menu" id="relAddMenu">
        <button type="button" class="admin-newitem" data-rel="toggle-add" aria-haspopup="true">+ Add to release</button>
        <div class="rel-menu__list" id="relAddList" hidden>
          <button type="button" class="rel-menu__item" data-rel="new-note">Market Note — write new</button>
          <button type="button" class="rel-menu__item" data-rel="pick-note">Market Note — attach existing…</button>
          <button type="button" class="rel-menu__item" data-rel="new-set">Index set — create new</button>
          <button type="button" class="rel-menu__item" data-rel="pick-set">Index set — attach existing…</button>
          <button type="button" class="rel-menu__item" data-rel="pick-products">Products — select from inventory…</button>
          <button type="button" class="rel-menu__item" data-rel="new-update">Update — short text, optional image</button>
        </div>
      </div>`;
  }

  function chip(text, on) {
    return `<span class="rel-badge${on ? " rel-badge--on" : ""}">${esc(text)}</span>`;
  }

  function renderContents(body) {
    const d = R.data;
    const r = d.release;
    const open = r.status !== "draft";

    const notesHTML = d.notes.length ? d.notes.map(n => `
      <div class="rel-row">
        <div class="rel-row__main">
          <p class="rel-row__title">${esc(n.title || "Untitled")}</p>
          <p class="rel-row__meta">${chip(n.status === "published" ? "Published" : "Draft", n.status === "published")}
            ${n.status === "published" && !open ? " — hidden until this release is opened" : ""}</p>
        </div>
        <div class="rel-actions">
          <button type="button" class="btn" data-rel="edit-note" data-id="${esc(n.id)}">Edit</button>
          <button type="button" class="btn" data-rel="detach-note" data-id="${esc(n.id)}">Remove from release</button>
        </div>
      </div>`).join("") : `<p class="rel-note">No notes yet.</p>`;

    const setsHTML = d.studies.length ? d.studies.map((s, i) => `
      <div class="rel-row">
        ${s.coverImage || (s.images || [])[0] ? `<img class="rel-index-thumb" src="${esc(s.coverImage || s.images[0])}" alt="" loading="lazy">` : ""}
        <div class="rel-row__main">
          <p class="rel-row__title">${esc(s.title || "Untitled")}</p>
          <p class="rel-row__meta">${chip(s.status === "published" ? "Published" : "Draft", s.status === "published")}
            ${(s.images || []).length} image${(s.images || []).length === 1 ? "" : "s"}</p>
          ${s.folderCaption ? `<p class="rel-folder-caption">${esc(s.folderCaption)}</p>` : ""}
        </div>
        <div class="rel-actions">
          <button type="button" class="btn" data-rel="folder-caption" data-id="${esc(s.id)}">Folder caption</button>
          <button type="button" class="btn" data-rel="move-set" data-id="${esc(s.id)}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button type="button" class="btn" data-rel="move-set" data-id="${esc(s.id)}" data-dir="1" ${i === d.studies.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
          <button type="button" class="btn" data-rel="edit-set" data-id="${esc(s.id)}">Edit</button>
          <button type="button" class="btn" data-rel="toggle-set" data-id="${esc(s.id)}">${s.status === "published" ? "Unpublish" : "Publish"}</button>
          ${s.status === "published" && open ? `<button type="button" class="btn" data-rel="email-set" data-id="${esc(s.id)}">Email…</button>` : ""}
          <button type="button" class="btn" data-rel="detach-set" data-id="${esc(s.id)}">Remove from release</button>
        </div>
      </div>`).join("") : `<p class="rel-note">No index sets yet.</p>`;

    const updatesHTML = d.updates.length ? d.updates.map((u, i) => `
      <div class="rel-row">
        <div class="rel-row__main">
          <p class="rel-row__title">${esc(String(u.body || "").slice(0, 140))}${String(u.body || "").length > 140 ? "…" : ""}</p>
          <p class="rel-row__meta">${chip(u.published ? "Published" : "Draft", !!u.published)}
            ${u.image_path ? " · has image" : ""} · ${esc(fmtLocal(u.created_at))}</p>
        </div>
        <div class="rel-actions">
          <button type="button" class="btn" data-rel="move-update" data-id="${esc(u.id)}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button type="button" class="btn" data-rel="move-update" data-id="${esc(u.id)}" data-dir="1" ${i === d.updates.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
          <button type="button" class="btn" data-rel="edit-update" data-id="${esc(u.id)}">Edit</button>
          <button type="button" class="btn" data-rel="toggle-update" data-id="${esc(u.id)}">${u.published ? "Unpublish" : "Publish"}</button>
          <button type="button" class="btn btn--danger" data-rel="delete-update" data-id="${esc(u.id)}">Delete</button>
        </div>
      </div>`).join("") : `<p class="rel-note">No updates yet.</p>`;

    const productsHTML = d.placements.length ? d.placements.map((p, i) => {
      const pr = p.products || {};
      const hold = !(pr.state === "accepted" && pr.is_available && !pr.is_hidden);
      const seller = (pr.suppliers || {}).name || "—";
      const rawType = (pr.suppliers || {}).type || "";
      const sellerType = rawType === "poda" ? "" : rawType; // "poda · poda" says nothing
      const firstImg = (pr.product_images || []).slice().sort((x, y) => x.position - y.position)[0];
      const thumb = firstImg
        ? `<img class="seller-thumb" src="${esc(A().productImageUrl(firstImg.path))}" alt="" />`
        : `<div class="seller-thumb seller-thumb--empty">No photo</div>`;
      return `
      <div class="rel-row">
        ${thumb}
        <div class="rel-row__main">
          <p class="rel-row__title">${i + 1}. ${esc(p.editorial_title || pr.title || "Untitled")}</p>
          <p class="rel-row__meta">${esc(pr.brand || "")} · ${esc(seller)}${sellerType ? ` · ${esc(sellerType)}` : ""}
            ${hold ? chip("On hold / not available", false) : ""}
            ${p.editorial_title || p.editorial_copy ? " · custom copy" : ""}${p.created_at ? ` · added ${esc(fmtLocal(p.created_at))}` : ""}</p>
        </div>
        <div class="rel-actions">
          <button type="button" class="btn" data-rel="move-product" data-id="${esc(p.id)}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button type="button" class="btn" data-rel="move-product" data-id="${esc(p.id)}" data-dir="1" ${i === d.placements.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
          <button type="button" class="btn" data-rel="edit-placement" data-id="${esc(p.id)}">Edit copy / image</button>
          <button type="button" class="btn" data-rel="remove-product" data-id="${esc(p.id)}">Remove</button>
        </div>
      </div>`;
    }).join("") : `<p class="rel-note">No products selected.</p>`;

    body.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__title">Contents</span>
        <span class="section-bar__action">${addMenuHTML()}</span>
      </div>
      <p class="rel-note">The homepage mixes published folder posts by date. Accepted, visible products get photo previews; purchase availability is controlled by the drop.</p>
      <section class="rel-block"><div class="section-bar"><span class="section-bar__label">01</span><span class="section-bar__title">Market Notes</span></div>${notesHTML}</section>
      <section class="rel-block"><div class="section-bar"><span class="section-bar__label">02</span><span class="section-bar__title">Index</span></div>${setsHTML}</section>
      <section class="rel-block"><div class="section-bar"><span class="section-bar__label">03</span><span class="section-bar__title">Updates</span></div>${updatesHTML}</section>
      <section class="rel-block"><div class="section-bar"><span class="section-bar__label">04</span><span class="section-bar__title">Products</span></div>${productsHTML}</section>`;
  }

  /* —— Reordering: swap an item with its neighbour and save the order —— */
  function swapped(list, id, dir, key) {
    const ids = list.map(x => x[key || "id"]);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return ids;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    return ids;
  }

  async function moveProduct(id, dir) {
    await A().reorderPlacements(swapped(R.data.placements, id, dir));
    await renderWorkspace();
  }

  async function moveUpdate(id, dir) {
    await A().reorderFolderUpdates(swapped(R.data.updates, id, dir));
    await renderWorkspace();
  }

  async function moveSet(id, dir) {
    const ids = swapped(R.data.studies, id, dir);
    for (let i = 0; i < ids.length; i++) {
      const s = studyState.studies.find(x => x.id === ids[i]);
      if (!s) continue;
      s.releaseOrder = i;
      await D().upsertStudy(s);
    }
    await renderWorkspace();
  }

  /* —— Attachments —— */
  async function setNoteFolder(noteId, folderId) {
    const note = noteState.notes.find(n => n.id === noteId);
    if (!note) return;
    const next = { ...note, folderId };
    if (folderId && note.folderId !== folderId) next.folderAddedAt = new Date().toISOString();
    if (!folderId) delete next.folderAddedAt;
    await D().upsertNote(next);
    Object.assign(note, next);
    if (!folderId) delete note.folderAddedAt;
  }

  async function setSetFolder(setId, folderId, caption) {
    const s = studyState.studies.find(x => x.id === setId);
    if (!s) return;
    const next = { ...s, relatedDropId: folderId };
    if (folderId && s.relatedDropId !== folderId) {
      next.folderAddedAt = new Date().toISOString();
      next.folderCaption = "";
    }
    if (caption !== undefined && folderId) next.folderCaption = String(caption).trim().slice(0, 280);
    if (!folderId) { delete next.folderCaption; delete next.folderAddedAt; }
    await D().upsertStudy(next);
    Object.assign(s, next);
    if (!folderId) { delete s.folderCaption; delete s.folderAddedAt; }
  }

  function folderCaptionFor(container, id) {
    const field = [...container.querySelectorAll("[data-folder-caption]")].find(el => el.dataset.folderCaption === id);
    return field ? field.value : undefined;
  }

  function openFolderCaption(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (!s || !s.relatedDropId) return;
    R.modal = { kind: "folder-caption", id };
    openModalHTML("Folder caption", `
      <div class="field field--full"><label for="relFolderCaptionOnly">Short caption, only in this folder's timeline</label>
        <textarea id="relFolderCaptionOnly" rows="3" maxlength="280">${esc(s.folderCaption || "")}</textarea></div>
      <p class="field-error" id="relModalError" hidden></p>`, `
      <button type="button" class="btn" data-rel="close-modal">Cancel</button>
      <button type="button" class="btn btn--primary" data-rel="save-folder-caption">Save caption</button>`);
  }

  async function saveFolderCaption() {
    const s = studyState.studies.find(x => x.id === R.modal.id);
    if (!s) return;
    try { await setSetFolder(s.id, s.relatedDropId, document.getElementById("relFolderCaptionOnly").value); }
    catch (e) { modalError(e.message || "Could not save caption."); return; }
    closeRelModal();
    await renderWorkspace();
  }

  async function detachNote(id) {
    const n = noteState.notes.find(x => x.id === id);
    const published = n && n.status === "published";
    const msg = published
      ? "Remove this note from the release? It is published, so it will stay public in the Inbox as a standalone note."
      : "Remove this note from the release? The note itself is kept.";
    if (!confirm(msg)) return;
    await setNoteFolder(id, "");
    await logEvent("note_removed", { title: n && n.title });
    await renderWorkspace();
  }

  async function detachSet(id) {
    const s = studyState.studies.find(x => x.id === id);
    const published = s && s.status === "published";
    const msg = published
      ? "Remove this index set from the release? It is published, so it will stay public in the Index."
      : "Remove this index set from the release? The set itself is kept.";
    if (!confirm(msg)) return;
    await setSetFolder(id, "");
    await logEvent("set_removed", { title: s && s.title });
    await renderWorkspace();
  }

  async function toggleSet(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (!s) return;
    s.status = s.status === "published" ? "draft" : "published";
    if (s.status === "published") s.publishedAt = new Date().toISOString();
    await D().upsertStudy(s);
    await logEvent(s.status === "published" ? "set_published" : "set_unpublished", { title: s.title });
    await renderWorkspace();
  }

  async function toggleUpdate(id) {
    const u = R.data.updates.find(x => x.id === id);
    if (!u) return;
    await A().updateFolderUpdate(id, { published: !u.published });
    await logEvent(!u.published ? "update_published" : "update_unpublished", { id });
    await renderWorkspace();
  }

  async function deleteUpdate(id) {
    const u = R.data.updates.find(x => x.id === id);
    if (!u || !confirm("Delete this update permanently?")) return;
    await A().deleteFolderUpdate(id);
    if (u.image_path) await D().deleteNoteMedia(A().noteMediaUrl(u.image_path));
    await renderWorkspace();
  }

  async function removeProduct(id) {
    if (!confirm("Remove this product from the release? The product stays in inventory.")) return;
    await A().removePlacement(id);
    await logEvent("product_removed", { placement: id });
    // Keep positions contiguous.
    const rest = R.data.placements.filter(p => p.id !== id).map(p => p.id);
    await A().reorderPlacements(rest);
    await renderWorkspace();
  }

  /* ============================================================
     Modals
     ============================================================ */
  function openModalHTML(title, bodyHTML, footHTML) {
    modalContent.innerHTML = `
      <div class="modal-head">
        <h2 class="modal-title">${esc(title)}</h2>
        <button type="button" class="modal-close" data-rel="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">${bodyHTML}</div>
      <div class="modal-foot">${footHTML || ""}</div>`;
    modalOverlay.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeRelModal() {
    R.modal = null;
    closeModal();
  }

  /* —— Update (text + optional image) —— */
  function openUpdateModal(id) {
    const existing = id ? R.data.updates.find(u => u.id === id) : null;
    R.modal = {
      kind: "update",
      id: existing ? existing.id : null,
      imagePath: existing ? (existing.image_path || "") : "",
      oldImagePath: existing ? (existing.image_path || "") : "",
      newFile: null
    };
    openModalHTML(existing ? "Edit update" : "New update", `
      <form id="relUpdateForm" novalidate>
        <div class="field field--full">
          <label for="relUpdateBody">Update</label>
          <textarea id="relUpdateBody" rows="5" placeholder="A line or two for this release's folder.">${esc(existing ? existing.body : "")}</textarea>
        </div>
        <div class="field field--full">
          <label>Image (optional)</label>
          <div id="relUpdateImage"></div>
          <input type="file" id="relUpdateFile" accept="image/*" data-rel-file="update-image" />
        </div>
        <div class="field field--check">
          <input type="checkbox" id="relUpdatePublished" ${existing && existing.published ? "checked" : ""} />
          <label for="relUpdatePublished">Published (visible once the release is open)</label>
        </div>
        <p class="field-error" id="relModalError" hidden></p>
      </form>`,
      `<button type="button" class="btn" data-rel="close-modal">Cancel</button>
       <button type="button" class="btn btn--primary" data-rel="save-update">Save update</button>`);
    drawUpdateImage();
  }

  function drawUpdateImage() {
    const m = R.modal;
    const el = document.getElementById("relUpdateImage");
    if (!el) return;
    const url = m.newFile ? URL.createObjectURL(m.newFile) : (m.imagePath ? A().noteMediaUrl(m.imagePath) : "");
    el.innerHTML = url
      ? `<div class="rel-img" style="max-width:200px;margin-bottom:8px;"><img src="${esc(url)}" alt="" />
           <button type="button" class="btn" data-rel="remove-update-image" style="margin-top:6px;">Remove image</button></div>`
      : `<p class="rel-note">No image.</p>`;
  }

  function modalError(message) {
    const el = document.getElementById("relModalError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }

  async function saveUpdate() {
    const m = R.modal;
    const body = document.getElementById("relUpdateBody").value.trim();
    if (!body) { modalError("Write something for the update."); return; }
    const published = document.getElementById("relUpdatePublished").checked;
    try {
      let imagePath = m.imagePath;
      if (m.newFile) imagePath = A().noteMediaPath(await uploadImageFile(m.newFile));
      const releaseId = R.data.release.id;
      if (m.id) {
        await A().updateFolderUpdate(m.id, { body, published, image_path: imagePath || null });
      } else {
        const created = await A().createFolderUpdate(releaseId, body);
        await A().updateFolderUpdate(created.id, { published, image_path: imagePath || null });
      }
      // Replaced or removed an image: tidy the old file (best effort).
      if (m.oldImagePath && m.oldImagePath !== imagePath) {
        await D().deleteNoteMedia(A().noteMediaUrl(m.oldImagePath));
      }
    } catch (e) { modalError(e.message || "Could not save the update."); return; }
    closeRelModal();
    await renderWorkspace();
  }

  /* —— Index set (title, images, captions, cover, order, publish) —— */
  // opts.index opens it as an Index entry: a brand or reference that can stand
  // on its own, with an Instagram handle and a credit line. A set that already
  // has a kind always opens that way.
  function openSetModal(id, opts) {
    const existing = id ? studyState.studies.find(s => s.id === id) : null;
    const index = !!(opts && opts.index) || !!(existing && existing.kind);
    R.modal = {
      kind: "set",
      index,
      set: existing
        ? structuredClone(existing)
        : {
            id: "", title: "", framing: "", date: new Date().toISOString().slice(0, 10),
            status: "draft", coverImage: "", images: [], captions: [],
            relatedNoteId: "", relatedDropId: index ? "" : R.data.release.id, studyNumber: "",
            ...(index ? { kind: "brand", instagram: "", credit: "" } : {})
          },
      uploading: ""
    };
    drawSetModal();
  }

  // "@name", "name" or a pasted instagram.com link all become "name".
  // Returns "" when it is empty and null when it is not a real handle.
  function cleanHandle(value) {
    let v = String(value || "").trim();
    if (!v) return "";
    const fromUrl = v.match(/instagram\.com\/([^/?#\s]+)/i);
    if (fromUrl) v = fromUrl[1];
    v = v.replace(/^@+/, "").replace(/\/+$/, "");
    return /^[A-Za-z0-9._]{1,30}$/.test(v) ? v : null;
  }

  // An Instagram post, reel or tv link, with or without https and tracking
  // junk, becomes https://www.instagram.com/p/CODE/. Returns "" when empty
  // and null when it is not a post link.
  function cleanPostLink(value) {
    let v = String(value || "").trim();
    if (!v) return "";
    if (!/^https?:\/\//i.test(v)) v = "https://" + v;
    const m = v.match(/^https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,40})/i);
    if (!m) return null;
    const kind = m[1].toLowerCase() === "p" ? "p" : (m[1].toLowerCase() === "tv" ? "tv" : "reel");
    return `https://www.instagram.com/${kind}/${m[2]}/`;
  }

  // A short, readable name for the entry's link. Kept once chosen, so a link
  // you have already sent never changes when the title is edited.
  function makeSlug(title, takenBy) {
    const base = String(title || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "entry";
    const used = new Set(studyState.studies.filter(s => s.id !== takenBy).map(s => s.slug).filter(Boolean));
    if (!used.has(base)) return base;
    for (let n = 2; n < 1000; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
    return `${base}-${Date.now().toString(36)}`;
  }

  function drawSetModal() {
    const m = R.modal;
    const s = m.set;
    const imgs = (s.images || []).map((url, i) => `
      <div class="rel-img${s.coverImage === url ? " rel-img--cover" : ""}">
        <img src="${esc(url)}" alt="" />
        <input type="text" data-rel-caption="${i}" value="${esc((s.captions || [])[i] || "")}" placeholder="Caption" style="width:100%;margin:6px 0;" />
        <div class="rel-actions">
          <button type="button" class="btn" data-rel="set-img-move" data-i="${i}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move earlier">←</button>
          <button type="button" class="btn" data-rel="set-img-move" data-i="${i}" data-dir="1" ${i === s.images.length - 1 ? "disabled" : ""} aria-label="Move later">→</button>
          <button type="button" class="btn" data-rel="set-img-cover" data-i="${i}">${s.coverImage === url ? "Cover ✓" : "Make cover"}</button>
          <label class="btn" style="cursor:pointer;">Replace<input type="file" accept="image/*" hidden data-rel-file="set-img-replace" data-i="${i}" /></label>
          <button type="button" class="btn" data-rel="set-img-remove" data-i="${i}">Remove</button>
        </div>
      </div>`).join("");

    const folderOptions = [...new Map([...(R.indexReleases || []), ...(R.data?.publicList || []), ...(R.data?.release ? [R.data.release] : [])].map(f => [f.id, f])).values()];
    if (s.relatedDropId && !folderOptions.some(f => f.id === s.relatedDropId)) folderOptions.push({ id: s.relatedDropId, title: "Current folder" });
    const indexFields = m.index ? `
          <div class="field field--full"><label for="relSetPost">Instagram post link</label>
            <input id="relSetPost" type="url" inputmode="url" value="${esc(s.sourceUrl || "")}" placeholder="https://www.instagram.com/p/…" autocomplete="off" /></div>
          <div class="field field--full"><label for="relSetFolder">Folder</label>
            <select id="relSetFolder"><option value="">None, stands on its own</option>${folderOptions.map(r =>
              `<option value="${esc(r.id)}"${s.relatedDropId === r.id ? " selected" : ""}>${esc(releaseLabel(r))} — ${esc(r.title || "Untitled")}</option>`).join("")}</select></div>` : "";

    openModalHTML(m.index ? (s.id ? "Edit index entry" : "New index entry") : (s.id ? "Edit index set" : "New index set"), `
      <form id="relSetForm" novalidate>
        <div class="field-grid">
          <div class="field field--full"><label for="relSetTitle">${m.index ? "Brand or title" : "Title"}</label>
            <input id="relSetTitle" type="text" value="${esc(s.title)}" /></div>
          ${indexFields}
          <div class="field field--full"><label for="relSetFolderCaption">Folder caption (only appears in the folder journal)</label>
            <textarea id="relSetFolderCaption" rows="2" maxlength="280" placeholder="Optional short observation">${esc(s.folderCaption || "")}</textarea></div>
          ${m.index ? "" : `<div class="field field--full"><label for="relSetFraming">Framing (one sentence)</label>
            <textarea id="relSetFraming" rows="2">${esc(s.framing)}</textarea></div>`}
          ${m.index ? `<div class="field field--full"><label for="relSetInsights">Tracy insights</label>
            <textarea id="relSetInsights" rows="8" placeholder="Paste the research you have reviewed. Optional. Shown on the entry page behind a small “more” link, and readable by Magic.">${esc(s.tracyInsights || "")}</textarea></div>` : ""}
          <div class="field"><label for="relSetStatus">Status</label>
            <select id="relSetStatus"><option value="draft"${s.status !== "published" ? " selected" : ""}>Draft — private</option>
              <option value="published"${s.status === "published" ? " selected" : ""}>Published</option></select></div>
        </div>
        <div class="field field--full">
          <label>Images</label>
          <label class="upload-dropzone" for="relSetFiles"><span>＋ Add images</span>
            <input type="file" id="relSetFiles" accept="image/*" multiple hidden data-rel-file="set-add" /></label>
          <p class="rel-note" id="relSetUploading">${esc(m.uploading)}</p>
          <div class="rel-img-grid" id="relSetImages">${imgs || `<p class="rel-note">No images yet.</p>`}</div>
        </div>
        <p class="field-error" id="relModalError" hidden></p>
      </form>`,
      `<button type="button" class="btn" data-rel="close-modal">Cancel</button>
       <button type="button" class="btn btn--primary" data-rel="save-set">Save set</button>`);
  }

  // Keep typed values when the image list redraws the modal.
  function syncSetFields() {
    const m = R.modal;
    if (!m || m.kind !== "set") return;
    const val = id => { const el = document.getElementById(id); return el ? el.value : null; };
    const s = m.set;
    const t = val("relSetTitle"); if (t !== null) s.title = t;
    const f = val("relSetFraming"); if (f !== null) s.framing = f;
    const st = val("relSetStatus"); if (st !== null) s.status = st;
    const fc = val("relSetFolderCaption"); if (fc !== null) s.folderCaption = fc;
    if (m.index) {
      const kind = val("relSetKind"); if (kind !== null) s.kind = kind;
      const ig = val("relSetInstagram"); if (ig !== null) s.instagram = ig;
      const post = val("relSetPost"); if (post !== null) s.sourceUrl = post;
      const credit = val("relSetCredit"); if (credit !== null) s.credit = credit;
      const insights = val("relSetInsights"); if (insights !== null) s.tracyInsights = insights;
      const folder = val("relSetFolder"); if (folder !== null) s.relatedDropId = folder;
    }
    document.querySelectorAll("[data-rel-caption]").forEach(el => {
      s.captions[Number(el.dataset.relCaption)] = el.value;
    });
  }

  async function addSetImages(files) {
    const m = R.modal;
    syncSetFields();
    const list = Array.from(files);
    for (let i = 0; i < list.length; i++) {
      m.uploading = `Uploading ${i + 1} of ${list.length}…`;
      const note = document.getElementById("relSetUploading");
      if (note) note.textContent = m.uploading;
      try {
        const url = await uploadImageFile(list[i]);
        m.set.images.push(url);
        m.set.captions.push("");
        if (!m.set.coverImage) m.set.coverImage = url;
      } catch (e) {
        m.uploading = e.message || "Upload failed.";
        drawSetModal();
        return;
      }
    }
    m.uploading = "";
    drawSetModal();
  }

  async function replaceSetImage(index, file) {
    const m = R.modal;
    syncSetFields();
    try {
      const url = await uploadImageFile(file);
      const old = m.set.images[index];
      m.set.images[index] = url;
      if (m.set.coverImage === old) m.set.coverImage = url;
    } catch (e) { m.uploading = e.message || "Upload failed."; }
    drawSetModal();
  }

  function moveSetImage(index, dir) {
    const m = R.modal;
    syncSetFields();
    const j = index + dir;
    const s = m.set;
    if (j < 0 || j >= s.images.length) return;
    [s.images[index], s.images[j]] = [s.images[j], s.images[index]];
    [s.captions[index], s.captions[j]] = [s.captions[j], s.captions[index]];
    drawSetModal();
  }

  async function saveSet() {
    syncSetFields();
    const s = R.modal.set;
    const index = !!R.modal.index;
    if (!String(s.title).trim()) { modalError(index ? "An index entry needs a brand or title." : "A index set needs a title."); return; }
    if (index) {
      const handle = cleanHandle(s.instagram);
      if (handle === null) { modalError("That is not an Instagram handle. Use @name or paste the profile link."); return; }
      s.instagram = handle;
      const post = cleanPostLink(s.sourceUrl);
      if (post === null) { modalError("That is not an Instagram post link. It should look like instagram.com/p/…"); return; }
      s.sourceUrl = post;
      if (s.status === "published" && !(s.images || []).length) { modalError("Add at least one image before publishing."); return; }
      s.credit = String(s.credit || "").trim();
      s.framing = String(s.framing || "").trim();
      // Keep the line breaks as pasted; drop only the blank ends. An empty
      // field removes the key so an entry without insights stays unchanged.
      const insights = String(s.tracyInsights || "").replace(/\r\n?/g, "\n").trim();
      if (insights) s.tracyInsights = insights; else delete s.tracyInsights;
    }
    if (!s.id) s.id = genId("study");
    if (index) {
      if (!s.slug) s.slug = makeSlug(s.title, s.id);
    } else {
      s.relatedDropId = R.data.release.id;
    }
    const previous = studyState.studies.find(x => x.id === s.id);
    if (s.relatedDropId) {
      if (!previous || previous.relatedDropId !== s.relatedDropId) s.folderAddedAt = new Date().toISOString();
      s.folderCaption = String(s.folderCaption || "").trim().slice(0, 280);
    } else { delete s.folderAddedAt; delete s.folderCaption; }
    if (s.status === "published" && (!previous || previous.status !== "published")) s.publishedAt = new Date().toISOString();
    if (s.releaseOrder === undefined) s.releaseOrder = R.data ? R.data.studies.length : 0;
    if (!s.coverImage && s.images.length) s.coverImage = s.images[0];
    s.captions = (s.captions || []).slice(0, s.images.length);
    try {
      await D().upsertStudy(s);
    } catch (e) { modalError(e.message || "Could not save."); return; }
    const idx = studyState.studies.findIndex(x => x.id === s.id);
    if (idx >= 0) studyState.studies[idx] = s; else studyState.studies.unshift(s);
    closeRelModal();
    if (index) await renderIndex(); else await renderWorkspace();
  }

  /* ============================================================
     Index: brands and references, each with its own link
     ============================================================ */
  const INDEX_KINDS = { brand: "Brand", reference: "Reference" };

  async function renderIndex() {
    hideTabs();
    bindOnce();
    adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
    let studies, releases, clicks = null;
    try {
      [studies, releases] = await Promise.all([D().getStudies(), A().getEdits().catch(() => [])]);
    } catch (e) {
      adminMain.innerHTML = `<p class="admin-empty">Could not load the index: ${esc(e.message || e)}</p>`;
      return;
    }
    studyState.studies = studies;
    R.indexReleases = releases;
    // Clicks need migrations/20261114_index_clicks.sql; without it, show none.
    try { clicks = await A().getIndexClicks(); } catch (e) { clicks = null; }

    const entries = studies.filter(s => s.kind).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    // Keep only selections that still exist. Entries are listed newest first.
    R.indexSel = new Set([...R.indexSel].filter(id => entries.some(s => s.id === id)));
    const folderOf = id => { const r = releases.find(x => x.id === id); return r ? `${releaseLabel(r)}` : ""; };

    const row = s => {
      const live = s.status === "published";
      const link = s.slug ? `${location.origin}/index/${s.slug}` : "";
      const n = clicks ? (clicks[s.id] || 0) : null;
      return `
        <div class="rel-row">
          <label class="rel-pick"><input type="checkbox" data-rel="index-pick" data-id="${esc(s.id)}" aria-label="Select ${esc(s.title || "this entry")}"${R.indexSel.has(s.id) ? " checked" : ""} /></label>
          ${s.coverImage || (s.images || [])[0] ? `<img class="rel-index-thumb" src="${esc(s.coverImage || s.images[0])}" alt="" loading="lazy">` : ""}
          <div class="rel-row__main">
            <p class="rel-row__title">${esc(s.title || "Untitled")}</p>
            <p class="rel-row__meta">
              ${chip(live ? "Published" : "Draft", live)} ${chip(INDEX_KINDS[s.kind] || "Entry", false)}
              ${s.instagram ? `@${esc(s.instagram)}` : "No Instagram"}
              · ${(s.images || []).length} image${(s.images || []).length === 1 ? "" : "s"}
              ${s.relatedDropId ? ` · ${esc(folderOf(s.relatedDropId) || "In a folder")}` : ""}
              ${n === null ? "" : ` · ${n} Instagram click${n === 1 ? "" : "s"}`}
            </p>
            ${link ? `<p class="rel-row__meta">${esc(link)}</p>` : ""}
            ${s.sourceUrl ? `<p class="rel-row__meta"><a href="${esc(s.sourceUrl)}" target="_blank" rel="noopener">Instagram post ↗</a></p>` : ""}
            <label class="rel-index-caption">Folder caption (optional)<input maxlength="280" data-folder-caption="${esc(s.id)}" value="${esc(s.folderCaption || "")}" placeholder="Short observation" /></label>
          </div>
          <div class="rel-actions">
            ${link && live ? `<button type="button" class="btn" data-rel="index-copy" data-id="${esc(s.id)}">Copy link</button>` : ""}
            <button type="button" class="btn" data-rel="index-edit" data-id="${esc(s.id)}">Edit</button>
            <button type="button" class="btn" data-rel="index-toggle" data-id="${esc(s.id)}">${live ? "Unpublish" : "Publish"}</button>
            <button type="button" class="btn" data-rel="index-delete" data-id="${esc(s.id)}">Delete</button>
          </div>
        </div>`;
    };

    // Older visual studies that are not Instagram entries. They have no row
    // above, and the release screens can only detach them, so this is the one
    // place to delete them for good.
    const others = studies.filter(s => !s.kind);
    const otherRow = s => `
        <div class="rel-row">
          <div class="rel-row__main">
            <p class="rel-row__title">${esc(s.title || "Untitled")}</p>
            <p class="rel-row__meta">${chip(s.status === "published" ? "Published" : "Draft", s.status === "published")}
              ${(s.images || []).length} image${(s.images || []).length === 1 ? "" : "s"}${s.date ? ` · ${esc(s.date)}` : ""}</p>
          </div>
          <div class="rel-actions">
            <button type="button" class="btn" data-rel="index-delete" data-id="${esc(s.id)}">Delete</button>
          </div>
        </div>`;
    const othersHTML = others.length ? `
      <div class="section-bar section-bar--admin" style="margin-top:32px;">
        <span class="section-bar__label">Index</span>
        <span class="section-bar__title">Older visual studies</span>
      </div>
      <p class="rel-note">These are not Instagram entries. Delete removes one for good.</p>
      ${others.map(otherRow).join("")}` : "";

    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin">
        <span class="section-bar__label">Index</span>
        <span class="section-bar__title">Brands and references</span>
      </div>
      <p class="rel-note">Paste an Instagram post link or drop a photo, add one line, publish. A published entry has its own link. The Instagram button on the page is counted.</p>
      ${quickAddHTML()}
      ${clicks === null ? `<p class="rel-note">Click counts are off until you run migrations/20261114_index_clicks.sql in Supabase.</p>` : ""}
      ${entries.length ? bulkBarHTML(releases) : ""}
      ${entries.length ? entries.map(row).join("") : `<p class="admin-empty">No entries yet.</p>`}
      ${othersHTML}`;
    qaBind();
    indexSelUpdate();
  }

  /* —— Select many entries and put them in a folder at once —— */
  R.indexSel = new Set();
  R.indexLast = "";
  R.indexNote = "";

  function bulkBarHTML(releases) {
    const note = R.indexNote;
    R.indexNote = "";
    return `
      <section class="idx-bulk" id="idxBulk" aria-label="Move entries to a folder">
        <div class="idx-bulk__row">
          <button type="button" class="btn" data-rel="index-sel" data-mode="all">Select all</button>
          <button type="button" class="btn" data-rel="index-sel" data-mode="unfiled">Select not in a folder</button>
          <button type="button" class="btn" data-rel="index-sel" data-mode="none">Clear</button>
          <span class="idx-bulk__count" id="idxCount" role="status" aria-live="polite">0 selected</span>
        </div>
        <div class="idx-bulk__row">
          <select id="idxFolder" aria-label="Folder for the selected entries">
            <option value="">Choose a folder…</option>
            <option value="__none">None, stands on its own</option>
            ${releases.map(r => `<option value="${esc(r.id)}">${esc(releaseLabel(r))} — ${esc(r.title || "Untitled")}</option>`).join("")}
          </select>
          <button type="button" class="btn btn--primary" id="idxApply" data-rel="index-bulk" disabled>Move selected</button>
        </div>
        <p class="rel-note idx-bulk__note" id="idxNote" role="status">${esc(note)}</p>
      </section>`;
  }

  // Redraw the count and the Move button, and tick the right boxes.
  function indexSelUpdate() {
    const count = document.getElementById("idxCount");
    if (!count) return;
    document.querySelectorAll('[data-rel="index-pick"]').forEach(box => { box.checked = R.indexSel.has(box.dataset.id); });
    const n = R.indexSel.size;
    count.textContent = `${n} selected`;
    const folder = (document.getElementById("idxFolder") || {}).value;
    const apply = document.getElementById("idxApply");
    if (!apply) return;
    apply.disabled = !(n && folder);
    apply.textContent = !n ? "Move selected" : !folder ? `${n} selected: pick a folder` : folder === "__none" ? `Take ${n} out of their folders` : `Move ${n} to this folder`;
  }

  // A click on a box. Shift-click picks everything between it and the last box clicked.
  function indexPick(box, e) {
    const ids = [...document.querySelectorAll('[data-rel="index-pick"]')].map(b => b.dataset.id);
    const id = box.dataset.id;
    if (e.shiftKey && R.indexLast && ids.includes(R.indexLast)) {
      const a = ids.indexOf(R.indexLast), b = ids.indexOf(id);
      ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => (box.checked ? R.indexSel.add(x) : R.indexSel.delete(x)));
    } else {
      box.checked ? R.indexSel.add(id) : R.indexSel.delete(id);
    }
    R.indexLast = id;
    indexSelUpdate();
  }

  function indexSelect(mode) {
    R.indexSel = new Set();
    if (mode !== "none") {
      studyState.studies.filter(s => s.kind && (mode === "all" || !s.relatedDropId)).forEach(s => R.indexSel.add(s.id));
    }
    R.indexLast = "";
    indexSelUpdate();
  }

  async function indexBulkAttach() {
    const choice = (document.getElementById("idxFolder") || {}).value;
    const picked = studyState.studies.filter(s => R.indexSel.has(s.id));
    if (!choice || !picked.length) return;
    const folder = choice === "__none" ? "" : choice;
    const release = (R.indexReleases || []).find(r => r.id === folder);
    const where = folder ? `${release ? releaseLabel(release) : "the folder"}` : "no folder";
    const apply = document.getElementById("idxApply");
    const note = document.getElementById("idxNote");
    let done = 0;
    try {
      for (const s of picked) {
        if (apply) { apply.disabled = true; apply.textContent = `Saving ${done + 1} of ${picked.length}…`; }
        await setSetFolder(s.id, folder, folderCaptionFor(adminMain, s.id));
        done++;
      }
    } catch (err) {
      // Stop at the first failure and say how far it got. Saved entries stay saved.
      if (note) note.textContent = `Stopped after ${done} of ${picked.length}: ${err.message || "could not save"}. The ones before it are saved.`;
      indexSelUpdate();
      return;
    }
    R.indexSel = new Set();
    R.indexNote = `${done} entr${done === 1 ? "y" : "ies"} now in ${where}.`;
    await renderIndex();
  }

  async function indexToggle(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (!s) return;
    if (s.status !== "published" && !(s.images || []).length) { alert("Add at least one image before publishing."); return; }
    s.status = s.status === "published" ? "draft" : "published";
    if (s.status === "published") s.publishedAt = new Date().toISOString();
    await D().upsertStudy(s);
    await renderIndex();
  }

  async function indexDelete(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (!s) return;
    if (!confirm(`Delete "${s.title || "this entry"}" for good?${s.kind ? " Its link will stop working." : ""}`)) return;
    await D().deleteStudy(id);
    await renderIndex();
  }

  async function indexCopy(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (!s || !s.slug) return;
    const link = `${location.origin}/index/${s.slug}`;
    try { await navigator.clipboard.writeText(link); alert("Link copied:\n" + link); }
    catch (e) { window.prompt("Copy this link:", link); }
  }

  /* ============================================================
     Quick add: the Instagram-native way to make an Index entry.
     A pasted post link fills the photo, handle and caption by itself and
     stays on the entry. Or drop, tap or paste a photo. Then one line of
     caption and Publish. Works the same from a computer (drag, drop, paste)
     and an iPhone (tap, choose from Photos).
     ============================================================ */
  const QA_BLANK = () => ({ link: "", handle: "", caption: "", images: [], busy: "", note: "", bad: false, scrapedFor: "" });
  R.qa = QA_BLANK();

  function quickAddHTML() {
    return `
      <section class="qa" id="qaBox" aria-label="Quick add">
        <div class="field qa__link">
          <label for="qaLink">Instagram post link</label>
          <div class="qa__linkrow">
            <input id="qaLink" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
                   placeholder="Paste an Instagram post link" />
            <button type="button" class="btn" data-rel="qa-fetch">Get photo</button>
          </div>
        </div>
        <p class="qa__or" aria-hidden="true">or</p>
        <label class="qa__drop" id="qaDrop" for="qaFiles">
          <span class="qa__drop-main">Drop photos here</span>
          <span class="qa__drop-sub">Tap to choose from Photos or your computer. You can also paste a photo. Saved as the largest 4:5 that fits.</span>
          <input type="file" id="qaFiles" accept="image/*,.heic,.heif" multiple hidden data-rel-file="qa-add" />
        </label>
        <div class="qa__thumbs" id="qaThumbs"></div>
        <div class="qa__two">
          <div class="field"><label for="qaHandle">Instagram</label>
            <input id="qaHandle" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="@handle" /></div>
          <div class="field"><label for="qaCaption">Caption</label>
            <input id="qaCaption" type="text" maxlength="280" autocomplete="off" placeholder="One line on why you picked it" /></div>
        </div>
        <p class="qa__status" id="qaStatus" role="status" aria-live="polite"></p>
        <div class="qa__actions">
          <button type="button" class="btn btn--primary" id="qaPublish" data-rel="qa-save" data-status="published">Publish</button>
          <button type="button" class="btn" id="qaDraft" data-rel="qa-save" data-status="draft">Save draft</button>
          <button type="button" class="btn" data-rel="index-new">Full form</button>
        </div>
      </section>`;
  }

  // Writes the state onto the card without redrawing it, so typing and focus
  // are never lost while a photo uploads.
  function qaPaint() {
    const q = R.qa;
    const box = document.getElementById("qaBox");
    if (!box) return;
    const put = (id, value) => { const el = document.getElementById(id); if (el && el.value !== value) el.value = value; };
    put("qaLink", q.link); put("qaHandle", q.handle); put("qaCaption", q.caption);
    document.getElementById("qaThumbs").innerHTML = q.images.map((url, i) => `
      <figure class="qa__thumb${i === 0 ? " qa__thumb--cover" : ""}">
        <img src="${esc(url)}" alt="" />
        <button type="button" class="qa__x" data-rel="qa-remove" data-i="${i}" aria-label="Remove photo">×</button>
      </figure>`).join("");
    const status = document.getElementById("qaStatus");
    status.textContent = q.busy || q.note;
    status.classList.toggle("qa__status--bad", !q.busy && q.bad);
    box.classList.toggle("qa--busy", !!q.busy);
    ["qaPublish", "qaDraft"].forEach(id => { const b = document.getElementById(id); if (b) b.disabled = !!q.busy; });
  }

  function qaSay(note, bad) { R.qa.note = note || ""; R.qa.bad = !!bad; qaPaint(); }
  function qaBusy(text) { R.qa.busy = text || ""; qaPaint(); }

  async function qaAddFiles(files) {
    const list = Array.from(files || []).filter(f => /^image\//i.test(f.type) || /\.(heic|heif)$/i.test(f.name || ""));
    if (!list.length) { qaSay("Those are not photos.", true); return; }
    qaSay("");
    for (let i = 0; i < list.length; i++) {
      qaBusy(list.length > 1 ? `Uploading ${i + 1} of ${list.length}…` : "Uploading…");
      try { R.qa.images.push(await uploadImageFile(list[i], { crop45: true })); }
      catch (e) { qaBusy(""); qaSay(e.message || "Upload failed.", true); return; }
    }
    qaBusy("");
  }

  // Reads the pasted post: the photo is uploaded to poda's own storage, since
  // Instagram's image links expire, and the link itself is kept on the entry.
  async function qaFetchPost() {
    const q = R.qa;
    const raw = q.link.trim();
    if (!raw) { qaSay("Paste an Instagram post link first.", true); return; }
    const post = cleanPostLink(raw);
    if (!post) { qaSay("That is not an Instagram post link. It should look like instagram.com/p/…", true); return; }
    q.link = post;
    if (q.scrapedFor === post) { qaPaint(); return; }
    qaSay("");
    qaBusy("Reading the post…");
    let res;
    try { res = await D().adminPost("/api/ig-fetch", { url: post }); }
    catch (e) { res = { ok: false, error: e.message || "Could not reach the server." }; }
    q.scrapedFor = post;
    if (!res.ok && !res.link) {
      qaBusy("");
      qaSay(`${res.error || "Could not read that post."} The link is kept. Add the photo by hand.`, true);
      return;
    }
    if (res.handle && !q.handle.trim()) q.handle = "@" + res.handle;
    if (res.caption && !q.caption.trim()) q.caption = res.caption.slice(0, 200);
    if (res.image) {
      qaBusy("Saving the photo…");
      try {
        const blob = await (await fetch(res.image)).blob();
        const ext = (res.mime || "image/jpeg").split("/")[1].replace("jpeg", "jpg");
        q.images.push(await uploadImageFile(new File([blob], `instagram.${ext}`, { type: res.mime || "image/jpeg" })));   // kept exactly as posted, no crop
        qaBusy("");
        qaSay("Got the photo from the post. The link stays with the entry.");
        return;
      } catch (e) { /* falls through to the plain message */ }
    }
    qaBusy("");
    qaSay(`Could not get the photo${res.why ? `: ${res.why}` : ""}. The link is kept: drop the photo or a screenshot of it.`, true);
  }

  async function qaSave(status) {
    const q = R.qa;
    if (q.busy) return;
    const handle = cleanHandle(q.handle);
    if (handle === null) { qaSay("That is not an Instagram handle. Use @name.", true); return; }
    const post = cleanPostLink(q.link);
    if (post === null) { qaSay("That is not an Instagram post link. It should look like instagram.com/p/…", true); return; }
    if (!q.images.length && !post) { qaSay("Add a photo or paste a post link.", true); return; }
    if (status === "published" && !q.images.length) { qaSay("Add the photo before publishing. Save as a draft to keep the link for now.", true); return; }

    const id = genId("study");
    const caption = q.caption.trim();
    const title = handle || caption.slice(0, 40) || "Untitled";
    const entry = {
      id, title, framing: caption, date: new Date().toISOString().slice(0, 10), status,
      coverImage: q.images[0] || "", images: q.images.slice(), captions: q.images.map(() => ""),
      relatedNoteId: "", relatedDropId: "", studyNumber: "",
      kind: "brand", instagram: handle, credit: "", sourceUrl: post,
      slug: makeSlug(title, id), releaseOrder: R.data ? R.data.studies.length : 0
    };
    qaBusy("Saving…");
    try { await D().upsertStudy(entry); }
    catch (e) { qaBusy(""); qaSay(e.message || "Could not save.", true); return; }
    studyState.studies.unshift(entry);
    R.qa = QA_BLANK();
    await renderIndex();
    R.qa.note = status === "published" ? "Published. Copy its link below." : "Saved as a draft.";
    qaPaint();
  }

  function qaBind() {
    const box = document.getElementById("qaBox");
    if (!box) return;
    const link = document.getElementById("qaLink");
    link.addEventListener("input", () => { R.qa.link = link.value; });
    // Pasting a link starts reading it at once, no button needed.
    link.addEventListener("paste", () => setTimeout(() => { R.qa.link = link.value; qaFetchPost(); }, 0));
    link.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); R.qa.link = link.value; qaFetchPost(); } });
    document.getElementById("qaHandle").addEventListener("input", e => { R.qa.handle = e.target.value; });
    document.getElementById("qaCaption").addEventListener("input", e => { R.qa.caption = e.target.value; });
    document.getElementById("qaCaption").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); qaSave("published"); } });

    // Drag and drop from a computer.
    const drop = document.getElementById("qaDrop");
    ["dragenter", "dragover"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add("qa__drop--over"); }));
    ["dragleave", "drop"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove("qa__drop--over"); }));
    drop.addEventListener("drop", e => {
      const text = e.dataTransfer && e.dataTransfer.getData("text/uri-list");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) qaAddFiles(e.dataTransfer.files);
      else if (text && cleanPostLink(text)) { R.qa.link = text.split("\n")[0].trim(); qaPaint(); qaFetchPost(); }
    });
    qaPaint();
  }

  // Paste a photo or a post link anywhere on the Index page.
  document.addEventListener("paste", e => {
    if (!document.getElementById("qaBox") || !e.clipboardData) return;
    const files = Array.from(e.clipboardData.files || []).filter(f => /^image\//i.test(f.type));
    if (files.length) { e.preventDefault(); qaAddFiles(files); return; }
    const tag = (e.target && e.target.tagName) || "";
    if (/^(INPUT|TEXTAREA)$/.test(tag)) return;
    const text = e.clipboardData.getData("text");
    if (cleanPostLink(text)) { e.preventDefault(); R.qa.link = text.trim(); qaPaint(); qaFetchPost(); }
  });

  /* —— Existing note / set pickers —— */
  function openNotePicker() {
    R.modal = { kind: "picker" };
    R.pickSel = new Set();
    const id = R.data.release.id;
    const open = R.data.release.status !== "draft";
    const rows = noteState.notes.filter(n => n.folderId !== id).map(n => {
      const other = n.folderId ? "In another release — attaching moves it" : "Standalone";
      return `
        <div class="rel-row">
          <label class="rel-pick"><input type="checkbox" data-rel="pick-check" data-id="${esc(n.id)}" data-free="${n.folderId ? "0" : "1"}" aria-label="Select ${esc(n.title || "this note")}" /></label>
          <div class="rel-row__main">
            <p class="rel-row__title">${esc(n.title || "Untitled")}</p>
            <p class="rel-row__meta">${chip(n.status === "published" ? "Published" : "Draft", n.status === "published")} ${esc(other)}</p>
          </div>
          <button type="button" class="btn" data-rel="attach-note" data-id="${esc(n.id)}">Attach</button>
        </div>`;
    }).join("") || `<p class="rel-note">No other notes. Write a new one instead.</p>`;
    openModalHTML("Attach an existing note", `
      ${open ? "" : `<p class="rel-note">This release is still a draft: a published note you attach stays hidden from the public until the release is opened.</p>`}
      ${pickBarHTML()}${rows}`, pickFootHTML("attach-notes"));
    pickUpdate();
  }

  /* —— Tick several in a picker and attach them together —— */
  function pickBarHTML() {
    return `
      <div class="idx-bulk idx-bulk--modal">
        <div class="idx-bulk__row">
          <button type="button" class="btn" data-rel="pick-all">Select all</button>
          <button type="button" class="btn" data-rel="pick-none">Clear</button>
          <button type="button" class="btn" data-rel="pick-unfiled">Select standalone</button>
          <span class="idx-bulk__count" id="pickCount" role="status" aria-live="polite">0 selected</span>
        </div>
        <p class="rel-note idx-bulk__note" id="pickNote" role="status"></p>
      </div>`;
  }
  function pickFootHTML(act) {
    return `<button type="button" class="btn" data-rel="close-modal">Close</button>
      <button type="button" class="btn btn--primary" id="pickApply" data-rel="${act}" disabled>Attach selected</button>`;
  }
  function pickUpdate() {
    const n = R.pickSel.size;
    modalContent.querySelectorAll('[data-rel="pick-check"]').forEach(b => { b.checked = R.pickSel.has(b.dataset.id); });
    const c = modalContent.querySelector("#pickCount"); if (c) c.textContent = `${n} selected`;
    const a = modalContent.querySelector("#pickApply");
    if (a) { a.disabled = !n; a.textContent = n ? `Attach ${n} to this release` : "Attach selected"; }
  }
  function pickClick(el, e) {
    const ids = [...modalContent.querySelectorAll('[data-rel="pick-check"]')].map(b => b.dataset.id);
    if (e.shiftKey && R.pickLast && ids.includes(R.pickLast)) {
      const a = ids.indexOf(R.pickLast), b = ids.indexOf(el.dataset.id);
      ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => (el.checked ? R.pickSel.add(x) : R.pickSel.delete(x)));
    } else {
      el.checked ? R.pickSel.add(el.dataset.id) : R.pickSel.delete(el.dataset.id);
    }
    R.pickLast = el.dataset.id;
    pickUpdate();
  }
  function pickSelect(mode) {
    R.pickSel = new Set();
    modalContent.querySelectorAll('[data-rel="pick-check"]').forEach(b => {
      if (mode === "all" || (mode === "unfiled" && b.dataset.free === "1")) R.pickSel.add(b.dataset.id);
    });
    R.pickLast = "";
    pickUpdate();
  }
  async function attachMany(kind) {
    const ids = [...R.pickSel];
    if (!ids.length) return;
    const note = modalContent.querySelector("#pickNote");
    const apply = modalContent.querySelector("#pickApply");
    let done = 0;
    try {
      for (const id of ids) {
        if (apply) { apply.disabled = true; apply.textContent = `Saving ${done + 1} of ${ids.length}…`; }
        if (kind === "set") {
          const s = studyState.studies.find(x => x.id === id);
          if (s && s.releaseOrder === undefined) s.releaseOrder = R.data.studies.length + done;
          await setSetFolder(id, R.data.release.id, folderCaptionFor(modalContent, id));
          await logEvent("set_attached", { id });
        } else {
          await setNoteFolder(id, R.data.release.id);
          await logEvent("note_attached", { id });
        }
        done++;
      }
    } catch (err) {
      if (note) note.textContent = `Stopped after ${done} of ${ids.length}: ${err.message || "could not save"}. The ones before it are saved.`;
      pickUpdate();
      return;
    }
    closeRelModal();
    await renderWorkspace();
    setNotice(`Attached ${done} ${kind === "set" ? (done === 1 ? "entry" : "entries") : (done === 1 ? "note" : "notes")} to this release.`);
  }

  function openSetPicker() {
    R.modal = { kind: "picker" };
    R.pickSel = new Set();
    const id = R.data.release.id;
    const rows = studyState.studies.filter(s => s.relatedDropId !== id).map(s => `
      <div class="rel-row">
        <label class="rel-pick"><input type="checkbox" data-rel="pick-check" data-id="${esc(s.id)}" data-free="${s.relatedDropId ? "0" : "1"}" aria-label="Select ${esc(s.title || "this entry")}" /></label>
        <div class="rel-row__main">
          <p class="rel-row__title">${esc(s.title || "Untitled")}</p>
          <p class="rel-row__meta">${chip(s.status === "published" ? "Published" : "Draft", s.status === "published")}
            ${(s.images || []).length} images · ${s.relatedDropId ? "In another release — attaching moves it" : "Standalone"}</p>
          <label class="rel-picker-caption">Folder caption (optional)<input maxlength="280" data-folder-caption="${esc(s.id)}" placeholder="Short observation" /></label>
        </div>
        <button type="button" class="btn" data-rel="attach-set" data-id="${esc(s.id)}">Attach</button>
      </div>`).join("") || `<p class="rel-note">No other index sets. Create a new one instead.</p>`;
    openModalHTML("Attach existing index entries", pickBarHTML() + rows, pickFootHTML("attach-sets"));
    pickUpdate();
  }

  async function attachNote(id) {
    await setNoteFolder(id, R.data.release.id);
    await logEvent("note_attached", { id });
    closeRelModal();
    await renderWorkspace();
  }

  async function attachSet(id) {
    const s = studyState.studies.find(x => x.id === id);
    if (s && s.releaseOrder === undefined) s.releaseOrder = R.data.studies.length;
    await setSetFolder(id, R.data.release.id, folderCaptionFor(modalContent, id));
    await logEvent("set_attached", { id });
    closeRelModal();
    await renderWorkspace();
  }

  /* —— Products: the pick board (pickboard.js) replaces the old text-only pop-up —— */
  function openPickBoard() {
    window.PodaPickBoard.open(R.data.release, {
      onClose: async count => {
        await renderWorkspace();
        if (count) setNotice(`Added ${count} ${count === 1 ? "piece" : "pieces"} to this release.`);
      }
    });
  }

  /* —— Placement: editorial copy and hero image —— */
  function openPlacementModal(id) {
    const p = R.data.placements.find(x => x.id === id);
    if (!p) return;
    const pr = p.products || {};
    const images = (pr.product_images || []).slice().sort((a, b) => a.position - b.position);
    R.modal = { kind: "placement", id, hero: p.hero_image_id || "" };
    const grid = images.length ? images.map(im => `
      <label class="rel-img${p.hero_image_id === im.id ? " rel-img--cover" : ""}">
        <img src="${esc(A().productImageUrl(im.path))}" alt="" />
        <span><input type="radio" name="relHero" value="${esc(im.id)}" ${p.hero_image_id === im.id ? "checked" : ""} /> Hero</span>
      </label>`).join("") : `<p class="rel-note">This product has no photos.</p>`;
    openModalHTML("Edit copy and hero image", `
      <p class="rel-note">The seller wrote: “${esc(pr.title || "")}”. Leave a field empty to use the seller's own text.</p>
      <div class="field field--full"><label for="relPlTitle">Editorial title</label>
        <input id="relPlTitle" type="text" value="${esc(p.editorial_title || "")}" /></div>
      <div class="field field--full"><label for="relPlCopy">Editorial copy</label>
        <textarea id="relPlCopy" rows="4">${esc(p.editorial_copy || "")}</textarea></div>
      <div class="field field--full"><label>Hero image</label>
        <div class="rel-img-grid">${grid}</div>
        ${images.length ? `<button type="button" class="btn" data-rel="clear-hero" style="margin-top:8px;">Use the first photo</button>` : ""}</div>
      <p class="field-error" id="relModalError" hidden></p>`,
      `<button type="button" class="btn" data-rel="close-modal">Cancel</button>
       <button type="button" class="btn btn--primary" data-rel="save-placement">Save</button>`);
  }

  async function savePlacement() {
    const m = R.modal;
    const picked = document.querySelector('input[name="relHero"]:checked');
    try {
      await A().updatePlacement(m.id, {
        editorial_title: document.getElementById("relPlTitle").value.trim(),
        editorial_copy: document.getElementById("relPlCopy").value.trim(),
        hero_image_id: picked ? picked.value : (m.hero || "")
      });
    } catch (e) { modalError(e.message || "Could not save."); return; }
    closeRelModal();
    await renderWorkspace();
  }

  /* ============================================================
     Settings tab: details, visibility, drop schedule, readiness
     ============================================================ */
  function zoneSelectHTML(selected) {
    const z = T() ? T().zoneList() : { common: ["UTC"], rest: [] };
    const opt = name => `<option value="${esc(name)}"${name === selected ? " selected" : ""}>${esc(name.replace(/_/g, " "))}</option>`;
    return `<select id="relTz">
      <optgroup label="Common">${z.common.map(opt).join("")}</optgroup>
      ${z.rest.length ? `<optgroup label="All timezones">${z.rest.map(opt).join("")}</optgroup>` : ""}
    </select>`;
  }

  function readinessItems(d) {
    const r = d.release;
    const products = d.placements;
    const held = products.filter(p => { const pr = p.products || {}; return !(pr.state === "accepted" && pr.is_available && !pr.is_hidden); }).length;
    const due = r.publish_at ? Date.parse(r.publish_at) : NaN;
    return [
      { ok: r.number != null, required: true, text: "Release number set" },
      { ok: !!String(r.title || "").trim(), required: true, text: "Title set" },
      { ok: products.length > 0, required: true, text: `At least one product selected (${products.length})` },
      { ok: held === 0, required: false, text: held ? `${held} selected product${held === 1 ? " is" : "s are"} on hold or unavailable` : "All selected products are available" },
      { key: "drop", ok: Number.isFinite(due) || !!r.launched_at, required: true, text: "Drop time set" },
      { ok: !!String(r.standfirst || "").trim(), required: false, text: "Introduction written" },
      { ok: !!r.cover_image, required: false, text: "Cover image added" }
    ];
  }

  // Required items that must hold before scheduling or launching. The drop
  // time itself is excluded: it is what scheduling sets.
  function readyToSchedule(d) {
    return readinessItems(d).filter(c => c.required && c.key !== "drop").every(c => c.ok);
  }

  function launchStatusHTML(d) {
    const r = d.release;
    const zone = r.drop_timezone || (T() ? T().browserZone() : "UTC");
    const st = stateOf(r);
    if (r.status === "archived") return `<p class="rel-note"><strong>Archived.</strong> Not in Shop.</p>`;
    if (r.launched_at) {
      return `<p class="rel-note"><strong>Launched manually</strong> ${esc(fmtZone(r.launched_at, zone))}. ${d.shopId === r.id ? "In Shop now." : "Since replaced in Shop by a newer drop."}</p>`;
    }
    if (st.key === "dropped") {
      return `<p class="rel-note"><strong>Dropped</strong> ${esc(fmtZone(r.publish_at, zone))}. ${d.shopId === r.id ? "Its products are in Shop now." : "Since replaced in Shop by a newer drop."}</p>`;
    }
    if (st.key === "scheduled") {
      const ms = Date.parse(r.publish_at) - Date.now();
      const hrs = Math.max(0, Math.floor(ms / 3600000));
      const when = hrs >= 48 ? `${Math.floor(hrs / 24)} days` : `${hrs}h ${Math.max(0, Math.floor((ms % 3600000) / 60000))}m`;
      return `<p class="rel-note"><strong>Scheduled</strong> for ${esc(fmtZone(r.publish_at, zone))} (in ${when}). Its products will appear in Shop automatically at that moment — no further action. Shop currently shows ${d.shop ? esc(releaseLabel(d.shop)) : "no release"}.</p>`;
    }
    return `<p class="rel-note"><strong>Not scheduled.</strong> Nothing from this release's products is public. Set a drop time below.</p>`;
  }

  function renderSettingsTab(body) {
    const d = R.data;
    const r = d.release;
    const st = stateOf(r);
    const zone = r.drop_timezone || (T() ? T().browserZone() : "UTC");
    const localValue = r.publish_at && T() ? T().utcToZonedLocal(r.publish_at, zone) : "";
    const checks = readinessItems(d);
    const requiredOk = readyToSchedule(d);
    const dropped = st.dropped;
    const canSchedule = requiredOk && r.status !== "archived" && !dropped;

    body.innerHTML = `
      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Release details</span></div>
        <form class="form-card" id="relDetailsForm" novalidate>
          <div class="field-grid">
            ${textField("Release number", "number", r.number ?? "", { id: "relNumber", type: "number" })}
            ${textField("Title", "title", r.title || "", { id: "relTitle", full: true })}
            <div class="field field--full"><label for="relStandfirst">Introduction</label>
              <textarea id="relStandfirst" rows="3">${esc(r.standfirst || "")}</textarea></div>
          </div>
          <div class="field field--full">
            <label>Cover image</label>
            ${r.cover_image ? `<div class="rel-img" style="max-width:220px;margin-bottom:8px;"><img src="${esc(r.cover_image)}" alt="" /></div>` : `<p class="rel-note">No cover image.</p>`}
            <input type="file" accept="image/*" data-rel-file="cover" />
            ${r.cover_image ? `<button type="button" class="btn" data-rel="remove-cover" style="margin-top:8px;">Remove cover</button>` : ""}
          </div>
          <button type="button" class="btn btn--primary" data-rel="save-details">Save details</button>
        </form>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Editorial visibility</span></div>
        <p class="rel-note">Opening a release makes its page public so published notes, index sets and updates can appear as you add them. It does <strong>not</strong> publish products, and each item still needs its own Publish.</p>
        <div class="rel-actions" style="margin-top:10px;">
          ${r.status === "draft"
            ? `<button type="button" class="btn btn--primary" data-rel="open-release">Open release to the public</button>`
            : (r.status !== "archived" && !r.publish_at && !r.launched_at
                ? `<button type="button" class="btn" data-rel="to-draft">Return to draft (private)</button>` : "")}
          ${r.status !== "archived" ? `<button type="button" class="btn" data-rel="archive">Archive release</button>` : `<button type="button" class="btn" data-rel="unarchive">Reopen from archive</button>`}
          ${r.is_working ? "" : `<button type="button" class="btn" data-rel="make-working">Make this the working release</button>`}
        </div>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Product drop</span></div>
        ${launchStatusHTML(d)}
        <ul class="rel-check">${checks.map(c => `<li class="${c.ok ? "ok" : ""}">${esc(c.text)}${c.required ? "" : " (recommended)"}</li>`).join("")}</ul>
        ${dropped ? "" : `
        <div class="field-grid" style="margin-top:12px;">
          <div class="field"><label for="relDropAt">Drop date and time</label>
            <input type="datetime-local" id="relDropAt" value="${esc(localValue)}" /></div>
          <div class="field"><label for="relTz">Timezone</label>${zoneSelectHTML(zone)}</div>
        </div>
        <p class="rel-note">Entered in the timezone above and stored as UTC. Visitors see it in this same timezone. The database opens the drop at that moment; nothing needs to be done on the day.</p>
        <div class="rel-actions" style="margin-top:10px;">
          <button type="button" class="btn btn--primary" data-rel="schedule-drop" ${canSchedule ? "" : "disabled"}>${r.publish_at ? "Reschedule drop" : "Schedule drop"}</button>
          ${r.publish_at ? `<button type="button" class="btn" data-rel="cancel-drop">Cancel scheduled drop</button>` : ""}
          <button type="button" class="btn btn--danger" data-rel="launch-now" ${requiredOk && r.status !== "archived" ? "" : "disabled"}>Launch now (manual)</button>
        </div>
        ${canSchedule ? "" : `<p class="rel-note">Complete the required items above to schedule or launch.</p>`}`}
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Email subscribers</span></div>
        <p class="rel-note">Nothing is emailed on its own, except the drop reminders you schedule below. Every email can be previewed, and sent to you first, before it goes to subscribers.</p>
        <div class="rel-actions" style="margin-top:10px;">
          <button type="button" class="btn btn--primary" data-rel="email-drop" ${dropped && r.status !== "archived" ? "" : "disabled"}>Email: the drop is live…</button>
        </div>
        ${dropped && r.status !== "archived" ? "" : `<p class="rel-note">The drop email unlocks once the drop is open.</p>`}
        ${!dropped && r.publish_at && r.status !== "draft" && r.status !== "archived"
          ? `<div id="relReminders" class="rel-reminders"><p class="rel-note">Checking reminders…</p></div>`
          : (dropped ? "" : `<p class="rel-note">Reminders appear once the release is open and has a drop date.</p>`)}
        <p class="rel-note">Index sets: use Email on a published set under Contents. Market Notes: use Send in the Market Notes list.</p>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Delete release</span></div>
        ${A().canDeleteRelease(r)
          ? `<p class="rel-note">This release has never been public, so it can be deleted. Its notes and index sets are kept as private drafts. Products stay in inventory. Its updates and activity log are removed.</p>
             <div class="rel-actions" style="margin-top:10px;"><button type="button" class="btn btn--danger" data-rel="delete-release">Delete release</button></div>`
          : `<p class="rel-note">This release has been public, scheduled or archived. Deleting it takes it out of Shop and the Archive and its link stops working. Products stay in inventory, notes and index sets are kept as private drafts so visitors no longer see them, and orders already placed are kept. Its updates and activity log are removed. <strong>Archive release</strong> keeps a record instead. You will be asked to type the title to confirm.</p>
             <div class="rel-actions" style="margin-top:10px;"><button type="button" class="btn btn--danger" data-rel="delete-release">Delete release…</button></div>`}
      </section>`;
    if (document.getElementById("relReminders")) loadReminders();
  }

  /* ============================================================
     Email subscribers: preview, send to me, send to everyone, and the two
     timed drop reminders. The Worker builds and sends the emails
     (/api/release-send, /api/release-reminders); this is only the screen.
     ============================================================ */
  const EM = { state: null };   // the open email window

  const EMAIL_TITLES = {
    drop: "Email: the drop is live",
    index: "Email: Index set",
    reminder_morning: "Reminder: morning of the drop",
    reminder_soon: "Reminder: 30 minutes before"
  };

  function emailBody(extra) {
    const s = EM.state;
    return { kind: s.kind, editId: s.editId, studyId: s.studyId || undefined, ...extra };
  }

  async function openEmailModal(kind, studyId) {
    EM.state = { kind, editId: R.data.release.id, studyId: studyId || "", phase: "loading", preview: null, error: "", result: null, confirmText: "", prior: null };
    drawEmailModal();
    let res;
    try { res = await D().adminPost("/api/release-send", emailBody({ mode: "preview" })); }
    catch (e) { res = { ok: false, error: e.message }; }
    if (!EM.state) return;   // closed while loading
    if (res.ok) { EM.state.phase = "preview"; EM.state.preview = res; }
    else { EM.state.phase = "error"; EM.state.error = res.error || "Could not build the preview."; }
    drawEmailModal();
  }

  function drawEmailModal() {
    const s = EM.state;
    if (!s) return;
    const isReminder = s.kind.startsWith("reminder");
    let body = "";
    let foot = `<button type="button" class="btn" data-rel="close-modal">Close</button>`;

    if (s.phase === "loading") {
      body = `<p class="send-note-meta">Building the preview…</p>`;
    } else if (s.phase === "error") {
      body = `<p class="field-error">${esc(s.error)}</p>`;
    } else {
      const p = s.preview;
      const over = p.dailyLimit !== null && p.usedToday + p.recipients > p.dailyLimit;
      body = `
        <div class="send-preview">
          <p class="send-preview__meta">Subject: <strong>${esc(p.subject)}</strong></p>
          <p class="send-preview__meta">Inbox preview line: <strong>${esc(p.preheader)}</strong></p>
          <iframe class="send-frame" title="Email preview" sandbox srcdoc="${esc(p.html)}"></iframe>
          ${(p.warnings || []).map(w => `<p class="field-error">${esc(w)}</p>`).join("")}
        </div>`;

      if (s.phase === "preview" || s.phase === "testing") {
        body += `
          ${isReminder
            ? `<p class="send-note-meta">Reminders go out on their own at the times set on the release page. Send yourself a test to see how it lands.</p>`
            : `<p class="send-note-meta">${p.recipients} active subscriber${p.recipients === 1 ? "" : "s"} would receive this.${p.dailyLimit !== null ? ` ${p.usedToday} of ${p.dailyLimit} emails used today.` : ""}</p>`}
          ${over && !isReminder ? `<p class="field-error">Sending now would pass today's limit of ${p.dailyLimit}. Some would not be delivered.</p>` : ""}
          ${s.error ? `<p class="field-error">${esc(s.error)}</p>` : ""}
          ${s.result && s.result.mode === "test" ? `<p class="field-success">Test sent to ${esc(s.result.to || "")}.</p>` : ""}`;
        foot = `
          <button type="button" class="btn" data-rel="close-modal">Close</button>
          <button type="button" class="btn" data-rel="email-test" ${s.phase === "testing" ? "disabled" : ""}>${s.phase === "testing" ? "Sending…" : "Send test to me"}</button>
          ${isReminder ? "" : `<button type="button" class="btn btn--primary" data-rel="email-start" ${over ? "disabled" : ""}>Send to ${p.recipients} subscriber${p.recipients === 1 ? "" : "s"}…</button>`}`;
      } else if (s.phase === "confirm") {
        body += `
          <div class="send-confirm">
            <p class="send-confirm__warning">This sends a real email to <strong>${p.recipients}</strong> active subscriber${p.recipients === 1 ? "" : "s"}. This cannot be undone.</p>
            <label class="field field--full"><span>Type SEND to confirm</span>
              <input type="text" id="emailConfirmInput" autocomplete="off" value="${esc(s.confirmText)}" /></label>
            ${s.prior ? `<p class="field-error">Already sent on ${esc(new Date(s.prior.created_at).toLocaleString())} (${s.prior.succeeded}/${s.prior.attempted} delivered).
              <label style="display:block;margin-top:6px;"><input type="checkbox" id="emailOverride" /> Send again anyway</label></p>` : ""}
            ${s.error ? `<p class="field-error">${esc(s.error)}</p>` : ""}
          </div>`;
        foot = `
          <button type="button" class="btn" data-rel="email-cancel">Back</button>
          <button type="button" class="btn btn--primary" id="emailConfirmBtn" data-rel="email-confirm" disabled>Confirm and send</button>`;
      } else if (s.phase === "sending") {
        body += `<p class="send-note-meta">Sending…</p>`;
        foot = "";
      } else if (s.phase === "done") {
        const r = s.result || {};
        body += `<p class="field-success">Sent: ${r.succeeded || 0} delivered, ${r.failed || 0} failed.</p>`;
      }
    }
    openModalHTML(EMAIL_TITLES[s.kind] || "Email", body, foot);
    const box = document.getElementById("emailConfirmInput");
    if (box) { box.focus(); syncEmailConfirm(); }
  }

  function syncEmailConfirm() {
    const input = document.getElementById("emailConfirmInput");
    const btn = document.getElementById("emailConfirmBtn");
    if (input && btn) btn.disabled = input.value.trim() !== "SEND";
  }

  async function emailTest() {
    const s = EM.state;
    s.phase = "testing"; s.error = ""; s.result = null;
    drawEmailModal();
    let res;
    try { res = await D().adminPost("/api/release-send", emailBody({ mode: "test" })); }
    catch (e) { res = { ok: false, error: e.message }; }
    if (!EM.state) return;
    s.phase = "preview";
    if (res.ok) s.result = { mode: "test", to: res.to }; else s.error = res.error || "Test send failed.";
    drawEmailModal();
  }

  async function emailBroadcast() {
    const s = EM.state;
    const override = !!(document.getElementById("emailOverride") || {}).checked;
    s.phase = "sending"; s.error = "";
    drawEmailModal();
    let res;
    try { res = await D().adminPost("/api/release-send", emailBody({ mode: "broadcast", confirm: "SEND", override })); }
    catch (e) { res = { ok: false, error: e.message }; }
    if (!EM.state) return;
    if (res.httpStatus === 409 && res.priorSend) { s.phase = "confirm"; s.prior = res.priorSend; s.error = res.error; }
    else if (!res.ok) { s.phase = "confirm"; s.error = res.error || "Send failed."; }
    else {
      s.phase = "done"; s.result = res;
      await logEvent("email_sent", { kind: s.kind, studyId: s.studyId || null, succeeded: res.succeeded, failed: res.failed });
    }
    drawEmailModal();
  }

  /* —— The two timed reminders on a scheduled drop —— */
  const REMINDER_STATE = { scheduled: "Scheduled", sending: "Sending", sent: "Sent", cancelled: "Cancelled", skipped: "Skipped", failed: "Failed" };

  function remindersHTML(res) {
    const byKind = Object.fromEntries((res.rows || []).map(r => [r.kind, r]));
    const rows = res.plan.map(item => {
      const row = byKind[item.kind];
      const kind = item.kind === "morning" ? "reminder_morning" : "reminder_soon";
      let state;
      if (row && row.status !== "cancelled") state = `${REMINDER_STATE[row.status] || row.status}${row.note ? `: ${esc(row.note)}` : ""}`;
      else if (!item.feasible) state = esc(item.why);
      else state = "Not scheduled";
      const canSchedule = item.feasible && (!row || ["cancelled", "skipped", "failed"].includes(row.status));
      const canCancel = row && row.status === "scheduled";
      return `
        <div class="rel-row">
          <div class="rel-row__main">
            <p class="rel-row__title">${esc(item.label)}</p>
            <p class="rel-row__meta">${esc(item.whenText)} · ${state}</p>
          </div>
          <div class="rel-actions">
            <button type="button" class="btn" data-rel="email-reminder-preview" data-kind="${kind}">Preview</button>
            ${canSchedule ? `<button type="button" class="btn btn--primary" data-rel="reminder-schedule" data-which="${item.kind}">Schedule…</button>` : ""}
            ${canCancel ? `<button type="button" class="btn" data-rel="reminder-cancel" data-which="${item.kind}">Cancel</button>` : ""}
          </div>
        </div>`;
    }).join("");

    const n = res.recipients || 0;
    const dayTotal = 3 * n;
    const tight = res.dailyLimit !== null && dayTotal > res.dailyLimit;
    return `
      <p class="rel-note" style="margin-top:14px;"><strong>Drop reminders.</strong> Sent automatically to active subscribers at the times below, in the drop's timezone. Moving the drop time cancels them.</p>
      ${rows}
      ${res.ready ? "" : `<p class="field-error">Reminders cannot run yet: set SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY in Cloudflare.</p>`}
      ${tight ? `<p class="field-error">On the drop day, two reminders and the drop email are ${dayTotal} emails to ${n} subscribers. Your daily limit is ${res.dailyLimit}, so the last one would be blocked. Schedule one reminder, or upgrade Resend.</p>` : ""}`;
  }

  async function loadReminders() {
    const box = document.getElementById("relReminders");
    if (!box) return;
    let res;
    try { res = await D().adminPost("/api/release-reminders", { editId: R.data.release.id, action: "status" }); }
    catch (e) { res = { ok: false, error: e.message }; }
    const now = document.getElementById("relReminders");
    if (!now) return;
    now.innerHTML = res.ok
      ? remindersHTML(res)
      : `<p class="field-error" style="margin-top:12px;">${esc(res.error || "Could not load reminders.")}</p>`;
  }

  async function scheduleReminder(which) {
    const label = which === "morning" ? "the morning of the drop" : "30 minutes before the drop";
    const typed = prompt(`This emails every active subscriber automatically ${label}. It cannot be recalled once it sends.\n\nType SEND to confirm:`);
    if (typed === null) return;
    if (typed.trim() !== "SEND") { setNotice("That did not match, so nothing was scheduled.", true); return; }
    const res = await D().adminPost("/api/release-reminders", { editId: R.data.release.id, action: "schedule", kinds: [which], confirm: "SEND" });
    if (!res.ok) { setNotice(res.error || "Could not schedule the reminder.", true); return; }
    setNotice("Reminder scheduled.", false);
    await loadReminders();
  }

  async function cancelReminder(which) {
    const res = await D().adminPost("/api/release-reminders", { editId: R.data.release.id, action: "cancel", kinds: [which] });
    if (!res.ok) { setNotice(res.error || "Could not cancel the reminder.", true); return; }
    setNotice("Reminder cancelled.", false);
    await loadReminders();
  }

  // Delete a release. Notes and sets are detached (kept) by the database
  // trigger; update images are tidied here, best effort. A release that was
  // ever public needs its title typed first, so a stray click cannot remove it.
  async function deleteCurrentRelease() {
    const gone = await confirmAndDelete(R.data.release, R.data);
    if (!gone) return;
    R.data = null;
    R.tab = "contents";
    setView("releases");
  }

  // The delete button on each row of All Releases. It loads what the release
  // holds so the confirm text can list it, then runs the same flow.
  async function deleteById(id) {
    const r = (R.all || []).find(e => e.id === id);
    if (!r) return;
    let d;
    try {
      const [placements, updates] = await Promise.all([A().getPlacementsFull(id), A().getFolderUpdates(id)]);
      d = {
        release: r, placements, updates,
        notes: noteState.notes.filter(n => n.folderId === id),
        studies: studyState.studies.filter(s => s.relatedDropId === id)
      };
    } catch (e) { alert(e.message || "Could not load the release."); return; }
    if (!(await confirmAndDelete(r, d))) return;
    if (R.data && R.data.release && R.data.release.id === id) R.data = null;
    renderAll();
  }

  // Confirm, delete, tidy up. Returns true once the release is gone.
  async function confirmAndDelete(r, d) {
    const parts = [];
    const keptAs = "kept as private drafts";
    if (d.notes.length) parts.push(`${d.notes.length} note${d.notes.length === 1 ? "" : "s"} (${keptAs})`);
    if (d.studies.length) parts.push(`${d.studies.length} index set${d.studies.length === 1 ? "" : "s"} (${keptAs})`);
    if (d.placements.length) parts.push(`${d.placements.length} product${d.placements.length === 1 ? "" : "s"} (stay in inventory)`);
    if (d.updates.length) parts.push(`${d.updates.length} update${d.updates.length === 1 ? "" : "s"} (deleted)`);
    const summary = parts.length ? `\n\nIn this release: ${parts.join(", ")}.` : "";
    const name = r.title || "Untitled";
    if (A().canDeleteRelease(r)) {
      if (!confirm(`Delete "${name}" permanently? This cannot be undone.${summary}`)) return false;
    } else {
      const word = r.title || "delete";
      const typed = prompt(`"${name}" has been public, scheduled or archived. Deleting it is permanent and its link stops working.${summary}\n\nType ${r.title ? "the title" : "the word delete"} to confirm:\n${word}`);
      if (typed === null) return false;
      if (typed.trim() !== word) { setNotice("That did not match, so nothing was deleted.", true); return false; }
    }
    try {
      await A().deleteRelease(r.id);
    } catch (e) {
      // The old database guard refuses releases that were ever public.
      const old = /Archive it instead/i.test(e.message || "");
      setNotice(old
        ? "The database still blocks this. Run migrations/20261119_release_delete_any.sql in the Supabase SQL editor, then try again."
        : (e.message || "Could not delete the release."), true);
      return false;
    }
    // The release is gone; clean up update images and refresh local note/set state.
    for (const u of d.updates) {
      if (u.image_path) { try { await D().deleteNoteMedia(A().noteMediaUrl(u.image_path)); } catch (e) { /* best effort */ } }
    }
    // The database made them private drafts too; mirror that here.
    noteState.notes.forEach(n => { if (n.folderId === r.id) { n.folderId = ""; n.status = "draft"; } });
    studyState.studies.forEach(s => { if (s.relatedDropId === r.id) { s.relatedDropId = ""; s.status = "draft"; } });
    return true;
  }

  async function saveDetails(extra) {
    const r = R.data.release;
    const numberRaw = document.getElementById("relNumber").value.trim();
    const number = numberRaw === "" ? null : Number(numberRaw);
    if (numberRaw !== "" && (!Number.isInteger(number) || number < 1)) {
      setNotice("Release number must be a whole number, 1 or higher.", true); return;
    }
    const title = document.getElementById("relTitle").value.trim();
    if (!title) { setNotice("A release needs a title.", true); return; }
    try {
      await A().updateRelease(r.id, {
        number, title,
        standfirst: document.getElementById("relStandfirst").value.trim(),
        ...(extra || {})
      });
      await logEvent("details_saved", { number, title });
    } catch (e) { setNotice(e.message || "Could not save.", true); return; }
    await renderWorkspace();
    setNotice("Saved.");
  }

  async function setStatus(status, event) {
    try {
      await A().updateRelease(R.data.release.id, { status });
      await logEvent(event, {});
    } catch (e) { setNotice(e.message || "Could not change the release.", true); return; }
    await renderWorkspace();
  }

  async function scheduleDrop() {
    const r = R.data.release;
    const zone = document.getElementById("relTz").value;
    const local = document.getElementById("relDropAt").value;
    const conv = T() ? T().zonedLocalToUtc(local, zone) : { ok: false, error: "Timezone helper not loaded." };
    if (!conv.ok) { setNotice(conv.error, true); return; }
    if (Date.parse(conv.iso) < Date.now() + 60000) {
      setNotice("Pick a time at least a minute from now. To go live immediately use Launch now.", true);
      return;
    }
    if (!readyToSchedule(R.data)) {
      setNotice("Complete the required items first.", true); return;
    }
    const previous = r.publish_at;
    try {
      // Scheduling also opens the release page (a draft can't have a drop).
      await A().updateRelease(r.id, {
        status: r.status === "draft" ? "scheduled" : r.status,
        publish_at: conv.iso,
        drop_timezone: zone
      });
      await logEvent(previous ? "drop_rescheduled" : "drop_scheduled", { publish_at: conv.iso, timezone: zone, previous });
    } catch (e) { setNotice(e.message || "Could not schedule the drop.", true); return; }
    await renderWorkspace();
    setNotice(`Drop ${previous ? "rescheduled" : "scheduled"} for ${fmtZone(conv.iso, zone)}.`);
  }

  async function cancelDrop() {
    const r = R.data.release;
    if (!confirm("Cancel the scheduled drop? Purchase availability remains closed; eligible previews stay in the public journal.")) return;
    try {
      await A().updateRelease(r.id, { publish_at: null, drop_timezone: null });
      await logEvent("drop_cancelled", { was: r.publish_at });
    } catch (e) { setNotice(e.message || "Could not cancel.", true); return; }
    await renderWorkspace();
    setNotice("Drop cancelled.");
  }

  async function launchNow() {
    const r = R.data.release;
    if (!confirm(`Launch ${releaseLabel(r)} now? Its products go live in Shop immediately and replace the current drop.`)) return;
    try {
      await A().updateRelease(r.id, { status: "live", launched_at: new Date().toISOString() });
      await logEvent("launched_manually", {});
    } catch (e) { setNotice(e.message || "Could not launch.", true); return; }
    await renderWorkspace();
    setNotice("Launched.");
  }

  async function makeWorking() {
    try {
      await A().setWorkingRelease(R.data.release.id);
      await logEvent("working_set", {});
    } catch (e) { setNotice(e.message || "Could not change the working release.", true); return; }
    await renderWorkspace();
  }

  async function uploadCover(file) {
    try {
      const url = await uploadImageFile(file);
      await A().updateRelease(R.data.release.id, { cover_image: url });
    } catch (e) { setNotice(e.message || "Could not upload the cover.", true); return; }
    await renderWorkspace();
  }

  /* ============================================================
     Preview tab. "Private" shows everything attached (drafts flagged,
     products before the drop) using only the signed-in admin's data — it is
     rendered here and exposes nothing publicly. "Public now" renders through
     the same public readers visitors use, so it is exactly what they see.
     ============================================================ */
  function previewProducts(placements) {
    return placements.map(p => {
      const pr = p.products || {};
      const live = pr.state === "accepted" && pr.is_available && !pr.is_hidden;
      const images = (pr.product_images || []).slice().sort((a, b) =>
        ((b.id === p.hero_image_id) - (a.id === p.hero_image_id)) || (a.position - b.position));
      const sup = pr.suppliers || {};
      return {
        placement_id: p.id, added_at: p.created_at, position: p.position,
        title: p.editorial_title || pr.title,
        brand: pr.brand,
        price_cents: pr.price_cents,
        currency: pr.currency,
        availability: live ? (pr.quantity > 0 ? "available" : "sold") : "unavailable",
        image_paths: live ? images.map(i => i.path) : [],
        supplier_name: sup.type === "consignor" ? null : sup.name,
        supplier_type: sup.type
      };
    });
  }

  async function renderPreview(body) {
    const d = R.data;
    const r = d.release;
    body.innerHTML = `
      <div class="rel-actions" style="margin-bottom:12px;">
        <button type="button" class="btn${R.previewMode === "private" ? " btn--primary" : ""}" data-rel="preview-mode" data-mode="private">Private preview (everything attached)</button>
        <button type="button" class="btn${R.previewMode === "public" ? " btn--primary" : ""}" data-rel="preview-mode" data-mode="public">What's public now</button>
      </div>
      <div class="rel-preview" id="relPreviewMount"><p class="rel-note">Loading preview…</p></div>`;
    const mount = document.getElementById("relPreviewMount");
    if (!window.PodaFolders) { mount.innerHTML = `<p class="rel-note">Preview unavailable (folders.js not loaded).</p>`; return; }

    if (R.previewMode === "private") {
      const folder = { ...r, drop_open: false, is_shop: false };
      const content = {
        notes: d.notes,
        studies: d.studies,
        updates: d.updates,
        products: previewProducts(d.placements),
        productPreviews: previewProducts(d.placements)
      };
      window.PodaFolders.renderEditorialPreview(mount, folder, content);
      return;
    }

    try {
      const folder = await A().getPublicFolder(r.id);
      if (!folder) {
        mount.innerHTML = `<p class="rel-note"><strong>Nothing is public for this release.</strong> It is a draft, so visitors cannot reach it. Shop currently shows ${d.shop ? esc(releaseLabel(d.shop)) : "no release"}.</p>`;
        return;
      }
      const content = await A().getPublicFolderContent(r.id);
      window.PodaFolders.renderEditorialPreview(mount, folder, content);
    } catch (e) {
      mount.innerHTML = `<p class="rel-note">Could not load the public view: ${esc(e.message || e)}</p>`;
    }
  }

  /* ============================================================
     Activity tab
     ============================================================ */
  const EVENT_TEXT = {
    created: "Release created", details_saved: "Details saved",
    opened: "Opened to the public", returned_to_draft: "Returned to draft",
    drop_scheduled: "Drop scheduled", drop_rescheduled: "Drop rescheduled", drop_cancelled: "Drop cancelled",
    launched_manually: "Launched manually", archived: "Archived", unarchived: "Reopened from archive",
    working_set: "Made the working release",
    product_added: "Product added", product_removed: "Product removed",
    note_attached: "Note attached", note_removed: "Note removed",
    set_attached: "Index set attached", set_removed: "Index set removed",
    set_published: "Index set published", set_unpublished: "Index set unpublished",
    update_published: "Update published", update_unpublished: "Update unpublished"
  };

  async function renderActivity(body) {
    const r = R.data.release;
    body.innerHTML = `<p class="rel-note">Loading activity…</p>`;
    const events = await A().getReleaseEvents(r.id);
    const zone = r.drop_timezone || (T() ? T().browserZone() : "UTC");
    const lines = [];
    // Derived lines: the drop itself is not an event row (the database opens
    // it by the clock), so show it from the schedule.
    if (r.publish_at && Date.parse(r.publish_at) <= Date.now() && !r.launched_at) {
      lines.push({ at: r.publish_at, text: `Drop opened automatically (${fmtZone(r.publish_at, zone)})` });
    }
    if (r.launched_at) lines.push({ at: r.launched_at, text: "Launched manually" });
    events.forEach(e => {
      let extra = "";
      if (e.detail && e.detail.publish_at) extra = ` — ${fmtZone(e.detail.publish_at, e.detail.timezone || zone)}`;
      lines.push({ at: e.created_at, text: (EVENT_TEXT[e.event] || e.event) + extra });
    });
    lines.push({ at: r.created_at, text: "Release record created" });
    lines.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    body.innerHTML = `
      <div class="section-bar"><span class="section-bar__title">Activity</span></div>
      ${lines.map(l => `<div class="rel-row"><div class="rel-row__main"><p class="rel-row__title">${esc(l.text)}</p>
        <p class="rel-row__meta">${esc(fmtLocal(l.at))}</p></div></div>`).join("")}
      <p class="rel-note">Publishing a release or launching a drop never sends email. Emailing a note is a separate, manual action (Subscribers → Notes &amp; email).</p>`;
  }

  /* ============================================================
     All Releases
     ============================================================ */
  async function renderAll() {
    hideTabs();
    bindOnce();
    adminMain.innerHTML = `<p class="admin-empty">Loading…</p>`;
    let edits, publicList;
    try {
      [edits, publicList] = await Promise.all([A().getEdits(), A().getPublicFolders().catch(() => [])]);
    } catch (e) {
      if (isSchemaError(e)) { migrationNeeded(e); return; }
      adminMain.innerHTML = `<p class="admin-empty">Could not load releases: ${esc(e.message || e)}</p>`;
      return;
    }
    R.all = edits;   // kept so a row's Delete can find its release
    const pubById = Object.fromEntries(publicList.map(f => [f.id, f]));
    const nextNumber = edits.reduce((m, e) => Math.max(m, e.number || 0), 0) + 1;

    const rowHTML = e => {
      const st = stateOf(e);
      const pub = pubById[e.id];
      const inShop = pub && pub.is_shop;
      const zone = e.drop_timezone;
      return `
        <div class="rel-row">
          <div class="rel-row__main">
            <p class="rel-row__title">${esc(releaseLabel(e))} — ${esc(e.title || "Untitled")}</p>
            <p class="rel-row__meta">
              ${e.is_working ? chip("Working", true) : ""} ${inShop ? chip("In Shop now", true) : ""} ${chip(st.label, st.key !== "draft")}
              ${e.publish_at && !e.launched_at ? " · drop " + esc(fmtZone(e.publish_at, zone)) : ""}
            </p>
          </div>
          <div class="rel-actions">
            <button type="button" class="btn" data-rel="open-release-id" data-id="${esc(e.id)}">${e.is_working ? "Open workspace" : "Work on this"}</button>
            ${e.status !== "archived" ? `<button type="button" class="btn" data-rel="archive-id" data-id="${esc(e.id)}">Archive</button>` : ""}
            <button type="button" class="btn btn--danger" data-rel="delete-id" data-id="${esc(e.id)}">Delete</button>
          </div>
        </div>`;
    };
    const group = (title, list) => `
      <section class="rel-block"><div class="section-bar"><span class="section-bar__title">${title}</span></div>
      ${list.length ? list.map(rowHTML).join("") : `<p class="rel-note">None.</p>`}</section>`;

    const inProgress = edits.filter(e => e.status !== "archived" && !stateOf(e).dropped);
    const dropped = edits.filter(e => e.status !== "archived" && stateOf(e).dropped);
    const archived = edits.filter(e => e.status === "archived");

    adminMain.innerHTML = `
      <div class="section-bar section-bar--admin"><span class="section-bar__label">Releases</span>
        <span class="section-bar__title">All Releases</span></div>
      <p class="rel-note">One release is the <strong>working release</strong> — the one you are preparing, opened by default after sign-in. It is separate from the release currently in Shop.</p>
      ${group("In progress", inProgress)}
      ${group("Dropped", dropped)}
      ${group("Archived", archived)}
      <section class="rel-block"><div class="section-bar"><span class="section-bar__title">New release</span></div>
        ${newReleaseFormHTML(nextNumber)}</section>`;
  }

  async function openReleaseById(id) {
    try { await A().setWorkingRelease(id); }
    catch (e) { alert(e.message || "Could not switch the working release."); return; }
    R.tab = "contents";
    setView("release");
  }

  async function archiveById(id) {
    if (!confirm("Archive this release? It leaves Shop and moves to the Archive. Nothing is deleted.")) return;
    try {
      await A().updateRelease(id, { status: "archived" });
      await A().addReleaseEvent(id, "archived", {});
    } catch (e) { alert(e.message || "Could not archive."); return; }
    renderAll();
  }

  /* ============================================================
     Supply / Subscribers / Settings
     ============================================================ */
  function renderSupply(tab) {
    if (tab) R.supplyTab = tab;
    bindOnce();
    showTabs([
      { key: "review", label: "Review Queue" },
      { key: "inventory", label: "Inventory" },
      { key: "mine", label: "My inventory" },
      { key: "suppliers", label: "Suppliers" },
      { key: "applications", label: "Applications" },
      { key: "orders", label: "Orders" },
      { key: "payouts", label: "Payouts" }
    ], R.supplyTab, renderSupply);
    const drawn = R.supplyTab === "inventory" ? renderMarketplaceInventory()
      : R.supplyTab === "mine" ? window.PodaInventoryUpload.render()
      : R.supplyTab === "suppliers" ? renderSuppliers()
      : R.supplyTab === "applications" ? renderApplications()
      : R.supplyTab === "orders" ? renderOrders()
      : R.supplyTab === "payouts" ? renderPayouts()
      : renderReviewQueue();
    // The tabs fill the page asynchronously, so add the strip once they are done.
    Promise.resolve(drawn).then(() => { if (window.PodaPickBoard) window.PodaPickBoard.mountNeedsYou(); });
  }

  function renderSubscribersArea(tab) {
    if (tab) R.subsTab = tab;
    bindOnce();
    showTabs([
      { key: "subscribers", label: "Subscribers" },
      { key: "notes", label: "Notes & email" }
    ], R.subsTab, renderSubscribersArea);
    if (R.subsTab === "notes") renderNotes();
    else renderSubscribers();
  }

  function renderSettings() {
    hideTabs();
    bindOnce();
    const contact = window.PODA_CONTACT_EMAIL || "(not configured)";
    adminMain.innerHTML = `
      <div class="section-bar"><span class="section-bar__label">Admin</span><span class="section-bar__title">Settings</span></div>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Account</span></div>
        <p class="rel-note">Signed in as the admin account${window.PODA_ADMIN_EMAIL ? ` (${esc(window.PODA_ADMIN_EMAIL)})` : ""}. Use “Log out” in the header to end the session.</p>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Sell with poda and Source requests</span></div>
        <p class="rel-note">Submissions from the Sell and Source forms are emailed to <strong>${esc(contact)}</strong>. They are not stored in the database, so there is no request inbox to manage here — handle them from that mailbox. Accepted sellers are invited under Supply → Suppliers.</p>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Product drops</span></div>
        <p class="rel-note">A release's products appear in Shop when the database clock passes its drop time, or after a manual launch. Nothing needs to run on the day and no email is sent. Times are stored in UTC and shown in the release's own timezone (default: ${esc(T() ? T().browserZone() : "UTC")}).</p>
      </section>

      <section class="rel-block">
        <div class="section-bar"><span class="section-bar__title">Legacy data</span></div>
        <p class="rel-note">The old closet pipeline (${(state.items || []).length} items), drops and per-stage item views were retired from navigation. Their records are untouched in the database. The header's <strong>Export / Backup / Restore legacy items</strong> buttons cover that items table only — not releases, notes, index sets, suppliers, products or subscribers.</p>
        <div class="rel-actions"><button type="button" class="btn" data-rel="open-legacy">Open legacy items list</button></div>
      </section>`;
  }

  /* ============================================================
     Events (one delegated listener, bound once)
     ============================================================ */
  async function onClick(e) {
    const wsTab = e.target.closest("[data-rel-ws-tab]");
    if (wsTab) { R.tab = wsTab.dataset.relWsTab; await renderWorkspace(); return; }

    // Close the add menu when clicking elsewhere.
    const menu = document.getElementById("relAddList");
    if (menu && !e.target.closest("#relAddMenu")) menu.hidden = true;

    const el = e.target.closest("[data-rel]");
    if (!el) return;
    const act = el.dataset.rel;
    const id = el.dataset.id;
    const dir = Number(el.dataset.dir);

    try {
      switch (act) {
        case "toggle-add": { const m = document.getElementById("relAddList"); m.hidden = !m.hidden; break; }
        case "create-release": await createRelease(); break;
        case "new-note": {
          window.studioReturnTo = () => renderWorkspace();
          await openNoteModal(null, { folderId: R.data.release.id });
          break;
        }
        case "edit-note": window.studioReturnTo = () => renderWorkspace(); await openNoteModal(id); break;
        case "pick-note": openNotePicker(); break;
        case "attach-note": await attachNote(id); break;
        case "detach-note": await detachNote(id); break;
        case "new-set": openSetModal(null); break;
        case "index-new": openSetModal(null, { index: true }); break;
        case "qa-fetch": R.qa.link = (document.getElementById("qaLink") || {}).value || ""; await qaFetchPost(); break;
        case "qa-save": await qaSave(el.dataset.status); break;
        case "qa-remove": R.qa.images.splice(Number(el.dataset.i), 1); qaPaint(); break;
        case "index-pick": indexPick(el, e); break;
        case "index-sel": indexSelect(el.dataset.mode); break;
        case "index-bulk": await indexBulkAttach(); break;
        case "index-edit": openSetModal(id); break;
        case "index-toggle": await indexToggle(id); break;
        case "index-delete": await indexDelete(id); break;
        case "index-copy": await indexCopy(id); break;
        case "edit-set": openSetModal(id); break;
        case "folder-caption": openFolderCaption(id); break;
        case "save-folder-caption": await saveFolderCaption(); break;
        case "pick-set": openSetPicker(); break;
        case "attach-set": await attachSet(id); break;
        case "pick-check": pickClick(el, e); break;
        case "pick-all": pickSelect("all"); break;
        case "pick-none": pickSelect("none"); break;
        case "pick-unfiled": pickSelect("unfiled"); break;
        case "attach-sets": await attachMany("set"); break;
        case "attach-notes": await attachMany("note"); break;
        case "detach-set": await detachSet(id); break;
        case "toggle-set": await toggleSet(id); break;
        case "move-set": await moveSet(id, dir); break;
        case "new-update": openUpdateModal(null); break;
        case "edit-update": openUpdateModal(id); break;
        case "toggle-update": await toggleUpdate(id); break;
        case "delete-update": await deleteUpdate(id); break;
        case "move-update": await moveUpdate(id, dir); break;
        case "pick-products": openPickBoard(); break;
        case "remove-product": await removeProduct(id); break;
        case "move-product": await moveProduct(id, dir); break;
        case "edit-placement": openPlacementModal(id); break;
        case "save-placement": await savePlacement(); break;
        case "clear-hero": R.modal.hero = ""; document.querySelectorAll('input[name="relHero"]').forEach(i => { i.checked = false; }); break;
        case "save-update": await saveUpdate(); break;
        case "remove-update-image": R.modal.imagePath = ""; R.modal.newFile = null; drawUpdateImage(); break;
        case "save-set": await saveSet(); break;
        case "set-img-move": moveSetImage(Number(el.dataset.i), dir); break;
        case "set-img-cover": syncSetFields(); R.modal.set.coverImage = R.modal.set.images[Number(el.dataset.i)]; drawSetModal(); break;
        case "set-img-remove": {
          syncSetFields();
          const s = R.modal.set; const i = Number(el.dataset.i);
          const [gone] = s.images.splice(i, 1); s.captions.splice(i, 1);
          if (s.coverImage === gone) s.coverImage = s.images[0] || "";
          drawSetModal();
          break;
        }
        case "email-drop": await openEmailModal("drop"); break;
        case "email-set": await openEmailModal("index", id); break;
        case "email-reminder-preview": await openEmailModal(el.dataset.kind); break;
        case "email-test": await emailTest(); break;
        case "email-start": EM.state.phase = "confirm"; EM.state.confirmText = ""; EM.state.error = ""; EM.state.prior = null; drawEmailModal(); break;
        case "email-cancel": EM.state.phase = "preview"; EM.state.error = ""; drawEmailModal(); break;
        case "email-confirm": await emailBroadcast(); break;
        case "reminder-schedule": await scheduleReminder(el.dataset.which); break;
        case "reminder-cancel": await cancelReminder(el.dataset.which); break;
        case "close-modal": {
          // Pickers change the release behind them, so refresh it on close.
          const wasPicker = R.modal && R.modal.kind === "picker";
          EM.state = null;
          closeRelModal();
          if (wasPicker) await renderWorkspace();
          break;
        }
        case "save-details": await saveDetails(); break;
        case "remove-cover": await saveDetails({ cover_image: null }); break;
        case "open-release": await setStatus("scheduled", "opened"); break;
        case "to-draft": await setStatus("draft", "returned_to_draft"); break;
        case "archive": if (confirm("Archive this release? It leaves Shop and moves to the Archive. Nothing is deleted.")) await setStatus("archived", "archived"); break;
        case "unarchive": await setStatus("scheduled", "unarchived"); break;
        case "delete-release": await deleteCurrentRelease(); break;
        case "make-working": await makeWorking(); break;
        case "schedule-drop": await scheduleDrop(); break;
        case "cancel-drop": await cancelDrop(); break;
        case "launch-now": await launchNow(); break;
        case "preview-mode": R.previewMode = el.dataset.mode; await renderWorkspace(); break;
        case "open-release-id": await openReleaseById(id); break;
        case "archive-id": await archiveById(id); break;
        case "delete-id": await deleteById(id); break;
        case "open-legacy": setView("legacyItems"); break;
        default: break;
      }
    } catch (err) {
      console.error("Release action failed:", err);
      if (R.modal) modalError(err.message || "That didn't work."); else setNotice(err.message || "That didn't work.", true);
    }
  }

  async function onChange(e) {
    if (e.target && e.target.id === "idxFolder") { indexSelUpdate(); return; }
    const f = e.target.closest("[data-rel-file]");
    if (!f || !f.files || !f.files.length) return;
    const kind = f.dataset.relFile;
    try {
      if (kind === "qa-add") await qaAddFiles(f.files);
      else if (kind === "update-image") { R.modal.newFile = f.files[0]; drawUpdateImage(); }
      else if (kind === "set-add") await addSetImages(f.files);
      else if (kind === "set-img-replace") await replaceSetImage(Number(f.dataset.i), f.files[0]);
      else if (kind === "cover") await uploadCover(f.files[0]);
    } catch (err) {
      if (R.modal) modalError(err.message); else setNotice(err.message, true);
    }
    f.value = "";
  }

  function bindOnce() {
    if (R.bound) return;
    R.bound = true;
    adminMain.addEventListener("click", onClick);
    modalContent.addEventListener("click", onClick);
    adminMain.addEventListener("change", onChange);
    modalContent.addEventListener("change", onChange);
    // The SEND box in the email window enables its confirm button.
    modalContent.addEventListener("input", e => {
      if (e.target && e.target.id === "emailConfirmInput") {
        if (EM.state) EM.state.confirmText = e.target.value;
        syncEmailConfirm();
      }
    });
  }

  // Go to a Supply tab from elsewhere. The tab is chosen BEFORE the view
  // renders, so there is one render, not a default tab racing the chosen one.
  function showSupply(tab) {
    R.supplyTab = tab;
    if (state.view === "supply") renderSupply(); else setView("supply");
  }

  window.PodaRelease = {
    renderCurrent, renderAll, renderIndex, renderSupply, renderSubscribersArea, renderSettings, showSupply
  };
})();
