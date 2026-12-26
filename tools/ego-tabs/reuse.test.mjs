import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from './extension/reuse.mjs';

const url = 'https://example.test/post?id=1#intro';
function setup(wait = async () => {}) {
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const old = { id: 1, windowId: 9, url, active: false, status: 'complete' };
  const other = { ...old, id: 2, url: url + '2' };
  const fresh = { ...old, id: 3, active: true, status: 'loading' };
  const win = { focused: true, type: 'normal', tabs: [old, other, fresh] };
  const actions = [];
  const tabs = {
    onCreated: event(), onRemoved: event(), onDetached: event(), onActivated: event(),
    async get(id) {
      const tab = win.tabs.find(tab => tab.id === id);
      if (!tab) throw new Error('closed');
      return { ...tab };
    },
    async reload(id) { actions.push(['reload', id]); },
    async update(id, changes) {
      actions.push(['activate', id]);
      assert.deepEqual(changes, { active: true });
      for (const tab of win.tabs) tab.active = tab.id === id;
      tabs.onActivated.emit({ tabId: id, windowId: 9 });
    },
    async remove(id) {
      actions.push(['close', id]);
      win.tabs = win.tabs.filter(tab => tab.id !== id);
    }
  };
  const webNavigation = { onCommitted: event(), onBeforeNavigate: event(),
    onReferenceFragmentUpdated: event(), onErrorOccurred: event() };
  register({ tabs, windows: { get: async () => structuredClone(win) }, webNavigation }, wait);
  const create = () => tabs.onCreated.emit({ ...fresh, url: '', pendingUrl: fresh.url });
  const commit = (overrides = {}) => webNavigation.onCommitted.emit({
    tabId: fresh.id, frameId: 0, transitionType: 'link', transitionQualifiers: [],
    url: fresh.url, ...overrides
  });
  return { win, tabs, webNavigation, old, fresh, other, actions, create, commit };
}

test('activates the original before removing the duplicate, only once', async () => {
  const s = setup();
  s.create();
  await Promise.all([s.commit(), s.commit()]);
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
  assert.equal(s.old.active, true);
  assert.equal(s.win.tabs.includes(s.fresh), false);
});

for (const [reason, change] of Object.entries({
  'activation rejected': () => { throw new Error('busy'); },
  'activation silently ignored': s => { s.fresh.active = true; s.old.active = false; },
  'user switched tabs': s => { s.old.active = false; s.other.active = true; },
  'window lost focus': s => { s.win.focused = false; },
  'old tab closed': s => s.win.tabs.shift(),
  'old tab navigated': s => { s.old.url += '2'; },
  'new tab navigating': s => { s.fresh.pendingUrl = url + '2'; },
  'new tab pinned': s => { s.fresh.pinned = true; }
})) {
  test('keeps the new tab if ' + reason, async () => {
    const s = setup();
    const activate = s.tabs.update;
    s.tabs.update = async (...args) => { await activate(...args); change(s); };
    s.create();
    await s.commit();
    assert.deepEqual(s.actions, [['activate', 1]]);
  });
}

for (const [reason, change] of Object.entries({
  'background open': s => { s.fresh.active = false; },
  'different fragment': s => { s.old.url += '2'; },
  'different query': s => { s.old.url = url.replace('id=1', 'id=2'); },
  'pending navigation': s => { s.old.pendingUrl = url + '2'; },
  'another window': s => { s.old.windowId++; },
  'inactive window': s => { s.win.focused = false; },
  'intentional duplicate': s => s.webNavigation.onBeforeNavigate.emit({ frameId: 0, tabId: 3, url })
})) {
  test('ignores ' + reason, async () => {
    const s = setup();
    change(s);
    s.create();
    await s.commit();
    assert.deepEqual(s.actions, []);
  });
}

test('leaves existing tabs, form submissions and later navigation alone', async () => {
  const s = setup();
  await s.commit();
  s.create();
  await s.commit({ transitionType: 'form_submit' });
  await s.commit();
  assert.deepEqual(s.actions, []);
});

test('a blank new tab can navigate once, ignoring subframes', async () => {
  const s = setup();
  s.create();
  await s.commit({ url: 'chrome://newtab/' });
  await s.commit({ frameId: 1 });
  await s.commit();
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
});

test('rapid opens keep the first duplicate when its activation is superseded', async () => {
  let resume, activated;
  const firstActivation = new Promise(resolve => { activated = resolve; });
  const pause = new Promise(resolve => { resume = resolve; });
  const s = setup(() => { activated(); return pause; });
  s.create();
  const first = s.commit();
  await firstActivation;

  const next = { ...s.fresh, active: true, id: 4, url: s.other.url };
  s.old.active = false;
  s.win.tabs.push(next);
  s.tabs.onCreated.emit({ ...next, url: '' });
  s.tabs.onActivated.emit({ tabId: 4, windowId: 9 });
  const second = s.commit({ tabId: 4, url: next.url });
  resume();
  await Promise.all([first, second]);
  assert.deepEqual(s.actions, [['activate', 1], ['activate', 2], ['close', 4], ['reload', 2]]);
  assert.equal(s.other.active, true);
  assert.equal(s.win.tabs.includes(s.fresh), true);
});

test('switching away before the first commit cancels reuse', async () => {
  const s = setup();
  s.create();
  s.tabs.onActivated.emit({ windowId: 9, tabId: 2 });
  s.tabs.onActivated.emit({ windowId: 9, tabId: 3 });
  await s.commit();
  assert.deepEqual(s.actions, []);
});

test('does not deduplicate redirect destinations or history traversals', async () => {
  for (const qualifier of ['client_redirect', 'server_redirect', 'forward_back']) {
    const s = setup();
    s.create();
    await s.commit({ transitionQualifiers: [qualifier] });
    assert.deepEqual(s.actions, []);
  }
});

test('reuses a URL opened by another macOS application in Ego', async () => {
  const s = setup();
  s.create();
  s.webNavigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url });
  await s.commit({ transitionType: 'start_page' });
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
  assert.equal(s.old.active, true);
});

test('external links match the final URL after an HTTP redirect', async () => {
  const s = setup();
  s.create();
  s.webNavigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url: 'https://example.test/short' });
  await s.commit({ transitionType: 'start_page', transitionQualifiers: ['server_redirect'] });
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
});

test('external opens still require a confirmed selection', async () => {
  const s = setup();
  s.tabs.update = async () => {};
  s.create();
  await s.commit({ transitionType: 'start_page' });
  assert.equal(s.win.tabs.includes(s.fresh), true);
  assert.equal(s.fresh.active, true);
});

test('external opens skip client redirects and history traversals', async () => {
  for (const qualifier of ['client_redirect', 'forward_back']) {
    const s = setup();
    s.create();
    await s.commit({ transitionType: 'start_page', transitionQualifiers: ['server_redirect', qualifier] });
    assert.deepEqual(s.actions, []);
  }
});

const addressBar = { transitionType: 'typed', transitionQualifiers: ['from_address_bar'] };

function edit(s, previous = 'https://example.test/original') {
  s.fresh.url = previous;
  s.webNavigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url });
  s.fresh.url = url;
}

test('editing an existing tab selects the match, closes the edited tab and refreshes once', async () => {
  const s = setup();
  edit(s);
  await s.commit(addressBar);
  await s.commit({ tabId: 1, transitionType: 'reload' });
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
  assert.equal(s.old.active, true);
});

test('an explicit address bar fragment change can reuse an exact match', async () => {
  const s = setup();
  const fragment = { tabId: 3, frameId: 0, url };
  await s.webNavigation.onReferenceFragmentUpdated.emit({ ...fragment, transitionType: 'link', transitionQualifiers: [] });
  assert.deepEqual(s.actions, []);
  await s.webNavigation.onReferenceFragmentUpdated.emit({ ...fragment, ...addressBar });
  assert.deepEqual(s.actions, [['activate', 1], ['close', 3], ['reload', 1]]);
});

test('existing tabs require a changed address and an explicit address bar navigation', async () => {
  for (const overrides of [
    {}, { transitionType: 'typed' }, { ...addressBar, transitionType: 'link' },
    { ...addressBar, transitionType: 'reload' }, { ...addressBar, transitionType: 'form_submit' },
    ...['server_redirect', 'client_redirect', 'forward_back'].map(q => ({
      transitionType: 'typed', transitionQualifiers: ['from_address_bar', q]
    }))
  ]) {
    const s = setup();
    edit(s);
    await s.commit(overrides);
    assert.deepEqual(s.actions, []);
  }
  const s = setup();
  edit(s, url);
  await s.commit(addressBar);
  assert.deepEqual(s.actions, []);
});

test('an unconfirmed address bar switch leaves both tabs alone', async () => {
  const s = setup();
  s.tabs.update = async () => {};
  edit(s);
  await s.commit(addressBar);
  assert.equal(s.win.tabs.length, 3);
  assert.deepEqual(s.actions, []);
});

test('skip refresh if closing fails, the selection changes or the target starts loading', async () => {
  for (const change of [
    () => { throw new Error('busy'); },
    s => { s.old.active = false; s.other.active = true; },
    s => { s.old.status = 'loading'; },
    s => { s.old.url += '2'; },
    s => { s.win.focused = false; },
    s => { s.win.tabs.push(s.fresh); }
  ]) {
    const s = setup();
    const remove = s.tabs.remove;
    s.tabs.remove = async id => { await remove(id); change(s); };
    s.create();
    await s.commit();
    assert.deepEqual(s.actions, [['activate', 1], ['close', 3]]);
  }
});

test('pinned sources and cancelled edits never close or refresh', async () => {
  const s = setup();
  s.fresh.pinned = true;
  edit(s);
  await s.commit(addressBar);
  s.fresh.pinned = false;
  edit(s);
  s.webNavigation.onErrorOccurred.emit({ tabId: 3, frameId: 0 });
  await s.commit(addressBar);
  assert.deepEqual(s.actions, []);
});

test('manual tab selection does not refresh anything', () => {
  const s = setup();
  s.tabs.onActivated.emit({ windowId: 9, tabId: 1 });
  assert.deepEqual(s.actions, []);
});
