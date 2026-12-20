"""Parallel downloading for the Visubly engine (stdlib + the system curl.exe only).

- curl_parallel(): one curl process with --parallel, so connections are reused instead of
  starting a new curl (and a new TLS handshake) for every HLS segment.
- localize_playlist(): turns a media playlist into a local one: every segment, init map
  (EXT-X-MAP) and AES-128 key (EXT-X-KEY) is downloaded in parallel and the playlist is
  rewritten to point at the local files, so ffmpeg only remuxes/decrypts from disk.
- download_ranges(): IDM-style multi-connection download of one big file (direct MP4) via
  HTTP Range, when the server supports it.

Failures are retried with fewer connections (servers that limit connections answer 429/403),
then one by one. Pieces the server answers 404/410 for on every try are gone from the server
(deleted from the CDN): download_all gets everything else and then raises MissingPieces, so the
caller decides whether the video can do without them.
"""
from __future__ import annotations

import contextlib
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Callable

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
CONNECT_TIMEOUT = 10
SPEED_LIMIT = 1024  # bytes/s ...
SPEED_TIME = 20  # ... for this long = stalled transfer, curl gives up on it
THROTTLE_CODES = ("429", "403", "503")
THROTTLE_ABORT = 3  # that many throttled answers in one pass -> retry with fewer connections
IDLE_ABORT = 45  # seconds with no new bytes and no finished transfer -> stop curl (never hang)
MISSING_CODES = ("404", "410")  # the server no longer has the file
RANGE_CHUNK = 32 * 1024 * 1024  # download_ranges: a paused run loses at most the chunks in flight


class FastPathUnsupported(Exception):
    """The playlist needs something the local path can't do (live, SAMPLE-AES/DRM keys...)."""


class MissingPieces(Exception):
    """Every other piece is on disk, but the server answered 404/410 for these on every try (curl
    passes and fetch_one): they were deleted from the server, it is not a network hiccup."""

    def __init__(self, missing: list[int], total: int) -> None:
        super().__init__(f"the server no longer has {len(missing)} of {total} parts (HTTP 404)")
        self.missing = sorted(missing)
        self.total = total


def find_curl() -> str | None:
    # Windows' own curl first: other copies on PATH (e.g. Git's curl 8.19) can hang with
    # --parallel + --retry when a server answers 429.
    system = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "curl.exe")
    if os.path.isfile(system):
        return system
    return shutil.which("curl.exe") or shutil.which("curl")


def _quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def range_chunk(size: int) -> int:
    """Chunk size for download_ranges: from the file size only, so a run with fewer connections (after HTTP 429)
    splits the file the same way and reuses the chunks already in the ledger."""
    return min(RANGE_CHUNK, max(4 * 1024 * 1024, -(-size // 16)))


def human_speed(bytes_per_sec: float) -> str:
    if bytes_per_sec <= 0:
        return ""
    mb = bytes_per_sec / (1024 * 1024)
    return f"{mb:.1f} MB/s" if mb >= 1 else f"{bytes_per_sec / 1024:.0f} KB/s"


def curl_parallel(
    jobs: list[tuple[str, Path, str | None]],
    header_lines: list[str],
    workers: int,
    *,
    on_progress: Callable[[int, int, float], None] | None = None,
    work_dir: Path,
    on_ok: Callable[[int], None] | None = None,
    codes: dict[int, str] | None = None,
) -> set[int]:
    """Downloads jobs (url, output path, optional byte range "a-b") with one curl --parallel.

    Returns the indexes that failed. on_progress(done, total, bytes_per_sec) is called about
    twice a second while curl runs. codes, when given, receives the HTTP status curl reported for
    each failed index ("000" = no answer).
    """
    curl = find_curl()
    if not curl:
        raise RuntimeError("curl.exe not found")
    if not jobs:
        return set()
    config = work_dir / f"curl-{os.getpid()}-{int(time.time() * 1000)}.txt"
    # One block per transfer, separated by "next": options such as range are per transfer, and a
    # flat config would apply the last range to every URL. Headers (cookies) live in the config
    # file too, so they never show up in the process list.
    per_transfer = [
        "location", "fail",
        f"connect-timeout = {CONNECT_TIMEOUT}",
        f"speed-limit = {SPEED_LIMIT}", f"speed-time = {SPEED_TIME}",
        "retry = 2", "retry-delay = 1",
        # %{stderr}: stderr is not buffered, so each finished transfer reaches the ledger at once (stdout into a pipe
        # is written in 4 KB blocks: a run stopped by Tạm dừng lost every chunk it had finished, 20/12). A curl
        # older than 7.63 prints the word itself on stdout: both streams are read, the word is dropped.
        'write-out = "%{stderr}%{exitcode} %{http_code} %{filename_effective}\\n"',
    ] + [f"header = {_quote(h)}" for h in header_lines]
    blocks = []
    for url, out, rng in jobs:
        block = [f"url = {_quote(url)}", f"output = {_quote(str(out).replace(chr(92), '/'))}"]
        if rng:
            block.append(f"range = {rng}")
        blocks.append("\n".join(block + per_transfer))
    config.write_text("\nnext\n".join(blocks) + "\n", encoding="utf-8")
    command = [
        curl, "--parallel", "--parallel-max", str(max(1, min(workers, 32))), "--parallel-immediate",
        "--silent", "--show-error",
        "-K", str(config),
    ]

    by_output = {str(out).replace("\\", "/").lower(): index for index, (_, out, _) in enumerate(jobs)}
    ok: set[int] = set()
    failed: set[int] = set()
    throttled = [0]  # 429/403/503 answers: the server limits connections
    lock = threading.Lock()

    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)

    def reader(stream) -> None:
        for raw in stream:
            line = raw.strip()
            if line.startswith("%{stderr}"):
                line = line[len("%{stderr}"):]
            parts = line.split(" ", 2)
            if len(parts) < 3:
                continue
            index = by_output.get(parts[2].replace("\\", "/").lower())
            if index is None:
                continue
            with lock:
                if parts[0] == "0":
                    ok.add(index)
                    if on_ok:
                        on_ok(index)
                else:
                    failed.add(index)
                    if codes is not None:
                        codes[index] = parts[1]
                    if parts[1] in THROTTLE_CODES:
                        throttled[0] += 1

    threads = [threading.Thread(target=reader, args=(stream,), daemon=True) for stream in (process.stdout, process.stderr)]
    for thread in threads:
        thread.start()
    last_bytes, last_time = 0, time.time()
    last_activity, last_seen = time.time(), (0, 0)
    while process.poll() is None:
        time.sleep(0.5)
        with lock:
            # A few stray 429s are fine (the next pass picks them up); abort only when throttling
            # is a real share of the answers.
            too_many = workers > 1 and throttled[0] >= THROTTLE_ABORT and throttled[0] * 4 >= len(ok)
            finished = len(ok) + len(failed)
        total = 0
        for _, out, _ in jobs:
            try:
                total += out.stat().st_size
            except OSError:
                pass
        now = time.time()
        if (total, finished) != last_seen:
            last_seen, last_activity = (total, finished), now
        if too_many or now - last_activity > IDLE_ABORT:
            # Too many 429s (pushing on only collects more) or curl stuck: stop it; whatever is not
            # done is retried by the caller with fewer connections.
            process.terminate()
            process.wait()
            break
        if on_progress:
            rate = (total - last_bytes) / max(0.001, now - last_time)
            last_bytes, last_time = total, now
            with lock:
                done = len(ok)
            on_progress(done, len(jobs), rate)
    for thread in threads:
        thread.join(timeout=5)
    try:
        config.unlink()
    except OSError:
        pass
    # Anything curl did not report as OK (killed, never started...) counts as failed.
    return {i for i in range(len(jobs)) if i not in ok or not jobs[i][1].exists()} | failed


def download_all(
    jobs: list[tuple[str, Path, str | None]],
    header_lines: list[str],
    workers: int,
    *,
    work_dir: Path,
    fetch_one: Callable[[str, str | None], bytes] | None = None,
    on_progress: Callable[[int, int, float], None] | None = None,
    on_retry: Callable[[int, int, int], None] | None = None,
    ledger: Path | None = None,
) -> None:
    """curl_parallel + back-off: retry failures with half the connections, then a single
    connection, then fetch_one (must raise on HTTP errors) one by one.
    on_retry(failed_count, total, next_connections, gone_count) is called before each retry pass;
    gone_count = how many of the failures were 404/410 answers.
    ledger (Visubly): a file listing the pieces already complete; a run that was stopped (app closed,
    drive full, moved to another drive, a failed run kept for Thử lại) skips them next time instead
    of starting over.
    Raises MissingPieces when the only pieces left are ones the server answered 404/410 for on every
    try (fetch_one's exception carries the status as .http_status); everything else is on disk then."""
    total = len(jobs)
    key = lambda i: f"{jobs[i][1].name}|{jobs[i][2] or ''}"
    done_keys: set[str] = set()
    if ledger is not None:
        try:
            done_keys = set(ledger.read_text(encoding="utf-8").split())
        except OSError:
            done_keys = set()
    pending = [i for i in range(total) if not (key(i) in done_keys and jobs[i][1].exists())]
    if len(pending) < total and on_progress:
        on_progress(total - len(pending), total, 0.0)
    if not pending:
        return
    book = ledger.open("a", encoding="utf-8") if ledger is not None else None
    book_lock = threading.Lock()

    def record(index: int) -> None:
        if book is None:
            return
        with book_lock:
            book.write(key(index) + "\n")
            book.flush()

    try:
        plan = [workers, max(2, workers // 2), 1]
        codes: dict[int, str] = {}  # job index -> HTTP status of its last failed curl answer
        gone = lambda i: codes.get(i) in MISSING_CODES  # noqa: E731
        for attempt, conns in enumerate(plan):
            if attempt and on_retry:
                on_retry(len(pending), total, conns, sum(1 for i in pending if gone(i)))
            subset = [jobs[i] for i in pending]

            def progress(done: int, _total: int, rate: float, base=total - len(pending)) -> None:
                if on_progress:
                    on_progress(base + done, total, rate)

            pass_codes: dict[int, str] = {}
            failed_local = curl_parallel(subset, header_lines, conns, on_progress=progress, work_dir=work_dir,
                                         on_ok=(lambda local, order=list(pending): record(order[local])),
                                         codes=pass_codes)
            # Only this pass's answer counts: a piece killed before it answered is not "gone".
            for local in failed_local:
                codes[pending[local]] = pass_codes.get(local, "")
            pending = [pending[i] for i in sorted(failed_local)]
            if not pending:
                return
            time.sleep(1.5 * (attempt + 1))
        if fetch_one is None:
            if all(gone(i) for i in pending):
                raise MissingPieces(pending, total)
            raise RuntimeError(f"{len(pending)} of {total} downloads failed")
        missing: list[int] = []
        for count, index in enumerate(pending, start=1):
            url, out, rng = jobs[index]
            try:
                data = fetch_one(url, rng)
            except Exception as exc:
                if gone(index) and str(getattr(exc, "http_status", "")) in MISSING_CODES:
                    missing.append(index)  # 404 for curl and for fetch_one: deleted on the server
                    continue
                raise
            out.write_bytes(data)
            record(index)
            if on_progress:
                on_progress(total - len(pending) + count - len(missing), total, 0.0)
        if missing:
            raise MissingPieces(missing, total)
    finally:
        if book is not None:
            book.close()


def bad_segment(data: bytes, expect_ts: bool) -> str | None:
    """Visubly: why a downloaded media segment holds no video, or None when it looks fine. Some CDNs
    answer 200 with something else for a share of the segments (13/12: about 10 % of three PNG-wrapped
    downloads had no MPEG-TS after the picture); joined in, each became a hole and the sound slid out
    of step with the picture. expect_ts: the playlist is plain MPEG-TS (no key, no init map), so every
    segment must start with TS packets (sync byte 0x47 every 188 bytes); otherwise (fMP4, AES-128)
    only an error page or an empty answer is recognised."""
    if len(data) < 188:
        return "empty"
    head = data[:64].lstrip().lower()
    if head.startswith((b"<!doctype", b"<html", b"<?xml", b"{")):
        return "error page"
    if expect_ts:
        packets = min(20, len(data) // 188)
        if packets < 2 or any(data[i * 188] != 0x47 for i in range(packets)):
            return "no MPEG-TS"
    return None


def forget_pieces(ledger: Path, jobs: list[tuple[str, Path, str | None]]) -> None:
    """Visubly: takes pieces off the ledger and deletes their files, so the next download_all (or
    Thử lại) fetches them again (a segment that came back without video)."""
    keys = {f"{path.name}|{rng or ''}" for _, path, rng in jobs}
    try:
        lines = ledger.read_text(encoding="utf-8").split()
    except OSError:
        lines = []
    ledger.write_text("".join(f"{line}\n" for line in lines if line not in keys), encoding="utf-8")
    for _, path, _ in jobs:
        with contextlib.suppress(OSError):
            path.unlink()


# ---------- HLS: local playlist ----------

URI_ATTR = re.compile(r'URI="([^"]*)"')


def localize_playlist(playlist_url: str, playlist_text: str, folder: Path) -> tuple[Path, list[tuple[str, Path, str | None]]]:
    """Rewrites a media playlist so every URI points to a local file; returns (local m3u8, jobs)."""
    if "#EXTM3U" not in playlist_text[:1024]:
        raise FastPathUnsupported("not an HLS playlist")
    if "#EXT-X-STREAM-INF" in playlist_text:
        raise FastPathUnsupported("master playlist")
    if "#EXT-X-ENDLIST" not in playlist_text:
        raise FastPathUnsupported("live playlist")
    files: dict[str, Path] = {}
    jobs: list[tuple[str, Path, str | None]] = []

    def local_for(uri: str) -> str:
        absolute = urllib.parse.urljoin(playlist_url, uri.strip())
        if absolute not in files:
            ext = Path(urllib.parse.urlparse(absolute).path).suffix.lower()
            ext = ext if re.fullmatch(r"\.[a-z0-9]{1,5}", ext or "") else ".bin"
            path = folder / f"r{len(files):06d}{ext}"
            files[absolute] = path
            jobs.append((absolute, path, None))
        return files[absolute].name

    out_lines = []
    for raw in playlist_text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-KEY") or line.startswith("#EXT-X-SESSION-KEY"):
            method = re.search(r"METHOD=([A-Z0-9-]+)", line)
            method = method.group(1) if method else "NONE"
            if method not in ("NONE", "AES-128"):
                raise FastPathUnsupported(f"key method {method}")
            match = URI_ATTR.search(line)
            if match and method == "AES-128":
                uri = match.group(1)
                if not re.match(r"^(https?:|/|[^:]+$)", uri):
                    raise FastPathUnsupported("non-http key")
                line = line.replace(match.group(0), f'URI="{local_for(uri)}"')
            out_lines.append(line)
        elif line.startswith("#EXT-X-MAP"):
            match = URI_ATTR.search(line)
            if match:
                line = line.replace(match.group(0), f'URI="{local_for(match.group(1))}"')
            out_lines.append(line)
        elif line.startswith("#"):
            out_lines.append(line)
        else:
            out_lines.append(local_for(line))
    if not jobs:
        raise FastPathUnsupported("no segments")
    local = folder / "local.m3u8"
    local.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
    return local, jobs


SEGMENT_TAGS = ("#EXTINF", "#EXT-X-BYTERANGE", "#EXT-X-PROGRAM-DATE-TIME")


def drop_segments(playlist: Path, names: set[str]) -> list[tuple[float, float]]:
    """Visubly: removes the media segments stored in the local files `names` from a playlist made by
    localize_playlist (with their own #EXTINF / #EXT-X-BYTERANGE lines; tags that apply onward such
    as discontinuities stay). The rest keeps its timestamps, so the video has a gap there.
    Returns (start, duration) in seconds of each removed segment. A missing key or init map can't
    be dropped: ValueError."""
    out: list[str] = []
    held: list[tuple[str, bool]] = []  # lines before the next URI: (line, belongs to that segment)
    removed: list[tuple[float, float]] = []
    position = 0.0
    for line in playlist.read_text(encoding="utf-8").splitlines():
        if line.startswith(("#EXT-X-KEY", "#EXT-X-SESSION-KEY", "#EXT-X-MAP")):
            match = URI_ATTR.search(line)
            if match and match.group(1) in names:
                raise ValueError(f"{match.group(1)} is a key or an init map")
        if line.startswith("#") or not line:
            held.append((line, line.startswith(SEGMENT_TAGS)))
            continue
        duration = 0.0
        for tag, _ in held:
            if tag.startswith("#EXTINF:"):
                with contextlib.suppress(ValueError):
                    duration = float(tag[8:].split(",", 1)[0])
        if line in names:
            removed.append((position, duration))
            out.extend(tag for tag, own in held if not own)
        else:
            out.extend(tag for tag, _ in held)
            out.append(line)
        held = []
        position += duration
    out.extend(tag for tag, _ in held)
    playlist.write_text("\n".join(out) + "\n", encoding="utf-8")
    return removed


# ---------- direct files: multi-range ----------

def probe_ranges(url: str, header_lines: list[str]) -> tuple[int, bool]:
    """(size in bytes, supports ranges) using a 1-byte range request."""
    curl = find_curl()
    if not curl:
        return 0, False
    # --max-filesize: a server that ignores the range answers 200 with the whole file; curl then
    # stops right after the headers instead of downloading until --max-time.
    command = [curl, "-L", "--silent", "--show-error", "--connect-timeout", str(CONNECT_TIMEOUT), "--max-time", "20",
               "--max-filesize", "65536", "-r", "0-0", "-o", os.devnull, "-D", "-", url]
    for header in header_lines:
        command.extend(["-H", header])
    try:
        out = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, creationflags=NO_WINDOW).stdout
    except (OSError, subprocess.TimeoutExpired):
        return 0, False
    # Only the last response block counts (redirects come first).
    block = out.strip().split("\r\n\r\n")[-1] if "\r\n\r\n" in out.strip() else out
    status = re.search(r"^HTTP/\S+\s+(\d{3})", block, re.M)
    total = re.search(r"^content-range:\s*bytes\s+\d+-\d+/(\d+)", block, re.M | re.I)
    if status and status.group(1) == "206" and total:
        return int(total.group(1)), True
    length = re.search(r"^content-length:\s*(\d+)", block, re.M | re.I)
    return (int(length.group(1)) if length else 0), False


def download_ranges(
    url: str,
    header_lines: list[str],
    size: int,
    output: Path,
    parts: int,
    *,
    work_dir: Path,
    on_progress: Callable[[int, int, float], None] | None = None,
    fetch_one: Callable[[str, str | None], bytes] | None = None,
    on_retry: Callable[[int, int, int], None] | None = None,
    ledger: Path | None = None,
    on_join: Callable[[], None] | None = None,
) -> None:
    """Splits [0, size) into ranges of at most RANGE_CHUNK, downloads them `parts` at a time, joins them into output.
    Visubly: fixed-size chunks (not `parts` equal slices) so a paused or stopped run keeps every finished chunk in
    the ledger; with 16 slices of a 4 GB file every slice was still half done when the user paused."""
    parts = max(1, min(parts, 16, size // (4 * 1024 * 1024) or 1))
    step = range_chunk(size)
    jobs = []
    for i, start in enumerate(range(0, size, step)):
        end = min(size, start + step) - 1
        jobs.append((url, work_dir / f"part{i:05d}.bin", f"{start}-{end}"))
    download_all(jobs, header_lines, parts, work_dir=work_dir, on_progress=on_progress,
                 fetch_one=fetch_one, on_retry=on_retry, ledger=ledger)
    got = sum(path.stat().st_size for _, path, _ in jobs)
    if got != size:
        raise RuntimeError(f"downloaded {got} of {size} bytes")
    if on_join:
        on_join()  # Visubly: the app stops offering Tạm dừng while the chunks become the file
    tmp = output.with_name(output.name + ".part")
    with tmp.open("wb") as joined:
        for _, path, _ in jobs:
            with path.open("rb") as piece:
                shutil.copyfileobj(piece, joined, 4 * 1024 * 1024)
            path.unlink()
    os.replace(tmp, output)
