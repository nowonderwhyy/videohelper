// Media detection: sniffs network responses for video/audio files and HLS/DASH manifests,
// asks the local helper (yt-dlp) to analyse pages of supported sites, enriches media with
// page title / thumbnail / smartnaming, and requests previews.

import { state, getTab, broadcast, sendPreview, readyPromise } from './state.js';
import { native } from './native.js';
import { collectPageInfo, playerSourceLists, sourceHeight, urlHeight } from './sources.js';
import { isHlsMaster, parseHlsMaster, parseHlsMedia, parseDash, hlsVariants, dashVariants, probeVariants, pickVariant, estimatedBytes } from './manifests.js';
import { hashString, hostnameOf, canFindQualities, mediaHeaders } from '../lib/util.js';
import { parseSmartnaming, findRule, applySmartnaming, sanitizeFilename, sanitizeSubdir, DEFAULT_SMARTNAMING_SOURCE } from '../lib/smartnaming.js';

// ---- Classification -----------------------------------------------------------

const HLS_TYPES = new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl', 'application/mpegurl', 'vnd.apple.mpegurl']);
const DASH_TYPES = new Set(['application/dash+xml']);
const SEGMENT_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'audio/mp2t', 'video/vnd.dlna.mpeg-tts', 'audio/aac', 'text/vtt']);
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|avi|wmv|3gp|ogv|mp3|m4a|ogg|oga|opus|wav|flac)$/i;
const SEGMENT_EXT = /\.(ts|m4s|m4f|m4v_\d+|cmfv|cmfa|aac|vtt|webvtt|key|srt|ttml|dfxp)$/i;
const CT_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov', 'video/x-flv': 'flv',
  'video/x-msvideo': 'avi', 'video/x-ms-wmv': 'wmv', 'video/3gpp': '3gp', 'video/ogg': 'ogv', 'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
};
const AUDIO_EXT = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac']);

// Ad / tracking / segment hosts we never report.
const BLOCKED_HOSTS = [
  'googlevideo.com', 'doubleclick.net', 'googlesyndication.com', '2mdn.net', 'imasdk.googleapis.com', 'googleadservices.com',
  'adnxs.com', 'advertising.com', 'moatads.com', 'spotxchange.com', 'springserve.com', 'teads.tv', 'innovid.com', 'tremorhub.com',
  'adsrvr.org', 'serving-sys.com', 'flashtalking.com', 'jwpltx.com', 'scorecardresearch.com', 'amazon-adsystem.com', 'adform.net',
  'smartadserver.com', 'pubmatic.com', 'rubiconproject.com', 'criteo.com', 'outbrain.com', 'taboola.com',
];

function isBlockedHost(host) {
  return BLOCKED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

// Pages yt-dlp handles better than network sniffing (titles, separate audio/video, signatures).
const PROBE_SITES = [
  /^https?:\/\/(www\.|m\.|music\.)?youtube\.com\/(watch\?|shorts\/|live\/)/i,
  /^https?:\/\/youtu\.be\/[\w-]+/i,
  /^https?:\/\/(www\.)?vimeo\.com\/(\d+|channels\/[^/]+\/\d+|[^/]+\/\d+)/i,
  /^https?:\/\/player\.vimeo\.com\/video\/\d+/i,
  /^https?:\/\/(www\.)?dailymotion\.com\/video\//i,
  /^https?:\/\/(www\.|mobile\.)?(twitter|x)\.com\/[^/]+\/status\/\d+/i,
  /^https?:\/\/(www\.|m\.)?tiktok\.com\/@[^/]+\/video\/\d+/i,
  /^https?:\/\/(www\.)?instagram\.com\/(p|reel|reels|tv)\/[\w-]+/i,
  /^https?:\/\/(www\.|m\.|web\.)?facebook\.com\/(.+\/videos\/|watch\/?\?v=|reel\/|share\/v\/)/i,
  /^https?:\/\/fb\.watch\//i,
  /^https?:\/\/(www\.|old\.)?reddit\.com\/r\/[^/]+\/comments\//i,
  /^https?:\/\/(www\.)?twitch\.tv\/(videos\/\d+|[^/]+\/clip\/)/i,
  /^https?:\/\/clips\.twitch\.tv\//i,
  /^https?:\/\/soundcloud\.com\/[^/]+\/[^/?]+/i,
  /^https?:\/\/(www\.)?bilibili\.(com|tv)\/(video\/|[a-z]{2}\/video\/)/i,
  /^https?:\/\/(www\.)?streamable\.com\/[\w]+/i,
  /^https?:\/\/(www\.)?rumble\.com\/v[\w-]+/i,
  /^https?:\/\/[^/]+\.bandcamp\.com\/track\//i,
  /^https?:\/\/(www\.)?ted\.com\/talks\//i,
  /^https?:\/\/(www\.)?archive\.org\/details\//i,
  /^https?:\/\/(www\.)?odysee\.com\/@/i,
  /^https?:\/\/(www\.)?(vk\.com|vkvideo\.ru)\/(video|clip)/i,
  /^https?:\/\/(www\.)?ok\.ru\/video\/\d+/i,
  /^https?:\/\/(www\.)?kick\.com\/[^/]+\/(videos|clips)\//i,
  /^https?:\/\/(www\.)?loom\.com\/share\//i,
  /^https?:\/\/(www\.)?mixcloud\.com\/[^/]+\/[^/]+/i,
];

// Playlist pages: the helper lists their videos. A YouTube watch page with list= shows a video
// and its playlist, so it gets both.
const PLAYLIST_SITES = [
  /^https?:\/\/(www\.|m\.|music\.)?youtube\.com\/(playlist|watch)\?(.*&)?list=[\w-]+/i,
  /^https?:\/\/youtu\.be\/[\w-]+\?(.*&)?list=[\w-]+/i,
  /^https?:\/\/(www\.)?vimeo\.com\/(showcase|album)\/\d+/i,
  /^https?:\/\/soundcloud\.com\/[^/]+\/sets\/[^/?#]+/i,
  /^https?:\/\/[^/]+\.bandcamp\.com\/album\//i,
  /^https?:\/\/(www\.)?dailymotion\.com\/playlist\//i,
];

export function isPlaylistUrl(url) {
  return PLAYLIST_SITES.some((re) => re.test(url || ''));
}

// A playlist URL that also plays one of its videos.
function showsVideo(url) {
  return /youtube\.com\/watch\?(.*&)?v=[\w-]+/i.test(url || '') || /youtu\.be\/[\w-]+/i.test(url || '');
}

export function isProbeSite(url) {
  return PROBE_SITES.some((re) => re.test(url || '')) || isPlaylistUrl(url);
}

// Hosts whose sniffed traffic is only fragments; rely on the yt-dlp probe instead.
function sniffingUseless(pageUrl) {
  const h = hostnameOf(pageUrl);
  return /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|soundcloud\.com)$/i.test(h);
}

// ---- Request headers (Referer / Origin / Cookie of media requests) -------------

const requestHeaders = new Map(); // requestId -> {referer, origin, cookie, ua}

function rememberRequestHeaders(details) {
  const h = {};
  for (const { name, value } of details.requestHeaders || []) {
    const n = name.toLowerCase();
    if (n === 'referer') h.referer = value;
    else if (n === 'origin') h.origin = value;
    else if (n === 'cookie') h.cookie = value;
    else if (n === 'user-agent') h.ua = value;
  }
  requestHeaders.set(details.requestId, h);
  if (requestHeaders.size > 3000) {
    const first = requestHeaders.keys().next().value;
    requestHeaders.delete(first);
  }
}

function header(details, name) {
  const n = name.toLowerCase();
  return details.responseHeaders?.find((x) => x.name.toLowerCase() === n)?.value || '';
}

// ---- Response sniffing ---------------------------------------------------------

function classify(details) {
  let u;
  try {
    u = new URL(details.url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (isBlockedHost(u.hostname)) return null;
  const ct = header(details, 'content-type').split(';')[0].trim().toLowerCase();
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch {} // A literal % should not break MIME detection.
  path = path.toLowerCase();
  if (HLS_TYPES.has(ct) || path.endsWith('.m3u8') || path.endsWith('.m3u')) return { type: 'hls', ct };
  if (DASH_TYPES.has(ct) || path.endsWith('.mpd')) return { type: 'dash', ct };
  if (SEGMENT_TYPES.has(ct) || SEGMENT_EXT.test(path)) return null;
  // Byte-range fragment URLs (Facebook/Instagram DASH, YouTube) are not whole files.
  if (/[?&](bytestart|byteend|range)=/i.test(u.search)) return null;
  if (/\/(seg|segment|frag|fragment|chunk)[-_]?\d+/i.test(path) && !MEDIA_EXT.test(path)) return null;
  const extMatch = MEDIA_EXT.exec(path);
  const isOctet = ct === '' || ct.includes('octet-stream') || ct === 'binary/octet-stream';
  if ((ct.startsWith('video/') || ct.startsWith('audio/')) && !ct.includes('mpegurl')) {
    return { type: 'http', ct, ext: CT_EXT[ct] || extMatch?.[1]?.toLowerCase() || (ct.startsWith('audio') ? 'mp3' : 'mp4') };
  }
  if (extMatch && isOctet) return { type: 'http', ct, ext: extMatch[1].toLowerCase() };
  return null;
}

function totalSize(details) {
  const cr = header(details, 'content-range');
  const m = /\/(\d+)\s*$/.exec(cr);
  if (m) return parseInt(m[1], 10);
  if (details.statusCode === 200) {
    const cl = parseInt(header(details, 'content-length'), 10);
    if (cl > 0) return cl;
  }
  return null;
}

function normalizeHttpKey(url) {
  try {
    const u = new URL(url);
    for (const p of ['range', 'bytestart', 'byteend', 'start', 'end', '_', 'cb', 't']) u.searchParams.delete(p);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

// Some players serve both the master and every rendition from one endpoint.
// Ignore LL-HLS reload controls for identity only, keeping the signed URL intact.
function manifestKey(url) {
  const u = new URL(url);
  u.hash = '';
  for (const name of ['_HLS_msn', '_HLS_part', '_HLS_skip']) u.searchParams.delete(name);
  return u.href;
}

// Page-scoped and deliberately not in storage.session. Pending requests don't
// survive service-worker restarts and a Set serialized by Chrome becomes {}.
const detections = new WeakMap();
function pageDetection(tab) {
  if (!detections.has(tab)) detections.set(tab, { pending: new Set(), fetches: new Map() });
  return detections.get(tab);
}

async function onResponse(details) {
  if (details.tabId < 0) return; // our own requests and service workers
  if (details.statusCode !== 200 && details.statusCode !== 206) return;
  const c = classify(details);
  if (!c) return;
  await readyPromise;
  const headers = requestHeaders.get(details.requestId) || {};
  let tabInfo;
  try {
    tabInfo = await chrome.tabs.get(details.tabId);
  } catch {
    return;
  }
  const tab = getTab(details.tabId);
  tab.url = tabInfo.url || tab.url;
  tab.title = tabInfo.title || tab.title;
  tab.favicon_url = tabInfo.favIconUrl || tab.favicon_url;
  tab.incognito = !!tabInfo.incognito;
  if (sniffingUseless(tab.url) && c.type === 'http') return;

  const base = {
    tab_id: details.tabId,
    frame_id: details.frameId || 0,
    page_url: tab.url,
    frame_url: details.documentUrl || details.initiator || null,
    headers: {
      Referer: headers.referer || details.documentUrl || tab.url || undefined,
      Origin: headers.origin || undefined,
      'User-Agent': headers.ua || navigator.userAgent,
    },
    cookie_header: headers.cookie || null,
    incognito: tab.incognito,
  };

  if (c.type === 'http') {
    base.direct_file = ['media', 'main_frame', 'sub_frame'].includes(details.type) &&
      !/\/(?:init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)[-_.]/i.test(new URL(details.url).pathname);
    if (!base.direct_file && underManifestDir(tab, details.url)) return;
    return addHttpMedia(tab, details, c, base);
  }
  registerManifestDir(tab, details.url);
  if (c.type === 'hls') return addHlsMedia(tab, details.url, base);
  if (c.type === 'dash') return addDashMedia(tab, details.url, base);
}

// Segments are often .mp4/.m4v requests under a manifest directory. The
// browser can also load a separate, complete video from that same directory.
function dirOf(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);
    if (path.split('/').filter(Boolean).length < 1) return null; // never claim a whole host
    return `${u.origin}${path}`;
  } catch {
    return null;
  }
}

function registerManifestDir(tab, url) {
  const dir = dirOf(url);
  if (!dir) return;
  tab.manifestDirs ??= [];
  if (tab.manifestDirs.includes(dir)) return;
  tab.manifestDirs.push(dir);
  let changed = false;
  for (const [hash, m] of tab.media) {
    if (m.type === 'http' && !m.direct_file && m.url.startsWith(dir)) {
      tab.media.delete(hash);
      state.previews.delete(hash);
      changed = true;
    }
  }
  if (changed) broadcast();
}

function underManifestDir(tab, url) {
  return (tab.manifestDirs || []).some((d) => url.startsWith(d));
}

function httpHash(tab, frameId, url) {
  return hashString(`${tab.id}|http|${frameId}|${normalizeHttpKey(url)}`);
}

function addHttpMedia(tab, details, c, base) {
  const size = totalSize(details);
  const minBytes = (state.settings.min_file_size_kb || 0) * 1024;
  if (size != null && size < minBytes) return;
  const hash = httpHash(tab, base.frame_id, details.url);
  const existing = tab.media.get(hash) || [...tab.media.values()].find(m =>
    m.type === 'http' && m.frame_id === base.frame_id && m.variants.some(v => v.url === details.url));
  if (existing) {
    if (base.direct_file) existing.direct_file = true;
    const variant = existing.variants.find(v => v.url === details.url) ||
      existing.variants.find(v => v.url === existing.url);
    if (variant && variant.url !== existing.url && !variant.playing) scheduleEnrich(tab.id);
    if (size && variant && !variant.size) {
      variant.size = size;
      existing.size = existing.variants[existing.selected]?.size || null;
      broadcast();
    }
    return;
  }
  const audio = AUDIO_EXT.has(c.ext) || (c.ct || '').startsWith('audio/');
  const media = newMedia(hash, {
    ...base,
    type: 'http',
    url: details.url,
    mime: c.ct,
    extension: c.ext,
    size,
    audio_source: audio,
    variants: [{ label: c.ext, url: details.url, extension: c.ext, height: null, size, format: null, demuxer: c.ext, audio_only: audio }],
  });
  addMedia(tab, media);
}

async function fetchManifest(url, base, detection) {
  const inflight = detection.fetches;
  if (inflight.has(url)) return inflight.get(url);
  const p = (async () => {
    const ruleId = await addHeaderRule(url, base.headers);
    try {
      const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(12_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      return { text, finalUrl: res.url || url };
    } finally {
      if (ruleId) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  })();
  inflight.set(url, p);
  const expire = () => setTimeout(() => inflight.delete(url), 2000);
  p.then(expire, expire); // finally() would leave an unhandled rejection on a 403.
  return p;
}

let nextRuleId = 1000;
async function addHeaderRule(url, headers) {
  const host = hostnameOf(url);
  if (!host) return null;
  const requestHeaders = [];
  if (headers?.Referer) requestHeaders.push({ header: 'referer', operation: 'set', value: headers.Referer });
  if (headers?.Origin) requestHeaders.push({ header: 'origin', operation: 'set', value: headers.Origin });
  if (!requestHeaders.length) return null;
  const id = nextRuleId++;
  if (nextRuleId > 100000) nextRuleId = 1000;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: {
          requestDomains: [host], tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ['xmlhttprequest', 'other'],
          urlFilter: `|${stripHash(url)}|`, isUrlFilterCaseSensitive: true,
        },
      }],
    });
    return id;
  } catch (e) {
    console.warn('header rule failed', e);
    return null;
  }
}

function isChildOfMaster(tab, url) {
  return tab.children.has(manifestKey(url));
}

function markChildren(tab, urls) {
  for (const u of urls) {
    if (!u) continue;
    tab.children.add(manifestKey(u));
    registerManifestDir(tab, u);
  }
  // Remove media entries already added for those child playlists.
  let changed = false;
  for (const [hash, m] of tab.media) {
    if ((m.type === 'hls' || m.type === 'dash') && !m.is_master && isChildOfMaster(tab, m.url)) {
      tab.media.delete(hash);
      changed = true;
    }
  }
  if (changed) broadcast();
}

async function addHlsMedia(tab, url, base) {
  if (isChildOfMaster(tab, url)) return;
  const hash = hashString(`${tab.id}|hls|${manifestKey(url)}`);
  const detection = pageDetection(tab);
  if (tab.media.has(hash) || detection.pending.has(hash)) return;
  detection.pending.add(hash);
  try {
    let text, finalUrl;
    try {
      ({ text, finalUrl } = await fetchManifest(url, base, detection));
    } catch (e) {
      // Can't read it from here (403, tokens...). Still list it: yt-dlp may manage with cookies/headers.
      await new Promise((r) => setTimeout(r, 1500));
      if (detections.get(tab) !== detection || isChildOfMaster(tab, url)) return;
      addMedia(tab, newMedia(hash, { ...base, type: 'hls', url, variants: [{ label: 'hls', format: null, demuxer: 'hls' }], manifest_error: String(e.message || e) }));
      return;
    }
    if (detections.get(tab) !== detection || !text.trim().startsWith('#EXTM3U')) return;
    if (isHlsMaster(text)) {
      const master = parseHlsMaster(text, finalUrl);
      markChildren(tab, [...master.variants.map((v) => v.url), ...master.audio.map((a) => a.url), ...master.subtitles.map((s) => s.url)]);
      let info = { duration: 0, live: false, drm: master.drm };
      const variants = hlsVariants(master);
      const probeVariant = variants[pickVariant(variants, state.settings.preferred_quality)];
      if (probeVariant) {
        try {
          const headers = mediaHeaders(base.headers, url, probeVariant.url);
          const child = await fetchManifest(probeVariant.url, { headers }, detection);
          if (child.text.trim().startsWith('#EXTM3U')) {
            info = parseHlsMedia(child.text);
            info.drm = info.drm || master.drm;
          }
        } catch {}
      }
      if (detections.get(tab) !== detection) return;
      if (!info.live && info.duration) {
        for (const v of variants) v.size = estimatedBytes(info.duration, v.bandwidth);
      }
      if (!variants.length) return;
      const subtitles = [...new Set(master.subtitles.map((s) => s.language).filter(Boolean))];
      addMedia(tab, newMedia(hash, {
        ...base,
        type: 'hls',
        url,
        is_master: true,
        duration: info.live ? null : info.duration,
        live: info.live,
        has_drm: info.drm,
        subtitles,
        audio_tracks: [...new Set(master.audio.map((a) => a.language || a.name).filter(Boolean))],
        variants,
      }));
    } else {
      const info = parseHlsMedia(text);
      if (!info.segments) return;
      if (!info.live && info.duration < 2) return;
      // Give a master playlist that is still being fetched a moment to claim this one.
      await new Promise((r) => setTimeout(r, 1500));
      if (detections.get(tab) !== detection || isChildOfMaster(tab, url) || isChildOfMaster(tab, finalUrl)) return;
      // A master playlist referencing this one may arrive later; markChildren will clean up.
      addMedia(tab, newMedia(hash, {
        ...base,
        type: 'hls',
        url,
        duration: info.live ? null : info.duration,
        live: info.live,
        has_drm: info.drm,
        variants: [{ label: 'hls', height: null, size: null, format: null, demuxer: 'hls' }],
      }));
    }
  } finally {
    detection.pending.delete(hash);
  }
}

async function addDashMedia(tab, url, base) {
  const hash = hashString(`${tab.id}|dash|${manifestKey(url)}`);
  const detection = pageDetection(tab);
  if (tab.media.has(hash) || detection.pending.has(hash)) return;
  detection.pending.add(hash);
  try {
    let text;
    try {
      ({ text } = await fetchManifest(url, base, detection));
    } catch (e) {
      if (detections.get(tab) !== detection) return;
      addMedia(tab, newMedia(hash, { ...base, type: 'dash', url, variants: [{ label: 'mpd', format: null, demuxer: 'dash' }], manifest_error: String(e.message || e) }));
      return;
    }
    if (detections.get(tab) !== detection) return;
    const dash = parseDash(text);
    const variants = dashVariants(dash);
    if (!variants.length) return;
    addMedia(tab, newMedia(hash, {
      ...base,
      type: 'dash',
      url,
      is_master: true,
      duration: dash.live ? null : dash.duration,
      live: dash.live,
      has_drm: dash.drm,
      subtitles: [...new Set(dash.subtitles.map((s) => s.language).filter(Boolean))],
      audio_tracks: [...new Set(dash.audio.map((a) => a.language).filter(Boolean))],
      variants,
    }));
  } finally {
    detection.pending.delete(hash);
  }
}

function newMedia(hash, fields) {
  const variants = fields.variants || [];
  return {
    hash,
    type: 'http',
    url: '',
    title: null,
    thumbnail_url: null,
    duration: null,
    size: null,
    live: false,
    has_drm: false,
    subtitles: [],
    audio_tracks: [],
    extension: null,
    filename: null,
    user_renamed: false,
    subdir: '',
    discovered_at: Date.now(),
    ...fields,
    variants,
    selected: pickVariant(variants, state.settings.preferred_quality),
  };
}

function addMedia(tab, media) {
  tab.media.set(media.hash, media);
  applyNaming(tab, media);
  broadcast();
  scheduleEnrich(tab.id);
  queuePreview(media);
}

// ---- yt-dlp probe of supported sites ---------------------------------------------

const probeTimers = new Map();

// refresh: the user asked for a new analysis, so the helper must not reuse its saved one.
export function scheduleProbe(tabId, url, { force = false, refresh = false } = {}) {
  clearTimeout(probeTimers.get(tabId));
  probeTimers.set(
    tabId,
    setTimeout(() => {
      probeTimers.delete(tabId);
      const list = isPlaylistUrl(url);
      if (list) listPlaylist(tabId, url, { force, refresh, solo: !showsVideo(url) }).catch((e) => console.warn('playlist', e));
      if (!list || showsVideo(url)) probePage(tabId, url, { force, refresh }).catch((e) => console.warn('probe', e));
    }, force ? 0 : 300), // short pause: sites like YouTube change the URL several times while navigating
  );
}

// Manual second pass for a limited quality list. Only ask yt-dlp about the
// page if the player itself didn't supply any additional files.
export async function findQualities(tabId) {
  const tab = state.tabs.get(tabId);
  if (!tab || !/^https?:/i.test(tab.url) || tab.probe?.status === 'running') return;
  const detection = pageDetection(tab);
  const targets = [...tab.media.values()].filter(m => canFindQualities(m, state.settings.preferred_quality));
  if (!targets.length) return;
  const before = new Map(targets.map(m => [m, new Set(m.variants.map(v => v.height))]));
  await enrichTab(tabId, { checkPlayers: true });
  if (detections.get(tab) !== detection) return;
  if (targets.some(m => !m.has_drm && m.variants.length > 1 &&
      m.variants.some(v => !v.playing && v.height && !before.get(m).has(v.height)))) {
    return 'More qualities are available in the picker.';
  }
  if (targets.every(m => m.has_drm)) return 'This player uses protected media.';
  return probePage(tabId, tab.url, { force: true, refresh: true, qualityTargets: targets });
}

export async function probePage(tabId, url, { force = false, refresh = false, qualityTargets = null } = {}) {
  const tab = getTab(tabId);
  if (!force && tab.probe && tab.probe.url === url && tab.probe.status !== 'error') return;
  const probe = tab.probe = { url, status: 'running', error: null };
  broadcast();
  try {
    const cookies = await cookiesFor([url], tab.incognito, tabId);
    const result = await native.request('probe', { url, cookies, refresh, headers: { 'User-Agent': navigator.userAgent, Referer: url } }, 120_000);
    // The user may have navigated away while we were waiting.
    if (tab.probe !== probe || (tab.url && stripHash(tab.url) !== stripHash(url))) return;
    probe.status = 'done';
    if (qualityTargets) {
      const choices = probeVariants(result);
      const improves = qualityTargets.some(m => !m.has_drm && !m.dismissed && tab.media.has(m.hash) &&
        choices.some(v => v.height && !m.variants.some(current => current.height === v.height)));
      if (result.has_drm || !improves) {
        broadcast();
        return 'No extra qualities found. Try switching quality in the player.';
      }
    }
    addProbeMedia(tab, url, result);
    if (qualityTargets) return 'Found more qualities in the page analysis.';
  } catch (e) {
    if (tab.probe !== probe) return;
    tab.probe = { url, status: 'error', error: String(e.message || e) };
    broadcast();
    if (qualityTargets) return 'Page scan failed. Try switching quality in the player.';
  }
}

// Media from a yt-dlp analysis: of the page, or of a link pasted in the panel (fromLink).
function addProbeMedia(tab, url, result, { fromLink = false } = {}) {
  const variants = probeVariants(result);
  const hash = hashString(`${tab.id}|ytdlp|${result.webpage_url || url}`);
  // Replace previous probe results (not pasted links), but keep what the user chose for this same video.
  const prev = tab.media.get(hash);
  if (!fromLink) for (const [h, m] of tab.media) if (m.type === 'ytdlp' && !m.from_link) tab.media.delete(h);
  const audioOnly = variants.length === 1 && variants[0].audio_only;
  const media = newMedia(hash, {
    tab_id: tab.id,
    type: 'ytdlp',
    url: result.webpage_url || url,
    page_url: url,
    title: result.title || null,
    thumbnail_url: result.thumbnail || null,
    duration: result.is_live ? null : result.duration || null,
    live: !!result.is_live,
    has_drm: !!result.has_drm,
    subtitles: result.subtitles || [],
    extractor: result.extractor || '',
    uploader: result.uploader || '',
    audio_source: audioOnly,
    headers: { 'User-Agent': navigator.userAgent, Referer: url },
    incognito: tab.incognito,
    variants,
    from_link: fromLink,
  });
  if (prev) {
    const label = prev.variants[prev.selected]?.label;
    const same = variants.findIndex((v) => v.label === label);
    if (prev.user_selected && same >= 0) Object.assign(media, { selected: same, user_selected: true });
    if (prev.user_renamed) Object.assign(media, { filename: prev.filename, user_renamed: true });
    media.dismissed = !fromLink && !!prev.dismissed; // pasting a link again shows it again
    media.discovered_at = prev.discovered_at;
  }
  media.size = variants[media.selected]?.size || null;
  addMedia(tab, media);
  return media;
}

// ---- Playlists (the helper lists their videos without analysing each one) -------------

// The same playlist whichever of its videos plays (YouTube changes v= and index= as it plays).
function playlistKey(url) {
  try {
    const u = new URL(url);
    const list = u.searchParams.get('list');
    if (list && /(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return `yt:${list}`;
    u.hash = '';
    return u.toString();
  } catch {
    return url || '';
  }
}

// A helper from before playlists answers "Unknown command".
function helperError(e) {
  const msg = String(e?.message || e);
  return /Unknown command/i.test(msg) ? 'The local helper is out of date. Restart the browser, then try again.' : msg;
}

function playlistFrom(tab, url, result, source) {
  const key = playlistKey(result.webpage_url || url);
  const entries = (result.entries || []).map((e) => ({ index: e.index, id: e.id, url: e.url, title: e.title, duration: e.duration || null, thumbnail: e.thumbnail || null }));
  return {
    hash: hashString(`${tab.id}|playlist|${key}`),
    key,
    source, // 'page' | 'link'
    url: result.webpage_url || url,
    page_url: url,
    title: result.title || '',
    uploader: result.uploader || '',
    thumbnail_url: result.thumbnail || entries[0]?.thumbnail || null,
    favicon_url: source === 'page' ? tab.favicon_url || null : null,
    entries,
    count: entries.length,
    total: result.total || null,
    truncated: !!result.truncated,
    unavailable: result.unavailable || 0,
    incognito: !!tab.incognito,
    discovered_at: Date.now(),
  };
}

// One card per playlist; the page has at most one.
function setPlaylist(tab, pl) {
  tab.playlists = (tab.playlists || []).filter((p) => p.hash !== pl.hash && !(pl.source === 'page' && p.source === 'page'));
  tab.playlists.push(pl);
  broadcast();
}

// solo: a page that is only a playlist, so its listing is the page analysis (tab.probe).
export async function listPlaylist(tabId, url, { force = false, refresh = false, solo = false } = {}) {
  const tab = getTab(tabId);
  const key = playlistKey(url);
  const last = tab.listing?.key === key ? tab.listing : null;
  if (last?.status === 'running' && Date.now() - last.at < 160_000) return;
  if (!refresh && (tab.playlists || []).some((p) => p.key === key && p.source === 'page')) return;
  if (!refresh && !force && last?.status === 'error') return;
  tab.listing = { key, status: 'running', at: Date.now() };
  if (solo) tab.probe = { url, status: 'running', error: null };
  broadcast();
  try {
    const cookies = await cookiesFor([url], tab.incognito, tabId);
    const result = await native.request('probe_playlist', { url, cookies, refresh, headers: { 'User-Agent': navigator.userAgent, Referer: url } }, 150_000);
    if (tab.url && playlistKey(tab.url) !== key) return; // the tab moved on to another page
    tab.listing = { key, status: 'done', at: Date.now() };
    if (solo) tab.probe = { url, status: 'done', error: null };
    if (result.is_playlist) setPlaylist(tab, playlistFrom(tab, url, result, 'page'));
    else if (solo) addProbeMedia(tab, url, result);
  } catch (e) {
    const error = helperError(e);
    if (tab.listing?.key === key) tab.listing = { key, status: 'error', at: Date.now(), error };
    if (solo && tab.probe?.url === url) tab.probe = { url, status: 'error', error };
  }
  broadcast();
}

// ---- Links pasted in the panel ------------------------------------------------------

// A pasted link: "example.com/v/1" or a full URL. Returns null when it isn't a web address.
function linkUrl(text) {
  let url = String(text || '').trim();
  if (url && !/^[a-z][a-z\d+.-]*:/i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : null;
  } catch {
    return null;
  }
}

// Analyses any link with the helper and lists it like detected media (or as a playlist card).
export async function analyseLink(tabId, text) {
  const url = linkUrl(text);
  if (!url) return { error: 'That isn’t a web address. Copy the link from the address bar, then paste it here.' };
  const tab = getTab(tabId);
  tab.link = { url, status: 'running', error: null, at: Date.now() };
  broadcast();
  try {
    const cookies = await cookiesFor([url], tab.incognito, tabId);
    const args = { url, cookies, headers: { 'User-Agent': navigator.userAgent, Referer: url } };
    let result;
    try {
      result = await native.request('probe_playlist', args, 150_000);
    } catch (e) {
      if (!/Unknown command/i.test(String(e?.message))) throw e;
      result = await native.request('probe', args, 120_000); // helper from before playlists
    }
    let added;
    if (result.is_playlist) {
      const pl = playlistFrom(tab, url, result, 'link');
      setPlaylist(tab, pl);
      added = { playlist_hash: pl.hash };
    } else {
      added = { media_hash: addProbeMedia(tab, url, result, { fromLink: true }).hash };
    }
    if (tab.link?.url === url) tab.link = null;
    broadcast();
    return added;
  } catch (e) {
    const error = helperError(e);
    if (tab.link?.url === url) tab.link = { url, status: 'error', error, at: Date.now() };
    broadcast();
    return { error };
  }
}

function stripHash(u) {
  const i = (u || '').indexOf('#');
  return i < 0 ? u : u.slice(0, i);
}

export async function cookiesFor(urls, incognito, tabId) {
  let storeId;
  if (incognito) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      storeId = stores.find((s) => s.tabIds.includes(tabId))?.id;
    } catch {}
    if (storeId == null) return []; // Never use the regular cookie store for a closed private tab.
  }
  const seen = new Set();
  const out = [];
  for (const url of urls) {
    if (!url || !/^https?:/.test(url)) continue;
    let list = [];
    try {
      list = await chrome.cookies.getAll(storeId ? { url, storeId } : { url });
    } catch {}
    for (const c of list) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ domain: c.domain, name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, hostOnly: c.hostOnly, expirationDate: c.expirationDate ? Math.floor(c.expirationDate) : 0 });
    }
  }
  return out;
}

// ---- Page info & smartnaming -------------------------------------------------------

let smartnaming = null;

export async function loadSmartnaming() {
  const { smartnaming_source } = await chrome.storage.local.get('smartnaming_source');
  const res = parseSmartnaming(smartnaming_source || DEFAULT_SMARTNAMING_SOURCE);
  smartnaming = res.ok ? res.value : parseSmartnaming(DEFAULT_SMARTNAMING_SOURCE).value;
  for (const tab of state.tabs.values()) {
    for (const m of tab.media.values()) applyNaming(tab, m);
  }
  broadcast();
}

function applyNaming(tab, media) {
  if (!smartnaming) return;
  const rule = findRule(smartnaming, media.page_url || tab.url || '');
  // A pasted link has nothing to do with the page open in the tab.
  const page = (!media.from_link && tab.page) || {};
  const docTitle = media.from_link ? media.title || '' : page.title || tab.title || '';
  const res = applySmartnaming(rule, {
    title: rule.force_doc_title ? docTitle : media.title || docTitle,
    doc_title: docTitle,
    hostname: hostnameOf(media.page_url || tab.url),
    selector_text: rule.selector ? page.selectors?.[rule.selector] ?? null : null,
  });
  if (!media.user_renamed) media.filename = res.basename || sanitizeFilename(fallbackName(media));
  media.subdir = res.subdir ? sanitizeSubdir(res.subdir) : '';
  media.smartnaming_selector = rule.selector || null;
}

// File name and sub folder that smartnaming gives a video (used for playlist videos).
export function nameFor(pageUrl, title) {
  const rule = smartnaming ? findRule(smartnaming, pageUrl || '') : null;
  const res = rule ? applySmartnaming(rule, { title: title || '', doc_title: title || '', hostname: hostnameOf(pageUrl), selector_text: null }) : {};
  return { basename: res.basename || sanitizeFilename(title || 'video'), subdir: res.subdir ? sanitizeSubdir(res.subdir) : '' };
}

function fallbackName(media) {
  try {
    const u = new URL(media.url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'video');
    return last.replace(/\.[a-z0-9]{2,4}$/i, '');
  } catch {
    return 'video';
  }
}

const enrichTimers = new Map();

function scheduleEnrich(tabId) {
  clearTimeout(enrichTimers.get(tabId));
  enrichTimers.set(tabId, setTimeout(() => {
    enrichTimers.delete(tabId);
    enrichTab(tabId).catch(() => {});
  }, 400));
}

// A second player can start using a file that was previously just an
// alternative. Give it a separate card before updating either player's list.
function separatePlayers(tab, frameId, players) {
  const active = new Set(players.map(p => stripHash(p.current)));
  if (active.size < 2) return;
  for (const m of tab.media.values()) {
    if (m.type !== 'http' || m.frame_id !== frameId || m.variants.length < 2 || !active.has(stripHash(m.url))) continue;
    for (const v of m.variants) {
      if (!active.has(v.url) || v.url === m.url) continue;
      const hash = httpHash(tab, frameId, v.url);
      if (tab.media.has(hash)) continue;
      tab.media.set(hash, newMedia(hash, {
        tab_id: tab.id, frame_id: frameId, frame_url: m.frame_url, page_url: m.page_url, incognito: tab.incognito,
        url: v.url, extension: v.extension, size: v.size, direct_file: true, has_drm: m.has_drm,
        headers: mediaHeaders(m.headers, m.url, v.url), variants: [{ ...v, playing: true }],
      }));
    }
  }
}

// Anchor declarations to a file actually observed in this frame. Never infer
// sibling URLs by rewriting quality tokens, or combine unrelated players.
function matchPlayer(tab, frameId, player, active, apiList) {
  const current = stripHash(player.current);
  if (!/^https?:/i.test(current)) return;
  const videos = [...tab.media.values()].filter(m => m.type === 'http' && !m.audio_source &&
    (m.frame_id || 0) === frameId && m.page_url === tab.url);
  const media = videos.find(m => stripHash(m.url) === current) ||
    videos.find(m => m.variants.some(v => v.url === current));
  if (!media) return;
  media.direct_file = true;
  if (player.protected) {
    media.has_drm = true;
    return;
  }
  if (media.has_drm) return;
  const prior = media.variants[media.selected];
  const previous = new Map(media.variants.map(v => [stripHash(v.url || media.url), v]));
  // Rebuild declarations on each pass so a refreshed signature replaces its
  // expired URL. Keep manual API results during ordinary DOM-only scans.
  const variants = new Map([...previous].filter(([url, v]) =>
    url === current || (!active.has(url) && (url === stripHash(media.url) || (v.from_api && !apiList)))));
  const declared = [...player.sources, ...(apiList || [])];
  for (const [index, source] of declared.entries()) {
    if (typeof source?.url !== 'string' || source.url.length > 8192 || typeof source.type !== 'string') continue;
    const url = stripHash(source.url);
    if (url !== current && active.has(url)) continue;
    const mime = source.type.includes('/') ? source.type.slice(0, 80) : '';
    const c = classify({ url, responseHeaders: [{ name: 'content-type', value: mime }] });
    if (c?.type !== 'http' || AUDIO_EXT.has(c.ext) || c.ct.startsWith('audio/')) continue;
    const u = new URL(url);
    if (u.username || u.password || (current.startsWith('https:') && u.protocol !== 'https:')) continue;
    const height = sourceHeight(source.labels) || urlHeight(url);
    if (!height && !variants.has(url)) continue;
    const variant = previous.get(url) || variants.get(url) || { url, extension: c.ext, demuxer: c.ext, size: null, format: null };
    if (index >= player.sources.length && !variants.has(url)) variant.from_api = true;
    else if (index < player.sources.length) delete variant.from_api;
    if (height) variant.height = height;
    variants.set(url, variant);
  }
  const playing = variants.get(current);
  if (!playing) return;
  playing.height = player.height || playing.height || urlHeight(current);
  playing.width = player.width || null;
  if (player.duration) media.duration = player.duration;
  for (const [url, v] of variants) {
    v.playing = url === current;
    v.label = v.height ? `${v.height}p` : v.demuxer;
    // A player may have already fetched more than one of its sources.
    const duplicate = videos.find(m => m !== media && stripHash(m.url) === url && m.variants.length === 1);
    if (duplicate && !duplicate.has_drm) {
      v.size ??= duplicate.size;
      tab.media.delete(duplicate.hash);
      state.previews.delete(duplicate.hash);
    }
  }
  media.variants = [...variants.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
  let manual = media.user_selected ? media.variants.indexOf(prior) : -1;
  if (media.user_selected && manual < 0 && prior?.height) {
    manual = media.variants.findIndex(v => v.height === prior.height && v.extension === prior.extension);
  }
  media.user_selected = manual >= 0;
  media.selected = manual >= 0 ? manual : pickVariant(media.variants, state.settings.preferred_quality);
  media.size = media.variants[media.selected]?.size || null;
}

export async function enrichTab(tabId, { checkPlayers = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab || !tab.media.size) return;
  const detection = pageDetection(tab);
  try {
    const t = await chrome.tabs.get(tabId);
    if (detections.get(tab) !== detection) return;
    tab.url = t.url || tab.url;
    tab.title = t.title || tab.title;
    tab.favicon_url = t.favIconUrl || tab.favicon_url;
  } catch {
    return;
  }
  const selectors = [];
  if (smartnaming) {
    const rule = findRule(smartnaming, tab.url);
    if (rule.selector) selectors.push(rule.selector);
  }
  try {
    const direct = [...tab.media.values()].filter(m => m.type === 'http' && !m.audio_source && !m.dismissed);
    const frameIds = [...new Set([0, ...direct.map(m => m.frame_id || 0)])];
    const read = ids => chrome.scripting.executeScript({
      target: { tabId, frameIds: ids }, func: collectPageInfo, args: [selectors, !!direct.length],
    });
    let results;
    try {
      results = await read(frameIds);
    } catch (err) {
      if (frameIds.length === 1) throw err;
      results = await read([0]); // A removed or restricted iframe must not break the top frame.
    }
    if (detections.get(tab) !== detection) return;
    // Data from a page script is untrusted. Only use lists containing the
    // exact currentSrc read separately in the same isolated document.
    const lists = new Map();
    if (checkPlayers && direct.length) {
      const documentIds = results.filter(r => r.result?.players?.length && r.documentId).map(r => r.documentId);
      if (documentIds.length) {
        const apis = await chrome.scripting.executeScript({
          target: { tabId, documentIds }, world: 'MAIN', func: playerSourceLists,
        }).catch(() => []);
        if (detections.get(tab) !== detection) return;
        for (const r of apis) if (Array.isArray(r.result)) lists.set(r.documentId, r.result.slice(0, 24));
      }
    }
    // Another active player is never an alternate for this one, even if a
    // source list happens to name its file. Decide this before merging cards.
    const active = new Set(results.flatMap(r => (r.result?.players || []).map(p => stripHash(p.current))));
    for (const m of tab.media.values()) if (m.has_drm) active.add(stripHash(m.url));
    for (const { frameId, documentId, result } of results) {
      if (!result) continue;
      const { players, ...info } = result;
      if (!frameId) tab.page = info;
      if (players?.length > 1) separatePlayers(tab, frameId, players);
      for (const player of players || []) {
        const apiList = lists.get(documentId)?.find(list => Array.isArray(list) && list.length <= 32 &&
          list.some(s => s?.url === player.current));
        matchPlayer(tab, frameId, player, active, apiList);
      }
    }
  } catch {
    // Restricted page (chrome://, web store, PDF viewer...)
  }
  if (detections.get(tab) !== detection) return;
  const page = tab.page || {};
  const sniffed = [...tab.media.values()].filter((m) => m.type !== 'ytdlp');
  for (const m of tab.media.values()) {
    if (m.from_link) continue;
    if (m.type !== 'ytdlp' && !m.thumbnail_url) {
      m.thumbnail_url = (sniffed.length === 1 && page.posters?.[0]) || page.og_image || page.posters?.[0] || null;
    }
    m.favicon_url = tab.favicon_url || page.icon || null;
    m.page_title = page.title || tab.title;
    applyNaming(tab, m);
  }
  broadcast();
}

// ---- Previews (made locally by the helper with ffmpeg) -----------------------------

const previewQueue = [];
let previewsRunning = 0;
const previewFailures = new Set();

export function queuePreview(media) {
  const mode = state.settings.preview_mode;
  if (mode === 'none' || media.has_drm || media.type === 'ytdlp' || media.audio_source) return;
  if (state.previews.has(media.hash) || previewFailures.has(media.hash)) return;
  if (native.status === 'missing') return;
  if (previewQueue.some((m) => m.hash === media.hash)) return;
  previewQueue.push(media);
  pumpPreviews();
}

async function pumpPreviews() {
  while (previewsRunning < 2 && previewQueue.length) {
    const media = previewQueue.shift();
    previewsRunning++;
    makePreview(media).finally(() => {
      previewsRunning--;
      pumpPreviews();
    });
  }
}

async function makePreview(media) {
  const kind = state.settings.preview_mode === 'video' ? 'video' : 'image';
  // Use the smallest variant for speed.
  let url = media.url;
  if (media.type === 'hls' && media.is_master) {
    const small = [...media.variants].filter((v) => v.url && !v.separate_audio).sort((a, b) => (a.height || 1e9) - (b.height || 1e9))[0];
    if (small?.url) url = small.url;
  }
  try {
    const cookies = await cookiesFor([url], media.incognito, media.tab_id);
    const headers = mediaHeaders(media.headers, media.url, url);
    const res = await native.request('preview', { url, kind, headers, cookies, duration: media.duration || null }, 60_000);
    if (!res?.data) throw new Error('empty preview');
    const dataUrl = `data:${res.mime};base64,${res.data}`;
    const prev = state.previews.get(media.hash) || {};
    state.previews.set(media.hash, kind === 'video' ? { ...prev, video: dataUrl } : { ...prev, image: dataUrl });
    sendPreview(media.hash);
  } catch (e) {
    previewFailures.add(media.hash);
  }
}

// ---- Tab lifecycle & badge -------------------------------------------------------

export function clearTab(tabId, { keepProbe = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  detections.delete(tab);
  clearTimeout(enrichTimers.get(tabId));
  enrichTimers.delete(tabId);
  clearTimeout(probeTimers.get(tabId));
  probeTimers.delete(tabId);
  // Links pasted in the panel stay until removed: they don't belong to the page.
  const links = [...tab.media.values()].filter((m) => m.from_link);
  for (const h of tab.media.keys()) state.previews.delete(h);
  tab.media.clear();
  for (const m of links) tab.media.set(m.hash, m);
  tab.playlists = (tab.playlists || []).filter((p) => p.source === 'link');
  tab.listing = null;
  tab.children.clear();
  tab.manifestDirs = [];
  tab.page = null;
  if (!keepProbe) tab.probe = null;
  broadcast();
}

export function onTabUrlChanged(tabId, url, { spa = false } = {}) {
  const tab = getTab(tabId);
  const prev = tab.url;
  tab.url = url;
  if (spa) {
    // Single-page navigation: drop site-probe results and media of the old page URL.
    if (stripHash(prev) !== stripHash(url)) {
      detections.delete(tab);
      clearTimeout(probeTimers.get(tabId));
      probeTimers.delete(tabId);
      for (const [h, m] of tab.media) if (m.type === 'ytdlp' && !m.from_link) tab.media.delete(h);
      tab.probe = null;
      // The playlist stays while the tab plays its videos.
      const key = isPlaylistUrl(url) ? playlistKey(url) : null;
      tab.playlists = (tab.playlists || []).filter((p) => p.source === 'link' || p.key === key);
      if (tab.listing && tab.listing.key !== key) tab.listing = null;
      broadcast();
    }
  } else {
    // Keep a media file the tab itself navigated to (e.g. opening an .mp4 directly):
    // its response arrives just before the navigation commits.
    const keep = [...tab.media.values()].filter((m) => m.url === url && Date.now() - m.discovered_at < 10_000);
    clearTab(tabId);
    for (const m of keep) tab.media.set(m.hash, m);
    if (keep.length) broadcast();
  }
  if (state.settings.auto_probe_sites && isProbeSite(url)) scheduleProbe(tabId, url);
}

export function initDetector() {
  const filter = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'object', 'other'] };
  chrome.webRequest.onSendHeaders.addListener(rememberRequestHeaders, filter, ['requestHeaders', 'extraHeaders']);
  chrome.webRequest.onHeadersReceived.addListener((d) => {
    onResponse(d).catch((e) => console.warn('detect', e));
  }, filter, ['responseHeaders']);
  const cleanup = (d) => setTimeout(() => requestHeaders.delete(d.requestId), 1000);
  chrome.webRequest.onCompleted.addListener(cleanup, filter);
  chrome.webRequest.onErrorOccurred.addListener(cleanup, filter);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.smartnaming_source) loadSmartnaming();
  });
}
