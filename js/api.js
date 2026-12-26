/*
 * AKDFA API client — shared by the public site and the member/committee portal.
 *
 * Base URL resolution order:
 *   1. localStorage "akdfa.apiBase"  (set once on a device, e.g. a staging URL)
 *   2. window.AKDFA_API_BASE          (inline <script> override per page)
 *   3. same host on :4000 when the site is served over http(s)
 *   4. http://localhost:4000          (file:// / fallback)
 */
(function (global) {
  "use strict";

  function resolveBase() {
    try {
      const stored = localStorage.getItem("akdfa.apiBase");
      if (stored) return stored.replace(/\/$/, "");
    } catch (_) {}
    if (global.AKDFA_API_BASE) return String(global.AKDFA_API_BASE).replace(/\/$/, "");
    const loc = global.location;
    if (loc && /^https?:$/.test(loc.protocol)) {
      // Local dev: site on :5500/:3000/…, API on :4000.
      if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(loc.hostname)) return `${loc.protocol}//${loc.hostname}:4000`;
      // Hosted: assume the API serves the site (same origin). If the site is on a
      // different host than the API, set window.AKDFA_API_BASE in js/config.js.
      return loc.origin;
    }
    return "http://localhost:4000";
  }

  const BASE = resolveBase();
  const API = BASE + "/api/v1";

  const store = {
    get access() {
      try { return localStorage.getItem("akdfa.access"); } catch (_) { return null; }
    },
    get refresh() {
      try { return localStorage.getItem("akdfa.refresh"); } catch (_) { return null; }
    },
    get member() {
      try { return JSON.parse(localStorage.getItem("akdfa.member") || "null"); } catch (_) { return null; }
    },
    set(session) {
      try {
        if (session.accessToken) localStorage.setItem("akdfa.access", session.accessToken);
        if (session.refreshToken) localStorage.setItem("akdfa.refresh", session.refreshToken);
        if (session.member) localStorage.setItem("akdfa.member", JSON.stringify(session.member));
      } catch (_) {}
    },
    clear() {
      try {
        localStorage.removeItem("akdfa.access");
        localStorage.removeItem("akdfa.refresh");
        localStorage.removeItem("akdfa.member");
      } catch (_) {}
    },
  };

  class ApiError extends Error {
    constructor(status, message, details) {
      super(message || "Request failed");
      this.status = status;
      this.details = details;
    }
  }

  const UNREACHABLE = "Cannot reach the AKDFA server. Please check your connection and try again.";

  // Tell the server to drop a refresh token. Best effort; never throws.
  function revoke(refreshToken) {
    return fetch(API + "/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
      keepalive: true, // survives the page navigating away
    }).catch(() => {});
  }

  let refreshing = null;

  async function tryRefresh() {
    const used = store.refresh;
    if (!used) return false;
    if (!refreshing) {
      refreshing = fetch(API + "/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: used }),
      })
        .catch(() => { throw new ApiError(0, UNREACHABLE); })
        .then(async (r) => {
          if (r.ok) {
            const data = await r.json();
            if (store.refresh !== used) {
              // Signed out (or signed in again) while this was in flight: drop the new tokens.
              revoke(data.refreshToken);
              return !!store.access;
            }
            store.set(data);
            return true;
          }
          if (r.status !== 400 && r.status !== 401) {
            // Server trouble or rate limiting says nothing about the login, so keep it.
            throw new ApiError(r.status, "The AKDFA server is having trouble. Please try again shortly.");
          }
          // Another tab may have rotated the token first; if so, carry on with its tokens.
          if (store.refresh && store.refresh !== used) return true;
          store.clear();
          return false;
        })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function request(path, { method = "GET", body, auth = true, isForm = false, retry = true, accept } = {}) {
    const headers = {};
    if (!isForm) headers["Content-Type"] = "application/json";
    if (auth && store.access) headers.Authorization = "Bearer " + store.access;

    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers,
        body: isForm ? body : body != null ? JSON.stringify(body) : undefined,
      });
    } catch (netErr) {
      throw new ApiError(0, UNREACHABLE);
    }

    if (res.status === 401 && auth && retry && store.refresh) {
      const ok = await tryRefresh();
      if (ok) return request(path, { method, body, auth, isForm, retry: false, accept });
    }

    if (accept === "blob") {
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error?.message || msg; } catch (_) {}
        throw new ApiError(res.status, msg);
      }
      return res.blob();
    }

    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const err = data && data.error ? data.error : {};
      throw new ApiError(res.status, err.message || res.statusText, err.details);
    }
    return data;
  }

  const api = {
    BASE,
    API,
    ApiError,
    session: store,
    isLoggedIn: () => !!store.access,
    currentMember: () => store.member,

    get: (p) => request(p),
    getBlob: (p) => request(p, { accept: "blob" }),
    async openFile(p) {
      // Fetch an auth-protected file and open it in a new tab (can't put a
      // bearer token on a plain <a href>).
      const blob = await request(p, { accept: "blob" });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },
    post: (p, body, opts) => request(p, { method: "POST", body, ...(opts || {}) }),
    patch: (p, body) => request(p, { method: "PATCH", body }),
    put: (p, body) => request(p, { method: "PUT", body }),
    del: (p) => request(p, { method: "DELETE" }),
    publicPost: (p, body) => request(p, { method: "POST", body, auth: false }),

    async login(email, password) {
      const data = await request("/auth/login", { method: "POST", body: { email, password }, auth: false });
      store.set(data);
      return data.member;
    },
    async register(payload) {
      return request("/auth/register", { method: "POST", body: payload, auth: false });
    },
    async logout() {
      // Local sign-out first, so it works even when the server is slow or down.
      const refreshToken = store.refresh;
      store.clear();
      if (refreshToken) await Promise.race([revoke(refreshToken), new Promise((done) => setTimeout(done, 1500))]);
    },
    async me() {
      const { member } = await request("/auth/me");
      if (store.access) store.set({ member }); // not if they signed out meanwhile
      return member;
    },
    async upload(file) {
      const fd = new FormData();
      fd.append("file", file);
      const { url } = await request("/uploads", { method: "POST", body: fd, isForm: true });
      return url;
    },
    setApiBase(url) {
      try { localStorage.setItem("akdfa.apiBase", String(url).replace(/\/$/, "")); } catch (_) {}
    },
  };

  global.AKDFA = api;
})(window);
