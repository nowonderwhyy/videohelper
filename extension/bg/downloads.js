// Download jobs: build a job from a detected media, queue it (max concurrent), hand it to the
// local helper, track progress events, and record results (panel, history, notifications).

import { state, broadcast, addNotification, findMedia } from './state.js';
import { native } from './native.js';
import { cookiesFor, nameFor } from './detector.js';
import { addHistoryEntry, setSettings } from '../lib/settings.js';
import { randomId, hostnameOf, baseDomain, formatBytes, partLabel, mediaUrl, mediaHeaders } from '../lib/util.js';
import { sanitizeFilename, sanitizeSubdir } from '../lib/smartnaming.js';

const ACTIVE = new Set(['starting', 'downloading', 'processing', 'recording']);
// Paused and interrupted downloads keep their partial files and wait for Resume, Stop or Remove.
// They don't count toward "Downloads at the same time".
const WAITING = new Set(['paused', 'interrupted']);

// Downloads that can be paused and continued later (not live recordings or conversions).
export function isResumable(job) {
  // Parts are cut by ffmpeg, which can't continue a stopped run.
  return job.kind === 'ytdlp' && !job.request?.section;
}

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
  if (media.type === 'http') return variant?.extension || media.extension || 'mp4';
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

// Downloads running at the same time must not write the same file: the videos of a page often get
// the same name, and the helper only checks the files already on disk. Adds " [2]", " [3]"...
function freeName(dir, name) {
  const key = (d) => String(d || '').toLowerCase().replace(/[\\/]+$/, '');
  const taken = new Set(
    [...state.jobs.values()]
      .filter((j) => j.request && !j.request.save_path && key(j.request.output_dir) === key(dir))
      .map((j) => String(j.request.filename || '').toLowerCase()),
  );
  let out = name;
  for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${name} [${i}]`;
  return out;
}

function downloadCookies(url, media) {
  const urls = media.type === 'http' || media.live || media.kind === 'live' ? [url] : [url, media.page_url];
  return cookiesFor(urls, media.incognito, media.tab_id);
}

// Build the job request sent to the helper.
async function buildRequest(media, { action, variantIndex, filename, savePath, section }) {
  const s = state.settings;
  const variant = media.variants?.[variantIndex ?? media.selected ?? 0] || null;
  const audioOnly = action === 'download_audio' || !!variant?.audio_only;
  const ext = outputExtension(media, action, variant);
  const base = await defaultDir();
  const outputDir = joinPath(base, sanitizeSubdir(s.download_subdir || ''), media.subdir || '');
  const liveChild = media.live && media.type === 'hls' && variant?.url && !variant.separate_audio;
  const url = liveChild ? variant.url : mediaUrl(media, variant);
  const cookies = await downloadCookies(url, media);
  const headers = mediaHeaders(media.headers, media.url, url);
  const isYouTube = /youtube/i.test(media.extractor || '') || isYouTubePage(media.page_url);
  const part = partOf(section);
  let format = null;
  if (media.type !== 'http' && !liveChild) format = audioOnly ? audioOnlyFormat(media, variant) : withAudioLanguages(variant?.format || null);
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
    filename: (() => {
      const name = part ? partName(filename || media.filename || 'video', part) : sanitizeFilename(filename || media.filename || 'video');
      return savePath ? name : freeName(outputDir, name);
    })(),
    ext,
    save_path: savePath || null,
    headers,
    cookies,
    cookie_header: url === media.url ? media.cookie_header || null : null,
    subtitles: s.subtitle_languages?.length ? s.subtitle_languages : [],
    section: part,
    ...speedOptions(s),
    ...extraOptions({ youtube: isYouTube, analysed: media.type === 'ytdlp' }, s),
  };
}

// Settings → Download speed: connections per file (aria2c) and stream pieces fetched at once.
function speedOptions(s = state.settings) {
  const n = Math.max(1, Math.min(16, Number(s.connections_per_download) || 1));
  return { connections: n, concurrent_fragments: n, use_aria2c: s.use_aria2c !== false };
}

// ---- extras: download part, speed limit, file details ----------------------------------

function isYouTubePage(url) {
  return /(^|\.)youtube\.com$|youtu\.be$/i.test(hostnameOf(url));
}

// Settings → Limit download speed (each download) and "Limit YouTube downloads to 4 MB/s";
// "Add title, chapters and cover art to files" (only sites yt-dlp analyses have those details).
function extraOptions({ youtube, analysed }, s = state.settings) {
  const limits = [Number(s.speed_limit) || 0, youtube && s.youtube_throttle ? 4 : 0].filter((n) => n > 0);
  return {
    rate_limit: limits.length ? `${Math.min(...limits)}M` : null,
    embed_metadata: !!analysed && s.embed_metadata !== false,
  };
}

// "Download part": { start, end, precise } in seconds, or null for the whole video.
function partOf(section) {
  if (!section) return null;
  const start = section.start == null || section.start === '' ? 0 : Number(section.start);
  const end = Number(section.end);
  if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start)) {
    throw new Error('The start and end of the part aren’t valid.');
  }
  return { start, end, precise: !!section.precise };
}

// "My video" -> "My video (1m30s–2m45s)" (not twice when a part is retried).
function partName(name, part) {
  const tag = ` (${partLabel(part.start, part.end)})`;
  let base = String(name);
  const at = base.lastIndexOf(tag);
  if (at >= 0 && /^(\.\w{1,5})?$/.test(base.slice(at + tag.length))) base = base.slice(0, at);
  return `${sanitizeFilename(base, 190 - tag.length)}${tag}`;
}

const sectionKey = (section) => (section ? `${section.start}-${section.end}` : '');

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
    is_part: !!request.section, // "Download part": can't be paused
    output_kind: request.audio_only && action === 'download_audio' ? 'audio' : 'video',
    quality_label: request.audio_only ? `${String(request.audio_format || 'mp3').toUpperCase()} audio` : variant?.label || null,
    size_estimate: request.audio_only ? null : variant ? variant.size || null : media.size || null,
    incognito: !!media.incognito,
    created_at: Date.now(),
    request,
  };
}

// Entry point for every "download" style action (panel, context menu, keyboard).
export async function startMediaAction(media, { action, variantIndex, filename, section } = {}) {
  action = action || actionFor(media);
  if (media.has_drm) throw new Error('This media is DRM protected. VideoHelper does not download DRM content.');
  if (variantIndex != null && !media.variants?.[variantIndex]) throw new Error('That quality is no longer available.');
  if (action === 'copy') return { copy: mediaUrl(media, media.variants?.[variantIndex ?? media.selected]) };
  if (section && media.live) throw new Error('Live streams can’t be downloaded in parts.');
  const part = partOf(section); // "Download part…"
  // Freeze the choice before awaiting a folder picker or cookie lookup. The
  // panel and a later player scan can both change the card in the meantime.
  media = { ...media, selected: variantIndex ?? media.selected ?? 0 };
  // A double click (or the shortcut pressed twice) must not start the same download twice.
  const kind = action === 'download_audio' ? 'audio' : 'video';
  const running = [...state.jobs.values()].find(
    (j) => j.media_hash === media.hash && j.tab_id === media.tab_id && j.output_kind === kind
      && (media.type === 'http' ? j.request?.url === mediaUrl(media) : j.variant_index === media.selected)
      && sectionKey(j.request?.section) === sectionKey(part),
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
  const request = await buildRequest(media, { action: action === 'download_as' ? 'download' : action, variantIndex: media.selected, filename: media.filename, savePath, section: part });
  const job = jobFromMedia(media, request, action, media.variants?.[media.selected || 0]);
  state.jobs.set(job.job_id, job);
  broadcast();
  pump();
  return { job_id: job.job_id };
}

// ---- Batches: several downloads at once (videos picked in the panel, playlists) ------

const batches = new Map(); // batch_id -> { title, done, failed, path, incognito }
const batchPaths = new Map(); // notification id -> a downloaded file, for "Show in folder"

// Videos picked in the panel: each with its chosen quality and the default action.
export async function startBatch(tabId, hashes = []) {
  const tab = state.tabs.get(tabId);
  const list = [...new Set(hashes)].map((h) => tab?.media.get(h)).filter(Boolean);
  if (!list.length) throw new Error('These videos are no longer in the list.');
  const batchId = randomId('b_');
  const ids = [];
  let already = 0;
  let error = null;
  for (const media of list) {
    let action = actionFor(media);
    if (action === 'download_as' || action === 'copy') action = 'download'; // no Save As dialog for each file
    try {
      const res = await startMediaAction(media, { action });
      if (res?.duplicate) already++;
      else if (res?.job_id && state.jobs.has(res.job_id)) {
        Object.assign(state.jobs.get(res.job_id), { batch_id: batchId, batch_title: '' });
        ids.push(res.job_id);
      }
    } catch (e) {
      error ??= String(e.message || e);
    }
  }
  // A single download keeps its own notification (with Play).
  if (ids.length === 1) delete state.jobs.get(ids[0])?.batch_id;
  return { started: ids.length, already, error };
}

// Playlist videos are not analysed one by one: the format asks for the chosen height at most.
function playlistFormat(quality) {
  if (quality === 'audio') return audioOnlyFormat({ type: 'ytdlp' }, null);
  const height = Number(quality) || 0;
  if (!height) return withAudioLanguages('bv*+ba/b');
  return withAudioLanguages(`bv*[height<=${height}]+ba/b[height<=${height}]/wv*+ba/w`);
}

// quality: 'audio', a height (1080, 720...) or null for the best. indexes: the videos to get (all when null).
export async function startPlaylist(tabId, hash, { quality = null, indexes = null } = {}) {
  const pl = state.tabs.get(tabId)?.playlists?.find((p) => p.hash === hash);
  if (!pl) throw new Error('This playlist is no longer in the list.');
  const s = state.settings;
  const audio = quality === 'audio';
  const pick = Array.isArray(indexes) ? new Set(indexes.map(Number)) : null;
  const entries = pl.entries.filter((e) => !pick || pick.has(e.index));
  if (!entries.length) throw new Error('Choose at least one video.');
  const label = audio ? `${String(s.audio_format || 'mp3').toUpperCase()} audio` : Number(quality) ? `${Number(quality)}p` : 'Best';
  const ext = audio ? s.audio_format || 'mp3' : s.preferred_av_muxer || 'mp4';
  // Saved in a folder named after the playlist, as "01 - Title", "02 - Title"...
  const folder = sanitizeFilename(pl.title || 'Playlist', 100);
  const outputDir = joinPath(await defaultDir(), sanitizeSubdir(s.download_subdir || ''), nameFor(pl.url, pl.title).subdir, folder);
  const digits = Math.max(2, String(pl.total || pl.count || entries.length).length);
  // A second click (or the same videos picked again) doesn't queue them twice.
  const queued = new Set([...state.jobs.values()].filter((j) => j.quality_label === label).map((j) => j.media_hash));
  const batchId = randomId('b_');
  let started = 0;
  for (const e of entries) {
    const mediaHash = `${pl.hash}_${e.index}`;
    if (queued.has(mediaHash)) continue;
    const isYouTube = isYouTubePage(e.url);
    const request = {
      job_id: randomId('j_'),
      url: e.url,
      kind: 'ytdlp',
      format: playlistFormat(audio ? 'audio' : quality),
      format_sort: !audio && s.preferred_av_muxer === 'mp4' ? 'res,vcodec:h264,acodec:aac' : null,
      audio_only: audio,
      audio_format: s.audio_format || 'mp3',
      container: s.preferred_av_muxer || 'mp4',
      output_dir: outputDir,
      filename: freeName(outputDir, sanitizeFilename(`${String(e.index).padStart(digits, '0')} - ${nameFor(e.url, e.title).basename}`)),
      ext,
      save_path: null,
      headers: { 'User-Agent': navigator.userAgent, Referer: e.url },
      cookies: [],
      cookie_urls: [e.url, pl.page_url], // cookies are read when the download starts
      cookie_header: null,
      subtitles: s.subtitle_languages?.length ? s.subtitle_languages : [],
      ...speedOptions(s),
      ...extraOptions({ youtube: isYouTube, analysed: true }, s),
    };
    state.jobs.set(request.job_id, {
      job_id: request.job_id,
      media_hash: mediaHash,
      tab_id: tabId,
      action: audio ? 'download_audio' : 'download',
      kind: 'ytdlp',
      status: 'queued',
      progress: null,
      title: e.title,
      filename: request.filename,
      ext,
      page_url: e.url,
      favicon_url: pl.favicon_url || null,
      thumbnail_url: e.thumbnail || null,
      type: 'ytdlp',
      live: false,
      variant_index: 0,
      output_kind: audio ? 'audio' : 'video',
      quality_label: label,
      size_estimate: null,
      incognito: !!pl.incognito,
      created_at: Date.now(),
      request,
      batch_id: batchId,
      batch_title: pl.title || 'Playlist',
      playlist_hash: pl.hash,
    });
    started++;
  }
  if (started) {
    broadcast();
    pump();
  }
  return { started, already: entries.length - started };
}

// "Stop all": the waiting downloads of a batch and the running ones.
export function stopBatch(batchId) {
  batches.delete(batchId);
  for (const job of [...state.jobs.values()]) if (job.batch_id === batchId) stopJob(job.job_id);
}

// One desktop notification for a whole batch, when its last download ends.
function batchJobEnded(job, entry) {
  if (!job.batch_id) return;
  const b = batches.get(job.batch_id) || { title: job.batch_title || '', done: 0, failed: 0, path: '', incognito: !!job.incognito };
  batches.set(job.batch_id, b);
  if (entry.status === 'finished') {
    b.done++;
    b.path = entry.path || b.path;
  } else b.failed++;
  if ([...state.jobs.values()].some((j) => j.batch_id === job.batch_id)) return;
  batches.delete(job.batch_id);
  const s = state.settings;
  if (!(b.incognito ? s.show_desktop_notifications_private : s.show_desktop_notifications)) return;
  const what = b.title ? 'video' : 'file';
  const summary = [b.done ? `${b.done} ${what}${b.done === 1 ? '' : 's'} saved` : '', b.failed ? `${b.failed} failed` : ''].filter(Boolean).join(' · ');
  const id = `batch:${job.batch_id}`;
  if (b.path) batchPaths.set(id, b.path);
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/logo-128.png'),
    title: !b.done ? 'Downloads failed' : b.title ? 'Playlist downloaded' : 'Downloads complete',
    message: b.title || summary,
    contextMessage: b.title ? summary : '',
    ...(b.path ? { buttons: [{ title: 'Show in folder' }] } : {}),
    priority: b.failed ? 1 : 0,
  }).catch(() => {});
}

function onBatchNotification(nid) {
  if (!nid.startsWith('batch:')) return;
  const path = batchPaths.get(nid);
  if (path) native.request('reveal', { path }).catch(() => {});
  batchPaths.delete(nid);
  chrome.notifications.clear(nid);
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
  job.launched = false;
  native.hold(`job:${job.job_id}`);
  broadcast();
  try {
    if (job.kind === 'reencode') {
      await native.request('reencode', { job_id: job.job_id, input: job.request.input }, 30_000);
    } else {
      // Playlist videos: the browser's cookies are read now, not when they were queued.
      if (job.request.cookie_urls) job.request.cookies = await cookiesFor(job.request.cookie_urls, job.incognito, job.tab_id);
      // resume: continue the partial files of an earlier run of this job.
      // private: from a private window, so the helper keeps nothing after a failure.
      await native.request('download', { ...job.request, resume: !!job.resume, private: !!job.incognito }, 60_000);
    }
    job.launched = true;
    // Stop or Pause pressed while the helper was still starting it.
    if (state.jobs.get(job.job_id) !== job) return;
    if (job.stopping) native.request('cancel', { job_id: job.job_id }, 30_000).catch(() => {});
    else if (job.pausing) sendPause(job);
  } catch (e) {
    if (state.jobs.get(job.job_id) !== job || job.status !== 'starting') return; // e.g. interrupted meanwhile
    const missing = native.status === 'missing';
    failJob(job, missing ? 'The local helper isn’t installed. Run helper\\install.bat, then try again.' : String(e.message || e), '');
  }
}

// Pause: stop the download but keep what it downloaded so far; Resume continues from there.
export function pauseJob(jobId) {
  const job = state.jobs.get(jobId);
  if (!job || !isResumable(job) || job.stopping || job.pausing) return;
  if (job.status === 'queued') {
    job.status = 'paused';
    broadcast();
    return;
  }
  if (!ACTIVE.has(job.status)) return;
  job.pausing = true;
  broadcast();
  if (job.launched) sendPause(job);
}

function sendPause(job) {
  const undo = () => {
    job.pausing = false;
    broadcast();
  };
  native.request('pause', { job_id: job.job_id }, 30_000).then((res) => {
    if (!res?.running) undo(); // it ended just now; its end event follows
  }, undo);
}

// Resume a paused or interrupted download. Cookies are never kept with it, so they are
// collected again from the browser (as for a new download).
export async function resumeJob(jobId) {
  const job = state.jobs.get(jobId);
  if (!job || !WAITING.has(job.status)) return;
  const request = job.request || {};
  if (!request.url) throw new Error('Nothing to resume.');
  let tabOpen = false;
  if (job.tab_id != null) tabOpen = await chrome.tabs.get(job.tab_id).then(() => true, () => false);
  const media = tabOpen ? findMedia(job.tab_id, job.media_hash) : null;
  if (media && media.url === request.url && !request.cookie_header) request.cookie_header = media.cookie_header || null;
  // A private window's cookies are only reachable through its tab.
  request.cookies = job.incognito && !tabOpen ? [] : await downloadCookies(request.url, job);
  if (state.jobs.get(jobId) !== job || !WAITING.has(job.status)) return; // removed meanwhile
  job.request = request;
  job.resume = true;
  job.status = 'queued';
  broadcast();
  pump();
}

// Delete the partial files the helper keeps for a paused, interrupted or failed download.
function discardPartials(job) {
  const r = job.request || {};
  native.request('discard', { job_id: job.job_id, output_dir: r.output_dir || null, save_path: r.save_path || null }, 30_000).catch(() => {});
}

// The last private window closed: its paused downloads go, with their partial files.
export function dropPrivateJobs() {
  const gone = [...state.jobs.values()].filter((j) => j.incognito && WAITING.has(j.status));
  for (const job of gone) {
    state.jobs.delete(job.job_id);
    if (job.resume) discardPartials(job);
  }
  if (gone.length) broadcast();
}

export function stopJob(jobId) {
  const job = state.jobs.get(jobId);
  if (!job) return;
  if (job.status === 'queued' || WAITING.has(job.status)) {
    state.jobs.delete(jobId);
    if (job.resume) discardPartials(job);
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
      if (!ACTIVE.has(job.status)) continue;
      if (job.stopping && !evt.missing) {
        state.jobs.delete(job.job_id);
        native.release(`job:${job.job_id}`);
        discardPartials(job);
      } else if (isResumable(job) && !evt.missing) {
        // The helper keeps the partial files: show it as interrupted, ready to resume.
        job.status = job.pausing ? 'paused' : 'interrupted';
        job.pausing = false;
        job.resume = true;
        job.progress = { ...(job.progress || {}), speed: null, eta: null };
        native.release(`job:${job.job_id}`);
      } else {
        failJob(job, evt.missing ? 'The local helper is not installed. Run helper\\install.bat.' : 'The local helper stopped unexpectedly.', evt.error || '');
      }
    }
    broadcast();
    pump();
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
    case 'job_paused': {
      native.release(`job:${job.job_id}`);
      if (job.stopping) {
        // Stop pressed while it was pausing: delete what it kept.
        state.jobs.delete(job.job_id);
        discardPartials(job);
        broadcast();
        pump();
        break;
      }
      const p = job.progress || {};
      job.status = 'paused';
      job.pausing = false;
      job.resume = true;
      job.progress = { ...p, downloaded: evt.downloaded ?? p.downloaded ?? null, total: evt.total ?? p.total ?? null, percent: evt.percent ?? p.percent ?? null, speed: null, eta: null };
      broadcast();
      pump();
      break;
    }
    case 'job_finished':
      finishJob(job, evt);
      break;
    case 'job_failed':
      failJob(job, evt.error || 'Download failed', evt.log_tail || '', !!evt.resumable);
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
  batchJobEnded(job, entry);
  if (show && !job.batch_id) {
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

// resumable: the helper kept what was downloaded, so Retry continues it.
function failJob(job, error, logTail, resumable = false) {
  state.jobs.delete(job.job_id);
  native.release(`job:${job.job_id}`);
  const entry = completedFrom(job, { status: 'failed', error, log_tail: logTail || '', resumable });
  state.completed.unshift(entry);
  state.completed = state.completed.slice(0, 50);
  const s = state.settings;
  batchJobEnded(job, entry);
  if ((job.incognito ? s.show_desktop_notifications_private : s.show_desktop_notifications) && !job.batch_id) {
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
        ? `${/[.!?]$/.test(error) ? error : `${error}.`} If it keeps failing, update yt-dlp (Settings → Local helper → Update yt-dlp).`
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
  if (media?.has_drm) throw new Error('This media is DRM protected.');
  if (c.resumable && c.request?.url) {
    // Continue from the partial files the helper kept: same job id and request, fresh cookies.
    request = { ...c.request, job_id: c.job_id };
  } else if (media && c.type !== 'http') {
    const index = media.variants.findIndex(v => v.label === c.quality_label);
    request = await buildRequest(media, { action: c.action === 'download_as' ? 'download' : c.action, variantIndex: index >= 0 ? index : media.selected, filename: c.filename, section: c.request?.section });
  } else {
    // Direct files keep the URL that failed, even if the picker has changed.
    request = { ...(c.request || {}), ...speedOptions(), ...extraOptions({ youtube: isYouTubePage(c.page_url), analysed: c.type === 'ytdlp' }), job_id: randomId('j_') };
  }
  if (!request.url) throw new Error('Nothing to retry.');
  if (!request.cookies || c.resumable || c.type === 'http') {
    request.cookies = await downloadCookies(request.url, c);
    request.cookie_header = media?.url === request.url ? media.cookie_header || null : null;
  }
  if (!completedById(id)) return; // already retried (double click)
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
    resume: !!c.resumable,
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
    ...extraOptions({ youtube: isYouTubePage(entry.origin_url), analysed: entry.media_type === 'ytdlp' }),
    url,
    job_id: randomId('j_'),
    save_path: null,
  };
  if (request.kind === 'live') request.kind = 'ytdlp';
  request.cookies = await downloadCookies(url, { type: entry.media_type, page_url: entry.origin_url, incognito: false, tab_id: -1 });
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
    if (c.resumable) discardPartials(c);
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
  for (const c of state.completed) if (c.resumable) discardPartials(c);
  state.completed = [];
  state.notifications = state.notifications.filter((n) => !n.retry_id);
  broadcast();
}

export function initDownloads() {
  native.onEvent(handleNativeEvent);
  chrome.notifications.onClicked.addListener(onBatchNotification);
  chrome.notifications.onButtonClicked.addListener(onBatchNotification);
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
