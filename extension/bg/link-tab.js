import { prepareScanStart, finishScanStart } from './scan-start.js';
import { inject } from './page-scan.js';
import { observeFrameRedirects } from './frame-redirects.js';

// Reserve the tab before navigation so its requests don't trigger ordinary
// detection, helper probes or previews while the link check is running.
const owned = new Map();

export function isLinkTab(tabId) {
  return owned.has(tabId);
}

export function linkTabResponses(tabId) {
  return owned.get(tabId)?.responses;
}

export function markRateLimit(tabId) {
  const visit = owned.get(tabId);
  if (visit) visit.rateLimited = true;
}

export function rateLimited(tabId) {
  return !!owned.get(tabId)?.rateLimited;
}

export function matchRedirectedPlayers(tabId, frames) {
  for (const frame of frames) {
    delete frame.redirectedFrom;
    delete frame.crossOriginRedirect;
  }
  owned.get(tabId)?.redirects?.match(frames);
}

function release(tabId) {
  const visit = owned.get(tabId);
  if (!owned.delete(tabId)) return false;
  visit.redirects?.stop();
  return true;
}

// Unregistering a script affects future pages only. Disarm the documents
// already open in a tab the user took over, including hidden child frames.
function stopObserver(tag) {
  const late = Symbol.for('VideoHelper.lateScan');
  try { if (globalThis[late] === tag) delete globalThis[late]; } catch {}
  try { globalThis[Symbol.for('VideoHelper.mediaScan')]?.stop?.(tag); } catch {}
}

function cancelActions() {
  document[Symbol.for('VideoHelper.scanCancelled')] = true;
}

async function disarm(tabId, tag) {
  if (!chrome.scripting?.executeScript) return;
  const jobs = [
    { world: 'ISOLATED', func: cancelActions },
    { world: 'MAIN', func: stopObserver, args: [tag] },
  ];
  const run = (job, target) => inject({ ...job, target: { tabId, ...target } }, 350);
  const results = await Promise.all(jobs.map(job => run(job, { allFrames: true })));
  const retry = jobs.filter((_, i) => !results[i]?.length);
  if (!retry.length || !chrome.webNavigation?.getAllFrames) return;
  // A single restricted iframe can break allFrames. Retry each accessible
  // document independently, under the same frame limit as the scan.
  let timer;
  try {
    const frames = await Promise.race([
      chrome.webNavigation.getAllFrames({ tabId }),
      new Promise(resolve => { timer = setTimeout(() => resolve([]), 200); }),
    ]);
    const docs = frames.filter(d => d.documentId && (!d.documentLifecycle || d.documentLifecycle === 'active'));
    await Promise.all(docs.slice(0, 32).flatMap(d => retry.map(job => run(job, { documentIds: [d.documentId] }))));
  } catch {} finally {
    clearTimeout(timer);
  }
}

export async function withLinkTab(ownerTabId, url, isCurrent, visit) {
  const tabs = chrome.tabs;
  const owner = await tabs.get(ownerTabId);
  const cancelled = new Error('Link check cancelled.');
  if (!isCurrent()) throw cancelled;
  const temp = await tabs.create({ windowId: owner.windowId, active: false, url: 'about:blank' });
  const id = temp.id;
  const initiallyMuted = temp.mutedInfo?.muted;
  if (!Number.isInteger(id) || id < 0 || id === ownerTabId) throw cancelled;
  owned.set(id, { responses: [] });
  // Once claimed, a tab belongs to the user even if it becomes inactive again.
  let ownerClosed = false, claimed = false, preparing, cleanup;
  const claim = tabId => {
    if (tabId !== id || !release(id)) return;
    claimed = true;
    // The user can move a tab while the marker is still being registered.
    // finishScanStart queues the removal after registration.
    const released = finishScanStart(id);
    cleanup = preparing ? Promise.all([preparing, released]).then(([tag]) => disarm(id, tag)) : released;
  };
  const listeners = [
    [tabs.onActivated, info => claim(info.tabId)],
    [tabs.onDetached, claim],
    [tabs.onMoved, claim],
    [tabs.onRemoved, tabId => {
      if (tabId === ownerTabId) ownerClosed = true;
      if (tabId === id && release(id)) cleanup = finishScanStart(id);
    }],
  ];
  if (tabs.onUpdated) listeners.push([tabs.onUpdated, (tabId, changes) => {
    if (changes.mutedInfo?.muted === false) claim(tabId);
  }]);
  const valid = () => owned.has(id) && !ownerClosed && isCurrent();
  const taken = tab => tab.active || tab.windowId !== owner.windowId || (preparing && !tab.mutedInfo?.muted);
  function check(tab) {
    if (taken(tab)) claim(id);
    if (!valid() || tab.incognito !== owner.incognito) throw cancelled;
  }
  let result, closed = false;
  try {
    for (const [event, fn] of listeners) event.addListener(fn);
    check(temp);
    const muted = await tabs.update(id, { muted: true }) || await tabs.get(id);
    check(muted);
    if (!muted.mutedInfo?.muted) throw new Error('Could not mute the background tab.');
    preparing = prepareScanStart(id);
    const tag = await preparing;
    check(await tabs.get(id));
    owned.get(id).redirects = observeFrameRedirects(id);
    check(await tabs.update(id, { url }) || await tabs.get(id));
    result = await visit(id, valid, tag);
  } finally {
    try {
      const last = await tabs.get(id).catch(() => null);
      const mute = last?.mutedInfo;
      if (last && taken(last)) claim(id);
      if (last && owned.has(id)) {
        try {
          await tabs.remove(id);
          closed = true;
        } catch { claim(id); } // Chrome may refuse to close a tab being dragged.
      }
      if (!closed && mute?.muted && !initiallyMuted &&
          (!mute.reason || (mute.reason === 'extension' && mute.extensionId === chrome.runtime?.id))) {
        await tabs.update(id, { muted: false }).catch(() => {});
      }
    } finally {
      release(id);
      for (const [event, fn] of listeners) event.removeListener(fn);
      await (cleanup || finishScanStart(id));
    }
  }
  if (!closed || claimed || ownerClosed || !isCurrent()) throw cancelled;
  return result;
}
