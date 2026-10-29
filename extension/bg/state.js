// Central in-memory state of the background worker, persisted to storage.session so
// a service-worker restart doesn't lose detected media, and pushed to open panels.

import { getSettings, DEFAULT_SETTINGS } from '../lib/settings.js';
import { native } from './native.js';

export const state = {
  tabs: new Map(), // tabId -> TabState
  jobs: new Map(), // job_id -> Job (queued / running)
  completed: [], // finished / failed downloads of this browser session, newest first
  notifications: [], // panel notices, newest first
  previews: new Map(), // media hash -> { image, video } data URLs (not persisted)
  settings: { ...DEFAULT_SETTINGS },
};

// Resolves once restoreState() finished; event handlers await it after a worker restart.
export let readyPromise = Promise.resolve();
export function setReady(p) {
  readyPromise = p;
}

export function getTab(tabId, create = true) {
  let t = state.tabs.get(tabId);
  if (!t && create) {
    t = { id: tabId, url: '', title: '', favicon_url: '', incognito: false, media: new Map(), children: new Set(), probe: null, page: null };
    state.tabs.set(tabId, t);
  }
  return t;
}

export function findMedia(tabId, hash) {
  if (tabId != null) {
    return state.tabs.get(Number(tabId))?.media.get(hash) || null;
  }
  for (const t of state.tabs.values()) {
    if (t.media.has(hash)) return t.media.get(hash);
  }
  return null;
}

// ---- Persistence -------------------------------------------------------------

let persistTimer = null;

export function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, 500);
}

async function persistNow() {
  const tabs = [...state.tabs.values()].map((t) => ({ ...t, media: [...t.media.values()], children: [...t.children].slice(-500) }));
  try {
    await chrome.storage.session.set({
      vh_state: {
        tabs,
        completed: state.completed.slice(0, 50),
        notifications: state.notifications.slice(0, 20),
        jobs: [...state.jobs.values()],
      },
    });
  } catch (e) {
    console.warn('persist failed', e);
  }
}

// ---- Downloads that survive a browser restart ---------------------------------------
// Downloads (not from private windows) are also kept in storage.local, without cookies, so
// after the browser or the helper closed they come back as "Interrupted", ready to resume.

const RESUME_KEY = 'vh_resume';
let resumeSig = null;
let restored = false; // never overwrite the saved list before it was read

function storedJob(j) {
  const { cookies, cookie_header, ...request } = j.request || {};
  request.headers = Object.fromEntries(Object.entries(request.headers || {}).filter(([k]) => !/^(cookie|authorization)$/i.test(k)));
  const p = j.progress || {};
  return {
    ...j,
    pausing: false,
    stopping: false,
    thumbnail_url: j.thumbnail_url?.startsWith('data:') ? null : j.thumbnail_url,
    progress: { downloaded: p.downloaded ?? null, total: p.total ?? null, percent: p.percent ?? null },
    request,
  };
}

async function persistResumable() {
  if (!restored) return;
  const jobs = [...state.jobs.values()].filter((j) => j.kind === 'ytdlp' && !j.incognito);
  // Written right away (the browser may be closing) but only when a download starts, ends,
  // changes state or gains a percent; not on every update.
  const sig = jobs.map((j) => `${j.job_id}|${j.status}|${j.filename}|${Math.floor(j.progress?.percent || 0)}`).join(',');
  if (sig === resumeSig) return;
  resumeSig = sig;
  try {
    if (jobs.length) await chrome.storage.local.set({ [RESUME_KEY]: jobs.map(storedJob) });
    else await chrome.storage.local.remove(RESUME_KEY);
  } catch (e) {
    console.warn('persist failed', e);
  }
}

// A download that was running when the extension, the browser or the helper closed. The helper
// kept its partial files, so Resume continues it.
function interrupted(job) {
  return { ...job, status: 'interrupted', resume: !!job.resume || job.status !== 'queued', pausing: false, stopping: false, launched: false };
}

export async function restoreState() {
  state.settings = await getSettings();
  try {
    const { vh_state } = await chrome.storage.session.get('vh_state');
    if (vh_state) {
      for (const t of vh_state.tabs || []) {
        state.tabs.set(t.id, { ...t, media: new Map(t.media.map((m) => [m.hash, m])), children: new Set(t.children || []) });
      }
      state.completed = vh_state.completed || [];
      state.notifications = vh_state.notifications || [];
      // Running jobs stop when the worker restarts (the helper stops them when the port closes).
      for (const job of vh_state.jobs || []) {
        if (['queued', 'paused', 'interrupted'].includes(job.status)) {
          state.jobs.set(job.job_id, job);
        } else if (job.kind === 'ytdlp') {
          state.jobs.set(job.job_id, interrupted(job));
        } else {
          state.completed.unshift({
            id: `c_${job.job_id}`,
            job_id: job.job_id,
            status: 'failed',
            error: 'The download was interrupted (the extension restarted).',
            filename: job.filename,
            ext: job.ext,
            title: job.title,
            page_url: job.page_url,
            favicon_url: job.favicon_url,
            thumbnail_url: job.thumbnail_url,
            media_url: job.request?.url,
            request: job.request,
            timestamp: Date.now(),
          });
        }
      }
      // Drop tabs that no longer exist.
      const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
      for (const id of [...state.tabs.keys()]) if (!open.has(id)) state.tabs.delete(id);
    }
    // After a browser restart only storage.local still has them.
    const { [RESUME_KEY]: saved } = await chrome.storage.local.get(RESUME_KEY);
    for (const job of saved || []) {
      if (!job?.job_id || state.jobs.has(job.job_id) || state.completed.some((c) => c.job_id === job.job_id)) continue;
      state.jobs.set(job.job_id, job.status === 'paused' ? job : interrupted(job));
    }
  } catch (e) {
    console.warn('restore failed', e);
  }
  restored = true;
}

// ---- Panels (popup / sidebar) -------------------------------------------------

const ports = new Set(); // { port, tabId, windowId }

export function addPanelPort(entry) {
  ports.add(entry);
  entry.port.onDisconnect.addListener(() => ports.delete(entry));
}

export function panelPorts() {
  return ports;
}

let broadcastTimer = null;
let lastBroadcast = 0;

// Throttled to one update per 200 ms. Panels and the change hooks (badge, menus) run on the
// trailing edge, so they always see the final state, e.g. a job that ended mid-throttle.
export function broadcast() {
  persistSoon();
  persistResumable();
  if (broadcastTimer) return;
  const wait = Math.max(0, 200 - (Date.now() - lastBroadcast));
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    lastBroadcast = Date.now();
    for (const p of ports) sendState(p);
    onChangeHooks.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        console.warn('state hook', e);
      }
    });
  }, wait);
}

const onChangeHooks = new Set();
export function onStateChange(fn) {
  onChangeHooks.add(fn);
}

export function sendState(p) {
  try {
    p.port.postMessage({ type: 'state', state: viewFor(p.tabId) });
  } catch {}
}

export function sendPreview(hash) {
  const pv = state.previews.get(hash);
  if (!pv) return;
  for (const p of ports) {
    const tab = state.tabs.get(p.tabId);
    if (!tab || !tab.media.has(hash)) continue;
    try {
      p.port.postMessage({ type: 'preview', hash, ...pv });
    } catch {}
  }
}

export function sendAllPreviews(p) {
  const tab = state.tabs.get(p.tabId);
  if (!tab) return;
  for (const hash of tab.media.keys()) {
    const pv = state.previews.get(hash);
    if (pv) {
      try {
        p.port.postMessage({ type: 'preview', hash, ...pv });
      } catch {}
    }
  }
}

export function sortMedia(list, order) {
  const arr = [...list];
  if (order === 'newest') return arr.sort((a, b) => b.discovered_at - a.discovered_at);
  if (order === 'oldest') return arr.sort((a, b) => a.discovered_at - b.discovered_at);
  // smart: site-extracted first, then longest, then biggest, then oldest.
  const score = (m) => (m.type === 'ytdlp' ? 1 : 0);
  return arr.sort(
    (a, b) =>
      score(b) - score(a) ||
      (b.live ? 1 : 0) - (a.live ? 1 : 0) ||
      (b.duration || 0) - (a.duration || 0) ||
      (bestSize(b) || 0) - (bestSize(a) || 0) ||
      a.discovered_at - b.discovered_at,
  );
}

function bestSize(m) {
  return m.variants?.[m.selected || 0]?.size || m.size || 0;
}

export function viewFor(tabId) {
  const tab = state.tabs.get(tabId);
  const settings = state.settings;
  const media = tab ? sortMedia([...tab.media.values()].filter((m) => !m.dismissed), settings.media_order) : [];
  return {
    tab: tab ? { id: tab.id, url: tab.url, title: tab.title, favicon_url: tab.favicon_url, incognito: tab.incognito, probe: tab.probe, listing: tab.listing || null, link: tab.link || null } : { id: tabId },
    media: media.map((m) => ({ ...m, headers: undefined, cookie_header: undefined })),
    // Playlist cards: the panel needs the number, title and length of each video.
    playlists: (tab?.playlists || []).filter((p) => !p.dismissed).map((p) => ({ ...p, entries: p.entries.map(({ index, title, duration }) => ({ index, title, duration })) })),
    jobs: [...state.jobs.values()].map((j) => ({ ...j, request: undefined })),
    completed: state.completed.map((c) => ({ ...c, request: undefined, log_tail: c.log_tail })),
    notifications: state.notifications,
    helper: native.snapshot(),
    settings,
  };
}

// ---- Panel notifications -----------------------------------------------------

export function addNotification(n) {
  const id = n.id || `n_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  state.notifications = state.notifications.filter((x) => x.id !== id);
  state.notifications.unshift({ level: 'info', ...n, id, timestamp: Date.now() });
  state.notifications = state.notifications.slice(0, 20);
  broadcast();
  return id;
}

export function removeNotification(id) {
  state.notifications = state.notifications.filter((x) => x.id !== id);
  broadcast();
}
