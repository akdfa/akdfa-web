/*
 * Client-side form validation for the public pages (contact, join, login, sponsors,
 * newsletter, password reset). Runs in the capture phase so an invalid form never
 * reaches the API handlers in public.js. The server still validates everything.
 */
(function () {
  "use strict";

  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function labelOf(el) {
    const wrap = el.closest("label") || (el.labels && el.labels[0]);
    if (wrap) {
      const clone = wrap.cloneNode(true);
      clone.querySelectorAll("input,select,textarea,.field-error,small,i").forEach((n) => n.remove());
      const t = clone.textContent.replace(/\*/g, "").replace(/^(create an?|your|enter)\s+/i, "").replace(/\s+address$/i, "").trim();
      if (t) return t;
    }
    return el.placeholder || el.name || "This field";
  }

  function check(el, form) {
    if (el.disabled || el.type === "hidden" || el.type === "submit") return "";
    const v = el.type === "password" ? el.value : (el.value || "").trim(); // spaces in a password count
    const label = labelOf(el);
    if (el.required && !v) return el.tagName === "SELECT" ? `Please choose ${label.toLowerCase()}.` : `${label} is required.`;
    if (!v) return "";
    if (el.type === "email" && !EMAIL.test(v)) return "Enter a valid email address, like name@example.com.";
    if (el.type === "tel") {
      const digits = v.replace(/\D/g, "");
      if (!/^[+\d\s()-]+$/.test(v) || digits.length < 10 || digits.length > 15) return "Enter a valid phone number (10–15 digits).";
    }
    if (el.minLength > 0 && v.length < el.minLength) return `${label} must be at least ${el.minLength} characters.`;
    if (el.name === "confirm") {
      const pw = form.querySelector('[name="password"]');
      if (pw && pw.value !== el.value) return "Passwords don't match.";
    }
    return "";
  }

  function show(el, msg) {
    const host = el.closest("label") || el.parentElement;
    let box = host.querySelector(":scope > .field-error");
    if (!msg) {
      if (box) box.remove();
      el.removeAttribute("aria-invalid");
      el.classList.remove("is-invalid");
      return;
    }
    if (!box) {
      box = document.createElement("small");
      box.className = "field-error";
      box.setAttribute("role", "alert");
      host.appendChild(box);
    }
    box.textContent = msg;
    el.setAttribute("aria-invalid", "true");
    el.classList.add("is-invalid");
  }

  const controls = (form) => Array.from(form.querySelectorAll("input, select, textarea"));

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute("novalidate")) return;
    let first = null;
    controls(form).forEach((el) => {
      const msg = check(el, form);
      show(el, msg);
      if (msg && !first) first = el;
    });
    if (first) {
      e.preventDefault();
      e.stopImmediatePropagation();
      first.focus();
    }
  }, true);

  // Re-check a field once the user has touched it; clear the error as soon as it's fixed.
  function live(e) {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.form || !el.form.hasAttribute("novalidate")) return;
    if (e.type !== "input" || el.classList.contains("is-invalid")) show(el, check(el, el.form));
    if (el.name === "password") {
      const confirm = el.form.querySelector('[name="confirm"]');
      if (confirm && confirm.value) show(confirm, check(confirm, el.form));
    }
  }
  document.addEventListener("input", live);
  document.addEventListener("change", live);
  document.addEventListener("focusout", (e) => {
    const el = e.target;
    if (el instanceof HTMLElement && el.form && el.form.hasAttribute("novalidate") && (el.value || "").trim()) live(e);
  });
  document.addEventListener("reset", (e) => {
    if (e.target instanceof HTMLFormElement) setTimeout(() => controls(e.target).forEach((el) => show(el, "")), 0);
  });
})();
