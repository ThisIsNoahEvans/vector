// Old bookmarks contain a fragment which the HTTP server never sees.
if (location.pathname === '/inspect' || location.pathname.startsWith('/inspect/')) {
  const destination = (location.hash || '#overview').replace(/^#overview(?=\/|$)/, '#host').replace(/^#pcs$/, '#host');
  history.replaceState(null, '', '/' + destination);
}
try {
  const { theme = 'system', density } = JSON.parse(localStorage.getItem('apm:prefs:v2') || '{}');
  document.documentElement.dataset.theme = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'obsidian' : 'light') : theme;
  document.documentElement.dataset.density = density === 'compact' ? 'compact' : 'comfortable';
} catch { /* The CSS default follows the system. */ }
