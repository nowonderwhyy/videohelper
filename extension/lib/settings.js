// Settings schema shared by the background worker and every UI page.
// Everything lives in chrome.storage.local so it stays on this machine.

export const VERSION = chrome.runtime.getManifest().version;

export const DEFAULT_SETTINGS = Object.freeze({
  // What the big button does: 'download' | 'download_as' | 'download_audio' | 'copy'
  default_action: 'download',
  // Per-website override of default_action: { 'youtube.com': 'download_audio' }
  default_action_per_hostname: {},

  // Where the panel opens: 'popup' | 'sidebar'
  dockmode: 'popup',

  // Absolute local folder. '' means the helper's default (the user's Downloads folder).
  download_dir: '',
  // Optional sub folder inside download_dir, e.g. 'MyVideos'
  download_subdir: '',

  // Video quality picked by default: null = highest, else max height (1080, 720, 480)
  preferred_quality: 1080,
  // Container for merged audio+video: 'mp4' | 'mkv'
  preferred_av_muxer: 'mp4',
  // Audio-only output: 'mp3' | 'm4a'
  audio_format: 'mp3',
  max_concurrent_downloads: 4,
  // Faster downloads: connections per file (aria2c, when installed) / stream pieces at once.
  connections_per_download: 8,
  use_aria2c: true,
  // Max speed of each download in MB/s; 0 = no limit.
  speed_limit: 0,

  // Limit YouTube downloads to 4 MB/s (on top of speed_limit).
  youtube_throttle: false,
  // Title, chapters and cover art (audio) in files from sites yt-dlp analyses.
  embed_metadata: true,
  // Let the helper check for a newer yt-dlp once a day, while nothing is downloading.
  auto_update_ytdlp: true,
  prefer_original_audio: true,
  audio_languages: [],
  subtitle_languages: [],

  show_desktop_notifications: true,
  show_desktop_notifications_private: false,

  history_enabled: false,
  history_days: 30,
  show_transient_history: true,

  ui_theme: 'system', // 'system' | 'dark' | 'light'
  popup_size: 'medium', // 'small' | 'medium' | 'big'
  font_size: 'default', // 'default' | 'large' | 'verylarge'
  preview_mode: 'image', // 'none' | 'image' | 'video'

  use_context_menu: true,
  media_order: 'smart', // 'smart' | 'newest' | 'oldest'

  // Ask the local helper (yt-dlp) to analyse pages of supported sites automatically.
  auto_probe_sites: true,
  // Deep scan and individual links only. Never activate the original tab.
  browser_link_scan: true,
  active_player_scan: true,
  // Opt in because a player may save the last resolution tried.
  quality_option_scan: false,
  // Ignore direct media files smaller than this (filters out ads, sounds, thumbnails).
  min_file_size_kb: 300,

  hide_nomedia_box: true,
  agreed_tos: false,
  successful_downloads_count: 0,
});

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function setSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export async function resetSettings() {
  // Keep the terms acceptance so the user isn't asked again.
  const { agreed_tos } = await getSettings();
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, agreed_tos } });
}

export function onSettingsChanged(callback) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      callback({ ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) });
    }
  });
}

// ---- History -------------------------------------------------------------

export async function getHistory() {
  const { history } = await chrome.storage.local.get('history');
  return Array.isArray(history) ? history : [];
}

export async function setHistory(list) {
  await chrome.storage.local.set({ history: list });
}

export async function addHistoryEntry(entry) {
  const settings = await getSettings();
  if (!settings.history_enabled) return;
  const list = await getHistory();
  list.unshift(entry);
  await setHistory(pruneHistory(list, settings.history_days));
}

export function pruneHistory(list, days) {
  if (!days || days <= 0) return list;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  return list.filter((e) => (e.timestamp || 0) >= cutoff);
}

// ---- Theme helpers for UI pages -----------------------------------------

export function applyAppearance(settings, root = document.documentElement) {
  root.setAttribute('theme', settings.ui_theme || 'system');
  root.setAttribute('popup-size', settings.popup_size || 'medium');
  root.setAttribute('font-size', settings.font_size || 'default');
}
