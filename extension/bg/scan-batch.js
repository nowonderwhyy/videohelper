import { MAX_LINKS } from './page-scan.js';

// The panel can close while a check is running. Store only progress counts
// in the tab snapshot. The queue, cancellation and live work belong here.
const jobs = new WeakMap();

export function checkingAll(scan) {
  return jobs.has(scan);
}

// A native helper may still be handling a probe after the user presses Stop.
// Retire its result immediately without disconnecting unrelated downloads.
export async function untilStopped(promise, signal) {
  if (!signal) return promise;
  let stop;
  try {
    const cancelled = new Promise(resolve => {
      stop = () => resolve(undefined);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export function stopQueue(scan) {
  const job = jobs.get(scan);
  if (!job) return;
  scan.batch.status = 'stopping';
  job.controller.abort();
  job.broadcast();
}

export function startQueue(scan, current, broadcast, check) {
  if (scan?.status !== 'done' || !scan.links.length || jobs.has(scan) ||
      scan.links.some(link => link.status === 'running')) return { started: false };
  // Never accept a list supplied by a message, follow new recommendations
  // or automatically visit an embedded player offered by an earlier check.
  const queue = [...new Set(scan.links.map(link => link.url))].slice(0, MAX_LINKS);
  const counts = scan.batch = { status: 'running', total: queue.length, completed: 0, resolved: 0, failed: 0, offered: 0 };
  const controller = new AbortController();
  const job = { controller, signal: controller.signal, broadcast };
  jobs.set(scan, job);
  const valid = () => current() && scan.batch === counts && !job.signal.aborted;
  async function run() {
    let row;
    try {
      for (const url of queue) {
        if (!valid()) return;
        row = scan.links.find(link => link.url === url);
        if (!row) continue;
        const result = await check(url, job);
        if (!valid()) return;
        counts.completed++;
        if (result?.media_hash) counts.resolved++;
        else if (result?.players) counts.offered++;
        else counts.failed++;
        if (job.rateLimited) { counts.status = 'limited'; return; }
        broadcast();
        // Also space out fast helper-only results on a large gallery.
        if (counts.completed < queue.length) {
          await untilStopped(new Promise(resolve => setTimeout(resolve, 350)), job.signal);
        }
      }
      counts.status = 'done';
    } catch {
      counts.status = 'interrupted';
    } finally {
      jobs.delete(scan);
      if (current() && scan.batch === counts) {
        if (row?.status === 'running') {
          row.status = 'idle';
          delete row.progress;
        }
        if (job.signal.aborted) counts.status = 'stopped';
        broadcast();
      }
    }
  }
  void run();
  return { started: true };
}
