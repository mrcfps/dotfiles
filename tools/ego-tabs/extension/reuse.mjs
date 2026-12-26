const isBlank = url => !url || ['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/'].includes(url);
// Ego reports links opened by other macOS apps as start_page.
const openTypes = new Set(['link', 'typed', 'auto_bookmark', 'generated', 'start_page']);
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

function matches(tab, windowId, url) {
  return tab?.windowId === windowId && tab.url === url && !tab.pendingUrl;
}

async function reuse(api, windowId, id, url, wait) {
  const snapshot = () => api.windows.get(windowId, { populate: true });
  const before = await snapshot();
  if (!before.focused || before.type !== 'normal') return;
  const source = before.tabs.find(tab => tab.id === id);
  if (!matches(source, windowId, url) || !source.active || source.pinned) return;

  const target = before.tabs
    .filter(tab => tab.id !== id && matches(tab, windowId, url) &&
      tab.status === 'complete' && !tab.discarded)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastAccessed - a.lastAccessed)[0];
  if (!target) return;

  await api.tabs.update(target.id, { active: true });
  // A successful update can be followed by another selection or navigation.
  await wait();
  const after = await snapshot();
  const active = after.tabs.find(tab => tab.active);
  const duplicate = after.tabs.find(tab => tab.id === id);
  if (!after.focused || active?.id !== target.id || !matches(active, windowId, url)) return;
  if (!matches(duplicate, windowId, url) || duplicate.active || duplicate.pinned) return;
  await api.tabs.remove(id);
}

export function register(api, wait = settle) {
  const { tabs, webNavigation } = api;
  const candidates = new Map();
  const navigating = new Set();
  // Chromium's Duplicate Tab command can start navigation before onCreated.
  webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
    if (frameId === 0 && tabId >= 0) navigating.add(tabId);
  });
  tabs.onCreated.addListener(tab => {
    if (navigating.has(tab.id) || !tab.active || tab.pinned || !isBlank(tab.url)) return;
    candidates.set(tab.id, tab.windowId);
  });
  function forget(id) {
    navigating.delete(id);
    candidates.delete(id);
  }
  tabs.onRemoved.addListener(forget);
  tabs.onDetached.addListener(forget);
  tabs.onActivated.addListener(({ tabId, windowId }) => {
    for (const [id, win] of candidates) {
      if (win === windowId && id !== tabId) candidates.delete(id);
    }
  });
  webNavigation.onCommitted.addListener(event => {
    const { tabId, frameId, url, transitionType, transitionQualifiers } = event;
    if (frameId !== 0) return;
    navigating.delete(tabId);
    if (!candidates.has(tabId) || isBlank(url)) return;
    const windowId = candidates.get(tabId);
    candidates.delete(tabId);
    if (!/^https?:\/\//.test(url) || !openTypes.has(transitionType)) return;
    if (transitionQualifiers.includes('forward_back') || transitionQualifiers.includes('client_redirect')) return;
    // External short links can reach the matching URL through an HTTP redirect.
    if (transitionQualifiers.includes('server_redirect') && transitionType !== 'start_page') return;
    return reuse(api, windowId, tabId, url, wait).catch(() => {
      // A closed tab, busy window or failed selection must never trigger a removal.
    });
  });
}
