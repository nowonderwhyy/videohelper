// Download jobs: build a job from a detected media, queue it (max concurrent), hand it to the
// local helper, track progress events, and record results (panel, history, notifications).

import { state, broadcast, addNotification, findMedia } from './state.js';
import { native } from './native.js';
import { cookiesFor } from './detector.js';
import { addHistoryEntry, setSettings } from '../lib/settings.js';
import { randomId, hostnameOf, baseDomain, formatBytes } from '../lib/util.js';
import { sanitizeFilename, sanitizeSubdir } from '../lib/smartnaming.js';

const ACTIVE = new Set(['starting', 'downloading', 'processing', 'recording']);

function joinPath(...parts) {
  const clean = parts.filter((p) => p != null && String(p).trim() !== '').map((p, i) => {
    let s = String(p).replace(/\//g, '\\');
    if (i > 0) s = s.replace(/^\\+/, '');
    return s.replace(/\\+$/, '');
  });
  return clean.join('\\');
}

export function actionFor(media) {
  const s = state.settings;
  const host = baseDomain(hostnameOf(media.page_url));
  return s.default_action_per_hostname?.[host] || s.default_action || 'download';
}

export function outputExtension(media, action, variant) {
  const s = state.settings;
  const audioOnly = action === 'download_audio' || variant?.audio_only;
  if (audioOnly) {
    if (media.type === 'http' && media.audio_source && action !== 'download_audio') return media.extension || s.audio_format;
    return s.audio_format || 'mp3';
  }
  if (media.type === 'http') return media.extension || 'mp4';
  if (media.live) return s.preferred_av_muxer === 'mkv' ? 'mkv' : 'mp4';
  return s.preferred_av_muxer || 'mp4';
}

function withAudioLanguages(format) {
  const s = state.settings;
  if (!format || s.prefer_original_audio || !s.audio_languages?.length) return format;
  const out = [];
  for (const part of format.split('/')) {
    if (part.endsWith('+ba')) {
      for (const lang of s.audio_languages) out.push(`${part}[language^=${lang}]`);
    }
    out.push(part);
  }
  return out.join('/');
}

// Audio only: prefer a separate audio track (in the preferred languages), otherwise extract the
// audio from the quality the user selected.
function audioOnlyFormat(media, variant) {
  const s = state.settings;
  const langs = !s.prefer_original_audio && s.audio_languages?.length ? s.audio_languages : [];
  const audio = [...langs.map((l) => `ba[language^=${l}]`), 'ba'];
  const fallback = media.type === 'ytdlp' ? 'b' : variant?.format || 'b';
  return [...audio, fallback].join('/');
}

async function defaultDir() {
  if (state.settings.download_dir) return state.settings.download_dir;
  const info = await native.ensure();
  return info.default_download_dir;
}

// Build the job request sent to the helper.
async function buildRequest(media, { action, variantIndex, filename, savePath }) {
  const s = state.settings;
  const variant = media.variants?.[variantIndex ?? media.selected ?? 0] || null;
  const audioOnly = action === 'download_audio' || !!variant?.audio_only;
  const ext = outputExtension(media, action, variant);
  const base = await defaultDir();
  const outputDir = joinPath(base, sanitizeSubdir(s.download_subdir || ''), media.subdir || '');
  let url = media.type === 'ytdlp' ? media.url || media.page_url : media.url;
  if (media.live && media.type === 'hls' && variant?.url && !variant.separate_audio) url = variant.url;
  const urls = [url, media.page_url].filter(Boolean);
  const cookies = await cookiesFor(urls, media.incognito, media.tab_id);
  const isYouTube = /youtube/i.test(media.extractor || '') || /(^|\.)youtube\.com$|youtu\.be$/i.test(hostnameOf(media.page_url));
  let format = null;
  if (media.type !== 'http') format = audioOnly ? audioOnlyFormat(media, variant) : withAudioLanguages(variant?.format || null);
  return {
    job_id: randomId('j_'),
    url,
    kind: media.live ? 'live' : 'ytdlp',
    format,
    format_sort: media.type === 'ytdlp' && s.preferred_av_muxer === 'mp4' ? 'vcodec:h264,acodec:aac' : null,
    audio_only: audioOnly,
    audio_format: s.audio_format || 'mp3',
    container: s.preferred_av_muxer || 'mp4',
    output_dir: outputDir,
    filename: sanitizeFilename(filename || media.filename || 'video'),
    ext,
    save_path: savePath || null,
    headers: Object.fromEntries(Object.entries(media.headers || {}).filter(([, v]) => v)),
    cookies,
    cookie_header: media.cookie_header || null,
    subtitles: s.subtitle_languages?.length ? s.subtitle_languages : [],
    rate_limit: isYouTube && s.youtube_throttle ? '4M' : null,
    ...speedOptions(s),
  };
}

// Settings → Download speed: connections per file (aria2c) and stream pieces fetched at once.
function speedOptions(s = state.settings) {
  const n = Math.max(1, Math.min(16, Number(s.connections_per_download) || 1));
  return { connections: n, concurrent_fragments: n, use_aria2c: s.use_aria2c !== false };
}

function jobFromMedia(media, request, action, variant) {
  return {
    job_id: request.job_id,
    media_hash: media.hash,
    tab_id: media.tab_id,
    action,
    kind: request.kind,
    status: 'queued',
    progress: null,
    title: media.title || media.page_title || media.filename,
    filename: request.save_path ? request.save_path.split(/[\\/]/).pop().replace(/\.[^.]+$/, '') : request.filename,
    ext: request.ext,
    page_url: media.page_url,
    favicon_url: media.favicon_url || null,
    thumbnail_url: media.thumbnail_url || null,
    type: media.type,
    live: !!media.live,
    variant_index: media.selected || 0,
    output_kind: request.audio_only && action === 'download_audio' ? 'audio' : 'video',
    quality_label: request.audio_only ? `${String(request.audio_format || 'mp3').toUpperCase()} audio` : variant?.label || null,
    size_estimate: request.audio_only ? null : variant?.size || media.size || null,
    incognito: !!media.incognito,
    created_at: Date.now(),
    request,
  };
}

// Entry point for every "download" style action (panel, context menu, keyboard).
export async function startMediaAction(media, { action, variantIndex, filename } = {}) {
  action = action || actionFor(media);
  if (media.has_drm) throw new Error('This media is DRM protected. VideoHelper does not download DRM content.');
  if (action === 'copy') return { copy: media.type === 'ytdlp' ? media.url : media.url };
  if (variantIndex != null) media.selected = variantIndex;
  // A double click (or the shortcut pressed twice) must not start the same download twice.
  const kind = action === 'download_audio' ? 'audio' : 'video';
  const running = [...state.jobs.values()].find(
    (j) => j.media_hash === media.hash && j.tab_id === media.tab_id && j.variant_index === (media.selected || 0) && j.output_kind === kind,
  );
  if (running && action !== 'download_as') return { job_id: running.job_id, duplicate: true };
  if (filename) {
    media.filename = sanitizeFilename(filename);
    media.user_renamed = true;
  }
  let savePath = null;
  if (action === 'download_as') {
    const variant = media.variants?.[media.selected || 0];
    const ext = outputExtension(media, 'download', variant);
    const dir = joinPath(await defaultDir(), sanitizeSubdir(state.settings.download_subdir || ''), media.subdir || '');
    const res = await native.request('choose_save_path', { initial_dir: dir, filename: `${media.filename || 'video'}.${ext}`, title: 'Save video as' }, 10 * 60_000);
    if (!res?.path) return { cancelled: true };
    savePath = res.path;
  }
  const request = await buildRequest(media, { action: action === 'download_as' ? 'download' : action, variantIndex: media.selected, filename: media.filename, savePath });
  const job = jobFromMedia(media, request, action, media.variants?.[media.selected || 0]);
  state.jobs.set(job.job_id, job);
  broadcast();
  pump();
  return { job_id: job.job_id };
}

export function pump() {
  const max = Math.max(1, Number(state.settings.max_concurrent_downloads) || 1);
  let active = [...state.jobs.values()].filter((j) => ACTIVE.has(j.status)).length;
  for (const job of state.jobs.values()) {
    if (active >= max) break;
    if (job.status !== 'queued') continue;
    active++;
    launch(job);
  }
}

async function launch(job) {
  job.status = 'starting';
  job.started_at = Date.now();
  native.hold(`job:${job.job_id}`);
  broadcast();
  try {
    if (job.kind === 'reencode') {
      await native.request('reencode', { job_id: job.job_id, input: job.request.input }, 30_000);
    } else {
      await native.request('download', job.request, 60_000);
    }
  } catch (e) {
    const missing = native.status === 'missing';
    failJob(job, missing ? 'The local helper isn’t installed. Run helper\\install.bat, then try again.' : String(e.message || e), '');
  }
}

export function stopJob(jobId) {
  const job = state.jobs.get(jobId);
  if (!job) return;
  if (job.status === 'queued') {
    state.jobs.delete(jobId);
    broadcast();
    return;
  }
  job.stopping = true;
  broadcast();
  native.request('cancel', { job_id: jobId }, 30_000).catch(() => {
    // Helper gone: treat as cancelled.
    state.jobs.delete(jobId);
    native.release(`job:${jobId}`);
    broadcast();
  });
}

// ---- Helper events --------------------------------------------------------------

export function handleNativeEvent(evt) {
  if (evt.event === '__disconnected') {
    for (const job of [...state.jobs.values()]) {
      if (ACTIVE.has(job.status)) {
        failJob(job, evt.missing ? 'The local helper is not installed. Run helper\\install.bat.' : 'The local helper stopped unexpectedly.', evt.error || '');
      }
    }
    broadcast();
    return;
  }
  const job = evt.job_id ? state.jobs.get(evt.job_id) : null;
  if (!job) return;
  switch (evt.event) {
    case 'job_progress': {
      job.status = evt.phase === 'processing' ? 'processing' : evt.phase === 'recording' ? 'recording' : 'downloading';
      job.progress = {
        downloaded: evt.downloaded ?? null,
        total: evt.total ?? null,
        speed: evt.speed ?? null,
        eta: evt.eta ?? null,
        percent: evt.percent ?? null,
        fragment_index: evt.fragment_index ?? null,
        fragment_count: evt.fragment_count ?? null,
        elapsed: evt.elapsed ?? null,
      };
      broadcast();
      break;
    }
    case 'job_finished':
      finishJob(job, evt);
      break;
    case 'job_failed':
      failJob(job, evt.error || 'Download failed', evt.log_tail || '');
      break;
    case 'job_cancelled':
      state.jobs.delete(job.job_id);
      native.release(`job:${job.job_id}`);
      broadcast();
      pump();
      break;
  }
}

function completedFrom(job, fields) {
  const { cookies, cookie_header, ...safeRequest } = job.request || {};
  return {
    id: `c_${job.job_id}`,
    job_id: job.job_id,
    media_hash: job.media_hash,
    tab_id: job.tab_id,
    title: job.title,
    filename: job.filename,
    ext: job.ext,
    page_url: job.page_url,
    favicon_url: job.favicon_url,
    thumbnail_url: job.thumbnail_url,
    media_url: job.request?.url || null,
    type: job.type,
    kind: job.kind,
    action: job.action,
    quality_label: job.quality_label,
    incognito: job.incognito,
    request: safeRequest,
    timestamp: Date.now(),
    ...fields,
  };
}

async function finishJob(job, evt) {
  state.jobs.delete(job.job_id);
  native.release(`job:${job.job_id}`);
  const path = evt.path || '';
  const filename = evt.filename || path.split(/[\\/]/).pop() || job.filename;
  const dir = path ? path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))) : '';
  const entry = completedFrom(job, { status: 'finished', path, dir, size: evt.size ?? null, filename });
  state.completed.unshift(entry);
  state.completed = state.completed.slice(0, 50);
  broadcast();
  pump();

  state.settings.successful_downloads_count = (state.settings.successful_downloads_count || 0) + 1;
  setSettings({ successful_downloads_count: state.settings.successful_downloads_count }).catch(() => {});

  if (!job.incognito) {
    addHistoryEntry({
      id: `h_${job.job_id}`,
      path,
      filename,
      dir,
      size: evt.size ?? null,
      timestamp: Date.now(),
      origin_url: job.page_url || null,
      favicon_url: job.favicon_url || null,
      title: job.title || filename,
      media_url: job.request?.url || null,
      media_type: job.type,
      thumbnail_url: historyThumbnail(job),
      quality_label: job.quality_label,
      action: job.action,
      // Cookies are stripped; they are collected again from the browser on re-download.
      job_request: entry.request,
    }).catch(() => {});
  }

  const s = state.settings;
  const show = job.incognito ? s.show_desktop_notifications_private : s.show_desktop_notifications;
  if (show) {
    chrome.notifications.create(`done:${entry.id}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/logo-128.png'),
      title: job.kind === 'reencode' ? 'Conversion complete' : 'Download complete',
      message: filename,
      contextMessage: [formatBytes(evt.size), dir].filter(Boolean).join(' · '),
      buttons: [{ title: 'Play' }, { title: 'Show in folder' }],
      priority: 0,
    });
  }
}

// Web thumbnail, or the small preview frame made by the helper (HLS/DASH streams have no thumbnail).
function historyThumbnail(job) {
  if (job.thumbnail_url && !job.thumbnail_url.startsWith('data:')) return job.thumbnail_url;
  const image = job.media_hash ? state.previews.get(job.media_hash)?.image : null;
  return image && image.length < 80_000 ? image : null;
}

function failJob(job, error, logTail) {
  state.jobs.delete(job.job_id);
  native.release(`job:${job.job_id}`);
  const entry = completedFrom(job, { status: 'failed', error, log_tail: logTail || '' });
  state.completed.unshift(entry);
  state.completed = state.completed.slice(0, 50);
  const s = state.settings;
  if (job.incognito ? s.show_desktop_notifications_private : s.show_desktop_notifications) {
    // The panel is usually closed during a download, so say it outside the browser too.
    chrome.notifications.create(`fail:${entry.id}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/logo-128.png'),
      title: 'Download failed',
      message: `${job.filename}.${job.ext || ''}`.replace(/\.$/, ''),
      contextMessage: error.slice(0, 120),
      buttons: [{ title: 'Retry' }],
      priority: 1,
    }).catch(() => {});
  }
  const drm = /drm/i.test(error);
  // Sites like YouTube change often; an outdated yt-dlp is the usual cause of 403s there.
  const staleYtdlp = job.type === 'ytdlp' && /403|forbidden/i.test(error);
  addNotification({
    id: `fail_${job.job_id}`,
    level: 'error',
    title: 'Download failed',
    description: drm
      ? `${error} — DRM protected videos are not supported.`
      : staleYtdlp
        ? `${error} If it keeps failing, update yt-dlp (Settings → Local helper → Update yt-dlp).`
        : `${error}`,
    origin_url: job.page_url,
    favicon_url: job.favicon_url,
    details: `VideoHelper ${chrome.runtime.getManifest().version}\nPage: ${job.page_url}\nMedia: ${job.request?.url}\nType: ${job.type} ${job.quality_label || ''}\nError: ${error}\n\n${logTail || ''}`,
    retry_id: entry.id,
  });
  broadcast();
  pump();
}

// ---- Completed entry actions ------------------------------------------------------

function completedById(id) {
  return state.completed.find((c) => c.id === id) || null;
}

export async function retryCompleted(id) {
  const c = completedById(id);
  if (!c) return;
  const media = findMedia(c.tab_id, c.media_hash);
  let request;
  if (media && !media.has_drm) {
    request = await buildRequest(media, { action: c.action === 'download_as' ? 'download' : c.action, variantIndex: media.selected, filename: c.filename });
  } else {
    request = { ...(c.request || {}), ...speedOptions(), job_id: randomId('j_') };
    request.cookies = await cookiesFor([request.url, c.page_url], c.incognito, c.tab_id);
  }
  if (!request.url) throw new Error('Nothing to retry.');
  chrome.notifications.clear(`fail:${id}`);
  state.completed = state.completed.filter((x) => x.id !== id);
  state.notifications = state.notifications.filter((n) => n.retry_id !== id);
  const job = {
    job_id: request.job_id,
    media_hash: c.media_hash,
    tab_id: c.tab_id,
    action: c.action,
    kind: request.kind || 'ytdlp',
    status: 'queued',
    progress: null,
    title: c.title,
    filename: request.filename,
    ext: request.ext,
    page_url: c.page_url,
    favicon_url: c.favicon_url,
    thumbnail_url: c.thumbnail_url,
    type: c.type,
    live: request.kind === 'live',
    quality_label: c.quality_label,
    incognito: c.incognito,
    created_at: Date.now(),
    request,
  };
  state.jobs.set(job.job_id, job);
  broadcast();
  pump();
}

// Re-download from a history entry (history page).
export async function redownloadHistory(entry) {
  const base = entry.job_request || {};
  const url = base.url || entry.media_url;
  if (!url) throw new Error('This history entry has no media URL.');
  const request = {
    kind: 'ytdlp',
    format: null,
    audio_only: false,
    audio_format: state.settings.audio_format,
    container: state.settings.preferred_av_muxer,
    output_dir: base.output_dir || entry.dir || (await defaultDir()),
    filename: (entry.filename || 'video').replace(/\.[^.]+$/, ''),
    ext: (entry.filename || '').split('.').pop() || 'mp4',
    headers: base.headers || { 'User-Agent': navigator.userAgent, Referer: entry.origin_url || undefined },
    subtitles: [],
    ...base,
    ...speedOptions(),
    url,
    job_id: randomId('j_'),
    save_path: null,
  };
  if (request.kind === 'live') request.kind = 'ytdlp';
  request.cookies = await cookiesFor([url, entry.origin_url], false, -1);
  const job = {
    job_id: request.job_id,
    media_hash: null,
    tab_id: null,
    action: entry.action || 'download',
    kind: request.kind,
    status: 'queued',
    progress: null,
    title: entry.title,
    filename: request.filename,
    ext: request.ext,
    page_url: entry.origin_url,
    favicon_url: entry.favicon_url,
    thumbnail_url: entry.thumbnail_url,
    type: entry.media_type,
    live: false,
    quality_label: entry.quality_label,
    incognito: false,
    created_at: Date.now(),
    request,
  };
  state.jobs.set(job.job_id, job);
  broadcast();
  pump();
  return { job_id: job.job_id };
}

export async function reencodeCompleted(id) {
  const c = completedById(id);
  if (!c?.path) return;
  const jobId = randomId('j_');
  const job = {
    job_id: jobId,
    media_hash: c.media_hash,
    tab_id: c.tab_id,
    action: 'reencode',
    kind: 'reencode',
    status: 'queued',
    progress: null,
    title: c.title,
    filename: `${c.filename.replace(/\.[^.]+$/, '')} (compatible)`,
    ext: 'mp4',
    page_url: c.page_url,
    favicon_url: c.favicon_url,
    thumbnail_url: c.thumbnail_url,
    type: c.type,
    quality_label: c.quality_label,
    incognito: c.incognito,
    created_at: Date.now(),
    request: { job_id: jobId, input: c.path, url: c.media_url },
  };
  state.jobs.set(jobId, job);
  broadcast();
  pump();
}

export async function completedAction(id, what) {
  const c = completedById(id);
  if (!c) return;
  if (what === 'dismiss') {
    state.completed = state.completed.filter((x) => x.id !== id);
    broadcast();
    return;
  }
  if (!c.path) return;
  if (what === 'play') return native.request('open_file', { path: c.path });
  if (what === 'reveal') return native.request('reveal', { path: c.path });
  if (what === 'rm_file') {
    await native.request('delete_file', { path: c.path });
    state.completed = state.completed.filter((x) => x.id !== id);
    broadcast();
  }
}

export function clearCompleted() {
  state.completed = [];
  state.notifications = state.notifications.filter((n) => !n.retry_id);
  broadcast();
}

export function initDownloads() {
  native.onEvent(handleNativeEvent);
  chrome.notifications.onClicked.addListener((nid) => {
    if (nid.startsWith('done:')) {
      const c = completedById(nid.slice(5));
      if (c?.path) native.request('reveal', { path: c.path }).catch(() => {});
    } else if (nid.startsWith('fail:')) {
      const c = completedById(nid.slice(5));
      if (c?.page_url) openOrFocus(c.page_url);
    } else return;
    chrome.notifications.clear(nid);
  });
  chrome.notifications.onButtonClicked.addListener((nid, idx) => {
    if (nid.startsWith('done:')) {
      const c = completedById(nid.slice(5));
      if (c?.path) native.request(idx === 0 ? 'open_file' : 'reveal', { path: c.path }).catch(() => {});
    } else if (nid.startsWith('fail:')) {
      retryCompleted(nid.slice(5)).catch(() => {});
    } else return;
    chrome.notifications.clear(nid);
  });
}

async function openOrFocus(url) {
  const tabs = await chrome.tabs.query({});
  const found = tabs.find((t) => t.url === url);
  if (!found) return chrome.tabs.create({ url });
  await chrome.tabs.update(found.id, { active: true });
  await chrome.windows.update(found.windowId, { focused: true });
}
