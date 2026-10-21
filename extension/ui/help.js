import { getSettings, applyAppearance, VERSION } from '../lib/settings.js';
import { ICONS } from './icons.js';

for (const el of document.querySelectorAll('[data-icon]')) {
  el.innerHTML = ICONS[el.dataset.icon] || '';
}
document.getElementById('version').textContent = VERSION;
applyAppearance(await getSettings());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) getSettings().then((s) => applyAppearance(s));
});
