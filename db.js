/* ============================================================
   Poda Capital — Data layer (Supabase)
   Replaces the old browser-only localStorage store with a real
   shared database, file storage for photos, and admin auth.

   Both the admin (admin.js) and the public site (script.js) talk
   to the database ONLY through window.PodaDB, so the rest of the
   app code barely changes.

   Requires (loaded before this file in the HTML):
     1. the Supabase JS library (CDN)
     2. supabase-config.js  (your project URL + anon key)
   ============================================================ */
(function () {
  "use strict";

  const URL = window.PODA_SUPABASE_URL;
  const KEY = window.PODA_SUPABASE_ANON_KEY;
  const BUCKET = window.PODA_IMAGE_BUCKET || "item-images";

  const isConfigured =
    typeof URL === "string" && URL.startsWith("http") &&
    typeof KEY === "string" && KEY.length > 20;

  // Guard: if the keys haven't been filled in yet, fail loudly but gracefully
  // instead of throwing cryptic errors all over the app.
  if (!isConfigured) {
    console.error(
      "Supabase is not configured. Open supabase-config.js and paste your " +
      "Project URL and anon key. See SUPABASE_SETUP.md."
    );
  }
  if (typeof window.supabase === "undefined") {
    console.error("Supabase library failed to load (check the CDN <script> tag).");
  }

  // Database responses are never cached by the browser: a scheduled drop has
  // to appear the moment the database says it is open, and must not linger
  // as a stale "not yet" (or, worse, a stale "already").
  const noStoreFetch = (input, init) => fetch(input, { ...(init || {}), cache: "no-store" });

  const client = (isConfigured && window.supabase)
    ? window.supabase.createClient(URL, KEY, { global: { fetch: noStoreFetch } })
    : null;

  const TABLE          = "items";
  const NOTES_TABLE    = "notes";
  const ARCHIVE_TABLE  = "archive_images";
  const DROPS_TABLE    = "drops";
  const STUDIES_TABLE  = "studies";
  const SUBSCRIBERS_TABLE = "subscribers";
  const PUBLIC_BUCKET  = "submissions"; // anon-writable bucket for form uploads
  const NOTE_MEDIA_BUCKET = "note-media"; // Market Note Studio images — admin-only write/delete (see MARKET_NOTES_STUDIO_SETUP.md)

  /* —— Items: read all, ordered oldest→newest to match the old array order —— */
  async function getItems() {
    if (!client) return [];
    const { data, error } = await client
      .from(TABLE)
      .select("data")
      .order("created_at", { ascending: true });

    if (error) {
      console.error("Failed to load items:", error.message);
      return [];
    }
    // Each row stores the full item object in its `data` column.
    return (data || []).map(row => row.data).filter(Boolean);
  }

  /* —— Items: create or update one item (keyed by item.id) —— */
  async function upsertItem(item) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from(TABLE)
      .upsert({ id: item.id, data: item }, { onConflict: "id" });

    if (error) {
      console.error("Failed to save item:", error.message);
      throw error;
    }
  }

  /* —— Items: delete one —— */
  async function deleteItem(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(TABLE).delete().eq("id", id);
    if (error) {
      console.error("Failed to delete item:", error.message);
      throw error;
    }
  }

  /* —— Live updates: re-run callback whenever the items table changes —— */
  function onItemsChange(callback) {
    if (!client) return () => {};
    const channel = client
      .channel("items-changes")
      .on("postgres_changes",
        { event: "*", schema: "public", table: TABLE },
        () => callback())
      .subscribe();
    return () => client.removeChannel(channel);
  }

  /* —— Notes: read all, newest first —— */
  async function getNotes() {
    if (!client) return [];
    const { data, error } = await client
      .from(NOTES_TABLE)
      .select("data")
      .order("created_at", { ascending: false });

    if (error) {
      console.error("Failed to load notes:", error.message);
      return [];
    }
    return (data || []).map(row => row.data).filter(Boolean);
  }

  /* —— Notes: create or update one note (keyed by note.id) —— */
  async function upsertNote(note) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from(NOTES_TABLE)
      .upsert({ id: note.id, data: note }, { onConflict: "id" });

    if (error) {
      console.error("Failed to save note:", error.message);
      throw error;
    }
  }

  /* —— Notes: delete one —— */
  async function deleteNote(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(NOTES_TABLE).delete().eq("id", id);
    if (error) {
      console.error("Failed to delete note:", error.message);
      throw error;
    }
  }

  /* —— Note working revisions (admin only). Unpublished edits to a note that
     is already published are kept here, never in `notes` — a published note's
     row is world-readable, so a draft stored on it would be public. —— */
  async function getNoteRevision(noteId) {
    if (!client) return null;
    const { data, error } = await client
      .from("note_revisions").select("data, updated_at").eq("note_id", noteId).maybeSingle();
    if (error) { console.warn("Note revision unavailable:", error.message); return null; }
    return data ? { ...data.data, _revisionAt: data.updated_at } : null;
  }

  async function saveNoteRevision(noteId, note) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from("note_revisions")
      .upsert({ note_id: noteId, data: note, updated_at: new Date().toISOString() }, { onConflict: "note_id" });
    if (error) { console.error("Failed to save note revision:", error.message); throw error; }
  }

  async function deleteNoteRevision(noteId) {
    if (!client) return;
    const { error } = await client.from("note_revisions").delete().eq("note_id", noteId);
    if (error) console.warn("Could not clear note revision:", error.message);
  }

  /* —— Archive images: read all, newest first —— */
  async function getArchiveImages() {
    if (!client) return [];
    const { data, error } = await client
      .from(ARCHIVE_TABLE)
      .select("data")
      .order("created_at", { ascending: false });
    if (error) { console.error("Failed to load archive images:", error.message); return []; }
    return (data || []).map(row => row.data).filter(Boolean);
  }

  /* —— Archive images: upsert one —— */
  async function upsertArchiveImage(img) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from(ARCHIVE_TABLE)
      .upsert({ id: img.id, data: img }, { onConflict: "id" });
    if (error) { console.error("Failed to save archive image:", error.message); throw error; }
  }

  /* —— Archive images: delete one —— */
  async function deleteArchiveImage(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(ARCHIVE_TABLE).delete().eq("id", id);
    if (error) { console.error("Failed to delete archive image:", error.message); throw error; }
  }

  /* ============================================================
     Drops — one curated release (e.g. DROP 001), stored as JSON.
     ============================================================ */
  async function getDrops() {
    if (!client) return [];
    const { data, error } = await client
      .from(DROPS_TABLE)
      .select("data")
      .order("created_at", { ascending: false });
    if (error) { console.error("Failed to load drops:", error.message); return []; }
    return (data || []).map(row => row.data).filter(Boolean);
  }

  async function upsertDrop(drop) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from(DROPS_TABLE)
      .upsert({ id: drop.id, data: drop }, { onConflict: "id" });
    if (error) { console.error("Failed to save drop:", error.message); throw error; }
  }

  async function deleteDrop(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(DROPS_TABLE).delete().eq("id", id);
    if (error) { console.error("Failed to delete drop:", error.message); throw error; }
  }

  /* ============================================================
     Visual Studies — the Lookbook layer, stored as JSON.
     ============================================================ */
  // Every row of the studies table. Index entries and Index folders share it:
  // a folder is a row whose data.kind is "folder" (see INDEX_FOLDERS.md).
  async function getStudyRows() {
    if (!client) return [];
    const { data, error } = await client
      .from(STUDIES_TABLE)
      .select("data")
      .order("created_at", { ascending: false });
    if (error) { console.error("Failed to load studies:", error.message); return []; }
    return (data || []).map(row => row.data).filter(Boolean);
  }

  // Entries and studies only: folders are left out so every existing page that
  // lists studies keeps working unchanged.
  async function getStudies() {
    return (await getStudyRows()).filter(s => s.kind !== "folder");
  }

  // Index folders only.
  async function getIndexFolders() {
    return (await getStudyRows()).filter(s => s.kind === "folder");
  }

  async function upsertStudy(study) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client
      .from(STUDIES_TABLE)
      .upsert({ id: study.id, data: study }, { onConflict: "id" });
    if (error) { console.error("Failed to save study:", error.message); throw error; }
  }

  async function deleteStudy(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(STUDIES_TABLE).delete().eq("id", id);
    if (error) { console.error("Failed to delete study:", error.message); throw error; }
  }

  /* ============================================================
     Subscribers — email list (Module 1: capture only, no sending).
     Anonymous visitors may insert; only the signed-in admin may
     read, update, or delete (see SUBSCRIBERS_SETUP.md for RLS).
     ============================================================ */
  function normalizeEmail(value) {
    return String(value || "").trim().toLowerCase();
  }

  function newId() {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /* —— Subscribe: insert one row; duplicate email is reported, not thrown —— */
  // An inquiry saves the same row with status INQUIRY and no consent, so the
  // person is on file but is not mailed until they say yes to Market Notes.
  async function subscribe({ email, firstName, source, status, consent, about, consentNote }) {
    if (!client) throw new Error("Database not configured.");
    const normalized = normalizeEmail(email);
    const now = new Date().toISOString();
    const row = {
      id: newId(),
      data: {
        email: normalized,
        firstName: String(firstName || "").trim(),
        source: source || "unknown",
        status: status || "ACTIVE",
        consent: consent !== false,
        consentAt: consent === false ? "" : now,
        ...(about ? { about: String(about).slice(0, 200) } : {}),
        ...(consentNote ? { consentNote: String(consentNote).slice(0, 200) } : {}),
        createdAt: now,
        unsubscribeToken: newId()
      }
    };
    const { error } = await client.from(SUBSCRIBERS_TABLE).insert(row);
    if (error) {
      if (error.code === "23505") return { ok: false, duplicate: true };
      console.error("Failed to save subscriber:", error.message);
      throw error;
    }
    return { ok: true, duplicate: false };
  }

  /* —— Subscribers: read all (admin only — enforced by RLS) —— */
  async function getSubscribers() {
    if (!client) return [];
    const { data, error } = await client
      .from(SUBSCRIBERS_TABLE)
      .select("data")
      .order("created_at", { ascending: false });
    if (error) { console.error("Failed to load subscribers:", error.message); return []; }
    return (data || []).map(row => row.data).filter(Boolean);
  }

  /* —— Subscribers: patch one row's data (status changes, etc.) —— */
  async function updateSubscriber(id, patch) {
    if (!client) throw new Error("Database not configured.");
    const { data: existing, error: readError } = await client
      .from(SUBSCRIBERS_TABLE)
      .select("data")
      .eq("id", id)
      .single();
    if (readError) { console.error("Failed to load subscriber:", readError.message); throw readError; }

    const merged = { ...existing.data, ...patch, updatedAt: new Date().toISOString() };
    const { error } = await client.from(SUBSCRIBERS_TABLE).update({ data: merged }).eq("id", id);
    if (error) { console.error("Failed to update subscriber:", error.message); throw error; }
    return merged;
  }

  /* —— Subscribers: delete one —— */
  async function deleteSubscriber(id) {
    if (!client) throw new Error("Database not configured.");
    const { error } = await client.from(SUBSCRIBERS_TABLE).delete().eq("id", id);
    if (error) { console.error("Failed to delete subscriber:", error.message); throw error; }
  }

  /* —— Images: turn a data URL into a Blob so we can upload a real file —— */
  function dataUrlToBlob(dataUrl) {
    const [meta, base64] = String(dataUrl).split(",");
    const mime = (meta.match(/data:(.*?);/) || [, "image/jpeg"])[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  /* —— Images: upload a Blob/File (or a data URL) and return its public URL —— */
  async function uploadImage(input) {
    if (!client) throw new Error("Database not configured.");

    const blob = typeof input === "string" ? dataUrlToBlob(input) : input;
    const ext = (blob.type && blob.type.split("/")[1]) || "jpg";
    const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

    const { error } = await client.storage
      .from(BUCKET)
      .upload(path, blob, { contentType: blob.type, upsert: false });

    if (error) {
      console.error("Image upload failed:", error.message);
      throw error;
    }

    const { data } = client.storage.from(BUCKET).getPublicUrl(path);
    return data.publicUrl;
  }

  /* —— Public form uploads: anyone can drop a photo into the
     `submissions` bucket (used by Sell with poda + Sourcing). —— */
  async function uploadPublicImage(input) {
    if (!client) throw new Error("Database not configured.");
    const blob = typeof input === "string" ? dataUrlToBlob(input) : input;
    const ext = (blob.type && blob.type.split("/")[1]) || "jpg";
    const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

    const { error } = await client.storage
      .from(PUBLIC_BUCKET)
      .upload(path, blob, { contentType: blob.type, upsert: false });
    if (error) { console.error("Public image upload failed:", error.message); throw error; }

    const { data } = client.storage.from(PUBLIC_BUCKET).getPublicUrl(path);
    return data.publicUrl;
  }

  /* —— Market Note Studio: images for note bodies/covers. Requires a signed-in
     admin session (the note-media bucket's RLS has no anon insert/delete —
     stricter than item-images — see MARKET_NOTES_STUDIO_SETUP.md). Uses a raw
     XHR against the Storage REST endpoint (instead of the JS client's
     .upload()) purely so upload progress is observable in the editor UI. —— */
  async function uploadNoteMedia(file, options) {
    if (!client) throw new Error("Database not configured.");
    const session = await getSession();
    if (!session) throw new Error("Sign in required.");

    const onProgress = (options && options.onProgress) || (() => {});
    const ext = ((file.type && file.type.split("/")[1]) || "jpg").replace("jpeg", "jpg");
    const rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
    const path = `${Date.now()}-${rand}.${ext}`;

    await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${URL}/storage/v1/object/${NOTE_MEDIA_BUCKET}/${path}`);
      xhr.setRequestHeader("apikey", KEY);
      xhr.setRequestHeader("Authorization", `Bearer ${session.access_token}`);
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      xhr.setRequestHeader("x-upsert", "false");
      xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress((e.loaded / e.total) * 100); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error(`Upload failed (status ${xhr.status}). Please try again.`));
      };
      xhr.onerror = () => reject(new Error("Upload failed — check your connection and try again."));
      xhr.send(file);
    });

    const { data } = client.storage.from(NOTE_MEDIA_BUCKET).getPublicUrl(path);
    return data.publicUrl;
  }

  /* —— Market Note Studio: best-effort delete of a note-media object by its
     public URL. Never blocks the editor if it fails (e.g. already deleted,
     or the bucket isn't set up yet) — replacing an image in the studio
     should never fail just because cleanup of the old file did. —— */
  async function deleteNoteMedia(publicUrl) {
    if (!client) return;
    const marker = `/object/public/${NOTE_MEDIA_BUCKET}/`;
    const idx = String(publicUrl || "").indexOf(marker);
    if (idx === -1) return;
    const path = publicUrl.slice(idx + marker.length);
    if (!path) return;
    try {
      await client.storage.from(NOTE_MEDIA_BUCKET).remove([path]);
    } catch (e) {
      console.error("Failed to delete note media:", e && e.message);
    }
  }

  /* —— Auth (admin only) —— */
  async function getSession() {
    if (!client) return null;
    const { data } = await client.auth.getSession();
    return data.session;
  }

  async function signIn(email, password) {
    if (!client) throw new Error("Database not configured.");
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data.session;
  }

  // Suppliers self-register (the admin account is provisioned once, by
  // hand, in Supabase — see MARKETPLACE_SETUP.md Step 7). Ordinary public
  // Supabase auth; no elevated key involved.
  async function signUp(email, password) {
    if (!client) throw new Error("Database not configured.");
    const { data, error } = await client.auth.signUp({ email, password });
    if (error) throw error;
    return data.session;
  }

  async function signOut() {
    if (!client) return;
    await client.auth.signOut();
  }

  function onAuthChange(callback) {
    if (!client) return () => {};
    const { data } = client.auth.onAuthStateChange((_event, session) => callback(session));
    return () => data.subscription.unsubscribe();
  }

  /* —— Module 2: trigger a Market Note email via the Cloudflare Function.
     The admin's own Supabase access token authorizes the request server-side —
     RESEND_API_KEY never touches this file or the browser. —— */
  async function sendNoteEmail({ noteId, mode, confirm, override }) {
    const session = await getSession();
    if (!session) throw new Error("Sign in required.");

    const res = await fetch("/api/notes-send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session.access_token}`
      },
      body: JSON.stringify({ noteId, mode, confirm, override })
    });

    const result = await res.json().catch(() => ({}));
    return { httpStatus: res.status, ok: res.ok, ...result };
  }

  /* —— A signed-in admin POST to one of the Worker's /api routes (release
     emails and reminders). The admin's own access token authorizes it. —— */
  async function adminPost(url, body) {
    const session = await getSession();
    if (!session) throw new Error("Sign in required.");
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${session.access_token}`
      },
      body: JSON.stringify(body)
    });
    const result = await res.json().catch(() => ({}));
    return { httpStatus: res.status, ok: res.ok, ...result };
  }

  window.PodaDB = {
    isConfigured,
    adminPost,
    // Exposed so marketplace-db.js (suppliers/products/edits) can issue
    // queries against the same client/session instead of creating a
    // second one — two independent clients against the same project
    // share localStorage auth state but can drift out of sync with each
    // other's in-memory session during a single page load.
    getClient: () => client,
    getItems,
    upsertItem,
    deleteItem,
    onItemsChange,
    getNotes,
    upsertNote,
    deleteNote,
    getNoteRevision,
    saveNoteRevision,
    deleteNoteRevision,
    getArchiveImages,
    upsertArchiveImage,
    deleteArchiveImage,
    getDrops,
    upsertDrop,
    deleteDrop,
    getStudies,
    getStudyRows,
    getIndexFolders,
    upsertStudy,
    deleteStudy,
    subscribe,
    getSubscribers,
    updateSubscriber,
    deleteSubscriber,
    uploadImage,
    uploadPublicImage,
    uploadNoteMedia,
    deleteNoteMedia,
    getSession,
    signIn,
    signUp,
    signOut,
    onAuthChange,
    sendNoteEmail
  };
})();
