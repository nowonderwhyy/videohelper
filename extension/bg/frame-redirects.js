import { pageUrl } from './media-types.js';

// Only the selected temporary tab is eligible. WebRequest supplies a stable
// requestId across redirects, but navigations lack a documentId until commit.
// Require both events before associating a player with the new document.
export function observeFrameRedirects(tabId) {
  const web = chrome.webRequest, nav = chrome.webNavigation;
  if (!web?.onBeforeRedirect || !nav?.onCommitted) return;
  const rows = new Map(), seen = new Set();
  const filter = { tabId, types: ['sub_frame'], urls: ['http://*/*', 'https://*/*'] };

  function request(d) {
    if (d.tabId !== tabId || d.type !== 'sub_frame' || d.frameId <= 0) return;
    const row = rows.get(d.frameId);
    return row && row.request === d.requestId ? row : null;
  }
  const matches = (d, row) => d.parentDocumentId === row.parent && d.parentFrameId === row.parentFrame &&
    d.documentLifecycle === 'active' && pageUrl(d.url, row.url) === row.url;

  function before(d) {
    if (d.tabId !== tabId || d.type !== 'sub_frame' || d.frameId <= 0) return;
    if (seen.has(d.requestId)) {
      const row = request(d);
      if (row && !matches(d, row)) rows.delete(d.frameId);
      return;
    }
    rows.delete(d.frameId); // Any new navigation invalidates the old association.
    if (seen.size >= 64 || !d.requestId) return;
    seen.add(d.requestId);
    const url = pageUrl(d.url, d.url);
    if (!url || !d.parentDocumentId || d.parentFrameId < 0 || d.method !== 'GET' ||
        d.documentLifecycle !== 'active') return;
    rows.set(d.frameId, { request: d.requestId, parent: d.parentDocumentId,
      parentFrame: d.parentFrameId, original: url, url, hops: 0 });
  }

  function redirect(d) {
    const row = request(d);
    if (!row) return;
    const next = pageUrl(d.redirectUrl, row.url);
    if (!next || !matches(d, row) || ++row.hops > 6 || ![301, 302, 303, 307, 308].includes(d.statusCode)) {
      rows.delete(d.frameId);
      return;
    }
    row.crossOrigin ||= new URL(next).origin !== new URL(row.url).origin;
    row.url = next;
  }

  function complete(d) {
    const row = request(d);
    if (!row) return;
    if (row.hops && matches(d, row) && d.statusCode === 200) row.done = true;
    else rows.delete(d.frameId);
  }

  function commit(d) {
    if (d.tabId !== tabId) return;
    const row = rows.get(d.frameId);
    if (!row) return;
    if (!row.document && row.hops && matches(d, row) && d.documentId &&
        d.transitionQualifiers?.includes('server_redirect') && !d.transitionQualifiers.includes('client_redirect')) {
      row.document = d.documentId;
    } else rows.delete(d.frameId);
  }

  function match(frames) {
    const byId = new Map(frames.map(f => [f.frameId, f]));
    for (const frame of frames) {
      const row = rows.get(frame.frameId);
      if (!row?.done || !row.document || frame.documentId !== row.document ||
          frame.parentFrameId !== row.parentFrame || pageUrl(frame.result?.frameUrl, row.url) !== row.url) continue;
      const parent = byId.get(row.parentFrame);
      if (parent?.documentId !== row.parent || !parent.result?.links?.some(l =>
        l.embed && l.mounted && pageUrl(l.url, parent.result.frameUrl) === row.original)) continue;
      frame.redirectedFrom = row.original;
      frame.crossOriginRedirect = !!row.crossOrigin;
    }
  }

  const events = [
    [web.onBeforeRequest, before], [web.onBeforeRedirect, redirect], [web.onCompleted, complete],
    [web.onErrorOccurred, d => { if (request(d)) rows.delete(d.frameId); }], [nav.onCommitted, commit],
  ];
  function stop() {
    for (const [event, fn] of events) event.removeListener(fn);
    rows.clear();
    seen.clear();
  }
  if (events.some(([event]) => !event?.addListener || !event.removeListener)) return;
  try {
    for (const [event, fn] of events) {
      if (fn === commit) event.addListener(fn);
      else event.addListener(fn, filter);
    }
    return { match, stop };
  } catch { stop(); }
}
