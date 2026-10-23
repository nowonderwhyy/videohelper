// VideoHelper panel (popup and sidebar share this script).
import { ICONS } from './icons.js';
import { applyAppearance, setSettings, VERSION, DEFAULT_SETTINGS } from '../lib/settings.js';
import { formatBytes, formatSpeed, formatBitrate, formatDuration, formatEta, hostnameOf, baseDomain, faviconUrl, qualityClass } from '../lib/util.js';
import { codecName } from '../bg/manifests.js';

const DOCK = document.documentElement.getAttribute('dockmode') || 'popup';
const PLACEHOLDER = '../icons/logo-grey-128.png';

// ---- tiny DOM helpers ---------------------------------------------------------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  // Icon-only buttons: screen readers read the tooltip. (Buttons with text keep their text as the name.)
  if (attrs?.tooltip && !attrs['aria-label'] && !el.textContent.trim()) el.setAttribute('aria-label', attrs.tooltip);
  return el;
}

function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = ICONS[name] || '';
  return t.content.firstElementChild;
}

function show(el, visible) {
  el.hidden = !visible;
}

let toastTimer = null;
function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2200);
}

// Keyed list reconciliation: keeps DOM nodes (and focus) stable across renders.
function syncList(container, items, keyOf, create, update) {
  const existing = new Map();
  for (const el of container.children) existing.set(el.dataset.key, el);
  let prev = null;
  for (const item of items) {
    const key = keyOf(item);
    let el = existing.get(key);
    if (el) existing.delete(key);
    else {
      el = create(item);
      el.dataset.key = key;
    }
    update(el, item);
    const expected = prev ? prev.nextSibling : container.firstChild;
    if (el !== expected) container.insertBefore(el, expected);
    prev = el;
  }
  for (const el of existing.values()) el.remove();
}

// ---- connection to the background ---------------------------------------------

let port = null;
let reqId = 1;
const pending = new Map();
let S = null; // last state from background
let settings = { ...DEFAULT_SETTINGS };
let tabId = null;
let windowId = null;
const previews = new Map(); // hash -> {image, video}

function connect() {
  port = chrome.runtime.connect({ name: 'panel' });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    for (const p of pending.values()) p.reject(new Error('Background restarted'));
    pending.clear();
    setTimeout(connect, 300);
  });
  port.postMessage({ cmd: 'init', tab_id: tabId, window_id: windowId });
}

function send(cmd, args = {}) {
  port?.postMessage({ cmd, ...args });
}

function call(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error('Not connected'));
    const id = reqId++;
    pending.set(id, { resolve, reject });
    port.postMessage({ cmd, req_id: id, ...args });
  });
}

function onMessage(msg) {
  if (msg.type === 'reply') {
    const p = pending.get(msg.req_id);
    if (!p) return;
    pending.delete(msg.req_id);
    msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
  } else if (msg.type === 'state') {
    S = msg.state;
    settings = S.settings;
    render();
  } else if (msg.type === 'preview') {
    previews.set(msg.hash, { image: msg.image, video: msg.video });
    if (S) render();
  }
}

// ---- action helpers ---------------------------------------------------------------

const ACTION_UI = {
  download: { icon: 'download', label: 'Download' },
  download_as: { icon: 'download_as', label: 'Download As…' },
  download_audio: { icon: 'audio', label: 'Audio' },
  copy: { icon: 'copy', label: 'Copy URL' },
};

function actionFor(m) {
  const host = baseDomain(hostnameOf(m.page_url));
  return settings.default_action_per_hostname?.[host] || settings.default_action || 'download';
}

function outputExt(m, action, v) {
  const audioOnly = action === 'download_audio' || v?.audio_only;
  if (audioOnly) {
    if (m.type === 'http' && m.audio_source && action !== 'download_audio') return m.extension || settings.audio_format;
    return settings.audio_format || 'mp3';
  }
  if (m.type === 'http') return m.extension || 'mp4';
  return settings.preferred_av_muxer || 'mp4';
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard');
  } catch {
    const ta = h('textarea', {}, text);
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('Copied to clipboard');
  }
}

async function doAction(m, action, filename, button) {
  if (action === 'copy') return copyText(m.url);
  if (button) button.disabled = true; // no second job from a double click
  if (action === 'download_as') toast('Choose where to save the file…');
  try {
    const res = await call('action', { media_hash: m.hash, action, variant: m.selected || 0, filename });
    if (res?.duplicate) toast('Already downloading');
  } catch (e) {
    toast(e.message);
  } finally {
    if (button) button.disabled = !!m.has_drm;
  }
}

function openPage(path) {
  chrome.tabs.create({ url: chrome.runtime.getURL(path) });
  if (DOCK === 'popup') window.close();
}

// ---- skeleton -------------------------------------------------------------------

const R = {}; // refs

function buildMain() {
  R.tos = h('vbox', { class: 'card roundedbox notice', hidden: true },
    h('p', { class: 'title' }, 'Accept the Terms of Use'),
    h('p', {}, 'VideoHelper is intended for lawful use only. You are responsible for the content you download and how you use it. Respect copyright and the terms of the websites you visit.'),
    h('hbox', { pack: 'end' }, h('button', { class: 'primary', onclick: () => setSettings({ agreed_tos: true }) }, 'Accept')),
  );
  R.helperBanner = h('vbox', { class: 'card roundedbox notice warning-left', hidden: true },
    h('hbox', { xalign: 'center' }, icon('plug'), h('p', { class: 'title' }, 'Local helper not installed')),
    h('p', {}, 'Downloads run on this PC through the VideoHelper helper (yt-dlp + ffmpeg). Run ', h('b', {}, 'helper\\install.bat'), ' from the VideoHelper folder, then check again.'),
    h('hbox', { pack: 'end' },
      h('button', { onclick: () => openPage('ui/help.html#helper') }, 'How to install'),
      h('button', { class: 'primary', onclick: () => call('helper_check').then((s) => toast(s?.status === 'connected' ? 'Helper connected' : 'Helper still not found')).catch((e) => toast(e.message)) }, 'Check again'),
    ),
  );
  R.rmAllBox = h('hbox', { id: 'hbox_rm_notifications', pack: 'end', hidden: true },
    h('button', { id: 'rm_notifications_all', class: 'roundedbox', onclick: () => send('dismiss_all_notifications') }, 'Dismiss all notifications'));
  R.notifications = h('vbox', { id: 'notifications' });
  R.media = h('vbox', { id: 'media' });
  R.loadingText = h('p', {}, 'Waiting for media…');
  R.loadingSub = h('p', { class: 'sub' });
  R.probeRetry = h('button', { hidden: true, onclick: () => send('scan_page') }, icon('retry'), h('span', {}, 'Try again'));
  R.loading = h('vbox', { id: 'loading', xalign: 'center' }, h('img', { src: '../icons/logo-128.png', alt: '' }), R.loadingText, R.loadingSub, R.probeRetry);
  // Shown under the list when yt-dlp is still analysing a page that already has media listed.
  R.probing = h('hbox', { id: 'probing', hidden: true, role: 'status' }, h('span', { class: 'spinner' }), h('span', {}, 'Analysing page with yt-dlp…'));
  R.nomedia = h('vbox', { id: 'nomedia', class: 'card roundedbox', hidden: true },
    h('hbox', { xalign: 'start' },
      h('p', { class: 'title' }, 'Can’t see the media you’re looking for?'),
      h('spacer', { flex: '1' }),
      h('button', { class: 'icon', 'aria-label': 'Close', onclick: () => { showNomedia = false; render(); } }, icon('close')),
    ),
    h('p', { class: 'desc' }, 'Start the video (and skip ads if any) to help detect the media. You can also reload the page, or let yt-dlp analyse it.'),
    h('hbox', { pack: 'end', wrap: true },
      h('button', { tooltip: 'Reload the page without cache', class: 'tip-up', onclick: () => send('force_reload') }, 'Force detection'),
      h('button', { class: 'primary tip-up-left', tooltip: 'Ask the local helper (yt-dlp) to find videos on this page', onclick: () => { send('scan_page'); showNomedia = false; render(); } }, icon('scan'), h('span', {}, 'Scan page with yt-dlp')),
    ),
  );
  R.downloadedContainer = h('vbox', { id: 'downloaded_container', class: 'roundedbox' });
  R.downloaded = h('vbox', { id: 'downloaded', hidden: true },
    h('hbox', { class: 'heading' }, h('div', { class: 'line' }), h('span', {}, 'Complete'), h('div', { class: 'line' })),
    R.downloadedContainer,
    h('hbox', { pack: 'center', class: 'transient-links' },
      h('button', { class: 'link', onclick: () => send('clear_completed') }, 'hide'),
      h('button', { class: 'link', onclick: () => openPage('ui/history.html') }, 'show all'),
    ),
  );
  R.boxMain = h('vbox', { id: 'box_main' }, R.tos, R.helperBanner, R.rmAllBox, R.notifications, R.media, R.probing, R.loading, h('spacer', { flex: '1' }), R.nomedia, R.downloaded);

  R.helperDot = h('span', { class: 'helper-dot' });
  R.btnHistory = h('button', { tooltip: 'Show download history', class: 'tip-up-left', onclick: () => openPage('ui/history.html') }, icon('history'));
  R.btnDir = h('button', { tooltip: 'Show download folder', class: 'tip-up-left', onclick: () => call('show_dir').catch((e) => toast(e.message)) }, icon('folder'));
  R.btnPopup = h('button', { tooltip: 'Show in popup', class: 'tip-up-left', onclick: showInPopup }, icon('popup'));
  R.btnSidebar = h('button', { tooltip: 'Show in sidebar', class: 'tip-up-left', onclick: showInSidebar }, icon('sidebar'));
  R.toolbar = h('hbox', { id: 'toolbar' },
    h('button', { tooltip: 'Settings', class: 'tip-up-right', onclick: () => showSettings(true) }, icon('settings')),
    R.helperDotWrap = h('span', { tooltip: 'Local helper', class: 'tip-up-right' }, R.helperDot),
    h('spacer', { flex: '1' }),
    h('button', { class: 'text tip-up-left', tooltip: 'Click here if you can’t find your video', onclick: () => { showNomedia = !showNomedia; render(); } }, 'No video?'),
    R.btnHistory,
    R.btnDir,
    h('button', { tooltip: 'Clear completed downloads', class: 'tip-up-left', onclick: () => send('clear_completed') }, icon('trash')),
    h('button', { tooltip: 'Help', class: 'tip-up-left', onclick: () => openPage('ui/help.html') }, icon('help')),
    R.btnPopup,
    R.btnSidebar,
  );
  R.viewMain = h('vbox', { id: 'view_main' }, R.boxMain, R.toolbar);
  document.body.append(R.viewMain);
  show(R.btnPopup, DOCK === 'sidebar');
  show(R.btnSidebar, DOCK === 'popup');
}

let showNomedia = false;

function showInSidebar() {
  // sidePanel.open must run synchronously inside the click.
  chrome.sidePanel
    .open({ windowId })
    .then(() => setSettings({ dockmode: 'sidebar' }))
    .then(() => window.close())
    .catch((e) => toast(e.message));
}

async function showInPopup() {
  await setSettings({ dockmode: 'popup' });
  try {
    await chrome.action.openPopup();
  } catch {
    toast('Click the VideoHelper toolbar button to open the popup');
    return;
  }
  window.close();
}

// ---- media cards ------------------------------------------------------------------

function thumbBlock(r) {
  r.img = h('img', { alt: '', referrerpolicy: 'no-referrer' });
  r.img.addEventListener('error', () => {
    if (!r.img.src.endsWith('logo-grey-128.png')) {
      r.img.src = PLACEHOLDER;
      r.img.classList.add('placeholder');
    }
  });
  r.video = h('video', { muted: true, loop: true, autoplay: true, playsinline: true, disablepictureinpicture: true, hidden: true });
  r.video.muted = true;
  r.meta = h('div', { class: 'meta' });
  return h('stack', { class: 'thumb' }, r.img, r.video, h('div', { class: 'shadow' }), h('div', { class: 'overlay' }, r.meta));
}

function setThumb(r, hash, thumbnailUrl) {
  const mode = settings.preview_mode;
  const pv = previews.get(hash);
  if (mode === 'video' && pv?.video) {
    if (r.video.dataset.src !== hash) {
      r.video.src = pv.video;
      r.video.dataset.src = hash;
    }
    show(r.video, true);
    show(r.img, false);
    return;
  }
  show(r.video, false);
  show(r.img, true);
  const src = mode === 'none' ? PLACEHOLDER : pv?.image || thumbnailUrl || PLACEHOLDER;
  if (r.img.dataset.src !== src) {
    r.img.dataset.src = src;
    r.img.classList.toggle('placeholder', src === PLACEHOLDER);
    r.img.src = src;
  }
}

function metaChips(m, sizeBytes) {
  const parts = [];
  const fav = m.favicon_url || (m.page_url ? faviconUrl(m.page_url, 32) : '');
  if (fav) {
    const d = h('div', { class: 'favicon' });
    d.style.backgroundImage = `url("${fav.replace(/"/g, '%22')}")`;
    parts.push(d);
  }
  if (m.live) parts.push(h('span', { class: 'live' }, '● LIVE'));
  else if (m.duration) parts.push(h('span', {}, formatDuration(m.duration)));
  if (sizeBytes) parts.push(h('span', {}, `${m.duration && !m.live ? '· ' : ''}${formatBytes(sizeBytes)}`));
  if (m.subtitles?.length) parts.push(icon('subtitles'));
  return parts;
}

function typeTags(m) {
  const tags = [];
  if (m.type === 'hls') tags.push(m.is_master ? 'hls' : 'm3u8');
  else if (m.type === 'dash') tags.push('mpd');
  else if (m.type === 'http') tags.push('http');
  else if (m.type === 'ytdlp') tags.push('fmt');
  const out = tags.map((t) => h('span', { class: 'tag' }, t));
  if (m.live) out.push(h('span', { class: 'tag live' }, 'live'));
  return out;
}

function createMediaCard() {
  const r = {};
  const el = h('div', { class: 'media card roundedbox' },
    h('hbox', { class: 'hbox_top' },
      thumbBlock(r),
      h('div', { class: 'right' },
        (r.fnameP = h('p', { class: 'media_filename' },
          (r.tags = h('span', { class: 'tags' })),
          (r.dir = h('span', { class: 'dir' })),
          (r.fname = h('span', { class: 'fname', contenteditable: 'plaintext-only', spellcheck: 'false', autocomplete: 'off' })),
          h('span', {}, '.'),
          (r.ext = h('span', { class: 'ext' })),
          (r.rename2 = h('button', { class: 'icon rename2', tooltip: 'Rename' }, icon('rename'))),
        )),
        h('div', { class: 'spacer' }),
        h('hbox', { class: 'media_hbox' },
          (r.rename1 = h('button', { class: 'rename1', tooltip: 'Rename' }, icon('rename'))),
          (r.selector = h('label', { class: 'fake-select', tooltip: 'Quality' },
            h('span', { class: 'selector-face' }, (r.demuxer = h('span', { class: 'demuxer' })), (r.size = h('span', { class: 'size' }))),
            icon('chevron'),
            (r.select = h('select', { 'aria-label': 'Quality' })),
          )),
          (r.drm = h('span', { class: 'drm tip-up', tooltip: 'DRM detected. Protected videos are not supported.' }, '⚠️ DRM')),
          h('hbox', { flex: '1', pack: 'end' },
            (r.combo = h('div', { class: 'combo sky' },
              (r.mainBtn = h('button', { class: 'main tip-up' })),
              (r.menu = h('label', { class: 'fake-select', tooltip: 'More actions' }, icon('chevron'), (r.menuSelect = h('select', { 'aria-label': 'More actions' })))),
            )),
          ),
        ),
      ),
      h('vbox', { class: 'dismiss' }, (r.dismiss = h('button', { class: 'icon tip-left', tooltip: 'Remove from list' }, icon('close')))),
    ),
  );
  el._refs = r;
  r.menu.removeAttribute('tooltip');

  const startRename = () => {
    r.fname.focus();
    const range = document.createRange();
    range.selectNodeContents(r.fname);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  };
  r.rename1.addEventListener('click', startRename);
  r.rename2.addEventListener('click', startRename);
  r.fname.addEventListener('focus', () => {
    r.fname.dataset.before = r.fname.textContent;
  });
  r.fname.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      r.fname.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      r.fname.textContent = r.fname.dataset.before || '';
      r.fname.blur();
    }
  });
  r.fname.addEventListener('blur', () => {
    const name = r.fname.textContent.trim();
    if (name && name !== r.fname.dataset.before) {
      call('rename', { media_hash: el._media.hash, filename: name }).then((res) => {
        if (res?.filename) r.fname.textContent = res.filename;
      }).catch(() => {});
    } else if (!name) r.fname.textContent = r.fname.dataset.before || '';
  });
  r.select.addEventListener('change', () => {
    send('select_variant', { media_hash: el._media.hash, variant: Number(r.select.value) });
  });
  r.mainBtn.addEventListener('click', () => {
    const m = el._media;
    doAction(m, actionFor(m), r.fname.textContent.trim(), r.mainBtn);
  });
  r.menuSelect.addEventListener('change', () => {
    const v = r.menuSelect.value;
    r.menuSelect.value = '';
    onMenuChoice(el._media, v, r.fname.textContent.trim());
  });
  r.dismiss.addEventListener('click', () => send('dismiss_media', { media_hash: el._media.hash }));
  return el;
}

function onMenuChoice(m, value, filename) {
  const [kind, what] = value.split(':');
  if (kind === 'do') doAction(m, what, filename);
  else if (kind === 'set') {
    send('set_default_action', { action: what, page_url: m.page_url });
    toast(what === 'download_audio' ? `Audio only for ${baseDomain(hostnameOf(m.page_url))}` : `Default action: ${ACTION_UI[what].label}`);
  } else if (kind === 'open') {
    if (what === 'smartnaming') openPage('ui/smartnaming.html');
    if (what === 'details') openPage(`ui/details.html?tab_id=${m.tab_id}&media_hash=${encodeURIComponent(m.hash)}`);
  }
}

function buildMenuOptions(select, current) {
  const check = (a) => (a === current ? '✓ ' : '  ');
  const items = [
    ['', ''],
    [`set:download`, `${check('download')}Download Audio & Video`],
    ['-'],
    ['do:download_as', '  Download As…'],
    ['set:download_as', `${check('download_as')}Always Download As…`],
    ['-'],
    ['do:download_audio', '  Download Audio'],
    ['set:download_audio', `${check('download_audio')}Always audio only for this website`],
    ['-'],
    ['do:copy', '  Copy URL'],
    ['set:copy', `${check('copy')}Always copy URL`],
    ['-'],
    ['open:smartnaming', '  Smartnaming'],
    ['open:details', '  Details'],
  ];
  select.replaceChildren(
    ...items.map(([value, label]) => {
      if (value === '-') return h('option', { disabled: true }, '──────────────');
      const o = h('option', { value }, label);
      if (value === '') {
        o.hidden = true;
        o.selected = true;
      }
      return o;
    }),
  );
}

function variantLabel(v) {
  const bits = [v.label || 'default'];
  const codec = codecName(v.codecs);
  if (codec && v.height) bits.push(codec);
  if (v.size) bits.push(formatBytes(v.size));
  if (v.bandwidth) bits.push(formatBitrate(v.bandwidth));
  return bits.join(' · ');
}

function updateMediaCard(el, m) {
  el._media = m;
  const r = el._refs;
  const action = actionFor(m);
  const v = m.variants?.[m.selected || 0] || null;
  const ext = outputExt(m, action, v);
  const size = v?.size || m.size || null;

  setThumb(r, m.hash, m.thumbnail_url);
  r.meta.replaceChildren(...metaChips(m, size));
  const saved = S.completed.find((c) => c.status === 'finished' && c.media_hash === m.hash && c.kind !== 'reencode');
  r.tags.replaceChildren(...typeTags(m));
  if (saved) r.tags.append(h('span', { class: 'tag saved', title: `Already downloaded: ${saved.filename}` }, '✓ saved'));
  r.dir.textContent = m.subdir ? `${m.subdir.replace(/\\/g, '/')}/` : '';
  if (document.activeElement !== r.fname) r.fname.textContent = m.filename || 'video';
  r.ext.textContent = ext;
  r.fnameP.title = m.title || m.page_title || '';

  // Quality selector
  const sig = (m.variants || []).map(variantLabel).join('|');
  if (r.select.dataset.sig !== sig) {
    r.select.dataset.sig = sig;
    r.select.replaceChildren(...(m.variants || []).map((vv, i) => h('option', { value: String(i) }, variantLabel(vv))));
  }
  r.select.value = String(m.selected || 0);
  const single = (m.variants || []).length <= 1;
  r.selector.classList.toggle('single', single);
  r.select.disabled = single;
  r.demuxer.textContent = ext;
  if (v?.height) {
    r.size.hidden = false;
    r.size.textContent = v.label || `${v.height}p`;
    r.size.setAttribute('quality', qualityClass(v.height));
  } else if (v?.bandwidth) {
    r.size.hidden = false;
    r.size.textContent = formatBitrate(v.bandwidth);
    r.size.setAttribute('quality', 'meh');
  } else {
    r.size.hidden = true;
  }

  // DRM: nothing can be downloaded.
  show(r.drm, !!m.has_drm);
  el.classList.toggle('blocked', !!m.has_drm);
  r.mainBtn.disabled = !!m.has_drm && action !== 'copy';

  if (r.mainBtn.dataset.action !== action) {
    const ui = ACTION_UI[action] || ACTION_UI.download;
    r.mainBtn.replaceChildren(icon(ui.icon), h('span', {}, ui.label));
    r.mainBtn.dataset.action = action;
  }
  if (r.menuSelect.dataset.action !== action) {
    buildMenuOptions(r.menuSelect, action);
    r.menuSelect.dataset.action = action;
  }
  const tip = m.manifest_error ? `Manifest not readable here (${m.manifest_error}); the helper will try anyway.` : `${ACTION_UI[action].label} (${v?.label || ext})`;
  r.mainBtn.setAttribute('tooltip', tip);
  r.mainBtn.setAttribute('aria-label', tip);
}

// ---- downloading cards --------------------------------------------------------------

function createJobCard() {
  const r = {};
  const el = h('div', { class: 'media card roundedbox downloading' },
    h('hbox', { class: 'hbox_top' },
      thumbBlock(r),
      h('div', { class: 'right' },
        h('p', { class: 'media_filename' }, (r.tags = h('span', { class: 'tags' })), (r.fname = h('span', { class: 'fname' }))),
        h('div', { class: 'spacer' }),
        h('hbox', { class: 'media_hbox' },
          (r.progress = h('hbox', { class: 'progress' },
            (r.bar = h('div', { class: 'bar' })),
            (r.live = h('span', { class: 'livedot', hidden: true })),
            (r.left = h('span', {})),
            h('spacer', { flex: '1' }),
            (r.right = h('span', {})),
          )),
          (r.stop = h('button', { class: 'danger' }, icon('stop'), h('span', {}, 'Stop'))),
        ),
      ),
    ),
  );
  el._refs = r;
  r.stop.addEventListener('click', () => send('stop', { job_id: el._job.job_id }));
  return el;
}

function updateJobCard(el, job) {
  el._job = job;
  const r = el._refs;
  const pseudo = { hash: job.media_hash, page_url: job.page_url, favicon_url: job.favicon_url, live: job.live, duration: null, subtitles: [] };
  setThumb(r, job.media_hash, job.thumbnail_url);
  r.meta.replaceChildren(...metaChips(pseudo, null));
  const tags = [];
  if (job.kind === 'reencode') tags.push(h('span', { class: 'tag' }, 'convert'));
  else if (job.quality_label) tags.push(h('span', { class: 'tag' }, job.quality_label));
  if (job.live) tags.push(h('span', { class: 'tag live' }, 'rec'));
  r.tags.replaceChildren(...tags);
  r.fname.textContent = `${job.filename}.${job.ext || ''}`;

  const p = job.progress || {};
  let pct = p.percent;
  if (pct == null && p.total) pct = (100 * (p.downloaded || 0)) / p.total;
  let undefinedBar = false;
  let left = '';
  let right = '';
  show(r.live, false);
  switch (job.status) {
    case 'queued':
      left = 'Queued…';
      pct = 0;
      break;
    case 'starting':
      left = 'Starting…';
      undefinedBar = true;
      break;
    case 'processing':
      left = pct != null && pct < 100 ? `Processing… ${pct.toFixed(0)}%` : 'Processing…';
      undefinedBar = pct == null || pct >= 100;
      break;
    case 'recording':
      show(r.live, true);
      left = `REC ${formatDuration(p.elapsed) || '0:00'}`;
      right = [formatBytes(p.downloaded), formatSpeed(p.speed)].filter(Boolean).join(' · ');
      undefinedBar = true;
      break;
    default: {
      if (pct != null) left = `${pct.toFixed(pct < 10 ? 1 : 0)}%`;
      else left = formatBytes(p.downloaded) || 'Downloading…';
      if (p.fragment_count) left += ` · ${p.fragment_index || 0}/${p.fragment_count}`;
      right = [formatSpeed(p.speed), p.eta ? `${formatEta(p.eta)} left` : ''].filter(Boolean).join(' · ');
      if (pct == null) undefinedBar = true;
    }
  }
  if (job.stopping) {
    left = job.live ? 'Finishing recording…' : 'Stopping…';
    undefinedBar = true;
  }
  r.left.textContent = left;
  r.right.textContent = right;
  // Full numbers on hover (the bar itself has room for the essentials only).
  const sizes = p.downloaded && p.total ? `${formatBytes(p.downloaded)} of ${formatBytes(p.total)}` : formatBytes(p.downloaded);
  r.progress.title = [left, sizes, right].filter(Boolean).join(' · ');
  // Leaving the full-width "waiting" bar: jump to the real value instead of sliding down to it.
  const jump = !undefinedBar && r.bar.classList.contains('undefined');
  if (jump) r.bar.style.transition = 'none';
  r.bar.classList.toggle('undefined', undefinedBar);
  r.bar.style.transform = undefinedBar ? '' : `translateX(-${100 - Math.max(0, Math.min(100, pct || 0))}%)`;
  if (jump) {
    void r.bar.offsetWidth; // apply the jump before turning the transition back on
    r.bar.style.transition = '';
  }
  r.stop.disabled = !!job.stopping;
}

// ---- completed entries ----------------------------------------------------------------

function createDone() {
  const r = {};
  const el = h('div', { class: 'done' },
    h('p', { class: 'media_filename' }, (r.fname = h('span', { class: 'fname' }))),
    (r.sub = h('p', { class: 'sub' })),
    (r.error = h('p', { class: 'error', hidden: true })),
    h('hbox', { class: 'media_hbox' },
      h('hbox', { flex: '1', style: 'min-width:0' },
        (r.origin = h('button', { class: 'origin tip-up-right', tooltip: 'Open source tab' }, (r.fav = h('div', { class: 'favicon' })), (r.host = h('span', {})))),
      ),
      (r.tools = h('div', { class: 'tools' },
        (r.retry = h('button', { tooltip: 'Retry download', class: 'tip-up' }, icon('retry'))),
        (r.copy = h('button', { tooltip: 'Copy error details', class: 'tip-up' }, icon('copy'))),
        (r.rm = h('button', { tooltip: 'Delete file (to Recycle Bin)', class: 'tip-up' }, icon('trash'))),
        (r.notPlaying = h('button', { tooltip: 'Video not playing? Convert to a compatible MP4', class: 'tip-up-left' }, icon('not_playing'))),
        (r.dismiss = h('button', { tooltip: 'Remove from list', class: 'tip-up-left' }, icon('close'))),
      )),
      (r.combo = h('div', { class: 'combo green' },
        (r.play = h('button', { class: 'tip-up-left', tooltip: 'Play' }, icon('play'), h('span', {}, 'Play'))),
        (r.dir = h('button', { class: 'tip-up-left', tooltip: 'Show in folder' }, icon('folder'))),
      )),
    ),
  );
  el._refs = r;
  const id = () => el._c.id;
  r.origin.addEventListener('click', () => send('open_tab', { url: el._c.page_url }));
  r.retry.addEventListener('click', () => call('retry', { completed_id: id() }).catch((e) => toast(e.message)));
  r.copy.addEventListener('click', () => {
    const n = S.notifications.find((x) => x.retry_id === id());
    copyText(n?.details || `${el._c.error}\n${el._c.log_tail || ''}`);
  });
  r.rm.addEventListener('click', () => {
    if (confirm(`Move "${el._c.filename}" to the Recycle Bin?`)) call('completed', { completed_id: id(), what: 'rm_file' }).catch((e) => toast(e.message));
  });
  r.notPlaying.addEventListener('click', () => {
    if (confirm('Re-encode this file to H.264/AAC MP4 so it plays everywhere? This can take a while.')) send('reencode', { completed_id: id() });
  });
  r.dismiss.addEventListener('click', () => send('completed', { completed_id: id(), what: 'dismiss' }));
  r.play.addEventListener('click', () => call('completed', { completed_id: id(), what: 'play' }).catch((e) => toast(e.message)));
  r.dir.addEventListener('click', () => call('completed', { completed_id: id(), what: 'reveal' }).catch((e) => toast(e.message)));
  r.fname.addEventListener('click', () => {
    if (el._c.status !== 'failed' && el._c.path) call('completed', { completed_id: id(), what: 'play' }).catch((e) => toast(e.message));
  });
  return el;
}

function folderName(dir) {
  return (dir || '').split(/[\\/]/).filter(Boolean).pop() || dir || '';
}

function updateDone(el, c) {
  el._c = c;
  const r = el._refs;
  const failed = c.status === 'failed';
  el.classList.toggle('failed', failed);
  r.fname.textContent = c.filename ? (c.filename.includes('.') || !c.ext ? c.filename : `${c.filename}.${c.ext}`) : c.title || 'download';
  r.sub.textContent = failed ? '' : [formatBytes(c.size), c.quality_label, c.dir ? `in ${folderName(c.dir)}` : ''].filter(Boolean).join(' · ');
  r.sub.title = c.path || '';
  show(r.sub, !failed);
  const playable = !failed && !!c.path;
  r.fname.classList.toggle('playable', playable);
  r.fname.title = playable ? `Play ${c.path}` : '';
  r.error.textContent = failed ? c.error || 'Download failed' : '';
  show(r.error, failed);
  const host = hostnameOf(c.page_url);
  show(r.origin, !!c.page_url);
  r.host.textContent = host;
  const fav = c.favicon_url || (c.page_url ? faviconUrl(c.page_url, 32) : '');
  r.fav.style.backgroundImage = fav ? `url("${fav.replace(/"/g, '%22')}")` : '';
  show(r.retry, failed || c.kind !== 'reencode');
  show(r.copy, failed);
  show(r.rm, !failed && !!c.path);
  show(r.notPlaying, !failed && !!c.path && c.kind !== 'reencode' && !/\.(mp3|m4a|ogg|opus|wav|flac)$/i.test(c.path));
  show(r.combo, !failed && !!c.path);
}

// ---- notifications ---------------------------------------------------------------------

function createNotification() {
  const r = {};
  const el = h('div', { class: 'card roundedbox notification' },
    h('hbox', { xalign: 'start' }, (r.title = h('p', { class: 'title' })), h('spacer', { flex: '1' }), (r.dismiss = h('button', { class: 'icon', 'aria-label': 'Dismiss notification' }, icon('close')))),
    (r.desc = h('p', { class: 'desc' })),
    (r.buttons = h('hbox', { class: 'buttons', pack: 'end', wrap: true },
      (r.origin = h('button', { class: 'origin', tooltip: 'Open source tab' }, (r.fav = h('div', { class: 'favicon' })), (r.host = h('span', {})))),
      h('spacer', { flex: '1' }),
      (r.copy = h('button', { tooltip: 'Copy the error details (to report a problem)', class: 'tip-up-left' }, 'Copy details')),
      (r.retry = h('button', { class: 'primary' }, icon('retry'), h('span', {}, 'Retry'))),
    )),
  );
  el._refs = r;
  r.dismiss.addEventListener('click', () => send('dismiss_notification', { id: el._n.id }));
  r.origin.addEventListener('click', () => send('open_tab', { url: el._n.origin_url }));
  r.copy.addEventListener('click', () => copyText(el._n.details || el._n.description));
  r.retry.addEventListener('click', () => {
    call('retry', { completed_id: el._n.retry_id }).catch((e) => toast(e.message));
    send('dismiss_notification', { id: el._n.id });
  });
  return el;
}

function updateNotification(el, n) {
  el._n = n;
  const r = el._refs;
  el.classList.remove('error', 'warning', 'info');
  el.classList.add(n.level || 'info');
  r.title.textContent = n.title || '';
  r.desc.textContent = n.description || '';
  show(r.origin, !!n.origin_url);
  r.host.textContent = hostnameOf(n.origin_url || '');
  const fav = n.favicon_url || (n.origin_url ? faviconUrl(n.origin_url, 32) : '');
  r.fav.style.backgroundImage = fav ? `url("${fav.replace(/"/g, '%22')}")` : '';
  show(r.copy, !!n.details);
  show(r.retry, !!n.retry_id && S.completed.some((c) => c.id === n.retry_id));
  show(r.buttons, !!(n.origin_url || n.details || n.retry_id));
}

// ---- main render ------------------------------------------------------------------------

function render() {
  if (!S) return;
  applyAppearance(settings);
  if (!R.viewMain.hidden) renderMain();
  if (R.viewSettings && !R.viewSettings.hidden) renderSettings();
}

function isRestrictedUrl(url) {
  return !url || /^(chrome|brave|edge|about|chrome-extension|devtools|view-source):/i.test(url) || /chromewebstore\.google\.com|chrome\.google\.com\/webstore/i.test(url);
}

function renderMain() {
  show(R.tos, !settings.agreed_tos);
  const helper = S.helper || {};
  show(R.helperBanner, helper.status === 'missing');
  R.helperDot.className = `helper-dot ${helper.status || ''}`;
  R.helperDotWrap.setAttribute('tooltip', helper.status === 'connected' ? `Local helper connected (yt-dlp ${helper.info?.ytdlp_version || '?'})` : helper.status === 'missing' ? 'Local helper not installed' : helper.status === 'error' ? `Local helper error: ${helper.message}` : 'Local helper idle (starts when needed)');

  // Notifications
  syncList(R.notifications, S.notifications, (n) => n.id, createNotification, updateNotification);
  show(R.rmAllBox, S.notifications.length > 1);

  // Jobs first, then detected media (media with a running job show as the job card).
  const jobs = S.jobs;
  const busy = new Set(jobs.filter((j) => j.tab_id === S.tab.id).map((j) => j.media_hash));
  const items = [
    ...jobs.map((j) => ({ kind: 'job', key: `job_${j.job_id}`, data: j })),
    ...S.media.filter((m) => !busy.has(m.hash)).map((m) => ({ kind: 'media', key: `media_${m.hash}`, data: m })),
  ];
  syncList(
    R.media,
    items,
    (it) => it.key,
    (it) => (it.kind === 'job' ? createJobCard() : createMediaCard()),
    (el, it) => (it.kind === 'job' ? updateJobCard(el, it.data) : updateMediaCard(el, it.data)),
  );

  const nothing = items.length === 0;
  const probe = S.tab.probe;
  show(R.loading, nothing);
  show(R.probing, !nothing && probe?.status === 'running');
  if (nothing) {
    R.loadingSub.className = 'sub';
    show(R.probeRetry, probe?.status === 'error' && !isRestrictedUrl(S.tab.url));
    if (isRestrictedUrl(S.tab.url)) {
      R.loadingText.textContent = 'Nothing to detect on this page.';
      R.loadingSub.textContent = 'Browser pages and the extension store can’t be scanned.';
    } else if (probe?.status === 'running') {
      R.loadingText.textContent = 'Analysing page with yt-dlp…';
      R.loadingSub.textContent = '';
    } else {
      R.loadingText.textContent = 'Waiting for media…';
      if (probe?.status === 'error') {
        R.loadingSub.textContent = `yt-dlp: ${probe.error}`;
        R.loadingSub.classList.add('error');
      } else {
        R.loadingSub.textContent = 'Play the video to detect it.';
      }
    }
  }
  show(R.nomedia, showNomedia);

  const completed = settings.show_transient_history ? S.completed : [];
  syncList(R.downloadedContainer, completed, (c) => c.id, createDone, updateDone);
  show(R.downloaded, completed.length > 0);
  const hasDone = S.completed.some((c) => c.status === 'finished');
  R.btnHistory.classList.toggle('has_downloaded', hasDone);
  R.btnDir.classList.toggle('has_downloaded', hasDone);
}

// ---- settings view -------------------------------------------------------------------------

const LANGS = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian', ja: 'Japanese',
  ko: 'Korean', zh: 'Chinese', ar: 'Arabic', hi: 'Hindi', tr: 'Turkish', pl: 'Polish', nl: 'Dutch', sv: 'Swedish', no: 'Norwegian',
  da: 'Danish', fi: 'Finnish', cs: 'Czech', el: 'Greek', he: 'Hebrew', hu: 'Hungarian', id: 'Indonesian', ms: 'Malay', th: 'Thai',
  vi: 'Vietnamese', uk: 'Ukrainian', ro: 'Romanian', bg: 'Bulgarian', hr: 'Croatian', sr: 'Serbian', sk: 'Slovak', fa: 'Persian',
  bn: 'Bengali', ta: 'Tamil', te: 'Telugu', ur: 'Urdu', fil: 'Filipino', ca: 'Catalan',
};

const updaters = [];

function bindCheckbox(key, label) {
  const input = h('input', { type: 'checkbox' });
  input.addEventListener('change', () => setSettings({ [key]: input.checked }));
  updaters.push(() => (input.checked = !!settings[key]));
  return h('label', {}, input, h('span', {}, label));
}

function bindNumber(key, label, min, max) {
  const input = h('input', { type: 'number', min: String(min), max: String(max) });
  input.addEventListener('change', () => {
    let n = parseInt(input.value, 10);
    if (!isFinite(n)) n = DEFAULT_SETTINGS[key];
    n = Math.max(min, Math.min(max, n));
    input.value = String(n);
    setSettings({ [key]: n });
  });
  updaters.push(() => {
    if (document.activeElement !== input) input.value = String(settings[key] ?? '');
  });
  return h('label', {}, input, h('span', {}, label));
}

let radioGroupId = 0;
function bindRadios(key, options) {
  const name = `r${radioGroupId++}`;
  const inputs = [];
  const labels = options.map(([value, label]) => {
    const input = h('input', { type: 'radio', name });
    input.addEventListener('change', () => {
      if (input.checked) setSettings({ [key]: value });
    });
    inputs.push([input, value]);
    return h('label', {}, input, h('span', {}, label));
  });
  updaters.push(() => {
    for (const [input, value] of inputs) input.checked = settings[key] === value;
  });
  return labels;
}

function langPreference(key) {
  const list = h('select', { size: '5' });
  const add = h('select', {}, ...Object.entries(LANGS).map(([code, name]) => h('option', { value: code }, `${name} (${code})`)));
  const save = (arr) => setSettings({ [key]: arr });
  const selected = () => list.value;
  const move = (delta) => {
    const arr = [...(settings[key] || [])];
    const i = arr.indexOf(selected());
    const j = i + delta;
    if (i < 0 || j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    save(arr).then(() => (list.value = arr[j]));
  };
  updaters.push(() => {
    const arr = settings[key] || [];
    const sig = arr.join(',');
    if (list.dataset.sig === sig) return;
    list.dataset.sig = sig;
    const keep = list.value;
    list.replaceChildren(...arr.map((code) => h('option', { value: code }, `${LANGS[code] || code} (${code})`)));
    if (arr.includes(keep)) list.value = keep;
  });
  return h('div', { class: 'lang-pref' },
    h('div', { class: 'row' },
      list,
      h('div', { class: 'controls' },
        h('button', { onclick: () => move(-1) }, 'Move up'),
        h('button', { onclick: () => move(1) }, 'Move down'),
        h('button', { onclick: () => save((settings[key] || []).filter((c) => c !== selected())) }, 'Remove'),
      ),
    ),
    h('div', { class: 'row' },
      add,
      h('button', { onclick: () => { const arr = settings[key] || []; if (!arr.includes(add.value)) save([...arr, add.value]); } }, 'Add language'),
    ),
  );
}

function card(title, ...children) {
  return h('div', { class: 'card roundedbox' }, h('h2', {}, title), ...children);
}

function buildSettings() {
  const R2 = {};
  R2.helperStatus = h('span', { class: 'status' }, h('span', { class: 'dot' }), (R2.helperStatusText = h('span', {})));
  R2.helperTable = h('table', { class: 'kv' });
  R2.helperHint = h('p', { class: 'muted' });
  R2.helperOutput = h('pre', { class: 'output', hidden: true });
  R2.dirPath = h('span', { class: 'path' });
  R2.subdir = h('input', { type: 'text', placeholder: 'MyVideos/', autocomplete: 'off', spellcheck: 'false' });
  R2.subdirWarn = h('span', { class: 'warning-left', hidden: true }, 'That subfolder name isn’t valid (no .. or : * ? " < > |).');
  R2.subdir.addEventListener('change', () => {
    const v = R2.subdir.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const bad = /(^|\/)\.\.(\/|$)|[:*?"<>|]/.test(v);
    show(R2.subdirWarn, bad);
    if (!bad) setSettings({ download_subdir: v });
  });
  updaters.push(() => {
    if (document.activeElement !== R2.subdir) R2.subdir.value = settings.download_subdir || '';
  });
  R2.incognitoWarn = h('div', { class: 'group warning-left', hidden: true },
    h('p', {}, 'VideoHelper is not enabled in Private/Incognito windows. You can turn that option on in the extension settings (not required).'),
    h('button', { onclick: () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }) }, 'Change private browsing setting'),
  );

  const helperBtns = h('div', { class: 'row' },
    h('button', { onclick: async (e) => { e.target.disabled = true; try { const s = await call('helper_check'); toast(s?.status === 'connected' ? 'Helper connected' : 'Helper not found'); } catch (err) { toast(err.message); } e.target.disabled = false; } }, 'Check again'),
    (R2.updateBtn = h('button', { onclick: updateYtdlp }, 'Update yt-dlp')),
    h('button', {
      tooltip: 'The log lists commands and errors only (no web addresses or file names)',
      class: 'tip-up',
      onclick: (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        call('clear_log').then(() => toast('Helper log cleared')).catch((err) => toast(err.message)).finally(() => (btn.disabled = false));
      },
    }, 'Clear helper log'),
    h('button', { onclick: () => openPage('ui/help.html#helper') }, 'Install instructions'),
  );

  async function updateYtdlp() {
    R2.updateBtn.disabled = true;
    R2.updateBtn.textContent = 'Updating…';
    try {
      const res = await call('update_ytdlp');
      R2.helperOutput.textContent = res?.output || '';
      show(R2.helperOutput, !!res?.output);
      toast(`yt-dlp ${res?.version || 'updated'}`);
    } catch (e) {
      R2.helperOutput.textContent = e.message;
      show(R2.helperOutput, true);
    }
    R2.updateBtn.disabled = false;
    R2.updateBtn.textContent = 'Update yt-dlp';
  }

  const scroll = h('vbox', { id: 'settings-scroll' },
    card('Version',
      h('p', {}, 'VideoHelper: ', h('b', {}, VERSION)),
      h('p', { class: 'muted' }, 'Videos are detected in the browser. Downloading, merging and converting happen locally on this PC with yt-dlp and ffmpeg. Nothing is sent to a VideoHelper server.'),
    ),
    card('Local helper', h('div', { class: 'group' }, R2.helperStatus, R2.helperTable, R2.helperHint, helperBtns, R2.helperOutput)),
    card('Downloads',
      h('div', { class: 'group' },
        bindMkvCheckbox(),
        bindCheckbox('show_desktop_notifications', 'Show a desktop notification when a download finishes or fails'),
        bindNumber('max_concurrent_downloads', 'Downloads at the same time', 1, 16),
        h('h3', {}, 'Download speed'),
        bindNumber('connections_per_download', 'Connections per download', 1, 16),
        bindCheckbox('use_aria2c', 'Use aria2c: download each file in chunks over several connections'),
        (R2.ariaHint = h('p', { class: 'muted', hidden: true })),
        h('h3', {}, 'Preferred video quality'),
        ...bindRadios('preferred_quality', [[null, 'Highest (slow download, high resolution)'], [1080, '1080p (good default)'], [720, '720p (fast download, low resolution)'], [480, '480p (faster download, lower resolution)']]),
        h('h3', {}, 'Audio downloads'),
        ...bindRadios('audio_format', [['mp3', 'MP3 (plays everywhere)'], ['m4a', 'M4A (original AAC audio, no re-encoding when possible)']]),
        h('h3', {}, 'Download folder'),
        h('p', {}, 'Videos are saved in this folder on your PC. You can also specify a subfolder. Website-specific folders can be set with Smartnaming.'),
        h('div', { class: 'row' }, R2.dirPath),
        h('div', { class: 'row' },
          h('button', { onclick: () => call('choose_folder').then((r) => r?.path && toast('Folder saved')).catch((e) => toast(e.message)) }, icon('folder'), h('span', {}, 'Choose folder…')),
          h('button', { onclick: () => call('show_dir').catch((e) => toast(e.message)) }, 'Open'),
          (R2.resetDir = h('button', { onclick: () => setSettings({ download_dir: '' }) }, 'Use my Downloads folder')),
        ),
        h('label', {}, h('span', {}, 'Subfolder:'), R2.subdir),
        R2.subdirWarn,
        h('button', { onclick: () => openPage('ui/smartnaming.html') }, 'Smartnaming'),
      ),
    ),
    card('YouTube & supported sites',
      h('div', { class: 'group' },
        bindCheckbox('auto_probe_sites', 'Automatically analyse pages of supported sites (YouTube, Vimeo, X, TikTok, Instagram…) with yt-dlp'),
        bindCheckbox('youtube_throttle', 'Throttle YouTube (slower downloads, but less likely to be blocked)'),
      ),
    ),
    card('Languages',
      h('div', { class: 'group' },
        h('h3', {}, 'Preferred audio tracks'),
        bindCheckbox('prefer_original_audio', 'Prefer original audio'),
        langPreference('audio_languages'),
        h('h3', {}, 'Preferred subtitle languages'),
        langPreference('subtitle_languages'),
        h('p', { class: 'muted' }, 'Subtitles in these languages are downloaded and embedded into the video when available.'),
      ),
    ),
    card('Private browsing',
      h('div', { class: 'group' }, R2.incognitoWarn, bindCheckbox('show_desktop_notifications_private', 'Show notification for private downloads')),
    ),
    card('History',
      h('div', { class: 'group' },
        bindCheckbox('show_transient_history', 'Show complete downloads in panel'),
        bindCheckbox('history_enabled', 'Enable History (stays on this PC)'),
        bindNumber('history_days', 'Forget download history after X days', 1, 3650),
        h('button', { onclick: () => openPage('ui/history.html') }, 'Open history'),
      ),
    ),
    card('Appearance',
      h('div', { class: 'group' },
        h('h3', {}, 'Media preview'),
        ...bindRadios('preview_mode', [['none', 'Disabled'], ['video', 'Short video preview'], ['image', 'Image']]),
        h('h3', {}, 'Theme'),
        ...bindRadios('ui_theme', [['system', 'Same as system'], ['dark', 'Dark'], ['light', 'Light']]),
        h('h3', {}, 'Window size'),
        ...bindRadios('popup_size', [['small', 'Small'], ['medium', 'Medium'], ['big', 'Big']]),
        h('h3', {}, 'Text size'),
        ...bindRadios('font_size', [['default', 'Default'], ['large', 'Large'], ['verylarge', 'Very large']]),
        h('h3', {}, 'Panel position'),
        ...bindRadios('dockmode', [['popup', 'Show in popup'], ['sidebar', 'Show in sidebar']]),
      ),
    ),
    card('Behavior',
      h('div', { class: 'group' },
        bindCheckbox('use_context_menu', 'Access commands from right-click in page'),
        h('h3', {}, 'Media sorting strategy'),
        ...bindRadios('media_order', [['smart', 'Smart (recommended)'], ['newest', 'Newest first'], ['oldest', 'Oldest first']]),
        bindNumber('min_file_size_kb', 'Ignore media files smaller than (KB)', 0, 100000),
        h('h3', {}, 'Keyboard shortcuts'),
        h('p', {}, 'Alt+Up opens the panel. Alt+Down runs the default action on the main video of the page.'),
        h('button', { onclick: () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }) }, 'Change shortcuts'),
      ),
    ),
    card('Controls',
      h('div', { class: 'group' },
        h('button', { onclick: () => send('restart') }, 'Restart extension'),
        h('button', { onclick: () => { if (confirm('Reset all settings to their defaults?')) call('reset_settings').then(() => toast('Settings reset')); } }, 'Reset settings'),
      ),
    ),
  );

  const toolbar = h('hbox', { id: 'settings-toolbar', wrap: true },
    h('button', { onclick: () => showSettings(false) }, icon('back'), h('span', {}, 'Back')),
    h('spacer', { flex: '1' }),
    h('button', { onclick: copyInfo }, h('span', {}, 'Copy information to clipboard'), icon('copy')),
  );
  R.viewSettings = h('vbox', { id: 'view_settings', hidden: true }, toolbar, scroll);
  R.settings = R2;
  document.body.append(R.viewSettings);
  chrome.extension.isAllowedIncognitoAccess().then((ok) => show(R2.incognitoWarn, !ok));
}

// "Download as MKV" is a checkbox over the preferred_av_muxer enum.
function bindMkvCheckbox() {
  const input = h('input', { type: 'checkbox' });
  input.addEventListener('change', () => setSettings({ preferred_av_muxer: input.checked ? 'mkv' : 'mp4' }));
  updaters.push(() => (input.checked = settings.preferred_av_muxer === 'mkv'));
  return h('label', {}, input, h('span', {}, 'Download as MKV when possible'));
}

function renderSettings() {
  const R2 = R.settings;
  const helper = S.helper || {};
  const st = helper.status || 'unknown';
  R2.helperStatus.className = `status ${st}`;
  R2.helperStatusText.textContent = st === 'connected' ? 'Connected' : st === 'missing' ? 'Not installed' : st === 'error' ? 'Error' : st === 'connecting' ? 'Connecting…' : 'Idle';
  const info = helper.info || {};
  const rows = st === 'connected' || helper.info
    ? [['Helper', info.host_version], ['yt-dlp', info.ytdlp_version], ['ffmpeg', info.ffmpeg_version], ['aria2c', info.aria2c_version], ['Python', info.python], ['JS runtime', info.js_runtime], ['Default folder', info.default_download_dir]]
    : [];
  R2.helperTable.replaceChildren(...rows.filter(([, v]) => v).map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', {}, String(v)))));
  R2.helperHint.textContent = st === 'missing'
    ? 'Run helper\\install.bat (in the VideoHelper folder next to the extension folder), then click "Check again".'
    : st === 'error' ? helper.message || '' : '';
  show(R2.helperHint, !!R2.helperHint.textContent);
  R2.ariaHint.textContent = !helper.info
    ? ''
    : info.aria2c_version
      ? `aria2c ${info.aria2c_version} is installed. Streams (HLS/DASH) also download this many pieces at once.`
      : 'aria2c isn’t installed, so single files use one connection. To install it, run “winget install aria2.aria2”, then click Check again. Streams (HLS/DASH) still download several pieces at once.';
  show(R2.ariaHint, !!R2.ariaHint.textContent);
  R2.dirPath.textContent = settings.download_dir || info.default_download_dir || 'Your Downloads folder';
  show(R2.resetDir, !!settings.download_dir);
  for (const fn of updaters) fn();
}

function showSettings(visible) {
  if (!R.viewSettings) buildSettings();
  show(R.viewSettings, visible);
  show(R.viewMain, !visible);
  render();
}

async function copyInfo() {
  const info = {
    version: VERSION,
    dock: DOCK,
    userAgent: navigator.userAgent,
    helper: S?.helper,
    settings: { ...settings, default_action_per_hostname: Object.keys(settings.default_action_per_hostname || {}).length },
  };
  copyText(JSON.stringify(info, null, 2));
}

// ---- startup ------------------------------------------------------------------------------------

async function main() {
  document.body.append(h('div', { id: 'toast', hidden: true }));
  buildMain();
  try {
    const win = await chrome.windows.getCurrent();
    windowId = win.id;
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    tabId = tab?.id ?? null;
  } catch {}
  // panel.html?tab=<id> shows another tab's media (used for testing the panel in a normal tab).
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  if (forced) tabId = forced;
  connect();
  // Esc leaves Settings (an edit in progress handles its own Esc first).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !R.viewSettings || R.viewSettings.hidden) return;
    e.preventDefault();
    showSettings(false);
  });
  if (DOCK === 'sidebar') {
    chrome.tabs.onActivated.addListener((info) => {
      if (info.windowId !== windowId) return;
      tabId = info.tabId;
      showNomedia = false;
      send('set_tab', { tab_id: tabId });
    });
  }
}

main();
