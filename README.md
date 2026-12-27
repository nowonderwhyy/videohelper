<div align="center">

<img src="extension/icons/logo-128.png" alt="VideoHelper icon" width="84" height="84" />

# VideoHelper

**A Video DownloadHelper–style browser extension that downloads videos locally on your PC with `yt-dlp` and `ffmpeg`.**

No remote servers · No watermarks · No premium tier or license checks

<p>
  <img src="https://img.shields.io/badge/version-1.2.0-0f6cdb?style=flat-square" alt="Version 1.2.0" />
  <img src="https://img.shields.io/badge/manifest-V3-2b7a78?style=flat-square" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/browsers-Brave%20%C2%B7%20Chrome%20%C2%B7%20Edge-334155?style=flat-square" alt="Brave, Chrome, Edge" />
  <img src="https://img.shields.io/badge/platform-Windows-0078d4?style=flat-square" alt="Windows" />
  <img src="https://img.shields.io/badge/engine-yt--dlp%20%2B%20ffmpeg-16a34a?style=flat-square" alt="yt-dlp + ffmpeg" />
</p>

<p>
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#finding-higher-quality-video">Finding Higher Quality Video</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#speed">Speed</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-hero-light.png" />
  <img alt="VideoHelper extension panel showing live download progress, detected media qualities, playlist selection, and pause/resume" src="docs/images/showcase-hero-dark.png" width="100%" />
</picture>

</div>

---

## Features

VideoHelper detects media directly in your browser tabs and hands downloading, muxing, and conversion to a small local Python helper running `yt-dlp` and `ffmpeg` on your own machine.

| Area | What you get |
| :--- | :--- |
| **Smart Media Detection** | Sniffs direct files (`MP4`, `WebM`, `MP3`…), parses `HLS` (`.m3u8`) and `DASH` (`.mpd`) manifests for every quality, and analyses supported sites (`YouTube`, `Vimeo`, `X`, `TikTok`, `Instagram`, `Reddit`, `Twitch`, `SoundCloud`, `Bandcamp`, `Archive.org`, and more) with `yt-dlp`. Toolbar icon turns blue with a count or live `%` progress badge. |
| **Popup & Sidebar Panel** | Light and dark themes, thumbnails or short video previews, duration & size chips, quality picker (`4K`, `1080p`, `720p`…), inline renaming, `✓ saved` badges, and a **Complete** list with **Play**, **Show in folder**, **Retry**, **Delete to Recycle Bin**, and **Convert** (H.264/AAC MP4). |
| **Playlists, Batch & Paste a Link** | Multi-select checkboxes (**Download N selected**) when a page has multiple videos; playlist cards with **Choose videos** into a numbered folder (`01 - Title`, `02 - Title`…, up to 300 videos); and **Paste a link** to download from any URL without opening its page. |
| **Pause, Resume & Recovery** | Pause and resume `yt-dlp` downloads (direct files with or without `aria2c`, HLS/DASH streams, and YouTube). Downloads interrupted by a browser or helper exit return as **Interrupted** with **Resume**; **Retry** after a network error continues instead of restarting. |
| **Download Part & Live REC** | Save only a slice of a video (`90`, `1:30`, or `1:02:03`) as `Title (1m30s–2m45s).mp4` using fast keyframe cuts or exact **Precise cut**. Record live streams (`● LIVE` / `REC`) and keep everything captured when you hit **Stop**. |
| **Audio, Metadata & Languages** | Extract `MP3` or `M4A` audio (with per-site *"Always audio only"*), embed title, artist, date, description, chapters, and cover art (without adding the page URL), and prefer specific audio/subtitle languages. |
| **Smartnaming & Local History** | Built-in TOML rule editor with syntax highlighting and live **Try it** preview for per-site file templates and subfolders, plus an optional on-device **History** page and full **Details** inspector per media item. |
| **Auto-Updating `yt-dlp`** | Daily background check while idle keeps `yt-dlp` current automatically (can be disabled), plus a one-click **Update yt-dlp** button in Settings whenever a site changes. |

---

## Screenshots

### Trim Clips, Paste Links, Live Recording & Local Helper

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-power-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-power-light.png" />
  <img alt="VideoHelper Paste a link bar, live stream recording, inline Download part trimmer, and Local helper settings status" src="docs/images/showcase-power-dark.png" width="100%" />
</picture>

### Smartnaming Editor (TOML Rules + Live Tester)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-smartnaming-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase-smartnaming-light.png" />
  <img alt="VideoHelper Smartnaming TOML editor with syntax highlighting and live filename preview" src="docs/images/showcase-smartnaming-dark.png" width="100%" />
</picture>

---

## Quick Start

### 1. Prerequisites (one-time)

Install **Python 3.9+**, **`yt-dlp`**, **`ffmpeg`**, and a JavaScript runtime (**Node.js** or **Deno**, needed for YouTube):

```powershell
# Install yt-dlp (requires Python 3.9+)
python -m pip install -U yt-dlp

# Install ffmpeg and a JS runtime (Node.js or Deno)
winget install Gyan.FFmpeg
winget install DenoLand.Deno

# Optional: aria2c for faster multi-connection downloads
winget install aria2.aria2
```

> [!TIP]
> `ffmpeg` is automatically discovered on your `PATH`, in `C:\Users\<you>\bin`, or in WinGet's links folder. Installing `aria2c` is optional but dramatically speeds up servers that throttle single connections.

### 2. Register the local helper

Clone or download this repository, then double-click:

```text
helper\install.bat
```

It automatically locates Python, `yt-dlp`, `ffmpeg`, `deno`/`node`/`bun`, and `aria2c`, runs a self-test, and registers the native messaging host for **Brave, Chrome, Edge, and Chromium** for your current Windows user (no admin rights required). Run it again if you move the folder.

### 3. Load the extension

1. Open `brave://extensions` (or `chrome://extensions` / `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension` folder.
4. Restart the browser if it was already open.
5. Open the VideoHelper panel → **Settings** → **Local helper** — it should display **Connected** along with your `yt-dlp`, `ffmpeg`, and `aria2c` versions.

### Shortcuts & Actions

| Shortcut / Control | Action |
| :--- | :--- |
| `Alt` + `↑` | Open the VideoHelper panel (popup or sidebar) |
| `Alt` + `↓` | Run your default action on the main video in the current tab |
| Right-click page | Access VideoHelper commands from the context menu |
| Split **Download ▾** menu | *Download*, *Download As…*, *Download part…*, *Download Audio* (`MP3`/`M4A`), *Copy URL*, *Smartnaming*, *Details* — plus *"Always…"* to set global or per-site defaults |

<details>
<summary><strong>Uninstall</strong></summary>

1. Run `helper\uninstall.bat` to remove the browser native messaging registrations.
2. Remove the extension from `brave://extensions` / `chrome://extensions`.

Your downloaded media files are never touched.

</details>

---

## Finding Higher Quality Video

If a video starts at 480p, open VideoHelper and check the quality picker. When the page also advertises 1080p, you can download that file while playback stays at 480p.

1. **Check the picker.** VideoHelper reads the player's direct sources, including embedded players, plus HLS and DASH quality lists. For direct files, *player source* marks the file the browser was using when VideoHelper checked. **Copy URL** copies the selected file. Adaptive streams keep the master URL so the downloader can find separate audio.
2. **Try Find qualities** above the list if the available choices are limited. This checks the player's current Video.js or JW Player sources when available. If no extra resolution turns up, the local helper scans the page with yt-dlp. A new page analysis appears on its own card.
3. **Choose your default** under **Settings → Downloads → Preferred video quality**. The initial preference is 1080p. An explicit choice in the picker takes priority for that video.

Some sites create a URL only after the player changes quality. If the player, playlist and page analysis all lack the higher resolution, switch quality on the site once and reopen VideoHelper. It never fabricates higher-resolution links. DRM-protected streams remain unsupported.

To update an existing unpacked installation, let any active downloads finish and click **Settings → Restart extension** in VideoHelper. The helper runs from the same folder and reconnects automatically.

## How It Works

Browsers don't allow extensions to run local binaries directly, so VideoHelper pairs a Manifest V3 extension with a lightweight native messaging host (`helper/videohelper_host.py`) that only runs when the browser needs it.

```mermaid
flowchart LR
    Tab["Browser Tab<br/>(MP4 / HLS / DASH / YouTube)"] --> Ext["VideoHelper Extension (MV3)<br/>Sniffer · Manifest Parser · Panel UI"]
    Ext <-->|"Native Messaging IPC<br/>(locked to fixed extension ID)"| Host["Local Helper (Python)<br/>videohelper_host.py"]
    Host --> Worker["yt-dlp + Warm Spare Worker<br/>+ 20-min Analysis Cache"]
    Host --> Mux["ffmpeg / ffprobe<br/>Merge · Clip · MP3/M4A · Live REC"]
    Host -. optional .-> Aria["aria2c<br/>Multi-connection Chunks"]
    Worker --> Disk["Local Downloads Folder"]
    Mux --> Disk
    Aria --> Disk
```

The extension uses a fixed ID (`hnejadaodcnkahenemklkdhhimpaeing`, defined by `key` in `extension/manifest.json`), and the local helper only accepts connections from that exact ID.

---

## Speed

VideoHelper is tuned so clicking **Download** feels immediate rather than waiting on cold Python/extractor startups:

| Optimization | Impact | Notes |
| :--- | :--- | :--- |
| **Warm spare `yt-dlp` worker** | **~3× faster starts** (small direct file: `3.9 s → 1.4 s`; cached YouTube: `2.2 s → 1.0 s`) | Keeps one pre-started `yt-dlp` process waiting (~60 MB RAM) while the browser is connected. Disable by setting `"spare_ytdlp": false` in `helper\config.json`. |
| **In-process analysis + 20-min cache** | **Instant reopen**, downloads begin in `1–2 s` | Keeps `yt-dlp` loaded for `~3–4 s` page analysis and caches results (without cookies) in `%TEMP%\VideoHelper-info` for 20 minutes. **Scan page** / **Try again** always re-analyse fresh. |
| **Optional `aria2c` chunking** | **Up to 4× throughput** on throttled servers (`1.1 → 4.4 MiB/s` on archive.org) | Splits direct files into 1 MB chunks across multiple connections (**Settings → Downloads → Connections per download**, default `8`). Automatically falls back if a server rejects it; YouTube always uses `yt-dlp`'s own downloader. |
| **Concurrent stream segments** | Multi-fragment HLS & DASH | Fetches multiple pieces at once. Uncapped transfers use a larger initial read buffer and reduce progress reporting on supported yt-dlp versions. |

**Speed limits** (**Settings → Downloads**): Cap each download at `Off`, `1`, `2`, `5`, or `10 MB/s` (honored across all `aria2c` connections; streams switch to single-segment fetching so the cap holds). *Limit YouTube downloads to 4 MB/s* in YouTube settings still works — the lower limit wins. Trimmed clips (*Download part…*) are fetched directly by `ffmpeg` and aren't throttled.

---

On a local 17.46 MiB HLS fixture with 100 segments and eight connections, median completion time fell from 1.004 s to 0.516 s. Adding 40 ms of server delay per segment gave 1.182 s and 0.875 s respectively. These are five runs per version with a warm worker and yt-dlp 2026.12.12. Direct MP4 downloads with aria2c took 0.260 s in both versions. Actual gains depend on the server, network and segment sizes.

## Privacy

> [!NOTE]
> **Nothing is sent to a VideoHelper server — there isn't one.** Your browser and local helper only talk to the media websites you visit (plus an optional daily `pypi.org` check when *Keep yt-dlp up to date* is enabled).

| Local data | Where it lives | Retention & control |
| :--- | :--- | :--- |
| **Download history** | Extension local storage | **Off by default** (**Settings → History**); auto-prunes after *N* days and can be cleared anytime. |
| **Helper log** | `%LOCALAPPDATA%\VideoHelper\host.log` (≤ 1.5 MB) | Commands and errors only — **URLs, titles, video IDs, and file paths are scrubbed** from every line, tracebacks included. Clear anytime in **Settings → Local helper → Clear helper log**. |
| **Saved page analyses** | `%TEMP%\VideoHelper-info` | Stored without cookies; deleted after 20 minutes, on helper start, after each analysis, and on exit. |
| **Partial downloads** | `%TEMP%\vh_job_…` (or hidden `.videohelper` folder on another drive) | Deleted when finished, stopped, or removed (otherwise after 7 days, or 1 day after failure). Stored without cookies; **Resume** fetches fresh ones. Private-window failures keep nothing, and private paused downloads are wiped when the last private window closes. |
| **Desktop notifications** | Windows Notification Center | Shows the saved filename until dismissed; private-window notifications are off by default. |
| **`yt-dlp` update record** | `%LOCALAPPDATA%\VideoHelper\ytdlp-update.json` | Dates of last check/update and version only. Turn off *Keep yt-dlp up to date* to stop daily `pypi.org` checks. |

---

## Testing

Run the regression tests from the repository root with Node.js 22.7+ and Python. The helper integration test uses installed yt-dlp and ffmpeg to generate and serve a small video on the loopback interface. It skips that test when either tool is unavailable.

```powershell
node --test tests/*.test.mjs
python -B -m unittest discover -s tests -p "test_*.py" -v
```

## Limits & Troubleshooting

- **DRM is not supported**: Widevine/PlayReady/FairPlay protected streams (Netflix, Disney+, most paid streaming services) are flagged `⚠️ DRM` and blocked.
- **YouTube or site changes (e.g., HTTP 403)**: Click **Settings → Local helper → Update yt-dlp** to pull the latest extractors immediately.
- **YouTube cookies**: Browser cookies are only sent when a video requires login (age-restricted, members-only, private), since signed-in requests often expose fewer downloadable formats.
- **Nothing detected on a page**: Start playing the video (and skip any ads), or click **No video?** in the toolbar to **Force detection** or **Scan page with yt-dlp**.

---

<details>
<summary><strong>Repository Layout</strong></summary>

```text
extension/                  Manifest V3 browser extension
  manifest.json             Extension metadata, permissions, shortcuts, fixed ID key
  background.js             Service worker: wires detection, downloads, menus & panel
  bg/                       Network sniffer, HLS/DASH parser, download queue, native host IPC, auto-updater
  lib/                      Settings schema, TOML smartnaming parser, shared utilities
  ui/                       Popup/sidebar panel, history, smartnaming editor, details & help pages
  icons/                    Extension toolbar icons (active & idle)
helper/                     Local download engine (Windows native messaging host)
  videohelper_host.py       Runs yt-dlp / ffmpeg / aria2c, streams progress back to the extension
  install.bat / install.ps1 Detects tools, runs self-test, registers native host for Chromium browsers
  uninstall.bat             Unregisters the native messaging host
docs/images/                Light/dark README screenshots and social preview graphic
```

</details>
