import { inject, playerDocuments, readPlayerLists } from './page-scan.js';
import { readQualityMenus } from './quality-menu.js';
import { isLinkTab, linkTabResponses } from './link-tab.js';
import { SCAN_SCRIPTS } from './scan-start.js';

// Runs in the page world. No extension privileges or access to other frames.
function responseSnapshot(tag) {
  if (!document.hidden || document.prerendering) return null;
  const observer = globalThis[Symbol.for('VideoHelper.mediaScan')];
  if (observer) return observer.read?.(tag);
  // Service-worker generated navigations might have no Server-Timing marker.
  // The worker can still arm this exact document for subsequent responses.
  globalThis[Symbol.for('VideoHelper.lateScan')] = tag;
  return { missing: true };
}

async function responses(target, tag, valid) {
  const [result] = await inject({ target, world: 'MAIN', func: responseSnapshot, args: [tag] }, 750);
  const snapshot = result?.result;
  if (!valid() || !isLinkTab(target.tabId) || result?.documentId !== target.documentIds[0]) return;
  if (snapshot?.missing === true) {
    await inject({ target, world: 'MAIN', files: SCAN_SCRIPTS }, 750);
    return;
  }
  if (typeof snapshot?.early === 'boolean' && Array.isArray(snapshot.players)) return snapshot;
}

// Copy only expected source fields from the page world. planScan validates
// each resulting HTTP(S) URL, type and frame before it can be used.
function apiPlayers(raw) {
  const players = [];
  let remaining = 128 * 1024;
  for (const item of raw.slice(0, 24)) {
    if (!Array.isArray(item?.sources) || item.protected) continue;
    const sources = [];
    for (const s of item.sources.slice(0, 32)) {
      if (typeof s?.url !== 'string' || s.url.length > 8192 || s.url.length > remaining) continue;
      remaining -= s.url.length;
      const labels = Array.isArray(s.labels) ? s.labels.slice(0, 6).filter(l =>
        typeof l === 'number' || (typeof l === 'string' && l.length <= 64)) : [];
      sources.push({ url: s.url, type: typeof s.type === 'string' ? s.type.slice(0, 80) : '', labels });
    }
    if (sources.length) players.push({ current: '', metadata: true, api: true, sources, master: item.master === true,
      title: typeof item.title === 'string' ? item.title.slice(0, 300) : '' });
  }
  return players;
}

// A passive scan sees markup and read-only player APIs. Only an owned
// temporary tab gets a tag, enabling the response observer.
export async function readScanEvidence(tabId, frames, stats, { tag, valid = () => true } = {}) {
  const lists = readPlayerLists(tabId, frames, tag ? 850 : 4000);
  const allowed = tag && playerDocuments(frames);
  let inspected = 0, groups = 0;
  await Promise.all(frames.map(async frame => {
    if (!frame.documentId || !frame.result || !valid()) return;
    const target = { tabId, documentIds: [frame.documentId] };
    const [[menu], api] = await Promise.all([
      inject({ target, func: readQualityMenus }, 850),
      allowed?.has(frame.documentId) && isLinkTab(tabId) ? responses(target, tag, valid) : null,
    ]);
    if (!valid()) return;
    const result = frame.result = { ...frame.result, players: [...(frame.result.players || [])] };
    if (api) {
      stats.attached = true;
      stats.early ||= api.early === true;
      stats.limited ||= api.limited === true;
      inspected += Number.isInteger(api.inspected) ? Math.min(48, Math.max(0, api.inspected)) : 0;
    }
    if (api?.protected || result.players?.some(p => p.protected)) {
      if (!tag || !frame.frameId || allowed.has(frame.documentId)) stats.protected = true;
      if (api?.protected) {
        // An encrypted player can unmount before the next snapshot. Do
        // not recover its buffered requests as unrelated clear sources.
        result.protected = true;
        result.players = result.players.map(p => ({ ...p, protected: true }));
      }
      return;
    }
    const menus = menu?.documentId === frame.documentId && menu.result;
    if (Array.isArray(menus?.labels) && (!tag || !frame.frameId || allowed.has(frame.documentId))) {
      frame.menuLabels = menus.labels.slice(0, 48);
      for (const label of frame.menuLabels) if (stats.labels.size < 48) stats.labels.add(label);
    }
    const players = result.players ||= [];
    if (Array.isArray(menus?.labels) && Array.isArray(menus.players)) players.push(...menus.players);
    if (api) {
      const extra = apiPlayers(api.players);
      // The response observer is append-only. A selection can compare its
      // before/after snapshots without considering static player configs.
      if (!api.limited) frame.responses = extra;
      if (extra.some(p => p.master && p.sources.some(s => s.type === 'hls'))) stats.master = true;
      if (Array.isArray(api.configs)) {
        const configs = apiPlayers(api.configs.slice(0, 12));
        stats.configs = Math.max(stats.configs || 0, configs.length);
        players.push(...configs);
      }
      // Require all three pieces of evidence in the same document. A GET
      // returned a whole video, its Blob became an object URL, and an actual
      // native player mounted that exact URL. Never offer a detached prefetch.
      if (Array.isArray(api.blobs)) for (const item of api.blobs.slice(0, 16)) {
        if (typeof item?.id !== 'string' || !item.id.startsWith('blob:') || item.id.length > 1024) continue;
        const player = players.find(p => !p.metadata && !p.hint && p.blob === item.id);
        if (!player) continue;
        const file = linkTabResponses(tabId)?.find(r => r.blob && r.url === item.url &&
          r.documentId === frame.documentId && r.frameId === frame.frameId);
        if (file) {
          player.sources = [...(player.sources || []), { url: file.url, type: file.type }];
          player.blobFile = file.url;
          stats.blob = true;
        }
      }
      groups += extra.length;
      players.push(...extra);
    }
  }));
  stats.inspected = Math.max(stats.inspected, inspected);
  stats.apiGroups = Math.max(stats.apiGroups, groups);
  return lists;
}
