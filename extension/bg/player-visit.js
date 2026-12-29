import { initializePlayer } from './active-player.js';
import { revealQualityMenu } from './quality-menu.js';
import { tryQualityOption } from './quality-option.js';
import { nextOptions, recordSelection } from './quality-evidence.js';
import { videoType } from './video-type.js';
import { sourceHeight, urlHeight } from './sources.js';
import { isLinkTab } from './link-tab.js';
import { pageUrl, watchLink, declaredSource, classify } from './media-types.js';
import { inject, playerDocuments } from './page-scan.js';

// Mount only the one player already identified by the selected page. Leave
// its sandbox, allow list, referrer policy and surrounding controls intact.
function mountPlayerFrame(url) {
  if (document[Symbol.for('VideoHelper.scanCancelled')] || !document.hidden ||
      document.hasFocus() || document.prerendering || window !== window.top) return false;
  const available = Array.from(document.querySelectorAll('iframe[data-src], iframe[data-lazy-src]')).slice(0, 32).filter(el => {
    if (el.hasAttribute('srcdoc') || !['', 'about:blank'].includes((el.getAttribute('src') || '').trim())) return false;
    const value = el.getAttribute('data-src') || el.getAttribute('data-lazy-src');
    try { return new URL(value, document.baseURI).href === url; } catch { return false; }
  });
  if (available.length !== 1) return false;
  const frame = available[0];
  if (frame.closest('a, form, dialog, nav, aside, [hidden], [inert], [aria-hidden="true"], [data-ad], [data-paywall], [data-consent], [data-drm]') ||
      !frame.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  for (let el = frame; el; el = el.parentElement) {
    const attrs = [el.id, el.className, el.getAttribute('aria-label'), el.title].join(' ').replaceAll('_', ' ');
    if (/\b(?:ads?|advertisement|sponsor|banner|analytics|consent|cookie|login|payment|purchase|captcha|unlock|subscription|paywall|premium|drm|protected)\b/i.test(attrs)) return false;
  }
  const { left, top, width, height } = frame.getBoundingClientRect();
  if (width < 160 || height < 90 || document.elementFromPoint(left + width / 2, top + height / 2) !== frame) return false;
  frame.loading = 'eager';
  frame.src = url;
  return true;
}

async function run(tabId, frame, func, args = [], timeout = 850) {
  const [result] = await inject({ target: { tabId, documentIds: [frame.documentId] }, func, args }, timeout);
  if (result?.documentId === frame.documentId) return result.result;
}

// Only the top page and embedded player documents declared by the page
// can receive actions. Merely containing a video ad is insufficient.
function candidates(frames, visit) {
  const allowed = playerDocuments(frames, { actions: true });
  return frames.filter(f => allowed.has(f.documentId) && (!visit.target || f.documentId === visit.target)).slice(0, 8);
}

export async function advancePlayer(tabId, frames, url, visit, elapsed, stats, options, measure) {
  const { valid, active, qualities, progress } = options;
  const allowed = () => valid() && active() && isLinkTab(tabId) && !stats.protected;
  if (!allowed()) return;
  const ranked = await Promise.all(candidates(frames, visit).filter(f => !measure || f.frameId === measure.frameId).map(async frame => ({
    frame, info: await run(tabId, frame, initializePlayer, [-1]),
  })));
  if (!allowed()) return;
  const best = ranked.filter(x => x.info?.score > 0).sort((a, b) => b.info.score - a.info.score)[0];
  if (!best) return;
  const { frame, info } = best;
  if (info.protected) { stats.protected = true; return; }
  if (info.blocked) stats.blocked = true;
  stats.waiting = !!info.waiting;
  const isReady = async () => {
    if (!allowed()) return false;
    const tab = await chrome.tabs.get(tabId);
    return allowed() && !tab.active && tab.mutedInfo?.muted && !tab.pendingUrl &&
      pageUrl(tab.url, url, { keepRoute: true }) === url;
  };
  const attempt = async stage => {
    if (!await isReady()) return;
    const result = await run(tabId, frame, initializePlayer, [stage]);
    if (result?.blocked) stats.blocked = true;
    if (!result?.attempted) return;
    visit.changed = true;
    if (stage) visit.target = frame.documentId;
    if (stage === 0) stats.prepared = true;
    if (stage === 1) stats.play = true;
    if (stage === 2) stats.control = true;
  };
  if (measure && (!info.hasVideo || info.score < 50)) return;
  if (!measure && !visit.prepared.has(frame.documentId)) {
    visit.prepared.add(frame.documentId);
    await attempt(0);
    return;
  }
  if (info.score < 50) {
    if (elapsed < 800 || frame.frameId || visit.mounted || info.hasVideo || info.hasControl || !await isReady()) return;
    const embeds = (frame.result.links || []).filter(l => l.embed && (l.mounted || l.lazy));
    if (embeds.length !== 1 || !embeds[0].lazy || frame.result.players?.some(p => !p.hint && !p.metadata)) return;
    const src = watchLink(embeds[0].url, url);
    if (!src || src === url) return;
    visit.mounted = true;
    if (await run(tabId, frame, mountPlayerFrame, [src])) {
      stats.mounted = true;
      visit.changed = true;
      progress('Loading the embedded player…');
    }
    return;
  }
  const ref = frame.result.frameUrl;
  if (!pageUrl(ref, url)) return;
  const players = (frame.result.players || []).filter(p => !p.hint && !p.metadata && !p.protected);
  const checkTypes = async (urls, api) => {
    progress('Checking the player’s file type…');
    if (visit.parser !== frame.documentId) {
      await inject({ target: { tabId, documentIds: [frame.documentId] }, files: ['bg/mp4-info.js'] }, 500);
      visit.parser = frame.documentId;
      if (!await isReady()) return;
    }
    stats.checkedTypes = (stats.checkedTypes || 0) + urls.length;
    await Promise.all(urls.map(async endpoint => {
      const needHeight = !!measure || (!api && !visit.selection && (!stats.labels.size || urls.length > 1) && !players[0]?.height &&
        !urlHeight(endpoint) && !players[0]?.sources?.some(s => s.url === endpoint && sourceHeight(s.labels)));
      const args = needHeight ? [measure?.blob || endpoint, false, true] : [endpoint, api];
      const result = await run(tabId, frame, videoType, args, 2000);
      if (!allowed()) return;
      if (result?.rateLimited) throw new Error('The site rate-limited the request (HTTP 429).');
      if (result?.protected) {
        stats.protected = true;
        visit.types.set(endpoint, { protected: true, documentId: frame.documentId });
        return;
      }
      const type = typeof result === 'string' ? result : result?.type;
      if (typeof type !== 'string' || !declaredSource({ type, url: endpoint }, ref)) return;
      const height = Number.isInteger(result?.height) ? result.height : null;
      if (height) stats.measured = (stats.measured || 0) + 1;
      visit.types.set(endpoint, { type, documentId: frame.documentId, height });
      stats.confirmedTypes = visit.types.size;
    }));
  };
  if (measure) {
    if (players.length === 1 && await isReady()) await checkTypes(measure.urls, false);
    return;
  }
  // Without a suffix or a type, require two labelled alternatives on one
  // player or a single new response corroborating the current selection.
  const checked = visit.endpoints ||= new Set();
  const current = visit.selection?.pending?.candidate;
  const cap = current ? 6 : 4;
  if (checked.size < cap && info.hasVideo && players.length === 1) {
    const groups = frame.result.players.filter(p => (p.api || p.menu) &&
      p.sources?.filter(s => s.labels?.length).length > 1);
    if (current && frame.documentId === visit.selection.documentId) groups.unshift({ sources: [current] });
    const missing = new Set();
    for (const group of groups) for (const s of group.sources) {
      const url = pageUrl(s.url, ref);
      if (s.type || !s.labels?.length || !url || checked.has(url) || classify(url) || !watchLink(url, ref)) continue;
      const endpoint = new URL(url);
      if (endpoint.origin !== new URL(ref).origin || endpoint.href === ref ||
          !/\/(?:media|videos?|vod|streams?|files?|playback|renditions?)\//i.test(endpoint.pathname) ||
          /%(?:2[fFeE]|5[cC]|25)|(?:^|[./_-])(?:ads?|login|logout|accounts?|users?|admin|private|delete|remove|auth|payment|billing|sessions?|drm|keys?|license|graphql|json|php|aspx?|html?|watch|analytics|tracking)(?:[./_-]|$)/i.test(endpoint.pathname)) continue;
      missing.add(endpoint.href);
    }
    if (missing.size && await isReady()) {
      const urls = [...missing].slice(0, cap - checked.size);
      for (const endpoint of urls) checked.add(endpoint);
      await checkTypes(urls, true);
      return;
    }
  }
  // A known dropdown can provide a file without needing a play gesture.
  // Give page-load responses time to arrive and never overlap two changes.
  const selection = visit.selection;
  const reveal = async () => {
    const reopen = qualities() && !selection?.stopped && !visit.stream;
    if (!info.hasVideo || selection?.pending || stats.menus >= (reopen ? 2 + 2 * (stats.attempts || 0) : 2) ||
        !await isReady()) return false;
    stats.menus++;
    if (!await run(tabId, frame, revealQualityMenu, [reopen && qualities()])) return false;
    visit.changed = true;
    stats.opened = true;
    visit.target = frame.documentId;
    progress('Checking the quality menu…');
    return true;
  };
  const checkMounted = async () => {
    // A selection can replace an extensionless source. Verify it while
    // the player still owns it, allowing one more check per change.
    const mounted = visit.mountedUrls ||= new Set();
    const limit = Math.min(7, 3 + (stats.attempts || 0));
    if (!info.hasVideo || mounted.size >= limit || players.length !== 1) return false;
    const p = players[0];
    const urls = new Set([p.current, ...(p.sources || []).map(s => s.url)].map(v => pageUrl(v, ref)).filter(Boolean));
    const endpoints = [...urls].filter(u => !mounted.has(u) && !visit.types.has(u) && !classify(u) &&
      new URL(u).origin === new URL(ref).origin && u !== ref && watchLink(u, ref) &&
      !/\.(?:php|html?|json|aspx?)$/i.test(new URL(u).pathname)).slice(0, limit - mounted.size);
    if (!endpoints.length || !await isReady()) return false;
    for (const endpoint of endpoints) mounted.add(endpoint);
    await checkTypes(endpoints, false);
    return true;
  };
  let triedMenu = false;
  if (info.hasVideo && players.length === 1 && elapsed >= 950 && qualities() && !visit.stream &&
      !players[0].blob && !selection?.pending && (visit.optionChecks || 0) < 8 + 2 * (stats.attempts || 0)) {
    const skip = nextOptions(visit, frame, players[0], stats);
    if (skip && await isReady() && qualities()) {
      if (await checkMounted() || !allowed() || !qualities()) return;
      visit.optionChecks = (visit.optionChecks || 0) + 1;
      const action = await run(tabId, frame, tryQualityOption, [skip]);
      if (!allowed()) return;
      if (recordSelection(visit, frame, players[0], action, stats)) {
        progress('Checking the player’s ' + action.label + ' option…');
        return;
      }
      if (action?.available && selection) selection.stopped = true;
      // Plyr and similar controls render quality radios inside a closed
      // two-level menu. Open those panels before requesting playback.
      if (!action?.available) {
        triedMenu = true;
        if (await reveal()) return;
      }
    }
  }
  const canPlay = !selection || (selection.stopped && !selection.files.size);
  if (canPlay && elapsed >= 800 && info.hasVideo && !stats.play && !stats.control) {
    progress('Trying muted playback in the temporary tab…');
    await attempt(1);
    if (stats.play || elapsed < 1700) return;
  }
  if (canPlay && elapsed >= 1700 && info.hasControl && !stats.control) {
    progress('Checking the player’s play control…');
    await attempt(2);
    if (stats.control || elapsed < 1800) return;
  }
  if (!triedMenu && elapsed >= 1800) await reveal();
  if (selection?.pending || elapsed >= 2600) await checkMounted();
}
