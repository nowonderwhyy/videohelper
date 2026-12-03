# Changelog

All notable changes to **VideoHelper** are documented in this file.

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
