// The mutable counters live only while scanning. Only the fixed text below
// goes into session state, the panel and its Copy details button.
export function scanDetails(kind) {
  return { kind, labels: new Set(), documents: 0, players: 0, lists: 0, files: 0, manifests: 0,
    inspected: 0, apiGroups: 0, observed: 0, menus: 0, passes: 0 };
}

// Translate failures to a small set of local explanations. Error messages
// from the browser or helper can contain private paths, URLs and headers.
export function noteScanError(stats, error) {
  const message = String(error?.message || error);
  if (stats.disabled || /cancelled|canceled|no tab with id|tab was closed/i.test(message)) {
    stats.cancelled = true;
    return;
  }
  stats.failed = true;
  if (/\bdrm\b|protected media/i.test(message)) stats.protected = true;
  else if (/too many requests|rate[- ]limit|\b429\b/i.test(message.replace(/https?:\/\/\S+/gi, ''))) {
    stats.rateLimited = true;
    stats.issue = 'The site rate-limited the request.';
  }
  else if (/not found|\b(?:404|410)\b/i.test(message)) stats.issue = 'The requested page was unavailable.';
  else if (/sign[ -]?in|log[ -]?in|private|unauthori[sz]ed|restricted|forbidden|\b(?:401|403)\b/i.test(message)) {
    stats.issue = 'The site denied access or requires sign-in.';
  } else if (/too long|time[ -]?out|timed out/i.test(message)) stats.issue = 'The check reached its time limit.';
  else if (/mute/i.test(message)) stats.issue = 'The temporary tab could not be muted.';
  else if (/changed pages/i.test(message)) stats.issue = 'The player navigated to a different page.';
  else if (/read the|site access|cannot access|permission/i.test(message)) stats.issue = 'Check extension access to this website.';
  else stats.issue = stats.helper === 'error' ? 'The local helper could not complete the check.' : 'The browser could not complete the check.';
}

export function countScan(stats, frames, lists, plan) {
  stats.passes++;
  stats.documents = Math.max(stats.documents, frames.filter(f => f.result).length);
  stats.players = Math.max(stats.players, frames.reduce((n, f) =>
    n + (f.result?.players || []).filter(p => !p.hint && !p.metadata).length, 0));
  stats.lists = Math.max(stats.lists, [...lists.values()].reduce((n, group) => n + group.length, 0));
  stats.files = Math.max(stats.files, plan.groups.reduce((n, g) => n + g.direct.length, 0));
  stats.manifests = Math.max(stats.manifests, plan.manifests.length);
  stats.limited ||= plan.limited;
  stats.protected ||= !!plan.protectedUrls.size;
}

export function qualityHint(stats) {
  if (!stats.browser) return 'The menu lists qualities but no video files. Try Deep scan.';
  if (!stats.active) return 'The menu lists qualities only. Enable muted playback in Scan options and retry.';
  if (stats.redirected) return 'The player redirected to another site. Open the player page and try Deep scan there.';
  if (stats.checkedTypes && !stats.confirmedTypes) return 'The site didn’t confirm the file types for its quality options.';
  if (!stats.qualityEnabled && stats.players && stats.labels.size >= 2) {
    return 'Only quality labels were found. Enable “Try quality options” in Scan options and retry.';
  }
  if (stats.attempts) return 'The player did not expose a usable file after a quality change.';
  return 'Only quality labels were found. No eligible quality control was available.';
}

export function scanReport(stats, media, links = 0) {
  const noun = (n, s) => n + ' ' + s + (n === 1 ? '' : 's');
  const usable = media.filter(m => !m.has_drm && !m.dismissed && !m.audio_source);
  const choices = usable.reduce((n, m) => n + m.variants.length, 0);
  const protectedMedia = stats.protected || media.some(m => m.has_drm);
  const title = stats.kind === 'deep' ? 'Deep scan' : stats.kind === 'link' ? 'Link check' : 'Page scan';
  const labels = [...stats.labels].filter(v => typeof v === 'string' &&
    /^(?:\d{2,4}p(?:\d{2,3})?|[248]k|sd|hd|fhd|uhd|full hd|low|medium|high|very high|original|source)$/i.test(v)).slice(0, 12);
  let summary;
  if (usable.length) summary = noun(usable.length, 'video') + ' · ' + noun(choices, 'download option');
  else if (protectedMedia) summary = 'Protected media detected.';
  else if (stats.cancelled) summary = 'The check was cancelled.';
  else if (stats.failed) summary = 'The check couldn’t finish.';
  else if (links) summary = noun(links, 'player link') + ' available to check.';
  else if (labels.length) summary = 'The menu showed quality labels without usable media addresses.';
  else if (stats.players) summary = 'A player appeared without a usable media address.';
  else summary = 'No usable video source appeared.';
  const lines = [];
  if (stats.issue) lines.push(stats.issue);
  if (usable.length && stats.cancelled) lines.push('The temporary check was cancelled. Earlier results were kept.');
  if (stats.documents) lines.push([noun(stats.documents, 'document'), noun(stats.players, 'player'),
    noun(stats.lists, 'player source list')].join(' · '));
  if (stats.browser) {
    const when = stats.early ? 'from page load' : stats.attached ? 'after page load' : '';
    lines.push(when ? 'API check ' + when + ' · ' + noun(stats.inspected, 'response') + ' · ' + noun(stats.apiGroups, 'media group')
      : 'API inspection was unavailable.');
    lines.push(noun(stats.observed, 'media request') + ' observed in the temporary tab.');
    if (stats.configs) lines.push(noun(stats.configs, 'runtime player configuration') + ' exposed media sources.');
    if (stats.blob) lines.push('Matched a player blob to its complete video request.');
    if (stats.checkedTypes) lines.push('Confirmed ' + (stats.confirmedTypes || 0) + ' of ' + stats.checkedTypes + ' file types.');
    if (stats.measured) lines.push('Read video dimensions from ' + noun(stats.measured, 'MP4 header') + '.');
    const actions = [];
    if (stats.prepared) actions.push('prepared player');
    if (stats.mounted) actions.push('loaded embedded player');
    if (stats.play) actions.push('requested muted playback');
    if (stats.control) actions.push('used player play control');
    if (stats.opened) actions.push('opened quality menu');
    if (stats.attempts) actions.push('tried ' + noun(stats.attempts, 'quality option'));
    lines.push(actions.length ? 'Player actions · ' + actions.join(', ') + '.' :
      stats.active ? 'No player action was needed or available.' : 'Active playback was off.');
    if (stats.blocked) lines.push('The player or browser refused an action.');
    else if (stats.waiting && !stats.control && choices < 2) lines.push('The hidden player was still waiting for video metadata.');
    if (stats.redirected) lines.push('Player actions were skipped after a redirect to another site.');
    if (stats.matched) lines.push('Matched ' + noun(stats.matched, 'file') + ' to player selections.');
    if (stats.unmatched) lines.push('Stopped changing quality because the player did not return a distinct file.');
    if (stats.redirectedFrame) lines.push('Inspected a redirected player without using its controls.');
  }
  if (stats.documents) lines.push(noun(stats.files, 'direct file') + ' · ' + noun(stats.manifests, 'stream playlist'));
  if (labels.length) lines.push('Menu labels · ' + labels.join(', '));
  if (stats.helper === 'miss') lines.push('The helper found no usable formats.');
  if (stats.helper === 'partial') lines.push('The helper returned incomplete quality information.');
  if (stats.helper === 'ready') lines.push('The helper returned formats for this video.');
  if (stats.helper === 'error' && !stats.issue) lines.push('The helper reported an error.');
  if (stats.helper === 'missing') lines.push('The local helper was unavailable.');
  if (stats.disabled) lines.push('Temporary tabs were off.');
  if (stats.limited) lines.push('A scan limit was reached.');
  if (usable.some(m => m.manifest_error)) lines.push('At least one playlist could not be read.');
  if (!usable.length && !links && !protectedMedia && !stats.failed && !stats.cancelled && !stats.disabled) {
    if (labels.length) lines.push(qualityHint(stats));
    else if (stats.browser && !stats.active && stats.players) lines.push('Enable muted playback in Scan options to try the player.');
    else lines.push(stats.browser ? 'Some players require a visible tab or a user gesture.' : 'Try Deep scan for players that load later.');
  }
  return { summary: title + ' · ' + summary, lines };
}
