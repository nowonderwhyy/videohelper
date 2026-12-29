import { declaredSource, pageUrl } from './media-types.js';
import { sourceHeight, urlHeight } from './sources.js';

// Keep a small history only for the single player whose controls we used.
// A button label can describe a URL the player subsequently mounts, or
// corroborate a new labelled player response. Never label arbitrary fetches.
const quality = /^\d{2,4}p$/;
const limit = 6;

export function recordSelection(visit, frame, player, action, stats) {
  if (!quality.test(action?.label) || !action.available?.includes(action.label) ||
      (action.playerId || '') !== (player.playerId || '')) return false;
  const state = visit.selection ||= {
    documentId: frame.documentId, playerId: player.playerId, tried: new Set(), files: new Map(),
  };
  const ref = frame.result.frameUrl;
  const before = pageUrl(action.before, ref);
  const previous = new Set([player.current, ...(player.sources || []).map(s => s.url), before]
    .map(value => pageUrl(value, ref)).filter(Boolean));
  if (before && quality.test(action.previousLabel) && action.available.includes(action.previousLabel)) {
    const source = player.sources?.find(s => pageUrl(s.url, ref) === before);
    if (source || pageUrl(player.current, ref) === before) {
      remember(state, source || { url: before, type: '' }, action.previousLabel, ref);
      state.tried.add(action.previousLabel);
    }
  }
  state.tried.add(action.label);
  state.pending = { label: action.label, at: Date.now(), previous, immediate: pageUrl(action.current, ref),
    responses: frame.responses };
  visit.target = frame.documentId;
  visit.changed = true;
  stats.attempts = (stats.attempts || 0) + 1;
  return true;
}

function remember(state, source, label, ref) {
  const file = declaredSource(source, ref);
  if (!file || file.type !== 'http' || state.files.has(file.url)) return;
  const height = sourceHeight(source.labels) || urlHeight(file.url);
  if (height && height + 'p' !== label) return;
  state.files.set(file.url, { url: file.url, type: file.ct, labels: [label] });
}

// Some dropdowns fetch one rendition per change and do not mount it
// until Play. Accept only one new, self-labelled source in a continuous
// observer snapshot. Two responses, a replay or a config alone cannot
// identify a selection. The menu must never supply a missing API height.
function selectedResponse(frame, pending, ref) {
  const before = pending.responses, after = frame.responses;
  if (!before || !after || after.length !== before.length + 1) return;
  const group = after.at(-1);
  if (group.sources.length !== 1) return;
  const source = group.sources[0], url = pageUrl(source.url, ref);
  if (!url || sourceHeight(source.labels) + 'p' !== pending.label || pending.previous.has(url)) return;
  for (const [i, prior] of before.entries()) {
    if (prior.sources.length !== after[i].sources.length || prior.sources.some((s, j) =>
      s.url !== after[i].sources[j].url || pageUrl(s.url, ref) === url)) return;
  }
  return { ...source, url };
}

export function collectSelections(visit, frames, stats) {
  const state = visit.selection;
  if (!state || stats.protected) return;
  const frame = frames.find(f => f.documentId === state.documentId);
  const players = frame?.result?.players?.filter(p => !p.metadata && !p.hint);
  if (players?.length !== 1 || players[0].protected || players[0].playerId !== state.playerId) {
    state.stopped = true;
    state.pending = null;
    return;
  }
  const player = players[0], ref = frame.result.frameUrl, pending = state.pending;
  const sources = new Map();
  for (const s of player.sources || []) {
    const url = pageUrl(s.url, ref);
    if (url) sources.set(url, { ...s, url });
  }
  const current = pageUrl(player.current, ref);
  if (current && !sources.has(current)) sources.set(current, { url: current, type: '' });
  if (pending && !state.stopped) {
    const changed = [...sources.keys()].filter(url => !pending.previous.has(url) && !state.files.has(url));
    // Native currentSrc can continue pointing at the old file while a
    // dropdown's asynchronous handler is still waiting for a response.
    const mounted = pending.immediate && !pending.previous.has(pending.immediate);
    const match = changed.length === 1 && (!mounted || changed[0] === pending.immediate)
      ? sources.get(changed[0]) : !changed.length && !mounted && !player.blob && selectedResponse(frame, pending, ref);
    pending.candidate = !changed.length && match && !match.type ? match : null;
    if (match && !state.files.has(match.url)) {
      remember(state, match, pending.label, ref);
      if (state.files.has(match.url)) {
        state.pending = null;
        stats.matched = state.files.size;
      }
    }
    if (state.pending && (changed.length > 1 || Date.now() - pending.at >= 2200)) {
      // An unresolved or ambiguous response must not be matched to the next
      // quality. Stop switching, while still allowing ordinary discovery.
      state.stopped = true;
      state.pending = null;
      stats.unmatched = true;
    }
  }
  for (const [url, file] of state.files) sources.set(url, file);
  player.sources = [...sources.values()].slice(0, 32);
}

export function nextOptions(visit, frame, player, stats) {
  const state = visit.selection;
  if (state?.pending || state?.stopped || (state && state.documentId !== frame.documentId)) return;
  const labels = [...new Set(frame.menuLabels?.filter(label => /^\d{2,4}p(?:\d{2,3})?$/.test(label))
    .map(label => parseInt(label, 10) + 'p'))];
  if (labels.length < 2) return;
  const skip = new Set(state?.tried);
  for (const source of player.sources || []) {
    const height = sourceHeight(source.labels);
    if (height && declaredSource(source, frame.result.frameUrl)) skip.add(height + 'p');
  }
  if (labels.every(label => skip.has(label))) return;
  if (stats.attempts >= limit) { stats.limited = true; return; }
  return [...skip];
}
