// Apply the saved theme before first paint.
try {
  const p = JSON.parse(localStorage.getItem('apm:prefs:v2') || '{}');
  const light = matchMedia('(prefers-color-scheme: light)').matches;
  document.documentElement.dataset.theme = !p.theme || p.theme === 'system' ? (light ? 'light' : 'obsidian') : p.theme;
  document.documentElement.dataset.density = p.density === 'compact' ? 'compact' : 'comfortable';
} catch {}
// A new release replaces the service worker and its cache: reload once so page and modules match.
if (navigator.serviceWorker?.controller) {
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
}
if (location.pathname === '/inspect/') document.documentElement.classList.add('vector-inspector');
