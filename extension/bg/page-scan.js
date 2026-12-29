// One user-initiated snapshot. Nothing is installed in the page between scans.
import { collectPageInfo, playerSourceLists } from './sources.js';
import { classify, declaredSource, isBlockedHost, pageUrl, watchLink } from './media-types.js';
import { hostnameOf } from '../lib/util.js';

const MAX_DOCUMENTS = 32;
const MAX_GROUPS = 80;
const MAX_MANIFESTS = 12;
export const MAX_LINKS = 48;

// A removed iframe or a player API returning a never-settling promise must
// not hold the rest of the tab hostage.
export async function inject(options, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([
      chrome.scripting.executeScript({ ...options, injectImmediately: true }),
      new Promise(resolve => { timer = setTimeout(() => resolve([]), timeout); }),
    ]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function readPlayerLists(tabId, frames, timeout) {
  const documentIds = frames.filter(r => r.documentId && r.result?.players?.some(p => !p.hint && !p.protected))
    .map(r => r.documentId);
  if (!documentIds.length) return new Map();
  const results = (await Promise.all(documentIds.map(id =>
    inject({ target: { tabId, documentIds: [id] }, world: 'MAIN', func: playerSourceLists }, timeout)))).flat();
  const lists = new Map();
  for (const r of results) if (Array.isArray(r.result)) lists.set(r.documentId, r.result.slice(0, 24));
  return lists;
}

export async function readScanFrames(tabId, selectors, resourcesSince = 0) {
  let documents;
  try {
    documents = await chrome.webNavigation.getAllFrames({ tabId });
  } catch {} // Use allFrames if Chrome cannot enumerate the documents.
  const read = target => inject({ target: { tabId, ...target }, func: collectPageInfo, args: [selectors, true, true, resourcesSince] });
  if (!documents?.length) return (await read({ allFrames: true })).slice(0, MAX_DOCUMENTS);
  // Target each document separately. A restricted or disappearing ad frame
  // can otherwise make Chrome reject an injection into the whole tab.
  const targets = documents.filter(d => (!d.documentLifecycle || d.documentLifecycle === 'active') &&
    /^(https?:|about:(?:blank|srcdoc))/i.test(d.url) && !isBlockedHost(hostnameOf(d.url)))
    .sort((a, b) => a.frameId - b.frameId).slice(0, MAX_DOCUMENTS);
  const results = (await Promise.all(targets.map(d =>
    read(d.documentId ? { documentIds: [d.documentId] } : { frameIds: [d.frameId] })))).flat();
  const byId = new Map(targets.map(d => [d.frameId, d]));
  for (const r of results) {
    r.parentFrameId = byId.get(r.frameId)?.parentFrameId;
    if (!/^about:(blank|srcdoc)/i.test(r.result?.frameUrl)) continue;
    // A nested frame may inherit its origin through several blank documents.
    let parent = byId.get(r.frameId);
    for (let depth = 0; depth < byId.size && /^about:(blank|srcdoc)/i.test(parent?.url); depth++) {
      parent = byId.get(parent.parentFrameId);
    }
    if (/^https?:/i.test(parent?.url)) r.result.frameUrl = new URL(parent.url).origin + '/';
  }
  return results;
}

// Only trust an iframe for response inspection or player actions if its
// actual parent identifies it as a mounted player. A generic embed link,
// recursive sidebar, or unrelated iframe cannot nominate another document.
export function playerDocuments(frames, { actions = false } = {}) {
  const byId = new Map(frames.map(f => [f.frameId, f]));
  const allowed = new Set();
  function matches(frame, depth) {
    if (!frame?.documentId || !frame.result || depth > 8 || (actions && frame.crossOriginRedirect)) return false;
    if (!frame.frameId || allowed.has(frame.documentId)) return true;
    const parent = byId.get(frame.parentFrameId ?? 0);
    const url = frame.redirectedFrom || frame.result.frameUrl?.split('#')[0];
    return !!url && parent?.result?.links?.some(l => l.mounted && l.embed && l.url.split('#')[0] === url) &&
      matches(parent, depth + 1);
  }
  for (const frame of frames) if (matches(frame, 0)) allowed.add(frame.documentId);
  return allowed;
}

// Match public player APIs within the same document by an exact source URL.
// A still-empty player may instead be matched by its own DOM container ID.
function playerSources(player, lists, frameUrl, solePlayer) {
  const sources = new Map();
  function add(source) {
    const s = declaredSource(source, frameUrl);
    if (!s) return;
    const prev = sources.get(s.url);
    if (!prev || !prev.labels?.length) sources.set(s.url, s);
  }
  for (const s of (player.sources || []).slice(0, 32)) add(s);
  if (player.current) add({ url: player.current, type: '' });
  if (!player.hint && !player.metadata && !player.protected) {
    // An extensionless src may be identifiable only after the player API
    // supplies its MIME type. Match first, validate every emitted file above.
    const identities = new Set([player.current, ...(player.sources || []).slice(0, 32).map(s => s?.url)]
      .map(value => pageUrl(value, frameUrl)).filter(Boolean));
    const list = lists?.find(group => {
      if (!Array.isArray(group) || group.length > 32) return false;
      if (identities.size) return group.some(s => identities.has(pageUrl(s?.url, frameUrl)));
      if (player.playerId) return group[0]?.playerId === player.playerId;
      // Both worlds must independently see just one video and the public
      // player instance must be directly associated with that element.
      return solePlayer && !player.blob && group[0]?.bound === true;
    });
    for (const s of list || []) add(s);
  }
  return [...sources.values()];
}

// Keep player groups distinct. Metadata, cached resources and links to the
// same file are weaker evidence, never extra cards or unrelated alternatives.
export function planScan(frames, lists, tabUrl, known = new Set()) {
  const players = [];
  const links = new Map();
  const protectedUrls = new Set();
  const linkUrl = (value, base) => pageUrl(value, base, { keepRoute: true });
  const tabLink = linkUrl(tabUrl, tabUrl) || tabUrl;
  const tabBase = tabLink.split('#')[0];
  for (const { frameId, documentId, result, redirectedFrom } of frames) {
    if (!result) continue;
    const frameLink = linkUrl(result.frameUrl || tabUrl, tabUrl) || (frameId ? null : tabLink);
    if (!frameLink) continue;
    const frameUrl = frameLink.split('#')[0];
    const solePlayer = result.players?.filter(p => !p.hint && !p.metadata).length === 1;
    for (const player of result.players || []) {
      const sources = playerSources(player, lists.get(documentId), frameUrl, solePlayer);
      if (!sources.length) continue;
      if (player.protected) for (const s of sources) protectedUrls.add(s.url);
      players.push({ player, sources, frameId, frameUrl, frameLink, redirectedFrom, solePlayer });
    }
    for (const link of result.links || []) {
      const url = watchLink(link.url, frameUrl);
      if (!url || url === tabLink || url === tabBase || url === frameLink || url === frameUrl ||
          links.has(url) || known.has(url) || classify(url)) continue;
      const title = typeof link.title === 'string' ? link.title.trim().slice(0, 180) : '';
      const dest = new URL(url);
      const id = ['v', 'id', 'video_id'].map(k => dest.searchParams.get(k)).find(Boolean);
      const path = dest.pathname + dest.hash.split('?')[0];
      links.set(url, { url, frameUrl, embed: !!link.embed, title: title || (path + (id ? ' · ' + id : '')).slice(0, 180), status: 'idle' });
    }
  }

  const groups = [];
  const manifests = new Map();
  const seen = new Set();
  const resolvedFrames = new Set();
  let limited = frames.some(f => f.result?.limited);
  let remaining = 512 * 1024; // URL characters, including signed query strings
  const order = p => p.hint ? 2 : p.metadata ? 1 : 0;
  players.sort((a, b) => order(a.player) - order(b.player));
  for (const { player, sources, frameId, frameUrl, frameLink, redirectedFrom, solePlayer } of players) {
    const direct = [];
    const base = { frameId, frameUrl, title: player.title, poster: pageUrl(player.poster, frameUrl) };
    for (const s of sources) {
      if (player.hint && seen.has(s.url) && !player.metadata) continue;
      if (s.url.length > remaining) { limited = true; continue; }
      remaining -= s.url.length;
      if (s.type === 'http') {
        if (!player.protected && protectedUrls.has(s.url)) continue;
        direct.push(s);
      } else if (!manifests.has(s.url)) {
        if (manifests.size >= MAX_MANIFESTS) { limited = true; continue; }
        manifests.set(s.url, { ...base, ...s, protected: protectedUrls.has(s.url), hint: player.hint && !player.metadata });
      }
      seen.add(s.url);
      if (!player.hint) {
        resolvedFrames.add(frameLink);
        if (redirectedFrom) resolvedFrames.add(redirectedFrom);
      }
    }
    if (!direct.length) continue;
    if (groups.length >= MAX_GROUPS) { limited = true; continue; }
    // Publishers frequently repeat a player's sources in structured data,
    // sometimes in reverse order. A shared file can identify one player, but
    // a list spanning multiple players must never combine them.
    if (player.metadata) {
      let matches = groups.filter(g => g.frameId === frameId && g.direct.some(a => direct.some(b => a.url === b.url)));
      if (player.menu && (player.playerId || solePlayer)) {
        const owners = groups.filter(g => g.frameId === frameId && !g.player.metadata && !g.player.hint &&
          (player.playerId ? g.player.playerId === player.playerId : !g.player.playerId));
        if (owners.length === 1 && !matches.length) matches = owners;
        if (owners.length && matches.some(g => !owners.includes(g))) continue;
      }
      if (matches.length === 1) {
        const group = matches[0];
        group.title ||= base.title;
        group.poster ||= base.poster;
        for (const s of direct) {
          const existing = group.direct.find(v => v.url === s.url);
          if (!existing && group.direct.length < 32) group.direct.push(s);
          else if (existing && !existing.labels?.length) existing.labels = s.labels;
        }
      }
      if (matches.length) continue;
    }
    const currentUrl = pageUrl(player.current, frameUrl);
    const current = direct.find(s => s.url === currentUrl);
    groups.push({ ...base, player, direct, current: current?.url || '', anchor: current || direct[0] });
  }
  for (const url of resolvedFrames) links.delete(url);
  return { groups, protectedUrls, manifests: [...manifests.values()], links: [...links.values()].slice(0, MAX_LINKS),
    limited: limited || links.size > MAX_LINKS };
}

// A temporary copy has its own frame IDs. Reuse an ID only for an actual
// matching document on the original page. A gallery keeps its own links.
export function mergeDeepPlan(plan, extra, frames) {
  const frameIds = new Map();
  for (const frame of frames) {
    const ref = frame.result?.frameUrl?.split('#')[0];
    if (ref) frameIds.set(ref, frameIds.has(ref) ? null : frame.frameId);
  }
  const frameFor = item => frameIds.get(item.frameUrl) ?? (-2 - item.frameId);
  // An unrelated widget may rotate domains or change content on every
  // visit. If the original already has media, only let unidentified frames
  // enrich documents present there. Explicit player embeds remain eligible.
  const requireMatch = extra.unidentifiedFrames && !!(plan.groups.length || plan.manifests.length);
  const eligible = item => !requireMatch || !item.frameId || frameIds.get(item.frameUrl) != null;
  plan.limited ||= extra.limited;
  for (const url of extra.protectedUrls) plan.protectedUrls.add(url);
  for (const item of extra.groups) {
    if (!eligible(item)) continue;
    const frameId = frameFor(item);
    const matches = plan.groups.filter(g => g.frameId === frameId &&
      g.direct.some(a => item.direct.some(b => a.url === b.url)));
    if (matches.length > 1) continue;
    const group = matches[0];
    if (!group) {
      if (plan.groups.length >= MAX_GROUPS) { plan.limited = true; continue; }
      plan.groups.push({ ...item, frameId, deep: true });
      continue;
    }
    group.deep = true;
    group.title ||= item.title;
    group.poster ||= item.poster;
    if (group.player.hint && !item.player.hint) group.player = item.player;
    for (const s of item.direct) {
      const old = group.direct.find(v => v.url === s.url);
      if (old) {
        if (!old.labels?.length) old.labels = s.labels;
      } else if (group.direct.length < 32) group.direct.push(s);
      else plan.limited = true;
    }
  }
  for (const group of plan.groups) {
    if (!group.direct.some(s => plan.protectedUrls.has(s.url))) continue;
    group.player = { ...group.player, protected: true };
  }
  for (const item of extra.manifests) {
    if (!eligible(item)) continue;
    const existing = plan.manifests.find(m => m.url === item.url);
    if (existing) existing.deep = true;
    else if (plan.manifests.length < MAX_MANIFESTS) plan.manifests.push({ ...item, frameId: frameFor(item), deep: true });
    else plan.limited = true;
  }
  for (const item of plan.manifests) if (plan.protectedUrls.has(item.url)) item.protected = true;
}
