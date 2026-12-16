/* ============================================================
   edit.js — Edit: personal shopping, on the Index page.

   One strip that never changes height. It moves through four states in
   place: closed, step 1 (email), step 2 (the request), confirmation.

   The email is saved first, as an INQUIRY subscriber, the same way the
   Inquire gate does it: on file, not mailed, unless they tick Market Notes.
   The request goes to /api/edit-request, which saves it privately and
   emails the poda inbox with the visitor as reply-to.

   Also runs the swapping word in "take a look at the items we're looking at".
   ============================================================ */
(function () {
  "use strict";

  const INQ_KEY = "poda:inquiryEmail";
  const EXAMPLES = [
    "brands similar to Prada Sport",
    "archive stores with technical outerwear",
    "more pieces like something in the Index"
  ];
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const reduceMotion = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

  function esc(v) {
    return String(v ?? "")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  }
  function saved() { try { return localStorage.getItem(INQ_KEY) || ""; } catch (e) { return ""; } }
  function remember(email) { try { localStorage.setItem(INQ_KEY, email); } catch (e) { /* asked again next time */ } }

  /* —— the swapping word: items / brands / trends —— */
  function startLookingSwap() {
    const el = document.querySelector("[data-ff-swap]");
    if (!el || el.dataset.swapping) return;
    el.dataset.swapping = "1";
    const words = ["items", "brands", "trends"];
    let i = 0;
    // Lock the highlight to the widest word so the text around it never moves.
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
    window.addEventListener("resize", lock);
    if (reduceMotion) return;
    setInterval(() => {
      el.classList.add("is-out");
      setTimeout(() => {
        i = (i + 1) % words.length;
        el.textContent = words[i];
        el.classList.remove("is-out");
      }, 260);
    }, 2600);
  }

  /* —— the strip —— */
  const state = { step: "closed", email: saved(), request: "", optIn: false, openedAt: 0 };
  let cycleTimer = null;
  let slot = null;

  function strip(q, mid, aux) {
    slot.innerHTML =
      `<section class="edit" aria-label="Request an edit">
        <div class="edit__in">
          <h2 class="edit__q">${q}</h2>
          <div class="edit__mid">${mid}</div>
          <div class="edit__aux">${aux}</div>
        </div>
      </section>`;
  }
  const CLOSE = `<button type="button" class="edit__x" data-act="close" aria-label="Close">×</button>`;

  function stopCycle() { if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; } }

  function render(focus) {
    stopCycle();
    if (state.step === "closed") {
      // The title itself is the way in: same serif and white as the other steps' titles.
      strip(`<button type="button" class="edit__qgo" data-act="open">request an edit →</button>`,
        `<p class="edit__t">tell us what you like and we’ll put together a short edit of brands, shops, or pieces, from the poda index that we think are right for you.</p>`,
        "");
      if (focus) slot.querySelector(".edit__qgo").focus();
      return;
    }
    if (state.step === "email") {
      strip("where can we reach you?",
        `<form novalidate data-form="email">
          <div class="edit__row">
            <input class="edit__input" type="email" name="email" placeholder="email" aria-label="Email address" autocomplete="email" value="${esc(state.email)}" />
            <button class="edit__btn" type="submit">continue →</button>
          </div>
          <label class="edit__opt"><input type="checkbox" name="optin"${state.optIn ? " checked" : ""} /><span>also send me poda’s Market Notes. unsubscribe anytime.</span></label>
          <p class="edit__msg" role="alert" hidden></p>
        </form>`,
        `<span class="edit__step">1/2</span>${CLOSE}`);
      if (focus) slot.querySelector(".edit__input").focus();
      return;
    }
    if (state.step === "request") {
      strip("what are you looking for?",
        `<form novalidate data-form="request">
          <div class="edit__row edit__row--stack-m">
            <textarea class="edit__text" name="request" maxlength="1000" aria-label="What are you looking for?" placeholder="${esc(EXAMPLES[0])}">${esc(state.request)}</textarea>
            <button class="edit__btn" type="submit">send request →</button>
          </div>
          <input class="edit__hp" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" />
          <p class="edit__fine">private to us. you can ask for a specific piece, but we can’t promise an exact match.</p>
          <p class="edit__msg" role="alert" hidden></p>
        </form>`,
        `<span class="edit__step">2/2</span>${CLOSE}`);
      const ta = slot.querySelector(".edit__text");
      if (focus) ta.focus();
      startCycle(ta);
      state.openedAt = Date.now();
      return;
    }
    // done
    strip("got it.",
      `<p class="edit__t">we aim to get back to you within a day with your edit.<br><span class="edit__faint">we’ll write to ${esc(state.email)}</span></p>`,
      CLOSE);
  }

  // The three examples take turns as grey ghost text. They are hints, not choices.
  function startCycle(ta) {
    if (reduceMotion) return;
    let i = 0;
    cycleTimer = setInterval(() => {
      if (!document.body.contains(ta) || ta.value) return;
      ta.classList.add("is-fade");
      setTimeout(() => {
        i = (i + 1) % EXAMPLES.length;
        ta.placeholder = EXAMPLES[i];
        ta.classList.remove("is-fade");
      }, 260);
    }, 3000);
  }

  function message(form, text) {
    const m = form.querySelector(".edit__msg");
    if (!m) return;
    m.textContent = text;
    m.hidden = !text;
  }

  async function submitEmail(form) {
    const email = form.elements.email.value.trim().toLowerCase();
    state.optIn = form.elements.optin.checked;
    if (!EMAIL_RE.test(email)) {
      form.elements.email.setAttribute("aria-invalid", "true");
      message(form, "enter a valid email.");
      return;
    }
    const btn = form.querySelector(".edit__btn");
    btn.disabled = true;
    btn.textContent = "saving…";
    try {
      if (window.PodaDB && typeof window.PodaDB.subscribe === "function") {
        await window.PodaDB.subscribe(state.optIn
          ? { email, source: "edit", about: "edit request" }
          : { email, source: "edit", status: "INQUIRY", consent: false, about: "edit request" });
      }
    } catch (e) {
      // Saving the address for later must never stop someone from asking.
      console.error("Could not save the edit email:", e);
    }
    state.email = email;
    remember(email);
    state.step = "request";
    render(true);
  }

  async function submitRequest(form) {
    const text = form.elements.request.value.trim();
    state.request = form.elements.request.value;
    if (text.length < 3) {
      message(form, "tell us a little about what you want.");
      return;
    }
    const btn = form.querySelector(".edit__btn");
    btn.disabled = true;
    btn.textContent = "sending…";
    message(form, "");
    try {
      const res = await fetch("/api/edit-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: state.email,
          request: text,
          website: form.elements.website.value,
          ms: Date.now() - state.openedAt
        })
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out.ok !== true) throw new Error(out.error || "failed");
      state.request = "";
      state.step = "done";
      render(true);
    } catch (e) {
      // Keep what they typed. Never clear the field on a failure.
      btn.disabled = false;
      btn.textContent = "send request →";
      message(form, (e && e.message && e.message !== "failed") ? e.message : "something went wrong. try again.");
    }
  }

  function mount() {
    const el = document.getElementById("editStrip");
    if (!el) return;
    slot = el;
    stopCycle();
    slot.addEventListener("click", e => {
      const act = e.target.closest("[data-act]");
      if (!act) return;
      if (act.dataset.act === "open") { state.step = "email"; render(true); }
      if (act.dataset.act === "close") { state.step = "closed"; render(true); }
    });
      slot.addEventListener("submit", e => {
      e.preventDefault();
      const form = e.target.closest("form");
      if (!form) return;
      if (form.dataset.form === "email") submitEmail(form);
      if (form.dataset.form === "request") submitRequest(form);
    });
      slot.addEventListener("input", e => {
      if (e.target.matches(".edit__text")) state.request = e.target.value;
    });

    // The Edit link and folder arrive as #edit.
    const wantsOpen = /^#edit/.test(window.location.hash) || /[?&]edit(=|&|$)/.test(window.location.search);
    state.step = wantsOpen ? "email" : "closed";
    render(false);
    if (wantsOpen) {
      slot.scrollIntoView({ block: "center" });
      const input = slot.querySelector(".edit__input");
      if (input) input.focus({ preventScroll: true });
    }
  }

  document.addEventListener("keydown", e => {
    if (!slot) return;
    if (e.key === "Escape" && state.step !== "closed" && slot.contains(document.activeElement)) {
      state.step = "closed";
      render(true);
    }
  });

  window.PodaEdit = { mount };
  // The Index page has the strip in its markup. The homepage draws it later and calls mount().
  mount();
  startLookingSwap();
})();
