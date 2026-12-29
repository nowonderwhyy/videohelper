// Keep the webhook separate from settings, diagnostics, download requests and
// history. Only the worker and the local uploader need the saved credential.
import { state, broadcast, addNotification, onStateChange } from './state.js';
import { startMediaAction } from './downloads.js';
import { native } from './native.js';

const KEY = 'discord_webhook';
let webhook = null;

function canonicalWebhook(value) {
  const match = typeof value === 'string' && value.length <= 512 &&
    /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{1,20})\/([\w-]+)\/?(?:\?thread_id=(\d{1,20}))?$/.exec(value.trim());
  if (!match) throw new Error('Paste a Discord webhook URL copied from your channel.');
  const [, id, token, thread] = match;
  return 'https://discord.com/api/webhooks/' + id + '/' + token + (thread ? '?thread_id=' + thread : '');
}

export async function loadDiscord() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const saved = (await chrome.storage.local.get(KEY))[KEY];
  webhook = saved ? canonicalWebhook(saved) : null;
  state.discordConfigured = !!webhook;
}

export async function configureDiscord(value) {
  const next = value === null ? null : canonicalWebhook(value);
  if (next) await chrome.storage.local.set({ [KEY]: next });
  else await chrome.storage.local.remove(KEY);
  webhook = next;
  state.discordConfigured = !!next;
  broadcast();
  // Open timelines should gain or lose the button without a page refresh.
  const tabs = await chrome.tabs.query({ url: ['https://*.x.com/*', 'https://*.twitter.com/*'] });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, { type: 'x_gif_options', discord: !!next }, { frameId: 0 }).catch(() => {});
  }
}

// Only completed GIFs can be shared. No path supplied by a page or the UI is used.
export async function sendToDiscord(id) {
  const entry = state.completed.find(c => c.id === id);
  if (!webhook) throw new Error('Set a webhook in Settings → Discord first.');
  if (entry?.status !== 'finished' || entry.action !== 'download_gif' || !/\.gif$/i.test(entry.path)) {
    throw new Error('This GIF is no longer available.');
  }
  if (state.discordSending.has(id)) return 'sending';
  state.discordSending.add(id);
  broadcast();
  try {
    const result = await native.request('discord_upload', { webhook_url: webhook, path: entry.path }, 120_000);
    if (!result?.sent) throw new Error('Discord did not confirm delivery. Check the channel before sending again.');
    entry.discord_sent = true;
    return 'sent';
  } catch (e) {
    const message = String(e.message || '').trim();
    const description = !message || /https?:|webhooks\/|timed out|in time|stopped/i.test(message)
      ? 'Check the channel before sending again. Your local GIF is safe.' : message;
    addNotification({ level: 'error', title: 'GIF saved locally. Discord upload failed.', description });
    return 'upload_failed';
  } finally {
    state.discordSending.delete(id);
    broadcast();
  }
}

// Sharing is a one-time choice, never replayed by a restored download, Retry,
// or history. Keep local success independent of the Discord result.
export async function saveGif(media, { discord = false, variantIndex, filename } = {}) {
  const destination = webhook;
  if (discord && !destination) throw new Error('Set a webhook in Settings → Discord first.');
  const { job_id } = await startMediaAction(media, { action: 'download_gif', variantIndex, filename });
  const outcome = await new Promise(resolve => {
    const check = () => {
      const job = state.jobs.get(job_id);
      if (job && !['paused', 'interrupted'].includes(job.status)) return;
      unsubscribe();
      resolve(job || state.completed.find(c => c.job_id === job_id));
    };
    const unsubscribe = onStateChange(check);
    check();
  });
  if (!discord || outcome?.status !== 'finished') return outcome?.status || 'cancelled';
  if (webhook !== destination) {
    addNotification({ level: 'warning', title: 'GIF saved locally', description: 'The webhook changed. Use Send to Discord in Complete to share this GIF.' });
    return 'upload_failed';
  }
  return sendToDiscord(outcome.id);
}
