import { getPrefs, setPref, subscribePrefs } from '/inspect/prefs.js';

const byId = id => document.getElementById(id);
const theme = byId('appearance');
const applyTheme = () => { theme.value = getPrefs().theme; };
applyTheme();
subscribePrefs(applyTheme);
theme.addEventListener('change', () => setPref('theme', theme.value));

const menu = byId('menu');
const side = byId('side');
const phone = matchMedia('(max-width: 960px)');
function navigation(open, restore = false) {
  document.body.classList.toggle('menu-open', open);
  menu.setAttribute('aria-expanded', String(open));
  side.inert = phone.matches && !open;
  if (open) side.querySelector('[aria-current], .wordmark')?.focus();
  else if (restore) menu.focus();
}
navigation(false);
phone.addEventListener('change', () => navigation(false));
menu.onclick = () => navigation(side.inert);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.body.classList.contains('menu-open')) navigation(false, true);
});
document.addEventListener('click', e => {
  if (!phone.matches || menu.contains(e.target) || e.target.closest('.mobile-more')) return;
  if (!side.contains(e.target) || e.target.closest('button, a')) navigation(false);
});
document.addEventListener('focusin', e => {
  if (phone.matches && !side.contains(e.target) && !menu.contains(e.target)) navigation(false);
});

const area = byId('telemetry');
const status = byId('load-panels');
let modules;
async function loadPanels() {
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = '/inspect/style.css';
  const styled = new Promise((resolve, reject) => {
    css.onload = resolve;
    css.onerror = () => reject(new Error('Styles unavailable'));
  });
  document.head.insertBefore(css, document.querySelector('[href="/infrastructure.css"]'));
  try {
    const [res] = await Promise.all([fetch('/inspect/panels.html', { signal: AbortSignal.timeout(12000), redirect: 'error' }), styled]);
    if (!res.ok) throw new Error('Host tools unavailable');
    // Static, same-origin markup shared by the chart and inspector modules.
    byId('panels').innerHTML = await res.text();
    for (const panel of area.querySelectorAll('[data-panel]')) {
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-labelledby', 'view-name');
    }
    const sensors = byId('hero-grid');
    const details = document.createElement('details');
    details.className = 'sensor-details';
    const label = document.createElement('summary');
    label.textContent = 'Live sensors and hardware';
    sensors.replaceWith(details);
    details.append(label, sensors);
    await Promise.all([import('/inspect/app.js'), import('/inspect/history.js'), import('/inspect/worktrees.js'),
      import('/inspect/timeline.js'), import('/inspect/usage.js'), import('/inspect/customize.js')]);
    const alerts = await import('/inspect/alerts.js');
    byId('alerts-sheet').addEventListener('close', () => {
      if (location.hash === '#alerts') {
        history.replaceState(null, '', '#host');
        window.dispatchEvent(new Event('hashchange'));
      }
    });
    status.hidden = true;
    return alerts;
  } catch (e) {
    css.remove();
    throw e;
  }
}

async function activate() {
  if (area.hidden) return;
  try {
    const alerts = await (modules ??= loadPanels());
    if (area.hidden) return;
    window.dispatchEvent(new Event('vector:route'));
    if (location.hash === '#alerts' && !byId('alerts-sheet').open) alerts.openAlerts('activity');
  } catch {
    const retry = document.createElement('button');
    retry.textContent = 'Reload';
    retry.onclick = () => location.reload();
    status.replaceChildren('Host tools could not load. Check your connection and try again. ', retry);
  }
}
navigator.serviceWorker?.addEventListener('message', e => {
  if (e.data?.type === 'open-alerts' && area.hidden) location.hash = '#alerts';
});
window.addEventListener('vector:screen', () => {
  if (area.hidden) {
    for (const dialog of area.querySelectorAll('dialog[open]')) dialog.close();
    window.dispatchEvent(new Event('vector:route'));
  } else void activate();
});
activate();
