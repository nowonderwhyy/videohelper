import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { isLinkTab, linkTabResponses, matchRedirectedPlayers, withLinkTab } from '../extension/bg/link-tab.js';

const watch = 'https://player.example/watch/42';
const owner = { id: 10, active: true, incognito: true, windowId: 3 };
const current = () => true;

function browser(t) {
  const open = new Map([[owner.id, owner]]);
  const navigations = [];
  let next = 11;
  const tabs = {
    async get(id) {
      if (!open.has(id)) throw new Error('Tab closed');
      return { ...open.get(id) };
    },
    async create(options) {
      const id = next++;
      open.set(id, { ...options, id, incognito: owner.incognito, mutedInfo: { muted: false } });
      return tabs.get(id);
    },
    async update(id, { url, muted }) {
      const tab = open.get(id);
      if (url) navigations.push({ url, muted: tab.mutedInfo.muted, owned: isLinkTab(id) });
      if (muted != null) tab.mutedInfo = { muted };
      if (url) tab.url = url;
      return tabs.get(id);
    },
    async remove(id) {
      assert.equal(open.delete(id), true);
      tabs.onRemoved.emit(id);
    },
  };
  for (const name of ['onActivated', 'onDetached', 'onMoved', 'onRemoved', 'onUpdated']) {
    const handlers = new Set();
    tabs[name] = {
      addListener: fn => handlers.add(fn),
      removeListener: fn => handlers.delete(fn),
      emit: (...args) => handlers.forEach(fn => fn(...args)),
    };
    t.after(() => assert.equal(handlers.size, 0));
  }
  globalThis.chrome = { tabs };
  return { tabs, open, navigations };
}

function subframes(t) {
  function event() {
    const handlers = new Set();
    t.after(() => assert.equal(handlers.size, 0));
    return {
      addListener: fn => handlers.add(fn),
      removeListener: fn => handlers.delete(fn),
      emit: data => handlers.forEach(fn => fn(data)),
    };
  }
  const web = chrome.webRequest = {
    onBeforeRequest: event(), onBeforeRedirect: event(), onCompleted: event(), onErrorOccurred: event(),
  };
  const nav = chrome.webNavigation = { onCommitted: event() };
  return { web, nav };
}

const embed = 'https://embed.example/play?id=7&sig=a%2Bb';
const final = 'https://embed.example/render?sig=c%2Bd';

function snapshot() {
  return [
    { frameId: 0, documentId: 'parent', result: { frameUrl: watch, links: [{ url: embed, embed: true, mounted: true }] } },
    { frameId: 4, parentFrameId: 0, documentId: 'child', result: { frameUrl: final } },
    { frameId: 5, parentFrameId: 0, documentId: 'neighbor', result: { frameUrl: final } },
  ];
}

test('only the mounted child with the same committed HTTP redirect chain can inherit player status', async t => {
  browser(t);
  const { web, nav } = subframes(t);
  await withLinkTab(owner.id, watch, current, id => {
    const start = { tabId: id, type: 'sub_frame', method: 'GET', requestId: 'abc', frameId: 4,
      parentFrameId: 0, parentDocumentId: 'parent', documentLifecycle: 'active', url: embed };
    web.onBeforeRequest.emit(start);
    web.onBeforeRedirect.emit({ ...start, statusCode: 302, redirectUrl: final });
    web.onBeforeRequest.emit({ ...start, url: final });
    web.onCompleted.emit({ ...start, url: final, statusCode: 200 });
    const frames = snapshot();
    matchRedirectedPlayers(id, frames);
    assert.equal(frames[1].redirectedFrom, undefined);
    nav.onCommitted.emit({ ...start, url: final, documentId: 'child', transitionQualifiers: ['server_redirect'] });
    matchRedirectedPlayers(id, frames);
    assert.equal(frames[1].redirectedFrom, embed);
    assert.ok(!frames[1].crossOriginRedirect);
    assert.equal(frames[2].redirectedFrom, undefined);
    assert.equal(frames[0].result.links[0].url, embed);
    const newDoc = snapshot();
    newDoc[1].documentId = 'another-visit';
    matchRedirectedPlayers(id, newDoc);
    assert.equal(newDoc[1].redirectedFrom, undefined);
  });
});

test('a redirect through a different origin stays observation-only, even after returning to the original host', async t => {
  const { tabs } = browser(t);
  const { web, nav } = subframes(t);
  await assert.rejects(withLinkTab(owner.id, watch, current, id => {
    const start = { tabId: id, type: 'sub_frame', method: 'GET', requestId: '1', frameId: 4,
      parentFrameId: 0, parentDocumentId: 'parent', documentLifecycle: 'active', url: embed };
    const hop = { ...start, url: 'https://cdn.example/redirect?x=1' };
    const end = { ...start, url: final };
    web.onBeforeRequest.emit(start);
    web.onBeforeRedirect.emit({ ...start, statusCode: 302, redirectUrl: hop.url });
    web.onBeforeRequest.emit(hop);
    web.onBeforeRedirect.emit({ ...hop, statusCode: 307, redirectUrl: end.url });
    web.onBeforeRequest.emit(end);
    nav.onCommitted.emit({ ...end, documentId: 'child', transitionQualifiers: ['server_redirect'] });
    web.onCompleted.emit({ ...end, statusCode: 200 });
    const frames = snapshot();
    matchRedirectedPlayers(id, frames);
    assert.equal(frames[1].redirectedFrom, embed);
    assert.equal(frames[1].crossOriginRedirect, true);
    tabs.onActivated.emit({ tabId: id });
    matchRedirectedPlayers(id, frames);
    assert.equal(frames[1].redirectedFrom, undefined);
  }), /cancelled/);
});

test('mismatches, partial chains, blocked destinations and a subsequent navigation cannot grant player access', async t => {
  browser(t);
  const { web, nav } = subframes(t);
  await withLinkTab(owner.id, watch, current, id => {
    let count = 0;
    function rejected({ start, redirect, complete, commit, change, next } = {}) {
      const request = { tabId: id, type: 'sub_frame', method: 'GET', requestId: String(++count), frameId: 4,
        parentFrameId: 0, parentDocumentId: 'parent', documentLifecycle: 'active', url: embed };
      const end = { ...request, url: final };
      web.onBeforeRequest.emit({ ...request, ...start });
      web.onBeforeRedirect.emit({ ...request, statusCode: 302, redirectUrl: final, ...redirect });
      web.onBeforeRequest.emit(end);
      web.onCompleted.emit({ ...end, statusCode: 200, ...complete });
      nav.onCommitted.emit({ ...end, documentId: 'child', transitionQualifiers: ['server_redirect'], ...commit });
      if (next) web.onBeforeRequest.emit({ ...end, requestId: 'another' });
      const frames = snapshot();
      change?.(frames);
      matchRedirectedPlayers(id, frames);
      assert.equal(frames[1].redirectedFrom, undefined);
    }
    rejected({ start: { tabId: owner.id } });
    rejected({ start: { method: 'POST' } });
    rejected({ redirect: { requestId: 'other' } });
    rejected({ redirect: { statusCode: 200 } });
    rejected({ redirect: { url: embed + '&other' } });
    rejected({ redirect: { frameId: 5 } });
    rejected({ redirect: { parentFrameId: 5 } });
    rejected({ redirect: { redirectUrl: 'http://localhost/secret' } });
    rejected({ redirect: { redirectUrl: 'https://doubleclick.net/blocked' } });
    rejected({ complete: { requestId: 'unrelated' } });
    rejected({ complete: { statusCode: 403 } });
    rejected({ complete: { parentDocumentId: 'next-page' } });
    rejected({ commit: { transitionQualifiers: ['client_redirect'] } });
    rejected({ commit: { documentLifecycle: 'prerender' } });
    rejected({ change: frames => { frames[0].result.links[0].mounted = false; } });
    rejected({ change: frames => { frames[0].result.links[0].url = embed.replace('%2B', '+'); } });
    rejected({ change: frames => { frames[0].documentId = 'new'; } });
    rejected({ change: frames => { frames[1].parentFrameId = 5; } });
    rejected({ change: frames => { frames[1].result.frameUrl = final + '&changed'; } });
    rejected({ next: true });
  });
});

test('an excessive redirect chain cannot be resumed by its final hops', async t => {
  browser(t);
  const { web, nav } = subframes(t);
  await withLinkTab(owner.id, watch, current, id => {
    const d = { tabId: id, type: 'sub_frame', method: 'GET', requestId: 'loop', frameId: 4,
      parentFrameId: 0, parentDocumentId: 'parent', documentLifecycle: 'active', url: embed };
    web.onBeforeRequest.emit(d);
    for (const redirectUrl of ['/1', '/2', '/3', '/4', '/5', '/6', '/7', embed, final]) {
      const url = new URL(redirectUrl, embed).href;
      web.onBeforeRedirect.emit({ ...d, statusCode: 302, redirectUrl: url });
      d.url = url;
      web.onBeforeRequest.emit(d);
    }
    web.onCompleted.emit({ ...d, statusCode: 200 });
    nav.onCommitted.emit({ ...d, documentId: 'child', transitionQualifiers: ['server_redirect'] });
    const frames = snapshot();
    matchRedirectedPlayers(id, frames);
    assert.equal(frames[1].redirectedFrom, undefined);
  });
});

test('checks the selected URL muted in the same private window, then closes only the temporary tab', async t => {
  const { tabs, open, navigations } = browser(t);
  const result = await withLinkTab(owner.id, watch, current, async (id, valid) => {
    const tab = await tabs.get(id);
    assert.equal(valid(), true);
    assert.equal(isLinkTab(owner.id), false);
    assert.equal(tab.windowId, owner.windowId);
    assert.equal(tab.active, false);
    assert.equal(tab.incognito, true);
    assert.equal(tab.url, watch);
    return id;
  });
  assert.deepEqual(navigations, [{ url: watch, muted: true, owned: true }]);
  assert.equal(isLinkTab(result), false);
  assert.deepEqual([...open.values()], [owner]);
});

test('never navigates when the owner changed, privacy differs, or muting failed', async t => {
  const { tabs, open, navigations } = browser(t);
  const create = tabs.create;
  await assert.rejects(withLinkTab(owner.id, watch, () => false, assert.fail));
  tabs.create = async options => {
    const tab = await create(options);
    open.get(tab.id).incognito = false;
    return tabs.get(tab.id);
  };
  await assert.rejects(withLinkTab(owner.id, watch, current, assert.fail));
  tabs.create = create;
  const update = tabs.update;
  tabs.update = (id, props) => props.muted ? tabs.get(id) : update(id, props);
  await assert.rejects(withLinkTab(owner.id, watch, current, assert.fail));
  assert.deepEqual(navigations, []);
  assert.deepEqual([...open.values()], [owner]);
});

test('activating or moving the temporary tab hands it back to the user even after switching away', async t => {
  const { tabs, open } = browser(t);
  for (const event of ['onActivated', 'onDetached', 'onMoved']) {
    let claimed;
    await assert.rejects(withLinkTab(owner.id, watch, current, (id, valid) => {
      claimed = id;
      tabs[event].emit(event === 'onActivated' ? { tabId: id } : id);
      tabs.onActivated.emit({ tabId: owner.id });
      assert.equal(valid(), false);
      assert.equal(isLinkTab(id), false);
      return 'stale results';
    }), /cancelled/);
    assert.equal(open.get(claimed).mutedInfo.muted, false);
  }
});

test('an unmute in the temporary tab cancels the visit even if the tab remains in the background', async t => {
  const { tabs, open } = browser(t);
  let claimed;
  await assert.rejects(withLinkTab(owner.id, watch, current, (id, valid) => {
    claimed = id;
    tabs.onUpdated.emit(owner.id, { mutedInfo: { muted: false } });
    tabs.onUpdated.emit(id, { status: 'complete' });
    tabs.onUpdated.emit(id, { mutedInfo: { muted: true } });
    assert.equal(valid(), true);
    const mutedInfo = open.get(id).mutedInfo = { muted: false, reason: 'user' };
    tabs.onUpdated.emit(id, { mutedInfo });
    assert.equal(valid(), false);
    assert.equal(isLinkTab(id), false);
  }), /cancelled/);
  assert.equal(open.get(claimed).mutedInfo.muted, false);
});

test('handoff stops matching observers and cancels queued actions in the selected tab only', async t => {
  const { tabs } = browser(t);
  const observer = Symbol.for('VideoHelper.mediaScan');
  const late = Symbol.for('VideoHelper.lateScan');
  const cancelled = Symbol.for('VideoHelper.scanCancelled');
  const stops = [], targets = new Set();
  const main = [{}, {}], isolated = [{ document: {} }, { document: {} }];
  chrome.scripting = {
    async executeScript({ world, target, func, args = [] }) {
      targets.add(target.tabId);
      const frames = world === 'MAIN' ? main : isolated;
      return frames.map((frame, index) => {
        runInNewContext('(' + func.toString() + ')(...args)', Object.assign(frame, { args }));
        return { frameId: index };
      });
    },
  };
  await assert.rejects(withLinkTab(owner.id, watch, current, async (id, valid, tag) => {
    main[0][late] = tag;
    main[1][late] = 'different visit';
    for (const frame of main) frame[observer] = { stop: token => stops.push(token) };
    tabs.onMoved.emit(id);
    tabs.onActivated.emit({ tabId: id });
    assert.equal(valid(), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stops, [tag, tag]);
    assert.equal(main[0][late], undefined);
    assert.equal(main[1][late], 'different visit');
    assert.ok(isolated.every(frame => frame.document[cancelled] === true));
    assert.deepEqual([...targets], [id]);
  }), /cancelled/);
});

test('an unmute before the cleanup event arrives still hands the tab back and disarms accessible documents', async t => {
  const { tabs, open } = browser(t);
  delete tabs.onUpdated;
  const stopped = new Set();
  chrome.webNavigation = { getAllFrames: async () => [
    { documentId: 'top', url: watch }, { documentId: 'player', url: 'https://embed.example/' },
    { documentId: 'restricted', url: 'https://blocked.example/' },
  ] };
  chrome.scripting = {
    async executeScript({ world, target }) {
      if (target.allFrames || target.documentIds.includes('restricted')) throw new Error('Restricted frame');
      stopped.add([target.tabId, target.documentIds[0], world].join('/'));
      return [{}];
    },
  };
  let claimed;
  await assert.rejects(withLinkTab(owner.id, watch, current, id => {
    claimed = id;
    open.get(id).mutedInfo = { muted: false };
  }), /cancelled/);
  assert.equal(open.has(claimed), true);
  assert.deepEqual(stopped, new Set(['top/ISOLATED', 'player/ISOLATED', 'top/MAIN', 'player/MAIN'].map(s => claimed + '/' + s)));
});

test('takeover during marker setup removes the pending rule before disarming and skips navigation', async t => {
  const { tabs, open, navigations } = browser(t);
  let claimed, marker, removed, registered = false;
  const stopped = [];
  chrome.scripting = {
    async registerContentScripts() { registered = true; },
    async unregisterContentScripts() { registered = false; },
    async executeScript({ target, world, args }) {
      if (world === 'MAIN') stopped.push({ id: target.tabId, tag: args[0], registered });
      return [{}];
    },
  };
  chrome.declarativeNetRequest = {
    async updateSessionRules({ addRules, removeRuleIds }) {
      if (!addRules) { removed = removeRuleIds; return; }
      marker = addRules[0];
      claimed = marker.condition.tabIds[0];
      tabs.onDetached.emit(claimed);
    },
  };
  await assert.rejects(withLinkTab(owner.id, watch, current, assert.fail), /cancelled/);
  assert.deepEqual(navigations, []);
  assert.deepEqual(removed, [marker.id]);
  assert.deepEqual(stopped, [{ id: claimed, tag: marker.action.responseHeaders[0].value.split('"')[1], registered: false }]);
  assert.equal(open.get(claimed).mutedInfo.muted, false);
});

test('buffers early responses separately during simultaneous checks and releases both buffers', async t => {
  const { tabs } = browser(t);
  const update = tabs.update;
  tabs.update = (id, props) => {
    if (props.url) linkTabResponses(id).push(props.url);
    return update(id, props);
  };
  const urls = [watch, watch + '#/next'];
  const ids = await Promise.all(urls.map(url => withLinkTab(owner.id, url, current, id => {
    assert.equal(linkTabResponses(owner.id), undefined);
    assert.deepEqual(linkTabResponses(id), [url]);
    return id;
  })));
  for (const id of ids) assert.equal(linkTabResponses(id), undefined);
});

test('closing either tab or invalidating the source scan cancels pending results', async t => {
  for (const interrupt of ['close temp', 'close owner', 'navigation']) {
    const { tabs, open } = browser(t);
    let fresh = true;
    await assert.rejects(withLinkTab(owner.id, watch, () => fresh, async (id, valid) => {
      if (interrupt === 'navigation') fresh = false;
      else await tabs.remove(interrupt === 'close temp' ? id : owner.id);
      assert.equal(valid(), false);
      return 'stale results';
    }), /cancelled/);
    assert.deepEqual([...open.values()], interrupt === 'close owner' ? [] : [owner]);
  }
});

test('a failed visit closes its tab but respects a user mute change after takeover', async t => {
  const { tabs, open } = browser(t);
  await assert.rejects(withLinkTab(owner.id, watch, current, () => {
    throw new Error('Frame unavailable');
  }), /Frame unavailable/);
  assert.deepEqual([...open.values()], [owner]);
  let claimed;
  await assert.rejects(withLinkTab(owner.id, watch, current, id => {
    claimed = id;
    tabs.onActivated.emit({ tabId: id });
    open.get(id).mutedInfo = { muted: true, reason: 'user' };
  }), /cancelled/);
  assert.deepEqual(open.get(claimed).mutedInfo, { muted: true, reason: 'user' });
});

test('a tab that Chrome cannot remove is disarmed and left unmuted', async t => {
  const { tabs, open } = browser(t);
  let remaining;
  const disarmed = new Set();
  tabs.remove = async id => {
    remaining = id;
    throw new Error('Tab is being dragged');
  };
  chrome.scripting = { executeScript: async ({ world }) => { disarmed.add(world); return [{}]; } };
  await assert.rejects(withLinkTab(owner.id, watch, current, () => 'late'), /cancelled/);
  assert.equal(open.get(remaining).mutedInfo.muted, false);
  assert.equal(isLinkTab(remaining), false);
  assert.deepEqual(disarmed, new Set(['MAIN', 'ISOLATED']));
});
