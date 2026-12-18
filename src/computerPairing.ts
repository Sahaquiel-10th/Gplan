// An installer opens a URL fragment, never a query parameter. Remove it before
// authentication or API requests and keep it only in this tab during login.
const route = "/computer/pair";
const storageKey = "computer:pending-pair";
const expiresMs = 10 * 60 * 1000;
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[\s-]+/g, "");
export const isCode = (code: string) => /^[A-Z0-9]{10}$/.test(code);

export function forgetPairing() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Tab storage may be disabled. */ }
  if (window.location.pathname === route) window.history.replaceState(null, "", "/");
}

export function pairingIntent(): string | undefined {
  if (window.location.pathname !== route) return;
  const hash = window.location.hash;
  window.history.replaceState(null, "", route);
  const entered = normalizeCode(new URLSearchParams(hash.slice(1)).get("code") || "");
  if (hash) {
    const code = isCode(entered) ? entered : "";
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ code, expiresAt: Date.now() + expiresMs }));
    } catch { /* Login can finish in this page without browser storage. */ }
    return code;
  }
  try {
    const pending = JSON.parse(sessionStorage.getItem(storageKey) || "null");
    if (pending?.expiresAt > Date.now() && typeof pending.code === "string" && isCode(pending.code)) return pending.code;
    sessionStorage.removeItem(storageKey);
  } catch { /* Fall back to manual entry. */ }
  return "";
}
