(function () {
  "use strict";
  const root = document.getElementById("sellInterest");
  const app = document.getElementById("apply");
  if (!root || !app) return;

  function route() {
    const application = location.hash === "#apply";
    root.hidden = application;
    app.hidden = !application;
  }
  window.addEventListener("hashchange", route);
  route();

  const start = root.querySelector("[data-sell-start]");
  const thanks = root.querySelector("[data-sell-thanks]");
  const details = root.querySelector("[data-sell-details]");
  const done = root.querySelector("[data-sell-done]");
  const emailForm = root.querySelector("[data-sell-email-form]");
  const emailError = root.querySelector("#sellEmailError");
  const detailsError = root.querySelector("[data-sell-details-error]");
  const loadedAt = Date.now();
  let email = "";
  let referral = "";
  try {
    const candidate = new URLSearchParams(location.search).get("ref") || sessionStorage.getItem("poda_ref") || "";
    if (/^[A-Za-z0-9]{20}$/.test(candidate)) { referral = candidate; sessionStorage.setItem("poda_ref", candidate); }
  } catch (_) { /* storage is optional */ }

  function show(section, target) {
    [start, thanks, details, done].forEach(el => { el.hidden = el !== section; });
    if (target) target.focus();
  }
  function error(box, message) { box.textContent = message; box.hidden = !message; }
  async function post(extra) {
    const response = await fetch("/api/supplier-interest", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(Object.assign({
        email, ref: referral || null, source: document.referrer ? "organic" : "direct",
        website: emailForm.elements.website.value, ms: Date.now() - loadedAt
      }, extra))
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "could not send. please try again.");
    return body;
  }
  emailForm.addEventListener("submit", async function (event) {
    event.preventDefault();
    email = emailForm.elements.email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) {
      error(emailError, "enter a valid email."); emailForm.elements.email.focus(); return;
    }
    error(emailError, "");
    const button = emailForm.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      const result = await post({});
      try { sessionStorage.setItem("poda_interest", JSON.stringify({ email, category: "", token: result.token || "" })); } catch (_) {}
      show(thanks, root.querySelector("[data-sell-thanks-title]"));
    } catch (_) { error(emailError, "could not save that. please try again."); }
    finally { button.disabled = false; }
  });
  root.querySelector("[data-sell-more]").addEventListener("click", function () {
    show(details, root.querySelector("[data-sell-details-title]"));
  });
  details.addEventListener("submit", async function (event) {
    event.preventDefault();
    error(detailsError, "");
    const button = details.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      const result = await post({ detail_update: true, category: details.elements.category.value,
        where: details.elements.where.value.trim(), note: details.elements.note.value.trim() });
      try { sessionStorage.setItem("poda_interest", JSON.stringify({ email, category: details.elements.category.value, token: result.token || "" })); } catch (_) {}
      show(done, root.querySelector("[data-sell-done-title]"));
    } catch (_) { error(detailsError, "could not send your details. your email is saved; please try again."); }
    finally { button.disabled = false; }
  });
})();
