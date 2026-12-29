// X reuses player elements while scrolling. Follow the video, never the first
// media item on the page or a poster inferred from another post.
(() => {
  const controls = new WeakMap();
  let discordEnabled = false;
  const outcomes = {
    finished: 'Saved ✓', paused: 'Paused', cancelled: 'Cancelled',
    interrupted: 'Interrupted', failed: 'Save failed', sent: 'Sent ✓',
    sending: 'Sending…', upload_failed: 'Saved locally only',
  };

  function source(video) {
    const url = video.currentSrc || video.src;
    return !video.mediaKeys && /^https:\/\/video\.twimg\.com\/tweet_video\/[\w-]+\.mp4(?:\?[^\s#]*)?$/.test(url) ? url : null;
  }

  function update(video) {
    const player = video.closest('[data-testid="videoComponent"]');
    if (!player) return;
    const url = source(video);
    const old = controls.get(player);
    if (old?.video === video && old.url === url && old.bar.isConnected) return;
    old?.bar.remove();
    controls.delete(player);
    if (!url) return;

    const bar = document.createElement('div');
    bar.className = 'videohelper-gif-actions';
    const save = actionButton(video, url, bar, false);
    const discord = actionButton(video, url, bar, true);
    discord.hidden = !discordEnabled;
    bar.append(save, discord);
    controls.set(player, { bar, url, video });
    player.append(bar);
  }

  function actionButton(video, url, bar, discord) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = discord ? 'videohelper-discord' : 'videohelper-save-gif';
    const title = discord ? 'Save GIF and send to Discord' : 'Save animated GIF with VideoHelper';
    const label = discord ? 'Discord' : 'Save GIF';
    button.title = title;
    button.setAttribute('aria-live', 'polite');
    button.textContent = label;
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted || button.disabled || !video.isConnected || source(video) !== url) return;
      if (discord && (!discordEnabled || !confirm('Save this GIF and send it to your configured Discord channel?'))) return;
      for (const item of bar.children) item.disabled = true;
      button.textContent = discord ? 'Sending…' : 'Saving…';
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'save_x_gif', url, discord });
        button.textContent = outcomes[reply?.result] || 'Save failed';
        if (!reply?.ok || reply.result === 'failed' || reply.result === 'upload_failed') {
          button.title = 'Open VideoHelper for details.';
        }
      } catch {
        button.textContent = 'Refresh page';
      }
      setTimeout(() => {
        button.textContent = label;
        button.title = title;
        for (const item of bar.children) item.disabled = false;
      }, 3000);
    });
    return button;
  }

  function applyOptions(options) {
    discordEnabled = options?.discord === true;
    for (const button of document.querySelectorAll('.videohelper-gif-actions > .videohelper-discord')) {
      button.hidden = !discordEnabled;
    }
  }

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'x_gif_options') applyOptions(msg);
  });
  chrome.runtime.sendMessage({ type: 'x_gif_options' }).then(reply => applyOptions(reply?.result)).catch(() => {});

  // Media events also cover videos added later by X's infinite timeline.
  for (const type of ['loadstart', 'loadedmetadata', 'play', 'emptied', 'encrypted']) {
    document.addEventListener(type, event => {
      if (event.target instanceof HTMLVideoElement) update(event.target);
    }, true);
  }
  document.querySelectorAll('video').forEach(update);
})();
