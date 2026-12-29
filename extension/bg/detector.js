// Media detection: sniffs network responses for video/audio files and HLS/DASH manifests,
// asks the local helper (yt-dlp) to analyse pages of supported sites, enriches media with
// page title / thumbnail / smartnaming, and requests previews.

import { state, getTab, broadcast, sendPreview, readyPromise } from './state.js';
import { native } from './native.js';
import { classify, AUDIO_EXT, declaredSource, pageUrl, watchLink } from './media-types.js';
import { collectPageInfo, sourceHeight, sourceLabel, urlHeight } from './sources.js';
import { MAX_LINKS, mergeDeepPlan, planScan, readPlayerLists, readScanFrames } from './page-scan.js';
import { readScanEvidence } from './scan-evidence.js';
import { countScan, noteScanError, qualityHint, scanDetails, scanReport } from './scan-details.js';
import { isLinkTab, linkTabResponses, markRateLimit } from './link-tab.js';
import { linkProbeQuality, noExtractor, readLinkedPage } from './link-scan.js';
import { checkingAll, startQueue, stopQueue, untilStopped } from './scan-batch.js';
import { isHlsMaster, parseHlsMaster, parseHlsMedia, parseDash, hlsVariants, dashVariants, probeVariants, pickVariant, estimatedBytes } from './manifests.js';
import { hashString, hostnameOf, canFindQualities, isRestrictedUrl, mediaHeaders } from '../lib/util.js';
import { parseSmartnaming, findRule, applySmartnaming, sanitizeFilename, sanitizeSubdir, DEFAULT_SMARTNAMING_SOURCE } from '../lib/smartnaming.js';

// ---- Classification -----------------------------------------------------------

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
  if (!detections.has(tab)) detections.set(tab, { pending: new Map(), fetches: new Map() });
  return detections.get(tab);
}

async function onResponse(details) {
  if (details.tabId < 0) return; // our own requests and service workers
  if (details.type === 'main_frame' && details.statusCode === 429) markRateLimit(details.tabId);
  if (details.statusCode !== 200 && details.statusCode !== 206) return;
  const c = classify(details.url, header(details, 'content-type'));
  if (!c) return;
  const buffered = linkTabResponses(details.tabId);
  if (buffered) {
    // Keep only document-scoped candidates, including extensionless stream
    // endpoints. Do not create a second tab's cards or enqueue previews.
    if (buffered.length >= 96 || details.url.length > 8192 || (details.method && details.method !== 'GET')) return;
    const blob = c.type === 'http' && details.type === 'xmlhttprequest' && details.method === 'GET' &&
      details.statusCode === 200 && c.ct.startsWith('video/') && !header(details, 'content-range');
    if (c.type === 'http' && ((!blob && !['media', 'main_frame', 'sub_frame'].includes(details.type)) ||
        AUDIO_EXT.has(c.ext) || c.ct.startsWith('audio/'))) return;
    const { frameId, documentId, url } = details;
    if (!buffered.some(r => r.url === url && r.frameId === frameId && r.documentId === documentId && r.blob === blob)) {
      buffered.push({ frameId, documentId, url, type: c.ct, blob });
    }
    return;
  }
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
    // Even a very small tweet_video file is an entire animation.
    if (isXPage(tab.url) && xGifId(details.url)) {
      return addXGif(tab, details.url, { ...base, size: totalSize(details) });
    }
    base.direct_file = ['media', 'main_frame', 'sub_frame'].includes(details.type) &&
      !/\/(?:init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)[-_.]/i.test(new URL(details.url).pathname);
    if (!base.direct_file && underManifestDir(tab, details.url)) return;
    return addHttpMedia(tab, details, c, base);
  }
  registerManifestDir(tab, details.url);
  return addManifest(tab, details.url, c.type, base);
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

export function isXPage(url) {
  return /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\//i.test(url);
}

// The tweet_video path identifies X's GIFs. Regular videos (including short,
// muted and looping ones) use other paths such as amplify_video or ext_tw_video.
export function xGifId(url) {
  return typeof url === 'string' && url.length <= 8192 &&
    /^https:\/\/video\.twimg\.com\/tweet_video\/([\w-]{1,128})\.mp4(?:\?[^\s#]*)?$/.exec(url)?.[1];
}

// One card per GIF, whether the network, a cached player or a post analysis
// found it first. Never give an X page's cookies to the media CDN.
function addXGif(tab, url, info = {}) {
  const id = xGifId(url);
  const hash = hashString(`${tab.id}|x-gif|${id}`);
  let media = tab.media.get(hash);
  if (!media) {
    media = newMedia(hash, {
      tab_id: tab.id, frame_id: info.frame_id || 0, incognito: tab.incognito,
      page_url: info.page_url || tab.url, type: 'http', direct_file: true, gif: true, scanned: !!info.scanned,
      url, extension: 'mp4', mime: 'video/mp4', title: `X GIF - ${id}`,
      headers: { 'User-Agent': navigator.userAgent, Referer: 'https://x.com/' },
      variants: [{ label: 'mp4', url, extension: 'mp4', demuxer: 'mp4', format: null }],
    });
  }
  const v = media.variants[0];
  if (info.headers) {
    media.scanned = false;
    media.headers = info.headers;
    media.cookie_header = info.cookie_header;
    media.url = v.url = url;
  }
  if (info.size) media.size = v.size = info.size;
  if (info.duration) media.duration = info.duration;
  if (info.protected) media.has_drm = true;
  if (info.height) {
    v.height = info.height;
    v.width = info.width;
    v.label = `${v.height}p`;
  }
  if (info.poster?.startsWith(`https://pbs.twimg.com/tweet_video_thumb/${id}.`)) media.thumbnail_url = info.poster;
  const post = isXPage(info.post) && /^\/(\w{1,15})\/status\/(\d+)(?:\/|$)/.exec(new URL(info.post).pathname);
  if (post) {
    media.title = `X GIF - @${post[1]} - ${id}`;
    media.post_id = post[2];
    media.page_url = info.post;
  }
  if (info.from_link) {
    media.from_link = true;
    media.dismissed = false;
    media.page_url = info.page_url;
  }
  if (!tab.media.has(hash)) addMedia(tab, media);
  else {
    applyNaming(tab, media);
    broadcast();
  }
  return media;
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
    if (existing.scanned && existing.url === details.url) {
      // Only the actual request for this exact file can supply its cookies.
      Object.assign(existing, { scanned: false, headers: base.headers, cookie_header: base.cookie_header });
      scheduleEnrich(tab.id);
      queuePreview(existing);
    }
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

// A page can call any resource a playlist. Cap even chunked responses, and
// never follow a redirect or send cross-site cookies on a speculative read.
async function readDeclaredManifest(url, { frame_url: frameUrl, incognito }, scan) {
  if (!pageUrl(url, frameUrl)) throw new Error('Unsupported playlist address.');
  const sameOrigin = new URL(frameUrl).origin === new URL(url).origin;
  const res = await fetch(url, {
    credentials: sameOrigin && !incognito ? 'include' : 'omit', redirect: 'error', cache: 'no-store',
    signal: scan?.signal ? AbortSignal.any([scan.signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
  });
  // An optional child playlist can be refused even when the master is
  // usable. Record the limit here, before that optional error is handled.
  if (res.status === 429 && scan) noteScanError(scan.stats, 'HTTP 429');
  if (!res.ok || !res.body) throw new Error('Playlist unavailable (HTTP ' + res.status + ').');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return { text: text + decoder.decode(), finalUrl: res.url || url };
    bytes += value.byteLength;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Playlist is too large to scan.');
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function fetchManifest(url, base, detection) {
  const inflight = detection.fetches;
  const key = base.scanned ? base.frame_url + '|' + url : url;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const ruleId = await addHeaderRule(url, base.headers);
    try {
      if (base.scanned) return await readDeclaredManifest(url, base, detection.scan);
      const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(12_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      return { text, finalUrl: res.url || url };
    } finally {
      if (ruleId) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  })();
  inflight.set(key, p);
  const expire = () => base.scanned ? inflight.delete(key) : setTimeout(() => inflight.delete(key), 2000);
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
    if (!m.scan_link && (m.type === 'hls' || m.type === 'dash') && !m.is_master && isChildOfMaster(tab, m.url)) {
      tab.media.delete(hash);
      changed = true;
    }
  }
  if (changed) broadcast();
}

function knownManifest(tab, hash, base) {
  const media = tab.media.get(hash);
  if (!media) return false;
  const observed = media.scanned && !base.scanned;
  if (observed) {
    Object.assign(media, base, { scanned: false });
    if (!media.manifest_error) queuePreview(media);
  }
  // Refresh scan-only manifests on a rescan. A real player request may
  // also supply the credentials missing on an unsuccessful scan.
  if (media.dismissed || media.has_drm) return true;
  if (base.scanned && media.scanned) return false;
  return !(observed && media.manifest_error);
}

async function addManifest(tab, url, type, base) {
  if (type === 'hls' && isChildOfMaster(tab, url)) return;
  const hash = hashString([tab.id, type, manifestKey(url)].join('|'));
  const detection = pageDetection(tab);
  const pending = detection.pending.get(hash);
  if (pending) {
    if (pending.scanned && !base.scanned) pending.observed = base;
    return pending.promise;
  }
  if (knownManifest(tab, hash, base)) return;
  const load = type === 'hls' ? addHlsMedia : addDashMedia;
  const task = { scanned: base.scanned, promise: load(tab, url, base, hash, detection) };
  detection.pending.set(hash, task);
  try {
    await task.promise;
  } finally {
    detection.pending.delete(hash);
  }
  if (task.observed && detections.get(tab) === detection) await addManifest(tab, url, type, task.observed);
}

async function addHlsMedia(tab, url, base, hash, detection) {
  let text, finalUrl;
  try {
    ({ text, finalUrl } = await fetchManifest(url, base, detection));
  } catch (e) {
    // Can't read it from here (403, tokens...). Still list it: yt-dlp may manage with cookies/headers.
    if (!base.scanned) await new Promise((r) => setTimeout(r, 1500));
    if (detections.get(tab) !== detection || isChildOfMaster(tab, url)) return;
    addMedia(tab, newMedia(hash, { ...base, type: 'hls', url, variants: [{ label: 'hls', format: null, demuxer: 'hls' }], manifest_error: String(e.message || e) }));
    return;
  }
  if (detections.get(tab) !== detection || !text.trim().startsWith('#EXTM3U')) return;
  if (isHlsMaster(text)) {
    const master = parseHlsMaster(text, finalUrl);
    if (base.scanned) {
      if (master.variants.length + master.audio.length + master.subtitles.length > 256) return;
      master.variants = master.variants.filter(v => pageUrl(v.url, base.frame_url));
    }
    markChildren(tab, [...master.variants.map((v) => v.url), ...master.audio.map((a) => a.url), ...master.subtitles.map((s) => s.url)]);
    let info = { duration: 0, live: false, drm: master.drm };
    const variants = hlsVariants(master);
    const probeVariant = variants[pickVariant(variants, state.settings.preferred_quality)];
    if (probeVariant && !master.drm) {
      try {
        const headers = mediaHeaders(base.headers, url, probeVariant.url);
        const child = await fetchManifest(probeVariant.url, { ...base, headers }, detection);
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
    if (!base.scanned) await new Promise((r) => setTimeout(r, 1500));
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
}

async function addDashMedia(tab, url, base, hash, detection) {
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
  if (base.scanned && dash.video.length + dash.audio.length + dash.subtitles.length > 256) return;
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
  const prev = tab.media.get(media.hash);
  if (prev && media.scanned && (media.type === 'hls' || media.type === 'dash')) {
    if (prev.dismissed || prev.has_drm || (media.manifest_error && !prev.manifest_error)) return;
    media.discovered_at = prev.discovered_at;
    if (prev.user_selected) {
      const chosen = prev.variants[prev.selected];
      const index = media.variants.findIndex(v => v.label === chosen?.label && v.codecs === chosen?.codecs);
      if (index >= 0) Object.assign(media, { selected: index, user_selected: true });
    }
  }
  if (media.scanned && !media.manifest_error && (media.type === 'hls' || media.type === 'dash')) {
    registerManifestDir(tab, media.url);
  }
  if (prev?.user_renamed && (prev.manifest_error || media.scanned)) {
    media.filename = prev.filename;
    media.user_renamed = true;
  }
  tab.media.set(media.hash, media);
  applyNaming(tab, media);
  broadcast();
  if (media.scanned) return; // The scan already read this document. Do not fetch unplayed files for previews.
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
    if (tab.probe !== probe) return;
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
function addProbeMedia(tab, url, result, { fromLink = false, scanned = false } = {}) {
  const variants = probeVariants(result);
  const hash = hashString(`${tab.id}|ytdlp|${result.webpage_url || url}`);
  // Replace previous probe results (not pasted links), but keep what the user chose for this same video.
  const prev = tab.media.get(hash);
  if (!fromLink && !scanned) for (const [h, m] of tab.media) {
    if (m.type === 'ytdlp' && !m.from_link && !m.scanned) tab.media.delete(h);
  }
  if (scanned && prev && !prev.scanned) {
    prev.dismissed = false;
    return prev;
  }
  if (!result.has_drm && !result.is_live && (isXPage(url) || xGifId(url)) && xGifId(result.gif_url)) {
    return addXGif(tab, result.gif_url, {
      page_url: url, post: url, from_link: fromLink, poster: result.thumbnail, scanned,
      duration: result.duration, height: variants[0]?.height, width: variants[0]?.width,
    });
  }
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
    scanned,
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
  const listing = tab.listing = { key, status: 'running', at: Date.now() };
  if (solo) tab.probe = { url, status: 'running', error: null };
  broadcast();
  try {
    const cookies = await cookiesFor([url], tab.incognito, tabId);
    if (tab.listing !== listing) return;
    const result = await native.request('probe_playlist', { url, cookies, refresh, headers: { 'User-Agent': navigator.userAgent, Referer: url } }, 150_000);
    if (tab.listing !== listing || (tab.url && playlistKey(tab.url) !== key)) return;
    tab.listing = { key, status: 'done', at: Date.now() };
    if (solo) tab.probe = { url, status: 'done', error: null };
    if (result.is_playlist) setPlaylist(tab, playlistFrom(tab, url, result, 'page'));
    else if (solo) addProbeMedia(tab, url, result);
  } catch (e) {
    if (tab.listing !== listing) return;
    const error = helperError(e);
    tab.listing = { key, status: 'error', at: Date.now(), error };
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

function routeKey(url) {
  return /#!?\//.test(url) ? url : stripHash(url);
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

function pageSelectors(tab) {
  const selector = smartnaming && findRule(smartnaming, tab.url).selector;
  return selector ? [selector] : [];
}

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
  // A linked video has its own title, unrelated to the gallery document.
  const linked = media.from_link || media.scan_link;
  const page = (!linked && tab.page) || {};
  const docTitle = linked ? media.page_title || media.title || '' : page.title || tab.title || '';
  const res = applySmartnaming(rule, {
    title: rule.force_doc_title ? docTitle : media.title || docTitle,
    doc_title: docTitle,
    hostname: hostnameOf(media.page_url || tab.url),
    selector_text: rule.selector ? (linked ? media.link_selector?.[rule.selector] : page.selectors?.[rule.selector]) ?? null : null,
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
  if (!frameId && isXPage(tab.url) && xGifId(current)) {
    addXGif(tab, current, player);
    return;
  }
  const videos = [...tab.media.values()].filter(m => m.type === 'http' && !m.gif && !m.audio_source &&
    (m.frame_id || 0) === frameId && m.page_url === tab.url);
  const media = videos.find(m => stripHash(m.url) === current) ||
    videos.find(m => m.variants.some(v => v.url === current));
  if (!media) return;
  const sources = [...player.sources, ...(apiList || [])].map(s => declaredSource(s, current));
  mergeDirect(tab, videos, media, player, current, active, sources, { apiList });
}

// The network path needs a current URL. A manual scan can also merge a
// declared list while currentSrc is still empty. Only the former is marked
// as the source selected by the player.
function mergeDirect(tab, videos, media, player, current, active, sources, { apiList, scan = false, deep = false }) {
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
    url === current || (!deep && v.from_deep && !active.has(url)) || (!scan && !active.has(url) &&
      (url === stripHash(media.url) || v.from_scan || (v.from_api && !apiList)))));
  for (const [index, c] of sources.entries()) {
    if (c?.type !== 'http') continue;
    const { url } = c;
    if (url !== current && url !== media.url && active.has(url)) continue;
    const height = sourceHeight(c.labels) || urlHeight(url);
    if (!scan && !height && !variants.has(url)) continue;
    const variant = previous.get(url) || variants.get(url) || { url, extension: c.ext, demuxer: c.ext, size: null, format: null };
    if (scan) variant.from_scan = true;
    else if (index >= player.sources.length && !variants.has(url)) variant.from_api = true;
    else if (index < player.sources.length) delete variant.from_api;
    if (deep) variant.from_deep = true;
    if (height) variant.height = height;
    else if (scan) variant.quality_name = sourceLabel(c.labels);
    variants.set(url, variant);
  }
  if (!scan || (!deep && media.deep)) {
    // Ordinary enrichment may see a renewed signature for an alternative
    // that was first discovered by the explicit scan.
    const declared = new Set(sources.map(s => s?.url));
    for (const [url, v] of variants) {
      if (!v.from_scan || !v.height || url === current || declared.has(url)) continue;
      if (sources.some(s => s?.ext === v.extension && variants.get(s.url)?.height === v.height)) variants.delete(url);
    }
  }
  const playing = variants.get(current);
  if (playing) {
    playing.height = player.height || playing.height || urlHeight(current);
    playing.width = player.width || null;
  }
  if (player.duration) media.duration = player.duration;
  for (const [url, v] of variants) {
    v.playing = url === current;
    v.label = v.height ? `${v.height}p` : v.quality_name || v.demuxer;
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
  if (!tab || (!tab.media.size && !isXPage(tab.url))) return;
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
  const selectors = pageSelectors(tab);
  try {
    const direct = [...tab.media.values()].filter(m => m.type === 'http' && !m.scan_link && !m.audio_source && !m.dismissed);
    const frameIds = [...new Set([0, ...direct.map(m => m.frame_id || 0)])];
    const read = ids => chrome.scripting.executeScript({
      target: { tabId, frameIds: ids }, func: collectPageInfo, args: [selectors, !!direct.length || isXPage(tab.url)],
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
    const lists = checkPlayers && direct.length ? await readPlayerLists(tabId, results) : new Map();
    if (detections.get(tab) !== detection) return;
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
  const sniffed = [...tab.media.values()].filter((m) => m.type !== 'ytdlp' && !m.scan_link);
  for (const m of tab.media.values()) {
    if (m.from_link || m.scan_link) continue;
    if (!m.scanned && m.type !== 'ytdlp' && !m.gif && !m.thumbnail_url) {
      m.thumbnail_url = (sniffed.length === 1 && page.posters?.[0]) || page.og_image || page.posters?.[0] || null;
    }
    m.favicon_url = tab.favicon_url || page.icon || null;
    m.page_title = page.title || tab.title;
    applyNaming(tab, m);
  }
  broadcast();
}

// ---- Scan page (explicit, even before the first media request) ---------------------

function scanBase(tab, item, url, multiple) {
  const ref = item.frameUrl;
  return {
    tab_id: tab.id, page_url: tab.url, frame_id: item.frameId, frame_url: ref,
    incognito: tab.incognito, scanned: true, deep: !!item.deep, favicon_url: tab.favicon_url,
    page_title: tab.page?.title || tab.title,
    title: item.title || (multiple ? fallbackName({ url }) : null),
    thumbnail_url: item.poster || (!multiple && pageUrl(tab.page?.og_image, ref)) || null,
    headers: mediaHeaders({ 'User-Agent': navigator.userAgent, Referer: ref }, ref, url),
  };
}

function addScannedFiles(tab, { groups, protectedUrls }, multiple) {
  const active = new Set(groups.filter(g => !g.player.hint).map(g => g.anchor.url));
  const retained = new Set();
  for (const m of tab.media.values()) {
    if (protectedUrls.has(m.url)) m.has_drm = true;
    if (m.has_drm) active.add(m.url);
  }
  for (const group of groups) {
    const { anchor, current, direct, player, frameId } = group;
    const url = anchor.url;
    if (isXPage(tab.url) && xGifId(url)) {
      addXGif(tab, url, { ...player, scanned: true, frame_id: frameId });
      continue;
    }
    const videos = [...tab.media.values()].filter(m => m.type === 'http' && !m.gif && !m.audio_source &&
      !m.from_link && m.page_url === tab.url);
    // A meta tag on the parent can repeat a file exposed by its iframe.
    const repeated = player.hint && videos.find(m => m.variants.some(v => v.url === url));
    if (repeated) {
      retained.add(repeated.hash);
      continue;
    }
    const local = videos.filter(m => m.frame_id === frameId);
    const urls = new Set(direct.map(s => s.url));
    let media = local.find(m => m.url === url) ||
      local.find(m => !active.has(m.url) && (urls.has(m.url) || m.variants.some(v => v.url === url))) ||
      local.find(m => m.scanned && !active.has(m.url) && !retained.has(m.hash) && m.variants.some(v => urls.has(v.url)));
    if (!media) {
      const hash = httpHash(tab, frameId, url);
      media = newMedia(hash, {
        ...scanBase(tab, group, url, multiple), url, mime: anchor.ct, extension: anchor.ext, direct_file: true,
        variants: [{ label: anchor.ext, url, extension: anchor.ext, demuxer: anchor.ext, format: null }],
      });
    } else if (media.scanned && !urls.has(media.url)) {
      // The player switched to a former alternative and retired the old base.
      const hash = httpHash(tab, frameId, url);
      if (!tab.media.has(hash)) {
        tab.media.delete(media.hash);
        state.previews.delete(media.hash);
        media.hash = hash;
      }
      Object.assign(media, scanBase(tab, group, url, multiple), { url, mime: anchor.ct, extension: anchor.ext });
    }
    if (group.title) media.title = group.title;
    if (group.poster) media.thumbnail_url = group.poster;
    if (group.deep) media.deep = true;
    mergeDirect(tab, local, media, player, current, active, direct, { scan: true, deep: group.deep });
    tab.media.set(media.hash, media);
    retained.add(media.hash);
    applyNaming(tab, media);
  }
  return retained;
}

const limitedManifest = media => /\bHTTP 429\b/.test(media?.manifest_error || '');

async function scanManifests(tab, manifests, multiple, valid, stats, signal) {
  const detection = pageDetection(tab);
  let next = 0;
  async function worker() {
    while (valid() && !stats.rateLimited && next < manifests.length) {
      const item = manifests[next++];
      const { url, type } = item;
      const base = scanBase(tab, item, url, multiple);
      if (item.protected) {
        const hash = hashString([tab.id, type, manifestKey(url)].join('|'));
        const prev = tab.media.get(hash);
        if (prev) prev.has_drm = true;
        else addMedia(tab, newMedia(hash, { ...base, type, url, has_drm: true, variants: [{ label: type }] }));
        continue;
      }
      await addManifest(tab, url, type, base);
    }
  }
  detection.scan = { stats, signal };
  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    delete detection.scan;
  }
}

function scanOptions({ browser = true, active = true, qualities = false }, valid, stats, progress) {
  const enabled = () => !!browser && state.settings.browser_link_scan !== false;
  const playback = () => enabled() && !!active && state.settings.active_player_scan !== false;
  return {
    enabled, stats, progress, valid: () => valid() && enabled(),
    active: playback,
    qualities: () => playback() && qualities === true && state.settings.quality_option_scan === true,
  };
}

export async function discoverPage(tabId, { deep = false, browser, active, qualities } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab || checkingAll(tab.scan) || tab.scan?.status === 'running' || tab.scan?.links.some(l => l.status === 'running')) return;
  const detection = pageDetection(tab);
  const stats = scanDetails(deep ? 'deep' : 'page');
  const scan = tab.scan = { status: 'running', deep, message: 'Checking players and video links…', links: [] };
  const valid = () => state.tabs.get(tabId) === tab && detections.get(tab) === detection && tab.scan === scan;
  const options = scanOptions({ browser, active, qualities }, valid, stats, message => {
    if (valid() && scan.message !== message) { scan.message = message; broadcast(); }
  });
  broadcast();
  try {
    const info = await chrome.tabs.get(tabId);
    if (!valid()) return;
    if (deep && !options.enabled()) {
      stats.disabled = true;
      scan.status = 'error';
      scan.message = 'Enable temporary tabs in Scan options to use Deep scan.';
      return;
    }
    if (isRestrictedUrl(info.url)) {
      scan.status = 'error';
      scan.message = 'Open a regular web page to look for videos.';
      return;
    }
    tab.url = info.url;
    tab.incognito = !!info.incognito;
    tab.title = info.title || tab.title;
    const frames = await readScanFrames(tabId, pageSelectors(tab), tab.resourcesSince);
    if (!valid()) return;
    const top = frames.find(f => !f.frameId)?.result;
    if (!frames.some(f => f.result) || (top?.frameUrl && routeKey(top.frameUrl) !== routeKey(tab.url))) {
      scan.status = 'error';
      scan.message = 'Couldn’t read this page. Check extension site access and try again.';
      return;
    }
    if (top) {
      const { players, links, frameUrl, ...page } = top;
      tab.page = page;
    }
    const lists = await readScanEvidence(tabId, frames, stats, { valid });
    if (!valid()) return;
    const known = new Set([...tab.media.values()].filter(m => !m.dismissed).flatMap(m =>
      m.type === 'ytdlp' ? [m.url, m.page_url, m.scan_link] : m.scan_link ? [m.scan_link] : []));
    const plan = planScan(frames, lists, tab.url, known);
    countScan(stats, frames, lists, plan);
    // A positive protection signal also supersedes previously discovered
    // files in this document, even if the player has since removed its src.
    const refreshed = new Set(frames.filter(f => f.result?.protected || f.result?.players?.some(p => p.protected))
      .map(f => pageUrl(f.result.frameUrl, tab.url)).filter(Boolean));
    if (deep && !stats.protected && options.valid()) {
      options.progress('Checking a muted copy of the page…');
      try {
        const snapshot = await readLinkedPage(tabId, tab.url, options.valid, url => pageSelectors({ url }), options);
        if (!valid()) return;
        if (snapshot && options.enabled()) {
          mergeDeepPlan(plan, snapshot.plan, frames);
          for (const url of snapshot.readFrames || []) refreshed.add(url);
          for (const item of [...snapshot.plan.groups, ...snapshot.plan.manifests]) refreshed.add(item.frameUrl);
          stats.limited ||= plan.limited;
        }
      } catch (error) {
        if (!valid()) return;
        stats.disabled = !options.enabled();
        noteScanError(stats, error);
      }
    }
    scan.links = plan.links;
    scan.limited = plan.limited;
    const multiple = plan.groups.length + plan.manifests.length > 1;
    const retained = addScannedFiles(tab, plan, multiple);
    // Retire expired declarations from documents we could actually read.
    // Keep observed files, resolved links, dismissals and other frames.
    const readFrames = new Set(frames.filter(f => f.result).map(f => f.frameId));
    const advertised = new Set(plan.manifests.map(m => manifestKey(m.url)));
    if (!plan.limited) for (const [hash, m] of tab.media) {
      if (!m.scanned || m.type === 'ytdlp' || m.gif || m.from_link || m.scan_link || m.dismissed) continue;
      if (m.deep ? !refreshed.has(m.frame_url) : !readFrames.has(m.frame_id)) continue;
      if (m.type === 'http' ? !retained.has(hash) : !advertised.has(manifestKey(m.url))) tab.media.delete(hash);
    }
    if (plan.manifests.length) {
      scan.message = 'Reading stream qualities…';
      broadcast();
      await scanManifests(tab, plan.manifests, multiple, valid, stats);
      if (!valid()) return;
    }
    // Only the current page is analysed automatically. Do not crawl a feed,
    // probe every iframe or duplicate an already running site analysis.
    const hasVideo = [...tab.media.values()].some(m => !m.from_link && !m.audio_source);
    if (!hasVideo && !stats.protected && !stats.cancelled && !stats.rateLimited && (!scan.links.length || top?.videos || isProbeSite(tab.url)) &&
        tab.probe?.status !== 'running' && native.status !== 'missing' &&
        !tab.playlists?.some(p => p.source === 'page')) {
      scan.message = 'Checking this page with yt-dlp…';
      broadcast();
      clearTimeout(probeTimers.get(tabId));
      probeTimers.delete(tabId);
      const probeOptions = { force: true, refresh: true };
      if (isPlaylistUrl(tab.url) && !showsVideo(tab.url)) await listPlaylist(tabId, tab.url, { ...probeOptions, solo: true });
      else await probePage(tabId, tab.url, probeOptions);
      if (!valid()) return;
      if (tab.probe?.status === 'done') stats.helper = 'ready';
      else if (tab.probe?.status === 'error') {
        stats.helper = noExtractor(tab.probe.error) ? 'miss' : 'error';
        if (stats.helper === 'error' && !stats.issue) noteScanError(stats, tab.probe.error);
      }
    }
    scan.status = 'done';
    delete scan.message; // The panel summary follows subsequent discoveries and dismissals.
  } catch (error) {
    if (!valid()) return;
    noteScanError(stats, error);
    scan.status = 'error';
    scan.message = 'Couldn’t finish scanning. Try again after the page loads.';
  } finally {
    if (valid()) {
      stats.failed ||= scan.status === 'error';
      const media = [...tab.media.values()].filter(m => !m.from_link && !m.scan_link);
      scan.diagnostics = scanReport(stats, media, scan.links.length);
      if (!scan.links.length && !media.some(m => !m.dismissed && !m.audio_source)) {
        if (stats.protected) scan.hint = 'This player uses protected media.';
        else if (stats.cancelled) scan.hint = 'The temporary check was cancelled.';
        else if (stats.issue) scan.hint = stats.issue;
        else if (stats.labels.size) scan.hint = qualityHint(stats);
        else if (!deep && options.enabled()) scan.hint = 'No video source found. Try Deep scan to load the player in a muted tab.';
        else if (deep && stats.players && !stats.active) scan.hint = 'Try enabling muted playback in Scan options.';
      }
      broadcast();
    }
  }
}

// Build linked media away from the gallery. Close the temporary tab as soon
// as we have a snapshot, before fetching any advertised playlists.
async function linkedMedia(tab, link, options) {
  const { valid, progress } = options;
  progress('Checking the player in a muted tab…');
  const snapshot = await readLinkedPage(tab.id, link.url, valid, url => pageSelectors({ url }), options);
  if (!snapshot || !valid() || (options.stats.attempts && options.stats.protected)) return {};
  const { plan, url, title, page } = snapshot;
  if (!plan.groups.length && !plan.manifests.length) return { embeds: plan.links.filter(l => l.embed) };
  const stage = {
    id: tab.id, incognito: tab.incognito, url, title: title || link.title, page,
    media: new Map(), children: new Set(),
  };
  const multiple = plan.groups.length + plan.manifests.length > 1;
  addScannedFiles(stage, plan, multiple);
  if (plan.manifests.length) {
    progress('Reading stream qualities…');
    await untilStopped(scanManifests(stage, plan.manifests, multiple, valid, options.stats, options.signal), options.signal);
  }
  const cards = [...stage.media.values()].filter(m => !limitedManifest(m));
  if (!cards.length && options.stats.rateLimited) throw new Error('The site rate-limited the request (HTTP 429).');
  for (const m of cards) m.link_selector = page.selectors;
  return { cards, declared: snapshot.declared };
}

function improvesProbe(cards, declared, result) {
  if (cards.some(m => m.has_drm)) return true;
  const before = probeVariants(result);
  return cards.some(m => !m.manifest_error && (m.variants.length > before.length ||
    (declared && m.variants.length === before.length && !before.some(v => v.height) && m.variants.some(v => v.height))));
}

// A lazy iframe may exist only as a data attribute. Offer a separate,
// explicit check for its player, without following recommendations.
function offerPlayers(scan, link, embeds) {
  if (link.parent || !embeds?.length) return false;
  const next = embeds.filter(e => !scan.links.some(l => l.url === e.url))
    .slice(0, Math.min(4, MAX_LINKS - scan.links.length + 1));
  if (!next.length) return false;
  for (const player of next) {
    player.parent = link.url;
    player.title = next.length === 1 ? link.title : player.title;
  }
  scan.links.splice(scan.links.indexOf(link), 1, ...next);
  return true;
}

export function discoverAll(tabId, options = {}) {
  const tab = state.tabs.get(tabId), scan = tab?.scan;
  return startQueue(scan, () => state.tabs.get(tabId) === tab && tab.scan === scan, broadcast,
    (url, job) => checkLink(tabId, url, options, job));
}

export function stopDiscoverAll(tabId) {
  stopQueue(state.tabs.get(tabId)?.scan);
}

export async function discoverLink(tabId, url, options = {}) {
  const scan = state.tabs.get(tabId)?.scan;
  if (!scan || checkingAll(scan)) return;
  if (scan.links.some(link => link.url === url)) delete scan.batch;
  return checkLink(tabId, url, options);
}

// Both a single check and the queue may only resolve this snapshot's links.
async function checkLink(tabId, url, { browser = true, active = true, qualities }, job) {
  const tab = state.tabs.get(tabId);
  const scan = tab?.scan;
  const link = scan?.links.find(l => l.url === url);
  if (!link || scan.status !== 'done' || scan.links.some(l => l.status === 'running')) return;
  const valid = () => state.tabs.get(tabId) === tab && tab.scan === scan && !job?.signal.aborted;
  const stats = scanDetails('link');
  const resolved = [];
  let offered = 0;
  const options = scanOptions({ browser, active, qualities }, valid, stats, message => {
    if (valid() && link.progress !== message) { link.progress = message; broadcast(); }
  });
  options.signal = job?.signal;
  link.status = 'running';
  delete scan.diagnostics;
  delete link.error;
  broadcast();
  try {
    if (isRestrictedUrl(url) || !watchLink(url, tab.url)) throw new Error('Can’t check this address.');
    let result, quality = 'empty';
    // HTTP requests never carry the fragment. A client-side watch route
    // must be rendered to avoid resolving the site's default video instead.
    if (native.status === 'missing') stats.helper = 'missing';
    if (!new URL(url).hash && native.status !== 'missing') {
      const cookies = await cookiesFor([url], tab.incognito, tabId);
      if (!valid()) return;
      const ref = new URL(link.frameUrl || tab.url);
      ref.search = ref.hash = '';
      const headers = mediaHeaders({ 'User-Agent': navigator.userAgent, Referer: ref.href }, ref.href, url);
      try {
        result = await untilStopped(native.request('probe', { url, headers, cookies }, 120_000), options.signal);
        if (!valid()) return;
        quality = linkProbeQuality(result);
        stats.helper = quality === 'empty' ? 'miss' : quality;
        stats.protected = !!result?.has_drm || !!result?.formats?.some(f => f?.has_drm);
      } catch (e) {
        stats.helper = noExtractor(e) ? 'miss' : 'error';
        if (stats.helper === 'error') {
          noteScanError(stats, e);
          throw e;
        }
      }
      if (!valid()) return;
    }
    let media;
    if (quality !== 'ready' && options.enabled()) {
      let cards = [], embeds, declared;
      try {
        ({ cards = [], embeds, declared } = await linkedMedia(tab, link, options));
      } catch (error) {
        stats.disabled = !options.enabled();
        noteScanError(stats, error);
        if (job && stats.cancelled) { stopQueue(scan); return; }
        if (quality !== 'partial') throw error;
        // Preserve a usable helper result if enrichment failed.
      }
      if (!valid()) return;
      if (quality === 'empty' && !stats.protected && offerPlayers(scan, link, embeds)) {
        offered = scan.links.filter(l => l.parent === link.url).length;
        return { players: true };
      }
      if (quality === 'empty' || stats.protected || improvesProbe(cards, declared, result)) {
        for (const m of cards) {
          // Different links can have identical frame IDs or reuse a file.
          m.hash = hashString([tab.id, 'linked', url, m.hash].join('|'));
          m.frame_id = -1;
          m.scan_link = link.parent || url;
          tab.media.set(m.hash, m);
          resolved.push(m);
          media ||= m;
        }
      }
    }
    if (!media && (quality === 'ready' || (quality === 'partial' && !stats.protected))) {
      media = addProbeMedia(tab, url, result, { scanned: true });
      if (!media.from_link && media.scanned) media.scan_link = link.parent || url;
      media.dismissed = false;
      resolved.push(media);
    }
    if (!media) {
      stats.disabled = !options.enabled();
      if (stats.protected) throw new Error('This player uses protected media.');
      if (stats.labels.size) throw new Error(qualityHint(stats));
      throw new Error(options.enabled()
        ? 'No video source appeared. This player may need a click or playback first.'
        : 'The helper couldn’t find a video. Enable the muted tab check and try again.');
    }
    scan.links = scan.links.filter(l => l !== link);
    return { media_hash: media.hash };
  } catch (e) {
    if (!valid()) return;
    link.status = 'error';
    link.error = helperError(e);
  } finally {
    if (job && stats.rateLimited) job.rateLimited = true;
    delete link.progress;
    if (valid()) {
      stats.failed ||= stats.helper === 'error';
      scan.diagnostics = scanReport(stats, resolved, offered);
      broadcast();
    }
  }
}

// ---- Previews (made locally by the helper with ffmpeg) -----------------------------

const previewQueue = [];
let previewsRunning = 0;
const previewFailures = new Set();

export function queuePreview(media) {
  if (media.scanned) return;
  const mode = state.settings.preview_mode;
  if (media.gif && mode !== 'video') return; // Use the poster of this exact player.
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
  stopQueue(tab.scan);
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
  tab.scan = null;
  tab.resourcesSince = 0;
  if (!keepProbe) tab.probe = null;
  broadcast();
}

export function onTabUrlChanged(tabId, url, { spa = false } = {}) {
  if (isLinkTab(tabId)) return;
  const tab = getTab(tabId);
  const prev = tab.url;
  tab.url = url;
  if (spa) {
    // Single-page navigation: drop site-probe results and media of the old page URL.
    if (routeKey(prev) !== routeKey(url)) {
      tab.resourcesSince = Date.now();
      detections.delete(tab);
      clearTimeout(probeTimers.get(tabId));
      probeTimers.delete(tabId);
      for (const [h, m] of tab.media) if ((m.scanned || m.type === 'ytdlp') && !m.from_link) tab.media.delete(h);
      if (tab.scan) {
        stopQueue(tab.scan);
        tab.scan = null;
        tab.page = null;
        tab.children.clear();
        tab.manifestDirs = [];
      }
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
