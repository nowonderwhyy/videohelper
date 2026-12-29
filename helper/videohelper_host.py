"""VideoHelper local download engine (Chrome/Brave/Edge native messaging host).

The browser extension finds media on web pages and sends download jobs here.
This process runs yt-dlp and ffmpeg on this machine and reports progress back.

Protocol: native messaging framing (uint32 little-endian length + UTF-8 JSON).
  request  {"id": n, "cmd": "...", ...args}
  response {"id": n, "ok": true, "result": {...}} | {"id": n, "ok": false, "error": "..."}
  event    {"event": "...", ...fields}

Nothing but framed messages may ever be written to stdout.
"""

from __future__ import annotations

import base64
import contextlib
import ctypes
import ctypes.wintypes as wt
import hashlib
import http.client
import importlib.metadata
import json
import logging
import logging.handlers
import math
import os
import re
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

HOST_VERSION = "1.3.0"
HERE = Path(__file__).resolve().parent
# The browser channel. main() points sys.stdout elsewhere so that nothing else
# (for example yt-dlp running inside this process) can write into it.
_STDOUT = sys.stdout.buffer
IS_WINDOWS = os.name == "nt"
CREATE_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0
CREATE_NEW_PROCESS_GROUP = 0x00000200 if IS_WINDOWS else 0
MAX_MESSAGE = 1024 * 1024  # host -> browser limit

# --------------------------------------------------------------------------
# Logging (never to stdout)
# --------------------------------------------------------------------------

# The log records which commands ran and what went wrong, never what was downloaded:
# log lines don't include URLs, titles or file paths, and ScrubFormatter removes any that
# slip in through error messages or tracebacks.
LOG_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "VideoHelper"
LOG_DIR.mkdir(parents=True, exist_ok=True)

_URL_RX = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s'\"<>]+")
# Windows paths: quoted ones (exception messages, tracebacks), then bare ones, which may contain
# spaces, so they run to ": ", a quote or the end of the line.
_QPATH_RX = re.compile(r"""(['"])((?:\b[A-Za-z]:|\\\\)[\\/][^'"\n]*)\1""")
_PATH_RX = re.compile(r"""(?:\b[A-Za-z]:|\\\\)[\\/][^'"\n]*?(?=:\s|['"]|\s*$)""", re.M)
# yt-dlp errors name the video: "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable"
_YTDLP_ID_RX = re.compile(r"((?:ERROR|WARNING):\s*\[[\w:.-]+\]\s+)[^\s:]+:")


def _scrub_path(p: str) -> str:
    name = re.split(r"[\\/]+", p.rstrip("\\/"))[-1]
    # Keep the file name of Python sources so tracebacks stay readable.
    return "<path>\\" + name if name.lower().endswith((".py", ".pyc")) else "<path>"


def scrub(text: str) -> str:
    text = _URL_RX.sub("<url>", text)
    text = _QPATH_RX.sub(lambda m: m.group(1) + _scrub_path(m.group(2)) + m.group(1), text)
    text = _PATH_RX.sub(lambda m: _scrub_path(m.group(0)), text)
    return _YTDLP_ID_RX.sub(r"\1<id>:", text)


def last_error_line(output: str | None) -> str:
    """Last non-empty line of a tool's output: the error itself, without the stream
    metadata (titles etc.) that ffmpeg and yt-dlp print before it."""
    lines = [ln.strip() for ln in (output or "").splitlines() if ln.strip()]
    return lines[-1][:200] if lines else ""


class ScrubFormatter(logging.Formatter):
    def format(self, record):
        return scrub(super().format(record))


log = logging.getLogger("videohelper")
log.setLevel(logging.INFO)
_handler = logging.handlers.RotatingFileHandler(
    LOG_DIR / "host.log", maxBytes=512 * 1024, backupCount=2, encoding="utf-8"
)
_handler.setFormatter(ScrubFormatter("%(asctime)s %(levelname)s %(threadName)s: %(message)s"))
log.addHandler(_handler)

# --------------------------------------------------------------------------
# Configuration / tool discovery
# --------------------------------------------------------------------------


def _load_config() -> dict:
    try:
        with open(HERE / "config.json", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


CONFIG = _load_config()


def _first_existing(*paths):
    for p in paths:
        if p and Path(p).is_file():
            return str(Path(p))
    return None


def find_python() -> str:
    return _first_existing(CONFIG.get("python")) or sys.executable


def find_ffmpeg() -> str | None:
    d = CONFIG.get("ffmpeg_dir")
    candidates = []
    if d:
        candidates.append(Path(d) / ("ffmpeg.exe" if IS_WINDOWS else "ffmpeg"))
    candidates.append(shutil.which("ffmpeg"))
    candidates.append(Path.home() / "bin" / "ffmpeg.exe")
    return _first_existing(*candidates)


def find_ffprobe() -> str | None:
    ff = find_ffmpeg()
    if ff:
        p = Path(ff).with_name("ffprobe.exe" if IS_WINDOWS else "ffprobe")
        if p.is_file():
            return str(p)
    return shutil.which("ffprobe")


def find_js_runtime() -> str | None:
    """Value for yt-dlp --js-runtimes (needed for YouTube)."""
    for name in ("deno", "node", "bun"):
        p = CONFIG.get(name)
        if p and Path(p).is_file():
            return f"{name}:{p}"
    for name, extra in (
        ("deno", []),
        ("node", [r"C:\Program Files\nodejs\node.exe"]),
        ("bun", [str(Path.home() / ".bun" / "bin" / "bun.exe")]),
    ):
        p = _first_existing(shutil.which(name), *extra)
        if p:
            return f"{name}:{p}"
    return None


def find_aria2c() -> str | None:
    """aria2c (optional) downloads a file in chunks over several connections. Looked up
    explicitly too, because the browser may have started before it was added to PATH."""
    local = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
    found = _first_existing(
        CONFIG.get("aria2c"),
        shutil.which("aria2c"),
        local / "Microsoft" / "WinGet" / "Links" / "aria2c.exe",
        Path.home() / "scoop" / "shims" / "aria2c.exe",
        Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "chocolatey" / "bin" / "aria2c.exe",
        Path.home() / "bin" / "aria2c.exe",
    )
    if found:
        return found
    for p in sorted((local / "Microsoft" / "WinGet" / "Packages").glob("aria2.aria2_*/*/aria2c.exe"), reverse=True):
        return str(p)  # winget "portable" install (newest version folder)
    return None


PYTHON = find_python()
FFMPEG = find_ffmpeg()
FFPROBE = find_ffprobe()
JS_RUNTIME = find_js_runtime()
ARIA2C = find_aria2c()

CHILD_ENV = dict(os.environ)
CHILD_ENV["PYTHONIOENCODING"] = "utf-8"
CHILD_ENV["PYTHONUTF8"] = "1"
if FFMPEG:
    CHILD_ENV["PATH"] = str(Path(FFMPEG).parent) + os.pathsep + CHILD_ENV.get("PATH", "")


def default_download_dir() -> str:
    if IS_WINDOWS:
        try:
            # FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
            class GUID(ctypes.Structure):
                _fields_ = [("d1", wt.DWORD), ("d2", wt.WORD), ("d3", wt.WORD), ("d4", ctypes.c_ubyte * 8)]

            guid = GUID(0x374DE290, 0x123F, 0x4565, (ctypes.c_ubyte * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
            out = ctypes.c_wchar_p()
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(guid), 0, None, ctypes.byref(out)) == 0:
                path = out.value
                ctypes.windll.ole32.CoTaskMemFree(out)
                if path:
                    return path
        except Exception:
            log.exception("SHGetKnownFolderPath failed")
    return str(Path.home() / "Downloads")


# --------------------------------------------------------------------------
# Child process management: every child goes into a kill-on-close job object
# so nothing survives if the browser kills this host.
# --------------------------------------------------------------------------


class _KillOnCloseJob:
    def __init__(self):
        self.handle = None
        if not IS_WINDOWS:
            return
        try:
            k32 = ctypes.windll.kernel32

            class IO_COUNTERS(ctypes.Structure):
                _fields_ = [(n, ctypes.c_ulonglong) for n in (
                    "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                    "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

            class BASIC(ctypes.Structure):
                _fields_ = [
                    ("PerProcessUserTimeLimit", ctypes.c_longlong),
                    ("PerJobUserTimeLimit", ctypes.c_longlong),
                    ("LimitFlags", wt.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wt.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wt.DWORD),
                    ("SchedulingClass", wt.DWORD),
                ]

            class EXTENDED(ctypes.Structure):
                _fields_ = [
                    ("BasicLimitInformation", BASIC),
                    ("IoInfo", IO_COUNTERS),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t),
                ]

            k32.CreateJobObjectW.restype = wt.HANDLE
            h = k32.CreateJobObjectW(None, None)
            info = EXTENDED()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            ok = k32.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info))
            if ok:
                self.handle = h
        except Exception:
            log.exception("job object setup failed")

    def assign(self, proc: subprocess.Popen):
        if not self.handle:
            return
        try:
            k32 = ctypes.windll.kernel32
            k32.OpenProcess.restype = wt.HANDLE
            ph = k32.OpenProcess(0x0100 | 0x0001, False, proc.pid)  # SET_QUOTA | TERMINATE
            if ph:
                k32.AssignProcessToJobObject(self.handle, ph)
                k32.CloseHandle(ph)
        except Exception:
            log.exception("AssignProcessToJobObject failed")


JOB_OBJECT = _KillOnCloseJob()
_children_lock = threading.Lock()
_children: set[subprocess.Popen] = set()


def spawn(args, *, stdin=subprocess.DEVNULL, text=True, env=None, name=None) -> subprocess.Popen:
    """Start a hidden child process with piped stdout/stderr."""
    log.info("spawn %s", name or _tool_name(args))
    kwargs = dict(
        stdin=stdin,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env or CHILD_ENV,
        # Fixed working dir: python -m puts the cwd on sys.path, so never run children
        # from a folder that might contain stray .py files.
        cwd=str(HERE),
        creationflags=CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP,
    )
    if text:
        kwargs.update(text=True, encoding="utf-8", errors="replace", bufsize=1)
    proc = subprocess.Popen(args, **kwargs)
    JOB_OBJECT.assign(proc)
    with _children_lock:
        _children.add(proc)
    return proc


def forget(proc):
    with _children_lock:
        _children.discard(proc)


def kill_tree(proc: subprocess.Popen | None):
    if not proc or proc.poll() is not None:
        return
    try:
        if IS_WINDOWS:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW, timeout=15,
            )
        else:
            proc.kill()
    except Exception:
        log.exception("kill_tree failed")
    try:
        proc.wait(timeout=10)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def run_capture(args, timeout=60, *, ytdlp=False) -> tuple[int, str, str]:
    """Run a hidden child to completion; returns (code, stdout, stderr).
    ytdlp=True: args are a yt-dlp command, which may run in the spare process (see spawn_ytdlp)."""
    proc = spawn_ytdlp(args) if ytdlp else spawn(args)
    try:
        out, err = proc.communicate(timeout=timeout)
        return proc.returncode, out, err
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        raise TimeoutError(f"timed out after {timeout} s")
    finally:
        forget(proc)


def _tool_name(args) -> str:
    """What a child process is (yt-dlp, ffmpeg, pip…), for the log. Never its arguments:
    they hold URLs, file names and headers."""
    args = [str(a) for a in args]
    if "-m" in args[:-1]:
        return args[args.index("-m") + 1].replace("yt_dlp", "yt-dlp")
    if "-c" in args[:-1]:
        return "python script"
    return Path(args[0]).stem if args else "?"


# --------------------------------------------------------------------------
# Messaging
# --------------------------------------------------------------------------

_write_lock = threading.Lock()


def send(msg: dict):
    data = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    if len(data) > MAX_MESSAGE:
        log.error("message too large (%d bytes), dropping %s", len(data), msg.get("event") or f"reply {msg.get('id')}")
        if "id" in msg:
            data = json.dumps({"id": msg["id"], "ok": False, "error": "Result too large to send"}).encode("utf-8")
        else:
            return
    with _write_lock:
        try:
            _STDOUT.write(struct.pack("<I", len(data)))
            _STDOUT.write(data)
            _STDOUT.flush()
        except (BrokenPipeError, OSError):
            log.warning("stdout closed while sending")


def event(name: str, **fields):
    fields["event"] = name
    send(fields)


def read_message():
    raw = sys.stdin.buffer.read(4)
    if not raw or len(raw) < 4:
        return None
    (length,) = struct.unpack("<I", raw)
    if length > 64 * 1024 * 1024:
        # Browsers never send more than 64 MiB; the stream is corrupt.
        log.error("invalid message length %d (first bytes %r); exiting", length, raw)
        return None
    data = b""
    while len(data) < length:
        chunk = sys.stdin.buffer.read(length - len(data))
        if not chunk:
            return None
        data += chunk
    return json.loads(data.decode("utf-8"))


# --------------------------------------------------------------------------
# Helpers: headers, cookies, filenames, error mapping
# --------------------------------------------------------------------------

YOUTUBE_RX = re.compile(r"^https?://([\w-]+\.)*(youtube\.com|youtu\.be|youtube-nocookie\.com)/", re.I)

# yt-dlp errors that mean the site wants a logged-in user.
LOGIN_RX = re.compile(
    r"sign in|log ?in|login|--cookies|age[- ]restrict|confirm your age|inappropriate|"
    r"members|join this channel|private video|premium",
    re.I,
)


def cookie_attempts(url: str | None, has_cookies: bool) -> list[bool]:
    """Cookie settings to try, in order (True = send the browser's cookies).

    YouTube works best without the browser's cookies: with them yt-dlp has to use YouTube
    clients that often return no downloadable formats ("Requested format is not available").
    So for YouTube the cookies are only used when a video needs a login (age-restricted,
    members-only, private, bot check)."""
    if not has_cookies:
        return [False]
    if YOUTUBE_RX.search(url or ""):
        return [False, True]
    return [True]


def needs_login(lines: list[str]) -> bool:
    err = [l for l in lines if l.startswith("ERROR")] or lines[-5:]
    return bool(LOGIN_RX.search("\n".join(err)))


def ytdlp_request_args(spec: dict, workdir: Path, use_cookies: bool) -> list[str]:
    """--add-header / --cookies arguments for the page's headers and (optionally) its cookies."""
    headers = dict(spec.get("headers") or {})
    cookie_file = write_cookie_file(spec.get("cookies"), workdir) if use_cookies else None
    args = ytdlp_auth_args(headers, cookie_file)
    if use_cookies and not cookie_file and spec.get("cookie_header"):
        args += ["--add-header", f"Cookie:{spec['cookie_header']}"]
    return args


def run_ytdlp_query(url: str, spec: dict, workdir: Path, base_args: list[str], timeout: int):
    """Run a short yt-dlp query (-J, -g). For YouTube, tries without the browser's cookies first."""
    attempts = cookie_attempts(url, bool(spec.get("cookies") or spec.get("cookie_header")))
    for i, use in enumerate(attempts):
        args = base_args + ytdlp_request_args(spec, workdir, use) + ["--", url]
        code, out, err = run_capture(args, timeout=timeout, ytdlp=True)
        if code == 0 and out.strip():
            return code, out, err
        if i + 1 < len(attempts) and needs_login(err.splitlines()):
            log.info("login needed, retrying with the browser's cookies")
            continue
        return code, out, err


# --------------------------------------------------------------------------
# Speed: yt-dlp inside this process + saved page info
# --------------------------------------------------------------------------
# Starting Python and importing yt-dlp costs ~1.5 s per call, so page analysis (probe)
# runs yt-dlp as a library inside this long-lived process. The analysis result is saved,
# so a download right after it skips the second analysis (yt-dlp --load-info-json).

_ytdlp_mod = None
_inproc_state = None  # None = undecided, True = use the library, False = use child processes
_inproc_lock = threading.Lock()


def inproc_ytdlp():
    """The yt_dlp module imported here, or None when child processes must be used."""
    global _ytdlp_mod, _inproc_state
    with _inproc_lock:
        if _inproc_state is None:
            _inproc_state = False
            try:
                same = os.path.normcase(os.path.realpath(sys.executable)) == os.path.normcase(os.path.realpath(PYTHON))
                if same and CONFIG.get("inprocess_probe", True):
                    import yt_dlp  # noqa: PLC0415 (slow import, done once)
                    exec(FAST_CERTS, {})  # ~0.5 s off every page analysis (see FAST_CERTS)
                    _ytdlp_mod = yt_dlp
                    _inproc_state = True
            except Exception:
                log.exception("yt-dlp can't run inside the host; using child processes")
        return _ytdlp_mod if _inproc_state else None


class _CaptureLogger:
    """Collects yt-dlp's messages (errors arrive as 'ERROR: ...' like on the command line)."""

    def __init__(self):
        self.lines: list[str] = []

    def debug(self, msg):
        if not msg.startswith("[debug] "):
            self.lines.append(msg)

    info = debug

    def warning(self, msg):
        self.lines.append(f"WARNING: {msg}")

    def error(self, msg):
        self.lines.append(msg)


def _extract_inprocess(mod, flags: list[str], url: str, timeout: int):
    """Returns (info | None, message lines). Raises TimeoutError."""
    opts = mod.parse_options(flags + ["--", url]).ydl_opts
    logger = _CaptureLogger()
    opts.update(quiet=True, no_warnings=True, noprogress=True, logger=logger)
    result = {}

    def work():
        try:
            with mod.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
                if info:
                    result["info"] = ydl.sanitize_info(info)
        except Exception as e:  # noqa: BLE001
            if not any(l.startswith("ERROR") for l in logger.lines):
                logger.lines.append(f"ERROR: {e}")

    t = threading.Thread(target=work, name="ytdlp-extract", daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        raise TimeoutError(f"timed out after {timeout} s")
    return result.get("info"), logger.lines


def probe_once(url: str, spec: dict, workdir: Path, use_cookies: bool, timeout: int):
    """One analysis of a page. Returns (info | None, message lines)."""
    base = ytdlp_base_args(url)
    request = ytdlp_request_args(spec, workdir, use_cookies)
    mod = inproc_ytdlp()
    if mod:
        return _extract_inprocess(mod, base[3:] + request, url, timeout)  # base[3:] drops "python -m yt_dlp"
    code, out, err = run_capture(base + ["-J", "--no-warnings"] + request + ["--", url], timeout=timeout)
    if code == 0 and out.strip():
        return json.loads(out), []
    return None, err.splitlines()


INFO_CACHE_DIR = Path(tempfile.gettempdir()) / "VideoHelper-info"
INFO_TTL = 20 * 60  # stream links from most sites stay valid much longer; a failed download re-analyses


def _info_cache_file(url: str) -> Path:
    return INFO_CACHE_DIR / (hashlib.sha1(url.encode("utf-8")).hexdigest()[:24] + ".info.json")


def _strip_cookies(obj):
    """Saved page info must not keep the browser's cookies on disk."""
    if isinstance(obj, dict):
        return {k: _strip_cookies(v) for k, v in obj.items() if k != "cookies"}
    if isinstance(obj, list):
        return [_strip_cookies(v) for v in obj]
    return obj


def save_page_info(urls, info: dict):
    if not info or info.get("_type") not in (None, "video") or info.get("is_live") or not info.get("formats"):
        return
    try:
        INFO_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        data = json.dumps(_strip_cookies(info), ensure_ascii=False)
        for u in {u for u in urls if u}:
            p = _info_cache_file(u)
            tmp = p.with_suffix(".tmp")
            tmp.write_text(data, encoding="utf-8")
            os.replace(tmp, p)
    except Exception:
        log.exception("could not save page info")
    prune_page_info()


def prune_page_info(max_age: float = INFO_TTL):
    """Delete expired saved page info (titles, stream links) so none lingers in %TEMP%.
    Runs when the helper starts and exits and after each save. Fresh files stay: another
    helper (other browser or profile) may still use them."""
    cutoff = time.time() - max_age
    try:
        for p in INFO_CACHE_DIR.glob("*"):
            try:
                if p.is_file() and p.stat().st_mtime < cutoff:
                    p.unlink(missing_ok=True)
            except OSError:
                pass
        INFO_CACHE_DIR.rmdir()  # only succeeds when nothing is left
    except OSError:
        pass


def saved_page_info(url: str | None) -> Path | None:
    """Path of fresh saved page info for this URL, if any."""
    if not url:
        return None
    p = _info_cache_file(url)
    try:
        if time.time() - p.stat().st_mtime < INFO_TTL:
            return p
    except OSError:
        pass
    return None


# --------------------------------------------------------------------------
# Speed: a spare yt-dlp process
# --------------------------------------------------------------------------
# A yt-dlp child needs ~1.4 s before it does anything: starting Python, importing yt-dlp and
# matching the first link against every supported site. While the browser is connected, one
# spare process has done that already and waits for a download's arguments on stdin. It is an
# ordinary child (kill-on-close job, kill_tree), and it quits when the helper's end of the
# pipe closes. config.json "spare_ytdlp": false turns it off.

# yt-dlp loads certifi's list of trusted certificates for every run. OpenSSL 3 takes ~0.5 s to
# read that file by name, but ~0.05 s to read the same certificates as text, so hand yt-dlp the
# text. Same trust list, same checks. Run in the spare process and after the host imports yt-dlp;
# if yt-dlp changes this code, it does nothing.
FAST_CERTS = r'''
try:
    from yt_dlp.networking import _helper as _h
    if _h.certifi and not getattr(_h.ssl_load_certs, "vh_fast", False):
        _load_file = _h.ssl_load_certs
        with open(_h.certifi.where(), "rb") as _f:
            _pem = _f.read().decode("ascii", "ignore")

        def _load_text(context, use_certifi=True):
            if use_certifi and _h.certifi:
                try:
                    return context.load_verify_locations(cadata=_pem)
                except Exception:
                    pass
            return _load_file(context, use_certifi)

        _load_text.vh_fast = True
        _h.ssl_load_certs = _load_text
except Exception:
    pass
'''

SPARE_SCRIPT = r"""
import json, os, sys
import yt_dlp
try:
    from yt_dlp.extractor import gen_extractor_classes
    for ie in gen_extractor_classes():  # compile each site's link pattern now
        ie.suitable("https://example.com/video.mp4")
except Exception:
    pass
""" + FAST_CERTS + r"""
line = sys.stdin.readline()
if line.strip():
    job = json.loads(line)
    if job.get("env"):
        import tempfile
        os.environ.update(job["env"])
        tempfile.tempdir = None  # use the job's TEMP from here on
    sys.argv = [os.path.join(os.path.dirname(yt_dlp.__file__), "__main__.py")] + job["args"]
    yt_dlp.main()
"""

_spare_lock = threading.Lock()
_spare: subprocess.Popen | None = None
_spares_on = True  # off while yt-dlp is updated and once the helper is exiting


def start_spare():
    """Start a spare yt-dlp process, unless one is waiting already."""
    global _spare
    if not CONFIG.get("spare_ytdlp", True):
        return
    with _spare_lock:
        if not _spares_on or (_spare and _spare.poll() is None):
            return
        if _spare:
            forget(_spare)
        try:
            _spare = spawn([PYTHON, "-c", SPARE_SCRIPT], stdin=subprocess.PIPE, name="spare yt-dlp")
        except Exception:
            _spare = None
            log.exception("could not start a spare yt-dlp")


def start_spare_soon():
    threading.Thread(target=start_spare, name="spare", daemon=True).start()


def allow_spares(on: bool):
    """Off: stop the waiting spare and start no new ones (yt-dlp update, exit). On: start one."""
    global _spare, _spares_on
    with _spare_lock:
        _spares_on = on
        proc = None if on else _spare
        if proc:
            _spare = None
    if proc:
        kill_tree(proc)
        forget(proc)
    if on:
        start_spare_soon()


def _feed(stdin, data: str):
    try:
        stdin.write(data)
        stdin.close()
    except (OSError, ValueError):
        pass  # the process is gone; its exit code reports the failure


def spawn_ytdlp(args: list[str], env: dict | None = None) -> subprocess.Popen:
    """Start yt-dlp (args: [PYTHON, "-m", "yt_dlp", ...]), in the spare process when one is
    waiting. Either way the next spare starts. env: extra environment variables (e.g. the
    job's TEMP); the spare sets them itself before yt-dlp runs."""
    global _spare
    proc = None
    if args[:3] == [PYTHON, "-m", "yt_dlp"]:
        with _spare_lock:
            proc, _spare = _spare, None
    if proc and proc.poll() is None:
        log.info("spawn yt-dlp (spare)")
        stdin, proc.stdin = proc.stdin, None  # like stdin=DEVNULL from here on
        # From a thread: a write must never wait on a child nobody is reading yet.
        line = json.dumps({"args": args[3:], "env": env or {}}) + "\n"
        threading.Thread(target=_feed, args=(stdin, line), daemon=True).start()
    else:
        if proc:
            forget(proc)  # it quit on its own
        proc = spawn(args, env=dict(CHILD_ENV, **env) if env else None)
    start_spare_soon()
    return proc


SUBTITLE_EXTS = {"vtt", "srt", "ass", "ssa", "ttml", "srv1", "srv2", "srv3", "json3", "lrc", "dfxp", "sbv"}

MEDIA_EXTS = {
    "mp4", "mkv", "webm", "mov", "m4v", "flv", "avi", "ts", "3gp", "ogv",
    "mp3", "m4a", "aac", "opus", "ogg", "oga", "wav", "flac", "weba", "mka",
}


def write_cookie_file(cookies, workdir: Path) -> str | None:
    if not cookies:
        return None
    lines = ["# Netscape HTTP Cookie File", ""]
    for c in cookies:
        try:
            name = str(c.get("name", ""))
            if not name:
                continue
            domain = str(c.get("domain", ""))
            host_only = bool(c.get("hostOnly", False))
            if not host_only and domain and not domain.startswith("."):
                domain = "." + domain
            include_sub = "FALSE" if host_only else "TRUE"
            path = str(c.get("path") or "/")
            secure = "TRUE" if c.get("secure") else "FALSE"
            exp = int(c.get("expirationDate") or 0)
            value = str(c.get("value", "")).replace("\t", " ").replace("\n", " ")
            if c.get("httpOnly"):
                domain = "#HttpOnly_" + domain
            lines.append("\t".join([domain, include_sub, path, secure, str(exp), name, value]))
        except Exception:
            continue
    p = workdir / "cookies.txt"
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return str(p)


def ytdlp_auth_args(headers: dict | None, cookie_file: str | None) -> list[str]:
    args = []
    for k, v in (headers or {}).items():
        if not v or k.lower() in ("cookie", "range", "content-length", "host"):
            continue
        args += ["--add-header", f"{k}:{v}"]
    if cookie_file:
        args += ["--cookies", cookie_file]
    return args


def is_direct_media_url(url: str) -> bool:
    """True for media/manifest URLs captured by the browser (as opposed to web pages yt-dlp must extract)."""
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        return False
    ext = parts.path.rsplit(".", 1)[-1].lower() if "." in parts.path.rsplit("/", 1)[-1] else ""
    return ext in MEDIA_EXTS or ext in ("m3u8", "mpd") or parts.hostname is not None and parts.hostname.endswith("googlevideo.com")


def ytdlp_ip_args(url: str | None) -> list[str]:
    """yt-dlp tries IPv6 then IPv4 sequentially (no Happy Eyeballs), so one unreachable IPv6 edge server
    costs a 20 s timeout per connection. When yt-dlp extracts the stream URLs itself (web pages) it is safe
    to stick to IPv4: the generated URLs are bound to the address that extracted them and the same
    process downloads them. Browser-captured URLs may be bound to the browser's address, so leave those alone.
    config.json "force_ipv4": "auto" (default) | "always" | "never"."""
    mode = str(CONFIG.get("force_ipv4", "auto")).lower()
    if mode in ("always", "true", "1", "yes"):
        return ["--force-ipv4"]
    if mode in ("never", "false", "0", "no"):
        return []
    return ["--force-ipv4"] if url and not is_direct_media_url(url) else []


def ytdlp_base_args(url: str | None = None, ip_policy: bool = True) -> list[str]:
    """Common yt-dlp arguments. ip_policy=False when the resolved URLs are handed to ffmpeg
    (which picks its own address family), so they must not be bound to IPv4 only."""
    args = [PYTHON, "-m", "yt_dlp", "--no-update", "--color", "never", "--no-playlist"]
    if FFMPEG:
        args += ["--ffmpeg-location", str(Path(FFMPEG).parent)]
    if JS_RUNTIME:
        args += ["--js-runtimes", JS_RUNTIME]
    if ip_policy:
        args += ytdlp_ip_args(url)
    return args


def _http_origin(url: str) -> str | None:
    try:
        p = urllib.parse.urlsplit(url)
        if (p.scheme not in ("http", "https") or not p.hostname or p.username is not None
                or re.search(r"[;\\\s\x00-\x1f]", p.netloc)):
            return None
        host = f"[{p.hostname}]" if ":" in p.hostname else p.hostname
        if p.port is not None and p.port != (443 if p.scheme == "https" else 80):
            host += f":{p.port}"
        return f"{p.scheme}://{host}"
    except (TypeError, ValueError):
        return None


def _ffmpeg_cookies(spec: dict, url: str, origin: str) -> list[str]:
    """Select only cookies valid for this input. Never flatten a page's entire jar."""
    target = urllib.parse.urlsplit(url)
    host, path = target.hostname, target.path or "/"
    cookies = spec.get("cookies") or []
    if not cookies and url == spec.get("url") and spec.get("cookie_header"):
        # A raw Cookie field has no scope information. Keep the exact input path.
        for pair in spec["cookie_header"].split(";"):
            name, sep, value = pair.strip().partition("=")
            if sep:
                cookies.append(dict(name=name, value=value, domain=host, path=path))
    result = []
    authority = origin.split("://", 1)[1]
    for c in cookies:
        if not isinstance(c, dict) or not isinstance(c.get("domain"), str):
            continue
        domain = c["domain"].lower().removeprefix(".")
        if host != domain and (c.get("hostOnly", True) or not domain or not host.endswith("." + domain)
                               or re.fullmatch(r"[\d.]+", host)):
            continue
        scope = c.get("path") or "/"
        if not isinstance(scope, str) or not scope.startswith("/"):
            continue
        if path != scope and not path.startswith(scope if scope.endswith("/") else scope + "/"):
            continue
        expiry = c.get("expirationDate") or 0  # the extension uses 0 for session cookies
        if not isinstance(expiry, (int, float)) or not math.isfinite(expiry) or (expiry and expiry <= time.time()):
            continue
        if c.get("secure") and target.scheme != "https":
            continue
        name, value = c.get("name"), c.get("value")
        if not isinstance(name, str) or not isinstance(value, str) or not name:
            continue
        if re.search(r"[=\s;]", name) or re.search(r"[;\x00-\x1f\x7f]", name + value + scope):
            continue
        # FFmpeg also checks these attributes on subsequent requests. Its HTTP
        # implementation includes a non-default port when comparing the host.
        entry = f"{name}={value}; Domain={authority}; Path={scope};"
        result.append(entry + (" Secure;" if target.scheme == "https" else ""))
    return result


def ffmpeg_header_args(spec: dict, url: str) -> list[str]:
    origin = _http_origin(url)
    if not origin:
        return []
    same_origin = origin == _http_origin(spec.get("url"))
    args = []
    lines = []
    for k, v in (spec.get("headers") or {}).items():
        if not isinstance(v, str) or not v or re.search(r"[\r\n\x00]", k + v):
            continue
        key = k.lower()
        if key == "user-agent":
            args += ["-user_agent", v]
            continue
        if key in ("cookie", "range", "content-length", "host"):
            continue
        if key == "referer":
            ref = _http_origin(v)
            if not ref or (ref.startswith("https:") and origin.startswith("http:")):
                continue
            v = v.partition("#")[0] if same_origin and ref == origin else ref + "/"
        elif key == "origin" and v != "null":
            v = _http_origin(v)
            if not v:
                continue
        elif not same_origin and key != "origin":
            continue
        lines.append(f"{k}: {v}")
    cookies = _ffmpeg_cookies(spec, url, origin)
    if cookies:
        args += ["-cookies", "\n".join(cookies)]
    if lines:
        args += ["-headers", "\r\n".join(lines) + "\r\n"]
    return args


_ILLEGAL = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_basename(name: str) -> str:
    name = _ILLEGAL.sub("", str(name or "")).strip().strip(".").strip()
    return name[:190] or "video"


def stem_taken(stem: str, existing_lower: set[str], exts) -> bool:
    """A name is taken only if a file with this stem AND one of the final extensions exists
    ("Clip.mp4" does not block "Clip.mp3")."""
    low = stem.lower()
    return any(f"{low}.{e.lower()}" in existing_lower for e in exts)


def unique_stem(directory: Path, stem: str, exts) -> str:
    try:
        existing = {n.lower() for n in os.listdir(directory)}
    except FileNotFoundError:
        existing = set()
    if not stem_taken(stem, existing, exts):
        return stem
    i = 1
    while stem_taken(f"{stem} ({i})", existing, exts):
        i += 1
    return f"{stem} ({i})"


def url_extension(url: str) -> str:
    try:
        last = urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1]
    except Exception:
        return ""
    return last.rsplit(".", 1)[-1].lower() if "." in last else ""


def unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    i = 1
    while True:
        cand = path.with_name(f"{path.stem} ({i}){path.suffix}")
        if not cand.exists():
            return cand
        i += 1


ERROR_MAP = [
    (re.compile(r"drm", re.I), "This video is DRM protected and can't be downloaded."),
    (re.compile(r"fragment \d+ not found, unable to continue", re.I),
     "A segment of this video is missing. Retry the download or reload the page for a fresh link."),
    (re.compile(r"HTTP Error 403|403: Forbidden|Server returned 403", re.I),
     "HTTP Error 403: Forbidden — the server refused the request. The link may have expired; reload the page and try again."),
    (re.compile(r"HTTP Error 404|404: Not Found|Server returned 404", re.I), "HTTP Error 404: Not Found — the media no longer exists at this address."),
    (re.compile(r"HTTP Error 410", re.I), "HTTP Error 410: Gone — the link has expired. Reload the page and try again."),
    (re.compile(r"HTTP Error 429|Too Many Requests", re.I), "HTTP Error 429: Too many requests — the site is rate limiting. Try again later."),
    (re.compile(r"Sign in to confirm|sign in|login required|log in|--cookies|account|members[- ]only|Join this channel", re.I),
     "This video requires signing in (or a membership) on the website."),
    (re.compile(r"not (made )?available in your (country|location)|geo.?restrict", re.I), "This video isn't available in your country (geo-restricted)."),
    (re.compile(r"Private video", re.I), "This video is private."),
    (re.compile(r"Video unavailable|This video is unavailable|has been removed", re.I), "This video is unavailable."),
    (re.compile(r"Unsupported URL", re.I), "This URL isn't supported."),
    (re.compile(r"Requested format is not available", re.I), "The selected quality isn't available. Try another quality."),
    (re.compile(r"No space left|Errno 28", re.I), "Not enough disk space."),
    (re.compile(r"Permission denied|Errno 13|Access is denied", re.I), "Permission denied while writing the file. Check the download folder."),
    (re.compile(r"getaddrinfo|Name or service not known|timed out|Connection (reset|refused|aborted)|Unable to download webpage|network", re.I),
     "Network error — check your connection and try again."),
    (re.compile(r"ffmpeg (is )?not (found|installed)|ffprobe/avprobe and ffmpeg/avconv not found", re.I),
     "ffmpeg was not found. Re-run the helper installer."),
    (re.compile(r"is live|live event will begin|Premieres in", re.I), "This live stream hasn't started yet."),
]


def humanize_error(lines: list[str]) -> str:
    err_lines = [l for l in lines if l.startswith("ERROR")]
    haystack = "\n".join(err_lines or lines[-10:])
    for rx, msg in ERROR_MAP:
        if rx.search(haystack):
            return msg
    if err_lines:
        m = err_lines[-1]
        m = re.sub(r"^ERROR:\s*", "", m)
        m = re.sub(r"^\[[^\]]+\]\s*[\w-]+:\s*", "", m)
        return m[:300]
    tail = [l for l in lines if l.strip()]
    return (tail[-1][:300] if tail else "Download failed for an unknown reason.")


def _num(s):
    if s is None:
        return None
    s = str(s).strip()
    if s in ("", "NA", "None", "null", "nan"):
        return None
    try:
        v = float(s)
        if v != v:  # NaN
            return None
        return v
    except ValueError:
        return None


def _secs(x: float) -> str:
    """90.0 -> '90', 90.25 -> '90.25' (seconds for yt-dlp's --download-sections)."""
    return f"{x:.3f}".rstrip("0").rstrip(".")


# --------------------------------------------------------------------------
# Job folders (pause / resume)
# --------------------------------------------------------------------------
# Every job has a fixed folder in %TEMP% named after its job id (never the title), so a paused or
# interrupted download can continue: yt-dlp picks up its .part and .ytdl files, and aria2c its
# .aria2 control file, when it runs again with the same folder and file name. The folder holds a
# small state file. When the download folder is on another local drive, the partial files go to a
# hidden ".videohelper" folder inside the download folder instead, so finishing is a quick move
# rather than a copy across drives (the browser's cookies always stay in %TEMP%).

JOB_STATE = ".vh_job.json"
PARTIAL_DIR = ".videohelper"
KEEP_DAYS = 7  # paused or interrupted downloads; other job folders go after a day


def job_dir_name(job_id) -> str:
    return "vh_job_" + hashlib.sha1(str(job_id).encode("utf-8")).hexdigest()[:10]


def job_temp_dir(job_id) -> Path:
    return Path(tempfile.gettempdir()) / job_dir_name(job_id)


def read_job_state(folder: Path) -> dict | None:
    try:
        data = json.loads((folder / JOB_STATE).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def write_job_state(folder: Path, state: dict):
    tmp = folder / (JOB_STATE + ".tmp")
    tmp.write_text(json.dumps(state), encoding="utf-8")
    os.replace(tmp, folder / JOB_STATE)


def spec_out_dir(spec: dict) -> Path:
    if spec.get("save_path"):
        return Path(spec["save_path"]).parent
    return Path(spec.get("output_dir") or default_download_dir())


def partial_dir_for(out_dir: Path, job_id) -> Path | None:
    """Folder for the partial files inside the download folder when that folder is on another
    local drive than %TEMP%. None: keep them in %TEMP% (same drive, network or removable drive)."""
    if not IS_WINDOWS:
        return None
    try:
        if os.stat(out_dir).st_dev == os.stat(tempfile.gettempdir()).st_dev:
            return None
        root = ctypes.create_unicode_buffer(300)
        if not ctypes.windll.kernel32.GetVolumePathNameW(str(out_dir), root, 300):
            return None
        if ctypes.windll.kernel32.GetDriveTypeW(root.value) != 3:  # DRIVE_FIXED
            return None
    except OSError:
        return None
    return out_dir / PARTIAL_DIR / job_dir_name(job_id)


def _rmdir_if_empty(folder: Path):
    try:
        folder.rmdir()
    except OSError:
        pass


def drop_cookie_files(folder: Path):
    """The browser's cookies (cookies.txt) and yt-dlp's copies of them (tmp*.cookies)."""
    for p in [folder / "cookies.txt", *folder.glob("*.cookies")]:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass


def remove_job_folder(folder: Path):
    """Delete a job folder in %TEMP% and the partial files it points to."""
    state = read_job_state(folder) or {}
    data = Path(state["data_dir"]) if state.get("data_dir") else None
    # Only a folder this helper made: <download folder>\.videohelper\<same name>.
    if data and data.name == folder.name and data.parent.name == PARTIAL_DIR:
        shutil.rmtree(data, ignore_errors=True)
        _rmdir_if_empty(data.parent)
    shutil.rmtree(folder, ignore_errors=True)


def remove_job_dirs(job_id, out_dir: Path | None = None):
    remove_job_folder(job_temp_dir(job_id))
    parent = out_dir / PARTIAL_DIR if out_dir else None
    if parent and parent.is_dir():
        shutil.rmtree(parent / job_dir_name(job_id), ignore_errors=True)
        # Also folders whose job folder in %TEMP% was emptied by Windows (Storage Sense).
        cutoff = time.time() - KEEP_DAYS * 86400
        for d in parent.glob("vh_job_*"):
            try:
                if not (Path(tempfile.gettempdir()) / d.name).exists() and d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass
        _rmdir_if_empty(parent)


def reset_stream_checkpoint(marker: Path):
    """Restart the untrustworthy stream only, retaining finished tracks and loose fragments."""
    marker.with_suffix(".part").unlink(missing_ok=True)
    marker.unlink(missing_ok=True)
    log.info("reset a damaged stream checkpoint")


def fix_fragment_state(folder: Path, stem: str):
    """A stream download stopped right after adding a piece to its .part file but before noting
    it in the .ytdl file would add that piece twice when it continues. If the next piece is
    already at the end of the .part file, note it as done."""
    for ytdl in folder.glob("*.ytdl"):
        if not ytdl.name.startswith(stem + "."):
            continue
        try:
            data = json.loads(ytdl.read_text(encoding="utf-8"))
            current = data["downloader"]["current_fragment"]
            index = int(current["index"])
            if index < 0:
                raise ValueError("invalid fragment index")
        except (ValueError, KeyError, TypeError, OverflowError):
            # Pause can interrupt a checkpoint rewrite. yt-dlp starts at segment 1
            # with a corrupt marker, but may still append to the existing .part.
            reset_stream_checkpoint(ytdl)
            continue
        try:
            part = ytdl.with_suffix(".part")
            piece = Path(f"{part}-Frag{index + 1}")
            size = piece.stat().st_size
            if not 0 < size <= part.stat().st_size:
                continue
            with open(part, "rb") as f:
                f.seek(-size, os.SEEK_END)
                if f.read(size) != piece.read_bytes():
                    continue
            current["index"] = index + 1
            ytdl.write_text(json.dumps(data), encoding="utf-8")
            piece.unlink()
            log.info("fixed the state of a stopped stream download")
        except OSError:
            continue


# --------------------------------------------------------------------------
# Jobs
# --------------------------------------------------------------------------


class Job:
    resumable = False  # Pause keeps the partial files (YtdlpJob)

    def __init__(self, spec: dict):
        self.spec = spec
        self.id = str(spec.get("job_id") or f"j_{int(time.time() * 1000)}")
        self.proc: subprocess.Popen | None = None
        self.cancelled = threading.Event()
        self.paused = threading.Event()  # stop, but keep the partial files to continue later
        self.stop_requested = threading.Event()  # graceful stop (live)
        self.started = time.time()
        self.last_emit = 0.0
        self.last_phase = None
        self.last_progress: dict = {}
        self.stderr_tail: list[str] = []
        self.workdir: Path | None = None  # per-job folder in %TEMP%, made when the job starts running
        self.datadir: Path | None = None  # where yt-dlp keeps the partial files (workdir or the download drive)
        self.keep_dir = False  # keep the job folder after this run (paused, or failed with data for Retry)
        self.base_stem: str | None = None
        self._existing_ext = ""
        self.out_dir: Path | None = None
        self.stem: str | None = None
        self.before: set[str] = set()
        self.thread = threading.Thread(target=self._run_safe, name=f"job-{self.id}", daemon=True)

    # ---- lifecycle -----------------------------------------------------

    def start(self):
        self.thread.start()

    def cancel(self):
        self.cancelled.set()
        kill_tree(self.proc)

    def pause(self):
        if not self.resumable:
            raise RuntimeError("This download can't be paused.")
        self.paused.set()
        kill_tree(self.proc)

    def _run_safe(self):
        UPDATE_GATE.enter()  # waits while yt-dlp is being updated
        try:
            self.workdir = self._open_workdir()
            self.run()
        except Exception as e:  # noqa: BLE001
            log.exception("job %s crashed", self.id)
            if self.cancelled.is_set():
                self._cleanup_partial()
                event("job_cancelled", job_id=self.id)
            elif self.paused.is_set() and self.datadir:
                self._paused()
            else:
                self._cleanup_partial()
                event("job_failed", job_id=self.id, error=str(e)[:300] or "Internal error", log_tail="\n".join(self.stderr_tail[-40:]))
        finally:
            self._close_workdir()
            JOBS.remove(self.id)
            UPDATE_GATE.leave()

    def _open_workdir(self) -> Path:
        """The job's folder in %TEMP%. Resume keeps what is in it; anything else starts empty."""
        folder = job_temp_dir(self.id)
        if not (self.resumable and self.spec.get("resume") and read_job_state(folder)):
            remove_job_dirs(self.id)  # left over from an earlier job with this id
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def _close_workdir(self):
        if not self.workdir:
            return
        if self.keep_dir:
            drop_cookie_files(self.workdir)  # Resume brings fresh cookies
        else:
            remove_job_dirs(self.id, self.out_dir)

    def _paused(self):
        """Keep the partial files and tell the browser how much is done."""
        self.keep_dir = True
        try:
            self._save_state()
        except OSError:
            log.warning("job %s: could not save its state; Resume will start over", self.id)
        p = self.last_progress
        log.info("job %s paused", self.id)
        event("job_paused", job_id=self.id, downloaded=p.get("downloaded"), total=p.get("total"),
              percent=p.get("percent"))

    def _save_state(self, keep_days: int | None = None):
        if keep_days is None:
            keep_days = 1 if self.spec.get("private") else KEEP_DAYS
        write_job_state(self.workdir, {
            "stem": self.stem,
            "aria2c": bool(getattr(self, "use_aria2c", False)),
            "data_dir": str(self.datadir) if self.datadir and self.datadir != self.workdir else None,
            "keep_days": keep_days,
        })

    def run(self):
        raise NotImplementedError

    # ---- helpers -------------------------------------------------------

    def progress(self, phase, downloaded=None, total=None, speed=None, eta=None, percent=None,
                 fragment_index=None, fragment_count=None, force=False, **extra):
        now = time.time()
        if phase == "downloading" and (downloaded or percent):
            if percent is None and downloaded is not None and total:
                percent = max(0.0, min(100.0, downloaded * 100.0 / total))
            self.last_progress = {"downloaded": int(downloaded) if downloaded else None,
                                  "total": int(total) if total else None,
                                  "percent": round(percent, 2) if percent is not None else None}
        if not force and phase == self.last_phase and now - self.last_emit < 0.25:
            return
        self.last_emit = now
        self.last_phase = phase
        if percent is None and downloaded is not None and total:
            percent = max(0.0, min(100.0, downloaded * 100.0 / total))
        msg = dict(
            job_id=self.id, phase=phase,
            downloaded=int(downloaded) if downloaded is not None else None,
            total=int(total) if total else None,
            speed=speed, eta=eta,
            percent=round(percent, 2) if percent is not None else None,
            fragment_index=int(fragment_index) if fragment_index is not None else None,
            fragment_count=int(fragment_count) if fragment_count is not None else None,
            elapsed=round(now - self.started, 1),
        )
        msg.update(extra)
        event("job_progress", **msg)

    def _prepare_output(self):
        spec = self.spec
        self.out_dir = spec_out_dir(spec)
        if spec.get("save_path"):
            self.stem = safe_basename(Path(spec["save_path"]).stem)
        else:
            self.stem = safe_basename(spec.get("filename") or "video")
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.base_stem = self.stem
        self.stem = unique_stem(self.out_dir, self.stem, self.expected_exts())
        try:
            self.before = set(os.listdir(self.out_dir))
        except Exception:
            self.before = set()

    def output_targets(self):
        """(audio_only, container, audio_format) after applying a Download As path's extension."""
        s = self.spec
        audio_only = bool(s.get("audio_only"))
        container = (s.get("container") or "mp4").lower()
        audio_format = (s.get("audio_format") or "mp3").lower()
        if s.get("save_path"):
            ext = Path(s["save_path"]).suffix.lower().lstrip(".")
            if audio_only and ext in ("mp3", "m4a"):
                audio_format = ext
            elif not audio_only and ext in ("mp4", "mkv"):
                container = ext
        return audio_only, container, audio_format

    def expected_exts(self) -> set[str]:
        """Extensions the final file can end up with (used for collision checks)."""
        audio_only, container, audio_format = self.output_targets()
        if audio_only:
            return {audio_format}
        exts = {container}
        if container == "mp4":
            # Direct files that are not remuxed keep their own extension (e.g. .webm, .flv).
            ext = url_extension(self.spec.get("url") or "")
            if ext in MEDIA_EXTS and ext not in ("ts", "mov"):
                exts.add(ext)
        return exts

    def _cleanup_partial(self):
        if not self.out_dir or not self.stem:
            return
        try:
            for name in os.listdir(self.out_dir):
                if name in self.before:
                    continue
                if name == self.stem or name.lower().startswith(self.stem.lower() + "."):
                    p = self.out_dir / name
                    try:
                        if p.is_dir():
                            shutil.rmtree(p, ignore_errors=True)
                        else:
                            p.unlink()
                        log.info("job %s: removed a partial file", self.id)
                    except Exception:
                        log.warning("job %s: could not remove a partial file", self.id)
        except Exception:
            log.exception("cleanup failed")

    def _collect_stderr(self, proc):
        for line in proc.stderr:
            line = line.rstrip("\r\n")
            if not line:
                continue
            if line.startswith("VHPP "):
                # yt-dlp writes post-processing progress to stderr.
                status, _, pp = line[5:].partition("|")
                if status in ("started", "processing") and pp != "MoveFiles":
                    self.progress("processing", force=(self.last_phase != "processing"), postprocessor=pp)
                continue
            if self.stderr_hook(line):
                continue
            self.stderr_tail.append(line)
            if len(self.stderr_tail) > 200:
                del self.stderr_tail[:100]
        try:
            proc.stderr.close()
        except Exception:
            pass

    def stderr_hook(self, line: str) -> bool:
        """Subclasses may use a stderr line themselves; True = don't keep it in the error tail."""
        return False

    def _finish(self, path: Path):
        size = path.stat().st_size if path.exists() else 0
        event("job_finished", job_id=self.id, path=str(path), size=size, filename=path.name)


class YtdlpJob(Job):
    """Regular download (direct file / HLS / DASH / site page) through yt-dlp."""

    resumable = True
    use_cookies = True  # see cookie_attempts()
    info_json = None  # saved page info to download from (see saved_page_info())
    use_aria2c = False  # set in run(): spec asks for it, aria2c is installed, more than 1 connection

    def __init__(self, spec: dict):
        super().__init__(spec)
        self.gif = spec.get("gif") is True

    def expected_exts(self) -> set[str]:
        return {"gif"} if self.gif else super().expected_exts()

    def _cleanup_partial(self):
        # GIF jobs stage both files privately. A same-named file in Downloads belongs to someone else.
        if not self.gif:
            super()._cleanup_partial()

    def connections(self) -> int:
        """Connections per file (aria2c) / pieces at once (HLS/DASH), from the extension's setting."""
        s = self.spec
        try:
            return max(1, min(16, int(s.get("connections") or s.get("concurrent_fragments") or 1)))
        except (TypeError, ValueError):
            return 1

    MEDIA_EXTS = {"mp4", "m4v", "mkv", "webm", "mov", "avi", "flv", "ts", "3gp", "ogv", "wmv", "mpg", "mpeg",
                  "mp3", "m4a", "aac", "opus", "ogg", "oga", "wav", "flac", "weba", "mka"}

    def _make_gif(self, source: Path) -> str:
        """X serves GIFs as silent MP4s. Build one palette for the whole animation in a separate
        pass so ffmpeg doesn't need to buffer every decoded frame in memory."""
        # Keep the final rename on one volume, even for removable and network drives.
        staging = self.datadir if self.datadir.stat().st_dev == self.out_dir.stat().st_dev else self.out_dir
        with tempfile.TemporaryDirectory(dir=staging, prefix=".vh_gif_") as tmp:
            palette = Path(tmp) / "palette.png"
            gif = Path(tmp) / "loop.gif"
            passes = [
                ["-vf", "palettegen", "-frames:v", "1", str(palette)],
                ["-i", str(palette), "-lavfi", "paletteuse=diff_mode=rectangle", "-an", "-loop", "0", str(gif)],
            ]
            for i, options in enumerate(passes):
                self.progress("processing", percent=i * 50, force=True, postprocessor="GIF")
                self.proc = proc = spawn([FFMPEG, "-nostdin", "-v", "error", "-n", "-xerror",
                                          "-protocol_whitelist", "file", "-i", str(source), *options])
                try:
                    if self.cancelled.is_set() or self.paused.is_set():
                        kill_tree(proc)
                    _, err = proc.communicate()
                finally:
                    forget(proc)
                if self.cancelled.is_set():
                    return "cancelled"
                if self.paused.is_set():
                    return "paused"
                if proc.returncode:
                    self.stderr_tail.extend(err.splitlines()[-20:])
                    raise RuntimeError("GIF conversion failed. " + last_error_line(err))
            if not gif.is_file() or not gif.stat().st_size:
                raise RuntimeError("ffmpeg produced an empty GIF.")
            target = unique_path(self.out_dir / f"{self.stem}.gif")
            # Never replace another file, even if it appeared after unique_path().
            if IS_WINDOWS:
                gif.rename(target)
            else:
                os.link(gif, target)
            super()._finish(target)
            return "finished"

    def _finish(self, path: Path):
        # Links like video.php?id=1 give the file a script extension (allowed via --compat-options
        # allow-unsafe-ext): rename it to a media extension right away.
        ext = path.suffix.lower().lstrip(".")
        if path.exists() and ext not in self.MEDIA_EXTS:
            want = str(self.spec.get("ext") or "").lower()
            want = want if want in self.MEDIA_EXTS else ("m4a" if self.spec.get("audio_only") else "mp4")
            target = unique_path(path.with_suffix("." + want))
            try:
                path.rename(target)
                path = target
            except OSError:
                log.warning("job %s: could not rename a file with an unusual extension", self.id)
        super()._finish(path)

    def _aria2c_failed(self) -> bool:
        return self.use_aria2c and any("aria2c exited with code" in ln for ln in self.stderr_tail[-40:])

    # ---- extras: download part, file details, speed limit ------------------

    def section(self):
        """(start, end, precise) for "Download part", None for the whole video. Raises if invalid."""
        sec = self.spec.get("section")
        if not sec:
            return None
        try:
            start, end = float(sec.get("start") or 0), float(sec["end"])
        except (AttributeError, KeyError, TypeError, ValueError):
            start = end = math.nan
        if not (math.isfinite(start) and math.isfinite(end) and 0 <= start < end):
            raise ValueError("The start and end of the part aren't valid.")
        return start, end, bool(sec.get("precise"))

    no_cover = False  # set after adding the cover art failed (the download is retried without it)

    def progress(self, phase, *args, **kwargs):
        # These quick file-details steps run before the download starts: don't show "Processing" then.
        if phase == "processing" and kwargs.get("postprocessor") in ("MetadataParser", "ThumbnailsConvertor"):
            return
        super().progress(phase, *args, **kwargs)

    def _cover_failed(self) -> bool:
        return (not self.no_cover and bool(self.spec.get("embed_metadata")) and self.output_targets()[0] and any(
            re.search(r"Postprocessing: (Unable to embed|Supported filetypes for thumbnail)", ln) for ln in self.stderr_tail[-40:]))

    def extras_args(self, audio_only: bool, audio_format: str) -> list[str]:
        s = self.spec
        args = []
        part = self.section()
        if part:
            start, end, precise = part
            # yt-dlp has ffmpeg fetch just this stretch. ffmpeg runs quietly there, so ask it for
            # its progress line anyway (read in stderr_hook).
            args += ["--download-sections", f"*{_secs(start)}-{_secs(end)}", "--downloader-args", "ffmpeg:-stats"]
            if precise:
                args += ["--force-keyframes-at-cuts"]  # re-encodes: exact cuts, but slower
        if s.get("embed_metadata") and not self.gif:
            # Title, artist, date, description and chapters, but not the web address (yt-dlp would
            # add it as a comment). A part gets no chapters: their times would be off. Neither does
            # M4A audio: with chapters, yt-dlp can't add the cover art there (without extra packages).
            cover = audio_only and not self.no_cover
            chapters = not part and not (cover and audio_format == "m4a")
            args += ["--embed-metadata", "--no-embed-info-json",
                     "--parse-metadata", ":(?P<meta_purl>)", "--parse-metadata", ":(?P<meta_comment>)",
                     "--embed-chapters" if chapters else "--no-embed-chapters"]
            if cover:
                args += ["--embed-thumbnail", "--convert-thumbnails", "jpg"]
        if s.get("rate_limit"):
            # yt-dlp limits each piece of a stream on its own, so pieces fetched at once would add up:
            # get one at a time. (aria2c applies the limit to all its connections together.)
            args += ["--limit-rate", str(s["rate_limit"]), "-N", "1"]
        return args

    _FF_TIME_RX = re.compile(r"\btime=\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
    _FF_SIZE_RX = re.compile(r"\bL?size=\s*(\d+(?:\.\d+)?)\s*(KiB|kB|MiB|MB|GiB|GB|B)\b")
    _FF_SPEED_RX = re.compile(r"\bspeed=\s*(\d+(?:\.\d+)?)x")
    _FF_UNITS = {"B": 1, "KiB": 1024, "kB": 1024, "MiB": 1024 ** 2, "MB": 1024 ** 2, "GiB": 1024 ** 3, "GB": 1024 ** 3}
    _ff_proc = None
    _ff_started = 0.0

    def stderr_hook(self, line: str) -> bool:
        """ffmpeg's progress lines while it fetches a part (yt-dlp itself reports only the end)."""
        if not self.spec.get("section") or not re.match(r"\s*(?:frame|L?size)=", line):
            return False
        now = time.time()
        if self._ff_proc is not self.proc:  # new attempt
            self._ff_proc, self._ff_started = self.proc, now
        start, end, _ = self.section()
        m = self._FF_TIME_RX.search(line)
        if not m:
            return True
        done = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3])
        m = self._FF_SIZE_RX.search(line)
        size = float(m[1]) * self._FF_UNITS[m[2]] if m else None
        m = self._FF_SPEED_RX.search(line)
        rate = float(m[1]) if m else None
        elapsed = now - self._ff_started
        self.progress("downloading", size, None,
                      size / elapsed if size and elapsed >= 1 else None,
                      round(max(0.0, (end - start - done) / rate), 1) if rate else None,
                      min(99.9, 100.0 * done / (end - start)))
        return True

    def build_args(self, fmt_override: str | None = None) -> list[str]:
        s = self.spec
        args = ytdlp_base_args(s.get("url"))
        args += ["--newline", "--progress", "--no-mtime", "--no-simulate"]
        # A VOD with a missing segment is incomplete. Fail after yt-dlp's retries so
        # Retry can resume it instead of reporting a successful file with gaps.
        args += ["--abort-on-unavailable-fragments"]
        if not s.get("rate_limit"):
            # Each fragment starts a new read buffer. Amortize small reads and avoid
            # formatting a progress line on every block (the UI updates every 250 ms).
            # Capped transfers keep the default reads and timing for yt-dlp's limiter.
            args += ["--buffer-size", "64K"]
            version = re.match(r"(\d+)\.(\d+)\.(\d+)", tool_versions()[0] or "")
            if version and tuple(map(int, version.groups())) >= (2024, 4, 9):
                args += ["--progress-delta", "0.125"]
        args += ["--progress-template",
                 "download:VHPROG %(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|"
                 "%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|"
                 "%(progress.fragment_index)s|%(progress.fragment_count)s|%(info.format_id)s|%(info.ext)s"]
        args += ["--progress-template", "postprocess:VHPP %(progress.status)s|%(progress.postprocessor)s"]
        args += ["--print", "before_dl:VHINFO %(requested_formats.:.format_id)j|%(requested_formats.:.filesize)j|"
                            "%(requested_formats.:.filesize_approx)j|%(filesize)j|%(filesize_approx)j"]
        args += ["--print", "after_move:VHFILE %(filepath)s"]
        args += ["--compat-options", "allow-unsafe-ext"]  # e.g. video.php links; renamed in _finish()

        audio_only, container, audio_format = self.output_targets()

        fmt = fmt_override or s.get("format")
        if audio_only and not fmt:
            fmt = "ba/b"
        if fmt and not audio_only and "bv*" in fmt and YOUTUBE_RX.search(s.get("url") or ""):
            # YouTube's combined formats (18, ...) usually return 403 without a PO token;
            # the separate video + audio streams work, so never pick a combined one as "video".
            fmt = fmt.replace("bv*", "bv")
        if fmt:
            args += ["-f", fmt]
        if s.get("format_sort"):
            args += ["-S", s["format_sort"]]

        if audio_only:
            args += ["-x", "--audio-format", audio_format]
            if audio_format == "mp3":
                args += ["--audio-quality", "2"]
        elif not self.gif:
            if container == "mkv":
                args += ["--merge-output-format", "mkv", "--remux-video", "mkv"]
            else:
                args += ["--merge-output-format", "mp4", "--remux-video", "mov>mp4/ts>mp4"]
            subs = [x for x in (s.get("subtitles") or []) if x]
            if subs:
                # --embed-subs alone downloads, embeds, then deletes the subtitle files
                # (adding --write-subs would keep them next to the video).
                args += ["--sub-langs", ",".join(subs), "--embed-subs"]

        conns = self.connections()
        if conns > 1 and not s.get("rate_limit"):
            args += ["-N", str(conns)]  # HLS/DASH: download this many pieces at once
        if self.use_aria2c:
            # Single files over http(s): aria2c fetches 1 MB chunks over several connections at once.
            # Streams (m3u8/dash) keep yt-dlp's own downloader, which already uses -N above.
            # --auto-save-interval: note progress every second (not 10), so Pause loses little.
            args += ["--downloader", f"http:{ARIA2C}",
                     "--downloader-args", f"aria2c:-x{conns} -s{conns} -k1M --max-tries=5 --retry-wait=1 --auto-save-interval=1"]
        args += self.extras_args(audio_only, audio_format)  # download part, file details, speed limit

        cookie_file = write_cookie_file(s.get("cookies"), self.workdir) if self.use_cookies else None
        headers = dict(s.get("headers") or {})
        if self.use_cookies and not cookie_file and s.get("cookie_header"):
            headers["Cookie"] = s["cookie_header"]
            args += ["--add-header", f"Cookie:{s['cookie_header']}"]
        args += ytdlp_auth_args(headers, cookie_file)

        # -P is ignored when -o is absolute, so keep -o relative. Intermediate files
        # (fragments, .part, unmerged formats) live in the per-job temp dir.
        out_tmpl = self.stem.replace("%", "%%") + ".%(ext)s"
        temp = self.datadir or self.workdir
        args += ["-P", f"home:{temp if self.gif else self.out_dir}", "-P", f"temp:{temp}", "-o", out_tmpl]
        if self.info_json:
            args += ["--load-info-json", str(self.info_json)]  # skip analysing the page again
        else:
            args += ["--", s["url"]]
        return args

    @staticmethod
    def _retry_format(fmt: str | None, audio_only: bool) -> str | None:
        """Format to try after an HTTP 403. YouTube's combined formats (e.g. 18) often 403 without a
        PO token while the separate video/audio streams work, so prefer video-only + audio."""
        if audio_only:
            return None
        if not fmt:
            return "bv+ba/b"
        if "bv*" in fmt:
            return fmt.replace("bv*", "bv")
        return None

    def run(self):
        s = self.spec
        if not s.get("url"):
            raise ValueError("No URL given")
        if self.gif and not FFMPEG:
            raise RuntimeError("Saving GIFs requires ffmpeg. Re-run the helper installer.")
        self._prepare_output()
        attempts = cookie_attempts(s.get("url"), bool(s.get("cookies") or s.get("cookie_header")))
        self.use_cookies = attempts[0]
        self.info_json = None if s.get("live") else saved_page_info(s.get("url"))
        # Not for YouTube: it throttles chunked downloads to a crawl (~20 KB/s), while yt-dlp's own
        # downloader gets full speed there.
        self.use_aria2c = bool(ARIA2C and s.get("use_aria2c") and not s.get("live") and self.connections() > 1
                               and not YOUTUBE_RX.search(s.get("url") or ""))
        self._open_partials()
        result = self._attempt(None)
        if result == "failed" and self._aria2c_failed() and not self.cancelled.is_set():
            # Some servers refuse several connections or ranged requests: use yt-dlp's own downloader.
            log.info("job %s: aria2c failed, retrying with the built-in downloader", self.id)
            self._cleanup_partial()
            self._drop_http_partials()
            self.stderr_tail = []
            self.use_aria2c = False
            self._save_state()
            result = self._attempt(None)
        if result == "failed" and self._cover_failed() and not self.cancelled.is_set():
            # Never lose a download over its cover art.
            log.info("job %s: couldn't add the cover art, retrying without it", self.id)
            self._cleanup_partial()
            self.stderr_tail = []
            self.no_cover = True
            result = self._attempt(None)
        if result == "failed" and self.info_json and not self.cancelled.is_set():
            # Saved links may have expired: analyse the page again.
            log.info("job %s: saved page info didn't work, analysing the page again", self.id)
            self._cleanup_partial()
            self.stderr_tail = []
            self.info_json = None
            result = self._attempt(None)
        if (result == "failed" and not self.cancelled.is_set() and len(attempts) > 1
                and needs_login(self.stderr_tail[-40:])):
            log.info("job %s: login needed, retrying with the browser's cookies", self.id)
            self._cleanup_partial()
            self.stderr_tail = []
            self.use_cookies = attempts[1]
            result = self._attempt(None)
        if result == "exists" and not self.cancelled.is_set():
            exts = self.expected_exts() | {self._existing_ext}
            self.stem = unique_stem(self.out_dir, self.base_stem, exts)
            log.info("job %s: output existed, retrying with a new name", self.id)
            self._save_state()
            result = self._attempt(None)
            if result == "exists":
                result = "failed"
                self.stderr_tail.append("ERROR: A file with this name already exists.")
        if result == "failed" and not self.cancelled.is_set():
            joined = "\n".join(self.stderr_tail[-40:])
            retry = self._retry_format(s.get("format"), bool(s.get("audio_only")))
            if retry and re.search(r"HTTP Error 403|403: Forbidden", joined):
                log.info("job %s: 403, retrying with format %s", self.id, retry)
                self._cleanup_partial()
                self.stderr_tail = []
                result = self._attempt(retry)
        if result == "paused":
            self._paused()
        elif result == "cancelled":
            self._cleanup_partial()
            event("job_cancelled", job_id=self.id)
        elif result == "failed":
            self._cleanup_partial()
            keep = self._keep_for_retry()
            if keep:
                self.keep_dir = True
                self._save_state(keep_days=1)
                log.info("job %s: kept the partial files for Retry", self.id)
            event("job_failed", job_id=self.id, error=humanize_error(self.stderr_tail),
                  log_tail="\n".join(self.stderr_tail[-40:]), resumable=keep)

    # ---- pause / resume ------------------------------------------------

    def _open_partials(self):
        """Choose the folder for the partial files. Resume continues the earlier run: same folder,
        same file name (renamed if that name was taken meanwhile) and same downloader."""
        state = read_job_state(self.workdir) if self.spec.get("resume") else None
        data = Path(state["data_dir"]) if state and state.get("data_dir") else None
        if state and data and not data.is_dir():
            state = None  # the partial files are gone: start over
        if not state:
            self.datadir = self.workdir
            other_drive = partial_dir_for(self.out_dir, self.id)
            if other_drive:
                try:
                    shutil.rmtree(other_drive, ignore_errors=True)  # left over from an earlier job with this id
                    other_drive.mkdir(parents=True, exist_ok=True)
                    if IS_WINDOWS:
                        ctypes.windll.kernel32.SetFileAttributesW(str(other_drive.parent), 0x2)  # hidden
                    self.datadir = other_drive
                except OSError:
                    log.warning("job %s: can't keep partial files on the download drive", self.id)
            self._save_state()
            return
        self.datadir = data or self.workdir
        old = safe_basename(state.get("stem") or "")
        if state.get("stem") and old != self.stem:
            try:
                taken = stem_taken(old, {n.lower() for n in os.listdir(self.out_dir)}, self.expected_exts())
            except OSError:
                taken = True
            if taken:
                self._rename_partials(old, self.stem)
            else:
                self.stem = old
        # aria2c continues from its .aria2 file, yt-dlp's downloader from the end of the .part file.
        self.use_aria2c = bool(state.get("aria2c") and ARIA2C)
        if state.get("aria2c") and not ARIA2C:
            self._drop_http_partials()
        fix_fragment_state(self.datadir, self.stem)
        log.info("job %s: continuing a paused download", self.id)
        self._save_state()

    def _rename_partials(self, old: str, new: str):
        for p in self.datadir.iterdir():
            if p.name.startswith(old + "."):
                try:
                    p.rename(p.with_name(new + p.name[len(old):]))
                except OSError:
                    log.warning("job %s: could not rename a partial file", self.id)

    def _drop_http_partials(self):
        """aria2c fills its .part file piece by piece, out of order: yt-dlp's own downloader
        can't continue it. Stream downloads (with a .ytdl file) are kept."""
        for p in self.datadir.iterdir():
            n = p.name
            if n.endswith(".aria2") or (n.endswith(".part") and not p.with_name(n[:-5] + ".ytdl").exists()):
                try:
                    p.unlink()
                except OSError:
                    pass

    def _reset_failed_stream_writes(self):
        # An unavailable fragment can close yt-dlp's output while another worker is
        # writing. Its .ytdl index can then count unwritten segments.
        for marker in self.datadir.glob("*.ytdl"):
            if marker.name.startswith(self.stem + "."):
                reset_stream_checkpoint(marker)

    def _keep_for_retry(self) -> bool:
        """After a failure while downloading (network error, expired link…) keep what was downloaded
        so Retry continues it. Not after a failed merge or conversion, nor in private windows."""
        if self.spec.get("private") or self.last_phase != "downloading" or not self.datadir:
            return False
        try:
            return any(p.is_file() and not p.name.startswith(".") and p.name != "cookies.txt" and p.suffix != ".cookies"
                       and p.stat().st_size > 0 for p in self.datadir.iterdir())
        except OSError:
            return False

    def _attempt(self, fmt_override) -> str:
        """Run yt-dlp once. Emits job_finished itself; returns 'finished' | 'failed' | 'cancelled' | 'paused'."""
        args = self.build_args(fmt_override)
        if self.cancelled.is_set():
            return "cancelled"
        if self.paused.is_set():
            return "paused"
        # yt-dlp's own temp files (e.g. the cookies it hands to aria2c) go in the job folder,
        # so they go away with it even when yt-dlp is stopped.
        self.proc = proc = spawn_ytdlp(args, env={"TEMP": str(self.workdir), "TMP": str(self.workdir)})
        if self.cancelled.is_set() or self.paused.is_set():
            kill_tree(proc)  # stopped while it was starting
        t_err = threading.Thread(target=self._collect_stderr, args=(proc,), daemon=True)
        t_err.start()

        final_path = None
        weights: list[float] = []  # expected sizes of each requested format
        part_index = 0
        part_ids: list[str] = []
        done_bytes = 0.0
        parts_done = 0  # finished formats (video, then audio…)
        cur_format = None

        def emit(idx, dl, total_cur, speed, eta, fi=None, fc=None):
            """Progress of part idx, scaled over all parts when video and audio download separately."""
            n_parts = max(1, len(weights) or 1)
            if len(weights) > 1:
                known_total = sum(weights)
                before = sum(weights[:idx])
                w = weights[idx] if idx < len(weights) else 0
                frac = (dl / total_cur) if (dl is not None and total_cur) else 0
                percent = 100.0 * (before + w * min(frac, 1.0)) / known_total if known_total else None
                downloaded = done_bytes + (dl or 0)
                total = done_bytes + (total_cur or 0) + sum(weights[idx + 1:])
            else:
                percent, downloaded, total = None, dl, total_cur
            self.progress("downloading", downloaded, total, speed, eta, percent, fi, fc, part=idx + 1, parts=n_parts)

        self.progress("downloading", force=True)
        for line in split_glued_lines(proc.stdout):
            if line.startswith("VHPROG "):
                f = line[7:].split("|")
                f += [None] * (10 - len(f))
                status, dl, tot, est, speed, eta, fi, fc, fid, ext = f[:10]
                if ext and ext.lower() in SUBTITLE_EXTS:
                    continue  # subtitle downloads are not the media
                dl, tot, est, speed, eta, fi, fc = map(_num, (dl, tot, est, speed, eta, fi, fc))
                if fid and fid != "NA" and fid != cur_format:
                    if cur_format is not None:
                        part_index += 1
                    cur_format = fid
                    if fid in part_ids:
                        part_index = part_ids.index(fid)
                total_cur = tot or est
                n_parts = max(1, len(weights) or 1)
                if status == "finished":
                    done_bytes += tot or dl or 0
                    parts_done = part_index + 1
                    if part_index + 1 >= n_parts:
                        self.progress("downloading", done_bytes, done_bytes, None, 0, 100.0, fi, fc,
                                      force=True, part=part_index + 1, parts=n_parts)
                    continue
                emit(part_index, dl, total_cur, speed, eta, fi, fc)
            elif self.use_aria2c and line.startswith("[#"):
                # aria2c's own readout (yt-dlp only reports when aria2c is done).
                r = parse_aria2c_readout(line)
                if r:
                    emit(parts_done, *r)
            elif line.startswith("VHINFO "):
                try:
                    f = line[7:].split("|")
                    ids = json.loads(f[0]) if f[0] not in ("NA", "") else None
                    sizes = json.loads(f[1]) if f[1] not in ("NA", "") else None
                    approx = json.loads(f[2]) if f[2] not in ("NA", "") else None
                    if isinstance(ids, list) and ids:
                        part_ids = [str(x) for x in ids]
                        weights = []
                        for i in range(len(ids)):
                            v = None
                            if isinstance(sizes, list) and i < len(sizes):
                                v = sizes[i]
                            if not v and isinstance(approx, list) and i < len(approx):
                                v = approx[i]
                            weights.append(float(v) if v else 0.0)
                        if any(w <= 0 for w in weights):
                            # Unknown sizes: assume the video part dominates.
                            weights = [9.0 if i == 0 else 1.0 for i in range(len(ids))]
                except Exception:
                    log.exception("job %s: VHINFO parse failed", self.id)
            elif line.startswith("VHPP "):
                status, _, pp = line[5:].partition("|")
                if status in ("started", "processing"):
                    self.progress("processing", force=(self.last_phase != "processing"), postprocessor=pp)
            elif line.startswith("VHFILE "):
                final_path = line[7:].strip()
            elif line.strip():
                self.stderr_tail.append(line)
        proc.stdout.close()
        proc.wait()
        t_err.join(timeout=5)
        forget(proc)

        if self.cancelled.is_set():
            return "cancelled"
        if proc.returncode and any(re.search(r"ERROR: (?:write to|flush of|I/O operation on) closed file", ln)
                                   for ln in self.stderr_tail):
            self._reset_failed_stream_writes()
            self.stderr_tail.append("ERROR: A segment could not be saved. Retry to download the incomplete stream again.")
        if self.gif:
            if self.paused.is_set():
                return "paused"
            if proc.returncode:
                return "failed"
            if not final_path or not Path(final_path).is_file() or Path(final_path).parent != self.datadir:
                raise RuntimeError("The source video for the GIF was not found in the job folder.")
            return self._make_gif(Path(final_path))
        # Paused just as it finished: the file is already in place.
        if (proc.returncode == 0 or self.paused.is_set()) and final_path and Path(final_path).exists():
            if Path(final_path).name in self.before:
                # yt-dlp skipped because that exact file already existed; never report or overwrite it.
                self._existing_ext = Path(final_path).suffix.lower().lstrip(".")
                return "exists"
            self._finish(Path(final_path))
            return "finished"
        if proc.returncode == 0 and not final_path:
            # Nothing printed (e.g. already downloaded): look for our output file.
            cands = [self.out_dir / n for n in os.listdir(self.out_dir)
                     if n not in self.before and n.lower().startswith(self.stem.lower() + ".")
                     and n.rsplit(".", 1)[-1].lower() in MEDIA_EXTS]
            if cands:
                self._finish(max(cands, key=lambda p: p.stat().st_size))
                return "finished"
        if self.paused.is_set():
            return "paused"
        return "failed"


_ARIA2C_RX = re.compile(
    r"\[#\w+\s+([\d.]+)([KMGT]?i?B)/([\d.]+)([KMGT]?i?B)(?:\(\d+%\))?(?:\s+CN:\d+)?"
    r"(?:\s+DL:([\d.]+)([KMGT]?i?B))?(?:\s+ETA:((?:\d+h)?(?:\d+m)?(?:\d+s)?))?")
_ARIA2C_UNIT = {"B": 1, "KiB": 1024, "MiB": 1024 ** 2, "GiB": 1024 ** 3, "TiB": 1024 ** 4}


_MARKER_RX = re.compile(r"(?=VH(?:PROG|INFO|FILE|PP) )")


def split_glued_lines(stream):
    """Lines of yt-dlp's output. aria2c ends its last progress line without a line break, so
    yt-dlp's next line ('VHPROG finished|…') can arrive glued to it: split before each marker."""
    for chunk in stream:
        for piece in _MARKER_RX.split(chunk.rstrip("\r\n")):
            if piece:
                yield piece


def parse_aria2c_readout(line: str):
    """'[#d97e89 10MiB/29MiB(35%) CN:8 DL:3.7MiB ETA:4s]' -> (downloaded, total, speed, eta seconds)."""
    m = _ARIA2C_RX.search(line)
    if not m:
        return None
    unit = lambda u: _ARIA2C_UNIT.get(u, 1)  # noqa: E731
    downloaded = float(m[1]) * unit(m[2])
    total = float(m[3]) * unit(m[4]) or None  # 0B = size not known yet
    speed = float(m[5]) * unit(m[6]) if m[5] else None
    eta = sum(int(n) * {"h": 3600, "m": 60, "s": 1}[u] for n, u in re.findall(r"(\d+)([hms])", m[7] or "")) if m[7] else None
    return downloaded, total, speed, eta


class FfmpegProgressMixin:
    def _read_ffmpeg_progress(self, proc, on_block):
        block = {}
        for line in proc.stdout:
            line = line.strip()
            if not line or "=" not in line:
                continue
            k, _, v = line.partition("=")
            block[k] = v
            if k == "progress":
                on_block(block)
                block = {}


class LiveJob(Job, FfmpegProgressMixin):
    """Record a live stream with ffmpeg until cancel (graceful stop)."""

    def expected_exts(self) -> set[str]:
        audio_only, container, audio_format = self.output_targets()
        if audio_only:
            return {audio_format, "recording.ts"}
        return {"mkv"} if container == "mkv" else {"mp4", "recording.ts"}

    def cancel(self):
        # Graceful: ask ffmpeg to finish writing.
        self.stop_requested.set()
        proc = self.proc
        if proc and proc.poll() is None:
            try:
                proc.stdin.write(b"q")
                proc.stdin.flush()
            except Exception:
                pass

            def _force():
                try:
                    proc.wait(timeout=20)
                except Exception:
                    kill_tree(proc)
            threading.Thread(target=_force, daemon=True).start()
        elif not proc:
            self.cancelled.set()

    def hard_cancel(self):
        self.cancelled.set()
        kill_tree(self.proc)

    def _resolve(self) -> list[str]:
        s = self.spec
        url = s["url"]
        fmt = s.get("format") or ("ba/b" if s.get("audio_only") else "bv*+ba/b")
        try:
            code, out, err = run_ytdlp_query(url, s, self.workdir, ytdlp_base_args(url, ip_policy=False) + ["-g", "-f", fmt], 90)
        except TimeoutError:
            code, out, err = 1, "", "timed out"
        urls = [l.strip() for l in out.splitlines() if l.strip().startswith("http")]
        is_manifest = bool(re.search(r"\.(m3u8|mpd)(\?|$)", url, re.I))
        if code == 0 and urls:
            return urls[:2]
        if is_manifest:
            log.info("yt-dlp -g failed for live manifest, using it directly: %s", last_error_line(err))
            return [url]
        self.stderr_tail += err.splitlines()[-40:]
        raise RuntimeError(humanize_error(err.splitlines()) or "Could not find the live stream URL")

    def run(self):
        s = self.spec
        if not s.get("url"):
            raise ValueError("No URL given")
        if not FFMPEG:
            raise RuntimeError("ffmpeg was not found. Re-run the helper installer.")
        self._prepare_output()
        self.progress("recording", 0, force=True)
        inputs = self._resolve()
        if self.stop_requested.is_set() or self.cancelled.is_set():
            self._cleanup_partial()
            event("job_cancelled", job_id=self.id)
            return

        audio_only, container, _ = self.output_targets()
        rec_ext = "mkv" if (container == "mkv" and not audio_only) else "ts"
        rec_path = self.out_dir / f"{self.stem}.{'recording.' if rec_ext == 'ts' else ''}{rec_ext}"

        args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-n"]
        for u in inputs:
            args += ffmpeg_header_args(s, u) + ["-i", u]
        if len(inputs) >= 2:
            args += ["-map", "0:v:0?", "-map", "1:a:0?"] if not audio_only else ["-map", "1:a:0?"]
        else:
            args += (["-map", "0:v:0?"] if not audio_only else []) + ["-map", "0:a:0?"]
        if audio_only:
            args += ["-vn"]
        args += ["-c", "copy", "-f", "matroska" if rec_ext == "mkv" else "mpegts", str(rec_path)]

        self.proc = proc = spawn(args, stdin=subprocess.PIPE, text=False)
        # wrap stdout as text for parsing
        import io
        proc.stdout = io.TextIOWrapper(proc.stdout, encoding="utf-8", errors="replace")
        proc.stderr = io.TextIOWrapper(proc.stderr, encoding="utf-8", errors="replace")
        t_err = threading.Thread(target=self._collect_stderr, args=(proc,), daemon=True)
        t_err.start()

        samples: list[tuple[float, float]] = []  # (time, size) over the last few seconds

        def on_block(b):
            size = _num(b.get("total_size")) or 0
            now = time.time()
            samples.append((now, size))
            while len(samples) > 2 and now - samples[0][0] > 4.0:
                samples.pop(0)
            t0, s0 = samples[0]
            # Segments arrive in bursts, so average over a window instead of the last tick.
            speed = max(0.0, (size - s0) / (now - t0)) if now - t0 >= 1.0 else None
            media_time = (_num(b.get("out_time_us")) or 0) / 1e6
            self.progress("recording", size, None, speed, None, None, media_time=round(media_time, 1))

        self._read_ffmpeg_progress(proc, on_block)
        proc.wait()
        t_err.join(timeout=5)
        forget(proc)

        if self.cancelled.is_set():
            self._cleanup_partial()
            event("job_cancelled", job_id=self.id)
            return
        if not rec_path.exists() or rec_path.stat().st_size < 1024:
            self._cleanup_partial()
            msg = humanize_error(self.stderr_tail) if self.stderr_tail else "Nothing was recorded."
            event("job_failed", job_id=self.id, error=msg, log_tail="\n".join(self.stderr_tail[-40:]))
            return

        final = rec_path
        if rec_ext == "ts":
            self.progress("processing", force=True)
            if audio_only:
                afmt = (s.get("audio_format") or "mp3").lower()
                if s.get("save_path") and Path(s["save_path"]).suffix.lower().lstrip(".") in ("mp3", "m4a"):
                    afmt = Path(s["save_path"]).suffix.lower().lstrip(".")
                target = unique_path(self.out_dir / f"{self.stem}.{afmt}")
                codec = ["-c:a", "libmp3lame", "-q:a", "2"] if afmt == "mp3" else ["-c:a", "copy"]
                fin_args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-n", "-i", str(rec_path), "-vn"] + codec + [str(target)]
            else:
                target = unique_path(self.out_dir / f"{self.stem}.mp4")
                fin_args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-n", "-i", str(rec_path),
                            "-map", "0", "-c", "copy", "-movflags", "+faststart", str(target)]
            code, _, err = run_capture(fin_args, timeout=3600)
            if code == 0 and target.exists() and target.stat().st_size > 0:
                try:
                    rec_path.unlink()
                except Exception:
                    pass
                final = target
            else:
                log.warning("finalize failed (%s), keeping .ts recording", last_error_line(err))
                try:
                    if target.exists():
                        target.unlink()
                except Exception:
                    pass
                ts_final = unique_path(self.out_dir / f"{self.stem}.ts")
                rec_path.rename(ts_final)
                final = ts_final
        self._finish(final)


class ReencodeJob(Job, FfmpegProgressMixin):
    """Re-encode a finished file to a widely compatible H.264/AAC mp4."""

    def run(self):
        src = Path(self.spec.get("input") or "")
        if not src.is_file():
            raise FileNotFoundError("The file to re-encode was not found.")
        if not FFMPEG:
            raise RuntimeError("ffmpeg was not found. Re-run the helper installer.")
        self.out_dir = src.parent
        target = unique_path(src.with_name(f"{src.stem} (compatible).mp4"))
        self.stem = target.stem
        try:
            self.before = set(os.listdir(self.out_dir))
        except Exception:
            self.before = set()
        duration = probe_duration(str(src))
        args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-n",
                "-i", str(src), "-map", "0:v:0?", "-map", "0:a:0?",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(target)]
        self.proc = proc = spawn(args)
        t_err = threading.Thread(target=self._collect_stderr, args=(proc,), daemon=True)
        t_err.start()
        self.progress("processing", 0, force=True)

        def on_block(b):
            t = (_num(b.get("out_time_us")) or 0) / 1e6
            size = _num(b.get("total_size"))
            pct = (100.0 * t / duration) if duration else None
            sp = _num((b.get("speed") or "").rstrip("x"))
            eta = ((duration - t) / sp) if (duration and sp) else None
            self.progress("processing", size, None, None, eta, min(pct, 100.0) if pct is not None else None)

        self._read_ffmpeg_progress(proc, on_block)
        proc.wait()
        t_err.join(timeout=5)
        forget(proc)
        if self.cancelled.is_set():
            self._cleanup_partial()
            event("job_cancelled", job_id=self.id)
            return
        if proc.returncode == 0 and target.exists():
            self._finish(target)
            return
        self._cleanup_partial()
        event("job_failed", job_id=self.id, error=humanize_error(self.stderr_tail) or "Re-encoding failed.",
              log_tail="\n".join(self.stderr_tail[-40:]))


class JobRegistry:
    def __init__(self):
        self.lock = threading.Lock()
        self.jobs: dict[str, Job] = {}

    def add(self, job: Job):
        with self.lock:
            if job.id in self.jobs:
                raise ValueError(f"Job {job.id} already exists")
            self.jobs[job.id] = job
        job.start()

    def remove(self, job_id):
        with self.lock:
            self.jobs.pop(job_id, None)

    def get(self, job_id):
        with self.lock:
            return self.jobs.get(job_id)

    def shutdown(self):
        """Browser closed: stop every job. Downloads keep their partial files and come back as
        Interrupted (except from private windows); the rest are cancelled."""
        with self.lock:
            jobs = list(self.jobs.values())
        for j in jobs:
            try:
                if j.resumable and not j.spec.get("private"):
                    j.pause()
                elif isinstance(j, LiveJob):
                    j.hard_cancel()
                else:
                    j.cancel()
            except Exception:
                pass
        for j in jobs:
            j.thread.join(timeout=10)


JOBS = JobRegistry()


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------


def probe_duration(path_or_url: str, extra_args=None) -> float | None:
    if not FFPROBE:
        return None
    try:
        code, out, _ = run_capture([FFPROBE, "-v", "error"] + (extra_args or []) +
                                   ["-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path_or_url], timeout=30)
        return _num(out.strip().splitlines()[0]) if code == 0 and out.strip() else None
    except Exception:
        return None


_version_cache: dict = {}


def tool_versions():
    if "ytdlp" not in _version_cache:
        try:
            # Read yt_dlp/version.py without importing the package (fast, keeps "2026.03.17" style).
            import importlib.util
            spec = importlib.util.find_spec("yt_dlp")
            vfile = Path(spec.origin).with_name("version.py") if spec and spec.origin else None
            m = re.search(r"__version__\s*=\s*['\"]([^'\"]+)", vfile.read_text(encoding="utf-8")) if vfile else None
            _version_cache["ytdlp"] = m.group(1) if m else importlib.metadata.version("yt-dlp")
        except Exception:
            try:
                _, out, _ = run_capture([PYTHON, "-m", "yt_dlp", "--version"], timeout=30)
                _version_cache["ytdlp"] = out.strip() or None
            except Exception:
                _version_cache["ytdlp"] = None
    if "ffmpeg" not in _version_cache:
        v = None
        if FFMPEG:
            try:
                _, out, _ = run_capture([FFMPEG, "-hide_banner", "-version"], timeout=20)
                m = re.search(r"ffmpeg version (\S+)", out)
                v = m.group(1) if m else None
            except Exception:
                pass
        _version_cache["ffmpeg"] = v
    return _version_cache["ytdlp"], _version_cache["ffmpeg"]


def cmd_hello(_):
    global ARIA2C
    if not ARIA2C:  # installed since the helper started? ("Check again" in Settings)
        ARIA2C = find_aria2c()
        _version_cache.pop("aria2c", None)
    start_spare_soon()  # the browser is here, so a download may follow
    ytv, ffv = tool_versions()
    return {
        "host_version": HOST_VERSION,
        "gif": True,
        "python": sys.version.split()[0],
        "python_path": PYTHON,
        "ytdlp_version": ytv,
        "ffmpeg_version": ffv,
        "ffmpeg_path": FFMPEG,
        "default_download_dir": default_download_dir(),
        "platform": sys.platform,
        "js_runtime": JS_RUNTIME,
        "aria2c_version": aria2c_version(),
        "log_path": str(LOG_DIR / "host.log"),
        "ytdlp_update": ytdlp_update_status(),
    }


def aria2c_version() -> str | None:
    if "aria2c" not in _version_cache:
        v = None
        if ARIA2C:
            try:
                _, out, _ = run_capture([ARIA2C, "--version"], timeout=20)
                m = re.search(r"aria2 version (\S+)", out)
                v = m.group(1) if m else None
            except Exception:
                pass
        _version_cache["aria2c"] = v
    return _version_cache["aria2c"]


def cmd_default_dir(_):
    return {"path": default_download_dir()}


def cmd_probe(msg):
    url = msg.get("url")
    if not url:
        raise ValueError("No URL given")
    saved = None if msg.get("refresh") else saved_page_info(url)
    if saved:
        try:
            return summarize_info(json.loads(saved.read_text(encoding="utf-8")))
        except Exception:
            log.exception("saved page info unreadable; analysing again")
    workdir = Path(tempfile.mkdtemp(prefix="vh_probe_"))
    UPDATE_GATE.enter()  # waits while yt-dlp is being updated
    try:
        attempts = cookie_attempts(url, bool(msg.get("cookies") or msg.get("cookie_header")))
        for i, use in enumerate(attempts):
            try:
                info, lines = probe_once(url, msg, workdir, use, 90)
            except TimeoutError:
                raise RuntimeError("Analysing the page took too long (90 s).")
            if info:
                break
            if i + 1 < len(attempts) and needs_login(lines):
                log.info("login needed, retrying with the browser's cookies")
                continue
            raise RuntimeError(humanize_error(lines))
    finally:
        UPDATE_GATE.leave()
        shutil.rmtree(workdir, ignore_errors=True)
    save_page_info([url, info.get("webpage_url")], info)
    return summarize_info(info)


def _x_gif_url(info: dict) -> str | None:
    formats = info.get("formats") or []
    protected = {f.get("url") for f in formats if f.get("has_drm")}
    for item in [info, *formats]:
        url = item.get("url")
        if url and url not in protected and re.fullmatch(
                r"https://video\.twimg\.com/tweet_video/[A-Za-z0-9_-]{1,128}\.mp4(?:\?[^#\s]*)?", url):
            return url
    return None


def summarize_info(info: dict) -> dict:
    if info.get("_type") == "playlist" and info.get("entries"):
        first = next((e for e in info["entries"] if e), None)
        if first:
            info = first
    formats = []
    for f in info.get("formats") or []:
        vc, ac = f.get("vcodec"), f.get("acodec")
        if f.get("ext") == "mhtml" or (vc == "none" and ac == "none"):
            continue
        formats.append({
            "format_id": f.get("format_id"),
            "ext": f.get("ext"),
            "width": f.get("width"),
            "height": f.get("height"),
            "fps": f.get("fps"),
            "vcodec": vc,
            "acodec": ac,
            "tbr": f.get("tbr"),
            "filesize": f.get("filesize"),
            "filesize_approx": f.get("filesize_approx"),
            "protocol": f.get("protocol"),
            "language": f.get("language"),
            "format_note": f.get("format_note"),
            "dynamic_range": f.get("dynamic_range"),
            "has_drm": bool(f.get("has_drm")),
        })
    if not formats and info.get("url"):
        formats.append({"format_id": info.get("format_id") or "0", "ext": info.get("ext"),
                        "width": info.get("width"), "height": info.get("height"), "fps": info.get("fps"),
                        "vcodec": info.get("vcodec"), "acodec": info.get("acodec"), "tbr": info.get("tbr"),
                        "filesize": info.get("filesize"), "filesize_approx": info.get("filesize_approx"),
                        "protocol": info.get("protocol"), "language": info.get("language"),
                        "format_note": info.get("format_note"), "dynamic_range": info.get("dynamic_range"),
                        "has_drm": bool(info.get("has_drm"))})
    subs = sorted(k for k in (info.get("subtitles") or {}).keys() if k not in ("live_chat", "rechat"))
    has_drm = bool(info.get("has_drm")) or (bool(formats) and all(f["has_drm"] for f in formats))
    return {
        "title": info.get("title") or info.get("fulltitle"),
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "is_live": bool(info.get("is_live")),
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "webpage_url": info.get("webpage_url"),
        "uploader": info.get("uploader") or info.get("channel"),
        "has_drm": has_drm,
        "gif_url": None if has_drm else _x_gif_url(info),
        "formats": formats,
        "subtitles": subs,
        "automatic_captions": bool(info.get("automatic_captions")),
    }


# --------------------------------------------------------------------------
# Playlists: a quick list of their videos, for batch downloads
# --------------------------------------------------------------------------

PLAYLIST_MAX = 300  # videos listed per playlist; the panel says when there are more
# Titles YouTube gives to removed videos that stay in a playlist.
_GONE_TITLES = {"[private video]", "[deleted video]", "[unavailable video]"}
# Entries that are lists themselves (e.g. the playlists of a channel), not videos.
_LIST_IE_RX = re.compile(r"(Tab|Playlist|Channel|User|Album|Sets?|Showcase|Collection|Series|Season)$")


def list_once(url: str, spec: dict, workdir: Path, use_cookies: bool, limit: int, timeout: int):
    """One quick listing (yt-dlp --flat-playlist: the videos themselves are not analysed).
    A link to a single video is analysed in full, like probe. Returns (info | None, message lines)."""
    base = ytdlp_base_args(url)
    # --yes-playlist overrides the base --no-playlist; one entry over the limit shows there are more.
    flags = ["--yes-playlist", "--flat-playlist", "--playlist-end", str(limit + 1)]
    request = ytdlp_request_args(spec, workdir, use_cookies)
    mod = inproc_ytdlp()
    if mod:
        return _extract_inprocess(mod, base[3:] + flags + request, url, timeout)
    code, out, err = run_capture(base + ["-J", "--no-warnings"] + flags + request + ["--", url], timeout=timeout)
    if code == 0 and out.strip():
        return json.loads(out), []
    return None, err.splitlines()


def _pick_thumbnail(item: dict) -> str | None:
    """A thumbnail about 320 px wide (flat entries list several sizes)."""
    thumbs = [t for t in (item.get("thumbnails") or [])
              if isinstance(t, dict) and str(t.get("url") or "").startswith("http")]
    if not thumbs:
        t = item.get("thumbnail")
        return t if isinstance(t, str) and t.startswith("http") else None
    wide = sorted((t for t in thumbs if (t.get("width") or 0) >= 300), key=lambda t: t.get("width") or 0)
    return (wide[0] if wide else thumbs[-1])["url"]


def _entry_url(e: dict) -> str | None:
    if e.get("_type") in ("url", "url_transparent"):
        u = e.get("url")
    else:  # a whole video inside the list (several videos on one page)
        u = e.get("url") or e.get("webpage_url")
    return u if isinstance(u, str) and re.match(r"https?://", u, re.I) else None


def playlist_entries(info: dict, limit: int):
    """Videos of a flat playlist, at most limit + 1. Nested lists (a channel's Videos and Shorts
    tabs) are flattened. Returns (entries, removed videos skipped, sub-playlists skipped)."""
    out, seen = [], set()
    skipped = {"gone": 0, "lists": 0}

    def walk(entries):
        for e in entries or []:
            if len(out) > limit:
                return
            if not isinstance(e, dict):
                continue
            if e.get("_type") in ("playlist", "multi_video"):
                walk(e.get("entries"))
                continue
            if _LIST_IE_RX.search(str(e.get("ie_key") or "")):
                skipped["lists"] += 1
                continue
            title = str(e.get("title") or "").strip()
            if title.lower() in _GONE_TITLES:
                skipped["gone"] += 1
                continue
            url = _entry_url(e)
            if not url or url in seen:
                continue
            seen.add(url)
            duration = _num(e.get("duration"))
            out.append({
                "index": len(out) + 1,
                "id": str(e.get("id") or ""),
                "url": url,
                "title": title or str(e.get("id") or f"Video {len(out) + 1}"),
                "duration": int(duration) if duration else None,
                "thumbnail": _pick_thumbnail(e),
            })

    walk(info.get("entries"))
    return out, skipped["gone"], skipped["lists"]


def cmd_probe_playlist(msg):
    """Lists the videos of a playlist quickly (at most PLAYLIST_MAX, without analysing each one).
    A link to one video gets the same answer as probe, with is_playlist false, so a pasted link
    needs only one call."""
    url = msg.get("url")
    if not url:
        raise ValueError("No URL given")
    try:
        limit = max(1, min(PLAYLIST_MAX, int(msg.get("max_entries") or PLAYLIST_MAX)))
    except (TypeError, ValueError):
        limit = PLAYLIST_MAX
    saved = None if msg.get("refresh") else saved_page_info(url)
    if saved:  # a single video analysed a moment ago
        try:
            return dict(summarize_info(json.loads(saved.read_text(encoding="utf-8"))), is_playlist=False)
        except Exception:
            log.exception("saved page info unreadable; analysing again")
    workdir = Path(tempfile.mkdtemp(prefix="vh_probe_"))
    try:
        attempts = cookie_attempts(url, bool(msg.get("cookies") or msg.get("cookie_header")))
        for i, use in enumerate(attempts):
            try:
                info, lines = list_once(url, msg, workdir, use, limit, 120)
            except TimeoutError:
                raise RuntimeError("Listing the videos took too long (120 s).")
            if info:
                break
            # A private playlist looks like a missing one until the browser's cookies are sent.
            gone = re.search(r"does not exist|private|unavailable", "\n".join(lines[-5:]), re.I)
            if i + 1 < len(attempts) and (needs_login(lines) or gone):
                log.info("login needed, retrying with the browser's cookies")
                continue
            raise RuntimeError(humanize_error(lines))
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
    if info.get("_type") != "playlist":  # one video (several videos of one post count as one, like probe)
        save_page_info([url, info.get("webpage_url")], info)
        return dict(summarize_info(info), is_playlist=False)
    entries, gone, lists = playlist_entries(info, limit)
    if not entries:
        if lists:
            raise RuntimeError("This page lists playlists, not videos. Open one of them and try again.")
        raise RuntimeError("This playlist has no videos that can be downloaded.")
    truncated = len(entries) > limit
    entries = entries[:limit]
    total = info.get("playlist_count")
    log.info("playlist listed: %d video(s)%s%s", len(entries), ", more not listed" if truncated else "",
             f", {gone} unavailable skipped" if gone else "")
    return {
        "is_playlist": True,
        "id": info.get("id"),
        "title": info.get("title") or info.get("playlist_title") or "",
        "uploader": info.get("uploader") or info.get("channel") or "",
        "webpage_url": info.get("webpage_url") or url,
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "thumbnail": _pick_thumbnail(info) or entries[0].get("thumbnail"),
        "entries": entries,
        "count": len(entries),
        "total": total if isinstance(total, int) and total >= len(entries) else None,
        "truncated": truncated,
        "unavailable": gone,
    }


def cmd_download(msg):
    job_spec = msg.get("job") if isinstance(msg.get("job"), dict) else msg
    job_spec = {k: v for k, v in job_spec.items() if k not in ("id", "cmd")}
    kind = job_spec.get("kind") or "ytdlp"
    if job_spec.get("gif") is True and (kind != "ytdlp" or job_spec.get("audio_only")):
        raise ValueError("GIFs require a video download.")
    job_cls = LiveJob if kind == "live" else YtdlpJob
    job = job_cls(job_spec)
    if isinstance(job, YtdlpJob):
        job.section()  # "Download part": refuse invalid times right away
    old = JOBS.get(job.id)
    if old:  # Resume right after Pause or Retry: let the earlier run finish tidying up
        old.thread.join(timeout=15)
    JOBS.add(job)
    return {"job_id": job.id}


def cmd_reencode(msg):
    spec = {"job_id": msg.get("job_id"), "input": msg.get("input")}
    job = ReencodeJob(spec)
    JOBS.add(job)
    return {"job_id": job.id}


def cmd_cancel(msg):
    job = JOBS.get(str(msg.get("job_id")))
    if job:
        job.cancel()
    return {}


def cmd_pause(msg):
    """Stop a download but keep its partial files; a download with the same job_id and
    resume=true continues it. Answers running=false when the job isn't running here."""
    job = JOBS.get(str(msg.get("job_id")))
    if not job:
        return {"running": False}
    job.pause()
    return {"running": True}


def cmd_discard(msg):
    """Delete the partial files of a paused, interrupted or failed download (Stop / Remove).
    Needs the job's output_dir or save_path to find files kept on another drive."""
    job_id = str(msg.get("job_id") or "")
    if not job_id:
        raise ValueError("No job_id given")
    job = JOBS.get(job_id)
    if job:
        job.cancel()
        job.thread.join(timeout=15)
    remove_job_dirs(job_id, spec_out_dir(msg))
    log.info("job %s: partial files deleted", job_id)
    return {}


def cmd_open_file(msg):
    path = msg.get("path")
    if not path or not os.path.exists(path):
        raise FileNotFoundError("File not found")
    os.startfile(path)  # noqa: S606
    return {}


def cmd_reveal(msg):
    path = msg.get("path")
    if not path:
        raise ValueError("No path given")
    p = Path(path)
    if p.is_dir():
        os.startfile(str(p))
    elif p.exists():
        subprocess.Popen(f'explorer /select,"{p}"', creationflags=CREATE_NO_WINDOW,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif p.parent.is_dir():
        os.startfile(str(p.parent))
    else:
        raise FileNotFoundError("Folder not found")
    return {}


def recycle(path: str):
    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [
            ("hwnd", wt.HWND), ("wFunc", wt.UINT), ("pFrom", wt.LPCWSTR), ("pTo", wt.LPCWSTR),
            ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wt.BOOL),
            ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wt.LPCWSTR),
        ]
    FO_DELETE = 3
    flags = 0x0040 | 0x0010 | 0x0004 | 0x0400  # ALLOWUNDO | NOCONFIRMATION | SILENT | NOERRORUI
    op = SHFILEOPSTRUCTW(None, FO_DELETE, os.path.abspath(path) + "\0", None, flags, False, None, None)
    rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if rc != 0 or op.fAnyOperationsAborted:
        raise OSError(f"Could not move the file to the Recycle Bin (code {rc})")


def cmd_delete_file(msg):
    path = msg.get("path")
    if not path or not os.path.isfile(path):
        raise FileNotFoundError("File not found")
    recycle(path)
    return {}


def cmd_files_exist(msg):
    return {p: bool(p) and os.path.exists(p) for p in (msg.get("paths") or [])}


def _post_discord_gif(target, source, size):
    """Stream only the attachment. A random boundary keeps binary data separate from form fields."""
    boundary = os.urandom(24).hex()
    start = (f'--{boundary}\r\nContent-Disposition: form-data; name="files[0]"; '
             'filename="animation.gif"\r\nContent-Type: image/gif\r\n\r\n').encode("ascii")
    end = f"\r\n--{boundary}--\r\n".encode("ascii")

    def body():
        yield start
        remaining = size
        while remaining:
            chunk = source.read(min(remaining, 64 * 1024))
            if not chunk:  # truncated while uploading
                raise OSError
            yield chunk
            remaining -= len(chunk)
        yield end

    headers = {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(start) + size + len(end)),
        "User-Agent": f"DiscordBot (chrome-extension://hnejadaodcnkahenemklkdhhimpaeing/, {HOST_VERSION})",
    }
    # One TLS request to a fixed host. Never follow a redirect or retry a possibly successful POST.
    with contextlib.closing(http.client.HTTPSConnection("discord.com", timeout=60)) as conn:
        # A server can reply with 413 and stop reading before the last chunk is written.
        with contextlib.suppress(BrokenPipeError):
            conn.request("POST", target, body=body(), headers=headers)
        with conn.getresponse() as response:
            try:
                data = json.loads(response.read(64 * 1024))
            except ValueError:
                data = {}
            return response.status, data if isinstance(data, dict) else {}


def cmd_discord_upload(msg):
    url = msg.get("webhook_url")
    match = isinstance(url, str) and re.fullmatch(
        r"https://discord\.com(/api/webhooks/[0-9]+/[A-Za-z0-9_-]+(?:\?thread_id=[0-9]+)?)", url)
    if not match:
        raise ValueError("Check the Discord webhook URL in Settings.")
    target = match[1] + ("&wait=true" if "?" in match[1] else "?wait=true")

    # The command dispatcher logs exceptions. File errors can contain paths and HTTP exceptions
    # can contain the secret request target, so only fixed messages may leave this command.
    failure = "The saved GIF is missing or unreadable. Choose a local GIF file."
    unconfirmed = "Discord didn't confirm the upload. Check the channel before sending again."
    try:
        path = Path(msg.get("path"))
        if not path.is_absolute() or path.suffix.lower() != ".gif" or path.anchor.startswith(("\\\\", "//")):
            raise ValueError
        if IS_WINDOWS:
            if ":" in str(path)[2:] or ctypes.windll.kernel32.GetDriveTypeW(path.anchor) not in (2, 3, 5, 6):
                raise ValueError  # alternate data stream or non-local drive
            if path.resolve(strict=True).anchor.startswith("\\\\"):
                raise ValueError  # a local folder link resolves to a network share
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode):
            raise ValueError
        with path.open("rb") as source:
            info = os.fstat(source.fileno())
            if not os.path.samestat(before, info) or source.read(6) not in (b"GIF87a", b"GIF89a"):
                raise ValueError
            source.seek(0)
            failure = unconfirmed
            status, data = _post_discord_gif(target, source, info.st_size)
    except (TimeoutError, socket.timeout):
        raise RuntimeError("Discord upload timed out. Check the channel before sending again.") from None
    except Exception:
        raise RuntimeError(failure) from None

    if status == 200 and re.fullmatch(r"[0-9]+", str(data.get("id", ""))):
        return {"sent": True}
    if status == 413 or data.get("code") in (40005, "40005"):
        raise RuntimeError("This GIF exceeds Discord's upload size limit for the channel.")
    if status in (401, 403, 404):
        raise RuntimeError("Discord rejected the webhook. Check its URL, permissions and target thread.")
    if status == 429:
        raise RuntimeError("Discord is limiting uploads. Wait a moment before trying again.")
    if 300 <= status < 400:
        raise RuntimeError("Discord redirected the request. Check the webhook URL in Settings.")
    if status == 400:
        raise RuntimeError("Discord rejected this upload. Check the webhook and target thread.")
    raise RuntimeError(unconfirmed)


DIALOG_SCRIPT = r"""
import json, os, sys, ctypes
import tkinter as tk
from tkinter import filedialog
args = json.loads(sys.argv[1])
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(1)
except Exception:
    pass
root = tk.Tk()
root.withdraw()
root.attributes('-topmost', True)
try:
    # Simulate an Alt press so Windows lets this window take the foreground.
    u = ctypes.windll.user32
    u.keybd_event(0x12, 0, 0, 0); u.keybd_event(0x12, 0, 2, 0)
    root.update()
    u.SetForegroundWindow(root.winfo_id())
except Exception:
    pass
root.lift(); root.focus_force(); root.update()
res = None
if args['mode'] == 'folder':
    res = filedialog.askdirectory(parent=root, initialdir=args.get('initial') or None,
                                  title=args.get('title') or 'Choose download folder', mustexist=False)
else:
    fn = args.get('filename') or 'video.mp4'
    ext = os.path.splitext(fn)[1]
    types = [((ext[1:] or 'file').upper(), '*' + ext)] if ext else []
    types.append(('All files', '*.*'))
    res = filedialog.asksaveasfilename(parent=root, initialdir=args.get('initial') or None, initialfile=fn,
                                       defaultextension=ext, filetypes=types,
                                       title=args.get('title') or 'Save video as', confirmoverwrite=True)
root.destroy()
print(json.dumps({'path': os.path.normpath(res) if res else None}))
"""


def _run_dialog(payload: dict) -> dict:
    # pythonw has no console; fall back to python with CREATE_NO_WINDOW.
    py = PYTHON
    pyw = Path(PYTHON).with_name("pythonw.exe")
    if pyw.is_file():
        py = str(pyw)
    proc = spawn([py, "-c", DIALOG_SCRIPT, json.dumps(payload)])
    try:
        out, err = proc.communicate(timeout=3600)
    finally:
        forget(proc)
    if proc.returncode != 0:
        raise RuntimeError(f"Dialog failed: {err.strip()[-200:]}")
    try:
        return json.loads(out.strip().splitlines()[-1])
    except Exception:
        return {"path": None}


def cmd_choose_folder(msg):
    return _run_dialog({"mode": "folder", "initial": msg.get("initial"), "title": msg.get("title")})


def cmd_choose_save_path(msg):
    return _run_dialog({"mode": "save", "initial": msg.get("initial_dir"), "filename": msg.get("filename"),
                        "title": msg.get("title")})


def _resolve_preview_input(url, headers, cookies, cookie_header):
    """Direct media/manifest URLs are used as-is; page URLs are resolved to a low-quality stream via yt-dlp."""
    path = url.split("?", 1)[0].lower()
    direct = path.rsplit(".", 1)[-1] in MEDIA_EXTS | {"m3u8", "mpd"} or "googlevideo.com" in url
    if direct:
        return [url]
    workdir = Path(tempfile.mkdtemp(prefix="vh_prev_"))
    try:
        spec = {"headers": headers, "cookies": cookies, "cookie_header": cookie_header}
        base = ytdlp_base_args(url, ip_policy=False) + ["-g", "-f", "worst*[vcodec!=none][height>=144]/worst*[vcodec!=none]/worst"]
        code, out, err = run_ytdlp_query(url, spec, workdir, base, 60)
        urls = [l.strip() for l in out.splitlines() if l.strip().startswith("http")]
        return urls[:1] if code == 0 and urls else [url]
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def cmd_preview(msg):
    if not FFMPEG:
        raise RuntimeError("ffmpeg was not found")
    url = msg.get("url")
    if not url:
        raise ValueError("No URL given")
    kind = msg.get("kind") or "image"
    headers = msg.get("headers")
    with UPDATE_GATE.use():  # waits while yt-dlp is being updated
        src = _resolve_preview_input(url, headers, msg.get("cookies"), msg.get("cookie_header"))[0]
    hdr = ffmpeg_header_args(msg, src)
    duration = _num(msg.get("duration"))
    seek = max(0.0, duration * 0.1) if duration else 3.0
    if kind == "video" and duration:
        seek = min(seek, max(0.0, duration - 4))
    workdir = Path(tempfile.mkdtemp(prefix="vh_prev_"))
    try:
        attempts = [seek, 0.0] if seek > 0 else [0.0]
        last_err = ""
        for ss in attempts:
            if kind == "video":
                out = workdir / "preview.mp4"
                for crf in (32, 38):
                    args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"] + hdr + \
                           ["-ss", f"{ss:.2f}", "-i", src, "-t", "3", "-an", "-map", "0:v:0",
                            "-vf", "scale=-2:180,fps=24", "-c:v", "libx264", "-preset", "veryfast",
                            "-crf", str(crf), "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out)]
                    code, _, err = run_capture(args, timeout=60)
                    if code == 0 and out.exists() and 0 < out.stat().st_size <= 600 * 1024:
                        return {"mime": "video/mp4", "data": base64.b64encode(out.read_bytes()).decode("ascii")}
                    last_err = err
            else:
                out = workdir / "preview.jpg"
                args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"] + hdr + \
                       ["-ss", f"{ss:.2f}", "-i", src, "-frames:v", "1", "-map", "0:v:0",
                        "-vf", "scale=320:-2", "-q:v", "5", str(out)]
                code, _, err = run_capture(args, timeout=45)
                if code == 0 and out.exists() and out.stat().st_size > 0:
                    return {"mime": "image/jpeg", "data": base64.b64encode(out.read_bytes()).decode("ascii")}
                last_err = err
        raise RuntimeError(humanize_error(last_err.splitlines()) if last_err else "Could not create a preview")
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


# --------------------------------------------------------------------------
# yt-dlp updates (Settings → Local helper: Update yt-dlp, Keep yt-dlp up to date)
# --------------------------------------------------------------------------


class _UpdateGate:
    """pip must not replace yt-dlp's files while something runs it (a half-replaced package breaks
    downloads). Downloads, page analyses and previews hold the gate; an update starts only when
    nothing does, and new ones wait until it's done."""

    def __init__(self):
        self.cv = threading.Condition()
        self.users = 0
        self.updating = False

    def enter(self):
        with self.cv:
            self.cv.wait_for(lambda: not self.updating)
            self.users += 1

    def leave(self):
        with self.cv:
            self.users -= 1
            self.cv.notify_all()

    @contextlib.contextmanager
    def use(self):
        self.enter()
        try:
            yield
        finally:
            self.leave()

    def begin(self, wait: float) -> bool:
        with self.cv:
            if not self.cv.wait_for(lambda: not self.updating and not self.users, timeout=wait):
                return False
            self.updating = True
            return True

    def end(self):
        with self.cv:
            self.updating = False
            self.cv.notify_all()

    def wait_done(self, timeout: float):
        with self.cv:
            self.cv.wait_for(lambda: not self.updating, timeout=timeout)


UPDATE_GATE = _UpdateGate()
UPDATE_RECORD = LOG_DIR / "ytdlp-update.json"  # when yt-dlp was last checked / updated (no names or URLs)
UPDATE_EVERY = 24 * 3600  # automatic checks: once a day,
UPDATE_RETRY = 3600  # or an hour after a failed one


def _update_record() -> dict:
    try:
        rec = json.loads(UPDATE_RECORD.read_text(encoding="utf-8"))
        return rec if isinstance(rec, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_update_record(**fields):
    try:
        tmp = UPDATE_RECORD.with_suffix(".tmp")
        tmp.write_text(json.dumps({**_update_record(), **fields}), encoding="utf-8")
        os.replace(tmp, UPDATE_RECORD)
    except OSError:
        log.exception("could not save the update record")


def ytdlp_update_status() -> dict:
    """Times (epoch seconds) of the last check, last real update and last failure, and whether an
    automatic check is due. Shared by every browser on this PC."""
    rec = _update_record()
    checked, failed = _num(rec.get("checked_at")) or 0, _num(rec.get("failed_at")) or 0
    now = time.time()
    return {
        "checked_at": checked or None,
        "updated_at": _num(rec.get("updated_at")),
        "failed_at": failed if failed > checked else None,
        "due": now - checked >= UPDATE_EVERY and now - failed >= UPDATE_RETRY,
    }


def pip_command(*args) -> list[str]:
    # Tests set VH_TEST_PIP to a harmless stand-in for pip (a JSON list, e.g. [python, fake_pip.py]).
    test = os.environ.get("VH_TEST_PIP")
    return (json.loads(test) if test else [PYTHON, "-m", "pip"]) + list(args)


def cmd_update_ytdlp(msg):
    """Update yt-dlp now (Settings button), or the daily background check (auto=True): it first asks
    pip whether there is a newer version, which changes nothing, and installs it only while no
    download, analysis or preview is running."""
    if msg.get("auto"):
        if not ytdlp_update_status()["due"]:
            return {"skipped": "recent"}
        log.info("checking for a newer yt-dlp")
        code, out, err = run_capture(pip_command("install", "-U", "--dry-run", "--disable-pip-version-check", "yt-dlp"), timeout=300)
        if code != 0:
            _save_update_record(failed_at=time.time())
            raise RuntimeError(f"pip failed: {last_error_line(err or out)}")
        if not re.search(r"^Would install .*\byt[-_]dlp-\d", out, re.M | re.I):
            version = tool_versions()[0]
            _save_update_record(checked_at=time.time(), version=version)
            log.info("yt-dlp is up to date")
            return {"version": version, "updated": False}
        if not UPDATE_GATE.begin(wait=0):
            log.info("newer yt-dlp found; busy, installing it later")
            return {"skipped": "busy"}
    elif JOBS.jobs:
        raise RuntimeError("Downloads are running. Update yt-dlp when they have finished.")
    elif not UPDATE_GATE.begin(wait=120):  # e.g. a page analysis or the daily update is running
        raise RuntimeError("yt-dlp is in use right now. Try again in a moment.")
    try:
        return _install_ytdlp()
    finally:
        UPDATE_GATE.end()


def _install_ytdlp() -> dict:
    global _inproc_state
    before = tool_versions()[0]
    with _inproc_lock:
        # The copy imported here is now outdated (and would mix old and new files):
        # use child processes until the host restarts.
        _inproc_state = False
    allow_spares(False)  # the spare has the old yt-dlp loaded
    try:
        code, out, err = run_capture(pip_command("install", "-U", "--disable-pip-version-check", "yt-dlp"), timeout=600)
    finally:
        allow_spares(True)
    _version_cache.pop("ytdlp", None)
    try:
        importlib.invalidate_caches()
        _, vout, _ = run_capture([PYTHON, "-m", "yt_dlp", "--version"], timeout=60)
        version = vout.strip() or None
        _version_cache["ytdlp"] = version
    except Exception:
        version = None
    now = time.time()
    if code != 0:
        _save_update_record(failed_at=now)
        raise RuntimeError(f"pip failed: {(err or out).strip()[-300:]}")
    updated = bool(version and before and version != before)
    _save_update_record(checked_at=now, version=version, **({"updated_at": now} if updated else {}))
    log.info("yt-dlp %s", "updated" if updated else "is up to date")
    return {"output": (out + err).strip()[-4000:], "version": version, "updated": updated}


def cmd_clear_log(_):
    """Empty the helper log and its rotated copies (Settings → Local helper → Clear helper log)."""
    cleared = 0
    _handler.acquire()
    try:
        if _handler.stream:
            _handler.stream.close()
            _handler.stream = None  # reopened by the next log line
        for p in sorted(LOG_DIR.glob("host.log*")):
            try:
                p.unlink()
            except OSError:
                # Another helper (other browser or profile) has it open: empty it instead.
                try:
                    with open(p, "w", encoding="utf-8"):
                        pass
                except OSError:
                    continue
            cleared += 1
    finally:
        _handler.release()
    log.info("log cleared")
    return {"cleared": cleared}


COMMANDS = {
    "hello": cmd_hello,
    "clear_log": cmd_clear_log,
    "default_dir": cmd_default_dir,
    "probe": cmd_probe,
    "probe_playlist": cmd_probe_playlist,
    "download": cmd_download,
    "cancel": cmd_cancel,
    "pause": cmd_pause,
    "discard": cmd_discard,
    "open_file": cmd_open_file,
    "reveal": cmd_reveal,
    "delete_file": cmd_delete_file,
    "files_exist": cmd_files_exist,
    "discord_upload": cmd_discord_upload,
    "choose_folder": cmd_choose_folder,
    "choose_save_path": cmd_choose_save_path,
    "preview": cmd_preview,
    "reencode": cmd_reencode,
    "update_ytdlp": cmd_update_ytdlp,
}


def handle(msg: dict):
    mid = msg.get("id")
    cmd = msg.get("cmd")
    fn = COMMANDS.get(cmd)
    if not fn:
        send({"id": mid, "ok": False, "error": f"Unknown command: {cmd}"})
        return
    try:
        result = fn(msg)
        send({"id": mid, "ok": True, "result": result if result is not None else {}})
    except Exception as e:  # noqa: BLE001
        log.warning("command %s failed: %s", cmd, e)
        send({"id": mid, "ok": False, "error": str(e) or e.__class__.__name__})


def clean_stale_temp_dirs(max_age_hours=24):
    """Remove per-job temp dirs left behind by a crash. Only old ones: other host
    instances (other browsers/profiles) may be using fresh ones right now. Paused and
    interrupted downloads are kept for KEEP_DAYS since they were last used."""
    now = time.time()
    tmp = Path(tempfile.gettempdir())
    for d in tmp.glob("vh_job_*"):
        try:
            state = read_job_state(d)
            if state:
                days = min(30, max(1, int(state.get("keep_days") or 1)))
                stale = (d / JOB_STATE).stat().st_mtime < now - days * 86400
            else:
                stale = d.stat().st_mtime < now - max_age_hours * 3600
            if d.is_dir() and stale:
                remove_job_folder(d)
                log.info("removed a stale temp folder")
            elif state and (d / JOB_STATE).stat().st_mtime < now - 3600:
                drop_cookie_files(d)  # kept download whose helper was stopped before tidying up
        except Exception:
            pass
    cutoff = now - max_age_hours * 3600
    for pattern in ("vh_probe_*", "vh_prev_*"):
        for d in tmp.glob(pattern):
            try:
                if d.is_dir() and d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
                    log.info("removed a stale temp folder")
            except Exception:
                pass
    prune_page_info()


def main():
    log.info("host %s starting (python %s, ffmpeg %s, js runtime %s, aria2c %s)", HOST_VERSION, sys.version.split()[0],
             "found" if FFMPEG else "missing", (JS_RUNTIME or "none").split(":")[0], "found" if ARIA2C else "missing")
    sys.stdout = open(os.devnull, "w", encoding="utf-8")  # only send() may use the browser channel
    threading.Thread(target=clean_stale_temp_dirs, name="cleanup", daemon=True).start()
    threading.Thread(target=inproc_ytdlp, name="preload-ytdlp", daemon=True).start()  # first probe is faster
    try:
        while True:
            try:
                msg = read_message()
            except json.JSONDecodeError:
                log.warning("bad JSON from browser")
                continue
            if msg is None:
                break
            if not isinstance(msg, dict):
                continue
            log.info("cmd %s id=%s", msg.get("cmd"), msg.get("id"))
            # Every command runs on its own thread so slow ones (probe, dialogs) never block the loop.
            threading.Thread(target=handle, args=(msg,), name=f"cmd-{msg.get('cmd')}-{msg.get('id')}", daemon=True).start()
    finally:
        log.info("stdin closed; cancelling jobs and exiting")
        allow_spares(False)
        UPDATE_GATE.wait_done(timeout=300)  # stopping pip halfway would break yt-dlp
        JOBS.shutdown()
        with _children_lock:
            procs = list(_children)
        for p in procs:
            kill_tree(p)
        prune_page_info()
        logging.shutdown()
        os._exit(0)


if __name__ == "__main__":
    main()
