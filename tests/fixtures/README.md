# Local player lab

Run from the repository root with Python 3.9 or later.

```powershell
python -B tests/fixtures/player_lab.py --port 38791 --frame-port 38792
```

Open [the gallery](http://127.0.0.1:38791/) in a test browser with VideoHelper loaded. Omit the port arguments for two available ports. Both servers bind to loopback. They serve only generated content. Ctrl+C stops both.

With ffmpeg on PATH, the lab generates four-second, silent H.264 test patterns at 480p and 720p. It removes its scratch files before serving. Without ffmpeg, or with `--no-media`, the HTML, API responses and playlists still work. Actual media requests return 503, so skip playback, metadata, Blob, file type and download checks.

## Scan options

Use a fresh test profile or check **Scan options** before each run. The switches apply to **Deep scan**, **Check qualities** and **Scan all**. **Scan page** always leaves playback and quality controls alone.

| Setting | Default | What to verify |
| --- | --- | --- |
| **Allow a temporary muted tab** | On | Turning it off disables **Deep scan**. Link checks then require the local helper. |
| **Try muted playback if needed** | On | Turning it off still permits a temporary page load and inspection of early API responses. Player actions and quality changes stay off. |
| **Try quality options** | Off | Requires both switches above. Enable it to exercise the resolution buttons and dropdowns. A site can remember the last selection. Turn it off again after the test. |

## Manual checks

Use these commands separately to reset the counters before a check and inspect them afterwards. Substitute the printed gallery port if necessary.

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:38791/reset
Invoke-RestMethod http://127.0.0.1:38791/status | ConvertTo-Json
```

Both ports share the same counters. `requests` counts known paths including HEAD and range requests. `heads` counts the HEAD subset. `events` counts named player events and button clicks. Missing keys mean zero. The server records no query strings, headers, cookies or request bodies.

1. Open the gallery and select **Scan page**. Expect **Video links (37)**, an available **Scan all** button and no requests to `/watch/` pages. Expand **Video links** and choose **Check qualities** for one row. A helper lookup and a browser visit may both request that page. Other watch pages should stay untouched.
2. Open a watch page directly. Reset the counters after it loads. Compare **Scan page** with **Deep scan** and inspect **Scan details** after each. The latter loads a fresh muted copy, so it can observe responses from page startup. Keep the original tab selected and check that the temporary tab closes. Use a fresh tab for independent trials so previously discovered files do not mask failures.
3. With the default switches, check `/watch/preference`, then `/watch/switch`, `/watch/select`, `/watch/choice` and `/watch/choice-files`. No resolution should change. Enable **Try quality options** and retry the last four on fresh pages. Each should produce one video with both heights. Check the selected files and event counts below.
4. Choose a resolution and download it. Check its path in `requests` and run `ffprobe -v error -select_streams v:0 -show_entries stream=height .\download.mp4` with the downloaded filename. The height should match the selection.

### Scan all after each scan mode

1. Start with a fresh gallery tab, reset the counters and choose **Scan page**. Leave **Video links** collapsed. Choose **Scan all** and check that progress advances one listed link at a time. Close and reopen the panel to check that progress persists. Use **Stop** partway through and verify that completed results remain and the queue stops visiting new links.
2. On a fresh gallery, repeat **Scan page** then **Scan all** and let the batch finish. Expect 37 checked links, including deliberate failures. Compare the resolved, failed and separately offered player counts with the listed outcomes. Newly offered **Check player** links require a separate action.
3. On another fresh gallery, reset the counters and choose **Deep scan**. The copy may load `/` again. No watch page should load before you choose **Scan all**. Run the full batch and apply the same checks as above. Both scan modes should expose the same gallery links. Neither batch should initiate a download.
4. Compare the default batch with a run after enabling **Try quality options**. Only the latter should request `s1` and `s2` from each of `/api/select/`, `/api/choice/` and `/api/choice-files/`. Reset the counters between runs. The **Scan all** button works with the list either collapsed or expanded.

## Watch pages

Unless specified otherwise, a successful check should expose 480p and 720p together. Use a single **Deep scan** or **Check qualities** run to isolate counters. The gallery uses `/watch/quality-panel` because the link filter excludes settings pages. The original `/watch/settings` address still works when opened directly.

| Watch page | What the fixture exposes | What to check |
| --- | --- | --- |
| `/watch/fetch`, `/watch/xhr` | An early JSON response with two files, never assigned to the video | The API runs during page load. Discovering both heights requires catching that response. |
| `/watch/overlay` | A player overlay fetches JSON only on click | `overlay.play` precedes `/api/overlay`. Passive scans must leave both untouched. |
| `/watch/play` | A native play event loads two source tags through the API | `play.play` triggers `/api/play` and exposes both resolutions. |
| `/watch/metadata` | A video starts with the extensionless file `/media/metadata/initial` | If `metadata.loadedmetadata` fires, expect both files from `/api/metadata`. Chromium can defer the event in hidden tabs. In that case, the first 32 KiB of the initial MP4 can establish its exact 480p height. Expect only that resolution. |
| `/watch/unlabelled` | A video with `preload="none"` declares two same-origin MP4 sources without quality labels or dimensions | **Deep scan** should read the file headers and identify `/media/unlabelled/elm.mp4` as 480p and `/media/unlabelled/ash.mp4` as 720p. The check should need neither `unlabelled.play` nor `unlabelled.video`. The `unlabelled.loadedmetadata` counter tracks native metadata events separately. |
| `/watch/hls` | A play event fetches a master playlist | `hls.play` reveals `/media/hls/master.m3u8`. The master lists both heights. Inspecting qualities requires no TS segment. |
| `/watch/iframe` | A lazy iframe points to `/embed/iframe` on the second port | Resolve the embed and read the two source labels. |
| `/watch/menu`, `/watch/labels` | Two quality buttons with and without file URLs | Only the first declares downloadable files. Reading the menu needs no click. |
| `/watch/config`, `/watch/public` | A custom quality map and a simulated public Video.js API | Both expose two files without playback. |
| `/watch/decoy` | Unrelated account, advertising and analytics fields plus four unrelated actions | No downloadable media, `decoy.*` clicks or media requests. |
| `/watch/drm` | A simulated protection flag in player configuration and JSON | No downloadable choices. Also test this page directly. |
| `/watch/empty` | An ordinary article | No video or fabricated choices. |
| `/watch/runtime` | A player configuration assembled after a short timer | Recover both files from the live configuration. |
| `/watch/embedded-play` | A cross-origin iframe with a play-only API | One `embedded.play` event in the copy, yielding two files on the frame origin. |
| `/watch/mounted` | A 640×360 player at `/embed/mounted` on the second port fetches `/api/mounted` in its first script | Both choices should use the frame port and `/media/mounted/`. |
| `/watch/quality-panel` | A simulated JW-style player builds a menu 250 ms after opening **Settings** then **Quality** | An active check should record `settings.open`, `settings.quality` and `settings.ready` once each. Read both files without clicking `settings.480` or `settings.720`. |
| `/watch/unrelated` | The main player loads `/api/unrelated`. A 96×54 sidebar frame separately loads `/api/sidebar`. | Both API requests are expected. Only **Main feature** should appear, with no `sidebar.play` event or `/media/sidebar/` requests. |
| `/watch/graphql` | A POST to `/graphql` returns `data.watch.player` alongside recommendations and watch history | Only **Selected feature** and its two `/media/selected/` files should appear. Ignore `/media/suggested/` and `/media/history/`. |
| `/watch/bytes` | The page reads `/api/bytes` using `Response.arrayBuffer()` and `TextDecoder` | One API request should reveal both qualities without requesting the files. |
| `/watch/prefixed` | `/api/prefixed` starts with the Angular anti-XSSI prefix `)]}',` and a newline. The player reads `Response.text()`, removes that prefix and calls `JSON.parse`. | Expect `prefixed.parsed` once and both `/media/prefixed/` choices. Neither `prefixed.play` nor `prefixed.video` should fire. |
| `/watch/blob` | The page fetches a complete 720p MP4 at `/media/blob/full` and attaches its object URL to the video | After `blob.mounted`, the downloadable address should be the original HTTP URL. An active check can identify 720p from a local Blob range. Expect just one server request for this file before downloading. |
| `/watch/unmounted` | The page fetches the same MP4 at `/media/unmounted/full` and creates an unused object URL | Expect `unmounted.read` and no downloadable video. |
| `/watch/opaque` | `/api/opaque` returns labels and extensionless file paths without MIME types | A HEAD request to each of `/media/opaque/low` and `/media/opaque/high` can confirm the type. Expect 480p and 720p with no media GET before downloading. |
| `/watch/menu-files` | A menu declares signed, extensionless URLs for `/media/menu-files/elm` and `/media/menu-files/ash` | Check that HEAD confirms the video type for both and the selected URL retains `?sig=a%2Bb`. |
| `/watch/literal` | A lexical `const playerConfig` contains an inline quality array with explicit MP4 types | Recover `/media/literal/elm` and `/media/literal/ash` without needing a global variable. |
| `/watch/nested` | `/api/nested` returns a JSON string in `data.player` | Read both `/media/nested/` files from the encoded quality array. |
| `/watch/anonymous` | A video without an ID has a player attached directly to it | Recover both `/media/anonymous/` files from the attached player's options. |
| `/watch/signature` | `/r/1952` returns an HLS master with a generic `text/plain` type | Recognize the playlist contents and list both resolutions before fetching any TS segments. |
| `/watch/preference` | The player exposes the two files on play. Clicking a quality button only changes a preference. | With default options expect `preference.started` and `/api/preference`, with zero `preference.changed` events. |
| `/watch/switch` | A JW-style menu starts on Auto. Each quality button replaces the video source with one file. | With **Try quality options** on, expect `switch.480` and `switch.720` once each. Keep both choices together after the second source replaces the first. |
| `/watch/select` | A dropdown fetches one address per change and assigns it to the video. Only the menu supplies the height. | With **Try quality options** on, expect one `select.480`, one `select.720`, two `select.ready` events and one request each to `/api/select/s1` and `/api/select/s2`. |
| `/watch/choice` | Each change returns one MP4 and its height in JSON. The video never gets a source. | With **Try quality options** on, expect one `choice.480`, one `choice.720`, two `choice.ready` events and one request each to `/api/choice/s1` and `/api/choice/s2`. Expect two matched files and no `/media/choice/` request before downloading. |
| `/watch/choice-files` | Each dropdown response includes the height and one extensionless URL without a MIME type. The video never gets a source. | With **Try quality options** on, expect one `choice-files.480`, one `choice-files.720` and two `choice-files.ready` events. Both `/media/choice-files/elm` and `/media/choice-files/ash` reject HEAD with 405. A range GET returns 206 and `video/mp4`. Confirm both files match their options. |
| `/watch/unsafe` | A player-shaped menu contains quality-labeled navigation links and account preferences. | No downloadable media. No `unsafe.a`, `unsafe.button`, `unsafe.select` or `unsafe.change` events. |

The `menu-files`, `literal`, `nested`, `anonymous` and `signature` cases share `unexpected.play` and `unexpected.click` counters. Both should stay at zero. Reset between cases to isolate a failure.

The `switch`, `select`, `choice` and `choice-files` cases each have a matching folder under `/media/`. In each folder `elm` is 480p and `ash` is 720p. Only `choice-files` omits the `.mp4` suffix. All three dropdowns delay their responses by 250 ms. A `*.stale` event means the next selection arrived too early. With **Try quality options** enabled, check that the corresponding `*.video`, `*.play`, `*.auto` and `*.click` counters stay at zero.

For range checks, compare `requests` with `heads` on each file path. The difference counts GET requests. To verify the 32 KiB response directly, run the following command with the lab running. This adds a request to the counters.

```powershell
$response = Invoke-WebRequest -Uri http://127.0.0.1:38791/media/choice-files/elm -Headers @{ Range = 'bytes=0-32767' }
$response.StatusCode
$response.Headers['Content-Range']
```

Expect status 206 and a range beginning with `bytes 0-32767/`.
