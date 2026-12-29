# Changelog

All notable changes to **VideoHelper** are documented in this file.

## Unreleased

### Finding videos and quality options
- **Scan page** checks players, accessible frames, quality menus, metadata, links and streaming playlists without starting playback or changing quality. It works in the popup and sidebar.
- **Video links → Check qualities** checks one gallery item. It can try a temporary muted tab if yt-dlp misses the video or returns incomplete generic results. **Check player** lets you inspect a deferred embed separately.
- **Deep scan** opens a muted copy of the current page. Temporary checks can find media in API responses, try playback and open a player’s quality menu. Visits can use data, count as views and appear in browser history.
- After **Scan page** or **Deep scan**, **Scan all** checks the listed video links one at a time without starting downloads. Follow progress or press **Stop** to keep completed results. A site rate limit (HTTP 429) stops the queue.
- In **Scan options**, temporary tabs and playback attempts are on by default. **Try quality options** is off by default. It requires both other options and can try up to six resolutions in an inactive copy. Sites may remember the last choice.
- Scans recognize more player configurations, custom video elements and files without extensions. Temporary checks can read a small MP4 header to identify unlabelled resolutions. **Scan details** reports local counts, player actions and reasons a quality label might lack a usable source.

## [1.3.0] — 2026-12-28

### X GIFs and Discord
- Hover over a GIF on X and choose **Save GIF** to save a looping animation. VideoHelper also recognizes small GIFs and cached players in the panel. The original video remains available from the menu.
- Configure a webhook in **Settings → Discord** to enable sharing from X, the panel or **Complete**. Each upload requires confirmation. If Discord rejects it, the local GIF stays saved.

## [1.2.0] — 2026-12-23

### Finding and selecting quality
- The picker groups the direct files a player advertises, even in embedded frames. A page can play 480p while VideoHelper downloads its 1080p version.
- **Find qualities** checks Video.js and JW Player sources on demand and falls back to a fresh yt-dlp page analysis. It can use the original Video.js settings when the player reports only its active file.
- HLS detection distinguishes playlists served from one endpoint with different queries. DASH handles XML namespace prefixes. The picker recognises more frame rates, codecs and formats with missing codec names.
- Explicit height selections stay at the chosen resolution. Download, Copy URL and Retry follow the selected direct file, even when the picker changes.

### Performance and reliability
- Uncapped downloads use a larger initial read buffer and reduce yt-dlp progress overhead. Playlist downloads respect the tighter of the global and site speed limits.
- Missing stream segments cause a retryable failure. Recovery restarts a damaged stream when its resume data is unreliable.
- Rapid clicks on the same download queue one job. Different resolutions started together keep separate filenames.
- Late manifest responses no longer populate a new page. Manifest detection survives service worker restarts, and direct video files can share a folder with a playlist.
- Alternate sources use scoped cookies and referrers. Protected formats are excluded from mixed quality lists, and single-file DRM results are flagged.

## [1.1.0] — 2026-10-29

### Speed
- **Warm spare `yt-dlp` worker**: Keeps one pre-started `yt-dlp` process ready while the browser is connected, cutting start times roughly **3×** (small direct file: `3.9 s → 1.4 s`; cached YouTube: `2.2 s → 1.0 s`).
- Faster HLS and YouTube page analysis and quicker certificate loading.

### Batch, Playlists & Links
- Multi-select checkboxes and **Download N selected** when a page contains multiple videos.
- **Playlist card**: Choose individual tracks, pick one quality (or audio only), and save numbered files (`01 - Title`, `02 - Title`…) into a playlist folder with a single summary notification and **Stop all**.
- **Paste a link**: Download any video or playlist directly from its URL without opening the page.

### Pause, Resume & Recovery
- **Pause / Resume** for `yt-dlp` downloads (direct files with or without `aria2c`, HLS/DASH streams, and YouTube).
- Downloads cut off when the browser or helper closes come back as **Interrupted** with **Resume**; **Retry** after a network error continues where it stopped.
- Partial files are isolated per download and automatically cleaned up on finish, Stop, or Remove.

### Extras & UI
- **Download part…**: Trim by start/end timestamp with optional **Precise cut**.
- Per-download **speed limit**, embedded **title / chapters / cover art** metadata, and daily idle **`yt-dlp` auto-updates**.
- Refreshed light and dark styling across the panel, history, details, help, and smartnaming pages.

---

## [1.0.1–1.0.3] — 2026-10-23

- **Script-extension links**: Support downloads from links ending in `.php` or similar script paths via `--compat-options allow-unsafe-ext`, renaming finished files to the detected media extension (`mp4` / `m4a`).
- **Privacy hardening**: Scrubbed URLs, file paths, and video IDs from `host.log` (tracebacks included); added 20-minute cleanup for cached page analyses and a **Clear helper log** button in Settings.
- **Optional `aria2c` acceleration**: Multi-connection chunked downloads for single files (8 connections by default) with automatic fallback; concurrent segment downloads for HLS/DASH streams.
- **Panel & badge polish**: Double-click duplicate guard, `✓ saved` indicator, inline *Analysing page* row, click-to-play completed filenames, desktop retry notifications, and trailing-edge toolbar `%` badge fix.

---

## [1.0.0] — 2026-10-21

- Initial release of the **VideoHelper** Manifest V3 browser extension and local Windows native messaging helper (`Python` + `yt-dlp` + `ffmpeg`).
- Network sniffing for direct media (`MP4`, `WebM`, `MP3`…), `HLS` (`.m3u8`), and `DASH` (`.mpd`) streams, plus automatic `yt-dlp` site analysis.
- Popup & sidebar panel, quality picker, Download / Download As / Audio (`MP3`/`M4A`) / Copy URL actions, live stream recording, thumbnails & video previews, H.264/AAC re-encoding, Recycle Bin delete, Smartnaming TOML editor, optional local history, details page, right-click menus, and keyboard shortcuts (`Alt+Up` / `Alt+Down`).
