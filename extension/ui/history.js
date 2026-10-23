import { getSettings, setSettings, getHistory, setHistory, applyAppearance } from '../lib/settings.js';
import { formatBytes, hostnameOf, faviconUrl, escapeHtml } from '../lib/util.js';
import { ICONS } from './icons.js';

const $ = (id) => document.getElementById(id);

let settings = null;
let history = [];
let missing = new Set(); // paths the helper reported as gone
let helperOk = true;
let filterText = '';

function toast(message, ms = 2600) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), ms);
}

async function native(cmd, args = {}) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'native', cmd, args });
  } catch (e) {
    throw new Error(e && e.message ? e.message : String(e));
  }
  if (!res) throw new Error('No response from the extension background');
  if (!res.ok) throw new Error(res.error || 'Helper error');
  return res.result;
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(today) - startOf(d)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function matches(entry, q) {
  if (!q) return true;
  const hay = [entry.filename, entry.title, entry.path, entry.dir, hostnameOf(entry.origin_url || ''), entry.quality_label]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

function entryFavicon(entry) {
  if (entry.favicon_url) return entry.favicon_url;
  if (entry.origin_url) return faviconUrl(entry.origin_url, 32);
  return '';
}

function renderEntry(entry) {
  const row = document.createElement('div');
  row.className = 'entry';
  row.dataset.id = entry.id;
  const isMissing = entry.path && missing.has(entry.path);
  if (isMissing) row.classList.add('missing');

  // Thumbnail (or favicon when there is no thumbnail)
  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (entry.thumbnail_url) {
    thumb.style.backgroundImage = `url("${String(entry.thumbnail_url).replace(/"/g, '%22')}")`;
  } else {
    thumb.classList.add('no-image');
    thumb.innerHTML = `<img src="../icons/logo-grey-32.png" alt="" />`;
  }
  row.appendChild(thumb);

  // Name + meta line
  const info = document.createElement('div');
  info.className = 'info';
  const name = entry.filename || (entry.path ? entry.path.split(/[\\/]/).pop() : '') || entry.title || 'Untitled';
  const metaParts = [];
  // Short facts first; the folder path is long and gets cut off at the end.
  if (entry.size) metaParts.push(formatBytes(entry.size));
  if (entry.quality_label) metaParts.push(entry.quality_label);
  if (entry.timestamp) metaParts.push(new Date(entry.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));
  if (entry.dir) metaParts.push(entry.dir);
  info.innerHTML = `
    <p class="filename" title="${escapeHtml(entry.path || name)}">${escapeHtml(name)}${
      isMissing ? '<span class="missing-chip" title="The file was moved or deleted">missing</span>' : ''
    }</p>
    <p class="meta" title="${escapeHtml(entry.title || '')}">${escapeHtml(metaParts.join(' · '))}</p>`;
  row.appendChild(info);

  // Buttons
  const actions = document.createElement('div');
  actions.className = 'actions';

  if (entry.origin_url) {
    const origin = document.createElement('button');
    origin.className = 'origin';
    origin.setAttribute('tooltip', 'Open source tab');
    origin.classList.add('tip-up');
    const fav = entryFavicon(entry);
    origin.innerHTML = `<div class="favicon"${fav ? ` style="background-image:url('${escapeHtml(fav)}')"` : ''}></div><span>${escapeHtml(
      hostnameOf(entry.origin_url).replace(/^www\./, ''),
    )}</span>`;
    origin.addEventListener('click', () => openTab(entry.origin_url));
    actions.appendChild(origin);
  }

  const redl = iconButton('retry', 'Download again', () => redownload(entry));
  if (!entry.media_url) redl.disabled = true;
  actions.appendChild(redl);

  const del = iconButton('trash', 'Delete file', () => deleteFile(entry));
  del.classList.add('needs-file');
  if (!entry.path || !helperOk) del.disabled = true;
  actions.appendChild(del);

  actions.appendChild(iconButton('close', 'Remove from history', () => removeEntry(entry.id)));

  const combo = document.createElement('div');
  combo.className = 'combo needs-file';
  const play = document.createElement('button');
  play.innerHTML = `${ICONS.play}<span>Play</span>`;
  play.addEventListener('click', () => nativeAction('open_file', { path: entry.path }));
  const folder = document.createElement('button');
  folder.innerHTML = ICONS.folder;
  folder.setAttribute('tooltip', 'Show in folder');
  folder.classList.add('tip-up-left');
  folder.addEventListener('click', () => nativeAction('reveal', { path: entry.path }));
  if (!entry.path || !helperOk) {
    play.disabled = true;
    folder.disabled = true;
  }
  combo.append(play, folder);
  actions.appendChild(combo);

  row.appendChild(actions);
  return row;
}

function iconButton(icon, tooltip, onClick) {
  const b = document.createElement('button');
  b.innerHTML = ICONS[icon];
  b.setAttribute('tooltip', tooltip);
  b.setAttribute('aria-label', tooltip);
  b.classList.add('tip-up');
  b.addEventListener('click', onClick);
  return b;
}

function render() {
  const enabled = !!settings.history_enabled;
  $('history_disabled').hidden = enabled;
  $('history_controls').hidden = !enabled;
  $('helper_warning').hidden = !enabled || helperOk || history.length === 0;

  const list = $('history_list');
  list.innerHTML = '';
  if (!enabled) {
    $('history_empty').hidden = true;
    list.hidden = true;
    return;
  }

  const shown = history.filter((e) => matches(e, filterText));
  $('span_count').textContent = history.length
    ? filterText
      ? `${shown.length} of ${history.length}`
      : `${history.length} ${history.length === 1 ? 'entry' : 'entries'}`
    : '';
  $('button_clear_history').disabled = history.length === 0;

  if (shown.length === 0) {
    $('p_empty').textContent = history.length === 0 ? 'No entries yet.' : 'Nothing matches your search.';
    $('history_empty').hidden = false;
    list.hidden = true;
    return;
  }
  $('history_empty').hidden = true;
  list.hidden = false;

  // Group by day, newest first.
  const sorted = [...shown].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  let group = null;
  let groupLabel = null;
  for (const entry of sorted) {
    const label = entry.timestamp ? dayLabel(entry.timestamp) : 'Earlier';
    if (label !== groupLabel) {
      groupLabel = label;
      const g = document.createElement('section');
      g.className = 'day-group';
      g.style.display = 'flex';
      g.style.flexDirection = 'column';
      const h = document.createElement('h2');
      h.textContent = label;
      group = document.createElement('div');
      group.className = 'entries roundedbox';
      g.append(h, group);
      list.appendChild(g);
    }
    group.appendChild(renderEntry(entry));
  }
}

async function checkFiles() {
  const paths = [...new Set(history.map((e) => e.path).filter(Boolean))];
  if (paths.length === 0) {
    helperOk = true;
    return;
  }
  try {
    const result = await native('files_exist', { paths });
    helperOk = true;
    missing = new Set(paths.filter((p) => result && result[p] === false));
  } catch {
    helperOk = false;
    missing = new Set();
  }
}

async function nativeAction(cmd, args) {
  try {
    await native(cmd, args);
  } catch (e) {
    toast(`Couldn't do that: ${e.message}`);
  }
}

async function openTab(url) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'open_tab', url });
    if (res && res.ok === false) throw new Error(res.error);
  } catch {
    window.open(url, '_blank', 'noopener');
  }
}

async function redownload(entry) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'redownload', entry });
    if (res && res.ok === false) throw new Error(res.error || 'failed');
    toast('Download started. Open the VideoHelper panel to follow it.');
  } catch (e) {
    toast(`Couldn't start the download: ${e.message}`);
  }
}

async function deleteFile(entry) {
  const name = entry.filename || entry.path;
  if (!confirm(`Move "${name}" to the Recycle Bin?`)) return;
  try {
    await native('delete_file', { path: entry.path });
    missing.add(entry.path);
    render();
    toast('Moved to the Recycle Bin.');
  } catch (e) {
    toast(`Couldn't delete the file: ${e.message}`);
  }
}

async function removeEntry(id) {
  history = history.filter((e) => e.id !== id);
  await setHistory(history);
  render();
}

async function init() {
  settings = await getSettings();
  applyAppearance(settings);
  history = await getHistory();
  render();
  if (settings.history_enabled) {
    await checkFiles();
    render();
  }

  $('button_enable_history').addEventListener('click', async () => {
    settings = await setSettings({ history_enabled: true });
    render();
  });
  $('button_disable_history').addEventListener('click', async () => {
    if (!confirm('Stop recording your download history and clear the existing entries?\n(Downloaded files are not touched.)')) return;
    await setHistory([]);
    settings = await setSettings({ history_enabled: false });
    history = [];
    render();
  });
  $('button_clear_history').addEventListener('click', async () => {
    if (!confirm('Clear the whole download history?\n(Downloaded files are not touched.)')) return;
    history = [];
    await setHistory([]);
    render();
  });
  $('input_filter').addEventListener('input', (e) => {
    filterText = e.target.value.trim();
    render();
  });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      settings = await getSettings();
      applyAppearance(settings);
    }
    if (changes.history) {
      const before = new Set(history.map((e) => e.path));
      history = await getHistory();
      if (history.some((e) => e.path && !before.has(e.path))) await checkFiles();
    }
    if (changes.settings || changes.history) render();
  });

  // Files may be moved or deleted while the page is open.
  window.addEventListener('focus', async () => {
    if (!settings.history_enabled || history.length === 0) return;
    await checkFiles();
    render();
  });
}

init();
