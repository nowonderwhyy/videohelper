"""Loopback-only player fixtures for manual browser and helper checks."""

import argparse
import json
import re
import shutil
import subprocess
import tempfile
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


HOST = "127.0.0.1"
SIZES = {480: 854, 720: 1280}
DROPDOWNS = ("select", "choice", "choice-files")
XSSI_PREFIX = ")]}',\n"
CASES = {
    "fetch": "Early fetch JSON",
    "xhr": "Early XHR JSON",
    "overlay": "Play overlay",
    "play": "Video play event",
    "metadata": "Video metadata event",
    "unlabelled": "Two MP4 files without quality labels",
    "hls": "HLS on play",
    "iframe": "Lazy cross-origin frame",
    "menu": "Quality menu with files",
    "labels": "Quality labels only",
    "config": "Custom player configuration",
    "public": "Public player API",
    "decoy": "Unrelated data and actions",
    "drm": "Protected player",
    "empty": "No video",
    "mounted": "Mounted cross-origin player",
    "settings": "Two-step quality menu",
    "unrelated": "Main player and unrelated sidebar",
    "graphql": "Nested GraphQL playback data",
    "bytes": "JSON read as bytes",
    "prefixed": "JSON with an anti-XSSI prefix",
    "blob": "Video backed by a fetched Blob",
    "unmounted": "Unused video Blob",
    "opaque": "Quality labels and extensionless files",
    "runtime": "Runtime player configuration",
    "embedded-play": "Playback inside an embedded player",
    "switch": "Player quality buttons",
    "select": "Delayed quality dropdown",
    "choice": "Quality dropdown with API-only files",
    "choice-files": "Quality dropdown with extensionless API files",
    "unsafe": "Account and navigation controls",
    "menu-files": "Menu files without a suffix",
    "literal": "Inline player settings",
    "nested": "Encoded player response",
    "anonymous": "Anonymous attached player",
    "signature": "Stream with a generic content type",
    "preference": "A quality preference before playback",
}


def sources(case):
    return [{"src": f"/media/{case}/{h}p.mp4", "height": h, "type": "video/mp4"} for h in SIZES]


def document(title, body, script=""):
    return f"""<!doctype html><meta charset="utf-8"><title>{title}</title>
<style>body{{font:16px system-ui;margin:2em}} a{{display:block;padding:4px}}
.video-player{{width:480px;position:relative}} video{{width:100%;background:#223}}
.vjs-big-play-button{{position:absolute;inset:30% 35%}} button{{padding:12px}}</style>
<h1>{title}</h1>{body}<output></output>
<script>
const movie = document.querySelector('video');
const mark = event => navigator.sendBeacon('/event/' + event);
const report = data => document.querySelector('output').textContent = 'Received ' + data.sources.length + ' choices';
{script}
</script>"""


def quality_choice(case, video):
    """Each quality change exposes at most one file."""
    shell = "jwplayer"
    if case in ("switch", "preference"):
        controls = """<div class="jw-settings-content" role="menu" aria-label="Quality">
<button type="button" class="jw-settings-content-item" role="menuitemradio" aria-checked="true">Auto</button>
<button type="button" class="jw-settings-content-item" role="menuitemradio" aria-checked="false">480p</button>
<button type="button" class="jw-settings-content-item" role="menuitemradio" aria-checked="false">720p</button>
</div>"""
        script = """const choices = document.querySelectorAll('[role=menuitemradio]');
choices.forEach((button, index) => button.addEventListener('click', () => {
  mark('switch.' + (index ? button.textContent.slice(0, -1) : 'auto'));
  for (const choice of choices) choice.setAttribute('aria-checked', String(choice === button));
  if (!index) return;
  const file = [index === 1 ? 'elm' : 'ash', 'mp4'].join('.');
  movie.src = ['', 'media', 'switch', file].join('/');
}));"""
        if case == "preference":
            script = """document.querySelectorAll('[role=menuitemradio]').forEach(button => {
  button.addEventListener('click', () => mark('preference.changed'));
});
movie.addEventListener('play', async () => {
  mark('preference.started');
  report(await (await fetch('/api/preference')).json());
}, {once:true});"""
    elif case in DROPDOWNS:
        shell = "video-js"
        controls = """<div class="vjs-control-bar">
<select class="vjs-quality-selector" aria-label="Quality">
<option value="auto">Auto</option><option value="s1">480p</option><option value="s2">720p</option>
</select></div>"""
        # Only select mounts a file. Each choice response carries its own
        # URL and height, without assigning the URL to the video.
        received = "movie.src = data.sources[0].src;" if case == "select" else "report(data);"
        script = f"""const menu = document.querySelector('select');
menu.addEventListener('click', () => mark('{case}.click'));
menu.addEventListener('change', async () => {{
  const token = menu.value;
  const label = menu.selectedOptions[0].textContent;
  mark('{case}.' + (token === 'auto' ? token : label.slice(0, -1)));
  if (token === 'auto') return;
  const data = await (await fetch('/api/{case}/' + token)).json();
  if (menu.value !== token) return mark('{case}.stale');
  {received}
  mark('{case}.ready');
}});"""
    else:
        controls = """<div class="jw-settings-content" role="menu" aria-label="Quality">
<a class="jw-settings-content-item" role="menuitemradio" aria-checked="false" href="#plans">480p</a>
<a class="jw-settings-content-item" role="menuitemradio" aria-checked="false" href="#upgrade">720p</a>
</div><section class="account" aria-label="Account preferences">
<button type="button" class="jw-settings-content-item" role="menuitemradio" aria-checked="false">1080p</button>
<select aria-label="Quality"><option>Auto</option><option>480p</option><option>720p</option></select></section>"""
        script = """document.querySelectorAll('a, button, select').forEach(control => {
  control.addEventListener('click', e => { e.preventDefault(); mark('unsafe.' + control.localName); });
});
document.querySelector('select').addEventListener('change', () => mark('unsafe.change'));"""
    body = f'<div class="{shell} video-player" id="lab">{video}{controls}</div>'
    return document(CASES[case], body, f"""movie.onplay = () => mark('{case}.play');
movie.onclick = () => mark('{case}.video');
{script}""")


def watch(case, frame_port):
    video = '<video id="movie" muted controls preload="none"></video>'
    controls, script = "", ""
    if case == "fetch":
        script = "fetch('/api/fetch').then(r => r.json()).then(report);"
    elif case == "prefixed":
        script = f"""const prefix = {json.dumps(XSSI_PREFIX)};
fetch('/api/prefixed').then(r => r.text()).then(text => {{
  if (!text.startsWith(prefix)) throw new Error('Missing response prefix');
  report(JSON.parse(text.slice(prefix.length)));
  mark('prefixed.parsed');
}});
movie.onplay = () => mark('prefixed.play');
movie.onclick = () => mark('prefixed.video');"""
    elif case == "unlabelled":
        video = """<video id="movie" muted controls preload="none">
<source src="/media/unlabelled/elm.mp4" type="video/mp4">
<source src="/media/unlabelled/ash.mp4" type="video/mp4">
</video>"""
        script = """movie.onloadedmetadata = () => mark('unlabelled.loadedmetadata');
movie.onplay = () => mark('unlabelled.play');
movie.onclick = () => mark('unlabelled.video');"""
    elif case == "xhr":
        script = """const req = new XMLHttpRequest();
req.open('GET', '/api/xhr');
req.responseType = 'json';
req.onload = () => report(req.response);
req.send();"""
    elif case == "overlay":
        controls = '<button type="button" class="vjs-big-play-button" aria-label="Play video">Play</button>'
        script = """document.querySelector('button').onclick = () => {
  mark('overlay.play');
  fetch('/api/overlay').then(r => r.json()).then(report);
};"""
    elif case in ("play", "metadata", "hls"):
        event = "loadedmetadata" if case == "metadata" else "play"
        # The initial file has no suffix or type hint. It only bootstraps a
        # native media event. The actual choices appear after that event.
        action = "fetch('/media/hls/' + 'master.m3u8').then(r => r.text());" if case == "hls" else f"""
  const data = await (await fetch('/api/{case}')).json();
  movie.pause();
  movie.removeAttribute('src');
  for (const item of data.sources) {{
    const child = document.createElement('source');
    child.src = item.src;
    child.type = item.type;
    child.dataset.quality = item.height;
    movie.append(child);
  }}"""
        script = f"""movie.addEventListener('{event}', async () => {{
  mark('{case}.{event}');
  {action}
}}, {{ once: true }});
movie.src = '/media/{case}/initial';"""
    elif case == "iframe":
        video = f'<iframe title="Video player" data-src="http://{HOST}:{frame_port}/embed/iframe" allowfullscreen></iframe>'
    elif case in ("menu", "labels"):
        controls = '<div class="quality-menu" aria-label="Quality" role="menu">'
        for item in sources(case):
            url = f' data-src="{item["src"]}"' if case == "menu" else ""
            controls += f'<button type="button" role="menuitemradio" data-quality="{item["height"]}"{url}>{item["height"]}p</button>'
        controls += "</div>"
        script = f"""for (const button of document.querySelectorAll('button'))
  button.onclick = () => mark('{case}.' + button.dataset.quality);"""
    elif case == "config":
        quality = {f"{s['height']}p": s["src"] for s in sources(case)}
        script = f"window.playerConfig = {json.dumps({'qualities': quality})};"
    elif case == "public":
        script = """window.videojs = {getPlayers: () => ({movie: {
  currentSources: () => [480,720].map(height => ({height, src: '/media/public/' + height + 'p.mp4'}))
}})};"""
    elif case == "decoy":
        return document(CASES[case], """<nav><button>Play ad</button><button>Subscribe</button>
<button>Download now</button><button>Next video</button></nav>""", """
document.querySelectorAll('button').forEach((b, i) => b.onclick = () => mark('decoy.' + i));
fetch('/api/decoy').then(r => r.json());""")
    elif case == "drm":
        video = """<video controls muted preload="none" data-setup='{"drm":true}'></video>"""
        script = "fetch('/api/drm').then(r => r.json());"
    elif case == "empty":
        return document(CASES[case], "<p>This article has no media.</p>")
    elif case == "mounted":
        video = f"""<iframe title="Video player" src="http://{HOST}:{frame_port}/embed/mounted"
width="640" height="360" allowfullscreen></iframe>"""
    elif case == "settings":
        # Mirror a JW-style control bar. No option or complete file URL exists
        # in the markup until the second panel finishes rendering.
        return document(CASES[case], f"""<div id="lab" class="jwplayer video-player">{video}
<div class="jw-controlbar"><button type="button" class="jw-icon-settings"
 aria-haspopup="menu" aria-expanded="false">Settings</button></div>
<div class="jw-settings-topbar"><button type="button" class="jw-icon-quality"
 aria-haspopup="menu" aria-expanded="false" hidden>Quality</button></div>
<div class="jw-settings-content" role="menu" aria-label="Quality"></div></div>""", """
const settings = document.querySelector('.jw-icon-settings');
const quality = document.querySelector('.jw-icon-quality');
settings.onclick = () => {
  mark('settings.open');
  settings.setAttribute('aria-expanded', 'true');
  quality.hidden = false;
};
quality.onclick = () => {
  mark('settings.quality');
  quality.setAttribute('aria-expanded', 'true');
  setTimeout(() => {
    for (const height of [480, 720]) {
      const option = document.createElement('button');
      option.type = 'button';
      option.setAttribute('role', 'menuitemradio');
      option.textContent = height + 'p';
      option.dataset.file = '/media/settings/' + height + 'p.mp4';
      option.onclick = () => mark('settings.' + height);
      document.querySelector('[role=menu]').append(option);
    }
    mark('settings.ready');
  }, 250);
};""")
    elif case == "unrelated":
        return document(CASES[case], f"""<div class="video-player">{video}</div>
<aside><iframe title="Sidebar" src="http://{HOST}:{frame_port}/widget/sidebar" width="96" height="54"></iframe></aside>""",
                        "fetch('/api/unrelated').then(r => r.json()).then(report);")
    elif case == "graphql":
        script = """fetch('/graphql', {
  method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({query: `query Watch {
    watch {
      player { ...Files }
      recommendations { ...Files }
      history { ...Files }
    }
  } fragment Files on Video { title sources { src type height } }`})
}).then(r => r.json()).then(reply => report(reply.data.watch.player));"""
    elif case == "bytes":
        script = """fetch('/api/bytes').then(r => r.arrayBuffer())
  .then(bytes => report(JSON.parse(new TextDecoder().decode(bytes))));"""
    elif case in ("blob", "unmounted"):
        # Both pages create an object URL. Only one attaches it to a player.
        attach = "movie.src = url; mark('blob.mounted');" if case == "blob" else "mark('unmounted.read');"
        script = f"""fetch('/media/{case}/full').then(async response => {{
  if (!response.ok) return;
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  {attach}
  addEventListener('pagehide', () => URL.revokeObjectURL(url), {{ once: true }});
}});"""
    elif case == "opaque":
        script = "fetch('/api/opaque').then(r => r.json()).then(report);"
    elif case == "runtime":
        script = """setTimeout(() => {
  window.__PLAYER_CONFIG__ = Object.fromEntries([['renditions',
    [480, 720].map(height => ({height, src: '/media/runtime/' + height + 'p.mp4'}))]]);
}, 260);"""
    elif case == "embedded-play":
        video = f'<iframe title="Video player" src="http://{HOST}:{frame_port}/embed/play" width="440" height="260"></iframe>'
    elif case in ("switch", *DROPDOWNS, "unsafe", "preference"):
        return quality_choice(case, video)
    elif case in ("menu-files", "literal", "nested", "anonymous", "signature"):
        controls = '<div class="quality-menu" role="menu" aria-label="Quality">'
        for height, token in ((480, "elm"), (720, "ash")):
            url = f' data-url="/media/menu-files/{token}?sig=a%2Bb"' if case == "menu-files" else ""
            controls += f'<button type="button" role="menuitemradio"{url}>{height}p</button>'
        controls += "</div>"
        if case == "literal":
            # A lexical variable can't be found by looking for window.playerConfig.
            script = """const playerConfig = {
  quality: [{ name: '480p', url: '/media/literal/elm', type:'mp4' },
            { name: '720p', url: '/media/literal/ash', type:'mp4' },],
};"""
        elif case == "nested":
            script = "fetch('/api/nested').then(r => r.json()).then(r => JSON.parse(r.data.player));"
        elif case == "anonymous":
            video = '<video muted controls preload="none"></video>'
            script = """movie.player = { media: movie, options: { video: { quality:
  [480, 720].map(height => ({name: height + 'p', url:'/media/anonymous/' + height + 'p.mp4'}))
} } };"""
        elif case == "signature":
            script = "fetch('/r/1952').then(r => r.text());"
        script += "\nmovie.onplay = () => mark('unexpected.play');"
        script += "\ndocument.querySelectorAll('button').forEach(b => b.onclick = () => mark('unexpected.click'));"
    return document(CASES[case], f'<div class="video-player">{video}{controls}</div>', script)


def make_assets(ffmpeg):
    """Generate four-second silent samples in scratch space and serve them from RAM."""
    assets = {}
    master = "#EXTM3U\n"
    with tempfile.TemporaryDirectory(prefix="player_lab_") as scratch:
        for height, width in SIZES.items():
            stem = f"{height}p"
            master += f"#EXT-X-STREAM-INF:BANDWIDTH={height * 4000},RESOLUTION={width}x{height}\n{stem}.m3u8\n"
            assets[stem + ".m3u8"] = ("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n"
                                       f"{stem}.ts\n#EXT-X-ENDLIST\n").encode()
            if not ffmpeg:
                continue
            cmd = [ffmpeg, "-nostdin", "-loglevel", "error"]
            subprocess.run(cmd + ["-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate=15:duration=4",
                                  "-an", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1",
                                  "-movflags", "+faststart", stem + ".mp4"], cwd=scratch, check=True)
            subprocess.run(cmd + ["-i", stem + ".mp4", "-c", "copy", stem + ".ts"], cwd=scratch, check=True)
            for ext in (".mp4", ".ts"):
                assets[stem + ext] = (Path(scratch) / (stem + ext)).read_bytes()
    assets["master.m3u8"] = master.encode()
    return assets


def routes(frame_port, assets):
    # The gallery scanner deliberately omits account settings routes.
    slugs = {"settings": "quality-panel"}
    gallery = "".join(f'<a href="/watch/{slugs.get(key, key)}">{name}</a>' for key, name in CASES.items())
    pages = {"/": document("Player lab", gallery)}
    pages.update({"/watch/" + key: watch(key, frame_port) for key in CASES})
    pages["/watch/quality-panel"] = pages["/watch/settings"]
    tags = "".join(f'<source src="{s["src"]}" data-quality="{s["height"]}">' for s in sources("iframe"))
    pages["/embed/iframe"] = document("Frame player", f'<video controls preload="none">{tags}</video>')
    pages["/embed/mounted"] = document("Embedded feature", '<video controls muted preload="none"></video>',
                                       "fetch('/api/mounted').then(r => r.json()).then(report);")
    pages["/embed/play"] = document("Nested play", '<video controls muted preload="none"></video>', """
movie.addEventListener('play', () => {
  mark('embedded.play');
  fetch('/api/embedded-play').then(r => r.json()).then(report);
}, {once:true});""")
    pages["/widget/sidebar"] = document("Sidebar", """<style>body{margin:0}h1{display:none}</style>
<video muted preload="none" height="54"></video>""", """
fetch('/api/sidebar').then(r => r.json()).then(report);
movie.onplay = () => mark('sidebar.play');""")
    result = {path: ("text/html; charset=utf-8", body.encode()) for path, body in pages.items()}
    for case in ("fetch", "xhr", "overlay", "play", "metadata", "drm", "decoy", "mounted", "sidebar", "unrelated", "bytes",
                 "embedded-play", "preference"):
        data = {"sources": sources(case)}
        if case in ("sidebar", "unrelated"):
            data["title"] = "Sidebar item" if case == "sidebar" else "Main feature"
        if case == "drm":
            data["drm"] = True
        if case == "decoy":
            data = {"account": {"name": "synthetic", "avatar": "/avatar.png"}, "ads": data,
                    "analytics": {"preview": "/media/decoy/480p.mp4"}}
        result["/api/" + case] = ("application/json", json.dumps(data).encode())
    watch_data = {
        "player": {"title": "Selected feature", "sources": sources("selected")},
        "recommendations": [{"title": "Suggested feature", "sources": sources("suggested")}],
        "history": [{"title": "Previously watched", "sources": sources("history")}],
    }
    result["/graphql"] = ("application/json", json.dumps({"data": {"watch": watch_data}}).encode())
    for case in ("blob", "unmounted"):
        result[f"/media/{case}/full"] = ("video/mp4", assets.get("720p.mp4"))
    opaque = []
    for name, height in (("low", 480), ("high", 720)):
        path = "/media/opaque/" + name
        opaque.append({"src": path, "label": f"{height}p"})
        result[path] = ("video/mp4", assets.get(f"{height}p.mp4"))
    result["/api/opaque"] = ("application/json", json.dumps({"sources": opaque}).encode())
    prefixed = XSSI_PREFIX + json.dumps({"sources": sources("prefixed")})
    result["/api/prefixed"] = ("application/json", prefixed.encode())
    payload = {"quality": [{"name": f"{h}p", "url": f"/media/nested/{h}p.mp4"} for h in SIZES]}
    result["/api/nested"] = ("application/json", json.dumps({"data": {"player": json.dumps(payload)}}).encode())
    result["/r/1952"] = ("text/plain", re.sub(rb"(?m)^(?=\d+p\.m3u8)", b"/media/hls/", assets["master.m3u8"]))
    for case in (*CASES, "sidebar", "selected", "suggested", "history"):
        if case in ("switch", *DROPDOWNS, "unsafe", "unlabelled"):
            continue
        for item in sources(case):
            result[item["src"]] = ("video/mp4", assets.get(str(item["height"]) + "p.mp4"))
    for token, name, height in (("s1", "elm", 480), ("s2", "ash", 720)):
        file = ("video/mp4", assets.get(f"{height}p.mp4"))
        result[f"/media/menu-files/{name}"] = file
        result[f"/media/literal/{name}"] = file
        result[f"/media/switch/{name}.mp4"] = file
        result[f"/media/unlabelled/{name}.mp4"] = file
        for case in DROPDOWNS:
            path = f"/media/{case}/{name}" + ("" if case == "choice-files" else ".mp4")
            result[path] = file
            source = {"src": path}
            if case != "choice-files":
                source["type"] = "video/mp4"
            if case != "select":
                source["height"] = height
            result[f"/api/{case}/{token}"] = ("application/json", json.dumps({"sources": [source]}).encode())
    for case in ("play", "metadata", "hls"):
        result[f"/media/{case}/initial"] = ("video/mp4", assets.get("480p.mp4"))
    for name, content in assets.items():
        if name.endswith((".m3u8", ".ts")):
            mime = "video/mp2t" if name.endswith(".ts") else "application/vnd.apple.mpegurl"
            result["/media/hls/" + name] = (mime, content)
    return result


class Handler(BaseHTTPRequestHandler):
    lock = threading.Lock()
    requests, heads, events = Counter(), Counter(), Counter()
    allowed_events = {"overlay.play", "play.play", "hls.play", "metadata.loadedmetadata",
                      "settings.open", "settings.quality", "settings.ready", "sidebar.play",
                      "blob.mounted", "unmounted.read", "embedded.play",
                      "switch.auto", "unlabelled.loadedmetadata", "prefixed.parsed",
                      *(f"{k}.{event}" for k in DROPDOWNS for event in ("auto", "click", "stale", "ready")),
                      "unsafe.a", "unsafe.button", "unsafe.select", "unsafe.change",
                      "unexpected.click", "unexpected.play", "preference.changed", "preference.started",
                      *(f"{k}.{event}" for k in ("switch", *DROPDOWNS, "unsafe", "unlabelled", "prefixed")
                        for event in ("play", "video")),
                      *(f"decoy.{i}" for i in range(4)),
                      *(f"{k}.{h}" for k in ("menu", "labels", "settings", "switch", *DROPDOWNS) for h in SIZES)}

    def log_message(self, *args):
        pass  # The counters are the only request log. No headers, bodies or query strings.

    def do_POST(self):
        if self.path == "/graphql":
            length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"\d{1,4}", length) or int(length) > 4096:
                return self.send_error(400)
            self.rfile.read(int(length))  # Discard query. This endpoint always returns the same fixture.
            return self.do_GET()
        event = self.path.removeprefix("/event/")
        with self.lock:
            if self.path == "/reset":
                self.requests.clear()
                self.heads.clear()
                self.events.clear()
            elif self.path.startswith("/event/") and event in self.allowed_events:
                self.events[event] += 1
            else:
                return self.send_error(404)
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        path = urlsplit(self.path).path
        with self.lock:
            if path == "/status":
                mime = "application/json"
                data = json.dumps({"requests": self.requests, "heads": self.heads, "events": self.events}).encode()
            elif path in self.server.routes:
                self.requests[path] += 1
                if self.command == "HEAD":
                    self.heads[path] += 1
                mime, data = self.server.routes[path]
            else:
                return self.send_error(404)
        if self.command == "HEAD" and path.startswith("/media/choice-files/"):
            self.send_response(405)
            self.send_header("Allow", "GET")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if data is None:
            return self.send_error(503, "Restart the lab with ffmpeg available")
        if any(path.startswith(f"/api/{case}/") for case in DROPDOWNS):
            time.sleep(0.25)  # Make overlapping quality changes observable.
        # Browser metadata requests and native downloaders can use byte ranges.
        span = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        count = len(data)
        start, end = 0, count - 1
        if span:
            start = int(span[1])
            end = min(int(span[2] or end), end)
            if start > end:
                return self.send_error(416)
        self.send_response(206 if span else 200)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if span:
            self.send_header("Content-Range", f"bytes {start}-{end}/{count}")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data[start:end + 1])
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # Closing a test tab can interrupt a media response.

    do_HEAD = do_GET


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--frame-port", type=int, default=0)
    parser.add_argument("--no-media", action="store_true", help="skip ffmpeg and serve discovery fixtures only")
    args = parser.parse_args()
    ffmpeg = None if args.no_media else shutil.which("ffmpeg")
    if not ffmpeg:
        print("Discovery only. Media requests will return 503.")
    assets = make_assets(ffmpeg)
    with ThreadingHTTPServer((HOST, args.port), Handler) as main_server, \
            ThreadingHTTPServer((HOST, args.frame_port), Handler) as frame_server:
        main_server.routes = frame_server.routes = routes(frame_server.server_port, assets)
        threading.Thread(target=frame_server.serve_forever, daemon=True).start()
        print(f"Gallery: http://{HOST}:{main_server.server_port}/  Frame port: {frame_server.server_port}", flush=True)
        try:
            main_server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            frame_server.shutdown()


if __name__ == "__main__":
    main()
