const isBlank = url => !url || ['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/'].includes(url);
// Ego reports links opened by other macOS apps as start_page.
const openTypes = new Set(['link', 'typed', 'auto_bookmark', 'generated', 'start_page']);
const isWeb = url => /^https?:\/\//.test(url);
const isAddressEdit = event => event.transitionType === 'typed' &&
  event.transitionQualifiers.includes('from_address_bar') &&
  !event.transitionQualifiers.some(q => ['forward_back', 'client_redirect', 'server_redirect'].includes(q));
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

  // Removal can be cancelled or change the selection. Reload only the confirmed match.
  const final = await snapshot();
  const kept = final.tabs.find(tab => tab.id === target.id);
  if (!final.focused || final.tabs.some(tab => tab.id === id)) return;
  if (matches(kept, windowId, url) && kept.active && kept.status === 'complete' && !kept.discarded) {
    await api.tabs.reload(kept.id);
  }
}

export function register(api, wait = settle) {
  const { tabs, webNavigation } = api;
  const candidates = new Map();
  const navigating = new Map();

  // Capture eligibility before the old URL is replaced. Keep only the window ID.
  webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
    if (frameId !== 0 || tabId < 0) return;
    const previous = !candidates.has(tabId) && isWeb(url)
      ? tabs.get(tabId).then(tab => {
          if (tab.active && !tab.pinned && isWeb(tab.url) && tab.url !== url) return tab.windowId;
        }).catch(() => undefined)
      : undefined;
    navigating.set(tabId, previous);
  });
  webNavigation.onErrorOccurred.addListener(({ tabId, frameId }) => {
    if (frameId === 0) navigating.delete(tabId);
  });
  tabs.onCreated.addListener(tab => {
    // Chromium's Duplicate Tab command can start navigation before onCreated.
    if (navigating.delete(tab.id) || !tab.active || tab.pinned || !isBlank(tab.url)) return;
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
  async function tryReuse(event, windowId) {
    try {
      const win = await windowId;
      if (win !== undefined) await reuse(api, win, event.tabId, event.url, wait);
    } catch {
      // The tab or window may have disappeared. Never retry a close or reload.
    }
  }

  webNavigation.onCommitted.addListener(event => {
    const { tabId, frameId, url, transitionType, transitionQualifiers } = event;
    if (frameId !== 0) return;
    const previous = navigating.get(tabId);
    navigating.delete(tabId);
    if (isBlank(url)) return;
    const windowId = candidates.get(tabId);
    candidates.delete(tabId);
    if (!isWeb(url)) return;
    if (windowId === undefined) {
      if (previous && isAddressEdit(event)) return tryReuse(event, previous);
      return;
    }
    if (!openTypes.has(transitionType)) return;
    if (transitionQualifiers.includes('forward_back') || transitionQualifiers.includes('client_redirect')) return;
    // External short links can reach the matching URL through an HTTP redirect.
    if (transitionQualifiers.includes('server_redirect') && transitionType !== 'start_page') return;
    return tryReuse(event, windowId);
  });

  // Editing only the fragment produces no onBeforeNavigate or onCommitted.
  webNavigation.onReferenceFragmentUpdated.addListener(event => {
    if (event.frameId !== 0 || !isWeb(event.url) || !isAddressEdit(event)) return;
    return tryReuse(event, tabs.get(event.tabId).then(tab => tab.windowId));
  });
}
