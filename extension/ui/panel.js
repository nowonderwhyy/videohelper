// VideoHelper panel (popup and sidebar share this script).
import { ICONS } from './icons.js';
import { applyAppearance, setSettings, VERSION, DEFAULT_SETTINGS } from '../lib/settings.js';
import { formatBytes, formatSpeed, formatBitrate, formatDuration, formatEta, hostnameOf, baseDomain, faviconUrl, qualityClass, parseTime, mediaUrl, canFindQualities, isRestrictedUrl, outputExtension, defaultMediaAction } from '../lib/util.js';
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
  el.classList.remove('leaving');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('leaving'); // fade out, then hide
    toastTimer = setTimeout(() => (el.hidden = true), 150);
  }, 2200);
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
  download_gif: { icon: 'download', label: 'Save GIF' },
  download_as: { icon: 'download_as', label: 'Download As…' },
  download_audio: { icon: 'audio', label: 'Audio' },
  copy: { icon: 'copy', label: 'Copy URL' },
};

function actionFor(m) {
  return defaultMediaAction(m, settings);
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

function selectedVariant(m) {
  const variant = m.selected || 0;
  return { variant, variant_url: m.type === 'http' ? m.variants[variant]?.url : undefined };
}

function discordResult(status) {
  const labels = {
    sent: 'Sent to Discord', sending: 'Already sending to Discord…',
    upload_failed: 'GIF saved locally. Check the Discord error in VideoHelper.',
    paused: 'Paused. Send from Complete after resuming.',
    interrupted: 'Interrupted. Send from Complete after resuming.',
    cancelled: 'Cancelled', failed: 'Couldn’t save the GIF',
  };
  if (labels[status]) toast(labels[status]);
}

async function doAction(m, action, filename, button) {
  if (action === 'copy') return copyText(mediaUrl(m));
  if (action === 'save_and_send' && !confirm('Save this GIF and send it to your configured Discord channel?')) return;
  if (button) button.disabled = true; // no second job from a double click
  if (action === 'download_as') toast('Choose where to save the file…');
  try {
    const res = await call('action', { media_hash: m.hash, action, ...selectedVariant(m), filename });
    if (action === 'save_and_send') discordResult(res);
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
    h('button', { id: 'rm_notifications_all', class: 'ghost small', onclick: () => send('dismiss_all_notifications') }, 'Dismiss all'));
  R.notifications = h('vbox', { id: 'notifications' });
  R.media = h('vbox', { id: 'media' });
  R.loadingText = h('p', {});
  R.loadingSub = h('p', { class: 'sub' });
  R.probeRetry = h('button', { hidden: true, onclick: () => send('scan_page') }, icon('retry'), h('span', {}, 'Retry yt-dlp'));
  R.emptyActions = h('hbox', { pack: 'center', wrap: true }, R.probeRetry);
  R.loading = h('vbox', { id: 'loading', xalign: 'center' }, h('img', { src: '../icons/logo-128.png', alt: '' }), R.loadingText, R.loadingSub, R.emptyActions);
  // Shown under the list when yt-dlp is still analysing a page that already has media listed.
  R.probingSpin = h('span', { class: 'spinner' });
  R.probingText = h('span', {}, 'Analysing page with yt-dlp…');
  R.probingRetry = h('button', { class: 'link', hidden: true, onclick: () => send('scan_page') }, 'Try again');
  R.probing = h('hbox', { id: 'probing', hidden: true, role: 'status' }, R.probingSpin, R.probingText, R.probingRetry);
  // Above the list: pick several videos, or add one from a link.
  R.pickAll = h('input', { type: 'checkbox', onchange: () => pickAll(R.pickAll.checked) });
  R.pickAllBox = h('label', { class: 'pick-all' }, R.pickAll, h('span', {}, 'Select all'));
  R.batchText = h('span', {});
  R.batchBtn = h('button', { class: 'primary', hidden: true, onclick: downloadPicked }, icon('download'), R.batchText);
  R.linkBtn = h('button', { class: 'link-open tip-left', tooltip: 'Download a video or a playlist from its link', 'aria-expanded': 'false', onclick: () => (linkOpen ? closeLink() : openLink()) }, icon('link'), h('span', {}, 'Paste a link'));
  R.scanLabel = h('span', {}, 'Scan page');
  R.scanBtn = h('button', { class: 'link-open scan-page', tooltip: 'Find videos and available qualities without starting playback', onclick: () => discover() }, icon('scan'), R.scanLabel);
  R.qualities = h('button', { class: 'link-open find-qualities', 'aria-label': 'Find qualities', tooltip: 'Check the player, then scan the page with yt-dlp if needed', onclick: findQualities }, icon('sliders'), h('span', {}, 'Find qualities'));
  R.listTools = h('hbox', { id: 'list_tools', hidden: true }, R.pickAllBox, R.batchBtn, R.scanBtn, R.qualities, R.linkBtn);
  R.scanStatus = h('p', { id: 'scan_status', role: 'status' });
  R.scanTools = buildScanTools();
  R.scanSummary = h('span', { class: 'link-count' });
  R.scanRows = h('div', { class: 'rows' });
  R.scanAll = h('button', {
    id: 'scan_all', class: 'small primary', 'aria-describedby': 'scan_all_note scan_note',
    onclick: () => discover('discover_all'),
  }, icon('scan'), 'Scan all');
  R.scanLinks = h('details', { id: 'scan_links' },
    h('summary', {}, R.scanSummary,
      h('span', { id: 'scan_all_note' }, 'Scan all checks only the listed links, one at a time, using your scan options. Nothing downloads.')),
    R.scanRows,
  );
  // Keep the button outside the disclosure so it works without opening the list.
  R.scanCard = h('div', { id: 'scan_card', class: 'card roundedbox', hidden: true }, R.scanAll, R.scanLinks);
  R.scanBatchText = h('p', { role: 'status' });
  R.scanProgress = h('progress', { 'aria-label': 'Links checked' });
  R.stopScan = h('button', { class: 'danger tip-up-left', tooltip: 'Stop scanning links', onclick: stopScanAll }, icon('stop'), 'Stop');
  R.scanBatch = h('hbox', { id: 'scan_batch', xalign: 'center', hidden: true },
    h('vbox', { flex: '1' }, R.scanBatchText, R.scanProgress), R.stopScan,
  );
  R.linkInput = h('input', { type: 'text', inputmode: 'url', placeholder: 'Paste a video or playlist link', 'aria-label': 'Video or playlist link', spellcheck: 'false', autocomplete: 'off' });
  R.linkAdd = h('button', { type: 'submit', class: 'primary' }, 'Add');
  R.linkSpin = h('span', { class: 'spinner' });
  R.linkStatusText = h('span', {});
  R.linkStatus = h('p', { class: 'link-status', hidden: true, role: 'status' }, R.linkSpin, R.linkStatusText);
  R.linkForm = h('form', { id: 'link_form', class: 'card roundedbox', hidden: true, novalidate: true },
    h('hbox', { class: 'row' },
      icon('link'),
      R.linkInput,
      R.linkAdd,
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Close', onclick: closeLink }, icon('close')),
    ),
    R.linkStatus,
  );
  R.linkForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitLink();
  });
  R.linkInput.addEventListener('input', () => {
    clearLinkError();
    render();
  });
  R.linkInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && R.linkInput.value) {
      e.preventDefault();
      R.linkInput.value = '';
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeLink();
    }
  });
  // A pasted link is analysed right away.
  R.linkInput.addEventListener('paste', () => setTimeout(() => looksLikeLink(R.linkInput.value) && submitLink(), 0));
  R.nomedia = h('vbox', { id: 'nomedia', class: 'card roundedbox', hidden: true },
    h('hbox', { xalign: 'start' },
      h('p', { class: 'title' }, 'Can’t see the media you’re looking for?'),
      h('spacer', { flex: '1' }),
      h('button', { class: 'icon', 'aria-label': 'Close', onclick: () => { showNomedia = false; render(); } }, icon('close')),
    ),
    R.nomediaDesc = h('p', { class: 'desc' }),
    R.nomediaActions = h('hbox', { pack: 'end', wrap: true },
      R.forceReload = h('button', { tooltip: 'Reload the page without cache', class: 'tip-up', onclick: () => send('force_reload') }, 'Force detection'),
      R.helperScan = h('button', { class: 'primary tip-up-left', tooltip: 'Ask the local helper (yt-dlp) to find videos on this page', onclick: () => { send('scan_page'); showNomedia = false; render(); } }, icon('scan'), h('span', {}, 'Scan page with yt-dlp')),
    ),
  );
  R.downloadedContainer = h('vbox', { id: 'downloaded_container', class: 'roundedbox' });
  R.doneCount = h('span', { class: 'count' });
  R.downloaded = h('vbox', { id: 'downloaded', hidden: true },
    h('hbox', { class: 'heading' },
      h('h2', { class: 'title' }, 'Complete'),
      R.doneCount,
      h('spacer', { flex: '1' }),
      h('button', { class: 'link small tip-left', tooltip: 'Remove finished downloads from this list. Files stay on disk.', onclick: () => send('clear_completed') }, 'Hide'),
      h('button', { class: 'link small tip-left', tooltip: 'Open the download history', onclick: () => openPage('ui/history.html') }, 'Show all'),
    ),
    R.downloadedContainer,
  );
  R.boxMain = h('vbox', { id: 'box_main' }, R.tos, R.helperBanner, R.rmAllBox, R.notifications, R.listTools, R.linkForm, R.scanStatus, R.scanTools, R.scanCard, R.media, R.probing, R.loading, h('spacer', { flex: '1' }), R.nomedia, R.downloaded);

  R.helperDot = h('span', { class: 'helper-dot' });
  R.btnHistory = h('button', { tooltip: 'Show download history', class: 'tip-up-left', onclick: () => openPage('ui/history.html') }, icon('history'));
  R.btnDir = h('button', { tooltip: 'Show download folder', class: 'tip-up-left', onclick: () => call('show_dir').catch((e) => toast(e.message)) }, icon('folder'));
  R.btnPopup = h('button', { tooltip: 'Show in popup', class: 'tip-up-left', onclick: showInPopup }, icon('popup'));
  R.btnSidebar = h('button', { tooltip: 'Show in sidebar', class: 'tip-up-left', onclick: showInSidebar }, icon('sidebar'));
  R.toolbar = h('hbox', { id: 'toolbar' },
    h('button', { tooltip: 'Settings', class: 'tip-up-right', onclick: () => showSettings(true) }, icon('settings')),
    R.helperDotWrap = h('span', { tooltip: 'Local helper', class: 'helper tip-up-right' }, R.helperDot),
    h('spacer', { flex: '1' }),
    h('button', { class: 'text tip-up-left', tooltip: 'Click here if you can’t find your video', onclick: () => { showNomedia = !showNomedia; render(); } }, 'No video?'),
    h('span', { class: 'sep', 'aria-hidden': 'true' }),
    R.btnHistory,
    R.btnDir,
    h('button', { tooltip: 'Clear completed downloads', class: 'tip-up-left', onclick: () => send('clear_completed') }, icon('trash')),
    h('button', { tooltip: 'Help', class: 'tip-up-left', onclick: () => openPage('ui/help.html') }, icon('help')),
    R.btnPopup,
    R.btnSidebar,
  );
  R.viewMain = h('vbox', { id: 'view_main' }, R.boxMain, R.scanBatch, R.toolbar);
  document.body.append(R.viewMain);
  show(R.btnPopup, DOCK === 'sidebar');
  show(R.btnSidebar, DOCK === 'popup');
}

let showNomedia = false;

// Deep scan, Scan all and individual links share the same options.
function buildScanTools() {
  R.deepLabel = h('span', {}, 'Deep scan');
  R.deepScan = h('button', { class: 'small deep-scan', 'aria-describedby': 'scan_note', onclick: () => discover('deep_scan') }, icon('globe'), R.deepLabel);
  R.linkBrowser = h('input', { type: 'checkbox', onchange: () => saveScanChoice('browser_link_scan', R.linkBrowser.checked) });
  R.activePlayer = h('input', { type: 'checkbox', onchange: () => saveScanChoice('active_player_scan', R.activePlayer.checked) });
  R.tryQualities = h('input', {
    type: 'checkbox', 'aria-describedby': 'quality_scan_note',
    onchange: () => saveScanChoice('quality_option_scan', R.tryQualities.checked),
  });
  R.scanNote = h('p', { id: 'scan_note' });
  R.scanOptions = h('vbox', { id: 'scan_options', class: 'roundedbox', hidden: true },
    h('label', {}, R.linkBrowser, 'Allow a temporary muted tab'),
    h('label', {}, R.activePlayer, 'Try muted playback if needed'),
    h('label', {}, R.tryQualities, 'Try quality options'),
    h('p', { id: 'quality_scan_note' }, 'Some players only load a file after you select a resolution. Trying several can use more data. The site may remember the last selection even in a temporary tab.'),
    h('p', {}, 'Deep scan opens a copy of this page. Scan page never starts playback or changes quality.'),
  );
  R.scanReport = h('pre', { tabindex: '0' });
  R.scanDetails = h('vbox', { id: 'scan_details', class: 'roundedbox', hidden: true },
    R.scanReport,
    h('button', { class: 'small', onclick: () => copyText(R.scanReport.textContent) }, icon('copy'), 'Copy details'),
  );
  const toggle = (panel, label) => h('button', {
    class: 'small link', 'aria-controls': panel.id, 'aria-expanded': 'false',
    onclick: () => showScanPanel(panel.hidden ? panel : null),
  }, label, icon('chevron'));
  R.optionsBtn = toggle(R.scanOptions, 'Scan options');
  R.detailsBtn = toggle(R.scanDetails, 'Scan details');
  return h('vbox', { id: 'scan_tools', hidden: true },
    h('hbox', { class: 'scan-controls', xalign: 'center', wrap: true }, R.deepScan, R.optionsBtn, R.detailsBtn),
    R.scanNote, R.scanOptions, R.scanDetails,
  );
}

function showScanPanel(panel) {
  for (const [section, button] of [[R.scanOptions, R.optionsBtn], [R.scanDetails, R.detailsBtn]]) {
    show(section, section === panel);
    button.setAttribute('aria-expanded', String(section === panel));
  }
}

// Apply changes before the worker echoes the preferences. Serialize the writes
// because setSettings reads and replaces the complete settings object.
let scanChoices = null;
let scanWrite = Promise.resolve();
function saveScanChoice(key, value) {
  const choice = scanChoices = { patch: { ...scanChoices?.patch, [key]: value } };
  render();
  scanWrite = scanWrite.then(() => setSettings(choice.patch)).then(() => {
    choice.saved = true;
  }).catch(() => {
    if (choice === scanChoices) toast('Couldn’t save scan options. Some checks may be unavailable.');
  });
}

function renderScanTools(scan, busy, deep) {
  if (scanChoices?.saved && Object.entries(scanChoices.patch).every(([key, value]) => settings[key] === value)) scanChoices = null;
  const browser = scanChoices?.patch.browser_link_scan ?? (settings.browser_link_scan !== false);
  R.linkBrowser.checked = browser;
  R.linkBrowser.disabled = busy;
  R.activePlayer.checked = browser && (scanChoices?.patch.active_player_scan ?? (settings.active_player_scan !== false));
  R.activePlayer.disabled = busy || !browser;
  R.tryQualities.checked = R.activePlayer.checked && (scanChoices?.patch.quality_option_scan ?? (settings.quality_option_scan === true));
  R.tryQualities.disabled = busy || !R.activePlayer.checked;
  R.deepScan.disabled = busy || !browser;
  R.deepLabel.textContent = deep ? 'Scanning…' : 'Deep scan';
  const action = R.tryQualities.checked ? 'play video and switch resolutions' : R.activePlayer.checked ? 'play video' : 'load pages';
  R.scanNote.textContent = browser
    ? `Deep scan and link checks may ${action} in a temporary muted tab. Visits can use data, appear in history and count as views.`
    : 'Enable temporary tabs in Scan options to use Deep scan.';

  // Only display and copy the local diagnostic summary supplied for this scan.
  const report = scan?.diagnostics;
  const text = report ? [report.summary, ...report.lines].join('\n') : '';
  if (R.scanReport.textContent !== text) R.scanReport.textContent = text;
  show(R.detailsBtn, !!text);
  if (!text && !R.scanDetails.hidden) showScanPanel(null);
}

// Disable immediately while the background sends the first update. A reopened
// panel gets the full scan and any pending link checks from the tab itself.
let discoveryRequest = null;
let stopRequest = null;
let qualityRequest = null;
function onCurrentPage(request) {
  return !!request && request.id === S.tab.id && request.page === S.tab.url && tabId === S.tab.id;
}

async function discover(command = 'discover_page', url) {
  if (tabId !== S.tab.id || onCurrentPage(discoveryRequest)) return;
  const request = discoveryRequest = { id: S.tab.id, page: S.tab.url, command, url };
  const options = { browser: R.linkBrowser.checked, active: R.activePlayer.checked, qualities: R.tryQualities.checked };
  render();
  try {
    if (command !== 'discover_page') {
      // The worker verifies both saved and requested options before changing quality.
      await scanWrite;
      if (!onCurrentPage(request) || discoveryRequest !== request) return;
    }
    request.sent = true;
    const result = command === 'discover_page' ? await call('discover_page')
      : await call(command, url ? { url, ...options } : options);
    if (!onCurrentPage(request)) return;
    if (command === 'discover_all' && !result?.started) toast('Couldn’t start checking links. Try scanning the page again.');
    if (result?.players) toast('Embedded player found. Choose Check player to continue.');
    if (result?.media_hash) {
      R.scanLinks.open = false;
      revealKey = `media_${result.media_hash}`;
    }
  } catch (e) {
    if (onCurrentPage(request)) toast(e.message);
  } finally {
    if (request === discoveryRequest) discoveryRequest = null;
    render();
  }
}

async function stopScanAll() {
  if (tabId !== S.tab.id || onCurrentPage(stopRequest)) return;
  if (onCurrentPage(discoveryRequest) && discoveryRequest.command === 'discover_all' && !discoveryRequest.sent) {
    discoveryRequest = null; // Cancel a start still waiting for a preference write.
    render();
    return;
  }
  const request = stopRequest = { id: S.tab.id, page: S.tab.url };
  render();
  try {
    await call('stop_discover_all');
  } catch (e) {
    if (onCurrentPage(request)) toast(e.message);
  } finally {
    if (request === stopRequest) stopRequest = null;
    render();
  }
}

// A single link can produce several videos or a choice of embedded players.
// Report the outcome per link, independently of the number of download cards.
function scanBatchResult(batch) {
  const { status, completed, total, resolved, failed, offered } = batch;
  const reason = status === 'limited' ? 'Site rate limit (429). Stopped' : status === 'interrupted' ? 'Interrupted' : 'Stopped';
  const result = status === 'done' ? `Checked ${plural(completed, 'link')}` : `${reason} after ${completed} of ${plural(total, 'link')}`;
  const parts = [result, `${resolved} resolved`];
  if (failed) parts.push(`${failed} failed`);
  if (offered) parts.push(`${plural(offered, 'link')} with players to check separately`);
  return parts.join(' · ');
}

function renderScanBatch(batch, total) {
  const stopping = batch?.status === 'stopping' || onCurrentPage(stopRequest);
  const completed = batch?.completed || 0;
  const progress = stopping ? 'Stopping…' : `Checking ${Math.min(total, completed + 1)} of ${total}`;
  const text = `${progress} · ${plural(batch?.resolved || 0, 'link')} resolved`;
  if (R.scanBatchText.textContent !== text) R.scanBatchText.textContent = text;
  R.scanProgress.max = total;
  R.scanProgress.value = completed;
  R.stopScan.disabled = stopping;
}

function createScanLink() {
  const row = h('hbox', { class: 'scan-link', xalign: 'center' });
  row._name = h('span', { class: 'name', dir: 'auto' });
  row._host = h('span', { class: 'host' });
  row._error = h('span', { class: 'error', role: 'status' });
  row._check = h('button', { class: 'small', onclick: () => discover('discover_link', row.dataset.key) });
  row.append(h('vbox', { flex: '1' }, row._name, row._host, row._error), row._check);
  return row;
}

function renderDiscovery(links, nothing, selecting, restricted) {
  const scan = restricted ? null : S.tab.scan;
  const pending = onCurrentPage(discoveryRequest) ? discoveryRequest : null;
  const scanning = scan?.status === 'running' || pending?.command === 'discover_page' || pending?.command === 'deep_scan';
  const deep = scanning && (pending ? pending.command === 'deep_scan' : scan?.deep);
  const batch = scan?.batch;
  const runningBatch = batch?.status === 'running' || batch?.status === 'stopping';
  const scanningAll = runningBatch || pending?.command === 'discover_all';
  const runningLink = links.find(link => link.status === 'running');
  const checking = pending?.url || runningLink?.url;
  const busy = !!(scanning || checking || scanningAll) || onCurrentPage(qualityRequest);
  const probing = S.tab.probe?.status === 'running';

  // Give the empty panel one clear action. Once results arrive, keep that
  // same button above the list for rescanning after more videos load.
  const container = nothing ? R.emptyActions : R.listTools;
  if (R.scanBtn.parentNode !== container) container.insertBefore(R.scanBtn, nothing ? R.probeRetry : R.qualities);
  show(R.scanBtn, !restricted && !selecting);
  R.scanBtn.classList.toggle('primary', nothing);
  R.scanBtn.disabled = busy;
  R.scanLabel.textContent = scanning && !deep ? 'Scanning…' : 'Scan page';
  R.qualities.disabled = busy || probing;
  R.forceReload.disabled = busy;
  R.helperScan.disabled = restricted || busy || probing || S.helper?.status === 'missing';
  R.probeRetry.disabled = R.probingRetry.disabled = busy;

  let message = scan?.message || '';
  if (checking) message = runningLink?.progress || (scanningAll ? 'Checking video links…' : 'Checking the selected link…');
  else if (scanning && scan?.status !== 'running') message = deep ? 'Opening a temporary muted tab…' : 'Checking the page for videos…';
  else if (batch && !scanningAll) message = [message, scanBatchResult(batch)].filter(Boolean).join('\n');
  if (R.scanStatus.textContent !== message) R.scanStatus.textContent = message;
  R.scanStatus.classList.toggle('error', !scanning && scan?.status === 'error');
  if (nothing && R.scanStatus.parentNode !== R.loading) R.loading.insertBefore(R.scanStatus, R.emptyActions);
  if (!nothing && R.scanStatus.parentNode !== R.boxMain) R.boxMain.insertBefore(R.scanStatus, R.scanCard);
  if (nothing && R.scanTools.parentNode !== R.loading) R.loading.append(R.scanTools);
  if (!nothing && R.scanTools.parentNode !== R.boxMain) R.boxMain.insertBefore(R.scanTools, R.scanCard);
  show(R.scanTools, !restricted && (!selecting || links.length > 0));
  if (scanningAll && !R.scanOptions.hidden) showScanPanel(null);
  R.optionsBtn.disabled = scanningAll;
  renderScanTools(scan, busy, deep);

  show(R.scanBatch, scanningAll);
  if (scanningAll) renderScanBatch(runningBatch ? batch : null, runningBatch ? batch.total : links.length);
  show(R.scanCard, links.length > 0);
  if (!links.length) R.scanLinks.open = false;
  const linkDisabled = busy || scan?.status !== 'done' || (S.helper?.status === 'missing' && !R.linkBrowser.checked);
  R.scanAll.disabled = linkDisabled;
  R.scanSummary.textContent = `Video links (${links.length})`;
  syncList(R.scanRows, links, link => link.url, createScanLink, (row, link) => {
    const active = link.url === checking;
    row._name.textContent = link.title || link.url;
    row._name.title = link.url;
    row._host.textContent = active && link.progress ? link.progress : hostnameOf(link.url);
    row._check.setAttribute('aria-description', `${row._name.textContent} · ${row._host.textContent}`);
    const error = !active && link.status === 'error' ? link.error || 'Couldn’t check this link.' : '';
    if (row._error.textContent !== error) row._error.textContent = error;
    row._check.disabled = linkDisabled;
    row._check.textContent = active ? 'Checking…' : error ? 'Try again' : link.parent ? 'Check player' : 'Check qualities';
  });
  return scanning;
}

async function findQualities() {
  if (tabId !== S.tab.id || onCurrentPage(qualityRequest)) return;
  const request = qualityRequest = { id: S.tab.id, page: S.tab.url };
  render();
  try {
    const message = await call('find_qualities');
    if (message && onCurrentPage(request)) toast(message);
  } catch (e) {
    if (onCurrentPage(request)) toast(e.message);
  } finally {
    if (request === qualityRequest) qualityRequest = null;
    render();
  }
}

// Several at once (panel-only state: lost when the popup closes, which is fine).
const picked = new Set(); // hashes of the media cards ticked for "Download N selected"
let pickable = []; // hashes of the media cards that can be ticked
let pickMode = false; // checkboxes show when 2+ videos can be picked
const playlistUi = new Map(); // playlist hash -> { quality, skip: Set of video numbers, open }
let linkOpen = false;
let linkWaiting = false;
let linkError = '';
let linkAutoOpened = false;
let linkFollowed = false; // opened to show a link analysed while the popup was closed
let revealKey = null; // card to scroll to once it shows up (a link just added)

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
  if (m.gif) tags.push('GIF');
  else if (m.type === 'hls') tags.push(m.is_master ? 'hls' : 'm3u8');
  else if (m.type === 'dash') tags.push('mpd');
  else if (m.type === 'http') tags.push('http');
  else if (m.type === 'ytdlp') tags.push('fmt');
  const out = tags.map((t) => h('span', { class: 'tag' }, t));
  if (m.live) out.push(h('span', { class: 'tag live' }, 'live'));
  return out;
}

function createMediaCard() {
  const r = {};
  const thumb = thumbBlock(r);
  // Tick box over the thumbnail (the whole thumbnail toggles it) to download several at once.
  r.pick = h('input', { type: 'checkbox', 'aria-label': 'Select for download' });
  thumb.append((r.pickBox = h('label', { class: 'pick', hidden: true }, r.pick)));
  r.pick.addEventListener('change', () => {
    if (r.pick.checked) picked.add(el._media.hash);
    else picked.delete(el._media.hash);
    render();
  });
  const el = h('div', { class: 'media card roundedbox' },
    h('hbox', { class: 'hbox_top' },
      thumb,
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
    const m = el._media;
    m.selected = Number(r.select.value);
    m.size = m.variants[m.selected].size || null;
    updateMediaCard(el, m); // Download or Copy may follow before the next background broadcast.
    send('select_variant', { media_hash: m.hash, ...selectedVariant(m) });
  });
  r.mainBtn.addEventListener('click', () => {
    const m = el._media;
    doAction(m, actionFor(m), r.fname.textContent.trim(), r.mainBtn);
  });
  r.menuSelect.addEventListener('change', () => {
    const v = r.menuSelect.value;
    r.menuSelect.value = '';
    onMenuChoice(el._media, v, r.fname.textContent.trim(), el);
  });
  r.dismiss.addEventListener('click', () => send('dismiss_media', { media_hash: el._media.hash }));
  return el;
}

function onMenuChoice(m, value, filename, el) {
  const [kind, what] = value.split(':');
  if (kind === 'do') doAction(m, what, filename);
  else if (kind === 'set') {
    send('set_default_action', { action: what, page_url: m.page_url });
    toast(what === 'download_audio' ? `Audio only for ${baseDomain(hostnameOf(m.page_url))}` : `Default action: ${ACTION_UI[what].label}`);
  } else if (kind === 'open') {
    if (what === 'discord') openDiscordSettings();
    if (what === 'part') openPartForm(el);
    if (what === 'smartnaming') openPage('ui/smartnaming.html');
    if (what === 'details') openPage(`ui/details.html?tab_id=${m.tab_id}&media_hash=${encodeURIComponent(m.hash)}`);
  }
}

function buildMenuOptions(select, current, gif) {
  const check = (a) => (a === current ? '✓ ' : '  ');
  const actions = gif ? [
    ['do:download_gif', '  Save GIF'],
    S.discordConfigured ? ['do:save_and_send', '  Save & send to Discord…'] : ['open:discord', '  Set up Discord…'],
    ['-'],
    ['do:download', '  Download video'],
    ['do:download_as', '  Download video as…'],
  ] : [
    ['set:download', `${check('download')}Download Audio & Video`],
    ['-'],
    ['do:download_as', '  Download As…'],
    ['set:download_as', `${check('download_as')}Always Download As…`],
    ['open:part', '  Download part…'],
    ['-'],
    ['do:download_audio', '  Download Audio'],
    ['set:download_audio', `${check('download_audio')}Always audio only for this website`],
  ];
  const items = [
    ['', ''],
    ...actions,
    ['-'],
    ['do:copy', '  Copy URL'],
    ...(!gif ? [['set:copy', `${check('copy')}Always copy URL`]] : []),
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
  if (v.extension && (v.height || v.quality_name)) bits.push(v.extension.toUpperCase());
  if (v.playing) bits.push('player source');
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
  const ext = outputExtension(m, action, v, settings);
  const size = action === 'download_gif' ? null : v?.size || m.size || null;

  setThumb(r, m.hash, m.thumbnail_url);
  r.meta.replaceChildren(...metaChips(m, size));
  show(r.pickBox, pickMode);
  r.pick.checked = pickMode && picked.has(m.hash);
  r.pick.disabled = !!m.has_drm;
  el.classList.toggle('picked', r.pick.checked);
  const saved = S.completed.find((c) => c.status === 'finished' && c.media_hash === m.hash && c.kind !== 'reencode'
    && (m.type !== 'http' || c.media_url === mediaUrl(m)) && (!m.gif || c.action === action));
  r.tags.replaceChildren(...typeTags(m));
  if (m.from_link) r.tags.prepend(h('span', { class: 'tag', title: 'Added from a link' }, 'link'));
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
  } else if (v?.quality_name) {
    r.size.hidden = false;
    r.size.textContent = v.quality_name;
    r.size.removeAttribute('quality');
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
  const menuKey = m.gif ? 'gif-' + S.discordConfigured : action;
  if (r.menuSelect.dataset.action !== menuKey) {
    buildMenuOptions(r.menuSelect, action, m.gif);
    r.menuSelect.dataset.action = menuKey;
  }
  // Download part…: not for live streams or protected media.
  const partItem = r.menuSelect.querySelector('option[value="open:part"]');
  if (partItem) partItem.hidden = partItem.disabled = !!(m.live || m.has_drm);
  if (el._part && (m.live || m.has_drm)) show(el._part.root, false);
  const tip = action === 'download_gif' ? 'Save GIF as a looping animation' :
    m.manifest_error ? `Manifest not readable here (${m.manifest_error}); the helper will try anyway.` : `${ACTION_UI[action].label} (${v?.label || ext})`;
  r.mainBtn.setAttribute('tooltip', tip);
  r.mainBtn.setAttribute('aria-label', tip);
}

// ---- extras: "Download part…" form inside a media card -------------------------------------

const PART_HINT = 'Times like 90, 1:30 or 1:02:03';

// The form's times in seconds, or { error }. duration = length of the video when known.
function readPart(startText, endText, duration) {
  const known = duration > 0;
  const start = startText.trim() ? parseTime(startText) : 0;
  const end = endText.trim() ? parseTime(endText) : known ? duration : NaN;
  if (Number.isNaN(start)) return { error: 'Type the start as a time, like 1:30.' };
  if (Number.isNaN(end)) return { error: 'Type the end as a time, like 2:45.' };
  if (end <= start) return { error: 'The end must be after the start.' };
  if (known && (start >= duration || end > duration + 1)) return { error: `The video is only ${formatDuration(duration)} long.` };
  return { start, end };
}

function createPartForm(el) {
  const f = {};
  const time = (label) => h('input', { type: 'text', class: 'part-time', placeholder: '0:00', autocomplete: 'off', spellcheck: 'false', 'aria-label': label });
  f.start = time('Start');
  f.end = time('End');
  f.precise = h('input', { type: 'checkbox' });
  f.msg = h('span', { class: 'part-msg', 'aria-live': 'polite' });
  f.go = h('button', { class: 'primary part-go' }, 'Download part');
  f.root = h('div', { class: 'part-form', role: 'group', 'aria-label': 'Download part', hidden: true },
    h('hbox', { class: 'part-row', wrap: true },
      h('label', {}, h('span', {}, 'Start'), f.start),
      h('label', {}, h('span', {}, 'End'), f.end),
      h('label', { class: 'part-precise tip-up', tooltip: 'Cuts at exactly these times. Without it, the part can start a few seconds early.' },
        f.precise, h('span', {}, 'Precise cut (slower)')),
    ),
    h('hbox', { class: 'part-row' },
      f.msg,
      h('button', { class: 'part-cancel', onclick: () => closePartForm(el) }, 'Cancel'),
      f.go,
    ),
  );
  f.go.addEventListener('click', () => submitPart(el));
  f.root.addEventListener('input', () => partMessage(el));
  f.root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList.contains('part-time')) {
      e.preventDefault();
      submitPart(el);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePartForm(el);
    }
  });
  el.append(f.root);
  return f;
}

function openPartForm(el) {
  const m = el._media;
  const f = (el._part ||= createPartForm(el));
  if (f.root.hidden) {
    if (!f.start.value) f.start.value = '0:00';
    if (!f.end.value && m.duration > 0) f.end.value = formatDuration(m.duration);
    partMessage(el);
    show(f.root, true);
  }
  f.start.focus();
  f.start.select();
}

function closePartForm(el) {
  show(el._part.root, false);
  el._refs.mainBtn.focus();
}

// Part length while typing; an error only after "Download part" was clicked.
function partMessage(el, error) {
  const f = el._part;
  const p = readPart(f.start.value, f.end.value, el._media.duration);
  f.msg.textContent = error || (p.error ? PART_HINT : `Part length: ${formatDuration(p.end - p.start) || '0:00'}`);
  f.msg.classList.toggle('error', !!error);
}

async function submitPart(el) {
  const f = el._part;
  const m = el._media;
  const p = readPart(f.start.value, f.end.value, m.duration);
  if (p.error) return partMessage(el, p.error);
  f.go.disabled = true;
  try {
    const action = actionFor(m) === 'download_audio' ? 'download_audio' : 'download';
    const res = await call('action', {
      media_hash: m.hash, action, ...selectedVariant(m), filename: el._refs.fname.textContent.trim(),
      section: { start: p.start, end: p.end, precise: f.precise.checked },
    });
    if (res?.duplicate) toast('Already downloading this part');
    show(f.root, false);
  } catch (e) {
    partMessage(el, e.message);
  } finally {
    f.go.disabled = false;
  }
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
            (r.left = h('span', { class: 'status' })),
            h('spacer', { flex: '1' }),
            (r.right = h('span', {})),
          )),
          (r.pause = h('button', { class: 'pause', tooltip: 'Pause' }, icon('pause'))),
          (r.resume = h('button', { class: 'primary', hidden: true }, icon('play'), h('span', {}, 'Resume'))),
          (r.stop = h('button', { class: 'danger' }, icon('stop'), h('span', {}, 'Stop'))),
        ),
      ),
    ),
  );
  el._refs = r;
  r.pause.addEventListener('click', () => send('pause', { job_id: el._job.job_id }));
  r.resume.addEventListener('click', () => call('resume', { job_id: el._job.job_id }).catch((e) => toast(e.message)));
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
  // Paused or interrupted: shows how much is done; Resume continues from there.
  const waiting = job.status === 'paused' || job.status === 'interrupted';
  el.classList.toggle('paused', job.status === 'paused');
  el.classList.toggle('interrupted', job.status === 'interrupted');
  switch (job.status) {
    case 'queued':
      left = 'Queued…';
      if (!job.resume || pct == null) pct = 0;
      break;
    case 'starting':
      left = job.resume ? 'Resuming…' : 'Starting…';
      undefinedBar = !job.resume || pct == null;
      break;
    case 'paused':
    case 'interrupted': {
      const label = job.status === 'paused' ? 'Paused' : 'Interrupted';
      left = pct != null ? `${label} · ${pct.toFixed(0)}%` : label;
      // Sizes in full are in the tooltip: the bar is narrow next to two buttons.
      right = job.status === 'paused' ? formatBytes(p.downloaded) : '';
      pct = pct ?? 0;
      break;
    }
    case 'processing':
      left = job.action === 'download_gif' ? 'Creating GIF…' : 'Processing…';
      if (pct != null && pct < 100) left += ` ${pct.toFixed(0)}%`;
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
  } else if (job.pausing) {
    left = 'Pausing…';
  }
  r.left.textContent = left;
  r.right.textContent = right;
  // Full numbers on hover (the bar itself has room for the essentials only).
  const sizes = p.downloaded && p.total ? `${formatBytes(p.downloaded)} of ${formatBytes(p.total)}` : formatBytes(p.downloaded);
  const why = job.status === 'interrupted' ? 'The browser or the local helper closed during the download. Resume continues it.' : '';
  r.progress.title = [left, sizes, waiting ? '' : right, why].filter(Boolean).join(' · ');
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
  // Pause: downloads only (not recordings or conversions). Interrupted ones are removed, not stopped.
  show(r.pause, job.kind === 'ytdlp' && !job.is_part && ['queued', 'starting', 'downloading'].includes(job.status) && !job.stopping);
  r.pause.disabled = !!job.pausing;
  show(r.resume, waiting);
  const mode = job.status === 'interrupted' ? 'remove' : 'stop';
  if (r.stop.dataset.mode !== mode) {
    r.stop.replaceChildren(icon(mode === 'remove' ? 'close' : 'stop'), h('span', {}, mode === 'remove' ? 'Remove' : 'Stop'));
    r.stop.dataset.mode = mode;
  }
}

// ---- several at once: picked videos, playlists, links -----------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function pickAll(on) {
  for (const hash of pickable) on ? picked.add(hash) : picked.delete(hash);
  render();
}

// "Download N selected": each video with the quality chosen on its card and the default action.
async function downloadPicked() {
  const hashes = [...picked];
  if (!hashes.length) return;
  R.batchBtn.disabled = true;
  try {
    const res = await call('batch_action', { media_hashes: hashes });
    picked.clear();
    if (res?.started) toast(`Downloading ${plural(res.started, 'video')}`);
    else toast(res?.error || 'Already downloading');
  } catch (e) {
    toast(e.message);
  } finally {
    R.batchBtn.disabled = false;
    render();
  }
}

// Waiting downloads of a playlist (or of picked videos) fold into one row.
function createBatchRow() {
  const r = {};
  const el = h('div', { class: 'card roundedbox batch-row', role: 'status' },
    h('vbox', { class: 'text' }, (r.title = h('p', { class: 'title' })), (r.sub = h('p', { class: 'sub' }))),
    (r.stop = h('button', { class: 'tip-up-left', tooltip: 'Stop the waiting and running downloads' }, icon('stop'), h('span', {}, 'Stop all'))),
  );
  el._refs = r;
  r.stop.addEventListener('click', () => send('stop_batch', { batch_id: el._batch.batch_id }));
  return el;
}

function updateBatchRow(el, b) {
  el._batch = b;
  el._refs.title.textContent = b.title || 'Selected videos';
  el._refs.sub.textContent = `${plural(b.waiting, `${b.running ? 'more ' : ''}${b.title ? 'video' : 'download'}`)} waiting`;
}

const PLAYLIST_QUALITIES = [
  ['best', 'Best quality'],
  ['1080', '1080p'],
  ['720', '720p'],
  ['480', '480p'],
  ['audio', 'Audio only'],
];

function playlistState(pl) {
  let ui = playlistUi.get(pl.hash);
  if (!ui) {
    const audio = actionFor({ page_url: pl.page_url }) === 'download_audio';
    const pref = String(settings.preferred_quality || 'best');
    ui = { quality: audio ? 'audio' : PLAYLIST_QUALITIES.some(([v]) => v === pref) ? pref : 'best', skip: new Set(), open: false };
    playlistUi.set(pl.hash, ui);
  }
  return ui;
}

function createPlaylistCard() {
  const r = {};
  const el = h('div', { class: 'media card roundedbox playlist' },
    h('hbox', { class: 'hbox_top' },
      thumbBlock(r),
      h('div', { class: 'right' },
        (r.title = h('p', { class: 'media_filename' }, h('span', { class: 'tags' }, h('span', { class: 'tag' }, 'playlist')), (r.name = h('span', { class: 'fname' })))),
        (r.sub = h('p', { class: 'pl-sub' })),
        h('div', { class: 'spacer' }),
        h('hbox', { class: 'media_hbox' },
          (r.selector = h('label', { class: 'fake-select', tooltip: 'Quality of every video' },
            h('span', { class: 'selector-face' }, (r.demuxer = h('span', { class: 'demuxer' })), (r.size = h('span', { class: 'size' }))),
            icon('chevron'),
            (r.select = h('select', { 'aria-label': 'Quality of every video' }, ...PLAYLIST_QUALITIES.map(([v, label]) => h('option', { value: v }, label)))),
          )),
        ),
      ),
      h('vbox', { class: 'dismiss' }, (r.dismiss = h('button', { class: 'icon tip-left', tooltip: 'Remove from list' }, icon('close')))),
    ),
    h('hbox', { class: 'pl-actions' },
      (r.choose = h('button', { class: 'link', 'aria-expanded': 'false' }, 'Choose videos')),
      (r.note = h('span', { class: 'pl-note' })),
      h('spacer', { flex: '1' }),
      h('div', { class: 'combo sky' }, (r.download = h('button', { class: 'pl-download tip-up-left' }, icon('download'), (r.dlText = h('span', {}))))),
    ),
    (r.list = h('vbox', { class: 'pl-list', hidden: true },
      h('hbox', { class: 'pl-list-tools' },
        (r.all = h('button', { class: 'link' }, 'All')),
        (r.none = h('button', { class: 'link' }, 'None')),
        h('spacer', { flex: '1' }),
        (r.count = h('span', {})),
      ),
      (r.rows = h('vbox', { class: 'pl-rows' })),
    )),
  );
  el._refs = r;
  const ui = () => playlistState(el._pl);
  r.select.addEventListener('change', () => {
    ui().quality = r.select.value;
    render();
  });
  r.choose.addEventListener('click', () => {
    ui().open = !ui().open;
    render();
  });
  r.all.addEventListener('click', () => {
    ui().skip.clear();
    render();
  });
  r.none.addEventListener('click', () => {
    ui().skip = new Set(el._pl.entries.map((e) => e.index));
    render();
  });
  r.rows.addEventListener('change', (e) => {
    const index = Number(e.target.closest('.pl-row')?.dataset.key);
    if (!index) return;
    e.target.checked ? ui().skip.delete(index) : ui().skip.add(index);
    render();
  });
  r.dismiss.addEventListener('click', () => send('dismiss_playlist', { playlist_hash: el._pl.hash }));
  r.download.addEventListener('click', async () => {
    const pl = el._pl;
    const { quality, skip } = ui();
    const chosen = pl.entries.filter((e) => !skip.has(e.index)).map((e) => e.index);
    r.download.disabled = true; // no second batch from a double click
    try {
      const res = await call('playlist_download', {
        playlist_hash: pl.hash,
        quality: quality === 'best' ? null : quality === 'audio' ? 'audio' : Number(quality),
        indexes: skip.size ? chosen : null,
      });
      toast(res?.started ? `Downloading ${plural(res.started, 'video')}` : 'Already downloading');
    } catch (e) {
      toast(e.message);
    } finally {
      r.download.disabled = false;
      render();
    }
  });
  return el;
}

function createPlaylistRow() {
  return h('label', { class: 'pl-row' }, h('input', { type: 'checkbox' }), h('span', { class: 'num' }), h('span', { class: 't' }), h('span', { class: 'd' }));
}

function updatePlaylistRow(el, e, ui, digits) {
  const [box, num, title, dur] = el.children;
  box.checked = !ui.skip.has(e.index);
  el.classList.toggle('off', !box.checked);
  num.textContent = String(e.index).padStart(digits, '0');
  title.textContent = e.title;
  title.title = e.title;
  dur.textContent = formatDuration(e.duration);
}

function updatePlaylistCard(el, pl) {
  el._pl = pl;
  const r = el._refs;
  const ui = playlistState(pl);
  const audio = ui.quality === 'audio';
  setThumb(r, pl.hash, pl.thumbnail_url);
  const fav = pl.favicon_url || (pl.page_url ? faviconUrl(pl.page_url, 32) : '');
  const chips = [];
  if (fav) {
    const d = h('div', { class: 'favicon' });
    d.style.backgroundImage = `url("${fav.replace(/"/g, '%22')}")`;
    chips.push(d);
  }
  chips.push(h('span', {}, plural(pl.count, 'video')));
  r.meta.replaceChildren(...chips);
  r.name.textContent = pl.title || 'Playlist';
  r.title.title = pl.title || '';
  r.sub.textContent = pl.uploader || hostnameOf(pl.url);

  // Quality of every video (they aren't analysed one by one).
  r.select.value = ui.quality;
  r.demuxer.textContent = audio ? settings.audio_format || 'mp3' : settings.preferred_av_muxer || 'mp4';
  r.size.textContent = audio ? 'audio' : ui.quality === 'best' ? 'best' : `${ui.quality}p`;
  if (audio) r.size.removeAttribute('quality');
  else r.size.setAttribute('quality', ui.quality === 'best' ? 'very_good' : qualityClass(Number(ui.quality)));

  const notes = [];
  if (pl.truncated) notes.push(`Only the first ${pl.count}${pl.total ? ` of ${pl.total}` : ''} videos are listed.`);
  if (pl.unavailable) notes.push(`${plural(pl.unavailable, 'unavailable video')} left out.`);
  r.note.textContent = notes.join(' ');

  // Download button: the whole playlist, or the videos left ticked.
  const chosen = pl.entries.filter((e) => !ui.skip.has(e.index)).length;
  const left = S.jobs.filter((j) => j.playlist_hash === pl.hash).length;
  r.dlText.textContent = left ? `Downloading… ${left} left` : chosen === pl.count ? `Download playlist (${plural(chosen, 'video')})` : `Download ${chosen} of ${plural(pl.count, 'video')}`;
  r.download.disabled = !!left || chosen === 0;
  r.download.setAttribute('tooltip', chosen ? `Saved in the folder “${pl.title || 'Playlist'}”` : 'Choose at least one video');

  // Optional list of the videos, to leave some out.
  show(r.list, ui.open);
  r.choose.textContent = ui.open ? 'Hide videos' : 'Choose videos';
  r.choose.setAttribute('aria-expanded', String(ui.open));
  if (ui.open) {
    const digits = Math.max(2, String(pl.total || pl.count).length);
    r.count.textContent = `${chosen} of ${pl.count} chosen`;
    syncList(r.rows, pl.entries, (e) => String(e.index), createPlaylistRow, (row, e) => updatePlaylistRow(row, e, ui, digits));
  }
}

// ---- download from a link ----

function looksLikeLink(text) {
  return /^\s*(https?:\/\/)?[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?\s*$/i.test(text || '');
}

function openLink() {
  linkOpen = true;
  render();
  R.linkInput.focus();
}

// Forget the last link error (also the one kept by the background for a reopened popup).
function clearLinkError() {
  linkError = '';
  if (S?.tab.link?.status === 'error') {
    S.tab.link = null;
    send('clear_link');
  }
}

function closeLink() {
  linkOpen = false;
  R.linkInput.value = '';
  clearLinkError();
  render();
}

async function submitLink() {
  const url = R.linkInput.value.trim();
  if (!url || linkWaiting) return R.linkInput.focus();
  linkWaiting = true;
  clearLinkError();
  render();
  try {
    const res = await call('analyse_link', { url });
    if (res?.error) linkError = res.error;
    else {
      R.linkInput.value = '';
      linkOpen = false;
      revealKey = res?.playlist_hash ? `pl_${res.playlist_hash}` : `media_${res?.media_hash}`;
      toast(res?.playlist_hash ? 'Playlist added to the list' : 'Added to the list');
    }
  } catch (e) {
    linkError = e.message;
  } finally {
    linkWaiting = false;
    render();
  }
}

function renderLink() {
  const link = S.tab.link;
  const running = linkWaiting || (link?.status === 'running' && Date.now() - link.at < 160_000);
  const error = linkError || (link?.status === 'error' ? link.error : '');
  // The popup may have been closed while a link was analysed: show where it stands.
  if ((running || error) && !linkOpen) {
    linkOpen = true;
    linkFollowed = true;
    if (!R.linkInput.value && link?.url) R.linkInput.value = link.url;
  } else if (linkFollowed && !running && !error) {
    linkFollowed = false;
    linkOpen = false;
    R.linkInput.value = '';
  }
  const helperMissing = S.helper?.status === 'missing';
  show(R.linkForm, linkOpen && !helperMissing);
  show(R.linkBtn, !helperMissing);
  R.linkBtn.setAttribute('aria-expanded', String(linkOpen));
  R.linkBtn.classList.toggle('active', linkOpen);
  R.linkInput.disabled = running;
  R.linkAdd.disabled = running;
  show(R.linkStatus, running || !!error);
  show(R.linkSpin, running);
  R.linkStatus.classList.toggle('error', !running && !!error);
  R.linkStatusText.textContent = running ? 'Analysing the link with yt-dlp…' : error;
}

// ---- completed entries ----------------------------------------------------------------

// Row layout: [tile] name ............ [Play|folder]
//                    size · folder · site    tools
function createDone() {
  const r = {};
  const el = h('div', { class: 'done' },
    (r.tile = h('div', { class: 'tile', 'aria-hidden': 'true' })),
    h('p', { class: 'media_filename' }, (r.fname = h('span', { class: 'fname' }))),
    h('div', { class: 'main' },
      (r.combo = h('div', { class: 'combo green' },
        (r.play = h('button', { class: 'tip-up-left', tooltip: 'Play' }, icon('play'), h('span', {}, 'Play'))),
        (r.dir = h('button', { class: 'tip-up-left', tooltip: 'Show in folder' }, icon('folder'))),
      )),
    ),
    h('div', { class: 'line2' },
      (r.sub = h('span', { class: 'sub' })),
      (r.error = h('span', { class: 'error', hidden: true })),
      (r.origin = h('button', { class: 'origin tip-up-right', tooltip: 'Open source tab' }, (r.fav = h('div', { class: 'favicon' })), (r.host = h('span', {})))),
    ),
    (r.tools = h('div', { class: 'tools' },
      (r.discord = h('button', { class: 'discord tip-up-left', hidden: true }, icon('send'))),
      (r.retry = h('button', { tooltip: 'Retry download', 'aria-label': 'Retry download', class: 'retry tip-up-left' }, icon('retry'), h('span', { class: 'label' }, 'Retry'))),
      (r.copy = h('button', { tooltip: 'Copy error details', class: 'tip-up-left' }, icon('copy'))),
      (r.rm = h('button', { tooltip: 'Delete file (to Recycle Bin)', class: 'tip-up-left' }, icon('trash'))),
      (r.notPlaying = h('button', { tooltip: 'Video not playing? Convert to a compatible MP4', class: 'tip-up-left' }, icon('not_playing'))),
      (r.dismiss = h('button', { tooltip: 'Remove from list', class: 'tip-up-left' }, icon('close'))),
    )),
  );
  el._refs = r;
  r.thumb = h('img', { alt: '', referrerpolicy: 'no-referrer' });
  r.thumb.addEventListener('error', () => {
    r.thumb.dataset.failed = r.thumb.getAttribute('src') || '';
    updateDone(el, el._c);
  });
  const id = () => el._c.id;
  r.discord.addEventListener('click', async () => {
    if (!S.discordConfigured) return openDiscordSettings();
    const question = el._c.discord_sent ? 'Send this GIF to Discord again?' : 'Send this GIF to your configured Discord channel?';
    if (!confirm(question)) return;
    r.discord.disabled = true;
    try {
      discordResult(await call('send_discord', { completed_id: id() }));
    } catch (e) {
      toast(e.message);
    } finally {
      r.discord.disabled = false;
    }
  });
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
  const shared = c.discord_sending ? 'Sending…' : c.discord_sent ? 'Sent to Discord' : '';
  r.sub.textContent = failed ? '' : [shared, formatBytes(c.size), c.quality_label, c.dir ? `in ${folderName(c.dir)}` : ''].filter(Boolean).join(' · ');
  r.sub.title = c.path || '';
  show(r.sub, !failed);
  const playable = !failed && !!c.path;
  r.fname.classList.toggle('playable', playable);
  r.fname.title = playable ? `Play ${c.path}` : '';
  r.error.textContent = failed ? c.error || 'Download failed' : '';
  r.error.title = r.error.textContent;
  show(r.error, failed);
  const host = hostnameOf(c.page_url).replace(/^www\./, '');
  show(r.origin, !!c.page_url);
  r.host.textContent = host;
  // Tile: the video's thumbnail, else a file-type icon.
  const audio = /\.(mp3|m4a|ogg|opus|wav|flac|aac)$/i.test(c.path || r.fname.textContent);
  const thumbUrl = !failed && c.thumbnail_url && r.thumb.dataset.failed !== c.thumbnail_url ? c.thumbnail_url : '';
  const tileKey = failed ? 'failed' : thumbUrl ? `img:${thumbUrl}` : audio ? 'audio' : 'film';
  if (r.tile.dataset.key !== tileKey) {
    r.tile.dataset.key = tileKey;
    if (thumbUrl) {
      if (r.thumb.getAttribute('src') !== thumbUrl) r.thumb.src = thumbUrl;
      r.tile.replaceChildren(r.thumb);
    } else r.tile.replaceChildren(icon(failed ? 'alert' : audio ? 'audio' : 'film'));
  }
  const fav = c.favicon_url || (c.page_url ? faviconUrl(c.page_url, 32) : '');
  r.fav.style.backgroundImage = fav ? `url("${fav.replace(/"/g, '%22')}")` : '';
  show(r.retry, failed || c.kind !== 'reencode');
  show(r.copy, failed);
  show(r.rm, !failed && !!c.path);
  show(r.discord, playable && c.action === 'download_gif');
  r.discord.disabled = !!c.discord_sending;
  const discordLabel = !S.discordConfigured ? 'Set up Discord' : c.discord_sending ? 'Sending…' : 'Send to Discord';
  r.discord.setAttribute('tooltip', discordLabel);
  r.discord.setAttribute('aria-label', discordLabel);
  show(r.notPlaying, !failed && !!c.path && c.kind !== 'reencode' && !/\.(gif|mp3|m4a|ogg|opus|wav|flac)$/i.test(c.path));
  show(r.combo, !failed && !!c.path);
}

// ---- notifications ---------------------------------------------------------------------

function createNotification() {
  const r = {};
  const el = h('div', { class: 'card roundedbox notification' },
    (r.icon = h('span', { class: 'n-icon', 'aria-hidden': 'true' })),
    h('div', { class: 'n-body' },
      (r.title = h('p', { class: 'title' })),
      (r.desc = h('p', { class: 'desc' })),
      (r.buttons = h('hbox', { class: 'buttons', pack: 'end', wrap: true },
        (r.origin = h('button', { class: 'origin tip-up-right', tooltip: 'Open source tab' }, (r.fav = h('div', { class: 'favicon' })), (r.host = h('span', {})))),
        h('spacer', { flex: '1' }),
        (r.copy = h('button', { tooltip: 'Copy the error details (to report a problem)', class: 'tip-up-left' }, 'Copy details')),
        (r.retry = h('button', { class: 'primary' }, icon('retry'), h('span', {}, 'Retry'))),
      )),
    ),
    (r.dismiss = h('button', { class: 'icon dismiss', 'aria-label': 'Dismiss notification' }, icon('close'))),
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
  const level = n.level || 'info';
  el.classList.remove('error', 'warning', 'info');
  el.classList.add(level);
  if (r.icon.dataset.level !== level) {
    r.icon.dataset.level = level;
    r.icon.replaceChildren(icon(level === 'error' ? 'alert' : level === 'warning' ? 'warning' : 'info'));
  }
  r.title.textContent = n.title || '';
  r.desc.textContent = n.description || '';
  r.desc.title = n.description || ''; // long texts are cut to a few lines
  show(r.origin, !!n.origin_url);
  r.host.textContent = hostnameOf(n.origin_url || '').replace(/^www\./, '');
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

function renderMain() {
  show(R.tos, !settings.agreed_tos);
  const helper = S.helper || {};
  show(R.helperBanner, helper.status === 'missing');
  R.helperDot.className = `helper-dot ${helper.status || ''}`;
  R.helperDotWrap.setAttribute('tooltip', helper.status === 'connected' ? `Local helper connected (yt-dlp ${helper.info?.ytdlp_version || '?'})` : helper.status === 'missing' ? 'Local helper not installed' : helper.status === 'error' ? `Local helper error: ${helper.message}` : 'Local helper idle (starts when needed)');

  // Notifications
  syncList(R.notifications, S.notifications, (n) => n.id, createNotification, updateNotification);
  show(R.rmAllBox, S.notifications.length > 1);

  // Jobs first, then detected media (media with a running job show as the job card), then playlists.
  const jobs = S.jobs;
  const busy = new Set(jobs.filter((j) => j.tab_id === S.tab.id).map((j) => j.media_hash));
  // The waiting downloads of a playlist (or of picked videos) fold into one row.
  const batches = new Map();
  const jobItems = [];
  for (const j of jobs) {
    const b = j.batch_id ? batches.get(j.batch_id) || { batch_id: j.batch_id, title: j.batch_title, waiting: 0, running: 0 } : null;
    if (b) batches.set(j.batch_id, b);
    if (b && j.status === 'queued') b.waiting++;
    else {
      if (b) b.running++;
      jobItems.push({ kind: 'job', key: `job_${j.job_id}`, data: j });
    }
  }
  const media = S.media.filter((m) => !busy.has(m.hash));
  const items = [
    ...jobItems,
    ...[...batches.values()].filter((b) => b.waiting).map((b) => ({ kind: 'batch', key: `batch_${b.batch_id}`, data: b })),
    ...media.map((m) => ({ kind: 'media', key: `media_${m.hash}`, data: m })),
    ...(S.playlists || []).map((p) => ({ kind: 'playlist', key: `pl_${p.hash}`, data: p })),
  ];
  // Two or more videos: tick boxes to download several at once.
  pickable = media.filter((m) => !m.has_drm).map((m) => m.hash);
  pickMode = pickable.length >= 2;
  for (const hash of picked) if (!pickMode || !pickable.includes(hash)) picked.delete(hash);
  const CARDS = {
    job: [createJobCard, updateJobCard],
    batch: [createBatchRow, updateBatchRow],
    media: [createMediaCard, updateMediaCard],
    playlist: [createPlaylistCard, updatePlaylistCard],
  };
  syncList(
    R.media,
    items,
    (it) => it.key,
    (it) => CARDS[it.kind][0](),
    (el, it) => CARDS[it.kind][1](el, it.data),
  );
  if (revealKey) {
    const el = R.media.querySelector(`[data-key="${CSS.escape(revealKey)}"]`);
    if (el) {
      revealKey = null;
      el.scrollIntoView({ block: 'nearest' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1500);
    }
  }

  // Above the list: "Select all" / "Download N selected", and "Paste a link".
  const n = picked.size;
  show(R.pickAllBox, pickMode);
  R.pickAll.checked = pickMode && n === pickable.length;
  R.pickAll.indeterminate = n > 0 && n < pickable.length;
  show(R.batchBtn, n > 0);
  R.batchText.textContent = `Download ${n} selected`;
  R.listTools.classList.toggle('selecting', n > 0);
  // Nothing to scan on browser pages (e.g. a new tab): a link is the only way in.
  const restricted = isRestrictedUrl(S.tab.url);
  if (!linkAutoOpened && DOCK === 'popup' && restricted && !items.length) {
    linkAutoOpened = true;
    linkOpen = true;
    setTimeout(() => R.linkInput.focus(), 0);
  }
  renderLink();
  const links = restricted ? [] : S.tab.scan?.links || [];
  const nothing = !items.length && !links.length;
  const scanning = renderDiscovery(links, nothing, n > 0, restricted);
  const canFind = !n && !linkOpen && !restricted && media.some(m => canFindQualities(m, settings.preferred_quality));
  show(R.qualities, canFind);
  show(R.listTools, (!nothing && !restricted) || pickMode || !R.linkBtn.hidden);

  const probe = S.tab.probe;
  const listing = S.tab.listing;
  const listingRunning = listing?.status === 'running' && Date.now() - listing.at < 160_000;
  const probeRunning = probe?.status === 'running';
  const listingFailed = !listingRunning && listing?.status === 'error';
  show(R.loading, nothing);
  show(R.probing, !nothing && (probeRunning || listingRunning || listingFailed));
  show(R.probingSpin, probeRunning || listingRunning);
  show(R.probingRetry, listingFailed && !probeRunning);
  R.probing.classList.toggle('error', listingFailed && !probeRunning);
  R.probingText.textContent = listingRunning ? 'Listing the playlist’s videos…' : probeRunning ? 'Analysing page with yt-dlp…' : listingFailed ? `Playlist: ${listing.error}` : '';
  if (nothing) {
    R.loadingSub.className = 'sub';
    // An ordinary page with no videos is a valid empty scan, even when
    // yt-dlp calls that page unsupported.
    const probeFailed = probe?.status === 'error' &&
      !(S.tab.scan?.status === 'done' && /unsupported URL|URL isn.t supported/i.test(probe.error));
    show(R.probeRetry, probeFailed && !scanning && !restricted && helper.status !== 'missing');
    if (restricted) {
      R.loadingText.textContent = 'Nothing to detect on this page.';
      R.loadingSub.textContent = R.linkBtn.hidden ? 'Only regular web pages can be scanned.' : 'This page can’t be scanned. Paste a video link above.';
    } else if (scanning) {
      R.loadingText.textContent = 'Looking for videos…';
      R.loadingSub.textContent = '';
    } else if (listingRunning) {
      R.loadingText.textContent = 'Listing the playlist’s videos…';
      R.loadingSub.textContent = '';
    } else if (probe?.status === 'running') {
      R.loadingText.textContent = 'Analysing page with yt-dlp…';
      R.loadingSub.textContent = '';
    } else if (probeFailed) {
      R.loadingText.textContent = S.tab.scan ? 'Page analysis failed' : 'Try scanning this page';
      R.loadingSub.textContent = `yt-dlp: ${probe.error}`;
      R.loadingSub.classList.add('error');
    } else if (S.tab.scan) {
      R.loadingText.textContent = S.tab.scan.status === 'error' ? 'Couldn’t scan this page' : 'Scan complete';
      R.loadingSub.textContent = '';
    } else {
      R.loadingText.textContent = 'Find videos on this page';
      R.loadingSub.textContent = 'Scan for videos and quality options without starting playback.';
    }
  }
  show(R.nomedia, showNomedia);
  if (showNomedia) {
    show(R.nomediaActions, !restricted);
    R.nomediaDesc.textContent = restricted
      ? 'Open a regular web page to scan it, or paste a video link in the panel.'
      : 'Try Scan page after scrolling to the video. If the player needs to load first, Deep scan can check it in a temporary muted tab.';
  }

  const completed = settings.show_transient_history ? S.completed : [];
  syncList(R.downloadedContainer, completed, (c) => c.id, createDone, updateDone);
  show(R.downloaded, completed.length > 0);
  R.doneCount.textContent = String(completed.length);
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

function bindSelect(key, label, options) {
  const select = h('select', {}, ...options.map(([value, text]) => h('option', { value: String(value) }, text)));
  select.addEventListener('change', () => {
    const picked = options.find(([value]) => String(value) === select.value);
    if (picked) setSettings({ [key]: picked[0] });
  });
  updaters.push(() => {
    if (document.activeElement !== select) select.value = String(settings[key] ?? '');
  });
  return h('label', {}, select, h('span', {}, label));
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
  // Short options show as a row of chips, long ones as a list.
  const short = options.every(([, label]) => label.length <= 20);
  return [h('div', { class: short ? 'choices chips' : 'choices' }, ...labels)];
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

const SECTION_ICONS = {
  Discord: 'send',
  Version: 'info', 'Local helper': 'plug', Downloads: 'download', 'YouTube & supported sites': 'globe', Languages: 'languages',
  'Private browsing': 'eye_off', History: 'history', Appearance: 'palette', Behavior: 'sliders', Controls: 'power',
};
// Short names for the jump-to-section chips.
const SECTION_SHORT = { 'Local helper': 'Helper', 'YouTube & supported sites': 'Sites', 'Private browsing': 'Private' };

function card(title, ...children) {
  const id = `section-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  return h('div', { class: 'card roundedbox', id, 'data-title': title },
    h('h2', {}, SECTION_ICONS[title] ? icon(SECTION_ICONS[title]) : null, h('span', {}, title)),
    ...children);
}

// Chips that jump to each Settings card; the chip of the card in view is highlighted.
function settingsNav(scroll) {
  const secs = [...scroll.children].filter((sec) => sec.classList.contains('card'));
  const chips = secs.map((sec) =>
    h('button', {
      type: 'button',
      onclick: () => sec.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }),
    }, SECTION_SHORT[sec.dataset.title] || sec.dataset.title || ''));
  const nav = h('nav', { id: 'settings-nav', 'aria-label': 'Settings sections' }, ...chips);
  let frame = 0;
  const mark = () => {
    frame = 0;
    const top = scroll.getBoundingClientRect().top + scroll.clientHeight / 3;
    let i = 0;
    secs.forEach((sec, n) => {
      if (sec.getBoundingClientRect().top <= top) i = n;
    });
    // At either end of the list, highlight the first or last section.
    if (scroll.scrollTop <= 2) i = 0;
    else if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2) i = chips.length - 1;
    chips.forEach((c, n) => (n === i ? c.setAttribute('aria-current', 'true') : c.removeAttribute('aria-current')));
    if (nav.scrollWidth > nav.clientWidth) {
      const c = chips[i];
      if (c.offsetLeft < nav.scrollLeft || c.offsetLeft + c.offsetWidth > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = c.offsetLeft - 12;
    }
  };
  scroll.addEventListener('scroll', () => (frame ||= requestAnimationFrame(mark)), { passive: true });
  requestAnimationFrame(mark);
  return nav;
}

function openDiscordSettings() {
  showSettings(true);
  document.getElementById('section-discord').scrollIntoView({ block: 'start' });
  R.settings.webhook.focus({ preventScroll: true });
}

function discordSettings(refs) {
  const input = refs.webhook = h('input', {
    type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: '512',
    'aria-label': 'Discord webhook URL', placeholder: 'Paste Discord webhook URL',
  });
  const status = h('p', { class: 'muted', role: 'status' });
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const save = h('button', { class: 'primary', disabled: true }, 'Save webhook');
  const remove = h('button', {}, 'Remove');
  input.addEventListener('input', () => {
    save.disabled = !input.value.trim();
    show(error, false);
  });
  async function update(value) {
    save.disabled = remove.disabled = input.disabled = true;
    show(error, false);
    try {
      await call('configure_discord', { webhook: value });
      input.value = '';
      toast(value ? 'Discord webhook saved' : 'Discord webhook removed');
    } catch (e) {
      error.textContent = e.message;
      show(error, true);
    } finally {
      remove.disabled = input.disabled = false;
      save.disabled = !input.value.trim();
    }
  }
  save.addEventListener('click', () => update(input.value.trim()));
  remove.addEventListener('click', () => update(null));
  updaters.push(() => {
    status.textContent = S.discordConfigured ? 'Webhook saved on this device' : 'No webhook configured';
    save.textContent = S.discordConfigured ? 'Replace webhook' : 'Save webhook';
    show(remove, S.discordConfigured);
  });
  return card('Discord', h('div', { class: 'group' },
    h('p', {}, 'Send X GIFs to a channel you choose. Copy the webhook URL from Discord’s channel settings under Integrations.'),
    status, input, error, h('div', { class: 'row' }, save, remove),
    h('p', { class: 'muted' }, 'Keep this URL private. Only the Discord action uploads a GIF. Save GIF always stays local.'),
  ));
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
    card('Local helper', h('div', { class: 'group' }, R2.helperStatus, R2.helperTable, R2.helperHint, helperBtns,
      bindCheckbox('auto_update_ytdlp', 'Keep yt-dlp up to date (updates when nothing is downloading)'), R2.helperOutput)),
    card('Downloads',
      h('div', { class: 'group' },
        bindMkvCheckbox(),
        bindCheckbox('show_desktop_notifications', 'Show a desktop notification when a download finishes or fails'),
        bindNumber('max_concurrent_downloads', 'Downloads at the same time', 1, 16),
        h('h3', {}, 'Download speed'),
        bindNumber('connections_per_download', 'Connections per download', 1, 16),
        bindCheckbox('use_aria2c', 'Use aria2c: download each file in chunks over several connections'),
        (R2.ariaHint = h('p', { class: 'muted', hidden: true })),
        bindSelect('speed_limit', 'Limit download speed (each download)', [[0, 'Off'], [1, '1 MB/s'], [2, '2 MB/s'], [5, '5 MB/s'], [10, '10 MB/s']]),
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
    discordSettings(R2),
    card('YouTube & supported sites',
      h('div', { class: 'group' },
        bindCheckbox('auto_probe_sites', 'Automatically analyse pages of supported sites (YouTube, Vimeo, X, TikTok, Instagram…) with yt-dlp'),
        bindCheckbox('embed_metadata', 'Add title, chapters and cover art to files'),
        bindCheckbox('youtube_throttle', 'Limit YouTube downloads to 4 MB/s (less likely to be blocked)'),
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

  const toolbar = h('div', { id: 'settings-toolbar' },
    h('button', { class: 'ghost back', onclick: () => showSettings(false) }, icon('back'), h('span', {}, 'Back')),
    h('h1', {}, 'Settings'),
    h('button', { class: 'ghost copy-info tip-left', tooltip: 'Copy version and settings information (for a bug report)', onclick: copyInfo }, icon('copy'), h('span', {}, 'Copy info')),
  );
  R.viewSettings = h('vbox', { id: 'view_settings', hidden: true }, toolbar, settingsNav(scroll), scroll);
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
    ? [['Helper', info.host_version], ['yt-dlp', ytdlpText(info)], ['ffmpeg', info.ffmpeg_version], ['aria2c', info.aria2c_version], ['Python', info.python], ['JS runtime', info.js_runtime], ['Default folder', info.default_download_dir]]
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

// "2026.10.21 · checked today": when the helper last looked for a newer yt-dlp.
function ytdlpText(info) {
  const u = info.ytdlp_update;
  const version = info.ytdlp_version;
  if (!version || !u) return version;
  const day = (t) => {
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t * 1000).setHours(0, 0, 0, 0)) / 86_400_000);
    return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  };
  if (u.failed_at) return `${version} · couldn’t update ${day(u.failed_at)}`;
  if (u.updated_at && u.updated_at >= (u.checked_at || 0) - 60) return `${version} · updated ${day(u.updated_at)}`;
  if (u.checked_at) return `${version} · checked ${day(u.checked_at)}`;
  return version;
}

function showSettings(visible) {
  if (!R.viewSettings) buildSettings();
  if (!visible) {
    R.settings.webhook.value = '';
    R.settings.webhook.dispatchEvent(new Event('input'));
  }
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
  document.body.append(h('div', { id: 'toast', role: 'status', hidden: true }));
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
      R.scanLinks.open = false;
      showScanPanel(null);
      send('set_tab', { tab_id: tabId });
    });
  }
}

main();
