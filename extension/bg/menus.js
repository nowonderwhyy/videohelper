// Toolbar badge/icon, right-click menu, keyboard default action, popup vs sidebar, clipboard.

import { state, sortMedia, addNotification } from './state.js';
import { startMediaAction, actionFor } from './downloads.js';
import { scheduleProbe } from './detector.js';

const ICON_COLOR = { 16: 'icons/logo-16.png', 32: 'icons/logo-32.png', 48: 'icons/logo-48.png', 128: 'icons/logo-128.png' };
const ICON_GREY = { 16: 'icons/logo-grey-16.png', 32: 'icons/logo-grey-32.png', 48: 'icons/logo-grey-48.png', 128: 'icons/logo-grey-128.png' };

// ---- Badge -------------------------------------------------------------------

const badgeCache = new Map(); // tabId -> badge signature
const BADGE_COUNT_COLOR = '#0284c7';
const BADGE_PROGRESS_COLOR = '#16a34a';

// While a tab has downloads running, its badge shows their progress (the panel is usually
// closed by then); otherwise it shows how many media were found.
function downloadBadge(tabId) {
  const jobs = [...state.jobs.values()].filter((j) => j.tab_id === tabId && j.status !== 'paused' && j.status !== 'interrupted');
  if (!jobs.length) return null;
  const pcts = jobs.map((j) => j.progress?.percent ?? (j.progress?.total ? (100 * (j.progress.downloaded || 0)) / j.progress.total : null)).filter((p) => p != null);
  if (jobs.some((j) => j.status === 'recording')) return { text: 'REC', title: 'Recording a live stream' };
  if (!pcts.length) return { text: '…', title: `Downloading ${jobs.length} file${jobs.length > 1 ? 's' : ''}` };
  const pct = Math.min(99, Math.floor(pcts.reduce((a, b) => a + b, 0) / pcts.length));
  return { text: `${pct}%`, title: `Downloading ${jobs.length > 1 ? `${jobs.length} files` : ''} ${pct}%`.replace(/\s+/g, ' ') };
}

export function updateBadges() {
  for (const [tabId, tab] of state.tabs) {
    const count = [...tab.media.values()].filter((m) => !m.dismissed).length + (tab.playlists || []).filter((p) => !p.dismissed).length;
    const dl = downloadBadge(tabId);
    const text = dl ? dl.text : count ? String(count) : '';
    const sig = `${text}|${count > 0 || !!dl}`;
    if (badgeCache.get(tabId) === sig) continue;
    badgeCache.set(tabId, sig);
    chrome.action.setBadgeText({ tabId, text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: dl ? BADGE_PROGRESS_COLOR : BADGE_COUNT_COLOR }).catch(() => {});
    chrome.action.setIcon({ tabId, path: count || dl ? ICON_COLOR : ICON_GREY }).catch(() => {});
    const title = dl ? `VideoHelper – ${dl.title}` : count ? `VideoHelper – ${count} media found` : 'VideoHelper';
    chrome.action.setTitle({ tabId, title }).catch(() => {});
  }
  for (const tabId of [...badgeCache.keys()]) {
    if (!state.tabs.has(tabId)) badgeCache.delete(tabId);
  }
}

export function forgetBadge(tabId) {
  badgeCache.delete(tabId);
}

// ---- Popup or sidebar ---------------------------------------------------------

export async function applyDockMode() {
  const sidebar = state.settings.dockmode === 'sidebar';
  try {
    await chrome.action.setPopup({ popup: sidebar ? '' : 'ui/panel.html' });
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: sidebar });
  } catch (e) {
    console.warn('dock mode', e);
  }
}

// ---- Clipboard from the worker (keyboard shortcut / context menu) ---------------

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  await chrome.offscreen.createDocument({ url: 'ui/offscreen.html', reasons: ['CLIPBOARD'], justification: 'Copy media URL to the clipboard' });
}

export async function copyToClipboard(text) {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ type: 'offscreen_copy', text });
}

// ---- Run the default action on a media (no panel open) -------------------------

export async function runDefaultAction(media, action) {
  action = action || actionFor(media);
  try {
    const res = await startMediaAction(media, { action });
    if (res?.copy) {
      await copyToClipboard(res.copy);
      addNotification({ level: 'info', title: 'URL copied', description: res.copy });
    }
  } catch (e) {
    addNotification({ level: 'error', title: 'Download failed', description: String(e.message || e), origin_url: media.page_url });
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

export async function onCommand(command) {
  if (command !== 'default-action') return;
  const tab = await activeTab();
  if (!tab) return;
  const t = state.tabs.get(tab.id);
  const list = t ? sortMedia([...t.media.values()].filter((m) => !m.dismissed && !m.has_drm), state.settings.media_order, t.url) : [];
  if (!list.length) {
    chrome.action.setBadgeText({ tabId: tab.id, text: '0' }).catch(() => {});
    setTimeout(() => {
      badgeCache.delete(tab.id);
      updateBadges();
    }, 1500);
    return;
  }
  runDefaultAction(list[0]);
}

// ---- Right-click menu ----------------------------------------------------------

let menuTimer = null;
const menuMedia = new Map(); // menu item id -> {tabId, hash}
let menuSignature = '';

// Called on every state change; only rebuilds when the media list actually changed.
export function maybeRebuildMenus() {
  const parts = [state.settings.use_context_menu ? '1' : '0'];
  for (const [tabId, tab] of state.tabs) {
    for (const m of tab.media.values()) {
      parts.push(`${tabId}:${m.hash}:${m.variants[m.selected]?.label}:${m.filename}:${!!m.dismissed}:${!!m.has_drm}`);
    }
  }
  const sig = parts.join('|');
  if (sig === menuSignature) return;
  menuSignature = sig;
  scheduleMenuRebuild();
}

export function scheduleMenuRebuild() {
  clearTimeout(menuTimer);
  menuTimer = setTimeout(rebuildMenus, 300);
}

const ACTION_LABEL = { download: 'Download', download_gif: 'Save GIF', download_as: 'Download as…', download_audio: 'Download audio', copy: 'Copy URL' };

async function rebuildMenus() {
  await chrome.contextMenus.removeAll();
  menuMedia.clear();
  if (!state.settings.use_context_menu) return;
  const contexts = ['page', 'frame', 'video', 'audio', 'link', 'image', 'selection'];
  chrome.contextMenus.create({ id: 'vh_root', title: 'VideoHelper', contexts });
  const tab = await activeTab();
  const t = tab ? state.tabs.get(tab.id) : null;
  const list = t ? sortMedia([...t.media.values()].filter((m) => !m.dismissed), state.settings.media_order, t.url).slice(0, 8) : [];
  if (!list.length) {
    chrome.contextMenus.create({ id: 'vh_none', parentId: 'vh_root', title: 'No media detected yet', enabled: false, contexts });
  }
  list.forEach((m, i) => {
    const v = m.variants?.[m.selected || 0];
    const name = (m.filename || m.title || 'media').slice(0, 60);
    const id = `vh_media_${i}`;
    menuMedia.set(id, { tabId: m.tab_id, hash: m.hash });
    chrome.contextMenus.create({ id, parentId: 'vh_root', title: `${name}${v?.label ? ` — ${v.label}` : ''}`, contexts, enabled: !m.has_drm });
    const actions = m.gif ? ['download_gif', 'download', 'download_as', 'copy'] : ['download', 'download_as', 'download_audio', 'copy'];
    for (const action of actions) {
      const title = m.gif && action === 'download' ? 'Download video' : ACTION_LABEL[action];
      chrome.contextMenus.create({ id: `${id}:${action}`, parentId: id, title, contexts });
    }
  });
  chrome.contextMenus.create({ id: 'vh_sep', parentId: 'vh_root', type: 'separator', contexts });
  chrome.contextMenus.create({ id: 'vh_scan', parentId: 'vh_root', title: 'Scan this page with yt-dlp', contexts });
  chrome.contextMenus.create({ id: 'vh_sidebar', parentId: 'vh_root', title: 'Open in sidebar', contexts });
}

export function initMenus() {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    const id = String(info.menuItemId);
    if (id === 'vh_scan' && tab) {
      scheduleProbe(tab.id, tab.url, { force: true, refresh: true });
      return;
    }
    if (id === 'vh_sidebar' && tab) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      return;
    }
    const [itemId, action] = id.split(':');
    const ref = menuMedia.get(itemId);
    if (!ref) return;
    const media = state.tabs.get(ref.tabId)?.media.get(ref.hash);
    if (media) runDefaultAction(media, action);
  });
  chrome.tabs.onActivated.addListener(scheduleMenuRebuild);
  chrome.windows.onFocusChanged.addListener(scheduleMenuRebuild);
}
