import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { tryQualityOption } from '../extension/bg/quality-option.js';

// Re-evaluate the injected source on every call, sharing only the document.
// A native dropdown's options have no layout boxes when it is collapsed.
function fixture(kind = 'buttons') {
  const actions = [], window = { innerWidth: 1024, innerHeight: 768 };
  const document = {
    hidden: true, visibilityState: 'hidden', hasFocus: () => false, children: [],
    createTreeWalker(root) {
      const iterator = descendants(root);
      return { nextNode: () => iterator.next().value };
    },
    elementFromPoint(x) { return [...descendants(document)].find(el => el.x === x); },
  };
  function* descendants(root) {
    for (const el of root.children) { yield el; yield* descendants(el); }
  }
  let x = 20;
  function add(parent, tag, attrs = {}, text = '') {
    const el = {
      localName: tag, attrs, children: [], ownerDocument: document, textContent: text, innerText: text,
      isConnected: true, x: x += 30, parentElement: parent.localName && parent, parentNode: parent,
      get id() { return attrs.id || ''; }, get type() { return attrs.type || ''; },
      getAttribute: key => attrs[key] ?? null, hasAttribute: key => Object.hasOwn(attrs, key),
      getAttributeNames: () => Object.keys(attrs),
      matches(selector) {
        return selector.split(/,\s*/).some(s => {
          const name = s.match(/^[\w-]+/)?.[0], cls = s.match(/\.([\w-]+)/)?.[1];
          if (name && name !== el.localName) return false;
          if (cls && !attrs.class?.split(' ').includes(cls)) return false;
          for (const [, key, value] of s.matchAll(/\[([\w-]+)(?:="([^"]+)")?\]/g)) {
            if (!el.hasAttribute(key) || (value && attrs[key] !== value)) return false;
          }
          return true;
        });
      },
      closest: s => el.matches(s) ? el : el.parentElement?.closest(s),
      contains: child => el === child || [...descendants(el)].includes(child),
      getClientRects: () => el.localName === 'option' ? [] : [{}],
      checkVisibility: () => !el.hidden && el.localName !== 'option',
      getBoundingClientRect: () => ({
        left: el.x - 10, top: 20, width: el.localName === 'video' ? 480 : 20,
        height: el.localName === 'video' ? 270 : 20,
      }),
      click: () => assert.fail('unexpected click'),
    };
    parent.children.push(el);
    return el;
  }
  const shell = add(document, 'div', { id: 'lab', class: (kind === 'select' ? 'video-js' : 'jwplayer') + ' video-player' });
  const video = add(shell, 'video', { id: 'movie' });
  video.src = video.currentSrc = '';
  const wrap = add(shell, 'div', { class: kind === 'select' ? 'vjs-control-bar' : 'jw-controls' });
  const menu = kind === 'select' ?
    add(wrap, 'select', { class: 'vjs-quality-selector', 'aria-label': 'Quality' }) :
    add(wrap, 'div', { class: 'jw-settings-content', 'aria-label': 'Quality', role: 'menu' });
  function render() {
    for (const item of menu.children) item.isConnected = false;
    menu.children.length = 0;
    for (const [i, text] of ['Auto', '480p', '720p'].entries()) {
      if (kind === 'select') {
        add(menu, 'option', { value: ['auto', 's1', 's2'][i] }, text);
      } else {
        const item = add(menu, 'button', {
          type: 'button', class: 'jw-settings-content-item', role: 'menuitemradio', 'aria-checked': String(!i),
        }, text);
        item.click = () => {
          actions.push(['click', text]);
          for (const child of menu.children) child.attrs['aria-checked'] = String(child === item);
          video.src = 'https://media.example/' + (i === 2 ? 'ash' : 'elm') + '.mp4';
        };
      }
    }
    if (kind === 'select') {
      menu.selectedIndex = 0;
      menu.options = menu.children;
      menu.dispatchEvent = event => actions.push([event.type, event.bubbles, menu.options[menu.selectedIndex].attrs.value]);
    }
  }
  render();
  const context = createContext({ URL, document, window, Event });
  const run = (skip = []) => JSON.parse(JSON.stringify(runInContext('(' + tryQualityOption.toString() + ')(' + JSON.stringify(skip) + ')', context)));
  return { document, window, shell, video, wrap, menu, items: menu.children, actions, run, render, add };
}

const available = ['720p', '480p'];
const high = 'https://media.example/ash.mp4';
const low = 'https://media.example/elm.mp4';
const activeKey = Symbol.for('VideoHelper.playerInitialization');
const cancelKey = Symbol.for('VideoHelper.scanCancelled');

test('tries one highest resolution at a time, preserving the old URL despite a stale currentSrc', () => {
  const { video, run, actions, render } = fixture();
  assert.deepEqual(run(), { label: '720p', playerId: 'lab', available, before: '', current: high });
  assert.deepEqual(actions, [['click', '720p']]);
  video.currentSrc = high;
  render();
  assert.deepEqual(run(), { label: '480p', playerId: 'lab', available, before: high, current: low });
  assert.deepEqual(run(), { available });
  assert.deepEqual(actions, [['click', '720p'], ['click', '480p']]);
});

test('uses a native change once, without clicking, waiting for async sources, or choosing Auto', () => {
  const { menu, video, run, actions } = fixture('select');
  assert.deepEqual(run(), { label: '720p', playerId: 'lab', available, before: '', current: '' });
  assert.equal(menu.selectedIndex, 2);
  video.src = high;
  assert.deepEqual(run(), { label: '480p', previousLabel: '720p', playerId: 'lab', available, before: high, current: high });
  assert.deepEqual(run(), { available });
  assert.deepEqual(actions, [['change', true, 's2'], ['change', true, 's1']]);
});

test('skips known qualities and remembers an initially selected source through menu rerenders', () => {
  const { menu, run, video, render, actions } = fixture('select');
  menu.selectedIndex = 2;
  video.src = high;
  assert.deepEqual(run(), { label: '480p', previousLabel: '720p', playerId: 'lab', available, before: high, current: high });
  render();
  assert.deepEqual(run(), { available });
  assert.deepEqual(actions, [['change', true, 's1']]);
  const other = fixture();
  assert.equal(other.run(['720p']).label, '480p');
  assert.deepEqual(other.run(['480p', '720p']), { available });
});

test('does not pair a delayed source with a new label or switch to a replacement video', () => {
  const f = fixture('select');
  f.video.src = high;
  f.menu.selectedIndex = 0;
  assert.equal(f.run().label, '720p');
  assert.equal(f.run().previousLabel, undefined);
  const other = fixture();
  other.run();
  other.video.isConnected = false;
  other.shell.children.shift();
  other.add(other.shell, 'video', { id: 'movie' });
  assert.equal(other.run(), null);
  assert.deepEqual(other.actions, [['click', '720p']]);
});

test('scopes video.js and Plyr menu radios and explicit quality button groups', () => {
  for (const style of ['video-js', 'plyr', 'buttons']) {
    const f = fixture();
    if (style === 'buttons') {
      Object.assign(f.menu.attrs, { role: 'group', class: 'quality-menu' });
      for (const item of f.items) {
        item.attrs['aria-pressed'] = item.attrs['aria-checked'];
        delete item.attrs['aria-checked'];
        delete item.attrs.role;
      }
    } else {
      f.shell.attrs.class = style;
      delete f.menu.attrs['aria-label'];
      if (style === 'plyr') {
        for (const item of f.items) item.attrs['data-plyr'] = 'quality';
      } else {
        f.wrap.attrs.class = 'vjs-quality-menu-wrapper';
        for (const item of f.items) {
          item.localName = 'li';
          item.attrs.class = 'vjs-menu-item';
        }
      }
    }
    const result = f.run();
    assert.equal(result?.label, '720p', style);
    assert.equal(result.playerId, style === 'plyr' ? 'movie' : 'lab');
    assert.deepEqual(f.actions, [['click', '720p']]);
  }
});

function silvermine() {
  const f = fixture(), { add, shell, wrap, menu, items } = f;
  shell.attrs.class = 'video-js';
  wrap.attrs.class = 'vjs-control-bar';
  wrap.children.length = 0;
  const selector = add(wrap, 'div', { class: 'vjs-quality-selector vjs-menu-button vjs-menu-button-popup vjs-control vjs-button' });
  const popup = add(selector, 'div', { class: 'vjs-menu vjs-lock-showing' });
  popup.children.push(menu);
  menu.parentElement = menu.parentNode = popup;
  menu.localName = 'ul';
  menu.attrs.class = 'vjs-menu-content';
  delete menu.attrs['aria-label'];
  for (const [index, item] of items.entries()) {
    const selected = index === 1;
    item.localName = 'li';
    item.attrs.class = 'vjs-menu-item' + (selected ? ' vjs-selected' : '');
    item.attrs['aria-checked'] = String(selected);
    add(item, 'span', { class: 'vjs-menu-item-text' }, item.textContent.toUpperCase());
    add(item, 'span', { class: 'vjs-control-text', 'aria-live': 'polite' }, selected ? ', selected' : '');
    if (selected) {
      item.textContent = '480P, selected';
      item.innerText = '480p\n, selected';
    }
  }
  f.video.src = low;
  return { ...f, popup, selector };
}

test('only the known Video.js popup lock and selected-state text are presentation signals', () => {
  const f = silvermine();
  assert.equal(f.run()?.label, '720p');
  assert.deepEqual(f.actions, [['click', '720p']]);
  for (const change of [
    f => f.popup.attrs.class += ' premium-lock',
    f => f.selector.attrs.class = 'other-selector',
    f => f.items[2].attrs.class += ' vjs-lock-showing',
    f => f.items[1].children[1].textContent = ', buy',
    f => f.items[1].children[0].textContent = '720p',
    f => f.items[1].innerText = '480p Upgrade, selected',
  ]) {
    const blocked = silvermine();
    change(blocked);
    assert.equal(blocked.run(), null, String(change));
    assert.deepEqual(blocked.actions, []);
  }
});

// Plyr 3.8.5 renders the numeric text and a nested SD/HD badge in the
// same span. innerText can separate the badge with a newline.
function plyrMenu() {
  const f = fixture();
  f.shell.attrs.class = 'plyr';
  f.wrap.attrs.class = 'plyr__controls';
  f.wrap.children.length = 0;
  const popup = f.add(f.wrap, 'div', { id: 'plyr-settings-1234', class: 'plyr__menu__container' });
  const clip = f.add(popup, 'div');
  const pane = f.add(clip, 'div', { id: popup.id + '-quality' });
  f.menu.parentElement = pane;
  pane.children.push(f.menu);
  delete f.menu.attrs['aria-label'];
  const badges = [];
  for (const [index, el] of f.items.entries()) {
    const value = ['480', '720', '1080'][index], badge = index ? 'HD' : 'SD';
    Object.assign(el.attrs, { class: 'plyr__control', 'data-plyr': 'quality', value });
    el.textContent = value + 'p' + badge;
    el.innerText = value + 'p\n' + badge;
    const text = f.add(el, 'span');
    const wrapper = f.add(text, 'span', { class: 'plyr__menu__value' });
    badges.push(f.add(wrapper, 'span', { class: 'plyr__badge' }, badge));
    el.click = () => { f.actions.push(['quality', value]); f.video.src = 'https://media.example/' + value; };
  }
  f.video.src = low;
  return { ...f, clip, badges };
}

test('recognizes genuine Plyr quality badges and scrolls only its clipped panel before the hit check', () => {
  const { run, actions, clip, items, document, window } = plyrMenu();
  window.innerHeight = 440; // The clipped option would start outside the viewport.
  Object.assign(clip, { scrollHeight: 154, clientHeight: 81, scrollTop: 0 });
  clip.getBoundingClientRect = () => ({ top: 347, bottom: 428 });
  items[2].getBoundingClientRect = () => ({
    left: 819, width: 130, height: 31, top: 463 - clip.scrollTop, bottom: 494 - clip.scrollTop,
  });
  document.elementFromPoint = (_x, y) => y >= 347 && y < 428 ? items[2].children[0] : null;
  assert.deepEqual(run(), { label: '1080p', previousLabel: '480p', playerId: 'movie',
    available: ['1080p', '720p', '480p'], before: low, current: 'https://media.example/1080' });
  assert.ok(clip.scrollTop >= 66);
  assert.deepEqual(actions, [['quality', '1080']]);
});

test('an appended badge must belong to the matching Plyr quality radio and cannot bypass a hit check', () => {
  for (const change of [
    f => f.badges[2].textContent = 'Premium',
    f => f.badges[2].attrs.class = 'ad-badge',
    f => f.badges[2].parentElement.attrs.class = 'unrelated',
    f => f.items[2].attrs.value = '720',
    f => f.items[2].attrs['data-plyr'] = 'speed',
    f => f.items[2].textContent = '720pHD',
    f => f.items[2].innerText = '1080p\nBuy HD',
    f => f.items[2].children.length = 0,
    f => f.document.elementFromPoint = () => f.wrap,
  ]) {
    const f = plyrMenu();
    change(f);
    assert.equal(f.run(), null, String(change));
    assert.deepEqual(f.actions, []);
  }
});

test('ambiguous duplicate menus and duplicate select values never trigger a choice', () => {
  const f = fixture();
  f.add(f.shell, 'select', { 'aria-label': 'Quality' });
  assert.equal(f.run(), null);
  const other = fixture('select');
  other.items[1].attrs.value = other.items[2].attrs.value;
  assert.equal(other.run(), null);
  assert.deepEqual([...f.actions, ...other.actions], []);
});

test('accepts localized quality labels within a selected radio group', () => {
  for (const [name, auto, highLabel] of [
    ['Calidad del vídeo', 'Automático', '720p'], ['画質', '自動', '７２０ｐ'], ['Качество', 'Авто', '720р'],
  ]) {
    const f = fixture();
    f.menu.attrs['aria-label'] = name;
    f.items[0].innerText = f.items[0].textContent = auto;
    f.items[2].innerText = f.items[2].textContent = highLabel;
    assert.equal(f.run()?.label, '720p', name);
    assert.equal(f.actions.length, 1);
  }
});

test('a framerate or explicit frame size can identify one resolution, never two choices at the same height', () => {
  for (const value of ['720p60', '720p 60 fps', '1280×720', '1280 x 720']) {
    const f = fixture();
    f.items[2].innerText = f.items[2].textContent = value;
    assert.equal(f.run()?.label, '720p', value);
    assert.equal(f.actions.length, 1);
  }
  for (const value of ['480p60', '720p 60 credits', '720p60 upgrade', '1280 x 720 buy', '720p999']) {
    const f = fixture();
    f.items[2].innerText = f.items[2].textContent = value;
    assert.equal(f.run(), null, value);
    assert.deepEqual(f.actions, []);
  }
});

test('requires an unambiguous visible player and an explicitly marked quality menu', () => {
  for (const change of [
    f => f.add(f.shell, 'video'),
    f => f.video.mediaKeys = {},
    f => f.video.srcObject = {},
    f => f.video.currentSrc = 'https://ads.example/poster.mp4',
    f => f.video.hidden = true,
    f => f.shell.attrs.class = 'profile',
    f => f.shell.attrs['data-setup'] = '{"keySystems":{}}',
    f => f.wrap.attrs['data-drm'] = '1',
    f => f.wrap.attrs.class = 'jw-controls account-preferences',
    f => f.wrap.attrs['aria-label'] = 'Sign in',
    f => f.wrap.attrs['data-action'] = 'purchase',
    f => f.wrap.attrs['data-url'] = '/account/settings',
    f => f.wrap.localName = 'form',
    f => f.wrap.localName = 'a',
    f => f.menu.attrs['aria-label'] = 'Playback speed',
    f => delete f.menu.attrs['aria-label'],
    f => f.items.forEach(item => delete item.attrs['aria-checked']),
    f => f.items[1].attrs['aria-checked'] = 'true',
    f => f.items[2].attrs['aria-label'] = '720p premium',
    f => f.items[2].attrs.type = 'submit',
    f => f.items[2].attrs['data-plyr'] = 'speed',
    f => f.items[1].innerText = f.items[1].textContent = '360p for $1',
    f => f.items[1].innerText = f.items[1].textContent = '720p',
    f => f.items.pop(),
    f => f.add(f.items[2], 'a', { href: '/plans' }),
    f => f.add(f.items[2], 'span', { 'data-action': 'upgrade' }),
    f => f.add(f.items[2], 'span', { class: 'premium-lock' }),
    f => f.add(f.items[2], 'span', { class: 'icon-lock' }),
    f => f.items[2].isConnected = false,
    f => f.document.elementFromPoint = () => f.shell,
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.run(), null, String(change));
    assert.deepEqual(f.actions, []);
  }
});

test('rejects static labels, risky controls, navigation, and choices already exposing files', () => {
  for (const kind of ['select', 'buttons']) {
    for (const attrs of [
      { href: '#plans' }, { disabled: '' }, { 'aria-disabled': 'true' }, { hidden: '' },
      { 'data-src': '/low.mp4' }, { 'data-file': '/file' }, { 'data-href': '/checkout' },
      { 'data-quality-url': '/opaque' }, { 'data-video-file': '/opaque' }, { 'data-hls': '/master' },
      { 'data-value': '//cdn.example/a.mp4' }, { value: 'javascript:submit()' },
      { target: '_top' }, { onclick: 'purchase()' }, { form: 'account' }, { formaction: '/pay' },
      { title: 'Subscribe' }, { 'aria-haspopup': 'dialog' }, { popovertarget: 'login' },
    ]) {
      const f = fixture(kind);
      Object.assign(f.items[1].attrs, attrs);
      assert.equal(f.run(), null, kind + JSON.stringify(attrs));
      assert.deepEqual(f.actions, []);
    }
  }
  for (const prop of ['multiple', 'disabled', 'form']) {
    const f = fixture('select');
    f.menu[prop] = true;
    assert.equal(f.run(), null);
  }
});

test('rechecks takeover, visibility, active-player ownership and protection at the point of interaction', () => {
  for (const change of [
    f => f.document.hidden = false,
    f => f.document.prerendering = true,
    f => f.document.visibilityState = 'visible',
    f => f.document.hasFocus = () => true,
    f => f.document[cancelKey] = true,
    f => f.document[activeKey] = { encrypted: true },
    f => f.document[activeKey] = { target: f.wrap },
    f => f.document[activeKey] = { watched: {} },
    f => f.document.elementFromPoint = () => { f.document[cancelKey] = true; return f.items[2]; },
    f => f.document.elementFromPoint = () => { f.video.mediaKeys = {}; return f.items[2]; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.run(), null, String(change));
    assert.deepEqual(f.actions, []);
  }
});
