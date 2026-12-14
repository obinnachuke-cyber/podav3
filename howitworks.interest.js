/* ============================================================
   howitworks.interest.js: the email capture shared by all seven screens on
   /how-it-works. One form, so the typed email survives moving between
   screens. It posts to /api/supplier-interest (no account needed) and asks
   for nothing but an email. The category picked on screen 3 rides along.

   Other jobs:
   - reads ?ref= (a prospect's opaque link token) and reports one visit per
     tab to /api/referral-visit. The token is kept for the session so the
     attribution survives moving around the site.
   - after a save, keeps a small handoff in sessionStorage (email, category,
     an opaque token) so the application can fill itself in. No email ever
     goes in a URL. It lasts as long as the tab.
   - a hidden field and a minimum time catch bots; the server checks both.
   - never subscribes anyone to anything.
   ============================================================ */
(function () {
  "use strict";

  var root = document.getElementById("hiw");
  var wrap = root && root.querySelector("[data-interest]");
  if (!wrap) return;

  var form = wrap.querySelector("[data-interest-form]");
  var done = wrap.querySelector("[data-interest-done]");
  var thanks = wrap.querySelector("[data-interest-thanks]");
  var input = form.elements.email;
  var trap = form.elements.website;
  var go = form.querySelector("[data-interest-go]");
  var msg = form.querySelector("[data-interest-msg]");
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var KEY = "poda_interest", REF_KEY = "poda_ref", SESSION_KEY = "poda_vs", SENT_KEY = "poda_ref_sent";
  var loadedAt = Date.now();
  var busy = false;
  var saved = null;   // { email, category, token } once the server has it

  function get(k) { try { return window.sessionStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { window.sessionStorage.setItem(k, v); } catch (e) { /* private mode: carry on */ } }

  /* ---- referral: remember the token, report one visit ---- */
  var ref = null;
  try {
    var q = new URLSearchParams(window.location.search).get("ref");
    if (q && /^[A-Za-z0-9]{20}$/.test(q)) { ref = q; set(REF_KEY, q); }
  } catch (e) { /* ignore */ }
  if (!ref) { var kept = get(REF_KEY); if (kept && /^[A-Za-z0-9]{20}$/.test(kept)) ref = kept; }

  function sessionId() {
    var id = get(SESSION_KEY);
    if (id) return id;
    var bytes = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    id = Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    set(SESSION_KEY, id);
    return id;
  }

  if (ref && !get(SENT_KEY)) {
    set(SENT_KEY, "1");
    try {
      fetch("/api/referral-visit", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ref: ref, session: sessionId() }), keepalive: true
      }).catch(function () {});
    } catch (e) { /* a missed visit never matters to the visitor */ }
  }

  /* ---- the category from screen 3 ---- */
  function category() {
    var on = root.querySelector("[data-choice].is-selected");
    return on ? on.getAttribute("data-choice") : "";
  }

  function post() {
    return fetch("/api/supplier-interest", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: input.value.trim(),
        category: category() || null,
        ref: ref,
        source: document.referrer ? "organic" : "direct",
        website: trap.value,
        ms: Date.now() - loadedAt
      })
    });
  }

  function showError(text) {
    msg.textContent = text;
    input.setAttribute("aria-invalid", text ? "true" : "false");
  }

  function showDone(focus) {
    form.hidden = true;
    done.hidden = false;
    if (focus) thanks.focus({ preventScroll: true });
  }

  /* ---- submit ---- */
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (busy) return;
    var email = input.value.trim();
    if (!email) { showError("enter your email."); input.focus(); return; }
    if (!EMAIL_RE.test(email) || email.length > 200) { showError("enter a valid email."); input.focus(); return; }
    showError("");
    busy = true;
    go.disabled = true;
    post().then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) { return { ok: res.ok, status: res.status, body: body }; });
    }).then(function (r) {
      if (r.ok) {
        saved = { email: email, category: category() || "", token: (r.body && r.body.token) || "" };
        set(KEY, JSON.stringify(saved));
        showDone(true);
        return;
      }
      showError(r.status === 400 ? "enter a valid email." : "could not save that. please try again.");
    }).catch(function () {
      showError("could not save that. please try again.");
    }).then(function () {
      busy = false;
      go.disabled = false;
    });
  });

  input.addEventListener("input", function () { if (msg.textContent) showError(""); });

  /* ---- a category picked after saving is added to the same record ---- */
  root.addEventListener("click", function (ev) {
    if (!saved || !ev.target.closest("[data-choice]")) return;
    var picked = category();
    if (!picked || picked === saved.category) return;
    window.setTimeout(function () {
      var now = category();
      if (!now || now === saved.category) return;
      input.value = saved.email;
      post().then(function (res) {
        if (res.ok) { saved.category = now; set(KEY, JSON.stringify(saved)); }
      }).catch(function () {});
    }, 0);
  });

  /* ---- already registered in this tab ---- */
  try {
    var prior = JSON.parse(get(KEY) || "null");
    if (prior && prior.email) { saved = prior; input.value = prior.email; showDone(false); }
  } catch (e) { /* ignore */ }
})();
