// A selected watch page can create its player after the helper has read
// the HTML. Only visit that page, never the anchors it contains.
import { withLinkTab, linkTabResponses, matchRedirectedPlayers, rateLimited } from './link-tab.js';
import { declaredSource, pageUrl, watchLink } from './media-types.js';
import { collectSelections } from './quality-evidence.js';
import { sourceHeight, urlHeight } from './sources.js';
import { untilStopped } from './scan-batch.js';
import { planScan, playerDocuments, readScanFrames } from './page-scan.js';
import { readScanEvidence } from './scan-evidence.js';
import { advancePlayer } from './player-visit.js';
import { countScan, scanDetails } from './scan-details.js';
import { isRestrictedUrl } from '../lib/util.js';

// Do not turn access errors, private videos or rate limits into retries.
export function noExtractor(error) {
  const msg = String(error?.message || error).replace(/https?:\/\/\S+/gi, '');
  if (/drm|private|sign[ -]?in|log[ -]?in|forbidden|restricted|unauthori[sz]ed|too many requests|\b(?:401|403|404|410|429)\b/i.test(msg)) return false;
  return /unsupported (?:url|link)|(?:url|link) (?:isn['’]t|is not) supported/i.test(msg) ||
    /no (?:video |playable |supported )?formats? (?:found|available)|no (?:video|media) (?:found|could be found)/i.test(msg) ||
    /unable to extract (?:video|media|player|formats?)/i.test(msg);
}

// Generic HTML5 results may contain only a blob URL, or collapse a set of
// differently labelled files into a single "best" choice.
export function linkProbeQuality(result) {
  const formats = Array.isArray(result?.formats) ? result.formats.filter(Boolean) : [];
  if (result?.has_drm || result?.is_live || formats.some(f => f.has_drm)) return 'ready';
  const usable = formats.filter(f => !/^(?:blob|data|javascript):?$/i.test(f.protocol) && !/^html?$/i.test(f.ext));
  if (!usable.length) return 'empty';
  const videos = usable.filter(f => f.vcodec !== 'none' && !/^(?:mp3|m4a|ogg|opus|wav|flac)$/i.test(f.ext));
  return /^(?:generic|html5mediaembed)$/i.test(result.extractor) && videos.length && (videos.length === 1 || videos.some(f => !f.height))
    ? 'partial' : 'ready';
}

// Apply a type to the declaration that led to this exact request first.
// Otherwise an extensionless alternative would be lost as a weaker hint.
function applyType(frame, url, type, fromCheck = false, height = null) {
  const ref = frame.result.frameUrl;
  const file = declaredSource({ url, type }, ref);
  if (!file) return false;
  let matched = false;
  for (const p of frame.result.players || []) {
    if (p.hint || p.protected || (fromCheck && p.metadata && !p.api && !p.menu)) continue;
    let source = (p.sources ||= []).find(s => pageUrl(s.url, ref) === file.url);
    if (!source) {
      if (pageUrl(p.current, ref) !== file.url) continue;
      source = { url: file.url };
      p.sources.push(source);
    }
    if (!source.type || (type && !type.includes('octet-stream'))) source.type = type;
    if (height && height >= 90 && height <= 8640) source.labels = [height + 'p'];
    matched = true;
  }
  return matched;
}

function addObservedSources(frames, responses) {
  for (const { frameId, documentId, url, type, blob } of responses) {
    if (blob) continue; // Must be matched to a mounted blob by readScanEvidence.
    const frame = frames.find(f => f.frameId === frameId && (!documentId || f.documentId === documentId));
    if (!frame?.result || frame.result.protected || frame.result.players?.some(p => p.protected)) continue;
    if (documentId && applyType(frame, url, type)) continue;
    // The regular scan planner filters and deduplicates these hints against
    // declarations in the corresponding document. No headers are copied.
    (frame.result.players ||= []).push({ hint: true, observed: !!documentId, sources: [{ url, type }] });
  }
}

function applyChecks(frames, visit) {
  for (const [url, { documentId, type, height, protected: locked }] of visit.types) {
    const frame = frames.find(f => f.documentId === documentId);
    if (!frame?.result) continue;
    if (locked) {
      frame.result.protected = true;
      frame.result.players = frame.result.players.map(p => ({ ...p, protected: true }));
    } else applyType(frame, url, type, true, height);
  }
}

function evaluatePlan(frames, lists, url, stats, elapsed) {
  const allowed = playerDocuments(frames);
  let relevant = frames.filter(f => !f.frameId || allowed.has(f.documentId));
  let plan = planScan(relevant, lists, url);
  const hasPlayer = relevant.some(f => f.result?.players?.some(p => !p.hint && !p.metadata));
  // A sidebar or ad may load before the intended player. Only consider
  // unidentified frames late, when the page has no identifiable player.
  if (elapsed >= 5000 && relevant.length < frames.length && !stats.protected &&
      !plan.manifests.length && !plan.groups.length && !plan.links.some(l => l.embed) && !hasPlayer) {
    relevant = frames;
    plan = planScan(frames, lists, url);
    plan.unidentifiedFrames = true;
  }
  const declared = plan.groups.filter(g => !g.player.hint || g.player.metadata);
  const playerStream = plan.manifests.some(m => !m.hint);
  const labelled = hasPlayer && !!stats.labels.size;
  if (declared.length || playerStream) plan.groups = declared;
  else if (labelled) plan.groups = plan.groups.filter(g => g.player.observed);
  // A single child manifest and a preview can arrive well before a master.
  // Never treat a URL or a label as proof of the advertised variant count.
  const expected = [...stats.labels].map(label => sourceHeight([label])).filter(Boolean);
  const complete = playerStream && (!labelled || stats.master) || declared.some(group => {
    if (group.player.blobFile && !labelled) return true;
    if (group.direct.length < 2) return false;
    if (!expected.length) return group.direct.length >= stats.labels.size;
    const heights = new Set(group.direct.map(s => sourceHeight(s.labels) || urlHeight(s.url)));
    return expected.every(h => heights.has(h));
  });
  return { relevant, plan, complete, labelled, declared: !!(declared.length || playerStream) };
}

// A complete source list can still leave the picker showing two identical
// “MP4” entries. Inspect at most three unlabelled native alternatives from
// one player. An API entry or a rel=preload by itself cannot trigger this.
function unlabelledAlternatives(plan) {
  for (const { player, frameId, frameUrl, direct } of plan.groups) {
    if (player.metadata || player.hint || player.protected) continue;
    if (player.blob) {
      const file = direct.find(s => s.url === player.blobFile && s.ext === 'mp4');
      if (file && !player.height && !sourceHeight(file.labels) && !urlHeight(file.url)) {
        return { frameId, urls: [file.url], blob: player.blob };
      }
      continue;
    }
    if (direct.length < 2) continue;
    const native = new Set(player.sources?.map(s => pageUrl(s.url, frameUrl)));
    const urls = direct.filter(s => native.has(s.url) && s.ext === 'mp4' && !sourceHeight(s.labels) &&
      !urlHeight(s.url) && watchLink(s.url, frameUrl) && new URL(s.url).origin === new URL(frameUrl).origin &&
      s.url !== frameUrl && !(s.url === player.current && player.height)).map(s => s.url).slice(0, 3);
    if (urls.length) return { frameId, urls };
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readDestination(id, selected, selectors, options) {
  const { valid, stats, active, qualities } = options;
  const start = Date.now();
  let readable = false;
  const visit = { prepared: new Set(), types: new Map() };
  stats.browser = true;
  stats.active = active();
  stats.qualityEnabled = qualities();
  // Pages often attach sources after the load event, including in child
  // frames. Back off, waiting longer for a lone fallback file than a list.
  const waits = [160, 400, 550, 750, 950, 1200, 1600, 2100, 2000];
  let extra = 0, finalRead = false;
  while (waits.length) {
    const ms = waits.shift();
    if (!valid()) return;
    await delay(ms);
    if (!valid()) return;
    const info = await chrome.tabs.get(id);
    if (!valid()) return;
    if (rateLimited(id)) throw new Error('The site rate-limited the request (HTTP 429).');
    if (!info.url || info.url === 'about:blank' || info.pendingUrl) continue;
    if (info.active || !info.mutedInfo?.muted) throw new Error('Link check cancelled.');
    const url = pageUrl(info.url, selected, { keepRoute: true });
    if (!url || isRestrictedUrl(url)) throw new Error('VideoHelper can’t read the destination of this link.');
    const frames = await readScanFrames(id, selectors(url));
    if (!valid()) return;
    const main = frames.find(f => f.frameId === 0);
    const top = main?.result;
    if (!top || pageUrl(top.frameUrl, url, { keepRoute: true }) !== url) continue;
    if (visit.page && (stats.play || stats.control || stats.opened || stats.mounted || stats.attempts) &&
        (visit.page !== url || visit.document !== main.documentId)) {
      throw new Error('The player changed pages during the check. Try opening the video page directly.');
    }
    visit.page = url;
    visit.document = main.documentId;
    readable = true;
    matchRedirectedPlayers(id, frames);
    stats.redirectedFrame ||= frames.some(f => f.crossOriginRedirect);
    const lists = await readScanEvidence(id, frames, stats, options);
    if (!valid()) return;
    const observed = linkTabResponses(id);
    stats.observed = observed.length;
    addObservedSources(frames, observed);
    applyChecks(frames, visit);
    collectSelections(visit, frames, stats);
    const elapsed = Date.now() - start;
    let result = evaluatePlan(frames, lists, url, stats, elapsed);
    countScan(stats, result.relevant, lists, result.plan);
    stats.redirected = active() && new URL(url).origin !== new URL(selected).origin;
    const measure = elapsed >= 500 && !visit.measured && !visit.selection && !result.plan.manifests.length &&
      unlabelledAlternatives(result.plan);
    if ((!result.complete || measure) && !stats.protected && active() && !stats.redirected && !finalRead && elapsed < 11_000) {
      visit.changed = false;
      visit.stream = !!result.plan.manifests.length;
      const previous = visit.types.size, menus = stats.menus;
      if (measure) visit.measured = true;
      await advancePlayer(id, frames, url, visit, elapsed, stats, options, measure);
      if (!valid()) return;
      if (visit.types.size !== previous) {
        // A HEAD result is already usable on this snapshot, even on the
        // last pass or when a transient menu disappears immediately.
        applyChecks(frames, visit);
        collectSelections(visit, frames, stats);
        result = evaluatePlan(frames, lists, url, stats, elapsed);
        countScan(stats, result.relevant, lists, result.plan);
      }
      if (visit.selection?.pending && extra < 6 && Date.now() - start < 10_500) {
        extra++;
        waits.unshift(450);
      } else if (visit.changed && stats.menus > menus && qualities() && Date.now() - start < 10_500) {
        // A menu may collapse after every selection. Only a successful
        // opening earns a short reread, at most two per choice.
        waits.unshift(300);
      }
      if (visit.changed) {
        if (!waits.length) { waits.push(550); finalRead = true; }
        continue;
      }
    }
    const { relevant, plan, complete, labelled, declared } = result;
    const settling = waits.length && Date.now() - start + waits[0] < 12_000;
    if (settling && !stats.protected && !complete && (labelled || visit.selection?.pending ||
        (!plan.groups.length && !plan.manifests.length && !plan.links.some(l => l.embed)))) continue;
    const settle = complete || stats.protected ? 500 : declared ? (active() ? 3700 : 2000) : 5200;
    if (settling && elapsed < settle) continue;
    const latest = await chrome.tabs.get(id);
    if (!valid()) return;
    if (rateLimited(id)) throw new Error('The site rate-limited the request (HTTP 429).');
    if (latest.url !== info.url || latest.pendingUrl) continue;
    return { plan, url, title: top.title || latest.title, page: { title: top.title, og_image: top.og_image, selectors: top.selectors },
      readFrames: relevant.filter(f => f.result?.protected ||
        (!f.result?.limited && f.result?.players?.some(p => !p.hint && !p.metadata)))
        .map(f => pageUrl(f.result.frameUrl, url)).filter(Boolean), declared };
  }
  if (!readable) throw new Error('Couldn’t read the linked page. Check extension site access and try again.');
}

export function readLinkedPage(ownerId, url, isCurrent, selectors, {
  stats = scanDetails('link'), active = () => false, qualities = () => false, progress = () => {}, signal,
} = {}) {
  return withLinkTab(ownerId, url, isCurrent, async (id, owned, tag) => {
    let timer;
    let done = false;
    const valid = () => !done && owned();
    try {
      return await untilStopped(Promise.race([
        readDestination(id, url, selectors, { tag, valid, active, qualities, progress, stats }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('The linked player took too long to load. Try again.')), 14_000);
        }),
      ]), signal);
    } finally {
      done = true;
      clearTimeout(timer);
    }
  });
}
