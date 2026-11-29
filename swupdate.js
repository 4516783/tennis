// Court Sense — service-worker auto-update.
// Registers the worker and, when a newer version has been deployed, reloads the
// page to run it — so no one ever has to hard-refresh. The worker (sw.js) already
// calls skipWaiting()/clients.claim(), so a new version takes control on its own;
// here we just notice that handover and reload once, and we poke the browser to
// check for a new worker on load, on focus, when coming back online, and hourly.
export function registerWithUpdates() {
  if (!("serviceWorker" in navigator)) return;
  const wasControlled = !!navigator.serviceWorker.controller; // false on a first-ever install
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!wasControlled || reloading) return; // ignore the initial claim on first install
    reloading = true;
    try {
      const d = document.createElement("div");
      d.textContent = "Updating to the latest version…";
      d.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:99999;" +
        "padding:11px;text-align:center;font:600 13px/1.3 system-ui,-apple-system,sans-serif;" +
        "background:#0b2140;color:#eafcff";
      document.body.appendChild(d);
    } catch (e) {}
    setTimeout(() => location.reload(), 500);
  });
  const start = () => {
    navigator.serviceWorker.register("sw.js").then(reg => {
      const check = () => { try { reg.update(); } catch (e) {} };
      check();
      setInterval(check, 30 * 60 * 1000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
      window.addEventListener("online", check);
      window.addEventListener("focus", check);
    }).catch(() => {});
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start);
}
