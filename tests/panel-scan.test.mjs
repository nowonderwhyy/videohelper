import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';

// Mount the real panel and drive its port without a browser or third-party DOM.
const ids = new Map();
class Element {
  children = [];
  dataset = {};
  classList = { add() {}, remove() {}, toggle() {} };
  textContent = '';
  hidden = false;
  open = false;
  constructor(tag) {
    if (tag === 'template') this.content = { firstElementChild: new Element('svg') };
  }
  setAttribute(key, value) {
    if (key === 'id') ids.set(value, this);
    this[key] = value === '' ? true : value;
  }
  getAttribute(key) { return this[key]; }
  addEventListener(name, fn) { this[name] = fn; }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  insertBefore(node, ref) {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, node);
  }
  remove() { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); }
  get firstChild() { return this.children[0]; }
  get nextSibling() { return this.parentNode.children[this.parentNode.children.indexOf(this) + 1]; }
}

globalThis.Node = Element;
globalThis.location = { search: '' };
globalThis.document = {
  body: new Element('body'), documentElement: new Element('html'),
  createElement: tag => new Element(tag), createTextNode: () => new Element('text'),
  getElementById: id => ids.get(id), addEventListener() {},
};
const messages = [];
let receive, commit;
let prefs = {};
globalThis.chrome = {
  runtime: {
    getManifest: () => ({ version: 'test' }),
    connect: () => ({
      onMessage: { addListener(fn) { receive = fn; } },
      onDisconnect: { addListener() {} },
      postMessage: message => messages.push(message),
    }),
  },
  windows: { getCurrent: async () => ({ id: 1 }) },
  tabs: { query: async () => [{ id: 3 }] },
  storage: { local: {
    get: async () => ({ settings: prefs }),
    set: ({ settings }) => new Promise(resolve => {
      commit = () => { prefs = settings; resolve(); };
    }),
  } },
};
await import('../extension/ui/panel.js');
await tick();
assert.equal(messages.shift().cmd, 'init');

const links = [
  { url: 'https://video.example/1', status: 'idle' },
  { url: 'https://video.example/2', status: 'error' },
];
function sendState(batch, remaining = links) {
  receive({ type: 'state', state: {
    tab: { id: 3, url: 'https://video.example/', scan: { status: 'done', links: remaining, batch } },
    settings: { ...prefs, agreed_tos: true }, jobs: [], media: [], completed: [], notifications: [],
  } });
}

test('Scan all waits for the current scan options and keeps Stop outside the collapsed list', async () => {
  sendState();
  const scan = ids.get('scan_all'), bar = ids.get('scan_batch'), stop = bar.children[1];
  const [deep, toggle] = ids.get('scan_tools').firstChild.children;
  toggle.click();
  const options = ids.get('scan_options').children.slice(0, 3).map(label => label.firstChild);
  assert.equal(ids.get('scan_links').open, false);
  assert.equal(ids.get('scan_card').hidden, false);
  assert.equal(scan.disabled, false);
  assert.equal(options[2].checked, false);
  options[2].checked = true;
  options[2].change();
  const start = scan.click();
  await tick();
  assert.equal(messages.length, 0);
  assert.ok(options.every(input => input.disabled));
  assert.equal(deep.disabled, true);
  assert.equal(toggle.disabled, true);
  assert.equal(bar.hidden, false);
  commit();
  await tick();
  const { req_id, ...request } = messages.shift();
  assert.deepEqual(request, { cmd: 'discover_all', browser: true, active: true, qualities: true });
  const batch = { status: 'running', total: 2, completed: 1, resolved: 1, failed: 0, offered: 0 };
  sendState(batch, links.slice(1));
  receive({ type: 'reply', req_id, ok: true, result: { started: true } });
  await start;
  assert.equal(scan.disabled, true);
  assert.equal(stop.disabled, false);
  assert.match(bar.firstChild.firstChild.textContent, /Checking 2 of 2.*1 link resolved/);
  assert.equal(bar.firstChild.children[1].value, 1);

  const stopping = stop.click();
  const cancel = messages.shift();
  assert.equal(cancel.cmd, 'stop_discover_all');
  sendState({ ...batch, status: 'stopping' });
  receive({ type: 'reply', req_id: cancel.req_id, ok: true });
  await stopping;
  assert.equal(stop.disabled, true);
  sendState({ ...batch, status: 'stopped' });
  assert.equal(bar.hidden, true);
  assert.equal(scan.disabled, false);
  assert.match(ids.get('scan_status').textContent, /Stopped after 1 of 2/);
});

test('a reopened panel can stop a scan even between link requests', async () => {
  await import('../extension/ui/panel.js?reopen');
  await tick();
  assert.equal(messages.shift().cmd, 'init');
  sendState({ status: 'running', total: 3, completed: 2, resolved: 2, failed: 0, offered: 0 }, links.slice(1));
  assert.equal(ids.get('scan_batch').hidden, false);
  assert.equal(ids.get('scan_batch').children[1].disabled, false);
  assert.equal(ids.get('scan_all').disabled, true);
  assert.match(ids.get('scan_batch').firstChild.firstChild.textContent, /Checking 3 of 3.*2 links resolved/);
});

test('batch summaries distinguish unresolved links, new players, interruptions and site limits', () => {
  const status = ids.get('scan_status');
  const batch = { status: 'done', total: 3, completed: 3, resolved: 1, failed: 1, offered: 1 };
  sendState(batch);
  assert.match(status.textContent, /Checked 3 links.*1 resolved.*1 failed.*1 link with players/);
  sendState({ ...batch, status: 'interrupted' });
  assert.match(status.textContent, /Interrupted/);
  sendState({ ...batch, status: 'limited' });
  assert.match(status.textContent, /429/);
  assert.equal(messages.length, 0);
  sendState({ ...batch, resolved: 3, failed: 0, offered: 0 }, []);
  assert.equal(ids.get('scan_card').hidden, true);
  assert.match(status.textContent, /3 resolved/);
});

test('Deep scan and individual links wait for updated options while Scan page stays passive', async () => {
  sendState();
  const [deep, toggle] = ids.get('scan_tools').firstChild.children;
  toggle.click();
  const qualities = ids.get('scan_options').children[2].firstChild;
  const passive = ids.get('list_tools').children.find(el => el.className?.includes('scan-page'));
  const check = ids.get('scan_links').children[1].firstChild.children[1];
  for (const [button, cmd, enabled] of [[deep, 'deep_scan', false], [check, 'discover_link', true]]) {
    qualities.checked = enabled;
    qualities.change();
    const action = button.click();
    await tick();
    assert.equal(messages.length, 0);
    commit();
    await tick();
    const { req_id, ...request } = messages.shift();
    assert.deepEqual(request, {
      cmd, browser: true, active: true, qualities: enabled, ...(button === check ? { url: links[0].url } : {}),
    });
    receive({ type: 'reply', req_id, ok: true });
    await action;
  }
  const scan = passive.click();
  const { req_id, ...request } = messages.shift();
  assert.deepEqual(request, { cmd: 'discover_page' });
  receive({ type: 'reply', req_id, ok: true });
  await scan;
});
