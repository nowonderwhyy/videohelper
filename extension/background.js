// VideoHelper background service worker: wires detection, downloads, menus and panels.
// All listeners are registered synchronously at startup (MV3 requirement).

import { state, restoreState, setReady, readyPromise, addPanelPort, sendState, sendAllPreviews, broadcast, onStateChange, findMedia, getTab, removeNotification } from './bg/state.js';
import { native } from './bg/native.js';
import { pickVariant } from './bg/manifests.js';
import { initDetector, loadSmartnaming, onTabUrlChanged, clearTab, scheduleProbe, queuePreview, isProbeSite, analyseLink, enrichTab, findQualities, discoverPage, discoverLink, discoverAll, stopDiscoverAll, isXPage, xGifId } from './bg/detector.js';
import { initDownloads, startMediaAction, stopJob, retryCompleted, completedAction, clearCompleted, reencodeCompleted, redownloadHistory, pump, startBatch, startPlaylist, stopBatch, pauseJob, resumeJob, dropPrivateJobs } from './bg/downloads.js';
import { initMenus, updateBadges, applyDockMode, onCommand, maybeRebuildMenus, scheduleMenuRebuild, forgetBadge } from './bg/menus.js';
import { initAutoUpdate } from './bg/autoupdate.js';
import { configureDiscord, loadDiscord, saveGif, sendToDiscord } from './bg/discord.js';
import { resetScanStarts } from './bg/scan-start.js';
import { onSettingsChanged, setSettings, resetSettings, DEFAULT_SETTINGS } from './lib/settings.js';
import { hostnameOf, baseDomain } from './lib/util.js';
import { sanitizeFilename } from './lib/smartnaming.js';

setReady(
  Promise.all([restoreState(), resetScanStarts(), loadDiscord().catch(() => console.warn('Discord settings unavailable'))])
    .then(loadSmartnaming)
    .then(() => {
      applyDockMode();
      updateBadges();
      scheduleMenuRebuild();
      pump();
    })
    .catch((e) => console.error('startup', e)),
);

initDetector();
initDownloads();
initMenus();
initAutoUpdate();

// Handy when debugging from the service worker DevTools console.
globalThis.__vh = { state, native };

onStateChange(() => {
  updateBadges();
  maybeRebuildMenus();
});

native.onStatus(() => broadcast());

onSettingsChanged((settings) => {
  const prev = state.settings;
  state.settings = settings;
  if (prev.dockmode !== settings.dockmode) applyDockMode();
  if (prev.use_context_menu !== settings.use_context_menu) scheduleMenuRebuild();
  if (prev.max_concurrent_downloads !== settings.max_concurrent_downloads) pump();
  if (prev.preferred_quality !== settings.preferred_quality) {
    for (const tab of state.tabs.values()) for (const m of tab.media.values()) {
      if (m.user_selected || m.variants.length < 2) continue;
      m.selected = pickVariant(m.variants, settings.preferred_quality);
      m.size = m.variants[m.selected].size || null;
    }
  }
  if (prev.preview_mode !== settings.preview_mode) {
    state.previews.clear();
    for (const tab of state.tabs.values()) for (const m of tab.media.values()) queuePreview(m);
  }
  broadcast();
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS } });
  applyDockMode();
  scheduleMenuRebuild();
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('ui/help.html') });
});

chrome.commands.onCommand.addListener((cmd) => readyPromise.then(() => onCommand(cmd)));

// ---- Tab lifecycle ---------------------------------------------------------------

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  readyPromise.then(() => onTabUrlChanged(d.tabId, d.url, { spa: false }));
});

chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0) return;
  readyPromise.then(() => onTabUrlChanged(d.tabId, d.url, { spa: true }));
});

chrome.webNavigation.onReferenceFragmentUpdated.addListener((d) => {
  if (d.frameId !== 0) return;
  readyPromise.then(() => {
    if (/#!?\//.test(d.url) || /#!?\//.test(state.tabs.get(d.tabId)?.url)) {
      onTabUrlChanged(d.tabId, d.url, { spa: true });
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  const t = state.tabs.get(tabId);
  if (!t) return;
  let changed = false;
  if (info.title && info.title !== t.title) {
    t.title = info.title;
    changed = true;
  }
  if (info.favIconUrl && info.favIconUrl !== t.favicon_url) {
    t.favicon_url = info.favIconUrl;
    for (const m of t.media.values()) if (!m.scan_link) m.favicon_url = info.favIconUrl;
    changed = true;
  }
  if (typeof info.incognito === 'boolean') t.incognito = tab.incognito;
  if (changed) broadcast();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  readyPromise.then(() => {
    clearTab(tabId);
    state.tabs.delete(tabId);
    forgetBadge(tabId);
    broadcast();
  });
});

// Private browsing ended: paused downloads from it can't continue, so they are removed.
chrome.windows.onRemoved.addListener(() => {
  readyPromise.then(async () => {
    const windows = await chrome.windows.getAll();
    if (!windows.some((w) => w.incognito)) dropPrivateJobs();
  });
});

// ---- Panels (popup / sidebar) ----------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel' || !port.sender?.url?.startsWith(chrome.runtime.getURL(''))) return;
  const entry = { port, tabId: null, windowId: null };
  addPanelPort(entry);
  port.onDisconnect.addListener(() => { entry.closed = true; });
  port.onMessage.addListener((msg) => {
    readyPromise
      .then(() => handlePanelMessage(entry, msg))
      .then((result) => {
        if (!entry.closed && msg.req_id != null) port.postMessage({ type: 'reply', req_id: msg.req_id, ok: true, result: result ?? null });
      })
      .catch((e) => {
        if (entry.closed) return;
        if (msg.req_id != null) port.postMessage({ type: 'reply', req_id: msg.req_id, ok: false, error: String(e?.message || e) });
        else console.warn('panel command failed', msg.cmd, e);
      });
  });
});

async function setPanelTab(entry, tabId) {
  entry.tabId = tabId;
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {}
  if (tab) {
    const t = getTab(tabId);
    t.url = t.url || tab.url || '';
    t.title = tab.title || t.title;
    t.favicon_url = tab.favIconUrl || t.favicon_url;
    t.incognito = !!tab.incognito;
    if (state.settings.auto_probe_sites && isProbeSite(tab.url) && !t.probe) scheduleProbe(tabId, tab.url, { force: true });
    // Players can populate their source menu after playback begins.
    if (isXPage(tab.url) || [...t.media.values()].some(m => m.type === 'http' && !m.scan_link && !m.audio_source)) enrichTab(tabId).catch(() => {});
  }
  sendState(entry);
  sendAllPreviews(entry);
}

async function handlePanelMessage(entry, msg) {
  const tabMedia = (hash) => findMedia(entry.tabId, hash) || findMedia(null, hash);
  // A late discovery may have reordered the list after the last UI update.
  // Only match the URL against known variants, never accept it as a new URL.
  const variantIndex = media => msg.variant_url
    ? media.variants.findIndex(v => v.url === msg.variant_url) : msg.variant;
  switch (msg.cmd) {
    case 'init':
      entry.windowId = msg.window_id ?? null;
      await setPanelTab(entry, msg.tab_id);
      // Find out whether the helper is installed (starts it; it stops again when idle).
      native.check().then(() => broadcast());
      return;
    case 'set_tab':
      await setPanelTab(entry, msg.tab_id);
      return;
    case 'action': {
      const media = tabMedia(msg.media_hash);
      if (!media) throw new Error('This media is no longer available.');
      if (msg.action === 'save_and_send') {
        return saveGif(media, { discord: true, variantIndex: variantIndex(media), filename: msg.filename });
      }
      return startMediaAction(media, { action: msg.action, variantIndex: variantIndex(media), filename: msg.filename, section: msg.section });
    }
    case 'configure_discord':
      return configureDiscord(msg.webhook);
    case 'send_discord':
      return sendToDiscord(msg.completed_id);
    case 'select_variant': {
      const media = tabMedia(msg.media_hash);
      const index = media && variantIndex(media);
      if (media && media.variants[index]) {
        media.selected = index;
        media.user_selected = true;
        if (media.type === 'ytdlp' || media.type === 'http') media.size = media.variants[index].size || null;
        broadcast();
      }
      return;
    }
    case 'rename': {
      const media = tabMedia(msg.media_hash);
      if (media) {
        const name = sanitizeFilename(msg.filename || '');
        media.filename = name;
        media.user_renamed = true;
        broadcast();
        return { filename: name };
      }
      return;
    }
    case 'dismiss_media': {
      const media = tabMedia(msg.media_hash);
      if (media) {
        media.dismissed = true;
        broadcast();
      }
      return;
    }
    // Several videos at once: picked in the panel, or a playlist.
    case 'batch_action':
      return startBatch(entry.tabId, msg.media_hashes || []);
    case 'playlist_download':
      return startPlaylist(entry.tabId, msg.playlist_hash, { quality: msg.quality ?? null, indexes: msg.indexes ?? null });
    case 'stop_batch':
      return stopBatch(msg.batch_id);
    case 'dismiss_playlist': {
      const pl = getTab(entry.tabId).playlists?.find((p) => p.hash === msg.playlist_hash);
      if (pl) {
        pl.dismissed = true;
        broadcast();
      }
      return;
    }
    // A link pasted in the panel.
    case 'analyse_link':
      return analyseLink(entry.tabId, msg.url);
    case 'clear_link':
      getTab(entry.tabId).link = null;
      broadcast();
      return;
    case 'set_default_action': {
      const per = { ...(state.settings.default_action_per_hostname || {}) };
      const host = msg.page_url ? baseDomain(hostnameOf(msg.page_url)) : '';
      if (msg.action === 'download_audio' && host) {
        per[host] = 'download_audio';
        await setSettings({ default_action_per_hostname: per });
      } else {
        if (host) delete per[host];
        await setSettings({ default_action: msg.action, default_action_per_hostname: per });
      }
      return;
    }
    case 'stop':
      return stopJob(msg.job_id);
    case 'pause':
      return pauseJob(msg.job_id);
    case 'resume':
      return resumeJob(msg.job_id);
    case 'retry':
      return retryCompleted(msg.completed_id);
    case 'completed':
      return completedAction(msg.completed_id, msg.what);
    case 'reencode':
      return reencodeCompleted(msg.completed_id);
    case 'clear_completed':
      return clearCompleted();
    case 'dismiss_notification':
      return removeNotification(msg.id);
    case 'dismiss_all_notifications':
      state.notifications = [];
      broadcast();
      return;
    case 'find_qualities':
      return findQualities(entry.tabId);
    case 'discover_page':
      return discoverPage(entry.tabId);
    case 'deep_scan':
      return discoverPage(entry.tabId, { deep: true, browser: msg.browser, active: msg.active, qualities: msg.qualities });
    case 'discover_link':
      return discoverLink(entry.tabId, msg.url, { browser: msg.browser, active: msg.active, qualities: msg.qualities });
    case 'discover_all': {
      const result = discoverAll(entry.tabId, { browser: msg.browser, active: msg.active, qualities: msg.qualities });
      sendState(entry);
      return result;
    }
    case 'stop_discover_all':
      stopDiscoverAll(entry.tabId);
      sendState(entry);
      return;
    case 'scan_page': {
      const tab = await chrome.tabs.get(entry.tabId);
      enrichTab(entry.tabId).catch(() => {});
      scheduleProbe(entry.tabId, tab.url, { force: true, refresh: true });
      return;
    }
    case 'force_reload':
      clearTab(entry.tabId);
      await chrome.tabs.reload(entry.tabId, { bypassCache: true });
      return;
    case 'open_tab':
      return openOrFocusTab(msg.url);
    case 'show_dir': {
      const dir = state.settings.download_dir || (await native.ensure()).default_download_dir;
      return native.request('reveal', { path: dir });
    }
    case 'helper_check':
      native.lastMissingAt = 0;
      // Ask again even when connected, so newly installed tools (e.g. aria2c) show up.
      native.info = null;
      native.helloPromise = null;
      await native.check();
      broadcast();
      return native.snapshot();
    case 'clear_log':
      return native.request('clear_log', {}, 30_000);
    case 'update_ytdlp': {
      native.hold('update');
      try {
        const res = await native.request('update_ytdlp', {}, 5 * 60_000);
        native.info = null;
        native.helloPromise = null; // or check() would keep the old answer and leave info empty
        await native.check();
        broadcast();
        return res;
      } finally {
        native.release('update');
      }
    }
    case 'choose_folder': {
      const res = await native.request('choose_folder', { initial: state.settings.download_dir || native.info?.default_download_dir || '', title: 'Choose the download folder' }, 10 * 60_000);
      if (res?.path) await setSettings({ download_dir: res.path });
      return res;
    }
    case 'reset_settings':
      await configureDiscord(null);
      await resetSettings();
      return;
    case 'restart':
      chrome.runtime.reload();
      return;
    default:
      throw new Error(`Unknown command ${msg.cmd}`);
  }
}

async function openOrFocusTab(url) {
  if (!url) return;
  const tabs = await chrome.tabs.query({});
  const found = tabs.find((t) => t.url === url);
  if (found) {
    await chrome.tabs.update(found.id, { active: true });
    await chrome.windows.update(found.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// The inline button can only select an X GIF detected in its own top-level
// tab. The page never supplies a download path, headers or a native command.
async function saveXGif(sender, url, discord) {
  const id = xGifId(url);
  if (!id || sender.frameId !== 0 || !sender.tab || !isXPage(sender.url)) throw new Error('Invalid X GIF.');
  const tab = getTab(sender.tab.id);
  tab.url = sender.url;
  tab.incognito = !!sender.tab.incognito;
  await enrichTab(tab.id);
  const media = [...tab.media.values()].find(m => m.gif && xGifId(m.url) === id);
  if (!media) throw new Error('Play this GIF and try again.');
  return saveGif(media, { discord });
}

// ---- One-shot messages from the X button and extension pages ----------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || sender.id !== chrome.runtime.id) return;
  if (msg.type === 'offscreen_copy') return; // handled by the offscreen document
  const run = async () => {
    await readyPromise;
    if (msg.type === 'x_gif_options' && sender.frameId === 0 && isXPage(sender.url)) {
      return { discord: state.discordConfigured };
    }
    if (msg.type === 'save_x_gif') return saveXGif(sender, msg.url, msg.discord === true);
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('Extension page required.');
    switch (msg.type) {
      case 'native':
        return native.request(msg.cmd, msg.args || {}, msg.cmd === 'choose_folder' || msg.cmd === 'choose_save_path' ? 600_000 : 60_000);
      case 'get_media': {
        const m = findMedia(msg.tab_id != null ? Number(msg.tab_id) : null, msg.media_hash);
        return m ? { ...m, cookie_header: m.cookie_header ? '(hidden)' : null } : null;
      }
      case 'redownload':
        return redownloadHistory(msg.entry);
      case 'open_tab':
        return openOrFocusTab(msg.url);
      case 'helper_status':
        return native.snapshot();
      default:
        throw new Error(`Unknown message ${msg.type}`);
    }
  };
  run()
    .then((result) => sendResponse({ ok: true, result: result ?? null }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
