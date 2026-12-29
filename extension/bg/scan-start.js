// Registered scripts are URL-scoped. Only the temporary tab receives the
// non-secret timing marker that enables the observer at document_start.
const SCRIPT = 'vh-media-scan';
export const SCAN_SCRIPTS = ['bg/scan-observer.js', 'bg/api-sources.js', 'bg/inline-player.js'];
const FIRST = 12_000_000;
const LIMIT = 13_000_000;
const active = new Map(); // temporary tab -> session rule
let pending = Promise.resolve();
let nextId = FIRST;

// Serialize the shared registration and rule updates, never the visits.
function serialize(operation) {
  pending = pending.then(operation).catch(() => {});
  return pending;
}

async function release(ids) {
  try {
    if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
  } finally {
    if (!active.size) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT] });
  }
}

async function arm(tabId, tag) {
  if (!Number.isInteger(tabId) || tabId < 0 || !chrome.scripting?.registerContentScripts ||
      !chrome.scripting.unregisterContentScripts || !chrome.declarativeNetRequest?.updateSessionRules) return;
  if (!active.size) await chrome.scripting.registerContentScripts([{
    id: SCRIPT, js: SCAN_SCRIPTS,
    matches: ['http://*/*', 'https://*/*'], allFrames: true,
    world: 'MAIN', runAt: 'document_start', persistAcrossSessions: false,
  }]);
  const previous = active.get(tabId);
  const id = nextId++;
  if (nextId === LIMIT) nextId = FIRST;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: previous ? [previous] : [], addRules: [{
    id, priority: 1,
    condition: { tabIds: [tabId], resourceTypes: ['main_frame', 'sub_frame'] },
    action: { type: 'modifyHeaders', responseHeaders: [
      { header: 'Server-Timing', operation: 'append', value: SCRIPT + ';desc="' + tag + '"' },
    ] },
  }] });
  active.set(tabId, id);
}

export async function prepareScanStart(tabId) {
  const tag = crypto.randomUUID();
  // The caller can always use the tag for a later, targeted injection.
  await serialize(() => arm(tabId, tag).catch(() => release([])));
  return tag;
}

export function finishScanStart(tabId) {
  return serialize(async () => {
    const id = active.get(tabId);
    if (!id) return;
    active.delete(tabId);
    await release([id]);
  });
}

// A worker can stop while the browser still holds session rules and scripts.
export function resetScanStarts() {
  return serialize(async () => {
    const stale = [];
    try {
      const live = new Set(active.values());
      for (const { id, action } of await chrome.declarativeNetRequest.getSessionRules()) {
        if (id < FIRST || id >= LIMIT || live.has(id)) continue;
        if (action?.responseHeaders?.some(h => h.header.toLowerCase() === 'server-timing' &&
            h.value?.startsWith(SCRIPT + ';desc="'))) stale.push(id);
      }
    } finally {
      await release(stale);
    }
  });
}
