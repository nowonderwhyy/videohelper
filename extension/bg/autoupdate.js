// Settings → Keep yt-dlp up to date. Once a day, while nothing is downloading, the helper asks pip
// whether there is a newer yt-dlp and installs it. The helper keeps the date of the last check (for
// every browser on this PC) and never replaces yt-dlp while a download, analysis or preview runs.

import { state, broadcast, onStateChange } from './state.js';
import { native } from './native.js';

const WAIT_MS = 30_000; // after the helper starts or the last download ends
const BUSY_RETRY_MS = 10 * 60_000; // the helper was busy (e.g. analysing a page): try again later
let timer = null;
let running = false;
let notBefore = 0;

function due() {
  // Older helpers don't report ytdlp_update, so they never update on their own.
  return state.settings.auto_update_ytdlp !== false && native.isConnected && native.info?.ytdlp_update?.due === true && state.jobs.size === 0;
}

function schedule() {
  if (timer || running || !due()) return;
  timer = setTimeout(run, Math.max(WAIT_MS, notBefore - Date.now()));
}

async function run() {
  timer = null;
  if (running || !due()) return;
  running = true;
  native.hold('auto-update');
  try {
    const res = await native.rawRequest('update_ytdlp', { auto: true }, 20 * 60_000);
    if (res?.skipped === 'busy') notBefore = Date.now() + BUSY_RETRY_MS;
  } catch {
    // The helper notes the failure and tries again an hour later.
  }
  try {
    if (native.isConnected) native.info = await native.rawRequest('hello', {}, 15_000); // new version and date for Settings
  } catch {}
  running = false;
  native.release('auto-update');
  broadcast();
}

export function initAutoUpdate() {
  native.onStatus(schedule);
  onStateChange(schedule);
}
