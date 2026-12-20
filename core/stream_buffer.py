"""
stream_buffer.py – Sparse-file streaming buffer with live range fulfillment,
contiguous MTProto batch fetching, and safe web-optimized MP4 faststart remuxing.

Provides seamless HTTP 206 Partial Content video and media streaming from
Telegram without corrupting partial sparse files, saturating rate limits,
or losing audio/video sync in Safari and Chrome.
"""

import asyncio
import logging
import shutil
import subprocess
from pathlib import Path
from typing import AsyncIterator, Dict, List, Optional, Set
from telethon import TelegramClient

from config.settings import TEMP_DIR

log = logging.getLogger(__name__)

CACHE_DIR = TEMP_DIR / "stream_cache"
CHUNK_SIZE = 524288          # 512 KB Telegram chunk unit
BATCH_CHUNKS = 8             # Fetch up to 4 MB per continuous MTProto iter_download


def _is_file_fully_allocated(path: Path, expected_size: int) -> bool:
    """Verify a local file has all expected bytes physically written (not a sparse hole file)."""
    if not path.exists() or expected_size <= 0:
        return False
    st = path.stat()
    if st.st_size != expected_size:
        return False
    blocks = getattr(st, "st_blocks", None)
    if blocks is not None and blocks > 0:
        return blocks * 512 >= expected_size * 0.95
    # Fallback heuristic if filesystem doesn't report st_blocks reliably:
    # check existence of `.complete` sidecar created by FileStreamBuffer.
    return path.with_suffix(path.suffix + ".complete").exists()


def remux_to_web_mp4(src_path: Path, dest_path: Path, expected_size: int = 0) -> bool:
    """
    Remux a verified complete video (.mov / non-faststart MP4) into a fast-start MP4
    with moov atom at the front and verified `.ok` sentinel.
    """
    if not src_path.exists() or src_path.stat().st_size == 0:
        return False
    if expected_size > 0 and not _is_file_fully_allocated(src_path, expected_size):
        log.debug("SYSTEM: Skipping remux for incomplete/sparse file %s", src_path.name)
        return False

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    temp_dest = dest_path.with_suffix(".tmp.mp4")
    ok_marker = dest_path.with_suffix(".mp4.ok")

    # 1. macOS native avconvert (built into Macs)
    if shutil.which("avconvert"):
        try:
            res = subprocess.run(
                ["avconvert", "-s", str(src_path), "-p", "PresetPassthrough", "-o", str(temp_dest), "--replace"],
                capture_output=True,
                text=True,
                timeout=90,
            )
            if res.returncode == 0 and temp_dest.exists() and temp_dest.stat().st_size > 0:
                temp_dest.replace(dest_path)
                ok_marker.touch(exist_ok=True)
                log.info("SYSTEM: remux_to_web_mp4 via avconvert succeeded → %s (%d bytes)", dest_path.name, dest_path.stat().st_size)
                return True
        except Exception as exc:
            log.warning("SYSTEM: avconvert remux failed: %s", exc)

    # 2. ffmpeg fallback (Linux / server environments)
    if shutil.which("ffmpeg"):
        try:
            res = subprocess.run(
                ["ffmpeg", "-y", "-i", str(src_path), "-c", "copy", "-movflags", "+faststart", str(temp_dest)],
                capture_output=True,
                text=True,
                timeout=90,
            )
            if res.returncode == 0 and temp_dest.exists() and temp_dest.stat().st_size > 0:
                temp_dest.replace(dest_path)
                ok_marker.touch(exist_ok=True)
                log.info("SYSTEM: remux_to_web_mp4 via ffmpeg succeeded → %s (%d bytes)", dest_path.name, dest_path.stat().st_size)
                return True
        except Exception as exc:
            log.warning("SYSTEM: ffmpeg remux failed: %s", exc)

    temp_dest.unlink(missing_ok=True)
    return False


class FileStreamBuffer:
    """
    Manages a sparse file cache for a single file stored in Telegram.
    Batches sequential reads into multi-megabyte MTProto streams to minimize
    round-trip stalls while serving exact HTTP 206 byte ranges.
    """

    def __init__(
        self,
        client: TelegramClient,
        entity,
        msg_or_msgs,
        path: Path,
        file_size: int,
        chunk_size: int = CHUNK_SIZE,
    ):
        self.client = client
        self.entity = entity
        self.msgs = msg_or_msgs if isinstance(msg_or_msgs, list) else [msg_or_msgs]
        self.path = path
        self.file_size = file_size
        self.chunk_size = chunk_size
        self.num_chunks = (file_size + chunk_size - 1) // chunk_size if file_size > 0 else 0
        self.cached_chunks: Set[int] = set()
        self.in_flight: Dict[int, asyncio.Future] = {}
        self.lock = asyncio.Lock()
        self.download_lock = asyncio.Lock()
        self.demand_waiters = 0
        self.prefetch_task: Optional[asyncio.Task] = None

        clean_stem = path.stem
        self.remux_path = path.parent / f"{clean_stem}.mp4"
        self.complete_marker = path.with_suffix(path.suffix + ".complete")

        # Build chunk offset map across Telegram message parts
        self.chunk_map: List[dict] = []
        curr = 0
        for m in self.msgs:
            sz = m.file.size
            self.chunk_map.append({
                "msg": m,
                "start": curr,
                "end": curr + sz - 1,
                "size": sz,
            })
            curr += sz

        # Restore pre-completed cache marker if the file already landed intact
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size == file_size and self.complete_marker.exists():
            self.cached_chunks = set(range(self.num_chunks))
        elif not path.exists() or path.stat().st_size != file_size:
            self.complete_marker.unlink(missing_ok=True)
            with open(path, "wb") as f:
                f.truncate(file_size)

        if self.file_size > 0 and len(self.cached_chunks) < self.num_chunks:
            self.start_prefetch()

    def is_complete(self) -> bool:
        return self.num_chunks > 0 and len(self.cached_chunks) >= self.num_chunks

    def start_prefetch(self):
        if self.prefetch_task is None or self.prefetch_task.done():
            self.prefetch_task = asyncio.create_task(self._prefetch_loop())

    async def _prefetch_loop(self):
        """Prefetch header + tail moov atom, then steadily fill forward when idle."""
        try:
            # 1. Head chunks (ftyp / initial mdat or faststart moov)
            for idx in range(min(4, self.num_chunks)):
                if idx not in self.cached_chunks:
                    await self.get_chunk(idx, batch_count=4, is_demand=False)
                    break

            # 2. Tail chunks (where QuickTime .mov / MP4 moov atom lives)
            tail_start = max(0, self.num_chunks - min(6, self.num_chunks))
            if any(i not in self.cached_chunks for i in range(tail_start, self.num_chunks)):
                await self.get_chunk(tail_start, batch_count=self.num_chunks - tail_start, is_demand=False)

            # 3. Gently fill forward so video playback catches up without stalling
            idx = 0
            while idx < self.num_chunks:
                if idx in self.cached_chunks:
                    idx += 1
                    continue
                if self.demand_waiters > 0:
                    await asyncio.sleep(0.08)
                    continue
                await self.get_chunk(idx, batch_count=BATCH_CHUNKS, is_demand=False)
                await asyncio.sleep(0.04)

            if self.is_complete():
                self.complete_marker.touch(exist_ok=True)
                self._check_remux()

        except (asyncio.CancelledError, GeneratorExit):
            return
        except Exception as exc:
            log.debug("SYSTEM: Prefetch loop paused/finished: %s", exc)

    def _check_remux(self):
        ext = self.path.suffix.lower()
        ok_marker = self.remux_path.with_suffix(".mp4.ok")
        if ext in (".mov", ".mp4", ".m4v") and not ok_marker.exists() and self.is_complete():
            asyncio.get_event_loop().run_in_executor(
                None, remux_to_web_mp4, self.path, self.remux_path, self.file_size
            )

    def _resolve_msg_slice(self, offset: int) -> tuple:
        target_msg = self.msgs[0]
        rel_offset = offset
        msg_remaining = max(0, target_msg.file.size - offset)
        for cm in self.chunk_map:
            if cm["start"] <= offset <= cm["end"]:
                target_msg = cm["msg"]
                rel_offset = offset - cm["start"]
                msg_remaining = cm["end"] - offset + 1
                break
        return target_msg, rel_offset, msg_remaining

    async def get_chunk(self, idx: int, batch_count: int = BATCH_CHUNKS, is_demand: bool = True) -> bool:
        """Ensure chunk `idx` (plus contiguous following chunks) is downloaded."""
        if idx < 0 or idx >= self.num_chunks:
            return False
        if idx in self.cached_chunks:
            return True

        async with self.lock:
            if idx in self.cached_chunks:
                return True
            if idx in self.in_flight:
                fut = self.in_flight[idx]
            else:
                loop = asyncio.get_running_loop()
                end_idx = min(self.num_chunks - 1, idx + max(1, batch_count) - 1)
                batch_indices: List[int] = []
                batch_futs: Dict[int, asyncio.Future] = {}
                for k in range(idx, end_idx + 1):
                    if k in self.cached_chunks or k in self.in_flight:
                        break
                    # Stop batch at message boundary so one iter_download handles one Telegram message
                    msg_k, _, _ = self._resolve_msg_slice(k * self.chunk_size)
                    if k == idx:
                        first_msg = msg_k
                    elif msg_k is not first_msg:
                        break
                    f = loop.create_future()
                    self.in_flight[k] = f
                    batch_indices.append(k)
                    batch_futs[k] = f
                fut = batch_futs[idx]
                asyncio.create_task(self._fetch_batch(batch_indices, batch_futs))

        if is_demand:
            self.demand_waiters += 1
        try:
            await fut
            return idx in self.cached_chunks
        except Exception:
            return False
        finally:
            if is_demand:
                self.demand_waiters = max(0, self.demand_waiters - 1)

    async def _fetch_batch(self, batch_indices: List[int], batch_futs: Dict[int, asyncio.Future]):
        """Fetch a contiguous run of chunks in a single Telethon iter_download stream."""
        if not batch_indices:
            return

        start_idx = batch_indices[0]
        start_offset = start_idx * self.chunk_size
        target_msg, rel_offset, msg_remaining = self._resolve_msg_slice(start_offset)
        total_needed = min(
            sum(min(self.chunk_size, self.file_size - (k * self.chunk_size)) for k in batch_indices),
            msg_remaining,
        )
        if total_needed <= 0:
            for k in batch_indices:
                self.cached_chunks.add(k)
                f = batch_futs.get(k)
                if f and not f.done():
                    f.set_result(True)
            async with self.lock:
                for k in batch_indices:
                    self.in_flight.pop(k, None)
            return

        try:
            async with self.download_lock:
                # Skip leading already-cached chunks
                buf = bytearray()
                cursor_pos = 0
                next_pos = 0

                async for piece in self.client.iter_download(
                    target_msg.media,
                    offset=rel_offset,
                    request_size=self.chunk_size,
                    file_size=target_msg.file.size,
                ):
                    buf.extend(piece)

                    # Flush each complete 512 KB chunk immediately as it arrives
                    while cursor_pos < len(batch_indices):
                        k = batch_indices[cursor_pos]
                        chunk_off = k * self.chunk_size
                        chunk_need = min(self.chunk_size, self.file_size - chunk_off)
                        if len(buf) - next_pos < chunk_need:
                            break
                        data_to_write = bytes(buf[next_pos : next_pos + chunk_need])
                        with open(self.path, "r+b") as fp:
                            fp.seek(chunk_off)
                            fp.write(data_to_write)
                            fp.flush()
                        self.cached_chunks.add(k)
                        f = batch_futs.get(k)
                        if f and not f.done():
                            f.set_result(True)
                        next_pos += chunk_need
                        cursor_pos += 1

                    # Trim consumed bytes so RAM stays flat (~512 KB)
                    if next_pos > 0:
                        del buf[:next_pos]
                        next_pos = 0

                    if cursor_pos >= len(batch_indices):
                        break

                # Flush any final partial bytes at EOF
                while cursor_pos < len(batch_indices):
                    k = batch_indices[cursor_pos]
                    chunk_off = k * self.chunk_size
                    chunk_need = min(self.chunk_size, self.file_size - chunk_off)
                    avail = len(buf) - next_pos
                    if avail <= 0:
                        break
                    take = min(avail, chunk_need)
                    with open(self.path, "r+b") as fp:
                        fp.seek(chunk_off)
                        fp.write(buf[next_pos : next_pos + take])
                        fp.flush()
                    self.cached_chunks.add(k)
                    f = batch_futs.get(k)
                    if f and not f.done():
                        f.set_result(True)
                    next_pos += take
                    cursor_pos += 1

                if self.is_complete():
                    self.complete_marker.touch(exist_ok=True)
                    self._check_remux()

        except Exception as exc:
            log.warning("SYSTEM: Failed batch fetch from chunk %d for %s: %s", start_idx, self.path.name, exc)
            for k in batch_indices:
                f = batch_futs.get(k)
                if f and not f.done():
                    if k in self.cached_chunks:
                        f.set_result(True)
                    else:
                        f.set_exception(exc)
        finally:
            for k in batch_indices:
                f = batch_futs.get(k)
                if f and not f.done():
                    f.set_result(k in self.cached_chunks)
            async with self.lock:
                for k in batch_indices:
                    self.in_flight.pop(k, None)

    async def stream_range(self, start: int, end: int, chunk_step: int = 262144) -> AsyncIterator[bytes]:
        """Stream exact bytes [start, end], batch-fetching missing chunks seamlessly."""
        if self.file_size == 0 or start > end:
            return

        curr = start
        while curr <= end:
            chunk_idx = curr // self.chunk_size
            end_idx = min(self.num_chunks - 1, end // self.chunk_size)
            remain_chunks = min(BATCH_CHUNKS, max(1, end_idx - chunk_idx + 1))

            ok = await self.get_chunk(chunk_idx, batch_count=remain_chunks, is_demand=True)
            if not ok and chunk_idx not in self.cached_chunks:
                log.warning("SYSTEM: Chunk %d unavailable, ending stream range at %d", chunk_idx, curr)
                break

            chunk_boundary = min((chunk_idx + 1) * self.chunk_size - 1, end, self.file_size - 1)
            read_len = chunk_boundary - curr + 1

            try:
                with open(self.path, "rb") as f:
                    f.seek(curr)
                    data = f.read(read_len)
            except Exception as exc:
                log.warning("SYSTEM: Error reading cache file at %d: %s", curr, exc)
                break

            if not data:
                break

            pos = 0
            while pos < len(data):
                step = data[pos : pos + chunk_step]
                yield step
                pos += len(step)

            curr += len(data)


class StreamBufferManager:
    """Manages active FileStreamBuffer instances with automatic cleanup."""

    def __init__(self, cache_dir: Path = CACHE_DIR):
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.buffers: Dict[str, FileStreamBuffer] = {}
        self.lock = asyncio.Lock()

    def get_existing_buffer(self, file_hash: str, filename: str) -> Optional[FileStreamBuffer]:
        key = f"{file_hash}_{filename}"
        buf = self.buffers.get(key)
        if buf and buf.path.exists() and buf.path.stat().st_size == buf.file_size:
            return buf
        return None

    def get_web_mp4_path(self, file_hash: str, filename: str) -> Optional[Path]:
        clean_stem = Path(filename).stem.encode("ascii", "ignore").decode("ascii").replace("/", "_").replace(" ", "_") or "file"
        p = self.cache_dir / f"sb_{file_hash[:16]}_{clean_stem}.mp4"
        if p.exists() and p.stat().st_size > 0 and p.with_suffix(".mp4.ok").exists():
            return p
        return None

    async def get_buffer(
        self,
        client: TelegramClient,
        entity,
        msg_or_msgs,
        file_hash: str,
        filename: str,
        file_size: int,
    ) -> FileStreamBuffer:
        async with self.lock:
            key = f"{file_hash}_{filename}"
            if key in self.buffers:
                buf = self.buffers[key]
                if buf.path.exists() and buf.path.stat().st_size == file_size:
                    return buf

            clean_name = filename.encode("ascii", "ignore").decode("ascii").replace("/", "_").replace(" ", "_") or "file"
            cache_path = self.cache_dir / f"sb_{file_hash[:16]}_{clean_name}"
            buf = FileStreamBuffer(client, entity, msg_or_msgs, cache_path, file_size)
            self.buffers[key] = buf
            return buf

    def cleanup_old_buffers(self):
        try:
            for p in self.cache_dir.glob("sb_*"):
                if p.is_file():
                    p.unlink(missing_ok=True)
        except Exception:
            pass


stream_buffer_manager = StreamBufferManager()
