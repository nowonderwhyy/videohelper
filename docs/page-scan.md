# How page scans find videos and quality options

**Scan page** in the popup or sidebar works even when the network detector has seen no videos. A publisher can list 480p and 1080p files in an idle player before the browser chooses a source. The [HTML media specification](https://html.spec.whatwg.org/multipage/media.html#location-of-the-media-resource) allows `currentSrc` to be empty. Waiting for a request could miss both files.

The design separates **media** from **links to players**. A gallery with six linked thumbnails might expose six watch pages and no media URLs. **Check qualities** resolves one item under **Video links**. **Scan all** checks the listed items in sequence. Both add results to the gallery’s panel and leave downloading to you.

## Passive discovery with Scan page

1. **Read the rendered page on demand.** Use [Chrome scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting#type-InjectionTarget) to inspect the DOM of accessible frames in an isolated world. Search [open shadow roots](https://dom.spec.whatwg.org/#dom-element-shadowroot) as well as the ordinary document. Resolve relative URLs against each document's base. Keep frame and document identity through the scan and discard late results after navigation. [Chrome distinguishes documents from frames](https://developer.chrome.com/docs/extensions/reference/api/webNavigation#frame_ids).
2. **Collect evidence per video.** Read existing quality menus and check public player APIs in the page's JavaScript environment where available. Leave playback, controls, scrolling and settings alone. Repeating the scan after scrolling can pick up newly rendered items.
3. **Resolve advertised qualities.** Reuse the [manifest parser](../extension/bg/manifests.js) with a limited number of requests. An [HLS master playlist](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.4.2) advertises variants, sometimes with separate audio. [DASH representations](https://dashif.org/dash.js/pages/usage/abr/manual-quality-selection.html) identify individual qualities. Keep the master URL for downloads that need separate tracks. Never manufacture higher resolutions by editing a URL.
4. **Use the helper selectively.** [yt-dlp's generic extractor](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/generic.py) can recognize embedded players and site-specific markup in fetched HTML. Use current-page analysis as a fallback. Leave gallery and embed links for explicit selection, avoiding automatic requests to every linked page. Manifest reads and helper analysis can contact media sites even though the player stays idle.

## How to interpret the evidence

| Source | Decision |
| --- | --- |
| HTML and lazy players | Read `src`, child `<source>` elements and [lazy `data-src` declarations](https://github.com/verlok/vanilla-lazyload#lazy-video). Use source labels such as [Plyr's `size`](https://github.com/sampotts/plyr#the-source-setter). A [video element's height](https://html.spec.whatwg.org/multipage/media.html#the-video-element) can describe its display box. |
| Player configuration | Read [Video.js setup data](https://legacy.videojs.org/guides/setup/). [Video.js `currentSources()`](https://legacy.videojs.org/api/player#currentSources) and [JW Player `allSources`](https://docs.jwplayer.com/players/reference/playlist-events) can expose additional files. Public instances such as [hls.js](https://hlsjs.video-dev.org/api-docs/hls.js.hls) and [Shaka Player](https://shaka-project.github.io/shaka-player/docs/api/shaka.Player.html#getAssetUri) may retain a manifest URL behind a blob player. Merge only sources tied to the same item. |
| Custom elements and quality menus | Check declared sources, typed media URLs, quality maps and accessible player properties. [Quality levels](https://docs.jwplayer.com/players/reference/getqualitylevels) can describe resolutions without providing URLs. A label alone belongs in **Scan details**. See [how the scanner matches qualities to files](quality-discovery.md). |
| Publisher metadata | Look for [`VideoObject` in JSON-LD and microdata](https://developers.google.com/search/docs/appearance/structured-data/video). [Schema.org](https://schema.org/VideoObject) distinguishes `contentUrl` for media from `embedUrl` for a player. [Open Graph](https://ogp.me/#structured) associates type and height with the preceding video entry. Keep distinct videos separate. |
| Links and recent resources | Check links and [Resource Timing entries](https://www.w3.org/TR/resource-timing/#dom-performanceresourcetiming-initiatortype). A successful request with a recognized media type can identify an address without an extension. The `video` initiator alone also covers posters, and [WordPress](https://developer.wordpress.org/reference/functions/wp_video_shortcode/#source) can mark HTML player links as `video/youtube` or `video/vimeo`. |

## Checking a gallery

After **Scan page** or **Deep scan**, **Scan all** appears beside **Video links** when links remain. The [queue](../extension/bg/scan-batch.js) checks up to 48 distinct links from that list, one at a time. Each uses the same options as an individual check. Review the list first. Each visit can consume bandwidth, count as a view and affect site preferences.

- Progress counts links. A single link can produce several video cards. The final summary separates resolved links, failures and items with players to check separately. Newly offered embeds stay out of the running queue.
- **Stop** keeps completed results. A helper request already in progress may finish, but its late result is discarded. The queue can continue when the popup closes. Navigating away ends the scan, and an interrupted queue never restarts automatically.
- Ordinary failures leave **Try again** available and the queue moves on. A rate limit reported by the helper or HTTP 429 on a temporary watch page stops the queue. Wait before retrying. **Scan all** starts a new pass over the links still listed.

## When to open a temporary muted tab

- **Deep scan** starts with the passive scan. If the page is readable and no protected player was detected, it visits the current URL in a fresh tab and merges matching files and playlists. The copy can differ from the original, especially after scrolling or navigating within an app.
- **Check qualities** normally asks yt-dlp about one selected link first. [The browser fallback](../extension/bg/link-scan.js) can run for unsupported, empty or blob-only results. It also checks generic or HTML5 results with just one video format or missing heights. Usable helper choices survive if the browser finds nothing better. A client-side route such as `#/watch/42` needs the browser directly. Access, DRM and rate-limit errors stop the check.
- **Check player** can appear if the selected page declares an unloaded embed and yields no media. The scanner offers up to four embeds one level deep and leaves them for a separate check.

### Scan options

| Setting | Default | Effect on Deep scan and link checks |
| --- | --- | --- |
| **Allow a temporary muted tab** (`browser_link_scan`) | On | Turning it off disables Deep scan and limits link checks to yt-dlp. |
| **Try muted playback if needed** (`active_player_scan`) | On | Turning it off still allows response inspection in the copy but skips player actions. Sites can still autoplay. |
| **Try quality options** (`quality_option_scan`) | Off | With both other switches on, try up to six resolutions per temporary visit on a qualifying player. This can use extra data and change the site’s saved quality. |

**Scan page** stays passive with any combination of these settings.

## Inside a temporary check

1. [Open an inactive tab](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-create). [Verify the window, browsing mode and mute state](../extension/bg/link-tab.js) before navigating. A site can use the signed-in session, run scripts, load ads, autoplay media, consume data and record a view. Visits can affect preferences and appear in browser history even with playback attempts disabled.
2. Start the [response observer](../extension/bg/scan-observer.js) at [document start](https://developer.chrome.com/docs/extensions/reference/api/scripting#type-RegisteredContentScript) when possible. A [temporary rule](../extension/bg/scan-start.js) marks frame navigations in the selected tab. A [site service worker](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest#interact-w-service-workers) can return a cached document without that marker. In that case attach to specific documents later. Inspect eligible results from the site's own Fetch and XMLHttpRequest reads, including JSON decoded from small byte buffers. [Extract media fields](../extension/bg/api-sources.js) from JSON and live player configurations and recognize playlist text. Skip common account, advertising and tracking paths. The observer never replays the site's API calls.
3. Take repeated snapshots. Match media response types to the corresponding frame and [document ID](https://developer.chrome.com/docs/extensions/reference/api/webRequest#event-onHeadersReceived) to identify URLs with no filename extension. Buffer these observations without request headers because Chrome does not guarantee [navigation and network event ordering](https://developer.chrome.com/docs/extensions/reference/api/webNavigation#relation_to_webrequest_events).
4. Read [inline player configurations](../extension/bg/inline-player.js) as data. Reject computed expressions and callbacks. A [redirected embed](../extension/bg/frame-redirects.js) can still supply sources when its navigation matches a frame declared by the parent. Skip player actions after a redirect to another origin.
5. If choices are missing, [rank plausible players](../extension/bg/player-visit.js) in the top document and declared embeds. Active checks can scroll a player into view, load a clearly identified lazy iframe, request metadata, [try playback](../extension/bg/active-player.js) or [open a quality menu](../extension/bg/quality-menu.js). Only **Try quality options** permits [selecting resolutions](../extension/bg/quality-option.js) in the inactive copy. These checks filter forms, ads, login prompts and payment controls using heuristics. The site controls what its buttons do.
6. Close the temporary tab before resolving playlists. Activating, moving or unmuting the tab cancels its check, stops any running link queue for that page and leaves the tab open.

## Boundaries

Treat page data as untrusted. [Chrome's network guidance](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests#xhr-vs-content-scripts) warns against arbitrary privileged fetches. Validate HTTP(S) URLs, preserve signed queries, filter known ad hosts and stream fragments, and scope cookies and referrers to the destination. Parse configuration as data without evaluating page-supplied code.

A `blob:` address can identify a complete file or a [MediaSource object](https://www.w3.org/TR/media-source-2/#mediasource-object-url) fed with stream fragments. For a complete file, [match](../extension/bg/scan-evidence.js) the observed HTTP GET, the object URL the page created from its response and the URL mounted on a video in the same document. An unused prefetch or a partial response is insufficient. A segmented player needs an underlying manifest, file or supported extractor.

Binary or late responses, expired URLs, closed shadow roots and inaccessible frames can hide choices. Chrome can [defer playback in hidden tabs](https://developer.chrome.com/blog/play-returns-promise), and some sites require [trusted user input](https://html.spec.whatwg.org/multipage/interaction.html#activation-triggering-input-event). In those cases, opening the video and starting playback can help the network detector. [Protected media](https://www.w3.org/TR/encrypted-media/#dom-htmlmediaelement-mediakeys) remains unsupported.

## Reading Scan details

The [local report](../extension/bg/scan-details.js) summarizes the latest page scan or link check. **Scan all** has a separate progress summary for the entire queue. A page report excludes separately resolved links. The report counts video cards and offered options. A single fallback option can remain when a playlist fails to load. The counts do not verify downloads.

For repeated snapshots, the report shows peak counts of readable documents, players, source lists, direct files, playlists, inspected API responses and media groups. Observed media requests are counted separately. Other lines describe helper results, actions, limits, up to 12 menu labels, quality attempts and files matched to selections. A request can trigger a [play event](https://html.spec.whatwg.org/multipage/media.html#internal-play-steps) before playback actually starts.

The extension keeps scan results, including media URLs, in session storage for the original page. **Copy details** puts only the summary and diagnostic lines on the clipboard. It omits addresses, titles, cookies, headers and response bodies. VideoHelper does not upload the report.

## Work limits

- The [collector](../extension/bg/sources.js) visits up to 24,000 elements per document per snapshot, reads small JSON configurations as data, and checks the most recent 300 resource entries. It skips requests that predate a single-page navigation. A long feed can exceed the limits.
- A single idle player can declare a playlist in a short inline Shaka, Hls.js or dash.js setup. The collector recognizes a literal URL or a simple string constant passed to an engine created in that script. This works even if a hidden player stalls while attaching its MediaSource. It skips computed addresses, ambiguous playlists and scripts containing protection settings.
- The [scan planner](../extension/bg/page-scan.js) targets up to 32 documents and keeps up to 80 direct groups, 12 manifests and 48 unresolved links. Match player APIs by source URL or the identity of an empty player in the same document. With one empty video, a directly attached player instance can supply its sources.
- The [detector](../extension/bg/detector.js) reads up to three manifests concurrently. Each speculative read has a timeout and a 2 MiB body limit. An HLS master can trigger one further playlist read for duration, live status and protection information. These requests reject redirects and omit cross-origin cookies. A playlist requiring redirects or authentication may show just one option.
- A temporary visit takes repeated snapshots until it finds sufficient evidence or reaches a limit. Helper analysis and playlist reads have separate timeouts. The visit buffers up to 96 media requests. Each observed document contributes up to 48 inspected responses and 24 media groups.
- The active check considers up to eight documents per pass. It can check up to three mounted sources, three unlabelled MP4 alternatives and four labelled menu or API addresses. Quality changes can raise the mounted limit to seven and the API limit to six. These [same-origin file checks](quality-discovery.md#files-with-no-extension-or-resolution-label) reject redirects. Menu and API address checks omit credentials. A `HEAD` request can be followed by a byte range of up to 32 KiB when type or resolution information is missing.
- A scan reuses the existing media cards, preferences and download jobs. It skips automatic ffmpeg previews for newly declared files. The panel can still load poster images. The extension uses its existing permissions and the current native helper.

## Acceptance tests

The [collector tests](../tests/sources.test.mjs), [response tests](../tests/scan-observer.test.mjs) and [player tests](../tests/active-player.test.mjs) exercise injected code. The [discovery tests](../tests/discovery.test.mjs) cover scans, web requests and job selection. For browser verification use the [local player lab](../tests/fixtures/README.md), which records requests and player events on two loopback ports.

| Fixture | Expected outcome |
| --- | --- |
| Two idle players, one with signed 480p and 1080p sources | Two cards. Copy and Download use the chosen URL exactly. No playback or player mutation. |
| Lazy source in an iframe, an open shadow root and an inaccessible frame | Accessible videos survive independently. Relative URLs resolve in the correct document. |
| Repeated metadata, malformed JSON, poster, ad and stream fragments | Valid files survive once. Unrelated assets stay out of the picker. |
| HLS with separate audio, DASH and a protected player | Advertised qualities appear. Audio remains available. Protected media cannot be downloaded. |
| Gallery with watch links and an ordinary navigation menu | Only plausible video links appear. Resolving one leaves the others untouched. |
| Scan all with a failure, a newly offered embed and a rate limit | Check the starting list in sequence. Leave the embed for later, stop at HTTP 429 and keep earlier results. No download starts. |
| Stop during a helper lookup or a temporary visit | Ignore late results and leave remaining links available. Taking over a temporary tab leaves it open. |
| Linked player populated by a timer, an embedded DASH player or a manifest fetched without a filename extension | Recover the advertised choices even when the helper alone returns an unsupported URL. Close the temporary tab and use the player's page context when downloading. |
| Page with an unloaded player iframe plus recommendations | Active checks can load a single clearly marked player inside the temporary copy. Offer unresolved embeds for explicit checking. No requests to recommendations. |
| Early Fetch and XHR responses with two heights | A temporary check with inspection from page load finds both heights without replaying requests. |
| Full video blob, separate unused prefetch, labelled extensionless sources | Offer only the file assigned to a player or the alternatives with verified video response types. |
| A main player and unrelated sidebar, or a page that creates a different widget host on each load | Prefer the original player. An unidentified frame created only in the copy cannot add a duplicate of an existing video. |
| Native play event or dedicated overlay reveals the API | Passive scans and checks with player actions off leave the controls alone. Active checks try the player only in the copy. |
| Menu with labels only, one that swaps files, or unrelated buttons | Keep bare labels in diagnostics. With explicit opt-in, match distinct files to the same player. Leave unrelated controls untouched. |
| A signed URL, private fields and a large response | Verify report counts and any limit warning. Copy details must exclude titles, addresses, credentials and raw responses. |
| Muted tab option disabled, or the user moves or activates the temporary tab | Respect the opt-out. Keep a claimed tab open and discard the unfinished result. |
| Rescan, later network detection and navigation during a slow lookup | Preserve the user's selection, avoid duplicate cards and discard stale results. |
