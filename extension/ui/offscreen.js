// Offscreen document used only to write to the clipboard from the background worker.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'offscreen_copy') return;
  const ta = document.getElementById('clip');
  ta.value = msg.text || '';
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  sendResponse({ ok });
  return true;
});
