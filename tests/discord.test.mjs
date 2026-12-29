import test from 'node:test';
import assert from 'node:assert/strict';

// Exercise the background worker's real queue with a fake native port. No
// network access, real webhook, or Discord account is needed.
const store = {};
const tabMessages = [];
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  storage: {
    local: {
      get: async key => ({ [key]: store[key] }),
      set: async patch => Object.assign(store, patch),
      remove: async key => { delete store[key]; },
      setAccessLevel: async options => assert.equal(options.accessLevel, 'TRUSTED_CONTEXTS'),
    },
    session: { set: async patch => { store.session = patch; } },
  },
  tabs: { query: async () => [{ id: 7 }], sendMessage: async (id, msg) => tabMessages.push(msg) },
  cookies: { getAll: async () => [] },
};

const { state, viewFor } = await import('../extension/bg/state.js');
const { native } = await import('../extension/bg/native.js');
const { handleNativeEvent, redownloadHistory } = await import('../extension/bg/downloads.js');
const { loadDiscord, configureDiscord, sendToDiscord, saveGif } = await import('../extension/bg/discord.js');
const hook = 'https://discord.com/api/webhooks/123456789012345678/FAKE_secret-7';
const path = 'D:\\Downloads\\local.gif';
const url = 'https://video.twimg.com/tweet_video/Clip_1.mp4';
const media = { tab_id: 7, hash: 'gif', gif: true, type: 'http', url, page_url: 'https://x.com/example',
  filename: 'local', variants: [{ url, extension: 'mp4' }] };
const finish = job_id => handleNativeEvent({ event: 'job_finished', job_id, path, size: 120 });
const calls = [];
native.ensure = async () => ({ gif: true });
native.hold = native.release = () => {};

test.beforeEach(async () => {
  state.completed = [];
  state.notifications = [];
  state.jobs.clear();
  Object.assign(state.settings, { download_dir: 'D:\\Downloads', show_desktop_notifications: false });
  calls.length = tabMessages.length = 0;
  native.request = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'download') setImmediate(() => finish(args.job_id));
    if (cmd === 'discord_upload') return { sent: true };
  };
  await configureDiscord(null);
});

test('a webhook is stored outside settings, normalized, masked from tabs and removable', async () => {
  const input = hook.replace('discord.com/api/', 'discordapp.com/api/v10/') + '?thread_id=123';
  await configureDiscord('  ' + input + '  ');
  assert.equal(store.discord_webhook, hook + '?thread_id=123');
  await loadDiscord();
  assert.equal(viewFor(7).discordConfigured, true);
  assert.deepEqual(tabMessages.at(-1), { type: 'x_gif_options', discord: true });
  for (const bad of [hook.replace('https:', 'http:'), hook.replace('discord.com', 'discord.com.example.org'),
    hook.replace('discord.com', 'example@discord.com'), hook + '?other=1', hook + '/extra', '', undefined]) {
    await assert.rejects(configureDiscord(bad), /Paste a Discord webhook/);
  }
  assert.equal(store.discord_webhook, hook + '?thread_id=123');
  assert.ok(!JSON.stringify([viewFor(7), tabMessages]).includes('FAKE_secret'));
  await configureDiscord(null);
  assert.equal(store.discord_webhook, undefined);
  assert.equal(viewFor(7).discordConfigured, false);
  await assert.rejects(saveGif(media, { discord: true }), /Settings/);
  assert.equal(calls.length, 0);
});

test('only a deliberate share uploads the completed GIF, never a normal save or history replay', async () => {
  await configureDiscord(hook);
  assert.equal(await saveGif(media), 'finished');
  assert.deepEqual(calls.map(c => c.cmd), ['download']);
  assert.equal(await saveGif(media, { discord: true }), 'sent');
  assert.deepEqual(calls.map(c => c.cmd), ['download', 'download', 'discord_upload']);
  assert.deepEqual(calls.at(-1).args, { path, webhook_url: hook });
  assert.equal(state.completed[0].discord_sent, true);
  const job_request = state.completed[0].request;
  assert.ok(!JSON.stringify([viewFor(7), job_request, tabMessages]).includes('FAKE_secret'));
  await redownloadHistory({ job_request, action: 'download_gif', media_type: 'http' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(c => c.cmd), ['download', 'download', 'discord_upload', 'download']);
});

test('failed Discord delivery leaves the GIF intact, hides the URL and permits a manual resend', async () => {
  await configureDiscord(hook);
  await saveGif(media);
  const [entry] = state.completed;
  native.request = async () => { throw new Error('HTTP error ' + hook); };
  assert.equal(await sendToDiscord(entry.id), 'upload_failed');
  assert.equal(entry.status, 'finished');
  assert.equal(entry.path, path);
  assert.ok(!JSON.stringify(viewFor(7)).includes('FAKE_secret'));
  native.request = async () => ({ sent: true });
  const sends = await Promise.all([sendToDiscord(entry.id), sendToDiscord(entry.id)]);
  assert.deepEqual(sends, ['sent', 'sending']);
  await assert.rejects(sendToDiscord(path), /no longer available/);
  entry.action = 'download';
  await assert.rejects(sendToDiscord(entry.id), /no longer available/);
});

test('changing the destination before completion cancels the upload without losing the local GIF', async () => {
  await configureDiscord(hook);
  native.request = async (cmd, args) => {
    calls.push(cmd);
    if (cmd === 'download') {
      await configureDiscord(hook + 'new');
      finish(args.job_id);
    }
  };
  assert.equal(await saveGif(media, { discord: true }), 'upload_failed');
  assert.deepEqual(calls, ['download']);
  assert.equal(state.completed[0].status, 'finished');
});
