"""VideoHelper download tests. Local integration tests need yt-dlp and ffmpeg."""

import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import Mock, patch


class HelperTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # The host opens its log on import. Keep it and all partial files in the sandbox.
        scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(scratch.cleanup)
        cls.root = Path(scratch.name)
        source = Path(__file__).resolve().parents[1] / "helper" / "videohelper_host.py"
        spec = importlib.util.spec_from_file_location("test_host", source)
        host = cls.host = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, LOCALAPPDATA=scratch.name, NO_PROXY="127.0.0.1"):
            spec.loader.exec_module(host)
        cls.addClassCleanup(host._handler.close)
        cls.addClassCleanup(host.log.removeHandler, host._handler)
        host.INFO_CACHE_DIR = cls.root / "cache"
        host.job_temp_dir = lambda job_id: cls.root / host.job_dir_name(job_id)
        host.allow_spares(False)

    def args(self, version="2026.12.12", **options):
        job = self.host.YtdlpJob(dict(url="https://example.org/media.m3u8", **options))
        job.stem = "sample"
        job.out_dir = job.workdir = self.root
        with patch.object(self.host, "tool_versions", return_value=(version, None)):
            return job.build_args()

    def test_uncapped_stream_limits_progress_work_without_adding_connections(self):
        args = self.args(connections=8)
        self.assertEqual(args[args.index("-N") + 1], "8")
        self.assertEqual(args[args.index("--buffer-size") + 1], "64K")
        self.assertEqual(args[args.index("--progress-delta") + 1], "0.125")
        self.assertIn("--abort-on-unavailable-fragments", args)

    def test_capped_stream_keeps_default_buffer_and_single_worker(self):
        args = self.args(connections=16, rate_limit="2M")
        self.assertEqual(args[args.index("--limit-rate") + 1], "2M")
        self.assertEqual([args[i + 1] for i, key in enumerate(args) if key == "-N"], ["1"])
        self.assertNotIn("--buffer-size", args)
        self.assertNotIn("--progress-delta", args)
        self.assertIn("--abort-on-unavailable-fragments", args)

    def test_old_downloader_does_not_receive_unknown_progress_option(self):
        self.assertNotIn("--progress-delta", self.args(version="2024.03.10"))
        self.assertNotIn("--progress-delta", self.args(version=None))
        self.assertIn("--progress-delta", self.args(version="2024.4.9"))

    def test_failed_concurrent_write_resets_only_incomplete_stream(self):
        # A worker can close yt-dlp's output while another is appending a segment.
        # The checkpoint then advances even though those bytes were never written.
        host = self.host
        job = host.YtdlpJob(dict(url="https://example.org/stream.m3u8", connections=8))
        job.stem = "sample"
        folder = job.workdir = job.datadir = job.out_dir = self.root / "partials"
        folder.mkdir()
        for name in ("sample.f1.mp4.part", "sample.f1.mp4.ytdl", "sample.f1.mp4.part-Frag7",
                     "sample.f2.m4a", "unrelated.mp4.part", "unrelated.mp4.ytdl"):
            (folder / name).write_bytes(b"data")
        proc = Mock(stdout=io.StringIO(), stderr=io.StringIO("ERROR: write to closed file\n"), returncode=1)
        with patch.object(host, "spawn_ytdlp", return_value=proc), patch.object(host, "event"):
            self.assertEqual(job._attempt(None), "failed")
        self.assertEqual({p.name for p in folder.iterdir()}, {
            "sample.f1.mp4.part-Frag7", "sample.f2.m4a", "unrelated.mp4.part", "unrelated.mp4.ytdl",
        })

    def test_interrupted_checkpoint_cannot_duplicate_earlier_segments(self):
        folder = self.root / "interrupted"
        folder.mkdir()
        (folder / "sample.mp4.part").write_bytes(b"already downloaded")
        (folder / "sample.mp4.ytdl").write_bytes(b'{"downloader":')
        (folder / "sample.m4a.part").write_bytes(b"earlier-latest")
        (folder / "sample.m4a.part-Frag2").write_bytes(b"latest")
        audio = folder / "sample.m4a.ytdl"
        audio.write_text('{"downloader":{"current_fragment":{"index":1}}}', encoding="utf-8")
        self.host.fix_fragment_state(folder, "sample")
        self.assertFalse((folder / "sample.mp4.part").exists())
        self.assertFalse((folder / "sample.mp4.ytdl").exists())
        self.assertEqual((folder / "sample.m4a.part").read_bytes(), b"earlier-latest")
        state = json.loads(audio.read_text(encoding="utf-8"))
        self.assertEqual(state["downloader"]["current_fragment"]["index"], 2)

    def test_drm_on_single_url_or_every_media_format(self):
        protected = {"has_drm": True}
        for info in [
            dict(protected, url="https://example.org/video.mp4"),
            dict(protected, formats=[{"ext": "mp4"}]),
            {"formats": [protected, {"ext": "mhtml"}]},
        ]:
            with self.subTest(info=info):
                self.assertTrue(self.host.summarize_info(info)["has_drm"])
        mixed = self.host.summarize_info({"formats": [protected, {"ext": "mp4"}]})
        self.assertFalse(mixed["has_drm"])
        self.assertEqual([f["has_drm"] for f in mixed["formats"]], [True, False])
        self.assertFalse(self.host.summarize_info({})["has_drm"])

    def test_probe_recognizes_only_unprotected_x_gif_urls(self):
        probe = self.host.summarize_info
        url = "https://video.twimg.com/tweet_video/A-B_123.mp4?tag=17"
        self.assertEqual(probe({"url": url})["gif_url"], url)
        self.assertEqual(probe({"formats": [{"url": url}]})["gif_url"], url)
        for info in [
            {"url": url.replace("tweet_video", "ext_tw_video/123/pu/vid")},
            {"url": url.replace("video.twimg.com", "video.twimg.com.example.org")},
            {"url": url.replace("https:", "http:")},
            {"has_drm": True, "formats": [{"url": url}]},
            {"url": url, "formats": [{"url": url, "has_drm": True}, {"ext": "mp4"}]},
        ]:
            with self.subTest(info=info):
                self.assertIsNone(probe(info)["gif_url"])

    def test_gif_requires_explicit_request_and_ffmpeg(self):
        host = self.host
        spec = dict(job_id="missing", url="https://video.twimg.com/tweet_video/abc.mp4", ext="gif")
        self.assertEqual(host.YtdlpJob(spec).expected_exts(), {"mp4"})
        with patch.object(host, "event") as event, patch.object(host, "FFMPEG", None), \
                patch.object(host, "spawn_ytdlp") as download:
            host.YtdlpJob(dict(spec, gif=True))._run_safe()
            self.assertEqual(event.call_args.args[0], "job_failed")
            self.assertIn("ffmpeg", event.call_args.kwargs["error"])
            download.assert_not_called()
        self.assertFalse(host.job_temp_dir("missing").exists())

    def test_cancelled_or_failed_encoding_discards_only_staged_files(self):
        host = self.host
        for cancel in (False, True):
            with self.subTest(cancel=cancel):
                out = self.root / ("cancel" if cancel else "failure")
                job = host.YtdlpJob(dict(job_id=out.name, url="http://127.0.0.1/video.mp4",
                                         filename="loop", output_dir=str(out), gif=True))

                def download(*args, **kwargs):
                    source = job.datadir / "loop.mp4"
                    source.write_bytes(b"source")
                    return Mock(stdout=io.StringIO(f"VHFILE {source}\n"), stderr=io.StringIO(), returncode=0)

                def encode(args):
                    dest = Path(args[-1])
                    dest.write_bytes(b"incomplete")
                    proc = Mock(returncode=0)
                    proc.communicate.return_value = ("", "")
                    if dest.suffix == ".gif":
                        # A different download finished after this job began.
                        (out / "loop.mp4").write_bytes(b"other")
                        proc.returncode = 1
                        proc.communicate.return_value = ("", "Conversion failed")
                        if cancel:
                            job.cancel()
                    return proc

                events = []
                with patch.multiple(host, FFMPEG="ffmpeg", spawn=encode, spawn_ytdlp=download,
                                    tool_versions=lambda: (None, None), event=lambda name, **kw: events.append(name)):
                    job._run_safe()
                self.assertEqual(events[-1], "job_cancelled" if cancel else "job_failed")
                self.assertNotIn("job_finished", events)
                self.assertFalse(host.job_temp_dir(job.id).exists())
                self.assertEqual({p.name for p in out.iterdir()}, {"loop.mp4"})
                self.assertEqual((out / "loop.mp4").read_bytes(), b"other")

    @unittest.skipUnless(importlib.util.find_spec("yt_dlp") and shutil.which("ffmpeg"),
                         "needs yt-dlp and ffmpeg")
    def test_gif_download_saves_only_the_looping_animation(self):
        host = self.host
        out = self.root / "gifs"
        out.mkdir()
        (out / "loop.gif").write_bytes(b"existing GIF")
        (out / "loop (1).mp4").write_bytes(b"unrelated video")
        video = subprocess.check_output([
            shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1",
            "-c:v", "mpeg4", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-",
        ], timeout=30)

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.headers.get("Referer") != "https://x.com/":
                    return self.send_error(403)
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(video)))
                self.end_headers()
                self.wfile.write(video)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        spec = dict(job_id="gif", url=f"http://127.0.0.1:{server.server_port}/tweet_video/abc.mp4",
                    headers={"Referer": "https://x.com/"}, filename="loop", output_dir=str(out),
                    gif=True, ext="gif", audio_only=False)
        events = []
        base_args = host.ytdlp_base_args
        with patch.multiple(host, PYTHON=sys.executable, FFMPEG=shutil.which("ffmpeg"),
                            event=lambda name, **fields: events.append((name, fields)),
                            ytdlp_base_args=lambda url: base_args(url) + ["--ignore-config"]):
            host.YtdlpJob(spec)._run_safe()
        self.assertEqual(events[-1][0], "job_finished", events[-1])
        self.assertTrue(any(fields.get("phase") == "processing" for _, fields in events))
        self.assertEqual(events[-1][1]["filename"], "loop (1).gif")
        self.assertEqual({p.name for p in out.iterdir()}, {"loop.gif", "loop (1).mp4", "loop (1).gif"})
        self.assertEqual((out / "loop.gif").read_bytes(), b"existing GIF")
        self.assertEqual((out / "loop (1).mp4").read_bytes(), b"unrelated video")
        self.assertFalse(host.job_temp_dir("gif").exists())
        data = (out / "loop (1).gif").read_bytes()
        self.assertTrue(data.startswith(b"GIF89a"))
        self.assertIn(b"NETSCAPE2.0\x03\x01\x00\x00", data)  # infinite loop
        frames = subprocess.check_output([
            shutil.which("ffmpeg"), "-v", "error", "-i", events[-1][1]["path"], "-f", "framemd5", "-",
        ], timeout=30)
        hashes = {line.split(b",")[-1] for line in frames.splitlines() if not line.startswith(b"#")}
        self.assertEqual(len(hashes), 10)

    def discord_request(self, data=b"GIF89a" + bytes(20)):
        path = self.root / "private title.gif"
        path.write_bytes(data)
        return dict(id=9, cmd="discord_upload", webhook_url="https://discord.com/api/webhooks/123/FAKE_secret-7",
                    path=str(path))

    def test_discord_sends_only_the_gif_in_a_single_streaming_request(self):
        host = self.host
        for thread, signature in [("", b"GIF87a"), ("?thread_id=876", b"GIF89a")]:
            data = signature + bytes(range(256)) * 600
            msg = self.discord_request(data)
            msg["webhook_url"] += thread
            chunks = []
            response = io.BytesIO(b'{"id":"234","content":"server data"}')
            response.status = 200
            with patch.object(host.http.client, "HTTPSConnection") as connect, patch.object(host, "send") as send:
                conn = connect.return_value
                conn.request.side_effect = lambda *args, **kw: chunks.extend(kw["body"])
                conn.getresponse.return_value = response
                host.handle(msg)
            send.assert_called_once_with({"id": 9, "ok": True, "result": {"sent": True}})
            connect.assert_called_once_with("discord.com", timeout=60)
            conn.request.assert_called_once()
            conn.close.assert_called_once()
            target = "/api/webhooks/123/FAKE_secret-7" + thread + ("&" if thread else "?") + "wait=true"
            self.assertEqual(conn.request.call_args.args, ("POST", target))
            headers = conn.request.call_args.kwargs["headers"]
            boundary = headers["Content-Type"].split("multipart/form-data; boundary=")[1].encode("ascii")
            self.assertTrue(boundary)
            self.assertLessEqual(max(map(len, chunks)), 64 * 1024)
            body = b"".join(chunks)
            self.assertEqual(len(body), int(headers["Content-Length"]))
            self.assertEqual(body, b"--" + boundary +
                             b'\r\nContent-Disposition: form-data; name="files[0]"; filename="animation.gif"\r\n'
                             b"Content-Type: image/gif\r\n\r\n" + data + b"\r\n--" + boundary + b"--\r\n")

    def test_discord_invalid_inputs_do_not_connect(self):
        host = self.host
        msg = self.discord_request()
        url = msg["webhook_url"]
        folder = self.root / "folder.gif"
        folder.mkdir()
        invalid = self.root / "invalid.gif"
        invalid.write_bytes(b"not an animation")
        wrong = self.root / "wrong.mp4"
        wrong.write_bytes(b"GIF89a")
        bad_urls = [None, url.replace("https:", "http:"), url.replace("discord.com", "discord.com.example.org"),
                    url.replace("discord.com", "member@discord.com"), url.replace("123", "abc"),
                    url + "/more", url + "\r\nX: 1", url + "?thread_id=bad", url + "?thread_id=12&wait=false",
                    url + "#fragment", url + "%2f"]
        bad_paths = [None, "relative.gif", str(folder), str(invalid), str(wrong), str(self.root / "absent.gif"),
                     r"\\127.0.0.1\share\private.gif"]
        with patch.object(host.http.client, "HTTPSConnection") as connect, patch.object(host, "send") as send:
            for change in [{"webhook_url": u} for u in bad_urls] + [{"path": p} for p in bad_paths]:
                host.handle({**msg, **change})
                self.assertFalse(send.call_args.args[0]["ok"])
            connect.assert_not_called()

    def test_discord_rejections_never_retry_or_expose_secrets(self):
        host = self.host
        msg = self.discord_request()
        private = f'raw-response FAKE_secret-7 {msg["path"]}'
        for status, code, expected in [
            (401, None, "webhook"), (403, None, "webhook"), (404, None, "webhook"),
            (413, None, "size"), (400, 40005, "size"), (429, None, "limiting"),
            (307, None, "redirect"), (500, None, "confirm"), (204, None, "confirm"),
            (200, None, "confirm"), (TimeoutError(private), None, "timed out"),
            (host.http.client.HTTPException(private), None, "confirm"),
        ]:
            with self.subTest(status=status), patch.object(host.http.client, "HTTPSConnection") as connect, \
                    patch.object(host, "send") as send:
                conn = connect.return_value
                if isinstance(status, Exception):
                    conn.getresponse.side_effect = status
                else:
                    if status == 413:
                        conn.request.side_effect = BrokenPipeError(private)  # early rejection
                    payload = b"" if status in (204, 413) else json.dumps(dict(code=code, message=private)).encode()
                    response = io.BytesIO(payload)
                    response.status = status
                    conn.getresponse.return_value = response
                host.handle(msg)
                connect.assert_called_once()
                conn.request.assert_called_once()
                conn.close.assert_called_once()
                reply = send.call_args.args[0]
                self.assertFalse(reply["ok"])
                self.assertIn(expected, reply["error"])
                log = (host.LOG_DIR / "host.log").read_text(encoding="utf-8")
                for value in ("FAKE_secret-7", "private title.gif", "raw-response"):
                    self.assertNotIn(value, str(reply) + log)

    def test_live_inputs_receive_only_matching_cookies(self):
        host = self.host
        page = "https://watch.example.org/private?id=11"
        inputs = ["https://video.example.org/live/index.m3u8", "http://audio.example.org/live/a.m3u8"]
        cookie = dict(domain=".example.org", hostOnly=False, path="/live", value="v", expirationDate=0)
        job = host.LiveJob(dict(
            url=page, output_dir=str(self.root), headers={"Referer": page, "User-Agent": "test"},
            cookie_header="raw=private", cookies=[
                dict(cookie, name="group"), dict(cookie, name="tls", secure=True),
                dict(cookie, name="audio", domain="audio.example.org", hostOnly=True),
                dict(cookie, name="parent", hostOnly=True), dict(cookie, name="prefix", path="/li"),
                dict(cookie, name="expired", expirationDate=1), dict(cookie, name="wrong", domain="ample.org"),
                dict(cookie, name="injected", value="v\r\nX-Injected: header"),
            ],
        ))
        spawn = Mock(side_effect=StopIteration)
        with patch.multiple(host, FFMPEG="ffmpeg", event=Mock(), spawn=spawn), \
                patch.object(job, "_resolve", return_value=inputs), self.assertRaises(StopIteration):
            job.run()
        args = spawn.call_args.args[0]
        video, audio = "\n".join(args).split(inputs[0])
        self.assertIn("group=v", video)
        self.assertIn("tls=v", video)
        self.assertNotIn("audio=v", video)
        self.assertIn("Domain=video.example.org; Path=/live; Secure;", video)
        self.assertIn("group=v", audio)
        self.assertIn("audio=v", audio)
        self.assertIn("Domain=audio.example.org; Path=/live;", audio)
        self.assertNotIn("tls=v", audio)
        self.assertNotIn("Referer:", audio)
        for item in (video, audio):
            for excluded in ["private", "parent=v", "prefix=v", "expired=v", "wrong=v", "injected=v"]:
                self.assertNotIn(excluded, item)

    def test_preview_uses_resolved_host_and_constrains_raw_fallback(self):
        host = self.host
        page = "https://watch.example.org/watch?id=11"
        msg = dict(url=page, headers={"Referer": page, "Cookie": "bypass=blocked"},
                   cookie_header="session=ok; token=a=b")
        for target in (page, page + "&different=1", "https://cdn.example.org/clip.mp4"):
            run = Mock(side_effect=StopIteration)
            with patch.multiple(host, FFMPEG="ffmpeg", run_capture=run,
                                _resolve_preview_input=Mock(return_value=[target])), self.assertRaises(StopIteration):
                host.cmd_preview(msg)
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("-i") + 1], target)
            options = "\n".join(args[:args.index("-i")])
            self.assertNotIn("bypass", options)
            self.assertEqual("session=ok" in options, target == page)
            self.assertEqual("token=a=b" in options, target == page)
            self.assertIn("Referer: https://watch.example.org/", options)
            self.assertEqual("id=11" in options, "cdn" not in target)

    @unittest.skipUnless(importlib.util.find_spec("yt_dlp") and shutil.which("ffmpeg"),
                         "needs yt-dlp and ffmpeg")
    def test_missing_segment_fails_then_resumes_without_redownloading_earlier_segments(self):
        host = self.host
        media = self.root / "media"
        media.mkdir()
        subprocess.run([
            shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10",
            "-t", "8", "-c:v", "mpeg2video", "-g", "10", "-sc_threshold", "0",
            "-hls_time", "1", "-hls_list_size", "0", "stream.m3u8",
        ], cwd=media, check=True, timeout=30)
        files = {p.name: p.read_bytes() for p in media.iterdir()}
        unavailable = files.pop("stream3.ts")
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                name = self.path.lstrip("/")
                requests.append(name)
                if name not in files:
                    return self.send_error(404)
                self.send_response(200)
                self.send_header("Content-Type", "video/mp2t" if name.endswith(".ts") else "application/vnd.apple.mpegurl")
                self.send_header("Content-Length", str(len(files[name])))
                self.end_headers()
                self.wfile.write(files[name])

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        job = dict(job_id="local", url=f"http://127.0.0.1:{server.server_port}/stream.m3u8",
                   filename="sample", output_dir=str(self.root), connections=1)
        events = []
        base_args = host.ytdlp_base_args
        changes = patch.multiple(
            host, PYTHON=sys.executable, FFMPEG=shutil.which("ffmpeg"),
            event=lambda name, **fields: events.append((name, fields)),
            ytdlp_base_args=lambda url: base_args(url) + ["--ignore-config", "--fragment-retries", "1"],
        )
        changes.start()
        self.addCleanup(changes.stop)
        host.YtdlpJob(job)._run_safe()
        self.assertEqual(events[-1][0], "job_failed")
        self.assertIn("fragment", events[-1][1]["log_tail"].lower())
        self.assertTrue(events[-1][1]["resumable"])
        self.assertFalse((self.root / "sample.mp4").exists())
        files["stream3.ts"] = unavailable
        requests.clear()
        events.clear()
        host.YtdlpJob(dict(job, resume=True))._run_safe()
        self.assertEqual(events[-1][0], "job_finished")
        self.assertIn("stream3.ts", requests)
        self.assertNotIn("stream0.ts", requests)
        self.assertTrue(any(fields.get("percent") == 100 for _, fields in events))
        self.assertFalse(host.job_temp_dir("local").exists())

        def frame_hash(path):
            return subprocess.check_output([
                host.FFMPEG, "-v", "error", "-i", str(path), "-map", "0:v", "-f", "hash", "-",
            ], timeout=30)

        self.assertEqual(frame_hash(events[-1][1]["path"]), frame_hash(media / "stream.m3u8"))


if __name__ == "__main__":
    unittest.main()
