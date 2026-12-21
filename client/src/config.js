export const SERVER_URL =
  import.meta.env.VITE_SERVER_URL || `http://${window.location.hostname}:4000`;

// Test switch: open the site once with ?relay=1 to force all video through the TURN relay
// (?relay=0 turns it off again). Remembered in this browser.
try {
  const qs = new URLSearchParams(window.location.search);
  if (qs.get("relay") === "1") localStorage.setItem("wp:relay", "1");
  if (qs.get("relay") === "0") localStorage.removeItem("wp:relay");
} catch {
  /* storage blocked, ignore */
}
export const FORCE_RELAY = (() => {
  try { return localStorage.getItem("wp:relay") === "1"; } catch { return false; }
})();