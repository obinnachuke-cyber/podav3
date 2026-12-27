/* ============================================================
   _worker.js — Cloudflare Worker entry point (Workers + Static Assets)

   This repo deploys as a single Cloudflare Worker with a static-assets
   binding (see wrangler.toml: `main` points to this file, copied into
   dist/_worker.js by build.js; `[assets]` binds the rest of dist/ as
   env.ASSETS). Cloudflare requires a real Worker script — not just a
   static-assets binding — before it will accept runtime variables or
   secrets, which is exactly what this file provides.

   Routing: two POST API routes are handled here; every other request
   (the whole static site) falls straight through to env.ASSETS.fetch().

   Secrets (RESEND_API_KEY, ADMIN_EMAIL) and plain vars (SUPABASE_URL,
   SUPABASE_ANON_KEY, SITE_URL) are read only from `env` — never
   hardcoded here, never logged, never sent to the browser.
   ============================================================ */

const RESEND_BATCH_LIMIT = 100;
const FROM_ADDRESS = "poda <notes@podapodapoda.co>";
const REPLY_TO = "notes@podapodapoda.co";

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/* ============================================================
   /api/notes-send
   ============================================================ */

async function verifyAdmin(request, env, action = "send Market Notes") {
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false, status: 401, error: "Sign in required." };

  // A missing runtime variable looks exactly like a bad login from the
  // outside, so name it. Only the variable names are reported, never values.
  const missing = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "ADMIN_EMAIL"].filter(k => !env[k]);
  if (missing.length) {
    return { ok: false, status: 500, error: `The server is missing: ${missing.join(", ")}. Set them in Cloudflare.` };
  }

  let res;
  try {
    res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`
      }
    });
  } catch (e) {
    return { ok: false, status: 502, error: "Could not verify your session." };
  }
  if (!res.ok) {
    // Say what Supabase answered, so "bad key" and "bad login" can be told apart.
    const why = await res.json().catch(() => ({}));
    const detail = `Supabase said ${res.status}: ${why.msg || why.message || why.error_description || why.error || "no detail"}`;
    return { ok: false, status: 401, error: "Invalid or expired session.", detail };
  }

  const user = await res.json().catch(() => null);
  const email = String((user && user.email) || "").toLowerCase();
  const adminEmail = String(env.ADMIN_EMAIL || "").toLowerCase();
  if (!email || !adminEmail || email !== adminEmail) {
    return { ok: false, status: 403, error: `This account is not authorized to ${action}.` };
  }
  return { ok: true, token, email };
}

async function supabaseSelect(env, token, table, query) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`
    }
  });
  if (!res.ok) throw new Error(`Supabase read failed (${table}): ${res.status}`);
  return res.json();
}

async function supabaseInsert(env, token, table, row) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify(row)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Supabase write failed (${table}): ${res.status} ${detail}`);
  }
}

async function supabasePatch(env, token, table, query, row) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?${query}`, {
    method: "PATCH",
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify(row)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Supabase update failed (${table}): ${res.status} ${detail}`);
  }
}

function escapeHTML(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function plainExcerpt(note, maxLen = 220) {
  const source = note.subtitle || note.body || "";
  const text = String(source).replace(/\s+/g, " ").trim();
  if (!text) return "Read the latest from poda.";
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

function noteSubject(note) {
  return note.title ? `poda Inbox: ${note.title}` : "poda Inbox";
}

// Notes written in the Market Note Publishing Studio (Module 3) carry a
// pre-rendered emailHtml fragment, generated from the same canonical
// Tiptap JSON as the website (src/editor/render-email.js), stored at
// save/publish time. Older notes have no emailHtml — those keep the
// original excerpt-and-link teaser exactly as before.
function buildEmail(note, siteUrl, unsubscribeUrl) {
  const noteUrl = `${siteUrl}/note.html?id=${encodeURIComponent(note.id)}`;
  const subject = (note.emailSubject && note.emailSubject.trim()) || noteSubject(note);

  const imageBlock = note.coverImage
    ? `<tr><td style="padding:0 28px 20px;"><img src="${escapeHTML(note.coverImage)}" alt="${escapeHTML(note.coverImageAlt || "")}" width="100%" style="display:block;max-width:100%;border:1px solid #26262a;" /></td></tr>`
    : "";

  const bodyBlock = note.emailHtml
    ? `<tr><td style="padding:0 28px 28px;">${String(note.emailHtml).split("%%SITE_URL%%").join(siteUrl)}</td></tr>`
    : `
      <tr>
        <td style="padding:0 28px 24px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#333333;">${escapeHTML(plainExcerpt(note))}</td>
      </tr>
      <tr>
        <td style="padding:0 28px 32px;">
          <a href="${noteUrl}" style="display:inline-block;background:#090909;color:#ffffff;text-decoration:none;font-family:'Courier New',monospace;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;padding:14px 24px;">Read the full note &rarr;</a>
        </td>
      </tr>`;

  const previewTextBlock = note.emailPreviewText
    ? `<tr><td style="padding:0 28px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:#666666;">${escapeHTML(note.emailPreviewText)}</td></tr>`
    : "";

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f5f5f3;font-family:Georgia,'Times New Roman',serif;color:#090909;">
    ${preheaderHtml(note.emailPreviewText || plainExcerpt(note))}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f3;padding:32px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #26262a;">
            ${emailHeader(siteUrl, note.issueNumber ? `No. ${note.issueNumber}` : "Market Note")}
            ${imageBlock}
            <tr>
              <td style="padding:0 28px 12px;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.1;font-weight:600;color:#090909;">${escapeHTML(note.title || "poda")}</td>
            </tr>
            ${previewTextBlock}
            ${bodyBlock}
            <tr>
              <td style="padding:20px 28px;border-top:1px solid #26262a;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.08em;color:#999790;">
                poda &mdash; curated clothing<br />
                <a href="${unsubscribeUrl}" style="color:#999790;">Unsubscribe</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = note.emailHtml
    ? `${note.title || "poda"}\n\nRead online: ${noteUrl}\n\n—\npoda — curated clothing\nUnsubscribe: ${unsubscribeUrl}`
    : `${note.title || "poda"}\n\n${plainExcerpt(note)}\n\nRead the full note: ${noteUrl}\n\n` +
      `—\npoda — curated clothing\nUnsubscribe: ${unsubscribeUrl}`;

  return { subject, html, text };
}

async function sendViaResend(env, message) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(message)
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function sendBatchViaResend(env, messages) {
  const res = await fetch("https://api.resend.com/emails/batch", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(messages)
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function handleNotesSend(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }

  const noteId = payload && payload.noteId;
  const mode = payload && payload.mode;
  const confirm = payload && payload.confirm;
  const override = !!(payload && payload.override);

  if (!noteId || (mode !== "test" && mode !== "broadcast")) {
    return json(400, { error: "noteId and a valid mode ('test' or 'broadcast') are required." });
  }

  const auth = await verifyAdmin(request, env);
  if (!auth.ok) return json(auth.status, { error: auth.error });

  let notes;
  try {
    notes = await supabaseSelect(env, auth.token, "notes", `id=eq.${encodeURIComponent(noteId)}&select=data`);
  } catch (e) {
    return json(502, { error: "Could not load the note." });
  }
  const note = notes && notes[0] && notes[0].data;
  if (!note) return json(404, { error: "Note not found." });
  if (note.status !== "published") return json(400, { error: "Only a published note can be emailed." });

  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");

  if (mode === "test") {
    const unsubscribeUrl = `${siteUrl}/unsubscribe.html?token=preview`;
    const { subject, html, text } = buildEmail(note, siteUrl, unsubscribeUrl);

    let result;
    try {
      result = await sendViaResend(env, {
        from: FROM_ADDRESS,
        to: [env.ADMIN_EMAIL],
        reply_to: REPLY_TO,
        subject: `[TEST] ${subject}`,
        html,
        text
      });
    } catch (e) {
      return json(502, { error: "Could not reach Resend." });
    }
    if (!result.ok) {
      return json(502, { error: "Resend rejected the test send.", detail: result.body });
    }
    return json(200, {
      ok: true,
      mode: "test",
      to: env.ADMIN_EMAIL,
      resendId: result.body && result.body.id
    });
  }

  if (confirm !== "SEND") {
    return json(400, { error: "Type SEND to confirm a broadcast." });
  }

  let priorLogs;
  try {
    priorLogs = await supabaseSelect(
      env, auth.token, "send_logs",
      `note_id=eq.${encodeURIComponent(noteId)}&type=eq.broadcast&status=eq.completed` +
      `&select=id,created_at,attempted,succeeded,failed&order=created_at.desc&limit=1`
    );
  } catch (e) {
    return json(502, { error: "Could not check prior sends." });
  }
  if (priorLogs && priorLogs.length && !override) {
    return json(409, {
      error: "This note has already been sent as a broadcast.",
      priorSend: priorLogs[0]
    });
  }

  let subscribers;
  try {
    subscribers = await supabaseSelect(env, auth.token, "subscribers", "select=id,data");
  } catch (e) {
    return json(502, { error: "Could not load subscribers." });
  }

  const active = (subscribers || []).filter(
    row => row.data && row.data.status === "ACTIVE" && String(row.data.email || "").trim()
  );
  const skipped = (subscribers || []).filter(
    row => row.data && row.data.status === "ACTIVE" && !String(row.data.email || "").trim()
  ).length;

  if (!active.length) {
    return json(400, { error: "No active subscribers to send to." });
  }

  const recipients = active.map(row => ({
    email: String(row.data.email).trim(),
    token: row.data.unsubscribeToken || null
  }));

  const subject = noteSubject(note);
  const messages = recipients.map(r => {
    const unsubscribeUrl = `${siteUrl}/unsubscribe.html?token=${encodeURIComponent(r.token || "")}`;
    const built = buildEmail(note, siteUrl, unsubscribeUrl);
    return {
      from: FROM_ADDRESS,
      to: [r.email],
      reply_to: REPLY_TO,
      subject: built.subject,
      html: built.html,
      text: built.text,
      headers: {
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
      }
    };
  });

  const batches = chunk(messages, RESEND_BATCH_LIMIT);
  let succeeded = 0;
  let failed = 0;
  const resendIds = [];

  for (const batch of batches) {
    try {
      const result = await sendBatchViaResend(env, batch);
      const data = result.ok && result.body && Array.isArray(result.body.data) ? result.body.data : [];
      data.forEach(item => {
        if (item && item.id) {
          succeeded++;
          resendIds.push(item.id);
        } else {
          failed++;
        }
      });
      if (data.length < batch.length) failed += batch.length - data.length;
    } catch (e) {
      failed += batch.length;
    }
  }

  const attempted = messages.length;
  const status = failed === 0 ? "completed" : succeeded === 0 ? "failed" : "partial";

  try {
    await supabaseInsert(env, auth.token, "send_logs", {
      note_id: noteId,
      subject,
      type: "broadcast",
      attempted,
      succeeded,
      failed,
      resend_ids: resendIds,
      admin_email: auth.email,
      status
    });
  } catch (e) {
    return json(200, {
      ok: true,
      mode: "broadcast",
      attempted,
      succeeded,
      failed,
      skipped,
      status,
      logWarning: "Send completed but the log entry failed to save."
    });
  }

  return json(200, { ok: true, mode: "broadcast", attempted, succeeded, failed, skipped, status });
}

/* ============================================================
   /api/unsubscribe
   ============================================================ */

async function handleUnsubscribe(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json(400, { error: "Invalid request." });
  }

  const token = String((payload && payload.token) || "").trim();
  if (!token) return json(400, { error: "Missing token." });

  let res;
  try {
    res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/unsubscribe_by_token`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_ANON_KEY,
        "content-type": "application/json"
      },
      body: JSON.stringify({ p_token: token })
    });
  } catch (e) {
    return json(502, { error: "Could not reach the server. Please try again." });
  }

  if (!res.ok) {
    return json(502, { error: "Could not process the request." });
  }

  const result = await res.json().catch(() => null);
  const outcome = typeof result === "string" ? result : "not_found";

  if (outcome === "ok") return json(200, { status: "ok", message: "You've been unsubscribed." });
  if (outcome === "already") return json(200, { status: "already", message: "You were already unsubscribed." });
  return json(200, { status: "not_found", message: "We couldn't find that subscription." });
}

/* ============================================================
   /api/submit-request — Sourcing Desk + Sell-with-poda forms.
   Public (no auth — anyone can submit a request/offer, same as
   before when this just opened a mailto draft). Sends straight to
   CONTACT_EMAIL server-side instead of relying on the visitor's
   own email client.
   ============================================================ */

// Abuse guards for the public submit endpoint. Each one costs a real person
// nothing and stops the cheapest kinds of spam from using up Resend quota.
const SUBMIT_MAX_BODY_BYTES = 20000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Browsers always send Origin on a POST. Requiring it to match this site's own
// host blocks other websites and naive scripts. It does not stop someone who
// forges the header, so the optional rate limiter below is the real brake.
function isSameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch (e) {
    return false;
  }
}

async function handleSubmitRequest(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });

  // Optional Cloudflare rate-limit binding (see wrangler.toml note). If it is
  // not configured the endpoint still works, just without this layer.
  if (env.SUBMIT_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.SUBMIT_LIMITER.limit({ key: ip });
    if (!success) return json(429, { error: "Too many submissions. Please try again in a minute." });
  }

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > SUBMIT_MAX_BODY_BYTES) return json(413, { error: "Request too large." });
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }

  const clean = (value, max) => String(value || "").replace(/[\r\n]+/g, " ").trim().slice(0, max);

  const subjectPrefix = clean(payload.subjectPrefix, 120) || "poda submission";
  if (/\bsourcing\b|request an edit/i.test(subjectPrefix)) return json(410, { error: "Sourcing requests are paused." });
  const prompt = clean(payload.prompt, 120) || "Message";
  const name = clean(payload.name, 200);
  const email = clean(payload.email, 200);
  const instagram = clean(payload.instagram, 200);
  const message = String(payload.message || "").trim().slice(0, 5000);
  const photos = Array.isArray(payload.photos) ? payload.photos.slice(0, 10).map(u => String(u).trim()) : [];

  // The seller application has no free-text message: its photos stay in
  // private storage, so this email only announces it and carries a count.
  const isApplication = payload.kind === "application";
  const sellerType = clean(payload.sellerType, 60);
  const photoCount = Math.max(0, Math.min(12, parseInt(payload.photoCount, 10) || 0));

  if (!name || !email || (!message && !isApplication)) {
    return json(400, { error: "Name, email, and message are required." });
  }
  if (!EMAIL_RE.test(email)) {
    return json(400, { error: "Enter a valid email address." });
  }

  const contactEmail = env.CONTACT_EMAIL;
  if (!contactEmail) {
    return json(500, { error: "Contact email isn't configured." });
  }

  const lines = [
    `${subjectPrefix}:`, "",
    `Name: ${name}`,
    `Email: ${email}`,
    `Instagram: ${instagram}`
  ];
  if (isApplication && sellerType) lines.push(`Type: ${sellerType}`);
  lines.push("");
  if (isApplication) {
    if (message) lines.push("Selling:", message, "");
    lines.push(`Photos: ${photoCount} (private)`);
    lines.push(`Review and decide: ${String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "")}/admin.html (Supply > Applications)`);
  } else {
    lines.push(`${prompt}:`, message);
  }
  if (!isApplication && photos.length) {
    lines.push("", "Photos:");
    photos.forEach(u => lines.push(u));
  }
  const text = lines.join("\n");
  const html = `<pre style="font-family:inherit;white-space:pre-wrap;word-wrap:break-word;">${escapeHTML(text)}</pre>`;

  let result;
  try {
    result = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [contactEmail],
      reply_to: email,
      subject: `${subjectPrefix} — ${name}`,
      html,
      text
    });
  } catch (e) {
    return json(502, { error: "Could not reach Resend." });
  }
  if (!result.ok) {
    return json(502, { error: "Resend rejected the submission.", detail: result.body });
  }

  return json(200, { ok: true });
}

/* ============================================================
   /api/send-invite — emails a supplier their join link.
   Admin only. The browser sends just the invite token. The recipient
   address and supplier name are read from the database with the admin's
   own session, never taken from the request, so this can't be used to
   send mail to arbitrary addresses.
   ============================================================ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildInviteEmail(supplierName, joinUrl, siteUrl) {
  const name = escapeHTML(supplierName || "poda");
  const subject = `You're invited to sell with poda`;

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f2f1ed;font-family:Georgia,'Times New Roman',serif;color:#15151a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ed;padding:32px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #dcdbd6;">
            <tr>
              <td style="padding:32px 32px 8px;"><img src="${siteUrl}/logo-blue.png" alt="poda" height="30" style="display:block;height:30px;width:auto;" /></td>
            </tr>
            <tr>
              <td style="padding:0 32px 20px;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#8a8882;">curated clothing</td>
            </tr>
            <tr>
              <td style="padding:0 32px 14px;font-family:Georgia,'Times New Roman',serif;font-size:30px;line-height:1.12;color:#15151a;">You're invited to join ${name}</td>
            </tr>
            <tr>
              <td style="padding:0 32px 26px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#4a4a47;">
                Create your password to open your closet. Upload your pieces, add the details, and poda chooses what goes live.
              </td>
            </tr>
            <tr>
              <td style="padding:0 32px 30px;">
                <a href="${joinUrl}" style="display:inline-block;background:#15151a;color:#ffffff;text-decoration:none;font-family:'Courier New',monospace;font-size:12px;letter-spacing:0.14em;text-transform:uppercase;padding:15px 26px;">Create your account &rarr;</a>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px;border-top:1px solid #dcdbd6;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.06em;line-height:1.6;color:#8a8882;">
                This link is for you only and works once. If the button does not work, paste this into your browser:<br />
                <span style="word-break:break-all;">${joinUrl}</span>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text =
    `You're invited to join ${supplierName || "poda"}\n\n` +
    `Create your password to open your closet. Upload your pieces, add the details, and poda chooses what goes live.\n\n` +
    `Create your account: ${joinUrl}\n\n` +
    `This link is for you only and works once.\n\n— poda`;

  return { subject, html, text };
}

async function handleSendInvite(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }

  const token = String((payload && payload.token) || "").trim();
  if (!UUID_RE.test(token)) return json(400, { error: "A valid invite token is required." });

  const auth = await verifyAdmin(request, env, "send invites");
  if (!auth.ok) return json(auth.status, { error: auth.error, detail: auth.detail });

  let rows;
  try {
    rows = await supabaseSelect(
      env, auth.token, "supplier_invites",
      `token=eq.${encodeURIComponent(token)}&select=email,used_at,code,suppliers(name)`
    );
  } catch (e) {
    return json(502, { error: "Could not load the invite." });
  }
  const invite = rows && rows[0];
  if (!invite) return json(404, { error: "Invite not found." });
  if (invite.used_at) return json(409, { error: "This invite has already been used." });

  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const joinUrl = invite.code
    ? `${siteUrl}/join/${encodeURIComponent(invite.code)}`
    : `${siteUrl}/seller.html?invite=${encodeURIComponent(token)}`;
  const supplierName = invite.suppliers && invite.suppliers.name;
  const { subject, html, text } = buildInviteEmail(supplierName, joinUrl, siteUrl);

  let result;
  try {
    result = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [invite.email],
      reply_to: REPLY_TO,
      subject,
      html,
      text
    });
  } catch (e) {
    return json(502, { error: "Could not reach Resend." });
  }
  if (!result.ok) {
    return json(502, { error: "Resend rejected the invite email.", detail: result.body });
  }
  return json(200, { ok: true, to: invite.email });
}


/* ============================================================
   /api/application-decision — emails an applicant that they were
   accepted or declined. Admin only. The browser sends just the
   application id: the recipient, name and decision are all read from
   the database with the admin's own session, so this cannot be used
   to mail arbitrary addresses or to send a decision that was never
   made. Once sent, `notified_status` records which decision was
   emailed, so a repeat call does not email the person twice.
   ============================================================ */

// joinUrl is the applicant's personal account link. When an accepted applicant
// has one, the email leads them straight into creating their account; without
// one it keeps the older "we'll be in touch" wording.
function buildDecisionEmail(name, decision, siteUrl, joinUrl) {
  const who = escapeHTML(name || "there");
  const accepted = decision === "accepted";
  const withAccount = accepted && !!joinUrl;
  const subject = "Your poda application";
  const headline = accepted ? "We’d like to work with you." : "Thank you for applying.";
  const body = accepted
    ? (withAccount
        ? "Thanks for applying to sell with poda. We liked what you sent and would like to work with you. Create your password to open your closet. Upload your pieces, add the details, and poda chooses what goes live."
        : "Thanks for applying to sell with poda. We liked what you sent and would like to work with you. We’ll be in touch with next steps.")
    : "Thanks for applying to sell with poda. We’re not able to take this one on right now. We appreciate you sharing it with us.";
  const safeJoin = escapeHTML(joinUrl || "");
  const buttonRow = withAccount
    ? `<tr>
              <td style="padding:0 32px 30px;">
                <a href="${safeJoin}" style="display:inline-block;background:#15151a;color:#ffffff;text-decoration:none;font-family:'Courier New',monospace;font-size:12px;letter-spacing:0.14em;text-transform:uppercase;padding:15px 26px;">Create your account &rarr;</a>
              </td>
            </tr>`
    : "";
  const footNote = withAccount
    ? `This link is for you only and works once. If the button does not work, paste this into your browser:<br /><span style="word-break:break-all;">${safeJoin}</span><br /><br />Reply to this email if you have a question.`
    : "Reply to this email if you have a question.";

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f2f1ed;font-family:Georgia,'Times New Roman',serif;color:#15151a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ed;padding:32px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #dcdbd6;">
            <tr>
              <td style="padding:32px 32px 8px;"><img src="${siteUrl}/logo-blue.png" alt="poda" height="30" style="display:block;height:30px;width:auto;" /></td>
            </tr>
            <tr>
              <td style="padding:0 32px 20px;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#8a8882;">curated clothing</td>
            </tr>
            <tr>
              <td style="padding:0 32px 14px;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.15;color:#15151a;">${headline}</td>
            </tr>
            <tr>
              <td style="padding:0 32px 30px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#4a4a47;">
                Hi ${who},<br /><br />${body}
              </td>
            </tr>
            ${buttonRow}
            <tr>
              <td style="padding:18px 32px;border-top:1px solid #dcdbd6;font-family:'Courier New',monospace;font-size:10px;letter-spacing:0.06em;line-height:1.6;color:#8a8882;">
                ${footNote}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = withAccount
    ? `Hi ${name || "there"},\n\n${body}\n\nCreate your account: ${joinUrl}\n\nThis link is for you only and works once. Reply to this email if you have a question.\n\npoda`
    : `Hi ${name || "there"},\n\n${body}\n\nReply to this email if you have a question.\n\npoda`;
  return { subject, html, text };
}

// The unused invite for this applicant's email, as a link, or "". Matched in
// code on the lowercased address, so no characters in an email can act as a
// search wildcard. Read with the admin's session, like the application itself.
async function applicantJoinUrl(env, token, email, siteUrl) {
  try {
    const rows = await supabaseSelect(
      env, token, "supplier_invites",
      "used_at=is.null&select=email,token,code,created_at&order=created_at.desc&limit=200"
    );
    const want = String(email || "").trim().toLowerCase();
    const invite = (rows || []).find(r => String(r.email || "").trim().toLowerCase() === want);
    if (!invite) return "";
    return invite.code
      ? `${siteUrl}/join/${encodeURIComponent(invite.code)}`
      : `${siteUrl}/seller.html?invite=${encodeURIComponent(invite.token)}`;
  } catch (e) {
    return "";
  }
}

async function handleApplicationDecision(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }

  const id = String((payload && payload.id) || "").trim();
  if (!UUID_RE.test(id)) return json(400, { error: "A valid application id is required." });

  const auth = await verifyAdmin(request, env, "email applicants");
  if (!auth.ok) return json(auth.status, { error: auth.error, detail: auth.detail });

  let rows;
  try {
    rows = await supabaseSelect(
      env, auth.token, "seller_applications",
      `id=eq.${encodeURIComponent(id)}&select=name,email,status,notified_status`
    );
  } catch (e) {
    return json(502, { error: "Could not load the application." });
  }
  const app = rows && rows[0];
  if (!app) return json(404, { error: "Application not found." });
  if (app.status !== "accepted" && app.status !== "declined") {
    return json(409, { error: "Accept or decline the application first." });
  }
  if (app.notified_status === app.status) {
    return json(200, { ok: true, already: true, to: app.email });
  }

  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const joinUrl = app.status === "accepted" ? await applicantJoinUrl(env, auth.token, app.email, siteUrl) : "";
  const { subject, html, text } = buildDecisionEmail(app.name, app.status, siteUrl, joinUrl);

  let result;
  try {
    result = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [app.email],
      reply_to: REPLY_TO,
      subject,
      html,
      text
    });
  } catch (e) {
    return json(502, { error: "Could not reach Resend." });
  }
  if (!result.ok) {
    return json(502, { error: "Resend rejected the email.", detail: result.body });
  }

  // Remember which decision was emailed. The email is already out, so a
  // failure here is reported but does not undo it.
  const mark = await fetch(`${env.SUPABASE_URL}/rest/v1/seller_applications?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${auth.token}`,
      "content-type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify({ notified_status: app.status })
  }).catch(() => null);

  // `account` says whether the email carried the applicant's account link, so
  // the admin screen can warn when an accepted applicant got none.
  return json(200, { ok: true, to: app.email, recorded: !!(mark && mark.ok), account: !!joinUrl });
}

/* ============================================================
   Checkout — Stripe Checkout, one piece at a time.

   /api/checkout          POST { product_id }  -> { client_secret, publishable_key }
                          for the in-site form, or { url } for Stripe's own page
                          when STRIPE_PUBLISHABLE_KEY is not set
   /api/checkout-cancel   POST { order_id }    releases the hold early
   /api/stripe-webhook    POST from Stripe     marks the sale, frees expired holds

   The Worker talks to Supabase with the service role key, so only this file
   can take a hold or record a sale (see migrations/20261111_checkout.sql).
   Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SUPABASE_SERVICE_ROLE_KEY.
   Var: SHIPPING_FLAT_CENTS. Nothing here is ever sent to the browser.
   ============================================================ */

// Stripe will not create a session shorter than 30 minutes. The database hold
// (32 minutes) is a little longer, so the piece is never free while a
// Stripe page can still take payment.
const STRIPE_SESSION_SECONDS = 31 * 60;

// API version used to create embedded sessions.
const STRIPE_EMBEDDED_API_VERSION = "2024-06-20";

// Names only, never values. A 503 reports which setting is missing so a
// mistake in the Cloudflare dashboard is quick to find.
function checkoutMissing(env) {
  return ["STRIPE_SECRET_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SITE_URL"].filter(name => !env[name]);
}

function checkoutConfigured(env) {
  return checkoutMissing(env).length === 0;
}

function notReady(env, extra) {
  return json(503, { error: "not_ready", missing: checkoutMissing(env).concat(extra || []) });
}

// Stripe takes form bodies with bracket keys: a[b][0][c]=value.
function stripeForm(obj, prefix, out) {
  const pairs = out || [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item !== null && typeof item === "object") stripeForm(item, `${name}[${i}]`, pairs);
        else pairs.push([`${name}[${i}]`, String(item)]);
      });
    } else if (typeof value === "object") {
      stripeForm(value, name, pairs);
    } else {
      pairs.push([name, String(value)]);
    }
  }
  return pairs;
}

async function stripeApi(env, path, params, idempotencyKey, apiVersion) {
  const headers = {
    Authorization: `Bearer ${String(env.STRIPE_SECRET_KEY).trim()}`,
    "content-type": "application/x-www-form-urlencoded"
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (apiVersion) headers["Stripe-Version"] = apiVersion;
  const res = await fetch(`https://api.stripe.com${path}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(stripeForm(params || {})).toString()
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

// Supabase has two kinds of server key. The legacy service_role key is a JWT
// (it starts with "eyJ") and goes in both headers. The newer sb_secret_ key is
// not a JWT and goes in the apikey header only; Supabase rejects it as a Bearer
// token. Either works here, whichever is stored as SUPABASE_SERVICE_ROLE_KEY.
function serviceHeaders(env) {
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || "");
  const headers = { apikey: key, "content-type": "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function sbRpc(env, fn, args) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: serviceHeaders(env),
    body: JSON.stringify(args || {})
  });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

// The buyer clicked Buy. Take a hold on the piece, open a Stripe page for it.
async function handleCheckout(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });
  if (!checkoutConfigured(env)) return notReady(env);

  if (env.CHECKOUT_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.CHECKOUT_LIMITER.limit({ key: ip });
    if (!success) return json(429, { error: "slow_down" });
  }

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return json(413, { error: "bad_request" });
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "bad_request" });
  }
  const productId = String((payload && payload.product_id) || "");
  if (!UUID_RE.test(productId)) return json(400, { error: "bad_request" });

  const hold = await sbRpc(env, "create_order_hold", { p_product: productId });
  if (!hold.ok) {
    const msg = String((hold.body && hold.body.message) || "");
    if (msg.includes("poda_held")) return json(409, { error: "held" });
    if (msg.includes("poda_sold")) return json(409, { error: "sold" });
    if (msg.includes("poda_unavailable")) return json(409, { error: "unavailable" });
    console.error("create_order_hold failed:", hold.status, msg);
    return json(502, { error: "checkout_failed" });
  }
  const order = hold.body;

  const site = String(env.SITE_URL).replace(/\/$/, "");
  const currency = String(order.currency || "USD").toLowerCase();
  const shipping = parseInt(env.SHIPPING_FLAT_CENTS, 10);
  // With STRIPE_PUBLISHABLE_KEY set, the payment form opens inside the site
  // (Stripe Embedded Checkout). Without it, the buyer is sent to Stripe's own
  // page as before, so deploying this before adding the key breaks nothing.
  const embedded = !!env.STRIPE_PUBLISHABLE_KEY;
  const params = {
    mode: "payment",
    client_reference_id: order.order_id,
    ...(embedded
      ? { ui_mode: "embedded", return_url: `${site}/thanks.html` }
      : {
          success_url: `${site}/thanks.html`,
          cancel_url: `${site}/index.html?checkout=cancelled&order=${order.order_id}`
        }),
    expires_at: Math.floor(Date.now() / 1000) + STRIPE_SESSION_SECONDS,
    line_items: [{
      quantity: 1,
      price_data: {
        currency,
        unit_amount: order.price_cents,
        product_data: { name: [order.brand, order.title].filter(Boolean).join(" — ").slice(0, 240) }
      }
    }],
    shipping_address_collection: { allowed_countries: ["US"] },
    metadata: { order_id: order.order_id },
    payment_intent_data: { metadata: { order_id: order.order_id } },
    // Shown beside the Pay button, so the terms are in front of the buyer.
    custom_text: {
      submit: {
        message: `Final sale unless a piece is not as described. Full policies: ${site}/policies.html`
      }
    }
  };
  // One flat rate. Left out (free shipping) if no valid amount is set.
  if (Number.isInteger(shipping) && shipping > 0) {
    params.shipping_options = [{
      shipping_rate_data: {
        type: "fixed_amount",
        display_name: "Shipping",
        fixed_amount: { amount: shipping, currency }
      }
    }];
  }
  // Sales tax stays off until STRIPE_TAX_ENABLED is "true" and Stripe Tax is set
  // up in the Stripe dashboard. Tax is added on top of the price and shipping.
  if (String(env.STRIPE_TAX_ENABLED || "").toLowerCase() === "true") {
    params.automatic_tax = { enabled: true };
    params.line_items[0].price_data.tax_behavior = "exclusive";
    if (params.shipping_options) params.shipping_options[0].shipping_rate_data.tax_behavior = "exclusive";
  }

  let session;
  try {
    // The version is pinned for embedded sessions: Stripe renamed the
    // ui_mode value "embedded" in newer API versions, and this one accepts it.
    session = await stripeApi(
      env, "/v1/checkout/sessions", params, `checkout-${order.order_id}`,
      embedded ? STRIPE_EMBEDDED_API_VERSION : undefined
    );
  } catch (e) {
    session = { ok: false, status: 0, body: {} };
  }
  const reply = embedded ? session.body.client_secret : session.body.url;
  if (!session.ok || !reply) {
    // No payment page, so no hold: free the piece straight away.
    try { await sbRpc(env, "release_order", { p_order: order.order_id }); } catch (e) { /* the hold lapses by itself */ }
    const why = session.body && session.body.error && session.body.error.message;
    console.error("Stripe session failed:", session.status, why || "");
    // `why` is Stripe's own message, already masked by Stripe. The site shows it
    // only in a tab opened with ?checkout_test=1.
    return json(502, { error: "payment_unavailable", why: String(why || (session.status ? `Stripe answered ${session.status} with no client secret` : "could not reach Stripe")).slice(0, 300) });
  }

  // Remember the session so a cancel can expire it. Not fatal if it fails.
  try { await sbRpc(env, "attach_order_session", { p_order: order.order_id, p_session: session.body.id }); } catch (e) { /* ignore */ }
  return embedded
    ? json(200, { client_secret: session.body.client_secret, publishable_key: env.STRIPE_PUBLISHABLE_KEY, order_id: order.order_id })
    : json(200, { url: session.body.url, order_id: order.order_id });
}

// The buyer came back from Stripe without paying: free the piece now instead
// of making everyone wait for the hold to run out.
async function handleCheckoutCancel(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });
  if (!checkoutConfigured(env)) return notReady(env);

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return json(413, { error: "bad_request" });
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "bad_request" });
  }
  const orderId = String((payload && payload.order_id) || "");
  if (!UUID_RE.test(orderId)) return json(400, { error: "bad_request" });

  // Only a still-pending order has a session to expire. A paid order, an
  // expired one and an unknown one all answer null, and nothing happens.
  const found = await sbRpc(env, "order_session", { p_order: orderId });
  const sessionId = found.ok && typeof found.body === "string" ? found.body : null;
  if (sessionId) {
    const expired = await stripeApi(env, `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {});
    if (expired.ok) await sbRpc(env, "release_order", { p_order: orderId });
  }
  return json(200, { ok: true });
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Stripe signs each webhook: header "t=<time>,v1=<hmac of 't.body'>". Nothing is
// trusted until this passes, and a signature older than five minutes is refused.
async function verifyStripeSignature(rawBody, header, secret, toleranceSeconds = 300) {
  let timestamp = null;
  const signatures = [];
  for (const part of String(header || "").split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") signatures.push(value);
  }
  if (!timestamp || !signatures.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSeconds) return false;

  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const expected = Array.from(new Uint8Array(mac)).map(b => b.toString(16).padStart(2, "0")).join("");
  return signatures.some(s => timingSafeEqualHex(s, expected));
}

function addressLine(address) {
  if (!address) return "No address collected";
  const cityLine = [address.city, [address.state, address.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [address.line1, address.line2, cityLine, address.country].filter(Boolean).join(", ") || "No address collected";
}

// A plain email to the admin for something that needs a human right now.
async function alertAdmin(env, subject, lines) {
  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) return;
  const text = lines.join("\n");
  try {
    const sent = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [env.ADMIN_EMAIL],
      subject,
      html: `<pre style="font-family:inherit;white-space:pre-wrap;word-wrap:break-word;">${escapeHTML(text)}</pre>`,
      text
    });
    // Resend answers an error instead of throwing, so say so in the logs.
    if (!sent.ok) console.error("Alert email refused:", sent.status, JSON.stringify(sent.body).slice(0, 200));
  } catch (e) {
    console.error("Alert email failed:", e && e.message);
  }
}

// Tells the admin a piece sold, with who to ship to and what the seller is owed.
async function notifyAdminOfSale(env, sale, buyer, sellerResult) {
  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) return;
  const money = cents => new Intl.NumberFormat("en-US", {
    style: "currency", currency: sale.currency || "USD"
  }).format((cents || 0) / 100);
  const subject = sale.conflict
    ? `Refund needed: ${sale.title}`
    : `Sold: ${sale.title}, ${money(sale.price_cents)}`;
  const lines = [
    sale.conflict
      ? "This payment arrived after the hold ran out and the piece was already sold. Refund the buyer in Stripe."
      : "A piece just sold.",
    "",
    `Piece: ${[sale.brand, sale.title].filter(Boolean).join(" ")}`,
    `Price: ${money(sale.price_cents)}`,
    `Shipping paid: ${money(sale.shipping_cents)}`,
    `Seller: ${sale.supplier_name || "unknown"}`,
    sale.payout_status === "none"
      ? "Seller share: none, this is a poda piece"
      : `Seller share: ${money(sale.seller_payout_cents)} (poda keeps ${money(sale.commission_cents)})`,
    "",
    `Buyer: ${buyer.name || "no name"} <${buyer.email || "no email"}>`,
    `Ship to: ${addressLine(buyer.address)}`,
    ...({
      sent: ["The seller was emailed the ship-to address and told to reply with tracking."],
      no_email: ["The seller was NOT emailed: their seller record has no contact email. Send them the ship-to address yourself."],
      failed: ["The seller email failed. Send them the ship-to address yourself."]
    }[sellerResult] || []),
    "",
    `Record it and mark the seller paid: ${String(env.SITE_URL || "").replace(/\/$/, "")}/admin.html (Supply, Orders)`
  ];
  const text = lines.join("\n");
  try {
    const sent = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [env.ADMIN_EMAIL],
      subject,
      html: `<pre style="font-family:inherit;white-space:pre-wrap;word-wrap:break-word;">${escapeHTML(text)}</pre>`,
      text
    });
    // Resend answers an error instead of throwing, so say so in the logs.
    if (!sent.ok) console.error("Alert email refused:", sent.status, JSON.stringify(sent.body).slice(0, 200));
  } catch (e) {
    console.error("Sale email failed:", e && e.message);
  }
}

/* ---- Emails to the buyer ---- */

function moneyText(cents, currency) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format((cents || 0) / 100);
}

// Tracking pages for the carriers poda uses. "Other" has no link: the number
// is shown as text.
const CARRIERS = {
  USPS: n => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`,
  UPS: n => `https://www.ups.com/track?tracknum=${encodeURIComponent(n)}`,
  FedEx: n => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`,
  DHL: n => `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${encodeURIComponent(n)}`,
  Other: null
};

// One look for every email poda sends a buyer. Everything that came from a
// person or a seller is escaped before it reaches this function's callers.
function buyerEmailShell(siteUrl, heading, innerHTML) {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f2f1ed;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ed;padding:24px 12px;">
      <tr><td align="center">
        <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #d9d8d2;">
          <tr><td style="padding:22px 28px 0 28px;"><a href="${siteUrl}" style="font-family:Impact,'Arial Narrow Bold',Arial,sans-serif;font-style:italic;font-size:30px;color:#244CFF;text-decoration:none;">poda</a></td></tr>
          <tr><td style="padding:18px 28px 6px 28px;font-family:Georgia,'Times New Roman',serif;font-size:26px;line-height:1.15;color:#15151A;">${escapeHTML(heading)}</td></tr>
          <tr><td style="padding:6px 28px 26px 28px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#15151A;">${innerHTML}</td></tr>
          <tr><td style="padding:16px 28px;border-top:1px solid #e6e5df;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.6;color:#8a8882;">poda, selective retail<br>Questions? Reply to this email.<br><a href="${siteUrl}/policies.html" style="color:#8a8882;">Shipping and returns</a></td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function emailRows(rows) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0;border-top:1px solid #e6e5df;">${
    rows.map(([label, value, bold]) =>
      `<tr><td style="padding:8px 0;border-bottom:1px solid #e6e5df;color:#5a5a56;">${escapeHTML(label)}</td>` +
      `<td align="right" style="padding:8px 0;border-bottom:1px solid #e6e5df;${bold ? "font-weight:bold;" : ""}">${escapeHTML(value)}</td></tr>`
    ).join("")}</table>`;
}

function oneLine(text) {
  return String(text || "").replace(/[\r\n]+/g, " ").trim();
}

function buildConfirmationEmail(siteUrl, sale, buyer, totalCents) {
  const piece = oneLine([sale.brand, sale.title].filter(Boolean).join(" "));
  const first = oneLine(buyer.name).split(/\s+/)[0];
  const shipping = sale.shipping_cents || 0;
  const tax = (totalCents || 0) - sale.price_cents - shipping;
  const rows = [[piece, moneyText(sale.price_cents, sale.currency)]];
  if (shipping > 0) rows.push(["Shipping", moneyText(shipping, sale.currency)]);
  if (tax > 0) rows.push(["Tax", moneyText(tax, sale.currency)]);
  rows.push(["Total", moneyText(totalCents || sale.price_cents + shipping, sale.currency), true]);

  const address = addressLine(buyer.address);
  const html = buyerEmailShell(siteUrl, "Your order is confirmed", `
    <p style="margin:0 0 8px 0;">${first ? `Thank you, ${escapeHTML(first)}.` : "Thank you."} Your payment went through and the piece is yours.</p>
    ${emailRows(rows)}
    <p style="margin:0 0 6px 0;"><strong>Shipping to</strong><br>${escapeHTML(address)}</p>
    <p style="margin:14px 0 0 0;"><strong>What happens next</strong><br>
      We email you tracking the moment it goes out.
      Every piece is final sale unless it arrives not as described. The details are in
      <a href="${siteUrl}/policies.html" style="color:#244CFF;">Shipping and returns</a>.</p>`);

  const text = [
    first ? `Thank you, ${first}.` : "Thank you.",
    "Your payment went through and the piece is yours.",
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    `Shipping to: ${address}`,
    "",
    "We email you tracking when it goes out.",
    `Every piece is final sale unless it arrives not as described: ${siteUrl}/policies.html`,
    "",
    "poda, selective retail. Questions? Reply to this email."
  ].join("\n");

  return { subject: `Your poda order: ${piece}`, html, text };
}

function buildShippedEmail(siteUrl, order, carrier, tracking) {
  const piece = oneLine([order.brand, order.title].filter(Boolean).join(" "));
  const link = tracking && CARRIERS[carrier] ? CARRIERS[carrier](tracking) : null;
  const trackingLine = tracking
    ? `${carrier && carrier !== "Other" ? `${carrier} ` : ""}tracking number ${tracking}`
    : "";
  const address = addressLine(order.shipping_address);

  const html = buyerEmailShell(siteUrl, "Your order has shipped", `
    <p style="margin:0 0 8px 0;">${escapeHTML(piece)} is on its way.</p>
    ${tracking ? `<p style="margin:14px 0;"><strong>Tracking</strong><br>${escapeHTML(trackingLine)}${
      link ? `<br><a href="${escapeHTML(link)}" style="color:#244CFF;">Track your package</a>` : ""}</p>` : ""}
    <p style="margin:14px 0 0 0;"><strong>Shipping to</strong><br>${escapeHTML(address)}</p>
    <p style="margin:14px 0 0 0;">Delivery times depend on the carrier. If anything looks wrong when it arrives, reply to this email.
      See <a href="${siteUrl}/policies.html" style="color:#244CFF;">Shipping and returns</a>.</p>`);

  const text = [
    `${piece} is on its way.`,
    "",
    ...(tracking ? [trackingLine, ...(link ? [`Track your package: ${link}`] : []), ""] : []),
    `Shipping to: ${address}`,
    "",
    "Delivery times depend on the carrier. If anything looks wrong when it arrives, reply to this email.",
    `Shipping and returns: ${siteUrl}/policies.html`
  ].join("\n");

  return { subject: `Your poda order has shipped: ${piece}`, html, text };
}

// Sent when an order is fully refunded, from either refund route. The refund
// amount is the whole payment: price, shipping and any tax.
function buildRefundEmail(siteUrl, order) {
  const piece = oneLine([order.brand, order.title].filter(Boolean).join(" "));
  const first = oneLine(order.buyer_name).split(/\s+/)[0];
  const total = order.amount_total_cents || ((order.price_cents || 0) + (order.shipping_cents || 0));
  const rows = [[piece, moneyText(order.price_cents, order.currency)]];
  if ((order.shipping_cents || 0) > 0) rows.push(["Shipping", moneyText(order.shipping_cents, order.currency)]);
  const tax = total - (order.price_cents || 0) - (order.shipping_cents || 0);
  if (tax > 0) rows.push(["Tax", moneyText(tax, order.currency)]);
  rows.push(["Total refunded", moneyText(total, order.currency), true]);

  const html = buyerEmailShell(siteUrl, "Your order has been refunded", `
    <p style="margin:0 0 8px 0;">${first ? `Hi ${escapeHTML(first)}, we` : "We"} refunded your order to the card you paid with.</p>
    ${emailRows(rows)}
    <p style="margin:14px 0 0 0;">Your bank decides when the money shows on your statement. It often takes 5 to 10 business days.
      If you have questions, reply to this email.</p>`);

  const text = [
    first ? `Hi ${first}, we refunded your order to the card you paid with.` : "We refunded your order to the card you paid with.",
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    "Your bank decides when the money shows on your statement. It often takes 5 to 10 business days.",
    "If you have questions, reply to this email.",
    "",
    "poda, selective retail."
  ].join("\n");

  return { subject: `Your poda order was refunded: ${piece}`, html, text };
}

// Returns "sent", "no_email", "off" or "failed". Never throws: a refund that
// already happened must not turn into an error because an email failed.
async function emailBuyerRefund(env, order) {
  if (!env.RESEND_API_KEY) return "off";
  if (!order || !order.buyer_email) return "no_email";
  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const { subject, html, text } = buildRefundEmail(siteUrl, order);
  try {
    const sent = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [order.buyer_email],
      reply_to: env.CONTACT_EMAIL || REPLY_TO,
      subject, html, text
    });
    return sent.ok ? "sent" : "failed";
  } catch (e) {
    console.error("Refund email failed:", e && e.message);
    return "failed";
  }
}

async function emailBuyerConfirmation(env, sale, buyer, totalCents) {
  if (!env.RESEND_API_KEY) return;
  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const piece = [sale.brand, sale.title].filter(Boolean).join(" ");
  if (!buyer.email) {
    await alertAdmin(env, "An order has no buyer email", [
      `Order ${sale.order_id} for ${piece} was paid, but Stripe sent no email address.`,
      "Contact the buyer from the Stripe payment, and ship to the address in the Orders tab."
    ]);
    return;
  }
  const { subject, html, text } = buildConfirmationEmail(siteUrl, sale, buyer, totalCents);
  let result;
  try {
    result = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [buyer.email],
      reply_to: env.CONTACT_EMAIL || REPLY_TO,
      subject, html, text
    });
  } catch (e) {
    result = { ok: false, status: 0, body: {} };
  }
  if (!result.ok) {
    await alertAdmin(env, "The buyer's confirmation email did not send", [
      `Order ${sale.order_id} for ${piece} was recorded, but the confirmation to ${buyer.email} failed (status ${result.status}).`,
      "Email the buyer yourself so they know the order went through."
    ]);
  }
}

// Stripe's processing fee on a payment. It comes out of poda's share, so the
// Payouts dashboard needs it to show what poda really keeps. This is best
// effort and can never fail a sale: if Stripe has no fee yet or a call fails,
// the order simply has no fee recorded and the dashboard says so.
async function recordStripeFee(env, sessionId, orderId) {
  try {
    const query = new URLSearchParams({ "expand[]": "payment_intent.latest_charge.balance_transaction" });
    const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}?${query}`, {
      headers: { Authorization: `Bearer ${String(env.STRIPE_SECRET_KEY).trim()}` }
    });
    if (!res.ok) return;
    const body = await res.json().catch(() => null);
    const charge = body && body.payment_intent && body.payment_intent.latest_charge;
    const fee = charge && charge.balance_transaction && charge.balance_transaction.fee;
    if (!Number.isInteger(fee) || fee < 0) return;
    await sbRpc(env, "record_order_fee", { p_order: orderId, p_fee: fee });
  } catch (e) {
    console.error("Could not record the Stripe fee:", e && e.message);
  }
}

// Stripe tells us what happened. Returning 500 makes Stripe try again, so a
// failure to record a payment is never silent.
async function handleStripeWebhook(request, env, ctx) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!env.STRIPE_WEBHOOK_SECRET || !checkoutConfigured(env)) {
    return notReady(env, env.STRIPE_WEBHOOK_SECRET ? [] : ["STRIPE_WEBHOOK_SECRET"]);
  }

  const raw = await request.text();
  // trim: a space or line break pasted after the secret would fail every check.
  const valid = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), String(env.STRIPE_WEBHOOK_SECRET).trim());
  if (!valid) return json(400, { error: "bad_signature" });

  let event;
  try { event = JSON.parse(raw); } catch (e) { return json(400, { error: "bad_body" }); }
  // Refunds and disputes are about a charge, not a checkout session.
  if (event && (event.type === "charge.refunded" || event.type === "charge.dispute.created")) {
    return handleChargeEvent(env, event);
  }
  const session = event && event.data && event.data.object;
  const orderId = session && session.metadata && session.metadata.order_id;
  // Not a checkout this site started: acknowledge and ignore.
  if (!orderId || !UUID_RE.test(orderId)) return json(200, { received: true });

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    // A payment method that settles later completes the session unpaid first.
    if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
      return json(200, { received: true });
    }
    const customer = session.customer_details || {};
    const ship = (session.collected_information && session.collected_information.shipping_details)
      || session.shipping_details || session.shipping || null;
    const buyer = {
      email: customer.email || session.customer_email || null,
      name: (ship && ship.name) || customer.name || null,
      address: (ship && ship.address) || customer.address || null
    };
    const done = await sbRpc(env, "complete_order", {
      p_order: orderId,
      p_session: session.id,
      p_email: buyer.email,
      p_name: buyer.name,
      p_address: buyer.address,
      p_shipping_cents: (session.total_details && session.total_details.amount_shipping) || 0,
      p_amount_total: session.amount_total ?? null
    });
    if (!done.ok) {
      const why = (done.body && done.body.message) || "no detail";
      console.error("complete_order failed:", done.status, why);
      // The money is taken but the sale is not recorded. Say so loudly. Stripe
      // keeps retrying this webhook, so it also fixes itself once the cause does.
      await alertAdmin(env, "Payment received but NOT recorded", [
        "Stripe took a payment, but the site could not record the sale. Stripe will keep retrying.",
        "",
        `Stripe session: ${session.id}`,
        `Order id: ${orderId}`,
        `Amount: ${((session.amount_total || 0) / 100).toFixed(2)} ${String(session.currency || "").toUpperCase()}`,
        `Buyer: ${buyer.email || "unknown"}`,
        "",
        `The database said: ${done.status} ${why}`,
        "",
        "Run migrations/20261111_checkout_selftest.sql in Supabase to see what is wrong. A common cause is re-running SELLER_CARDS_APPLY.sql without running migrations/20261111_checkout.sql after it."
      ]);
      return json(500, { error: "complete_failed" });
    }
    // Tell the admin and the buyer once. Stripe may send the same event twice.
    // A conflict payment is going to be refunded, so the buyer is not told
    // the order is confirmed.
    if (done.body && done.body.newly_paid) {
      const task = (async () => {
        // The seller first, so the admin's email can say whether they were told.
        const sellerResult = await emailSellerOfSale(env, done.body, buyer);
        await notifyAdminOfSale(env, done.body, buyer, sellerResult);
        if (!done.body.conflict) await emailBuyerConfirmation(env, done.body, buyer, session.amount_total);
        await recordStripeFee(env, session.id, orderId);
      })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(task); else await task;
    }
    return json(200, { received: true });
  }

  if (event.type === "checkout.session.expired") {
    const released = await sbRpc(env, "release_order", { p_order: orderId });
    if (!released.ok) return json(500, { error: "release_failed" });
  }
  return json(200, { received: true });
}

/* ============================================================
   /api/order-shipped — emails the buyer that their order shipped, with
   tracking, and records it on the order. Admin only. The buyer's address
   and the piece are read from the database with the admin's own session,
   never taken from the request, so this cannot be used to email anyone else.
   ============================================================ */
const TRACKING_RE = /^[A-Za-z0-9][A-Za-z0-9 \-]{2,59}$/;

async function handleOrderShipped(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return json(413, { error: "Request too large." });
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }

  const orderId = String((payload && payload.order_id) || "");
  if (!UUID_RE.test(orderId)) return json(400, { error: "A valid order is required." });
  let carrier = String((payload && payload.carrier) || "").trim();
  const tracking = String((payload && payload.tracking_number) || "").trim();
  if (carrier && !(carrier in CARRIERS)) return json(400, { error: "Choose USPS, UPS, FedEx, DHL or Other." });
  if (tracking && !TRACKING_RE.test(tracking)) return json(400, { error: "The tracking number can use letters, numbers, spaces and hyphens only." });
  if (tracking && !carrier) carrier = "Other";

  const auth = await verifyAdmin(request, env, "send shipping emails");
  if (!auth.ok) return json(auth.status, { error: auth.error, detail: auth.detail });

  let rows;
  try {
    rows = await supabaseSelect(env, auth.token, "orders", `id=eq.${encodeURIComponent(orderId)}&select=*`);
  } catch (e) {
    return json(502, { error: "Could not load the order." });
  }
  const order = rows && rows[0];
  if (!order) return json(404, { error: "Order not found." });
  if (!("tracking_number" in order)) {
    return json(409, { error: "Run migrations/20261112_order_shipping.sql in Supabase first." });
  }
  if (order.status !== "paid" || order.conflict) {
    return json(409, { error: "Only a paid order that is not waiting for a refund can be shipped." });
  }
  if (!order.buyer_email) {
    return json(422, { error: "This order has no buyer email. Mark it shipped without an email." });
  }

  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const { subject, html, text } = buildShippedEmail(siteUrl, order, carrier, tracking);
  let sent;
  try {
    sent = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [order.buyer_email],
      reply_to: env.CONTACT_EMAIL || REPLY_TO,
      subject, html, text
    });
  } catch (e) {
    sent = { ok: false, status: 0, body: {} };
  }
  if (!sent.ok) return json(502, { error: "The email did not send, so the order was not changed." });

  const now = new Date().toISOString();
  try {
    await supabasePatch(env, auth.token, "orders", `id=eq.${encodeURIComponent(orderId)}`, {
      shipped_at: order.shipped_at || now,
      carrier: carrier || null,
      tracking_number: tracking || null,
      shipped_email_sent_at: now
    });
  } catch (e) {
    return json(502, { error: "The email was sent, but saving the order failed. Mark it shipped by hand.", emailed: true });
  }
  return json(200, { ok: true, emailed: true, shipped_at: order.shipped_at || now });
}

/* ============================================================
   Refunds, disputes, seller sale emails and the ship-by reminder.

   /api/order-refund   admin only. Refunds the buyer in full through Stripe,
                       then marks the order refunded. A refund made by hand in
                       the Stripe dashboard is caught by the charge.refunded
                       webhook below, so the admin screen never drifts.
   ============================================================ */

async function stripeGet(env, path) {
  const res = await fetch(`https://api.stripe.com${path}`, {
    headers: { Authorization: `Bearer ${String(env.STRIPE_SECRET_KEY).trim()}` }
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function handleOrderRefund(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!checkoutConfigured(env)) return notReady(env);

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return json(413, { error: "Request too large." });
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "Invalid request body." });
  }
  const orderId = String((payload && payload.order_id) || "");
  if (!UUID_RE.test(orderId)) return json(400, { error: "A valid order is required." });

  const auth = await verifyAdmin(request, env, "refund orders");
  if (!auth.ok) return json(auth.status, { error: auth.error, detail: auth.detail });

  let rows;
  try {
    rows = await supabaseSelect(env, auth.token, "orders",
      `id=eq.${encodeURIComponent(orderId)}&select=id,status,stripe_session_id,payout_status,brand,title,price_cents,shipping_cents,amount_total_cents,currency,buyer_email,buyer_name`);
  } catch (e) {
    return json(502, { error: "Could not load the order." });
  }
  const order = rows && rows[0];
  if (!order) return json(404, { error: "Order not found." });
  if (order.status === "refunded") return json(200, { ok: true, already: true });
  if (order.status !== "paid") return json(409, { error: "Only a paid order can be refunded." });
  if (!order.stripe_session_id) return json(409, { error: "This order has no Stripe payment on record. Refund it in Stripe, then use Record refund." });

  // The refund goes against the payment behind the checkout session.
  const session = await stripeGet(env, `/v1/checkout/sessions/${encodeURIComponent(order.stripe_session_id)}`);
  const paymentIntent = session.ok && session.body && session.body.payment_intent;
  if (!paymentIntent) return json(502, { error: "Stripe could not find the payment for this order." });

  // A full refund: the price, the shipping and any tax. Stripe keeps its own
  // processing fee on a refunded payment, so poda absorbs that fee.
  const refund = await stripeApi(env, "/v1/refunds", {
    payment_intent: paymentIntent,
    metadata: { order_id: order.id }
  }, `refund-${order.id}`);
  const stripeError = refund.body && refund.body.error;
  if (!refund.ok && !(stripeError && stripeError.code === "charge_already_refunded")) {
    console.error("Stripe refund failed:", refund.status, stripeError && stripeError.message);
    return json(502, { error: `Stripe would not refund this: ${(stripeError && stripeError.message) || "no detail"}` });
  }

  const now = new Date().toISOString();
  try {
    await supabasePatch(env, auth.token, "orders", `id=eq.${encodeURIComponent(orderId)}`, { status: "refunded", refunded_at: now });
  } catch (e) {
    return json(502, { error: "Stripe refunded the buyer, but saving the order failed. Use Record refund to mark it.", refunded: true });
  }
  // The buyer hears about it from poda too, not only from Stripe's receipt.
  const buyerEmail = await emailBuyerRefund(env, order);
  return json(200, { ok: true, refunded_at: now, clawback: order.payout_status === "paid", buyer_email: buyerEmail });
}

// The order a Stripe payment belongs to. The id travels in the payment's
// metadata, set when checkout starts. A payment poda did not start has none.
async function orderIdForPayment(env, paymentIntent) {
  const id = typeof paymentIntent === "string" ? paymentIntent : paymentIntent && paymentIntent.id;
  if (!id) return { orderId: null };
  const found = await stripeGet(env, `/v1/payment_intents/${encodeURIComponent(id)}`);
  if (!found.ok) return { failed: true };
  const orderId = found.body && found.body.metadata && found.body.metadata.order_id;
  return { orderId: orderId && UUID_RE.test(orderId) ? orderId : null };
}

// charge.refunded and charge.dispute.created. A 500 makes Stripe retry, so a
// lookup that failed is never silently dropped.
async function handleChargeEvent(env, event) {
  const obj = event.data.object;
  const { orderId, failed } = await orderIdForPayment(env, obj.payment_intent);
  if (failed) return json(500, { error: "lookup_failed" });
  // A refund for a payment poda did not start is none of the site's business.
  // A dispute is different: it costs money whatever started the payment, so it
  // always reaches the admin, matched to an order or not.
  if (!orderId && event.type !== "charge.dispute.created") return json(200, { received: true });

  const pieceOf = o => [o.brand, o.title].filter(Boolean).join(" ");
  const adminLink = String(env.SITE_URL || "").replace(/\/$/, "") + "/admin.html";
  const stripeBase = event.livemode ? "https://dashboard.stripe.com" : "https://dashboard.stripe.com/test";

  try {
    if (event.type === "charge.refunded") {
      if (obj.refunded !== true) {
        // Only part of the payment came back. The order stays a sale, since the
        // site tracks whole orders, so say so rather than guess.
        const orders = await sbRest(env, { service: true }, "GET", `orders?id=eq.${orderId}&select=title,brand`);
        const piece = orders && orders[0] ? pieceOf(orders[0]) : orderId;
        await alertAdmin(env, `Partial refund: ${piece}`, [
          "Part of a payment was refunded in Stripe. The order still counts as a full sale on the site.",
          "If the whole order should be refunded, refund the rest in Stripe and it will be recorded.",
          "",
          `Order: ${orderId}`,
          `Refunded so far: ${((obj.amount_refunded || 0) / 100).toFixed(2)} ${String(obj.currency || "").toUpperCase()}`
        ]);
        return json(200, { received: true });
      }
      // Only a paid order changes. One refunded through the admin is already
      // marked, so the update matches nothing and nobody is told twice.
      const changed = await sbRest(env, { service: true }, "PATCH", `orders?id=eq.${orderId}&status=eq.paid`,
        { status: "refunded", refunded_at: new Date().toISOString() }, "return=representation");
      if (changed && changed.length) {
        const o = changed[0];
        const buyerEmail = await emailBuyerRefund(env, o);
        await alertAdmin(env, `Refunded: ${pieceOf(o)}`, [
          "A refund made in Stripe was recorded on the order.",
          "",
          `Piece: ${pieceOf(o)}`,
          `Buyer: ${o.buyer_email || "unknown"}`,
          buyerEmail === "sent" ? "The buyer was emailed that the refund went through."
            : buyerEmail === "no_email" ? "The order has no buyer email, so the buyer was not emailed. Write to them yourself."
            : "The refund email to the buyer did not send. Write to them yourself.",
          o.payout_status === "paid"
            ? "The seller was already paid for this order. Recover that money from them: it shows under Payouts as money to recover."
            : "The seller was not paid yet, so there is nothing to recover.",
          "Stripe keeps its processing fee on a refunded payment.",
          "",
          `Open Orders: ${adminLink}`
        ]);
      }
      return json(200, { received: true });
    }

    if (event.type === "charge.dispute.created") {
      const orders = orderId ? await sbRest(env, { service: true }, "GET",
        `orders?id=eq.${orderId}&select=title,brand,buyer_email,buyer_name,payout_status,suppliers(name)`) : [];
      const o = (orders && orders[0]) || {};
      const due = obj.evidence_details && obj.evidence_details.due_by
        ? new Date(obj.evidence_details.due_by * 1000).toUTCString()
        : "not given";
      await alertAdmin(env, `Dispute opened: ${pieceOf(o) || orderId || "unmatched payment"}`, [
        "A buyer disputed a payment with their bank. Answer it in Stripe before the deadline or the money is lost.",
        ...(orderId ? [] : ["poda could not match this payment to an order, so the piece and seller below are unknown. Find the payment in Stripe."]),
        "",
        `Respond by: ${due}`,
        `Reason: ${obj.reason || "not given"}`,
        `Amount: ${((obj.amount || 0) / 100).toFixed(2)} ${String(obj.currency || "").toUpperCase()}`,
        "",
        `Piece: ${pieceOf(o) || "unknown"}`,
        `Seller: ${(o.suppliers && o.suppliers.name) || "unknown"}`,
        `Buyer: ${[o.buyer_name, o.buyer_email].filter(Boolean).join(" · ") || "unknown"}`,
        "",
        `Respond in Stripe: ${stripeBase}/disputes/${obj.id}`,
        "Useful evidence: the order confirmation, the tracking number and delivery proof, and the listing photos and condition notes.",
        `Order: ${adminLink}`
      ]);
      return json(200, { received: true });
    }
  } catch (e) {
    console.error("Charge event failed:", event.type, e && e.message);
    return json(500, { error: "charge_event_failed" });
  }
  return json(200, { received: true });
}

/* ---- Telling the seller their piece sold ---- */

function buildSellerSaleEmail(siteUrl, sale, buyer, supplierName) {
  const piece = oneLine([sale.brand, sale.title].filter(Boolean).join(" "));
  const first = oneLine(supplierName).split(/\s+/)[0];
  const rows = [
    [piece, moneyText(sale.price_cents, sale.currency)],
    ["Your share", moneyText(sale.seller_payout_cents, sale.currency), true]
  ];
  const address = addressLine(buyer.address);
  const shipTo = [oneLine(buyer.name), address].filter(Boolean).join(", ");

  const html = buyerEmailShell(siteUrl, "Your piece sold", `
    <p style="margin:0 0 8px 0;">${first ? `${escapeHTML(first)}, ` : ""}${escapeHTML(piece)} just sold on poda.</p>
    ${emailRows(rows)}
    <p style="margin:0 0 6px 0;"><strong>Ship it to</strong><br>${escapeHTML(shipTo)}</p>
    <p style="margin:14px 0 0 0;"><strong>What to do next</strong><br>
      Pack the piece well and ship it to the address above within 3 business days. Reply to this
      email with the carrier and tracking number as soon as it ships, and we email the buyer their tracking.</p>
    <p style="margin:14px 0 0 0;"><strong>When you are paid</strong><br>
      We pay your share 3 days after the piece is delivered, as long as no issue has been raised.
      If a piece is not as described, arrives damaged from poor packaging or is the wrong item, the buyer
      is refunded and you cover the return shipping.</p>`);

  const text = [
    `${first ? `${first}, ` : ""}${piece} just sold on poda.`,
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    `Ship it to: ${shipTo}`,
    "",
    "Pack the piece well and ship it to the address above within 3 business days. Reply to this email with the carrier and tracking number as soon as it ships, and we email the buyer their tracking.",
    "",
    "We pay your share 3 days after the piece is delivered, as long as no issue has been raised. If a piece is not as described, arrives damaged from poor packaging or is the wrong item, the buyer is refunded and you cover the return shipping.",
    "",
    "poda, selective retail."
  ].join("\n");

  return { subject: `Your piece sold: ${piece}`, html, text };
}

// Returns what happened, so the admin's sale email can say whether the seller
// has the ship-to address. Set NOTIFY_SELLERS to "false" to switch this off.
async function emailSellerOfSale(env, sale, buyer) {
  if (String(env.NOTIFY_SELLERS || "true").toLowerCase() === "false") return "off";
  if (!env.RESEND_API_KEY || sale.conflict || sale.payout_status === "none") return "skipped";
  let seller;
  try {
    const rows = await sbRest(env, { service: true }, "GET", `orders?id=eq.${sale.order_id}&select=suppliers(name,contact_email)`);
    seller = rows && rows[0] && rows[0].suppliers;
  } catch (e) {
    console.error("Seller lookup failed:", e && e.message);
    return "failed";
  }
  const to = seller && String(seller.contact_email || "").trim();
  if (!to) return "no_email";
  const siteUrl = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
  const { subject, html, text } = buildSellerSaleEmail(siteUrl, sale, buyer, seller.name);
  try {
    const sent = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [to],
      reply_to: env.CONTACT_EMAIL || REPLY_TO,
      subject, html, text
    });
    return sent.ok ? "sent" : "failed";
  } catch (e) {
    return "failed";
  }
}

/* ---- Ship-by reminder ----
   The cron job runs every five minutes. Once a day, in the 14:00 UTC window
   (9 or 10 in the morning in New York), it emails the admin every paid order
   still not shipped after SHIP_REMINDER_DAYS days. */
const SHIP_REMINDER_DAYS = 3;

async function runShipReminders(env, now = new Date()) {
  if (!env.SUPABASE_SERVICE_ROLE_KEY || !env.RESEND_API_KEY || !env.ADMIN_EMAIL) return;
  if (now.getUTCHours() !== 14 || now.getUTCMinutes() >= 5) return;
  const cutoff = encodeURIComponent(new Date(now.getTime() - SHIP_REMINDER_DAYS * 86400000).toISOString());
  const rows = await sbRest(env, { service: true }, "GET",
    `orders?status=eq.paid&conflict=eq.false&shipped_at=is.null&paid_at=lt.${cutoff}` +
    `&select=title,brand,buyer_name,paid_at,suppliers(name)&order=paid_at.asc&limit=50`);
  if (!rows || !rows.length) return;
  const adminLink = String(env.SITE_URL || "").replace(/\/$/, "") + "/admin.html";
  await alertAdmin(env, `${rows.length} paid ${rows.length === 1 ? "order has" : "orders have"} not shipped`, [
    `These orders were paid more than ${SHIP_REMINDER_DAYS} days ago and are not marked shipped.`,
    "",
    ...rows.map(o => {
      const days = Math.floor((now.getTime() - new Date(o.paid_at).getTime()) / 86400000);
      return `- ${[o.brand, o.title].filter(Boolean).join(" ")} · ${(o.suppliers && o.suppliers.name) || "unknown seller"} · buyer ${o.buyer_name || "unknown"} · paid ${days} days ago`;
    }),
    "",
    `Open Orders: ${adminLink} (Supply, Orders, Needs action)`
  ]);
}

/* ============================================================
   Router — API routes handled here; everything else falls through
   to the static assets binding (the existing dist/ site, unchanged).
   ============================================================ */
async function serveSellerPage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Method not allowed." });
  let res = await env.ASSETS.fetch(new Request(new URL("/seller.html", url.origin), request));
  // The assets binding may answer seller.html with a redirect to /seller.
  if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
    res = await env.ASSETS.fetch(new Request(new URL(res.headers.get("location"), url.origin), request));
  }
  return res;
}

/* ============================================================
   /api/ig-fetch   admin, POST { url }

   Reads a public Instagram post link and returns its photo, its caption and
   the account handle, so the Index can be filled from a pasted link. The
   photo comes back as a data URL because Instagram's image links expire and
   the browser cannot read them across sites: the admin page re-uploads it to
   poda's own storage.

   Safety: only instagram.com/p, /reel and /tv links are accepted, and only
   images on Instagram's own CDN hosts are fetched, so this cannot be pointed
   at any other address. Best effort: Instagram sometimes refuses
   unauthenticated readers, and then the answer says so plainly.
   ============================================================ */
const IG_POST_RE = /^https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,40})/i;
const IG_IMAGE_HOST_RE = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const IG_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function decodeEntities(text) {
  return String(text || "")
    .replace(/&quot;/g, '"').replace(/&#039;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function metaContent(html, key) {
  const a = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i"));
  const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, "i"));
  return decodeEntities((a && a[1]) || (b && b[1]) || "");
}

// Pulls the handle and caption out of Instagram's own share text, which reads
// like:  12 likes, 1 comments - handle on March 3, 2026: "the caption".
function parseIgShare(description, title) {
  const out = { handle: "", caption: "" };
  const fromDesc = String(description || "").match(/-\s+([A-Za-z0-9._]{1,30})\s+on\s+[^:]+:\s*["“]?([\s\S]*?)["”]?\.?\s*$/);
  if (fromDesc) { out.handle = fromDesc[1]; out.caption = fromDesc[2]; }
  if (!out.caption) {
    const fromTitle = String(title || "").match(/on Instagram:\s*["“]([\s\S]*?)["”]\s*$/);
    if (fromTitle) out.caption = fromTitle[1];
  }
  return out;
}

async function fetchIgPage(pageUrl, userAgent) {
  const res = await fetch(pageUrl, {
    headers: { "user-agent": userAgent, "accept-language": "en-US,en;q=0.9", accept: "text/html" },
    redirect: "follow"
  });
  return res.ok ? res.text() : "";
}

async function handleIgFetch(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  const auth = await verifyAdmin(request, env, "read Instagram posts");
  if (!auth.ok) return json(auth.status, { error: auth.error });

  let body;
  try { body = await request.json(); } catch (e) { return json(400, { error: "Send JSON." }); }
  const match = String((body && body.url) || "").trim().match(IG_POST_RE);
  if (!match) return json(400, { error: "That is not an Instagram post link. Paste a link that looks like instagram.com/p/…" });
  const kind = match[1].toLowerCase() === "p" ? "p" : (match[1].toLowerCase() === "tv" ? "tv" : "reel");
  const link = `https://www.instagram.com/${kind}/${match[2]}/`;

  let handle = "", caption = "";
  const candidates = [];   // photo addresses to try, best first
  const why = [];          // what went wrong, so a failure can be explained
  try {
    // Link-preview readers are the one kind of visitor Instagram serves a
    // plain page to, so ask the way a preview does.
    const html = await fetchIgPage(link, "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uagent.php)");
    if (html) {
      const og = metaContent(html, "og:image");
      if (og) candidates.push(og); else why.push("the post page had no photo");
      const share = parseIgShare(metaContent(html, "og:description"), metaContent(html, "og:title"));
      handle = share.handle; caption = share.caption;
    } else {
      why.push("the post page did not load");
    }
  } catch (e) {
    return json(502, { error: "Could not reach Instagram.", link });
  }

  // The embed page is public too and names the account and the photo. It is
  // read when the first page gave no photo, and again if its photo fails.
  async function readEmbed() {
    try {
      const embed = await fetchIgPage(`${link}embed/captioned/`, IG_BROWSER_UA);
      if (!embed) { why.push("the embed page did not load"); return; }
      const img = embed.match(/class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]*src=["']([^"']+)["']/i)
        || embed.match(/<img[^>]+src=["']([^"']+)["'][^>]*class=["'][^"']*EmbeddedMediaImage/i);
      if (img) candidates.push(decodeEntities(img[1])); else why.push("the embed page had no photo");
      if (!handle) {
        const user = embed.match(/class=["'][^"']*UsernameText[^"']*["'][^>]*>([A-Za-z0-9._]{1,30})</i);
        if (user) handle = user[1];
      }
      if (!caption) {
        const cap = embed.match(/class=["']Caption["'][^>]*>([\s\S]*?)<div class=["']CaptionComments/i);
        if (cap) caption = decodeEntities(cap[1].replace(/<a[^>]*class=["']CaptionUsername["'][\s\S]*?<\/a>/i, "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      }
    } catch (e) { why.push("the embed page could not be read"); }
  }
  if (!candidates.length) await readEmbed();

  const result = { link, handle: "", caption: "", image: "", mime: "", why: "" };
  let tried = 0, embedRead = !candidates.length;
  while (!result.image && tried < candidates.length) {
    const got = await downloadIgImage(candidates[tried++]);
    if (got.data) { result.image = got.data; result.mime = got.mime; break; }
    why.push(got.why);
    if (tried >= candidates.length && !embedRead) { embedRead = true; await readEmbed(); }
  }
  result.handle = IG_HANDLE_RE.test(handle) ? handle : "";
  result.caption = cleanText(caption, 280);
  if (!result.image) result.why = why.join("; ");
  return json(200, result);
}

const IG_BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Downloads one photo from Instagram's own CDN. Every address, including any
// redirect, must be https on an Instagram CDN host, so this can never be
// pointed anywhere else. Returns { data, mime } or { why }.
async function downloadIgImage(address) {
  let target = address;
  for (let hop = 0; hop < 3; hop++) {
    let u;
    try { u = new URL(target); } catch (e) { return { why: "the photo address was not valid" }; }
    if (u.protocol !== "https:" || !IG_IMAGE_HOST_RE.test(u.hostname)) return { why: `the photo is on ${u.hostname}, not Instagram's servers` };
    let res;
    try {
      res = await fetch(u.toString(), {
        redirect: "manual",
        headers: { "user-agent": IG_BROWSER_UA, referer: "https://www.instagram.com/", accept: "image/avif,image/webp,image/*,*/*;q=0.8" }
      });
    } catch (e) { return { why: "the photo request failed" }; }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { target = new URL(res.headers.get("location"), u).toString(); continue; }
    if (!res.ok) return { why: `Instagram's servers answered ${res.status} for the photo` };
    const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) return { why: `the photo came back as ${mime || "an unknown type"}` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length) return { why: "the photo was empty" };
    if (bytes.length > IG_MAX_IMAGE_BYTES) return { why: "the photo was over 8 MB" };
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { data: `data:${mime};base64,${btoa(binary)}`, mime };
  }
  return { why: "the photo address redirected too many times" };
}

/* ============================================================
   Index entries: /index/<name> and /go/<name>

   An Index entry is a published lookbook set that carries a brand or
   reference. /index/<name> serves the study page with that entry's title,
   text and cover image written into the page head, so a link pasted into
   Instagram, iMessage or Slack previews as the entry and not as a blank
   page. /go/<name> sends the visitor to the entry's Instagram and counts the
   click. The destination is always built from a checked handle, never taken
   from the request, so it cannot be used as an open redirect.
   ============================================================ */
const INDEX_KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
const IG_HANDLE_RE = /^[A-Za-z0-9._]{1,30}$/;
// Link-preview fetchers and scripts are not visitors, so they are not counted.
const NOT_A_VISITOR_RE = /bot\b|crawl|spider|facebookexternalhit|facebot|slackbot|whatsapp|telegram|embedly|twitterbot|linkedinbot|discordbot|headlesschrome|curl\/|python-requests|node-fetch/i;

// Finds a published entry by its short name or its id. Reads as the public
// does, so RLS decides what is visible: a draft is never returned.
async function findIndexEntry(env, key) {
  if (!INDEX_KEY_RE.test(key) || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  try {
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/studies?select=id,data&or=(id.eq.${key},data->>slug.eq.${key})&limit=1`,
      { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` } }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !row.data || row.data.status !== "published" || row.data.kind === "folder") return null;   // folders have no page of their own
    return row.data;
  } catch (e) {
    return null;
  }
}

function cleanText(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

function indexHead(entry, siteUrl) {
  const key = entry.slug || entry.id;
  const handle = IG_HANDLE_RE.test(String(entry.instagram || "")) ? String(entry.instagram) : "";
  const rawTitle = cleanText(entry.title, 90).replace(/^@+/, "");
  // An entry named for its account reads as @handle, as on the Index page.
  const name = handle && (!rawTitle || rawTitle.toLowerCase() === handle.toLowerCase()) ? `@${handle}` : (rawTitle || "Index");
  const title = `${name} · poda Index`;
  const description = cleanText(entry.framing, 160)
    ? `${cleanText(entry.framing, 160)} From the poda Index: items we think reflect poda.`
    : "From the poda Index: items we think reflect poda, not for sale.";
  let image = entry.coverImage || (Array.isArray(entry.images) ? entry.images[0] : "") || "";
  if (image && image.startsWith("/")) image = `${siteUrl}${image}`;
  const url = `${siteUrl}/index/${encodeURIComponent(key)}`;
  const tags = [
    `<meta property="og:site_name" content="poda" />`,
    `<meta property="og:type" content="article" />`,
    `<meta property="og:title" content="${escapeHTML(title)}" />`,
    `<meta property="og:description" content="${escapeHTML(description)}" />`,
    `<meta property="og:url" content="${escapeHTML(url)}" />`,
    image ? `<meta property="og:image" content="${escapeHTML(image)}" />` : "",
    image ? `<meta property="og:image:alt" content="${escapeHTML(name)}" />` : "",
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}" />`,
    `<meta name="twitter:title" content="${escapeHTML(title)}" />`,
    `<meta name="twitter:description" content="${escapeHTML(description)}" />`,
    image ? `<meta name="twitter:image" content="${escapeHTML(image)}" />` : ""
  ].filter(Boolean).join("\n  ");
  return { title, description, tags };
}

// The entry as plain HTML, put in the page before any script runs. Visitors
// whose browser or assistant does not run JavaScript, and crawlers, read the
// title, caption, links and the insight text from this. study.js replaces it
// with the full page as soon as it loads.
function indexStaticBody(entry) {
  const handle = IG_HANDLE_RE.test(String(entry.instagram || "")) ? entry.instagram : "";
  const post = /^https:\/\/www\.instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]+\/$/.test(entry.sourceUrl || "") ? entry.sourceUrl : "";
  const credit = String(entry.credit || "").trim() || (handle ? `@${handle}` : "");
  const insights = String(entry.tracyInsights || "").trim();
  const parts = [
    `<h1>${escapeHTML(entry.title || "Index")}</h1>`,
    entry.framing ? `<p>${escapeHTML(entry.framing)}</p>` : "",
    handle ? `<p><a href="https://www.instagram.com/${escapeHTML(handle)}/">@${escapeHTML(handle)} on Instagram</a></p>` : "",
    post ? `<p><a href="${escapeHTML(post)}">View the post</a></p>` : "",
    credit ? `<p>Images: ${escapeHTML(credit)}</p>` : "",
    insights ? `<section aria-label="More"><h2>More</h2><p style="white-space:pre-line">${escapeHTML(insights)}</p></section>` : ""
  ];
  return parts.filter(Boolean).join("\n      ");
}

async function serveIndexEntry(request, env, url, key) {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Method not allowed." });
  let res = await env.ASSETS.fetch(new Request(new URL("/study.html", url.origin), request));
  if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
    res = await env.ASSETS.fetch(new Request(new URL(res.headers.get("location"), url.origin), request));
  }
  const entry = await findIndexEntry(env, key);
  if (!entry || !res.ok) return res;

  const siteUrl = String(env.SITE_URL || url.origin).replace(/\/$/, "");
  const head = indexHead(entry, siteUrl);
  let html = await res.text();
  html = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHTML(head.title)}</title>`)
    .replace(/<meta name="description"[^>]*>/i, `<meta name="description" content="${escapeHTML(head.description)}" />`)
    .replace(/<\/head>/i, `  ${head.tags}\n</head>`)
    .replace(/<p class="status-message" id="studyStatus">[\s\S]*?<\/p>/i, () => `<div id="studyStatus" class="sae-static">\n      ${indexStaticBody(entry)}\n    </div>\n    <noscript><style>.sae-static{opacity:1!important;animation:none!important}</style></noscript>`);
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(request.method === "HEAD" ? null : html, { status: 200, headers });
}

async function handleIndexGo(request, env, ctx, key) {
  const entry = await findIndexEntry(env, key);
  const handle = entry ? String(entry.instagram || "").replace(/^@/, "") : "";
  if (!entry || !IG_HANDLE_RE.test(handle)) return json(404, { error: "Not found." });

  const agent = request.headers.get("user-agent") || "";
  if (request.method === "GET" && !NOT_A_VISITOR_RE.test(agent) && env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_URL) {
    const record = fetch(`${env.SUPABASE_URL}/rest/v1/index_clicks`, {
      method: "POST",
      headers: { ...serviceHeaders(env), Prefer: "return=minimal" },
      body: JSON.stringify({ study_id: entry.id })
    }).catch(() => {});
    // Counting must never slow the redirect or break it.
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(record);
  }
  return new Response(null, {
    status: 302,
    headers: { location: `https://www.instagram.com/${handle}/`, "cache-control": "no-store" }
  });
}

/* ============================================================
   Release emails: the drop, Index sets and the two drop reminders.

   /api/release-send       admin, POST { kind, editId, studyId?, mode, confirm?, override? }
     kind: drop | index | reminder_morning | reminder_soon
     mode: preview   returns the rendered email, sends nothing
           test      sends to the signed-in admin only
           broadcast sends to every active subscriber, after the typed SEND.
                     Reminders cannot be broadcast by hand: they go out on
                     their schedule.
   /api/release-reminders  admin, POST { editId, action, kinds?, confirm? }
     action: status | schedule | cancel
   The Worker's cron trigger (wrangler.toml) runs runDueReminders() every five
   minutes. It needs SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY.

   Tables: release_email_log and release_reminders, created by
   migrations/20261120_release_emails.sql.
   ============================================================ */

const RELEASE_EMAIL_KINDS = ["drop", "index", "reminder_morning", "reminder_soon"];
const MIGRATION_HINT = "Run migrations/20261120_release_emails.sql in the Supabase SQL editor, then try again.";

// Resend's free plan stops at 100 emails a day. Set RESEND_DAILY_LIMIT in
// Cloudflare to the real figure for a paid plan, or to 0 for no limit.
function dailyEmailLimit(env) {
  const raw = env.RESEND_DAILY_LIMIT;
  if (raw === undefined || raw === null || raw === "") return 100;
  const n = Number(raw);
  if (Number.isNaN(n)) return 100;
  return n <= 0 ? Infinity : n;
}

// One Supabase REST call, as the signed-in admin ({ token }) or as the Worker
// itself ({ service: true }, for the cron job, which has no admin session).
async function sbRest(env, auth, method, path, body, prefer) {
  const headers = auth.service
    ? serviceHeaders(env)
    : { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${auth.token}`, "content-type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const detail = typeof data === "string" ? data : JSON.stringify(data);
    const error = new Error(`Supabase ${method} ${path.split("?")[0]} failed: ${res.status} ${detail}`);
    error.status = res.status;
    error.missingTable = /PGRST205|42P01|does not exist|schema cache/i.test(detail || "");
    throw error;
  }
  return data;
}

/* —— The shared look: logo, hidden inbox preview line, clean card, footer —— */

// The hidden line most inboxes show beside the subject. The padding stops the
// first lines of the body leaking into the preview.
function preheaderHtml(text) {
  const pad = "&#847;&zwnj;&nbsp;".repeat(70);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHTML(text)}${pad}</div>`;
}

// Logo on the left, what kind of email it is on the right. The logo's alt text
// is "poda", so the name still shows where images are blocked.
function emailHeader(siteUrl, kicker) {
  return `<tr>
              <td style="padding:24px 32px 20px;border-bottom:1px solid #ebeae5;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
                  <td align="left" valign="middle"><a href="${siteUrl}" style="text-decoration:none;"><img src="${siteUrl}/logo-blue.png" alt="poda" width="88" style="display:block;border:0;outline:none;height:auto;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:600;color:#244cff;" /></a></td>
                  <td align="right" valign="middle" style="font-family:'Courier New',monospace;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#6b6a65;">${escapeHTML(kicker)}</td>
                </tr></table>
              </td>
            </tr>`;
}

function emailShell({ siteUrl, unsubscribeUrl, kicker, preheader, inner }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <title>poda</title>
  </head>
  <body style="margin:0;padding:0;background:#f4f3ef;font-family:Helvetica,Arial,sans-serif;color:#15151a;">
    ${preheaderHtml(preheader)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f3ef;padding:28px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#ffffff;border:1px solid #e3e2dc;">
            ${emailHeader(siteUrl, kicker)}
            ${inner}
            <tr>
              <td style="padding:22px 32px 26px;border-top:1px solid #ebeae5;font-family:'Courier New',monospace;font-size:10px;line-height:1.7;letter-spacing:0.08em;color:#8a8983;">
                poda &mdash; curated clothing<br />
                <a href="${unsubscribeUrl}" style="color:#8a8983;">Unsubscribe</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function emailLabel(text) {
  return `<tr><td style="padding:28px 32px 0;font-family:'Courier New',monospace;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#244cff;">${escapeHTML(text)}</td></tr>`;
}

function emailTitle(text) {
  return `<tr><td style="padding:10px 32px 0;font-family:Georgia,'Times New Roman',serif;font-size:30px;line-height:1.15;font-weight:600;color:#15151a;">${escapeHTML(text)}</td></tr>`;
}

function emailParagraph(text) {
  return `<tr><td style="padding:14px 32px 0;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#3a3a37;">${escapeHTML(text)}</td></tr>`;
}

function emailButton(label, url) {
  return `<tr><td style="padding:28px 32px 32px;"><a href="${escapeHTML(url)}" style="display:inline-block;background:#15151a;color:#ffffff;text-decoration:none;font-family:'Courier New',monospace;font-size:12px;font-weight:bold;letter-spacing:0.12em;text-transform:uppercase;padding:15px 26px;">${escapeHTML(label)} &rarr;</a></td></tr>`;
}

function releaseLabel(r) {
  return r.number == null ? "Folder" : `Folder ${String(r.number).padStart(3, "0")}`;
}

function releaseZone(r) {
  return r.drop_timezone || "America/New_York";
}

// "4:12 PM EST" and "Nov 25", in the release's own timezone.
function timeInZone(iso, zone) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
  } catch (e) {
    return new Date(iso).toUTCString();
  }
}

function dayInZone(iso, zone) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric" }).format(new Date(iso));
  } catch (e) {
    return new Date(iso).toISOString().slice(0, 10);
  }
}

function zonedParts(date, zone) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  });
  const out = {};
  f.formatToParts(date).forEach(p => { if (p.type !== "literal") out[p.type] = Number(p.value); });
  return out;
}

// The UTC moment when a wall clock in `zone` reads y-m-d hh:mm.
function zonedWallToUtc(y, m, d, hh, mm, zone) {
  const want = Date.UTC(y, m - 1, d, hh, mm);
  let guess = want;
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(new Date(guess), zone);
    const got = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = want - got;
    if (!diff) break;
    guess += diff;
  }
  return new Date(guess);
}

function isDropped(release, nowMs) {
  return !!release.launched_at || (!!release.publish_at && Date.parse(release.publish_at) <= nowMs);
}

function releaseSubject(release, tail) {
  const title = String(release.title || "").trim();
  return `poda - ${releaseLabel(release)}${tail ? `: ${tail}` : title ? `: ${title}` : ""}`;
}

/* —— The drop —— */
function buildDropEmail(release, siteUrl, unsubscribeUrl) {
  const title = String(release.title || "").trim() || releaseLabel(release);
  const standfirst = String(release.standfirst || "").replace(/\s+/g, " ").trim();
  const shopUrl = `${siteUrl}/index.html?view=shop`;
  const preheader = standfirst ? standfirst.slice(0, 140) : `${title} is live.`;
  const cover = release.cover_image
    ? `<tr><td style="padding:0;"><img src="${escapeHTML(release.cover_image)}" alt="${escapeHTML(title)}" width="578" style="display:block;width:100%;max-width:100%;height:auto;border:0;" /></td></tr>`
    : "";
  const inner = `${cover}
            ${emailLabel(`${releaseLabel(release)} · live now`)}
            ${emailTitle(title)}
            ${standfirst ? emailParagraph(standfirst) : ""}
            ${emailButton("Shop the drop", shopUrl)}`;
  const text = `${releaseLabel(release)}: ${title}\n\n${standfirst ? `${standfirst}\n\n` : ""}Shop the drop: ${shopUrl}\n\n—\npoda — curated clothing\nUnsubscribe: ${unsubscribeUrl}`;
  return {
    subject: releaseSubject(release),
    preheader,
    html: emailShell({ siteUrl, unsubscribeUrl, kicker: "Drop", preheader, inner }),
    text
  };
}

/* —— An Index set: what just dropped, with its images —— */
const INDEX_EMAIL_IMAGES = 6;

function studyImages(study) {
  return (Array.isArray(study.images) ? study.images : []).map(u => String(u || "").trim()).filter(u => /^https?:\/\//i.test(u));
}

function studyUrl(study, siteUrl) {
  return study.kind && study.slug
    ? `${siteUrl}/index/${encodeURIComponent(study.slug)}`
    : `${siteUrl}/study.html?id=${encodeURIComponent(study.id)}`;
}

function buildIndexEmail(release, study, siteUrl, unsubscribeUrl) {
  const images = studyImages(study);
  const shown = images.slice(0, INDEX_EMAIL_IMAGES);
  const more = images.length - shown.length;
  const title = String(study.title || "").trim() || "New in the Index";
  const framing = String(study.framing || "").replace(/\s+/g, " ").trim();
  const count = `${images.length} image${images.length === 1 ? "" : "s"}`;
  const url = studyUrl(study, siteUrl);
  const preheader = `Just dropped: ${count}. ${title}`;

  // Two images to a row. A lone last image sits in the left cell.
  let grid = "";
  for (let i = 0; i < shown.length; i += 2) {
    const cell = src => src
      ? `<td width="50%" valign="top" style="padding:0 4px 8px;"><img src="${escapeHTML(src)}" alt="" width="270" style="display:block;width:100%;height:auto;border:0;" /></td>`
      : `<td width="50%" style="padding:0 4px 8px;">&nbsp;</td>`;
    grid += `<tr>${cell(shown[i])}${cell(shown[i + 1])}</tr>`;
  }
  const gridBlock = shown.length
    ? `<tr><td style="padding:22px 28px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${grid}</table></td></tr>`
    : "";
  const moreBlock = more > 0
    ? `<tr><td style="padding:2px 32px 0;font-family:'Courier New',monospace;font-size:11px;letter-spacing:0.1em;text-transform:uppercase;color:#6b6a65;">+ ${more} more on the site</td></tr>`
    : "";

  const inner = `${emailLabel(`just dropped · ${count}`)}
            ${emailTitle(title)}
            ${framing ? emailParagraph(framing.length > 260 ? `${framing.slice(0, 260).trimEnd()}…` : framing) : ""}
            ${gridBlock}
            ${moreBlock}
            ${emailButton("See the set", url)}`;
  const text = `Just dropped: ${count}\n${title}\n\n${framing ? `${framing}\n\n` : ""}See the set: ${url}\n\n—\npoda — curated clothing\nUnsubscribe: ${unsubscribeUrl}`;
  return {
    subject: releaseSubject(release, title),
    preheader,
    html: emailShell({ siteUrl, unsubscribeUrl, kicker: "Index", preheader, inner }),
    text
  };
}

/* —— The two reminders. The first line is what an inbox shows next to the subject. —— */
const REMINDER_COPY = {
  reminder_morning: { label: "Standby", preheader: "standby. we'll get those items to you by EOD." },
  reminder_soon: { label: "30 minutes", preheader: "we'll get those items over to you real quick." }
};

function buildReminderEmail(kind, release, siteUrl, unsubscribeUrl) {
  const copy = REMINDER_COPY[kind];
  const zone = releaseZone(release);
  const when = timeInZone(release.publish_at, zone);
  const title = String(release.title || "").trim();
  const heading = title ? `${releaseLabel(release)} · ${title}` : releaseLabel(release);
  const line = `this drop is coming out at ${when}.`;
  const folderUrl = `${siteUrl}/folder.html?id=${encodeURIComponent(release.id)}`;
  const inner = `${emailLabel(copy.label)}
            ${emailTitle(heading)}
            ${emailParagraph(line)}
            ${emailButton("See the folder", folderUrl)}`;
  const text = `${copy.preheader}\n\n${heading}\n${line}\n\nSee the folder: ${folderUrl}\n\n—\npoda — curated clothing\nUnsubscribe: ${unsubscribeUrl}`;
  const subject = kind === "reminder_morning"
    ? releaseSubject(release, `drops today at ${when}`)
    : releaseSubject(release, "30 minutes");
  return {
    subject,
    preheader: copy.preheader,
    html: emailShell({ siteUrl, unsubscribeUrl, kicker: "Reminder", preheader: copy.preheader, inner }),
    text
  };
}

/* —— Sending —— */
function activeRecipients(rows) {
  return (rows || [])
    .filter(row => row.data && row.data.status === "ACTIVE" && String(row.data.email || "").trim())
    .map(row => ({ email: String(row.data.email).trim(), token: row.data.unsubscribeToken || null }));
}

async function deliverToSubscribers(env, recipients, siteUrl, make) {
  const messages = recipients.map(r => {
    const unsubscribeUrl = `${siteUrl}/unsubscribe.html?token=${encodeURIComponent(r.token || "")}`;
    const built = make(unsubscribeUrl);
    return {
      from: FROM_ADDRESS,
      to: [r.email],
      reply_to: REPLY_TO,
      subject: built.subject,
      html: built.html,
      text: built.text,
      headers: {
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
      }
    };
  });
  let succeeded = 0;
  let failed = 0;
  for (const batch of chunk(messages, RESEND_BATCH_LIMIT)) {
    try {
      const result = await sendBatchViaResend(env, batch);
      const data = result.ok && result.body && Array.isArray(result.body.data) ? result.body.data : [];
      data.forEach(item => { if (item && item.id) succeeded++; else failed++; });
      if (data.length < batch.length) failed += batch.length - data.length;
    } catch (e) {
      failed += batch.length;
    }
  }
  const attempted = messages.length;
  const status = failed === 0 ? "completed" : succeeded === 0 ? "failed" : "partial";
  return { attempted, succeeded, failed, status };
}

// Emails already sent today (UTC), from both send logs.
async function emailsSentToday(env, auth) {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  let total = 0;
  for (const table of ["send_logs", "release_email_log"]) {
    try {
      const rows = await sbRest(env, auth, "GET", `${table}?created_at=gte.${encodeURIComponent(since.toISOString())}&select=attempted`);
      total += (rows || []).reduce((n, r) => n + (Number(r.attempted) || 0), 0);
    } catch (e) { /* a missing log counts as zero */ }
  }
  return total;
}

async function loadReleaseRow(env, auth, id) {
  const rows = await sbRest(
    env, auth, "GET",
    `edits?id=eq.${encodeURIComponent(id)}&select=id,number,title,standfirst,status,publish_at,launched_at,drop_timezone,cover_image`
  );
  return rows && rows[0] ? rows[0] : null;
}

function imageFormatWarnings(images) {
  const warnings = [];
  const has = ext => images.some(u => new RegExp(`\\.${ext}(\\?|$)`, "i").test(u));
  if (has("avif")) warnings.push("Some images are AVIF. Not every email app can show AVIF, so those may appear blank.");
  if (has("webp")) warnings.push("Some images are WebP. Outlook for Windows cannot show WebP.");
  return warnings;
}

async function handleReleaseSend(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  let payload;
  try { payload = await request.json(); } catch (e) { return json(400, { error: "Invalid request body." }); }
  const kind = payload && payload.kind;
  const editId = payload && payload.editId;
  const studyId = payload && payload.studyId;
  const mode = payload && payload.mode;
  const confirm = payload && payload.confirm;
  const override = !!(payload && payload.override);
  if (!RELEASE_EMAIL_KINDS.includes(kind) || !editId || !["preview", "test", "broadcast"].includes(mode)) {
    return json(400, { error: "A valid kind, editId and mode are required." });
  }

  const auth = await verifyAdmin(request, env, "send release emails");
  if (!auth.ok) return json(auth.status, { error: auth.error });
  const siteUrl = String(env.SITE_URL || "").replace(/\/$/, "");
  if (!siteUrl) return json(500, { error: "SITE_URL is not set in Cloudflare." });
  const a = { token: auth.token };

  let release;
  try { release = await loadReleaseRow(env, a, editId); } catch (e) { return json(502, { error: "Could not load the release." }); }
  if (!release) return json(404, { error: "Release not found." });

  const now = Date.now();
  let study = null;
  if (kind === "drop") {
    if (release.status === "archived") return json(409, { error: "This release is archived, so there is no drop to announce." });
    if (!isDropped(release, now)) return json(409, { error: "The drop has not opened yet. Send this once the products are live." });
  } else if (kind === "index") {
    if (!studyId) return json(400, { error: "studyId is required for an Index email." });
    if (release.status === "draft") return json(409, { error: "Open the release to the public first, so the link works." });
    try {
      const rows = await sbRest(env, a, "GET", `studies?id=eq.${encodeURIComponent(studyId)}&select=id,data`);
      if (rows && rows[0]) study = { id: rows[0].id, ...rows[0].data };
    } catch (e) { return json(502, { error: "Could not load the Index set." }); }
    if (!study) return json(404, { error: "Index set not found." });
    if (study.relatedDropId !== release.id) return json(409, { error: "That Index set is not part of this release." });
    if (study.status !== "published") return json(409, { error: "Publish the Index set first." });
  } else if (!release.publish_at) {
    return json(409, { error: "Set a drop date and time first." });
  }

  const make = unsubscribeUrl => {
    if (kind === "drop") return buildDropEmail(release, siteUrl, unsubscribeUrl);
    if (kind === "index") return buildIndexEmail(release, study, siteUrl, unsubscribeUrl);
    return buildReminderEmail(kind, release, siteUrl, unsubscribeUrl);
  };
  const warnings = kind === "index" ? imageFormatWarnings(studyImages(study)) : [];

  let subscribers = [];
  try { subscribers = await sbRest(env, a, "GET", "subscribers?select=id,data"); } catch (e) { return json(502, { error: "Could not load subscribers." }); }
  const recipients = activeRecipients(subscribers);
  const limit = dailyEmailLimit(env);

  if (mode === "preview") {
    const built = make(`${siteUrl}/unsubscribe.html?token=preview`);
    const usedToday = await emailsSentToday(env, a);
    return json(200, {
      ok: true,
      subject: built.subject,
      preheader: built.preheader,
      html: built.html,
      text: built.text,
      recipients: recipients.length,
      usedToday,
      dailyLimit: Number.isFinite(limit) ? limit : null,
      warnings
    });
  }

  if (mode === "test") {
    const built = make(`${siteUrl}/unsubscribe.html?token=test`);
    let result;
    try {
      result = await sendViaResend(env, {
        from: FROM_ADDRESS,
        to: [auth.email],
        reply_to: REPLY_TO,
        subject: `[Test] ${built.subject}`,
        html: built.html,
        text: built.text
      });
    } catch (e) { return json(502, { error: "Could not reach Resend." }); }
    if (!result.ok) return json(502, { error: "Resend rejected the test send.", detail: result.body });
    return json(200, { ok: true, mode: "test", to: auth.email });
  }

  // Broadcast
  if (kind.startsWith("reminder")) {
    return json(400, { error: "Reminders go out on their schedule. Use Schedule on the release page." });
  }
  if (confirm !== "SEND") return json(400, { error: "Type SEND to confirm a broadcast." });
  if (!recipients.length) return json(400, { error: "No active subscribers to send to." });

  let prior = null;
  try {
    const rows = await sbRest(
      env, a, "GET",
      `release_email_log?edit_id=eq.${encodeURIComponent(release.id)}&kind=eq.${kind}` +
      (study ? `&study_id=eq.${encodeURIComponent(study.id)}` : "") +
      `&status=in.(completed,partial)&select=id,created_at,attempted,succeeded,failed&order=created_at.desc&limit=1`
    );
    prior = rows && rows[0] ? rows[0] : null;
  } catch (e) {
    if (e.missingTable) return json(503, { error: MIGRATION_HINT });
    return json(502, { error: "Could not check earlier sends." });
  }
  if (prior && !override) {
    return json(409, { error: "This has already been sent to subscribers.", priorSend: prior });
  }

  const used = await emailsSentToday(env, a);
  if (used + recipients.length > limit) {
    return json(409, {
      error: `This would send ${recipients.length} emails and ${used} have gone out today. Your daily limit is ${limit}, so some would not be delivered. Wait until tomorrow, or raise RESEND_DAILY_LIMIT in Cloudflare after upgrading Resend.`
    });
  }

  const sent = await deliverToSubscribers(env, recipients, siteUrl, make);
  const subject = make(`${siteUrl}/unsubscribe.html?token=log`).subject;
  try {
    await sbRest(env, a, "POST", "release_email_log", {
      edit_id: release.id,
      study_id: study ? study.id : null,
      kind,
      subject,
      attempted: sent.attempted,
      succeeded: sent.succeeded,
      failed: sent.failed,
      status: sent.status,
      admin_email: auth.email
    }, "return=minimal");
  } catch (e) {
    console.error("release_email_log insert failed:", e && e.message);
  }
  return json(sent.status === "failed" ? 502 : 200, { ok: sent.status !== "failed", ...sent });
}

/* —— Reminders: planned from the drop time, sent by the cron trigger —— */
function planReminders(release, nowMs) {
  const dropMs = Date.parse(release.publish_at || "");
  if (!Number.isFinite(dropMs)) return [];
  const zone = releaseZone(release);
  const lead = 2 * 60 * 1000;   // a reminder due sooner than this is too late to schedule
  const p = zonedParts(new Date(dropMs), zone);

  const morningAt = zonedWallToUtc(p.year, p.month, p.day, 9, 0, zone);
  const morning = { kind: "morning", label: "Morning of the drop", sendAt: morningAt.toISOString(), feasible: true, why: "" };
  if (morningAt.getTime() <= nowMs + lead) { morning.feasible = false; morning.why = "9:00 AM has already passed."; }
  else if (morningAt.getTime() > dropMs - 60 * 60 * 1000) {
    morning.feasible = false;
    morning.why = "The drop is within an hour of 9:00 AM, so the 30 minute reminder covers it.";
  }

  const soonAt = new Date(dropMs - 30 * 60 * 1000);
  const soon = { kind: "soon", label: "30 minutes before", sendAt: soonAt.toISOString(), feasible: true, why: "" };
  if (soonAt.getTime() <= nowMs + lead) { soon.feasible = false; soon.why = "That time has already passed."; }

  return [morning, soon].map(item => ({
    ...item,
    whenText: `${timeInZone(item.sendAt, zone)} on ${dayInZone(item.sendAt, zone)}`
  }));
}

function remindersReady(env) {
  return !!(env.SUPABASE_SERVICE_ROLE_KEY && env.RESEND_API_KEY && env.SUPABASE_URL && env.SITE_URL);
}

async function handleReleaseReminders(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  let payload;
  try { payload = await request.json(); } catch (e) { return json(400, { error: "Invalid request body." }); }
  const editId = payload && payload.editId;
  const action = payload && payload.action;
  if (!editId || !["status", "schedule", "cancel"].includes(action)) return json(400, { error: "editId and a valid action are required." });
  if (action === "schedule") return json(410, { error: "Timed drop reminders are retired." });

  const auth = await verifyAdmin(request, env, "schedule reminders");
  if (!auth.ok) return json(auth.status, { error: auth.error });
  const a = { token: auth.token };

  let release;
  try { release = await loadReleaseRow(env, a, editId); } catch (e) { return json(502, { error: "Could not load the release." }); }
  if (!release) return json(404, { error: "Release not found." });

  let rows;
  try {
    rows = await sbRest(env, a, "GET", `release_reminders?edit_id=eq.${encodeURIComponent(editId)}&select=*&order=send_at`);
  } catch (e) {
    if (e.missingTable) return json(503, { error: MIGRATION_HINT });
    return json(502, { error: "Could not load reminders." });
  }

  const now = Date.now();
  const dropped = isDropped(release, now);
  const plan = dropped ? [] : planReminders(release, now);

  if (action === "status") {
    let subscribers = [];
    try { subscribers = activeRecipients(await sbRest(env, a, "GET", "subscribers?select=id,data")); } catch (e) { /* count stays 0 */ }
    const limit = dailyEmailLimit(env);
    return json(200, {
      ok: true,
      plan,
      rows,
      ready: remindersReady(env),
      recipients: subscribers.length,
      dailyLimit: Number.isFinite(limit) ? limit : null
    });
  }

  if (action === "cancel") {
    const kinds = Array.isArray(payload.kinds) && payload.kinds.length ? payload.kinds : ["morning", "soon"];
    try {
      await sbRest(
        env, a, "PATCH",
        `release_reminders?edit_id=eq.${encodeURIComponent(editId)}&status=eq.scheduled&kind=in.(${kinds.map(k => encodeURIComponent(k)).join(",")})`,
        { status: "cancelled" }, "return=minimal"
      );
    } catch (e) { return json(502, { error: "Could not cancel the reminders." }); }
    return json(200, { ok: true });
  }

  // schedule
  if (payload.confirm !== "SEND") return json(400, { error: "Type SEND to confirm. These emails go out on their own at the times shown." });
  if (!remindersReady(env)) {
    return json(503, { error: "Reminders need SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY and SITE_URL set in Cloudflare, plus the cron trigger in wrangler.toml." });
  }
  if (dropped) return json(409, { error: "The drop is already open." });
  if (!release.publish_at) return json(409, { error: "Set a drop date and time first." });
  if (release.status === "draft" || release.status === "archived") return json(409, { error: "Open the release to the public first." });

  const wanted = Array.isArray(payload.kinds) && payload.kinds.length ? payload.kinds : ["morning", "soon"];
  const alreadySent = new Set(rows.filter(r => r.status === "sent" || r.status === "sending").map(r => r.kind));
  try {
    await sbRest(env, a, "DELETE", `release_reminders?edit_id=eq.${encodeURIComponent(editId)}&status=in.(scheduled,cancelled,skipped,failed)&kind=in.(${wanted.map(k => encodeURIComponent(k)).join(",")})`, undefined, "return=minimal");
    const toInsert = plan
      .filter(p => wanted.includes(p.kind) && p.feasible && !alreadySent.has(p.kind))
      .map(p => ({ edit_id: editId, kind: p.kind, send_at: p.sendAt, drop_at: release.publish_at, status: "scheduled" }));
    if (!toInsert.length) return json(409, { error: "None of those reminders can be scheduled: the times have passed or are already sent." });
    await sbRest(env, a, "POST", "release_reminders", toInsert, "return=minimal");
    return json(200, { ok: true, scheduled: toInsert.map(r => r.kind) });
  } catch (e) {
    if (e.missingTable) return json(503, { error: MIGRATION_HINT });
    return json(502, { error: "Could not schedule the reminders." });
  }
}

// Cron: send any reminder whose time has come. Runs as the Worker itself, with
// the service key, since nobody is signed in. A reminder is claimed first, so
// two overlapping runs cannot both send it.
async function runDueReminders(env) {
  if (!remindersReady(env)) return;
  const auth = { service: true };
  const siteUrl = String(env.SITE_URL).replace(/\/$/, "");
  let due;
  try {
    due = await sbRest(env, auth, "GET", `release_reminders?status=eq.scheduled&send_at=lte.${encodeURIComponent(new Date().toISOString())}&select=*&order=send_at&limit=5`);
  } catch (e) {
    console.error("Reminder check failed:", e && e.message);
    return;
  }

  for (const row of due || []) {
    let claimed;
    try {
      claimed = await sbRest(env, auth, "PATCH", `release_reminders?id=eq.${row.id}&status=eq.scheduled`, { status: "sending" }, "return=representation");
    } catch (e) { continue; }
    if (!claimed || !claimed.length) continue;

    const finish = (status, note, counts) => sbRest(env, auth, "PATCH", `release_reminders?id=eq.${row.id}`, {
      status,
      note: note || null,
      sent_at: new Date().toISOString(),
      ...(counts || {})
    }, "return=minimal").catch(e => console.error("Reminder update failed:", e && e.message));

    try {
      const now = Date.now();
      if (now - Date.parse(row.send_at) > 45 * 60 * 1000) { await finish("skipped", "Missed its time by more than 45 minutes."); continue; }

      const release = await loadReleaseRow(env, auth, row.edit_id);
      if (!release || release.status === "draft" || release.status === "archived"
          || release.launched_at || !release.publish_at
          || Date.parse(release.publish_at) !== Date.parse(row.drop_at)
          || Date.parse(release.publish_at) <= now) {
        await finish("skipped", "The drop changed, opened or was cancelled, so this reminder was not sent.");
        continue;
      }

      const recipients = activeRecipients(await sbRest(env, auth, "GET", "subscribers?select=id,data"));
      if (!recipients.length) { await finish("skipped", "No active subscribers."); continue; }

      const used = await emailsSentToday(env, auth);
      const limit = dailyEmailLimit(env);
      if (used + recipients.length > limit) {
        await finish("failed", `Daily email limit of ${limit} reached.`);
        await alertAdmin(env, `Reminder not sent: ${releaseLabel(release)}`, [
          `The ${row.kind === "morning" ? "morning" : "30 minute"} reminder for ${releaseLabel(release)} was not sent.`,
          `${used} emails have gone out today and this one needed ${recipients.length}, over the daily limit of ${limit}.`,
          "Upgrade Resend or raise RESEND_DAILY_LIMIT in Cloudflare."
        ]);
        continue;
      }

      const kind = row.kind === "morning" ? "reminder_morning" : "reminder_soon";
      const sent = await deliverToSubscribers(env, recipients, siteUrl, unsub => buildReminderEmail(kind, release, siteUrl, unsub));
      const subject = buildReminderEmail(kind, release, siteUrl, "").subject;
      await sbRest(env, auth, "POST", "release_email_log", {
        edit_id: release.id, kind, subject,
        attempted: sent.attempted, succeeded: sent.succeeded, failed: sent.failed, status: sent.status,
        admin_email: "scheduled"
      }, "return=minimal").catch(e => console.error("release_email_log insert failed:", e && e.message));
      await finish(sent.succeeded > 0 ? "sent" : "failed", null, { attempted: sent.attempted, succeeded: sent.succeeded, failed: sent.failed });
      await alertAdmin(env, `Reminder sent: ${releaseLabel(release)}`, [
        `The ${row.kind === "morning" ? "morning" : "30 minute"} reminder for ${releaseLabel(release)} went to ${sent.succeeded} of ${sent.attempted} subscribers.`
      ]);
    } catch (e) {
      console.error("Reminder send failed:", e && e.message);
      await finish("failed", "Unexpected error while sending.");
    }
  }
}

/* ------------------------------------------------------------
   Supplier interest (/how-it-works). Public, no account.
   The Worker is the only caller of the two database functions, using the
   service role key that never leaves this file. The browser gets back only
   an opaque token it can hand to the application page. It never gets the
   prospect, the stage or whether a referral matched.
   ------------------------------------------------------------ */
async function readSmallJson(request, maxBytes) {
  try {
    const raw = await request.text();
    if (raw.length > maxBytes) return null;
    const body = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch (e) {
    return null;
  }
}

async function callServiceRpc(env, name, args) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: serviceHeaders(env),
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error(`${name} failed with ${res.status}`);
  return res.json();
}

async function publicIntakeGate(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });
  if (env.SUBMIT_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.SUBMIT_LIMITER.limit({ key: ip });
    if (!success) return json(429, { error: "Too many attempts. Please try again in a minute." });
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json(503, { error: "Not available right now." });
  return null;
}

async function handleSupplierInterest(request, env) {
  const blocked = await publicIntakeGate(request, env);
  if (blocked) return blocked;

  const body = await readSmallJson(request, 4096);
  if (!body) return json(400, { error: "Invalid request." });

  // Bots: a filled hidden field, or a form answered faster than a person can.
  // They get a normal-looking answer and nothing is stored.
  const tooFast = Number(body.ms) < 700;
  if (String(body.website || "").trim() || tooFast) return json(200, { ok: true });

  const email = String(body.email || "").trim();
  if (!email || email.length > 200 || !EMAIL_RE.test(email)) {
    return json(400, { error: "Enter a valid email address." });
  }
  const category = ["closet", "store", "brand"].includes(body.category) ? body.category : null;
  const ref = /^[A-Za-z0-9]{20}$/.test(String(body.ref || "")) ? String(body.ref) : null;
  const hint = body.source === "direct" ? "direct" : "organic";
  const details = body.detail_update === true;
  const where = String(body.where || "").trim().slice(0, 300);
  const note = String(body.note || "").trim().slice(0, 1000);

  try {
    let result;
    try {
      result = await callServiceRpc(env, "register_supplier_interest", { p_email: email, p_category: category, p_ref: ref, p_source_hint: hint });
    } catch (e) {
      // Two identical first submissions at once can collide on the unique email. Once more settles it.
      result = await callServiceRpc(env, "register_supplier_interest", { p_email: email, p_category: category, p_ref: ref, p_source_hint: hint });
    }
    if (!result || result.ok !== true) {
      if (result && result.error === "invalid_email") return json(400, { error: "Enter a valid email address." });
      if (result && result.error === "busy") return json(429, { error: "Too many right now. Please try again shortly." });
      return json(500, { error: "Could not save. Please try again." });
    }
    // Interest is saved even if mail is temporarily unavailable. Extra details
    // are sent only by email, so never claim they were delivered if mail fails.
    const inbox = env.CONTACT_EMAIL || env.ADMIN_EMAIL;
    let notified = false;
    if (inbox && env.RESEND_API_KEY) {
      const text = `New seller ${details ? "details" : "interest"}\n\nEmail: ${email}\nType: ${category || "not provided"}${details ? `\nWhere to see their work: ${where || "not provided"}\nAdditional details: ${note || "not provided"}` : ""}`;
      try {
        const sent = await sendViaResend(env, { from: FROM_ADDRESS, to: [inbox], reply_to: email,
          subject: details ? "poda seller interest — more details" : "new poda seller interest",
          text, html: `<pre style="font-family:inherit;white-space:pre-wrap;word-wrap:break-word;">${escapeHTML(text)}</pre>` });
        notified = sent.ok;
        if (!sent.ok) console.error("Seller interest notification failed:", sent.status);
      } catch (e) { console.error("Seller interest notification failed:", e && e.message); }
    } else console.error("Seller interest notification is not configured");
    if (details && !notified) return json(503, { error: "Your email is saved, but details could not be sent. Please try again." });
    return json(200, { ok: true, token: result.token, category: result.category || null });
  } catch (e) {
    console.error("Supplier interest failed:", e && e.message);
    return json(500, { error: "Could not save. Please try again." });
  }
}

/* ============================================================
   /api/edit-request and /api/edit-send: the Edit (personal shopping) flow.
   A visitor asks from the Index. The request is saved (service role, so the
   public can never read it) and emailed to the poda inbox with the visitor
   as reply-to. After Obinna approves Tracy's shortlist in Admin > Edits,
   /api/edit-send emails the edit to the visitor. Nothing is sent to a
   visitor without that admin call.
   ============================================================ */
async function handleEditRequest(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });
  if (env.SUBMIT_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.SUBMIT_LIMITER.limit({ key: ip });
    if (!success) return json(429, { error: "too many requests. try again in a minute." });
  }
  const body = await readSmallJson(request, 4096);
  if (!body) return json(400, { error: "something went wrong. try again." });

  // Bots: a filled hidden field or a form answered faster than a person can.
  // They get a normal answer and nothing is stored or sent.
  if (String(body.website || "").trim() || Number(body.ms) < 1200) return json(200, { ok: true });

  const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
  const ask = String(body.request || "").replace(/\r/g, "").trim().slice(0, 1000);
  if (!EMAIL_RE.test(email)) return json(400, { error: "enter a valid email." });
  if (ask.length < 3) return json(400, { error: "tell us a little more about what you want." });

  let saved = false;
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const res = await fetch(`${env.SUPABASE_URL}/rest/v1/edit_requests`, {
        method: "POST",
        headers: { ...serviceHeaders(env), Prefer: "return=minimal" },
        body: JSON.stringify({ email, request: ask })
      });
      saved = res.ok;
      if (!res.ok) console.error("Edit request save failed:", res.status);
    } catch (e) {
      console.error("Edit request save failed:", e && e.message);
    }
  }

  // The inbox email. Reply goes straight to the visitor.
  const inbox = env.CONTACT_EMAIL || env.ADMIN_EMAIL;
  let emailed = false;
  if (inbox && env.RESEND_API_KEY) {
    const site = String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, "");
    const text = `New edit request:\n\n${ask}\n\nFrom: ${email}\n\nReview and build the edit: ${site}/admin.html (Edits)`;
    try {
      const result = await sendViaResend(env, {
        from: FROM_ADDRESS,
        to: [inbox],
        reply_to: email,
        subject: `poda edit request — ${ask.replace(/\s+/g, " ").slice(0, 70)}`,
        html: `<pre style="font-family:inherit;white-space:pre-wrap;word-wrap:break-word;">${escapeHTML(text)}</pre>`,
        text
      });
      emailed = result.ok;
      if (!result.ok) console.error("Edit request email failed:", result.status);
    } catch (e) {
      console.error("Edit request email failed:", e && e.message);
    }
  }

  // One of the two must have worked, or the visitor is told so.
  if (!saved && !emailed) return json(502, { error: "something went wrong. try again." });
  return json(200, { ok: true });
}

// The email the visitor receives: the shortlist Obinna approved. Names and
// links come from the admin's own data and are escaped before they go in.
function buildEditEmail(row, site) {
  const picks = (Array.isArray(row.shortlist) ? row.shortlist : []).filter(p => p && p.include !== false && p.name);
  const safeUrl = u => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "");
  const mono = "font-family:'Courier New',Courier,monospace;";
  const items = picks.map(p => {
    const link = safeUrl(p.link);
    const img = /^https:\/\//i.test(String(p.image || "")) ? String(p.image) : "";
    const name = link
      ? `<a href="${escapeHTML(link)}" style="color:#244CFF;text-decoration:none;">${escapeHTML(p.name)}</a>`
      : escapeHTML(p.name);
    const photo = img
      ? `<td width="132" valign="top" style="padding:14px 16px 14px 0;border-top:1px dotted #bbb;">${link ? `<a href="${escapeHTML(link)}">` : ""}<img src="${escapeHTML(img)}" width="116" alt="${escapeHTML(p.name)}" style="display:block;width:116px;height:auto;border:1px solid #e3e1db;" />${link ? "</a>" : ""}</td>`
      : "";
    return `<tr>${photo}<td valign="top" style="padding:14px 0;border-top:1px dotted #bbb;">
      <div style="${mono}font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:#8A8882;">${escapeHTML(p.type || "")}</div>
      <div style="font-family:Georgia,'Times New Roman',serif;font-weight:bold;font-size:18px;margin-top:2px;">${name}</div>
      <div style="${mono}font-size:12px;line-height:1.7;color:#4A4A47;margin-top:4px;">${escapeHTML(p.why || "")}</div>
      ${link ? `<div style="${mono}font-size:11px;margin-top:6px;"><a href="${escapeHTML(link)}" style="color:#244CFF;">${escapeHTML(link.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60))} →</a></div>` : ""}</td></tr>`;
  }).join("");
  const note = String(row.note || "").trim();
  const html = `<div style="background:#fff;color:#15151A;max-width:560px;margin:0 auto;padding:28px;">
    <div style="font-family:Georgia,serif;font-weight:bold;font-size:30px;letter-spacing:-.02em;">your edit.</div>
    <p style="${mono}font-size:12px;line-height:1.7;color:#4A4A47;">you asked for “${escapeHTML(String(row.request || "").slice(0, 300))}”. here is where we would look first.</p>
    ${note ? `<p style="${mono}font-size:12px;line-height:1.7;color:#15151A;">${escapeHTML(note)}</p>` : ""}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${items}</table>
    <p style="${mono}font-size:12px;line-height:1.7;color:#4A4A47;border-top:1px dotted #bbb;padding-top:14px;">none of these are a promise of an exact match. reply to this email with anything you want us to look at again.</p>
    <p style="${mono}font-size:12px;margin:0;">— poda</p></div>`;
  const text = [
    "your edit.", "",
    `you asked for "${String(row.request || "").slice(0, 300)}". here is where we would look first.`, "",
    note ? note + "\n" : "",
    ...picks.map(p => `${p.name}${p.type ? ` (${p.type})` : ""}\n${safeUrl(p.link)}\n${p.why || ""}\n`),
    "none of these are a promise of an exact match. reply to this email with anything you want us to look at again.", "", "— poda"
  ].join("\n");
  return { subject: "your edit from poda", html, text };
}

/* /api/link-image: for a pick that is not an Instagram post. Reads the page the
   admin pasted, finds its preview photo and hands it back so the admin can
   save it to poda's own storage. Admin only. Public https addresses only. */
function isPublicHttps(u) {
  if (u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return false;
  return true;
}
async function handleLinkImage(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  const auth = await verifyAdmin(request, env, "read a link");
  if (!auth.ok) return json(auth.status, { error: auth.error });
  let body;
  try { body = await request.json(); } catch (e) { return json(400, { error: "Send JSON." }); }
  let page;
  try { page = new URL(String((body && body.url) || "").trim()); } catch (e) { return json(400, { error: "That is not a web address." }); }
  if (!isPublicHttps(page)) return json(400, { error: "Use a public https link." });

  const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
  const result = { link: page.toString(), title: "", image: "", mime: "", why: "" };
  try {
    const res = await fetch(page.toString(), { headers: { "user-agent": ua, accept: "text/html,*/*" }, redirect: "follow" });
    if (!res.ok) { result.why = `the page answered ${res.status}`; return json(200, result); }
    const html = (await res.text()).slice(0, 400000);
    result.title = cleanText(metaContent(html, "og:title") || (html.match(/<title[^>]*>([^<]*)</i) || [])[1] || "", 120);
    const og = metaContent(html, "og:image") || metaContent(html, "twitter:image");
    if (!og) { result.why = "the page has no preview photo"; return json(200, result); }
    let img;
    try { img = new URL(og, res.url || page); } catch (e) { result.why = "the photo address was not valid"; return json(200, result); }
    if (!isPublicHttps(img)) { result.why = "the photo is not on a public https address"; return json(200, result); }
    const pic = await fetch(img.toString(), { headers: { "user-agent": ua, referer: page.origin + "/", accept: "image/*" } });
    if (!pic.ok) { result.why = `the photo answered ${pic.status}`; return json(200, result); }
    const mime = (pic.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) { result.why = `the photo came back as ${mime || "an unknown type"}`; return json(200, result); }
    const bytes = new Uint8Array(await pic.arrayBuffer());
    if (!bytes.length || bytes.length > IG_MAX_IMAGE_BYTES) { result.why = bytes.length ? "the photo was over 8 MB" : "the photo was empty"; return json(200, result); }
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    result.image = `data:${mime};base64,${btoa(binary)}`;
    result.mime = mime;
    return json(200, result);
  } catch (e) {
    result.why = "the page could not be reached";
    return json(200, result);
  }
}

async function handleEditSend(request, env) {
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!isSameOrigin(request)) return json(403, { error: "Forbidden." });
  const auth = await verifyAdmin(request, env, "send an edit");
  if (!auth.ok) return json(auth.status, { error: auth.error, detail: auth.detail });
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY || !env.RESEND_API_KEY) {
    return json(503, { error: "Sending an edit needs SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY in Cloudflare." });
  }
  const body = await readSmallJson(request, 2048);
  const id = String((body && body.id) || "");
  if (!UUID_RE.test(id)) return json(400, { error: "Missing request id." });

  // Read the saved row, not whatever the browser says, so what was approved is what goes out.
  const got = await fetch(`${env.SUPABASE_URL}/rest/v1/edit_requests?id=eq.${id}&select=*`, { headers: serviceHeaders(env) });
  const rows = got.ok ? await got.json().catch(() => []) : [];
  const row = rows && rows[0];
  if (!row) return json(404, { error: "Request not found." });
  if (row.status === "sent") return json(409, { error: "This edit was already sent." });
  const picks = (Array.isArray(row.shortlist) ? row.shortlist : []).filter(p => p && p.include !== false && p.name);
  if (picks.length < 1) return json(400, { error: "Add at least one pick before sending." });
  if (picks.length > 5) return json(400, { error: "An edit is 3 to 5 picks. Untick some." });

  const mail = buildEditEmail(row, String(env.SITE_URL || "https://podapodapoda.co").replace(/\/$/, ""));
  let result;
  try {
    result = await sendViaResend(env, {
      from: FROM_ADDRESS,
      to: [row.email],
      reply_to: env.CONTACT_EMAIL || env.ADMIN_EMAIL,
      subject: mail.subject,
      html: mail.html,
      text: mail.text
    });
  } catch (e) {
    return json(502, { error: "Could not reach Resend." });
  }
  if (!result.ok) return json(502, { error: "Resend rejected the email.", detail: result.body });

  const now = new Date().toISOString();
  const upd = await fetch(`${env.SUPABASE_URL}/rest/v1/edit_requests?id=eq.${id}`, {
    method: "PATCH",
    headers: { ...serviceHeaders(env), Prefer: "return=minimal" },
    body: JSON.stringify({ status: "sent", approved_at: now, sent_at: now })
  });
  if (!upd.ok) console.error("Edit sent but status not saved:", upd.status);
  return json(200, { ok: true, to: row.email });
}

// A visit to a prospect's own link. Resolved here, server side. The answer is
// only whether the link was valid, so nothing about the prospect leaks.
async function handleReferralVisit(request, env) {
  const blocked = await publicIntakeGate(request, env);
  if (blocked) return blocked;
  const body = await readSmallJson(request, 512);
  if (!body) return json(400, { error: "Invalid request." });
  const ref = /^[A-Za-z0-9]{20}$/.test(String(body.ref || "")) ? String(body.ref) : null;
  const session = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.session || "")) ? String(body.session) : null;
  if (!ref) return json(200, { valid: false });
  try {
    const out = await callServiceRpc(env, "record_referral_visit", { p_ref: ref, p_session: session });
    return json(200, { valid: !!(out && out.valid) });
  } catch (e) {
    console.error("Referral visit failed:", e && e.message);
    return json(200, { valid: false });
  }
}

// Editorial shop-window previews. A product placement is a public teaser only
// when its folder is already public and the piece is accepted, visible and
// available. The full product view and checkout retain their original drop gate.
async function handleFolderProductPreviews(request, env, url) {
  if (request.method !== "GET") return json(405, { error: "Method not allowed." });
  const id = url.searchParams.get("folder") || "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return json(400, { error: "Invalid folder." });
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) return json(503, { error: "Previews unavailable." });
  try {
    // Confirm public visibility with the anonymous reader, never the admin token.
    const folders = await supabaseSelect(env, env.SUPABASE_ANON_KEY, "public_releases",
      new URLSearchParams({ select: "id,status", id: "eq." + id, limit: "1" }).toString());
    if (!Array.isArray(folders) || !folders.some(f => f.id === id && ["scheduled", "live", "archived"].includes(f.status))) {
      return json(404, { error: "Folder not found." });
    }
    const q = new URLSearchParams({
      select: "id,position,created_at,editorial_title,hero_image_id,edits!inner(status),products!inner(title,brand,state,is_available,is_hidden,product_images(id,path,position))",
      edit_id: "eq." + id,
      "edits.status": "in.(scheduled,live,archived)",
      "products.state": "eq.accepted", "products.is_available": "eq.true", "products.is_hidden": "eq.false",
      order: "created_at.desc,id.asc", limit: "500"
    });
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/edit_placements?${q}`, { headers: serviceHeaders(env) });
    if (!res.ok) return json(503, { error: "Previews unavailable." });
    const rows = await res.json();
    const previews = (Array.isArray(rows) ? rows : []).flatMap(p => {
      const product = Array.isArray(p.products) ? p.products[0] : p.products;
      const edit = Array.isArray(p.edits) ? p.edits[0] : p.edits;
      if (!edit || !["scheduled", "live", "archived"].includes(edit.status)) return [];
      if (!product || product.state !== "accepted" || product.is_available !== true || product.is_hidden !== false) return [];
      const images = (product.product_images || []).slice().sort((a, b) =>
        Number(b.id === p.hero_image_id) - Number(a.id === p.hero_image_id) || (a.position || 0) - (b.position || 0));
      const image = images.find(i => typeof i.path === "string" && i.path);
      // Return only public-facing photo/title and the placement time. No price,
      // inventory, seller details, payment IDs, descriptions or private rows.
      return [{ placement_id: p.id, position: p.position, added_at: p.created_at,
        title: p.editorial_title || product.title || "Untitled", brand: product.brand || "",
        image_paths: image ? [image.path] : [] }];
    });
    return new Response(JSON.stringify({ products: previews }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" }
    });
  } catch (_) { return json(503, { error: "Previews unavailable." }); }
}


/* The storefront is no longer a timed-drop landing page. Publish approved
   placements in public, unarchived folders as a public catalog, without
   changing the order-hold RPC or exposing other rows/fields. */
async function handleShopProducts(request, env) {
  if (request.method !== "GET") return json(405, { error: "Method not allowed." });
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY)
    return json(503, { error: "Shop unavailable." });
  try {
    const publicRows = await supabaseSelect(env, env.SUPABASE_ANON_KEY, "public_releases",
      new URLSearchParams({ select: "id,status,drop_open", status: "in.(scheduled,live)", order: "number.desc.nullslast,created_at.desc" }).toString());
    const folders = new Map((Array.isArray(publicRows) ? publicRows : [])
      .filter(f => ["scheduled", "live"].includes(f.status) && UUID_RE.test(f.id))
      .map(f => [f.id, f]));
    if (!folders.size) return new Response(JSON.stringify({ products: [] }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" }
    });
    const serviceRead = async (table, params) => {
      const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?${params}`, { headers: serviceHeaders(env) });
      if (!res.ok) throw new Error("Shop read failed");
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error("Invalid shop response");
      return data;
    };
    const rows = [];
    const folderIds = [...folders.keys()];
    // Limit the URL length and page through the result instead of silently
    // cutting the storefront off at a single PostgREST page.
    for (let j = 0; j < folderIds.length; j += 50) {
      for (let offset = 0; ; offset += 250) {
        const q = new URLSearchParams({
          select: "id,edit_id,position,created_at,editorial_title,editorial_copy,hero_image_id,edits!inner(status),products!inner(id,title,brand,description,category,color,material,size,condition,condition_notes,measurements,price_cents,currency,is_unique,quantity,state,is_available,is_hidden,suppliers(type,name),product_images(id,path,position))",
          edit_id: "in.(" + folderIds.slice(j,j+50).join(",") + ")",
          "edits.status": "in.(scheduled,live)", "products.state": "eq.accepted",
          "products.is_available": "eq.true", "products.is_hidden": "eq.false",
          order: "created_at.desc,id.asc", limit: "250", offset: String(offset)
        });
        const page = await serviceRead("edit_placements", q);
        rows.push(...page);
        if (page.length < 250) break;
      }
    }
    const joined = value => Array.isArray(value) ? value[0] : value;
    const eligible = rows.filter(row => {
      const p = joined(row.products), e = joined(row.edits);
      return folders.has(row.edit_id) && e && ["scheduled", "live"].includes(e.status) &&
        p && UUID_RE.test(p.id) && p.state === "accepted" && p.is_available === true &&
        p.is_hidden === false && Number.isInteger(p.quantity) && p.quantity >= 0;
    });
    const ids = [...new Set(eligible.map(row => joined(row.products).id))];
    // Holds are computed server-side; no order, buyer or seller account
    // details are returned to a visitor.
    const held = new Map();
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i,i+50);
      for (let offset = 0; ; offset += 250) {
        const q = new URLSearchParams({ select: "product_id", product_id: "in.(" + part.join(",") + ")",
          status: "eq.pending", hold_expires_at: "gt." + new Date().toISOString(),
          order: "id.asc", limit: "250", offset: String(offset) });
        const pending = await serviceRead("orders", q);
        pending.forEach(o => { if (part.includes(o.product_id)) held.set(o.product_id, (held.get(o.product_id) || 0) + 1); });
        if (pending.length < 250) break;
      }
    }
    const products = eligible.map(row => {
      const p = joined(row.products), supplier = joined(p.suppliers);
      const images = (Array.isArray(p.product_images) ? p.product_images : []).slice()
        .sort((a,b) => Number(b.id === row.hero_image_id) - Number(a.id === row.hero_image_id) ||
          (a.position || 0) - (b.position || 0));
      const available = p.quantity > (held.get(p.id) || 0);
      const folder = folders.get(row.edit_id);
      return {
        placement_id: row.id, edit_id: row.edit_id, product_id: p.id,
        position: row.position, added_at: row.created_at,
        title: row.editorial_title || p.title || "Untitled", copy: row.editorial_copy || p.description,
        brand: p.brand, category: p.category, color: p.color, material: p.material, size: p.size,
        condition: p.condition, condition_notes: p.condition_notes, measurements: p.measurements,
        price_cents: p.price_cents, currency: p.currency, is_unique: p.is_unique,
        is_available: available, availability: available ? "available" : p.quantity > 0 ? "held" : "sold",
        // Always-on shop: a priced piece in a scheduled or live folder can be bought.
        // The order-hold function in the database makes the same check.
        checkout_allowed: Number(p.price_cents) > 0,
        image_paths: images.map(i => i.path).filter(path => typeof path === "string" && path),
        supplier_name: supplier && supplier.type !== "consignor" ? supplier.name : null,
        supplier_type: supplier ? supplier.type : null
      };
    });
    return new Response(JSON.stringify({ products }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" }
    });
  } catch (error) {
    console.error("Shop catalog unavailable:", error && error.message);
    return json(503, { error: "Shop unavailable." });
  }
}

export default {
  async scheduled(event, env, ctx) {
    // Timed drop reminders are retired. Keep fulfillment reminders running.
    ctx.waitUntil(runShipReminders(env).catch(e => console.error("Ship reminder failed:", e && e.message)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Request an Edit is paused; old entry points now send visitors to Index.
    if (["/source", "/source.html", "/request-an-edit", "/request-edit"].includes(url.pathname)) return Response.redirect(new URL("/index", url.origin).href, 302);

    // Public folders are switched off (see RESTORE_FOLDERS.md): the Archive and
    // folder pages send visitors to the Shop. Delete this line to bring them back.
    if (["/archive", "/archive.html", "/folder", "/folder.html"].includes(url.pathname)) return Response.redirect(new URL("/", url.origin).href, 302);

    // Old page names, kept so saved and shared links still work.
    const MOVED = { "/lookbook": "/index", "/lookbook.html": "/index", "/market-notes": "/inbox", "/market-notes.html": "/inbox" };
    if (MOVED[url.pathname]) return Response.redirect(`${url.origin}${MOVED[url.pathname]}${url.search}`, 301);

    // /index is the Index page. The file is index-list.html because index.html is the homepage.
    if (url.pathname === "/index" || url.pathname === "/index/") {
      return env.ASSETS.fetch(new Request(new URL("/index-list", url), request));
    }

    if (url.pathname.startsWith("/index/") && url.pathname.length > 7) {
      return serveIndexEntry(request, env, url, decodeURIComponent(url.pathname.slice(7)).replace(/\/$/, ""));
    }
    if (url.pathname.startsWith("/go/") && url.pathname.length > 4) {
      return handleIndexGo(request, env, ctx, decodeURIComponent(url.pathname.slice(4)).replace(/\/$/, ""));
    }

    if (url.pathname === "/api/ig-fetch") return handleIgFetch(request, env);
    if (url.pathname === "/api/notes-send") return handleNotesSend(request, env);
    if (url.pathname === "/api/shop-products") return handleShopProducts(request, env);
    if (url.pathname === "/api/folder-product-previews") return handleFolderProductPreviews(request, env, url);
    if (url.pathname === "/api/release-send") return handleReleaseSend(request, env);
    if (url.pathname === "/api/release-reminders") return handleReleaseReminders(request, env);
    if (url.pathname === "/api/unsubscribe") return handleUnsubscribe(request, env);
    if (url.pathname === "/api/submit-request") return handleSubmitRequest(request, env);
    if (url.pathname === "/api/send-invite") return handleSendInvite(request, env);
    if (url.pathname === "/api/application-decision") return handleApplicationDecision(request, env);
    if (url.pathname === "/api/checkout") return handleCheckout(request, env);
    if (url.pathname === "/api/checkout-cancel") return handleCheckoutCancel(request, env);
    if (url.pathname === "/api/stripe-webhook") return handleStripeWebhook(request, env, ctx);
    if (url.pathname === "/api/order-shipped") return handleOrderShipped(request, env);
    if (url.pathname === "/api/order-refund") return handleOrderRefund(request, env);
    if (url.pathname === "/api/supplier-interest") return handleSupplierInterest(request, env);
    if (url.pathname === "/api/referral-visit") return handleReferralVisit(request, env);
    if (["/api/edit-request", "/api/edit-send"].includes(url.pathname)) return json(410, { error: "Request an Edit is paused." });
    if (url.pathname === "/api/link-image") return handleLinkImage(request, env);

    // /join/<code> is the short invite link. The URL stays as typed; the
    // seller page reads the code from the path.
    if (url.pathname.startsWith("/join/")) return serveSellerPage(request, env, url);

    return env.ASSETS.fetch(request);
  }
};
