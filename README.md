# VideoHelper

A Video DownloadHelper–style browser extension for Brave / Chrome / Edge. It finds the videos
playing in your tabs and downloads them **on this PC**. A small local helper (Python + yt-dlp +
ffmpeg) does the downloading, merging and converting. Nothing goes through a remote server, and
there is no premium tier or license check.

## Install

1. **Requirements** (once): Python 3.9+, `yt-dlp` (`python -m pip install -U yt-dlp`), and
   `ffmpeg` on the PATH (or in `C:\Users\<you>\bin`). Node.js or Deno is needed for YouTube.
   Optional: `aria2c` for faster downloads (`winget install aria2.aria2`).
2. **Register the helper**: double-click `helper\install.bat`. It finds Python, yt-dlp and
   ffmpeg, and registers the helper for Chrome, Brave, Edge and Chromium for your Windows user
   only (no admin rights needed). Run it again if you move this folder.
3. **Load the extension**: open `brave://extensions` (or `chrome://extensions`), turn on
   **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
4. Restart the browser if it was already open. Open the VideoHelper panel → **Settings**. The
   *Local helper* section should say **Connected** and list the versions.

To remove the helper, run `helper\uninstall.bat` and remove the extension from the browser.

## What it does

- **Detection**: direct files (MP4, WebM, MP3…), HLS (`.m3u8`) and DASH (`.mpd`) streams, with
  every quality listed. Sites such as YouTube, Vimeo, X, TikTok, Instagram, Reddit and Twitch are
  analysed with yt-dlp. The toolbar icon turns blue and shows how many media were found, or the
  download progress (%) while a download from that tab is running.
- **Panel** (popup or sidebar): thumbnail or short video preview, duration, size, quality picker,
  rename in place, and the blue **Download** button with a menu:
  *Download*, *Download as…*, *Download part…*, *Download audio* (MP3 or M4A), *Copy URL*. Each
  one (except the part) can be made the default ("Always…"), and audio can be the default for one
  site only.
- **Download part…**: type a start and end (`90`, `1:30` or `1:02:03`) to save only that stretch,
  e.g. `My video (1m30s–2m45s).mp4`. A normal cut starts at the nearest keyframe (up to a few
  seconds early); *Precise cut* is exact but re-encodes, so it's slower. Not for live streams.
- **File details**: files from sites yt-dlp analyses get the title, artist, date, description
  and chapters; MP3/M4A files also get the thumbnail as cover art. The page's address isn't
  added. (Settings → YouTube & supported sites.)
- **Several at once**: when a page has two or more videos, tick the ones you want (or **Select
  all**) and click **Download N selected**. On a playlist page (YouTube, Vimeo showcases,
  SoundCloud sets, Bandcamp albums…) a playlist card offers **Download playlist (N videos)**, with
  one quality for every video (or audio only) and **Choose videos** to leave some out. The videos
  go into a folder named after the playlist, as "01 - Title", "02 - Title"… (up to 300 videos per
  playlist). **Paste a link** downloads from any link without opening its page.
- **Progress** with speed and time left, **Pause**/**Resume**, **Stop**, a recording mode for
  live streams, and a **Complete** list with Play, Show in folder, Retry, Delete file and Convert
  (for files that won't play). Videos you already saved are marked **✓ saved**, and a failed
  download shows a desktop notification with a **Retry** button.
- **Pause and resume**: Pause keeps what was downloaded and Resume continues from there (direct
  files, with or without aria2c, HLS/DASH streams and YouTube). A download that was running when
  the browser or the helper closed comes back as **Interrupted**, with Resume and Remove. Retry
  after a network error also continues instead of starting over.
- **History** page (optional, stays on this PC), **Smartnaming** rules for file names and
  per-site folders, a **Details** page for each media, desktop notifications, right-click menu
  commands, and keyboard shortcuts (Alt+Up opens the panel, Alt+Down runs the default action).
- **Settings** much like VDH: download folder and subfolder, MKV or MP4, preferred quality,
  audio format, audio and subtitle languages, theme, window and text size, media sorting,
  minimum file size, private-window notifications, a speed limit, and *Update yt-dlp*.
- **yt-dlp stays up to date**: once a day, while nothing is downloading, the helper asks pip for
  a newer yt-dlp and installs it (Settings → Local helper → *Keep yt-dlp up to date*). Downloads
  started meanwhile wait until it's done. The table there shows when it last checked.

## Limits

- DRM-protected video (Netflix, Disney+, most paid streaming) is detected and blocked. It can't
  be downloaded.
- YouTube and similar sites change often. If their downloads start failing (for example with
  HTTP 403), use **Settings → Local helper → Update yt-dlp**.
- On YouTube your browser cookies are only sent when a video needs a login (age-restricted,
  members-only, private). Signed-in requests often get no downloadable formats.

## Speed

The helper keeps yt-dlp loaded while the browser uses it, so a page is analysed in about
3–4 s. The analysis is saved for 20 minutes (in `%TEMP%\VideoHelper-info`, without cookies),
so reopening the page is instant and a download starts within 1–2 s instead of analysing the
page again. **Scan page** / **Try again** always analyse from scratch.

While the browser is connected, the helper also keeps one yt-dlp process started and waiting
(about 60 MB of memory), so a download skips yt-dlp's ~1.5 s start-up: a small file finishes
in about 1.3 s instead of 3–4 s. To turn this off, add `"spare_ytdlp": false` to
`helper\config.json`.

**Faster downloads with aria2c** (optional): `winget install aria2.aria2`. When it's installed,
single files are downloaded in 1 MB chunks over several connections (Settings → Downloads →
*Connections per download*, 8 by default). That helps on servers that limit the speed per
connection: a test file from archive.org came in at 4.4 MiB/s instead of 1.1 MiB/s. Streams
(HLS/DASH) download that many pieces at once with or without aria2c. YouTube always uses
yt-dlp's own downloader, because it slows chunked downloads to a crawl. If aria2c fails on a
site, the download starts over without it.

**Limit download speed** (Settings → Downloads): Off, 1, 2, 5 or 10 MB/s for each download.
aria2c keeps to it across all its connections; streams then fetch one piece at a time so the
limit holds. *Limit YouTube downloads to 4 MB/s* (YouTube settings) still works; the lower
limit wins. Parts (*Download part…*) are fetched by ffmpeg and aren't limited.

## Privacy

Nothing goes to a VideoHelper server. What stays on this PC:

- **Download history**: off by default (Settings → History).
- **Helper log** (`%LOCALAPPDATA%\VideoHelper\host.log`, at most about 1.5 MB): which commands
  ran and what went wrong, never web addresses, titles or file names. Settings → Local helper →
  **Clear helper log** empties it.
- **Saved page analyses** (`%TEMP%\VideoHelper-info`): deleted once they are 20 minutes old,
  when the helper starts, after each analysis and when it exits.
- **Partial downloads** (paused, interrupted, or failed with data to continue): in
  `%TEMP%\vh_job_…`, or in a hidden `.videohelper` folder in the download folder when that is
  on another drive. Deleted when the download finishes or you stop or remove it, otherwise after
  7 days (1 day after a failure). The list of these downloads is kept in the browser's extension
  storage without cookies; Resume gets fresh ones. Private-window downloads keep nothing after a
  failure, and their paused downloads are deleted when the last private window closes.
- **Desktop notifications** name the downloaded file; Windows keeps them until you dismiss them.
- **yt-dlp update record** (`%LOCALAPPDATA%\VideoHelper\ytdlp-update.json`): only the dates of
  the last check/update and the version. The daily check asks pypi.org (Python's package index)
  for a newer yt-dlp; turn off *Keep yt-dlp up to date* to stop it.

## Layout

```
extension/        the browser extension (Manifest V3)
  background.js   service worker: wires detection, downloads, menus and the panel
  bg/             detector (network sniffing, HLS/DASH parsing), downloads, native helper link
  lib/            settings, smartnaming, small helpers
  ui/             panel / sidebar, history, smartnaming, details and help pages
helper/           local download engine (native messaging host)
  videohelper_host.py   runs yt-dlp / ffmpeg, reports progress back to the extension
  install.bat           registers the helper with the browsers
```

The extension has a fixed ID (`hnejadaodcnkahenemklkdhhimpaeing`, set by the `key` in
`manifest.json`). The helper only accepts connections from that ID. The helper writes a log
(commands and errors only) to `%LOCALAPPDATA%\VideoHelper\host.log`.
