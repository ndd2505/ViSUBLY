#!/usr/bin/env python3
"""JSON-lines runner for app/UI integrations around hls2mp4."""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import datetime as _dt
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
from typing import Any

import fastdl
import hls2mp4 as core


DEFAULT_TARGET_QUALITY = "1920x1080"


class EventEmitter:
    def __init__(self, event_log_file: str | None = None) -> None:
        self._handle = None
        if event_log_file:
            path = Path(event_log_file)
            path.parent.mkdir(parents=True, exist_ok=True)
            self._handle = path.open("a", encoding="utf-8", errors="replace")

    def emit(self, event: str, **payload: Any) -> None:
        record = {
            "event": event,
            "time": _dt.datetime.now(_dt.timezone.utc).isoformat(),
            **payload,
        }
        line = json.dumps(record, ensure_ascii=True, default=str)
        print(line, flush=True)
        if self._handle:
            self._handle.write(line + "\n")
            self._handle.flush()

    def close(self) -> None:
        if self._handle:
            self._handle.close()
            self._handle = None


@contextlib.contextmanager
def capture_core_logs(emitter: EventEmitter, phase: str):
    buffer = io.StringIO()
    try:
        with contextlib.redirect_stdout(buffer):
            yield
    finally:
        for line in buffer.getvalue().splitlines():
            message = line.strip()
            if message:
                emitter.emit("log", phase=phase, message=message)


def seconds_or_none(value: float | None) -> float | None:
    if value is None:
        return None
    return round(max(0.0, value), 3)


def first_word(value: str) -> str:
    stripped = value.lstrip()
    return stripped.split(maxsplit=1)[0].lower() if stripped else ""


def normalize_curl_command(value: str) -> str:
    stripped = value.lstrip()
    leading = value[: len(value) - len(stripped)]
    word = first_word(value)
    if word == "curl.exe":
        return leading + "curl" + stripped[len(word) :]
    return value


def read_source(args: argparse.Namespace) -> str:
    selected = sum(bool(value) for value in [args.source_file, args.source_stdin, args.source])
    if selected > 1:
        raise ValueError("Use only one source input: positional source, --source-file, or --source-stdin.")
    if args.source_file:
        return Path(args.source_file).read_text(encoding="utf-8-sig", errors="replace").strip()
    if args.source_stdin:
        # Read raw bytes so non-ASCII text (titles, cookies) survives any console code page.
        return sys.stdin.buffer.read().decode("utf-8-sig", errors="replace").strip()
    return " ".join(args.source).strip()


def load_item_file(path: str) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Item file must contain a JSON object.")
    return normalize_item(data)


def normalize_item(item: dict[str, Any]) -> dict[str, Any]:
    url = str(item.get("url") or "").strip()
    selected_url = str(item.get("selected_url") or item.get("selectedUrl") or url).strip()
    output = str(item.get("output") or "").strip()
    if not url:
        raise ValueError("Prepared item is missing url.")
    if not output:
        raise ValueError("Prepared item is missing output.")
    return {
        "id": str(item.get("id") or item.get("name") or Path(output).stem),
        "name": str(item.get("name") or Path(output).stem),
        "link_type": str(item.get("link_type") or item.get("type") or "m3u8"),
        "url": url,
        "headers": [str(header) for header in item.get("headers", [])],
        "selected_url": selected_url,
        "selected_quality": item.get("selected_quality") or item.get("selectedQuality"),
        "output": output,
        "workers": core.normalize_workers(int(item.get("workers") or core.DEFAULT_WORKERS)),
        "overwrite": bool(item.get("overwrite", False)),
        "variants": item.get("variants", []),
        "quality_status": item.get("quality_status"),
        "use_local_fallback": bool(item.get("use_local_fallback", False)),
        "segment_count": int(item.get("segment_count") or 0),
        "estimated_duration": item.get("estimated_duration"),
        "kind": item.get("kind"),
        "duration_sec": item.get("duration_sec"),
        "is_live": item.get("is_live"),
        "renditions": item.get("renditions", []),
    }


def parse_source_to_item(args: argparse.Namespace, emitter: EventEmitter) -> dict[str, Any]:
    raw_source = read_source(args)
    if not raw_source:
        raise ValueError("No URL or curl command provided.")

    curl_headers: list[str] = []
    input_kind = "url"
    source = raw_source.strip().strip('"')
    if first_word(source) in {"curl", "curl.exe"}:
        input_kind = "curl"
        source = normalize_curl_command(source)
        url, curl_headers = core.parse_curl(source)
        user_agent = None
    else:
        url = source
        user_agent = args.user_agent if args.user_agent else None

    if not url:
        raise ValueError("Could not find URL.")
    if url.startswith("blob:"):
        raise ValueError("Blob URLs cannot be downloaded. Use the real m3u8/mp4 URL from DevTools Network.")

    header_lines = core.ensure_browser_like_headers(
        core.build_header_lines(args.referer, user_agent, curl_headers + list(args.header or []))
    )
    selected_url = args.selected_url or url
    selected_quality = args.selected_quality
    variants: list[dict[str, Any]] = []
    renditions: list[str] = []
    quality_status = "provided" if args.selected_url else "not_checked"
    kind = {"m3u8": "media", "mp4": "mp4", "dash": "dash"}.get(args.type, str(args.type))
    duration_sec: float | None = None
    is_live: bool | None = None

    if args.type == "m3u8" and not args.selected_url:
        playlist_text = ""
        try:
            with capture_core_logs(emitter, "quality"):
                playlist_text = core.fetch_text(url, header_lines)
                variants = [dict(item) for item in core.parse_hls_variants(url, playlist_text)]
        except Exception as exc:
            emitter.emit("warning", phase="quality", message=f"Could not check HLS variants: {exc}")
            variants = []

        if variants:
            kind = "master"
            renditions = parse_hls_rendition_urls(url, playlist_text)
            selected, quality_status = select_variant(variants, args.target_quality)
            selected_url = str(selected["url"])
            selected_quality = str(selected.get("resolution") or "")
            # Duration/live state come from ONE media playlist (text only, never segments).
            richest = max(variants, key=lambda item: int(item.get("bandwidth") or 0))
            try:
                with capture_core_logs(emitter, "quality"):
                    duration_sec, is_live = hls_playlist_timing(core.fetch_text(str(richest["url"]), header_lines))
            except Exception as exc:
                emitter.emit("warning", phase="quality", message=f"Could not read the HLS media playlist: {exc}")
        else:
            quality_status = "no_variants"
            if playlist_text:
                duration_sec, is_live = hls_playlist_timing(playlist_text)
    elif args.type == "dash":
        try:
            with capture_core_logs(emitter, "quality"):
                duration_sec, is_live = dash_manifest_timing(core.fetch_text(url, header_lines))
        except Exception as exc:
            emitter.emit("warning", phase="quality", message=f"Could not read the DASH manifest: {exc}")

    output = Path(args.output) if args.output else core.output_path(selected_url, args.name)
    return {
        "id": args.item_id or Path(output).stem,
        "name": Path(output).stem,
        "input_kind": input_kind,
        "link_type": args.type,
        "url": url,
        "headers": header_lines,
        "selected_url": selected_url,
        "selected_quality": selected_quality,
        "output": str(output),
        "workers": core.normalize_workers(args.workers),
        "overwrite": bool(args.overwrite),
        "variants": variants,
        "quality_status": quality_status,
        "use_local_fallback": False,
        "segment_count": 0,
        "estimated_duration": None,
        "kind": kind,
        "duration_sec": seconds_or_none(duration_sec),
        "is_live": is_live,
        "renditions": renditions,
    }


def hls_playlist_timing(playlist_text: str) -> tuple[float | None, bool | None]:
    """(sum of #EXTINF, is_live) for a media playlist; (None, None) if it is not one."""
    if "#EXTM3U" not in playlist_text[:1024] and "#EXTINF" not in playlist_text:
        return None, None
    total = 0.0
    has_endlist = False
    is_vod = False
    for raw_line in playlist_text.splitlines():
        line = raw_line.strip()
        if line.startswith("#EXTINF:"):
            try:
                total += float(line.split(":", 1)[1].split(",", 1)[0])
            except ValueError:
                pass
        elif line.startswith("#EXT-X-ENDLIST"):
            has_endlist = True
        elif line.upper().startswith("#EXT-X-PLAYLIST-TYPE:VOD"):
            is_vod = True
    return (total or None), not (has_endlist or is_vod)


def parse_hls_rendition_urls(master_url: str, playlist_text: str) -> list[str]:
    """Absolute URIs of #EXT-X-MEDIA renditions (alternate audio/subtitle playlists)."""
    urls: list[str] = []
    for raw_line in playlist_text.splitlines():
        line = raw_line.strip()
        if not line.startswith("#EXT-X-MEDIA:"):
            continue
        uri = core.parse_stream_inf(line.split(":", 1)[1]).get("URI")
        if uri:
            urls.append(urllib.parse.urljoin(master_url, uri))
    return urls


def parse_iso8601_duration(value: str) -> float | None:
    match = re.fullmatch(
        r"P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?",
        value.strip(),
    )
    if not match or not any(match.groups()):
        return None
    days, hours, minutes, seconds = (float(part or 0) for part in match.groups())
    return days * 86400 + hours * 3600 + minutes * 60 + seconds


def dash_manifest_timing(manifest_text: str) -> tuple[float | None, bool | None]:
    head = manifest_text[:4096]
    if "<MPD" not in head:
        return None, None
    is_live = bool(re.search(r'<MPD[^>]*\btype\s*=\s*"dynamic"', head, re.S))
    match = re.search(r'mediaPresentationDuration\s*=\s*"([^"]+)"', head)
    duration = parse_iso8601_duration(match.group(1)) if match else None
    return duration, is_live


def select_variant(variants: list[dict[str, Any]], target_quality: str | None) -> tuple[dict[str, Any], str]:
    if target_quality:
        for variant in variants:
            if str(variant.get("resolution")) == target_quality:
                return variant, "target"
    return variants[0], "highest"


def public_item(item: dict[str, Any]) -> dict[str, Any]:
    copy = dict(item)
    copy["headers"] = list(item.get("headers", []))
    copy["output"] = str(item.get("output") or "")
    copy["selected_url"] = str(item.get("selected_url") or "")
    copy["url"] = str(item.get("url") or "")
    return copy


def prepare_item(
    args: argparse.Namespace,
    emitter: EventEmitter,
    *,
    include_preflight: bool,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool, float | None, str | None]:
    if args.item_file:
        item = load_item_file(args.item_file)
    else:
        item = parse_source_to_item(args, emitter)

    segments: list[dict[str, Any]] = []
    use_local_fallback = False
    duration: float | None = None
    ffmpeg: str | None = None

    if include_preflight and not args.no_preflight:
        emitter.emit("phase", phase="preflight", status="started", item_id=item["id"])
        ffmpeg = core.find_ffmpeg(args.ffmpeg)
        ffprobe = core.find_ffprobe(ffmpeg)
        if item["link_type"] == "m3u8":
            with capture_core_logs(emitter, "preflight"):
                segments, use_local_fallback = core.inspect_hls_playlist(
                    str(item["selected_url"]),
                    list(item["headers"]),
                )
            item["segment_count"] = len(segments)
            item["use_local_fallback"] = use_local_fallback

        segment_duration = sum(float(segment.get("duration") or 0.0) for segment in segments) or None
        if use_local_fallback and segments:
            duration = segment_duration
        else:
            duration = core.probe_duration(ffprobe, str(item["selected_url"]), list(item["headers"]))
            # Visubly copy: no ffprobe bundled; fall back to the playlist length for progress.
            if not duration:
                duration = segment_duration

        item["estimated_duration"] = duration
        emitter.emit(
            "phase",
            phase="preflight",
            status="completed",
            item_id=item["id"],
            segment_count=item["segment_count"],
            use_local_fallback=use_local_fallback,
            estimated_duration=seconds_or_none(duration),
        )

    return item, segments, use_local_fallback, duration, ffmpeg


def run_ffmpeg_with_progress_events(
    command: list[str],
    duration: float | None,
    emitter: EventEmitter,
    *,
    phase: str,
    item_id: str,
) -> tuple[int, list[str]]:
    started = time.time()
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        creationflags=core.NO_WINDOW_FLAGS,
    )
    emitter.emit("phase", phase=phase, status="started", item_id=item_id, pid=process.pid)

    speed = ""
    last_emit = 0.0
    last_error_lines: list[str] = []

    assert process.stdout is not None
    for raw_line in process.stdout:
        line = raw_line.strip()
        if not line:
            continue
        if "=" not in line:
            if len(last_error_lines) < 20:
                last_error_lines.append(line)
            continue
        key, value = line.split("=", 1)
        if key == "speed":
            speed = value
            continue
        if key != "out_time_ms":
            continue
        try:
            done_seconds = int(value) / 1_000_000
        except ValueError:
            continue
        elapsed = time.time() - started
        percent = None
        eta = None
        if duration:
            percent = min(100.0, (done_seconds / duration) * 100)
            eta = (elapsed / percent * (100 - percent)) if percent > 0 else None
        now = time.time()
        if now - last_emit >= 0.25:
            emitter.emit(
                "progress",
                phase=phase,
                item_id=item_id,
                percent=round(percent, 2) if percent is not None else None,
                elapsed=seconds_or_none(elapsed),
                eta=seconds_or_none(eta),
                speed=speed or None,
                done_seconds=seconds_or_none(done_seconds),
                duration=seconds_or_none(duration),
            )
            last_emit = now

    return_code = process.wait()
    elapsed = time.time() - started
    emitter.emit(
        "progress",
        phase=phase,
        item_id=item_id,
        percent=100.0 if return_code == 0 else None,
        elapsed=seconds_or_none(elapsed),
        eta=0.0 if return_code == 0 else None,
        speed=speed or None,
        duration=seconds_or_none(duration),
    )
    emitter.emit("phase", phase=phase, status="completed" if return_code == 0 else "failed", item_id=item_id)
    if return_code != 0 and last_error_lines:
        emitter.emit("ffmpeg_output", phase=phase, item_id=item_id, lines=last_error_lines[-8:])
    return return_code, last_error_lines


def run_ffmpeg_with_retry_events(
    command: list[str],
    duration: float | None,
    emitter: EventEmitter,
    *,
    phase: str,
    item_id: str,
) -> int:
    # Visubly copy: older ffmpeg builds (e.g. the bundled 4.x) reject several newer HLS options one at a time,
    # so keep stripping whichever option ffmpeg complains about until it runs or nothing is left to strip.
    current = list(command)
    removable = ["-extension_picky", "-allowed_segment_extensions"]
    while True:
        completed, errors = run_ffmpeg_with_progress_events(current, duration, emitter, phase=phase, item_id=item_id)
        if completed == 0:
            return completed

        error_text = "\n".join(errors).lower()
        option = next(
            (
                opt
                for opt in removable
                if opt in current
                and (
                    f"unrecognized option '{opt[1:]}'" in error_text
                    or f"option {opt[1:]} not found" in error_text
                    or f"unknown option '{opt[1:]}'" in error_text
                )
            ),
            None,
        )
        if option is None:
            return completed
        emitter.emit("warning", phase=phase, item_id=item_id, message=f"Retrying without {option}.")
        current = core.remove_option_pair(current, option)


# Visubly (14/12): no "-bsf:a aac_adtstoasc" in the copy commands. FFmpeg's MP4 muxer adds it by itself for ADTS AAC
# (MPEG-TS, HLS), and forcing it stops the whole copy for any other sound: a direct MP4 with MP3 sound failed at once
# ("Codec 'mp3' is not supported by the bitstream filter") and the app called the link unreadable.
def build_direct_ffmpeg_command(item: dict[str, Any], ffmpeg: str, output: Path) -> list[str]:
    headers = core.headers_for_ffmpeg(list(item["headers"]))
    command = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-progress",
        "pipe:1",
        "-nostats",
        "-y" if item["overwrite"] else "-n",
        "-protocol_whitelist",
        "file,http,https,tcp,tls,crypto",
    ]
    if headers:
        command.extend(["-headers", headers])
    # Visubly copy: these are HLS-demuxer options; ffmpeg rejects them ("Option ... not found") for mp4/DASH inputs.
    if str(item.get("link_type") or "m3u8") == "m3u8":
        command.extend(
            [
                "-allowed_extensions",
                "ALL",
                "-allowed_segment_extensions",
                "ALL",
                "-extension_picky",
                "0",
            ]
        )
    command.extend(
        [
            "-i",
            str(item["selected_url"]),
            "-c",
            "copy",
            str(output),
        ]
    )
    return command


def run_local_segment_fallback_events(
    segments: list[dict[str, Any]],
    item: dict[str, Any],
    ffmpeg: str,
    duration: float | None,
    emitter: EventEmitter,
) -> int:
    if not segments:
        emitter.emit("error", phase="download_segments", item_id=item["id"], message="No media segments detected.")
        return 1

    output = Path(str(item["output"]))
    output.parent.mkdir(parents=True, exist_ok=True)
    workers = core.normalize_workers(int(item["workers"]))
    temp_root = output.parent / ".extracting_video_tmp"
    temp_root.mkdir(parents=True, exist_ok=True)
    temp_dir = item_work_dir(temp_root, "hls_", item)
    combined_ts = temp_dir / "combined.ts"

    emitter.emit(
        "phase",
        phase="download_segments",
        status="started",
        item_id=item["id"],
        total_segments=len(segments),
        workers=workers,
    )
    started = time.time()
    missing: set[int] = set()
    gaps: list[tuple[float, float]] = []
    downloaded = False
    try:
        segment_paths = [temp_dir / f"segment_{index:06d}.ts" for index in range(len(segments))]
        header_lines = list(item["headers"])

        if fastdl.find_curl():
            # Visubly: one curl --parallel (connections reused) instead of a curl process per segment.
            jobs = [(str(segment["url"]), segment_paths[index], None) for index, segment in enumerate(segments)]
            reuse_work_dir(temp_dir, jobs)
            try:
                fastdl.download_all(
                    jobs, header_lines, workers, work_dir=temp_dir,
                    fetch_one=strict_fetch(header_lines),
                    on_progress=segment_progress(emitter, item, started, pieces=segment_paths),
                    on_retry=retry_notice(emitter, item),
                    ledger=temp_dir / LEDGER_NAME,
                )
            except fastdl.MissingPieces as exc:
                missing = set(exc.missing)
            # Unwrap every segment (TS hidden after a PNG) and make sure there is video in it.
            bad = recheck_segments(jobs, [i for i in range(len(jobs)) if i not in missing], header_lines, temp_dir,
                                   emitter, item, expect_ts=True, unwrap=True)
            missing |= set(bad)
            if missing:
                check_missing(sorted(missing), len(segments))
                starts, position = {}, 0.0
                for index, segment in enumerate(segments):
                    starts[index] = position
                    position += float(segment.get("duration") or 0.0)
                gaps = [(starts[i], float(segments[i].get("duration") or 0.0)) for i in sorted(missing)]
                report_missing(emitter, item, gaps, len(segments), bad=len(bad))
        else:
            def download_segment(index: int, segment: dict[str, Any]) -> int:
                data = core.fetch_bytes_with_retry(
                    str(segment["url"]),
                    header_lines,
                    label=f"segment {index + 1}/{len(segments)}",
                )
                segment_paths[index].write_bytes(core.strip_segment_wrapper(data))
                return index

            completed_segments = 0
            report = segment_progress(emitter, item, started)
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
                future_map = {
                    executor.submit(download_segment, index, segment): index
                    for index, segment in enumerate(segments)
                }
                for future in concurrent.futures.as_completed(future_map):
                    try:
                        future.result()
                    except Exception as exc:
                        failed_index = future_map[future]
                        for pending in future_map:
                            pending.cancel()
                        raise RuntimeError(f"segment {failed_index + 1}/{len(segments)} failed: {exc}") from exc
                    completed_segments += 1
                    report(completed_segments, len(segments), 0.0)

        downloaded = True
        emitter.emit("phase", phase="combine_segments", status="started", item_id=item["id"])
        with combined_ts.open("wb") as combined:
            for index, path in enumerate(segment_paths):
                if index not in missing:  # a gone segment leaves a gap; the rest keeps its timestamps
                    combined.write(path.read_bytes())
        emitter.emit("phase", phase="combine_segments", status="completed", item_id=item["id"])

        command = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-progress",
            "pipe:1",
            "-nostats",
            "-y" if item["overwrite"] else "-n",
            *gap_input_options(gaps),
            "-i",
            str(combined_ts),
            "-c",
            "copy",
            str(output),
        ]
        return run_ffmpeg_with_retry_events(
            command,
            duration,
            emitter,
            phase="mux_ts_to_mp4",
            item_id=str(item["id"]),
        )
    except Exception as exc:
        emitter.emit("error", phase="download_segments", item_id=item["id"], message=str(exc))
        return 1
    finally:
        # Visubly: a run that failed while downloading keeps its parts, Thử lại continues from them; so
        # does one saved with over 5 minutes missing, until the app hears "Vẫn lưu" (keep_for_review).
        if downloaded and item.get("_keep_parts"):
            keep_for_review(temp_dir, emitter, item, drop=(combined_ts,))
        elif downloaded or not keep_parts_for_retry(temp_dir, emitter, item):
            try:
                shutil.rmtree(temp_dir)
            except OSError as exc:
                emitter.emit("warning", phase="cleanup", item_id=item["id"], message=f"Temporary files kept at {temp_dir}: {exc}")
            # Visubly copy: drop the shared temp root too once no other download is using it (rmdir only removes empty dirs).
            with contextlib.suppress(OSError):
                temp_root.rmdir()


LEDGER_NAME = "done.list"


def item_work_dir(temp_root: Path, prefix: str, item: dict[str, Any]) -> Path:
    """Visubly: the temp folder of a download is named by its id, so a run that was stopped (app closed,
    drive full, the folder moved to another drive) finds the pieces it already has (fastdl ledger)."""
    tag = re.sub(r"[^0-9A-Za-z-]", "", str(item.get("id") or ""))[:64]
    if not tag:
        return Path(tempfile.mkdtemp(prefix=prefix, dir=str(temp_root)))
    folder = temp_root / f"{prefix}{tag}"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def keep_parts_for_retry(temp_dir: Path, emitter: EventEmitter, item: dict[str, Any]) -> bool:
    """Visubly: after a failed download the parts stay (with their ledger) so Thử lại continues
    instead of fetching gigabytes again. Without a ledger there is nothing worth keeping."""
    try:
        if not (temp_dir / LEDGER_NAME).stat().st_size:
            return False
    except OSError:
        return False
    emitter.emit("log", phase="cleanup", item_id=item["id"], message="Downloaded parts kept: the next try continues from them.")
    return True


def reuse_work_dir(temp_dir: Path, jobs: list[tuple[str, Path, str | None]], keep: tuple[str, ...] = ()) -> None:
    """Visubly: parts kept from an earlier run (stopped or failed) are reused only when they come
    from the same playlist / file; otherwise the folder starts empty (files named in keep, such as
    the playlist just written, stay). Query strings are left out of the signature: signed CDN links
    change on every fetch."""
    signature = hashlib.sha1(
        "\n".join(f"{urllib.parse.urlsplit(url).path}|{rng or ''}" for url, _, rng in jobs).encode("utf-8")
    ).hexdigest()
    marker = temp_dir / "jobs.sig"
    try:
        previous = marker.read_text(encoding="utf-8").strip()
    except OSError:
        previous = None  # new folder, or parts from a version that wrote no signature
    if previous is not None and previous != signature:
        for child in temp_dir.iterdir():
            if child.name in keep:
                continue
            if child.is_dir():
                shutil.rmtree(child, ignore_errors=True)
            else:
                with contextlib.suppress(OSError):
                    child.unlink()
    marker.write_text(signature, encoding="utf-8")


# Visubly: segments deleted from the server (404 on every try) or that came back without video
# don't sink a whole download: the video is saved without them (a gap of their length, timestamps
# unchanged, so the picture freezes and the sound is silent there) and the item says what is
# missing. How much is too much is the user's call (14/12): under 2 minutes a note, 2 to 5 minutes
# a yellow warning, over 5 minutes the app asks ("Vẫn lưu" by default) and the parts stay until it
# has its answer (REVIEW_SECONDS). Only a video that would be mostly holes fails here.
MISSING_MAX_SHARE = 0.5
REVIEW_SECONDS = 300


class SourceIncomplete(Exception):
    """Most segments are gone from the server, or a key / init map is: no usable video."""


def check_missing(missing: list[int], total: int) -> None:
    count = len(missing)
    if count > total * MISSING_MAX_SHARE:
        raise SourceIncomplete(
            f"Source incomplete: {count} of {total} segments are gone from the server or hold no video, "
            "more than half of the video."
        )


def recheck_segments(
    jobs: list[tuple[str, Path, str | None]],
    check: list[int],
    header_lines: list[str],
    temp_dir: Path,
    emitter: EventEmitter,
    item: dict[str, Any],
    *,
    expect_ts: bool,
    unwrap: bool,
) -> dict[int, str]:
    """Visubly: the segments in check must hold video (fastdl.bad_segment; unwrap: the TS hidden
    after a PNG is cut out first). A bad one is fetched once more, with two connections (a busy CDN
    answering with something else); returns {job index: reason} for those still bad. They are taken
    off the ledger, so Thử lại asks the server again."""

    def problem(index: int) -> str | None:
        path = jobs[index][1]
        try:
            data = path.read_bytes()
        except OSError:
            return "not saved"
        if unwrap:
            unwrapped = core.strip_segment_wrapper(data)
            if unwrapped != data:
                path.write_bytes(unwrapped)
                data = unwrapped
        return fastdl.bad_segment(data, expect_ts)

    bad = {}
    for index in check:
        reason = problem(index)
        if reason:
            bad[index] = reason
    if not bad:
        return {}
    reasons = ", ".join(sorted(set(bad.values())))
    emitter.emit("warning", phase="download_segments", item_id=item["id"],
                 message=f"{len(bad)}/{len(check)} segments came back without video ({reasons}); fetching them once more.")
    ledger = temp_dir / LEDGER_NAME
    again = [jobs[i] for i in sorted(bad)]
    fastdl.forget_pieces(ledger, again)
    try:
        fastdl.download_all(again, header_lines, 2, work_dir=temp_dir, fetch_one=strict_fetch(header_lines), ledger=ledger)
    except fastdl.MissingPieces:
        pass  # gone now: still bad below
    except Exception as exc:  # network trouble: what did not come back stays bad
        emitter.emit("warning", phase="download_segments", item_id=item["id"], message=f"Fetching them again failed: {exc}.")
    still = {}
    for index in sorted(bad):
        reason = problem(index)
        if reason:
            still[index] = reason
    if still:
        fastdl.forget_pieces(ledger, [jobs[i] for i in still])
    emitter.emit("log", phase="download_segments", item_id=item["id"],
                 message=f"Fetched again: {len(bad) - len(still)} fine now, {len(still)} still without video.")
    return still


def keep_for_review(temp_dir: Path, emitter: EventEmitter, item: dict[str, Any], drop: tuple[Path, ...] = ()) -> None:
    """Visubly: saved with over REVIEW_SECONDS missing. The parts stay until the app hears "Vẫn lưu"
    (it removes them) or "Xoá" (Thử lại then fetches only what is missing). Files in drop (the joined
    copy) go now."""
    for path in drop:
        with contextlib.suppress(OSError):
            path.unlink()
    emitter.emit("log", phase="cleanup", item_id=item["id"], message="Downloaded parts kept until the missing parts are reviewed.")


def clock(seconds: float) -> str:
    whole = int(seconds)
    return f"{whole // 3600}:{whole // 60 % 60:02d}:{whole % 60:02d}"


def report_missing(emitter: EventEmitter, item: dict[str, Any], gaps: list[tuple[float, float]], total: int, *, bad: int = 0) -> None:
    """gaps: (start, duration) in seconds of each segment left out; bad of them came back without
    video (the rest: 404 on every try). Over REVIEW_SECONDS the parts are kept (keep_for_review)."""
    seconds = sum(duration for _, duration in gaps)
    starts = [start for start, _ in gaps]
    review = seconds > REVIEW_SECONDS
    if review:
        item["_keep_parts"] = True
    emitter.emit(
        "missing_segments",
        item_id=item["id"],
        count=len(gaps),
        bad=bad,
        total=total,
        seconds=round(seconds, 1),
        at=[round(start, 1) for start in starts[:50]],
        kept_parts=review,
    )
    where = ", ".join(clock(start) for start in starts[:12]) + (", …" if len(starts) > 12 else "")
    why = f"{len(gaps) - bad} gone from the server (HTTP 404), {bad} without video" if bad else "gone from the server (HTTP 404 on every try)"
    emitter.emit(
        "warning",
        phase="download_segments",
        item_id=item["id"],
        message=f"{len(gaps)}/{total} segments missing ({why}); saved without them, {round(seconds)} s missing at {where}.",
    )


def gap_input_options(gaps: list[tuple[float, float]]) -> list[str]:
    """ffmpeg input options for a stream with segments left out. ffmpeg treats a timestamp jump over
    dts_delta_threshold (10 s) in MPEG-TS / HLS as a discontinuity and pulls what follows forward;
    gaps of ~10 s segments sit right at that line, so some became jump cuts and some still frames.
    Raising the threshold just above the longest gap keeps the original timeline everywhere
    (subtitle files made for the full video stay in sync)."""
    if not gaps:
        return []
    longest = run = 0.0
    end = None
    for start, duration in sorted(gaps):
        run = run + duration if end is not None and abs(start - end) < 0.5 else duration
        end = start + duration
        longest = max(longest, run)
    return ["-dts_delta_threshold", str(int(longest) + 10)]


def strict_fetch(header_lines: list[str]):
    """Last-resort fetch for the parallel paths: urllib raises on HTTP 4xx/5xx (the curl call in
    core.fetch_bytes has no --fail and would save an error page as if it were the segment).
    The error carries .http_status, so fastdl can tell a segment deleted on the server (404/410)."""

    def fetch(url: str, rng: str | None) -> bytes:
        lines = list(header_lines) + ([f"Range: bytes={rng}"] if rng else [])
        last: Exception | None = None
        for attempt in range(3):
            try:
                return core.fetch_bytes_with_urllib(url, lines)
            except Exception as exc:  # reported below
                last = exc
                if getattr(exc, "code", None) in (404, 410) and attempt >= 1:
                    break  # asked twice (after three curl passes): it is gone, a third try won't help
                time.sleep(1.0 * (attempt + 1))
        error = RuntimeError(f"download failed: {last}")
        error.http_status = getattr(last, "code", None)  # type: ignore[attr-defined]
        raise error

    return fetch


def retry_notice(emitter: EventEmitter, item: dict[str, Any]):
    def notice(failed: int, total: int, connections: int, gone: int = 0) -> None:
        if gone and gone == failed:
            message = f"{failed}/{total} parts not found on the server (HTTP 404); trying again with {connections} connection(s)."
        else:
            message = f"{failed}/{total} parts failed (server may limit connections); retrying with {connections} connection(s)."
        emitter.emit("warning", phase="download_segments", item_id=item["id"], message=message)

    return notice


WORK_PREFIXES = ("hls_", "hlsfast_", "mp4fast_")


def drop_work_dirs(item: dict[str, Any]) -> None:
    """Visubly: once the video is saved, parts another path kept (a failed parallel attempt before
    the ffmpeg fallback succeeded) are not needed any more."""
    temp_root = Path(str(item["output"])).parent / ".extracting_video_tmp"
    tag = re.sub(r"[^0-9A-Za-z-]", "", str(item.get("id") or ""))[:64]
    if not tag:
        return
    for prefix in WORK_PREFIXES:
        shutil.rmtree(temp_root / f"{prefix}{tag}", ignore_errors=True)
    with contextlib.suppress(OSError):
        temp_root.rmdir()


def segment_progress(emitter: EventEmitter, item: dict[str, Any], started: float, *, by_bytes: bool = False,
                     pieces: list[Path] | None = None):
    """Progress callback for parallel downloads: percent, ETA and the real speed (MB/s).
    Visubly: the ETA counts only what this run fetched (a run that continues from kept parts starts with
    most of them done); rate_bps and bytes_done / bytes_total let the app add speeds and show "1,2 / 3,4 GB".
    by_bytes: done/total are bytes. pieces: the segment files, summed every 2 s for an estimate."""
    state: dict[str, Any] = {"last": 0.0, "rate": 0.0, "base": None, "sized": 0.0, "bytes": 0}

    def report(done: int, total: int, rate: float) -> None:
        now = time.time()
        if rate > 0:
            state["rate"] = rate if not state["rate"] else state["rate"] * 0.6 + rate * 0.4
        if state["base"] is None:
            state["base"] = done
        if now - state["last"] < 0.4 and done < total:
            return
        state["last"] = now
        elapsed = now - started
        percent = done / total * 100 if total else 0.0
        fresh = done - state["base"]
        eta = elapsed / fresh * (total - done) if fresh > 0 else None
        extra: dict[str, Any] = {"rate_bps": round(state["rate"])}
        if by_bytes:
            extra.update(bytes_done=done, bytes_total=total)
        elif pieces and (now - state["sized"] >= 2.0 or done >= total):
            state["sized"] = now
            got = 0
            for path in pieces:
                with contextlib.suppress(OSError):
                    got += path.stat().st_size
            state["bytes"] = got
        if not by_bytes and state["bytes"] and done >= max(3, total * 0.02):
            extra.update(bytes_done=state["bytes"], bytes_total=round(state["bytes"] * total / max(1, done)))
        emitter.emit(
            "progress",
            phase="download_segments",
            item_id=item["id"],
            percent=round(percent, 2),
            elapsed=seconds_or_none(elapsed),
            eta=seconds_or_none(eta),
            completed_segments=done,
            total_segments=total,
            # Until a rate is known: "x/y đoạn" for segments, nothing for byte ranges.
            speed=fastdl.human_speed(state["rate"]) or (None if by_bytes else f"{done}/{total} đoạn"),
            **extra,
        )

    return report


def run_local_playlist_events(item: dict[str, Any], ffmpeg: str, duration: float | None, emitter: EventEmitter) -> int:
    """HLS that ffmpeg would fetch one segment at a time (fMP4 init maps, AES-128, discontinuities):
    download everything in parallel, rewrite the playlist to local files, let ffmpeg remux from disk.
    Raises fastdl.FastPathUnsupported for live / DRM / master playlists (caller falls back)."""
    if not fastdl.find_curl():
        raise fastdl.FastPathUnsupported("curl.exe not found")
    output = Path(str(item["output"]))
    header_lines = list(item["headers"])
    playlist_url = str(item["selected_url"])
    text = core.fetch_text(playlist_url, header_lines)
    temp_root = output.parent / ".extracting_video_tmp"
    temp_root.mkdir(parents=True, exist_ok=True)
    temp_dir = item_work_dir(temp_root, "hlsfast_", item)
    downloaded = False
    gaps: list[tuple[float, float]] = []
    gone: list[int] = []
    try:
        local, jobs = fastdl.localize_playlist(playlist_url, text, temp_dir)
        reuse_work_dir(temp_dir, jobs, keep=(local.name,))
        workers = core.normalize_workers(int(item["workers"]))
        emitter.emit("phase", phase="download_segments", status="started", item_id=item["id"], total_segments=len(jobs), workers=workers)
        started = time.time()
        try:
            fastdl.download_all(
                jobs, header_lines, workers, work_dir=temp_dir,
                fetch_one=strict_fetch(header_lines),
                on_progress=segment_progress(emitter, item, started, pieces=[job[1] for job in jobs]),
                on_retry=retry_notice(emitter, item),
                ledger=temp_dir / LEDGER_NAME,
            )
        except fastdl.MissingPieces as exc:
            gone = list(exc.missing)
        # Media segments that came back without video (an error page; no TS in a plain TS playlist).
        names = {line.strip() for line in local.read_text(encoding="utf-8").splitlines() if line.strip() and not line.startswith("#")}
        plain_ts = "METHOD=AES-128" not in text and "#EXT-X-MAP" not in text
        media = [i for i, job in enumerate(jobs) if job[1].name in names and i not in gone]
        bad = recheck_segments(jobs, media, header_lines, temp_dir, emitter, item, expect_ts=plain_ts, unwrap=plain_ts)
        missing = sorted(set(gone) | set(bad))
        if missing:
            check_missing(missing, len(jobs))
            try:
                gaps = fastdl.drop_segments(local, {jobs[i][1].name for i in missing})
            except ValueError as exc:
                raise SourceIncomplete(
                    "Source incomplete: the server no longer has a key or init map the video needs (HTTP 404)."
                ) from exc
            report_missing(emitter, item, gaps, len(jobs), bad=len(bad))
        downloaded = True
        emitter.emit("phase", phase="download_segments", status="completed", item_id=item["id"])
        command = [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
            "-y" if item["overwrite"] else "-n",
            "-allowed_extensions", "ALL", "-allowed_segment_extensions", "ALL", "-extension_picky", "0",
            "-protocol_whitelist", "file,crypto",
            *gap_input_options(gaps),
            "-i", str(local), "-c", "copy", str(output),
        ]
        return run_ffmpeg_with_retry_events(command, duration, emitter, phase="mux_ts_to_mp4", item_id=str(item["id"]))
    finally:
        if downloaded and item.get("_keep_parts"):
            keep_for_review(temp_dir, emitter, item)
        elif downloaded or not keep_parts_for_retry(temp_dir, emitter, item):
            shutil.rmtree(temp_dir, ignore_errors=True)
            with contextlib.suppress(OSError):
                temp_root.rmdir()


MIN_PARALLEL_FILE = 16 * 1024 * 1024


def run_direct_parallel_events(item: dict[str, Any], emitter: EventEmitter) -> int:
    """Direct file (MP4) with HTTP Range support: several connections at once, no remux.
    Raises fastdl.FastPathUnsupported when the server has no ranges or the file is small."""
    if not fastdl.find_curl():
        raise fastdl.FastPathUnsupported("curl.exe not found")
    output = Path(str(item["output"]))
    if output.exists() and not item["overwrite"]:
        raise fastdl.FastPathUnsupported("output exists")
    header_lines = list(item["headers"])
    url = str(item["selected_url"])
    size, ranges = fastdl.probe_ranges(url, header_lines)
    if not ranges or size < MIN_PARALLEL_FILE:
        raise fastdl.FastPathUnsupported("no range support" if not ranges else "small file")
    temp_root = output.parent / ".extracting_video_tmp"
    temp_root.mkdir(parents=True, exist_ok=True)
    temp_dir = item_work_dir(temp_root, "mp4fast_", item)
    downloaded = False
    try:
        # The chunk size is in the signature: parts of an older layout (16 equal slices before 20/12) are dropped.
        reuse_work_dir(temp_dir, [(url, output, f"size={size};chunk={fastdl.range_chunk(size)}")])
        parts = min(16, max(2, core.normalize_workers(int(item["workers"]))))
        emitter.emit("phase", phase="download_segments", status="started", item_id=item["id"], total_segments=parts, workers=parts)
        started = time.time()
        report = segment_progress(emitter, item, started, by_bytes=True)
        total_bytes = size

        def by_bytes(done: int, total: int, rate: float) -> None:
            got = 0
            for path in temp_dir.glob("part*.bin"):
                with contextlib.suppress(OSError):
                    got += path.stat().st_size
            report(min(got, total_bytes), total_bytes, rate)

        fastdl.download_ranges(url, header_lines, size, output, parts, work_dir=temp_dir, on_progress=by_bytes,
                               fetch_one=strict_fetch(header_lines), on_retry=retry_notice(emitter, item),
                               ledger=temp_dir / LEDGER_NAME,
                               on_join=lambda: emitter.emit("phase", phase="combine_segments", status="started", item_id=item["id"]))
        downloaded = True
        emitter.emit("progress", phase="mux_ts_to_mp4", item_id=item["id"], percent=100.0, elapsed=seconds_or_none(time.time() - started), eta=0.0)
        return 0
    finally:
        if downloaded or not keep_parts_for_retry(temp_dir, emitter, item):
            shutil.rmtree(temp_dir, ignore_errors=True)
            with contextlib.suppress(OSError):
                temp_root.rmdir()


def run_download(args: argparse.Namespace, emitter: EventEmitter) -> int:
    item, segments, use_local_fallback, duration, ffmpeg = prepare_item(args, emitter, include_preflight=True)
    output = Path(str(item["output"]))
    output.parent.mkdir(parents=True, exist_ok=True)
    if ffmpeg is None:
        ffmpeg = core.find_ffmpeg(args.ffmpeg)
    emitter.emit("prepared", item=public_item(item))

    result = None
    existed_before = output.exists()
    if use_local_fallback:
        result = run_local_segment_fallback_events(segments, item, ffmpeg, duration, emitter)
    elif not getattr(args, "no_fast", False) and str(item.get("link_type") or "") in ("m3u8", "mp4"):
        # Visubly: parallel paths first; anything they can't handle goes to ffmpeg as before.
        try:
            if item["link_type"] == "m3u8":
                result = run_local_playlist_events(item, ffmpeg, duration, emitter)
            else:
                result = run_direct_parallel_events(item, emitter)
            if result != 0:
                emitter.emit("warning", phase="download_segments", item_id=item["id"], message="Parallel download failed; retrying with ffmpeg.")
                result = None
        except fastdl.FastPathUnsupported as exc:
            emitter.emit("log", phase="preflight", item_id=item["id"], message=f"Parallel download not used: {exc}.")
        except SourceIncomplete as exc:
            # Not for the ffmpeg fallback: its HLS reader skips segments it can't open without a word.
            emitter.emit("error", phase="download_segments", item_id=item["id"], message=str(exc))
            result = 1
        except Exception as exc:  # network trouble etc.: the old path still gets its chance
            emitter.emit("warning", phase="download_segments", item_id=item["id"], message=f"Parallel download failed ({exc}); retrying with ffmpeg.")
            result = None
        if result is None and output.exists() and not existed_before:
            with contextlib.suppress(OSError):
                output.unlink()

    if result is None:
        command = build_direct_ffmpeg_command(item, ffmpeg, output)
        result = run_ffmpeg_with_retry_events(
            command,
            duration,
            emitter,
            phase="ffmpeg_download",
            item_id=str(item["id"]),
        )

    if result == 0:
        if not item.get("_keep_parts"):
            drop_work_dirs(item)
        emitter.emit("done", item_id=item["id"], output=str(output.resolve()))
    else:
        emitter.emit("failed", item_id=item["id"], output=str(output), exit_code=result)
    return result


def run_prepare(args: argparse.Namespace, emitter: EventEmitter) -> int:
    item, _, _, _, _ = prepare_item(args, emitter, include_preflight=True)
    emitter.emit("prepared", item=public_item(item))
    return 0


def add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("source", nargs="*", help="Video URL or curl command. Use --source-file/--source-stdin for multiline curl.")
    parser.add_argument("--source-file", help="Read URL or curl command from a text file.")
    parser.add_argument("--source-stdin", action="store_true", help="Read URL or curl command from stdin.")
    parser.add_argument("--item-file", help="Read a prepared item JSON object from a file.")
    parser.add_argument("--item-id", help="Stable item id for UI queue tracking.")
    parser.add_argument("-t", "--type", choices=["m3u8", "mp4", "dash", "other"], default="m3u8", help="Input link type.")
    parser.add_argument("-n", "--name", help="Output video name without .mp4. Saved to VISUBLY_DOWNLOAD_DIR or ~/Videos/ViSUBLY by default.")
    parser.add_argument("-o", "--output", help="Full output MP4 path. Overrides --name.")
    parser.add_argument("--referer", help="Referer header.")
    parser.add_argument("--user-agent", default=core.DEFAULT_USER_AGENT, help="User-Agent header. Use '' to omit.")
    parser.add_argument("--header", action="append", default=[], help="Extra header, e.g. --header 'Origin: https://site.com'")
    parser.add_argument("--selected-url", help="Preselected HLS media playlist URL.")
    parser.add_argument("--selected-quality", help="Label for the preselected HLS quality.")
    parser.add_argument("--target-quality", default=DEFAULT_TARGET_QUALITY, help=f"Preferred HLS quality. Default: {DEFAULT_TARGET_QUALITY}.")
    parser.add_argument("--ffmpeg", help="Path to ffmpeg.exe if it is not in PATH.")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite output file if it exists.")
    parser.add_argument("--workers", type=int, default=core.DEFAULT_WORKERS, help=f"Parallel segment workers. Default: {core.DEFAULT_WORKERS}.")
    parser.add_argument("--no-preflight", action="store_true", help="Skip playlist inspection and duration probing.")
    parser.add_argument("--no-fast", action="store_true", help="Do not use the parallel download paths (ffmpeg only).")
    parser.add_argument("--event-log-file", help="Append JSON events to this file in addition to stdout.")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="JSON-lines runner for hls2mp4 UI integrations.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    prepare_parser = subparsers.add_parser("prepare", help="Parse input and emit a prepared item JSON event.")
    add_common_args(prepare_parser)

    download_parser = subparsers.add_parser("download", help="Download one item and emit JSON progress events.")
    add_common_args(download_parser)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    emitter = EventEmitter(args.event_log_file)
    try:
        if args.command == "prepare":
            return run_prepare(args, emitter)
        if args.command == "download":
            return run_download(args, emitter)
        parser.error(f"Unknown command: {args.command}")
        return 2
    except SystemExit as exc:
        code = int(exc.code) if isinstance(exc.code, int) else 1
        emitter.emit("error", message=str(exc), exit_code=code)
        return code
    except Exception as exc:
        emitter.emit("error", message=str(exc), exit_code=1)
        return 1
    finally:
        emitter.close()


if __name__ == "__main__":
    raise SystemExit(main())
