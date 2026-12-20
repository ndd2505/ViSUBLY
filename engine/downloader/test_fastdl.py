"""Offline tests for fastdl (no network): playlist rewriting and curl config blocks.

Run: python engine/downloader/test_fastdl.py
"""
from __future__ import annotations

import pathlib
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fastdl  # noqa: E402

BASE = "https://cdn.example/v/720/index.m3u8?sig=abc"


class LocalizePlaylist(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def localize(self, text: str):
        local, jobs = fastdl.localize_playlist(BASE, text, self.dir)
        return local.read_text(encoding="utf-8").splitlines(), jobs

    def test_ts_with_aes_key_and_relative_urls(self) -> None:
        lines, jobs = self.localize(
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n"
            '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.key?t=1",IV=0x0102\n'
            "#EXTINF:4,\nseg_0.ts?t=1\n#EXTINF:4,\n/abs/seg_1.ts\n#EXTINF:4,\nhttps://other.example/seg_2.ts\n"
            "#EXT-X-ENDLIST\n"
        )
        urls = [u for u, _, _ in jobs]
        self.assertEqual(urls, [
            "https://cdn.example/v/keys/k1.key?t=1",
            "https://cdn.example/v/720/seg_0.ts?t=1",
            "https://cdn.example/abs/seg_1.ts",
            "https://other.example/seg_2.ts",
        ])
        self.assertIn('#EXT-X-KEY:METHOD=AES-128,URI="r000000.key",IV=0x0102', lines)
        self.assertIn("#EXT-X-MEDIA-SEQUENCE:7", lines)  # IV derivation still works
        self.assertEqual([l for l in lines if not l.startswith("#")], ["r000001.ts", "r000002.ts", "r000003.ts"])
        self.assertTrue(all(p.parent == self.dir and r is None for _, p, r in jobs))

    def test_fmp4_map_byterange_and_discontinuity(self) -> None:
        lines, jobs = self.localize(
            "#EXTM3U\n#EXT-X-VERSION:7\n"
            '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"\n'
            "#EXTINF:4,\n#EXT-X-BYTERANGE:1000@720\nmedia.mp4\n"
            "#EXTINF:4,\n#EXT-X-BYTERANGE:1000@1720\nmedia.mp4\n"
            "#EXT-X-DISCONTINUITY\n#EXTINF:4,\nad.m4s\n#EXT-X-ENDLIST\n"
        )
        # Same resource referenced twice (byte ranges) is downloaded once; ranges stay in the playlist.
        self.assertEqual([u.rsplit("/", 1)[1] for u, _, _ in jobs], ["init.mp4", "media.mp4", "ad.m4s"])
        self.assertIn('#EXT-X-MAP:URI="r000000.mp4",BYTERANGE="720@0"', lines)
        self.assertEqual(lines.count("r000001.mp4"), 2)
        self.assertIn("#EXT-X-BYTERANGE:1000@1720", lines)
        self.assertIn("#EXT-X-DISCONTINUITY", lines)

    def test_odd_extensions_become_bin(self) -> None:
        _, jobs = self.localize("#EXTM3U\n#EXTINF:4,\nchunk\n#EXTINF:4,\nx.verylongext\n#EXT-X-ENDLIST\n")
        self.assertEqual([p.suffix for _, p, _ in jobs], [".bin", ".bin"])

    def test_unsupported_cases_fall_back(self) -> None:
        cases = {
            "live": "#EXTM3U\n#EXTINF:4,\na.ts\n",
            "master": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n#EXT-X-ENDLIST\n",
            "sample-aes": '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n',
            "non-http key": '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n',
            "not hls": "<html>",
            "empty": "#EXTM3U\n#EXT-X-ENDLIST\n",
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(fastdl.FastPathUnsupported):
                fastdl.localize_playlist(BASE, text, self.dir)


class CurlConfig(unittest.TestCase):
    def test_blocks_carry_their_own_range_and_headers(self) -> None:
        # Regression: a flat config applied the LAST range to every URL.
        captured = {}

        class FakeProc:
            stdout = iter(())
            stderr = iter(())

            def __init__(self, command, **_kw):
                cfg = pathlib.Path(command[command.index("-K") + 1])
                captured["command"] = command
                captured["config"] = cfg.read_text(encoding="utf-8")

            def poll(self):
                return 0

        real = fastdl.subprocess.Popen
        fastdl.subprocess.Popen = FakeProc
        try:
            with tempfile.TemporaryDirectory() as tmp:
                work = pathlib.Path(tmp)
                jobs = [("https://x.example/v.mp4", work / f"p{i}.bin", f"{i * 10}-{i * 10 + 9}") for i in range(3)]
                failed = fastdl.curl_parallel(jobs, ["Cookie: a=1", 'Referer: https://x.example/"q"'], 3, work_dir=work)
        finally:
            fastdl.subprocess.Popen = real
        blocks = captured["config"].strip().split("\nnext\n")
        self.assertEqual(len(blocks), 3)
        for i, block in enumerate(blocks):
            self.assertIn(f"range = {i * 10}-{i * 10 + 9}", block)
            self.assertIn('header = "Cookie: a=1"', block)
            self.assertIn('header = "Referer: https://x.example/\\"q\\""', block)
            self.assertIn("fail", block.splitlines())
        self.assertNotIn("-H", captured["command"])  # cookies stay out of the process list
        self.assertEqual(failed, {0, 1, 2})  # nothing reported OK -> all failed

    def test_human_speed(self) -> None:
        self.assertEqual(fastdl.human_speed(0), "")
        self.assertEqual(fastdl.human_speed(512 * 1024), "512 KB/s")
        self.assertEqual(fastdl.human_speed(3.5 * 1024 * 1024), "3.5 MB/s")



class Ledger(unittest.TestCase):
    """Visubly: pieces listed in the ledger are not downloaded again (stopped run, moved to another drive)."""

    def setUp(self) -> None:
        import http.server
        import threading

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.hits: list[str] = []
        hits = self.hits

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                hits.append(self.path)
                if self.path.startswith("/slow"):
                    time.sleep(2.5)
                body = (self.path * 50).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def jobs(self, n: int):
        return [(f"{self.base}/seg{i}.ts", self.dir / f"segment_{i:06d}.ts", None) for i in range(n)]

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_ledger_skips_done_pieces(self) -> None:
        ledger = self.dir / "done.list"
        jobs = self.jobs(12)
        fastdl.download_all(jobs, [], 4, work_dir=self.dir, ledger=ledger)
        self.assertEqual(len(self.hits), 12)
        self.assertEqual(len(ledger.read_text(encoding="utf-8").split()), 12)
        self.assertEqual(jobs[3][1].read_bytes(), ("/seg3.ts" * 50).encode())
        # a stopped run: only 5 pieces made it to the ledger, one listed piece lost its file
        ledger.write_text("".join(f"segment_{i:06d}.ts|\n" for i in range(5)), encoding="utf-8")
        jobs[2][1].unlink()
        self.hits.clear()
        seen = []
        fastdl.download_all(jobs, [], 4, work_dir=self.dir, ledger=ledger, on_progress=lambda done, total, _r: seen.append((done, total)))
        self.assertEqual(sorted(self.hits), sorted(f"/seg{i}.ts" for i in [2] + list(range(5, 12))))
        self.assertEqual(seen[0], (4, 12))  # progress starts where the stopped run was
        self.hits.clear()
        fastdl.download_all(jobs, [], 4, work_dir=self.dir, ledger=ledger)
        self.assertEqual(self.hits, [])  # everything already there

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_ledger_keys_include_the_range(self) -> None:
        ledger = self.dir / "done.list"
        url = f"{self.base}/file.mp4"
        jobs = [(url, self.dir / "part00.bin", "0-9")]
        fastdl.download_all(jobs, [], 1, work_dir=self.dir, ledger=ledger)
        self.hits.clear()
        # the same part name with another range (connections setting changed) is downloaded again
        fastdl.download_all([(url, self.dir / "part00.bin", "0-19")], [], 1, work_dir=self.dir, ledger=ledger)
        self.assertEqual(len(self.hits), 1)

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_ledger_written_while_curl_runs(self) -> None:
        # 20/12: curl's write-out went to a pipe in 4 KB blocks, so finished pieces reached the ledger only when curl
        # ended; a paused run lost them all. Now each one is there as soon as it is done.
        import threading

        ledger = self.dir / "done.list"
        jobs = self.jobs(3) + [(f"{self.base}/slow.ts", self.dir / "segment_slow.ts", None)]
        worker = threading.Thread(target=lambda: fastdl.download_all(jobs, [], 4, work_dir=self.dir, ledger=ledger))
        worker.start()
        deadline = time.time() + 2.0
        lines: list[str] = []
        while time.time() < deadline and len(lines) < 3:
            time.sleep(0.1)
            lines = ledger.read_text(encoding="utf-8").split() if ledger.exists() else []
        still_running = worker.is_alive()
        worker.join(10)
        self.assertTrue(still_running)
        self.assertEqual(sorted(lines), sorted(f"segment_{i:06d}.ts|" for i in range(3)))

    def test_without_ledger_unchanged(self) -> None:
        self.assertIn("ledger", fastdl.download_all.__code__.co_varnames)


class RangeChunks(unittest.TestCase):
    """Visubly 20/12: download_ranges fetches fixed-size chunks (from the file size only), so a paused run keeps every
    finished chunk and a run with fewer connections (after HTTP 429) reuses them."""

    SIZE = 20 * 1024 * 1024 + 12345

    def setUp(self) -> None:
        import http.server
        import threading

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.body = bytes((i * 7 + i // 4096) % 251 for i in range(self.SIZE))
        self.ranges: list[str] = []
        body, ranges = self.body, self.ranges

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                rng = self.headers.get("Range", "")
                ranges.append(rng)
                start, end = 0, len(body) - 1
                if rng.startswith("bytes="):
                    a, b = rng[6:].split("-")
                    start, end = int(a), min(int(b), len(body) - 1)
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
                else:
                    self.send_response(200)
                chunk = body[start:end + 1]
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

            def log_message(self, *_args) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/movie.mp4"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def test_chunk_size_depends_on_the_size_only(self) -> None:
        mb = 1024 * 1024
        self.assertEqual(fastdl.range_chunk(20 * mb), 4 * mb)
        self.assertEqual(fastdl.range_chunk(160 * mb), 10 * mb)
        self.assertEqual(fastdl.range_chunk(4096 * mb), fastdl.RANGE_CHUNK)

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_stopped_run_continues_with_fewer_connections(self) -> None:
        work = self.dir / "mp4fast_x"
        work.mkdir()
        ledger = work / "done.list"
        out = self.dir / "movie.mp4"
        step = fastdl.range_chunk(self.SIZE)
        chunks = [(start, min(self.SIZE, start + step) - 1) for start in range(0, self.SIZE, step)]
        self.assertEqual(len(chunks), 6)
        # a paused run (8 connections): the first three chunks finished and are in the ledger
        for i, (a, b) in enumerate(chunks[:3]):
            (work / f"part{i:05d}.bin").write_bytes(self.body[a:b + 1])
        ledger.write_text("".join(f"part{i:05d}.bin|{a}-{b}\n" for i, (a, b) in enumerate(chunks[:3])), encoding="utf-8")
        seen = []
        fastdl.download_ranges(self.url, [], self.SIZE, out, 4, work_dir=work, ledger=ledger,
                               on_progress=lambda done, total, _r: seen.append((done, total)))
        self.assertEqual(sorted(self.ranges), sorted(f"bytes={a}-{b}" for a, b in chunks[3:]))
        self.assertEqual(seen[0], (3, 6))
        self.assertEqual(out.read_bytes(), self.body)
        self.assertEqual(list(work.glob("part*.bin")), [])


class GoneOnServer(unittest.TestCase):
    """Visubly: segments the server deleted (404 on every try) end in MissingPieces once everything
    else is on disk; a passing 404 or another error does not."""

    def setUp(self) -> None:
        import http.server
        import threading

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.hits: dict[str, int] = {}
        self.gone: set[str] = set()      # always 404
        self.flaky: set[str] = set()     # 404 on the first request only
        self.broken: set[str] = set()    # always 500
        test = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                test.hits[self.path] = test.hits.get(self.path, 0) + 1
                if self.path in test.gone or (self.path in test.flaky and test.hits[self.path] == 1):
                    code = 404
                elif self.path in test.broken:
                    code = 500
                else:
                    code = 200
                body = b'{"code":"NoSuchKey"}' if code != 200 else (self.path * 40).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        # skip the back-off sleeps between passes
        self.real_sleep = fastdl.time.sleep
        fastdl.time.sleep = lambda _s: None

    def tearDown(self) -> None:
        fastdl.time.sleep = self.real_sleep
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def jobs(self, n: int):
        return [(f"{self.base}/seg{i}.png", self.dir / f"segment_{i:06d}.ts", None) for i in range(n)]

    def fetch_one(self, url: str, _rng):
        import urllib.error
        import urllib.request

        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            error = RuntimeError(f"download failed: {exc}")
            error.http_status = exc.code
            raise error

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_gone_segments_raise_after_the_rest_is_saved(self) -> None:
        self.gone = {"/seg3.png", "/seg7.png"}
        ledger = self.dir / "done.list"
        retries = []
        jobs = self.jobs(10)
        with self.assertRaises(fastdl.MissingPieces) as caught:
            fastdl.download_all(jobs, [], 4, work_dir=self.dir, fetch_one=self.fetch_one, ledger=ledger,
                                on_retry=lambda failed, total, conns, gone: retries.append((failed, total, conns, gone)))
        self.assertEqual(caught.exception.missing, [3, 7])
        self.assertEqual(caught.exception.total, 10)
        self.assertEqual(retries, [(2, 10, 2, 2), (2, 10, 1, 2)])
        for i in range(10):
            self.assertEqual(jobs[i][1].exists(), i not in (3, 7), i)  # curl --fail wrote no error page
        self.assertEqual(sorted(ledger.read_text(encoding="utf-8").split()),
                         sorted(f"segment_{i:06d}.ts|" for i in range(10) if i not in (3, 7)))
        self.assertEqual(self.hits["/seg3.png"], 4)  # 3 curl passes + this test's single fetch_one try

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_passing_404_is_retried_and_saved(self) -> None:
        self.flaky = {"/seg2.png"}
        jobs = self.jobs(6)
        fastdl.download_all(jobs, [], 3, work_dir=self.dir, fetch_one=self.fetch_one)
        self.assertEqual(jobs[2][1].read_bytes(), ("/seg2.png" * 40).encode())

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_other_errors_still_fail(self) -> None:
        self.gone = {"/seg1.png"}
        self.broken = {"/seg4.png"}
        with self.assertRaises(RuntimeError) as caught:
            fastdl.download_all(self.jobs(6), [], 3, work_dir=self.dir, fetch_one=self.fetch_one)
        self.assertNotIsInstance(caught.exception, fastdl.MissingPieces)
        self.assertIn("500", str(caught.exception))

    @unittest.skipUnless(fastdl.find_curl(), "curl.exe not found")
    def test_without_fetch_one(self) -> None:
        self.gone = {"/seg0.png"}
        with self.assertRaises(fastdl.MissingPieces) as caught:
            fastdl.download_all(self.jobs(3), [], 2, work_dir=self.dir)
        self.assertEqual(caught.exception.missing, [0])


class DropSegments(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_drops_segments_keeps_onward_tags_and_reports_times(self) -> None:
        local, jobs = fastdl.localize_playlist(BASE, (
            "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"
            '#EXT-X-KEY:METHOD=AES-128,URI="k.key",IV=0x01\n'
            "#EXTINF:10.0,\ns0.ts\n"
            "#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-12-11T10:00:00Z\n#EXTINF:9.5,\ns1.ts\n"
            "#EXTINF:10.0,\n#EXT-X-BYTERANGE:100@0\nshared.ts\n"
            "#EXTINF:10.0,\n#EXT-X-BYTERANGE:100@100\nshared.ts\n"
            "#EXTINF:8,\ns4.ts\n#EXT-X-ENDLIST\n"
        ), self.dir)
        name = {u.rsplit("/", 1)[1].split("?")[0]: p.name for u, p, _ in jobs}
        gaps = fastdl.drop_segments(local, {name["s1.ts"], name["shared.ts"]})
        self.assertEqual(gaps, [(10.0, 9.5), (19.5, 10.0), (29.5, 10.0)])
        lines = local.read_text(encoding="utf-8").splitlines()
        self.assertEqual([l for l in lines if not l.startswith("#")], [name["s0.ts"], name["s4.ts"]])
        self.assertEqual(lines.count("#EXTINF:10.0,"), 1)
        self.assertNotIn("#EXTINF:9.5,", lines)
        self.assertFalse(any(l.startswith(("#EXT-X-BYTERANGE", "#EXT-X-PROGRAM-DATE-TIME")) for l in lines))
        self.assertIn("#EXT-X-DISCONTINUITY", lines)  # applies onward: stays
        self.assertIn("#EXT-X-ENDLIST", lines)
        self.assertTrue(any(l.startswith("#EXT-X-KEY") for l in lines))
        # s4 still comes right after its own #EXTINF
        self.assertEqual(lines[lines.index(name["s4.ts"]) - 1], "#EXTINF:8,")

    def test_missing_key_or_map_cannot_be_dropped(self) -> None:
        local, jobs = fastdl.localize_playlist(BASE, (
            '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s\n#EXT-X-ENDLIST\n'
        ), self.dir)
        with self.assertRaises(ValueError):
            fastdl.drop_segments(local, {jobs[0][1].name})

TS = bytes([0x47] + [0] * 187) * 30
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 200 + b"IEND\xaeB`\x82"


class BadSegments(unittest.TestCase):
    """Segments a CDN answered 200 for without video in them (13/12: ~10 % of three downloads)."""

    def test_plain_ts_is_fine(self) -> None:
        self.assertIsNone(fastdl.bad_segment(TS, True))

    def test_picture_without_ts_is_bad(self) -> None:
        self.assertEqual(fastdl.bad_segment(PNG + b"\0" * 4000, True), "no MPEG-TS")

    def test_error_page_and_empty(self) -> None:
        self.assertEqual(fastdl.bad_segment(b"  <html><body>503</body></html>" + b" " * 400, False), "error page")
        self.assertEqual(fastdl.bad_segment(b'{"Code":"NoSuchKey"}' + b" " * 400, True), "error page")
        self.assertEqual(fastdl.bad_segment(b"", False), "empty")

    def test_encrypted_or_fmp4_only_checked_for_error_pages(self) -> None:
        self.assertIsNone(fastdl.bad_segment(bytes(range(256)) * 10, False))

    def test_forget_pieces_takes_them_off_the_ledger(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            jobs = [("https://x/a.ts", folder / "a.ts", None), ("https://x/b.ts", folder / "b.ts", None)]
            for _, path, _ in jobs:
                path.write_bytes(TS)
            ledger = folder / "done.list"
            ledger.write_text("a.ts|\nb.ts|\n", encoding="utf-8")
            fastdl.forget_pieces(ledger, [jobs[1]])
            self.assertEqual(ledger.read_text(encoding="utf-8").split(), ["a.ts|"])
            self.assertTrue(jobs[0][1].exists())
            self.assertFalse(jobs[1][1].exists())


class Runner(unittest.TestCase):
    """hls2mp4_runner: segments without video are fetched once more, then left out like a 404."""

    def setUp(self) -> None:
        import hls2mp4_runner as runner
        self.runner = runner
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.events: list[tuple[str, dict]] = []
        outer = self

        class Emitter:
            def emit(self, event: str, **payload) -> None:
                outer.events.append((event, payload))

        self.emitter = Emitter()
        self.saved = fastdl.download_all

    def tearDown(self) -> None:
        fastdl.download_all = self.saved
        self.tmp.cleanup()

    def jobs(self, n: int) -> list:
        return [(f"https://cdn/s{i}.png", self.dir / f"segment_{i:06d}.ts", None) for i in range(n)]

    def test_bad_segment_fetched_again_and_fixed(self) -> None:
        jobs = self.jobs(3)
        jobs[0][1].write_bytes(PNG + TS)
        jobs[1][1].write_bytes(PNG + b"\0" * 3000)  # the picture only
        jobs[2][1].write_bytes(TS)
        (self.dir / "done.list").write_text("".join(f"{p.name}|\n" for _, p, _ in jobs), encoding="utf-8")
        calls = []

        def fake(again, *args, **kwargs):
            calls.append([p.name for _, p, _ in again])
            for _, path, _ in again:
                path.write_bytes(PNG + TS)

        fastdl.download_all = fake
        still = self.runner.recheck_segments(jobs, [0, 1, 2], [], self.dir, self.emitter, {"id": "t"}, expect_ts=True, unwrap=True)
        self.assertEqual(still, {})
        self.assertEqual(calls, [["segment_000001.ts"]])
        self.assertEqual(jobs[0][1].read_bytes(), TS)  # unwrapped in place
        self.assertEqual(jobs[1][1].read_bytes(), TS)

    def test_still_bad_is_left_out_and_forgotten(self) -> None:
        jobs = self.jobs(2)
        jobs[0][1].write_bytes(TS)
        jobs[1][1].write_bytes(PNG)
        (self.dir / "done.list").write_text("segment_000000.ts|\nsegment_000001.ts|\n", encoding="utf-8")
        fastdl.download_all = lambda again, *a, **k: [p.write_bytes(PNG) for _, p, _ in again]
        still = self.runner.recheck_segments(jobs, [0, 1], [], self.dir, self.emitter, {"id": "t"}, expect_ts=True, unwrap=True)
        self.assertEqual(list(still), [1])
        self.assertEqual((self.dir / "done.list").read_text(encoding="utf-8").split(), ["segment_000000.ts|"])

    def test_thresholds_by_share_and_review(self) -> None:
        self.runner.check_missing(list(range(40)), 100)  # 40 % missing: saved, the app asks
        with self.assertRaises(self.runner.SourceIncomplete):
            self.runner.check_missing(list(range(51)), 100)
        item = {"id": "t"}
        self.runner.report_missing(self.emitter, item, [(0.0, 10.0)] * 31, 100, bad=30)
        event = [p for e, p in self.events if e == "missing_segments"][0]
        self.assertEqual((event["count"], event["bad"], event["seconds"], event["kept_parts"]), (31, 30, 310.0, True))
        self.assertTrue(item.get("_keep_parts"))
        small = {"id": "u"}
        self.runner.report_missing(self.emitter, small, [(0.0, 10.0)] * 12, 100)
        self.assertFalse(small.get("_keep_parts"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
