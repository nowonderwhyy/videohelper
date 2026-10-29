import { getSettings, applyAppearance } from '../lib/settings.js';
import { formatBytes, formatBitrate, formatDuration, qualityClass, escapeHtml } from '../lib/util.js';

const $ = (id) => document.getElementById(id);

// Fields shown first, in this order; everything else follows alphabetically.
const KEY_ORDER = [
  'title',
  'filename',
  'extension',
  'type',
  'live',
  'has_drm',
  'url',
  'page_url',
  'page_title',
  'duration',
  'size',
  'has_subtitles',
  'selected',
  'thumbnail_url',
  'favicon_url',
  'hash',
  'tab_id',
  'frame_id',
  'discovered_at',
  'last_seen',
  'headers',
];

let media = null;

function toast(message, ms = 2200) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), ms);
}

function isUrl(v) {
  return typeof v === 'string' && /^(https?|blob|data|chrome-extension|file):/i.test(v);
}

function renderValue(key, value) {
  if (value === null || value === undefined || value === '') return '<span class="null">—</span>';
  if (typeof value === 'boolean') return `<span class="bool">${value}</span>`;
  if (typeof value === 'number') {
    let hint = '';
    if (key === 'size' || key.endsWith('_bytes') || key === 'filesize') hint = formatBytes(value);
    else if (key === 'duration') hint = formatDuration(value);
    else if (key === 'bandwidth' || key === 'bitrate') hint = formatBitrate(value);
    else if (/(_at|_seen|timestamp)$/.test(key) && value > 1e11) hint = new Date(value).toLocaleString();
    return `${value}${hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ''}`;
  }
  if (typeof value === 'string') {
    if (isUrl(value)) {
      if (value.startsWith('data:')) return `<span class="hint">data URL, ${value.length} characters</span>`;
      return `<a href="${escapeHtml(value)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`;
    }
    return escapeHtml(value);
  }
  return `<pre>${escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
}

function renderProps() {
  const tbody = $('props').querySelector('tbody');
  tbody.innerHTML = '';
  const keys = Object.keys(media).filter((k) => k !== 'variants');
  keys.sort((a, b) => {
    const ia = KEY_ORDER.indexOf(a);
    const ib = KEY_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
  for (const key of keys) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<th scope="row">${escapeHtml(key)}</th><td>${renderValue(key, media[key])}</td>`;
    tbody.appendChild(tr);
  }
  $('props_card').hidden = false;
}

function renderVariants() {
  const variants = Array.isArray(media.variants) ? media.variants : [];
  if (variants.length === 0) return;
  const known = ['label', 'width', 'height', 'bandwidth', 'codecs', 'size', 'demuxer', 'format'];
  const extraKeys = [...new Set(variants.flatMap((v) => Object.keys(v || {})))].filter((k) => !known.includes(k));

  $('variants').querySelector('thead').innerHTML = `<tr>
    <th>#</th><th>Quality</th><th>Resolution</th><th>Bitrate</th><th>Codecs</th><th>Size</th><th>Type</th><th>Format</th>
    ${extraKeys.map((k) => `<th>${escapeHtml(k)}</th>`).join('')}
  </tr>`;

  const tbody = $('variants').querySelector('tbody');
  tbody.innerHTML = '';
  variants.forEach((v, i) => {
    v = v || {};
    const tr = document.createElement('tr');
    if (i === media.selected) tr.className = 'selected';
    const q = qualityClass(v.height);
    const label = v.label || (v.height ? `${v.height}p` : '');
    tr.innerHTML = `
      <td>${i}${i === media.selected ? ' ✓' : ''}</td>
      <td>${q ? `<span class="badge" quality="${q}">${escapeHtml(label)}</span>` : escapeHtml(label) || '—'}</td>
      <td>${v.width && v.height ? `${v.width}×${v.height}` : v.height ? `${v.height}p` : '—'}</td>
      <td>${v.bandwidth ? escapeHtml(formatBitrate(v.bandwidth)) : '—'}</td>
      <td class="wrap">${escapeHtml(v.codecs || '') || '—'}</td>
      <td>${v.size ? escapeHtml(formatBytes(v.size)) : '—'}</td>
      <td>${escapeHtml(v.demuxer || '') || '—'}</td>
      <td class="wrap">${escapeHtml(v.format || '') || '—'}</td>
      ${extraKeys.map((k) => `<td class="wrap">${renderValue(k, v[k])}</td>`).join('')}`;
    tbody.appendChild(tr);
  });
  $('variants_card').hidden = false;
}

function showGone(reason) {
  $('loading').hidden = true;
  $('gone').hidden = false;
  if (reason) {
    $('gone_reason').textContent = reason;
    $('gone_reason').hidden = false;
  }
}

async function init() {
  applyAppearance(await getSettings());

  const params = new URLSearchParams(location.search);
  const tabId = Number(params.get('tab_id'));
  const mediaHash = params.get('media_hash');
  if (!Number.isFinite(tabId) || !mediaHash) {
    showGone('The link to this page is missing the tab or media id.');
    return;
  }

  try {
    // The background replies { ok, result }; result is the media (or null when it's gone).
    const res = await chrome.runtime.sendMessage({ type: 'get_media', tab_id: tabId, media_hash: mediaHash });
    media = res?.ok ? res.result : null;
  } catch (e) {
    showGone(`The extension background did not answer (${e && e.message ? e.message : e}).`);
    return;
  }
  if (!media || typeof media !== 'object') {
    showGone();
    return;
  }

  $('loading').hidden = true;
  document.title = `${media.title || media.filename || 'Media'} - Media details`;
  $('media_title').textContent = media.title || media.filename || media.url || 'Untitled media';
  $('media_title').title = $('media_title').textContent;
  $('toolbar').hidden = false;
  $('button_open_source').disabled = !media.page_url;
  renderVariants();
  renderProps();

  $('button_copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(media, null, 2));
      toast('Copied to clipboard.');
    } catch (e) {
      toast(`Copy failed: ${e.message}`);
    }
  });
  $('button_open_source').addEventListener('click', async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'open_tab', url: media.page_url });
      if (res && res.ok === false) throw new Error(res.error);
    } catch {
      window.open(media.page_url, '_blank', 'noopener');
    }
  });
}

init();
