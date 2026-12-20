"""
routes.py – File upload/download/delete endpoints for Telegram Drive.

All endpoints are folder-scoped (by folder ID) and require authentication.
Uses the StorageProvider abstraction — no direct Telegram calls.
"""

import asyncio
import json
import logging
import re
import shutil
from pathlib import Path
from typing import Optional
from urllib.parse import quote
from uuid import uuid4

from fastapi import APIRouter, UploadFile, File, Form, Request, HTTPException, BackgroundTasks
from fastapi.responses import StreamingResponse, FileResponse, Response

from config.settings import TEMP_DIR
from core.chunk_manager import compute_hash, split_file, merge_chunks, cleanup_chunks
from api.auth_routes import require_auth
from storage.database import FileRecord

log = logging.getLogger(__name__)

router = APIRouter()


def _sanitize_filename(name: str) -> str:
    """Strip any directory components from a client-supplied filename.

    Uploads are written under TEMP_DIR using the raw filename; without this,
    a crafted name like "../../main.py" (or an absolute path) escapes the
    temp dir. Backslashes are normalised first so Windows-style paths from
    browsers can't sneak through either.
    """
    name = (name or "").replace("\\", "/")
    name = name.split("/")[-1].strip().lstrip(".")
    return name or "upload"


def _get_context(request: Request):
    """Extract storage provider, owner, and DB from request."""
    owner = require_auth(request)
    storage = request.app.state.storage
    db = request.app.state.db
    return storage, owner, db


def _resolve_folder(db, folder_id: int, owner: str):
    """Resolve a folder by ID, raise 404 if not found."""
    folder = db.get_folder_by_id(folder_id, owner)
    if not folder:
        raise HTTPException(status_code=404, detail=f"Folder with id '{folder_id}' not found")
    return folder


# Active upload tasks dictionary for explicit cancellation: {upload_id: asyncio.Task}
_active_uploads: dict[str, asyncio.Task] = {}


@router.post("/upload/cancel/{upload_id}")
async def cancel_upload_by_id(upload_id: str, request: Request):
    """Explicitly cancels an ongoing upload by its upload_id."""
    _get_context(request)  # verify auth
    task = _active_uploads.get(upload_id)
    if task and not task.done():
        log.info("Explicit cancellation requested for upload %s", upload_id)
        task.cancel()
        return {"status": "cancelled", "upload_id": upload_id}
    return {"status": "not_found_or_finished", "upload_id": upload_id}


@router.post("/folders/{folder_id:int}/upload")
async def upload_file(
    folder_id: int,
    request: Request,
    file: UploadFile = File(...),
    alias: Optional[str] = Form(None),
):
    """Uploads a file to a specific folder via the storage provider.

    Returns a streaming NDJSON response with progress events so the
    frontend displays accurate real-time progress through all phases:
      1. hashing    – computing SHA-256 (10%)
      2. splitting  – splitting into 20 MB chunks (15%)
      3. uploading  – continuous byte-level progress as chunks upload to Telegram (15% - 98%)
      4. done       – DB upsert and final result (100%)

    Cancellation (via client disconnect or POST /upload/cancel/{upload_id}):
      - Immediately cancels Telegram chunk uploads.
      - Deletes any chunks already uploaded to Telegram to prevent orphaned files.
      - Leaves database and existing files untouched.
    """
    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    folder_name = folder.name

    safe_name = _sanitize_filename(file.filename)

    if alias and alias.strip():
        original_ext = Path(safe_name).suffix
        alias_name = _sanitize_filename(alias)
        if not Path(alias_name).suffix:
            alias_name += original_ext
        rel_path = alias_name
    else:
        rel_path = safe_name

    upload_id = request.headers.get("X-Upload-ID") or uuid4().hex
    temp_file_path = TEMP_DIR / f"upload_{uuid4().hex}_{safe_name}"

    try:
        with open(temp_file_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to save temporary file: {e}")

    file_size = temp_file_path.stat().st_size

    async def _progress_stream():
        queue: asyncio.Queue = asyncio.Queue()
        chunk_paths = []
        msg_ids = []
        completed = False
        replaced_old_msg_ids = None

        async def _upload_worker():
            nonlocal chunk_paths, msg_ids, completed, replaced_old_msg_ids
            try:
                # ── Phase 1: Hashing ──
                queue.put_nowait({"stage": "hashing", "progress": 0})
                await asyncio.sleep(0.01)
                new_hash = compute_hash(temp_file_path)

                # ── Dedupe check ──
                existing = db.get_file(rel_path, folder_name, owner)
                if existing and existing.hash == new_hash:
                    temp_file_path.unlink(missing_ok=True)
                    queue.put_nowait({
                        "stage": "done",
                        "progress": 100,
                        "result": {"message": f"Skipped {rel_path} (unchanged)"},
                    })
                    completed = True
                    return

                if existing:
                    # Note old msg_ids to delete ONLY after new upload finishes!
                    replaced_old_msg_ids = existing.msg_ids

                # ── Phase 2: Splitting ──
                queue.put_nowait({"stage": "splitting", "progress": 0})
                await asyncio.sleep(0.01)
                chunk_paths = split_file(temp_file_path)
                total_chunks = len(chunk_paths)

                queue.put_nowait({
                    "stage": "uploading",
                    "progress": 0,
                    "chunk": 1,
                    "total_chunks": total_chunks,
                    "bytes_uploaded": 0,
                    "total_bytes": file_size,
                })

                # ── Phase 3: Uploading chunks to Telegram ──
                from core.uploader import build_caption, _upload_single_chunk
                entity = await storage._resolve_storage_entity()

                cumulative_bytes = 0
                for i, cp in enumerate(chunk_paths):
                    cp_size = cp.stat().st_size
                    prev_bytes = cumulative_bytes

                    def make_progress_cb(chunk_idx, prev_b, total_b):
                        last_sent = 0
                        def _cb(current, total):
                            nonlocal last_sent
                            # Throttle updates to avoid flooding
                            if current - last_sent >= 262144 or current == total:
                                last_sent = current
                                done_b = prev_b + current
                                pct = min(99, int((done_b / max(total_b, 1)) * 100))
                                queue.put_nowait({
                                    "stage": "uploading",
                                    "progress": pct,
                                    "chunk": chunk_idx + 1,
                                    "total_chunks": total_chunks,
                                    "bytes_uploaded": done_b,
                                    "total_bytes": total_b,
                                })
                        return _cb

                    caption = build_caption(rel_path, i, total_chunks, new_hash)
                    cb = make_progress_cb(i, prev_bytes, file_size)

                    msg_id = await _upload_single_chunk(
                        storage.client, entity, cp, caption,
                        storage.rate_limiter,
                        file_name=rel_path if total_chunks == 1 else f"{rel_path}.part{i+1}",
                        progress_cb=cb,
                    )
                    msg_ids.append(msg_id)
                    cumulative_bytes += cp_size

                # ── Phase 4: Save to DB & clean up old replaced file ──
                if replaced_old_msg_ids:
                    queue.put_nowait({"stage": "replacing", "progress": 99})
                    try:
                        await storage.delete_file(folder_name, replaced_old_msg_ids)
                    except Exception as e:
                        log.warning("Could not delete old replaced messages: %s", e)

                record = FileRecord(
                    path=rel_path,
                    hash=new_hash,
                    size=file_size,
                    chunks=len(chunk_paths),
                    folder=folder_name,
                    owner=owner,
                    msg_ids=msg_ids,
                )
                db.upsert_file(record)
                completed = True

                # Pre-generate cover thumbnail / text snippet / archive manifest
                # while temp_file_path is still on disk (avoids extra Telegram downloads).
                try:
                    from core.thumbnails import pregenerate_artifacts
                    await asyncio.to_thread(
                        pregenerate_artifacts, temp_file_path, rel_path, new_hash, TEXT_EXTENSIONS
                    )
                except Exception as thumb_exc:
                    log.debug("Thumbnail pregeneration skipped for %s: %s", rel_path, thumb_exc)

                queue.put_nowait({
                    "stage": "done",
                    "progress": 100,
                    "result": {
                        "message": "File uploaded successfully",
                        "file": {"name": rel_path, "size": file_size, "folder": folder_name},
                    },
                })

            except (asyncio.CancelledError, GeneratorExit):
                log.info("Upload worker cancelled for %s", rel_path)
                raise
            except Exception as exc:
                log.exception("Upload failed for %s", rel_path)
                queue.put_nowait({
                    "stage": "error",
                    "progress": 0,
                    "detail": f"Upload failed: {exc}",
                })
            finally:
                cleanup_chunks(chunk_paths, preserve_path=temp_file_path)
                temp_file_path.unlink(missing_ok=True)

                if not completed and msg_ids:
                    log.info("Cancelling/cleaning up %d Telegram messages for %s", len(msg_ids), rel_path)
                    try:
                        await storage.delete_file(folder_name, msg_ids)
                    except Exception as clean_exc:
                        log.error("Failed to clean up Telegram messages during cancel: %s", clean_exc)

        # Launch background upload task
        worker_task = asyncio.create_task(_upload_worker())
        _active_uploads[upload_id] = worker_task

        try:
            while True:
                # Check for client disconnect
                if await request.is_disconnected():
                    log.info("Client disconnected during upload of %s", rel_path)
                    worker_task.cancel()
                    break

                try:
                    event = await asyncio.wait_for(queue.get(), timeout=0.3)
                    yield json.dumps(event) + "\n"
                    if event.get("stage") in ("done", "error"):
                        break
                except asyncio.TimeoutError:
                    if worker_task.done():
                        # Drain any remaining queue items
                        while not queue.empty():
                            ev = queue.get_nowait()
                            yield json.dumps(ev) + "\n"
                        break

            await worker_task

        except (asyncio.CancelledError, GeneratorExit):
            log.info("Streaming response cancelled for upload %s (%s)", upload_id, rel_path)
            worker_task.cancel()
            try:
                await worker_task
            except (asyncio.CancelledError, Exception):
                pass
        finally:
            _active_uploads.pop(upload_id, None)

    return StreamingResponse(
        _progress_stream(),
        media_type="application/x-ndjson",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-cache",
            "X-Upload-ID": upload_id,
        },
    )


@router.get("/folders/{folder_id:int}/files")
def list_files(folder_id: int, request: Request):
    """Returns list of stored files in a folder."""
    _, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    files = db.get_files_in_folder(folder.name, owner)
    return [
        {
            "id": f.path,
            "name": f.path,
            "size": f.size,
            "folder": f.folder,
            "chunks": f.chunks,
            "timestamp": f.timestamp,
            # Content hash → used by the UI to cache-bust previews after a
            # file is re-uploaded with the same name.
            "hash": f.hash,
        }
        for f in files
    ]


@router.get("/search")
def search_vault(request: Request, q: str = "", limit: int = 80):
    """Fast name-index search across all folders for the current owner."""
    _, owner, db = _get_context(request)
    query = (q or "").strip().lower()
    if not query:
        return {"files": [], "folders": []}

    from api.folder_routes import _serialize_file
    all_folders = db.get_all_folders(owner)
    folder_by_name = {f.name: f for f in all_folders}
    folder_id_by_name = {f.name: f.id for f in all_folders}
    matched_folders = [
        {"id": f.id, "name": f.name, "parent_id": f.parent_id}
        for f in all_folders
        if query in f.name.lower()
    ][:limit]

    all_files = db.get_all_files(owner)
    matched_files = []
    for f in all_files:
        if query in f.path.lower():
            matched_files.append(_serialize_file(f, folder_id_by_name))
            if len(matched_files) >= limit:
                break

    return {"files": matched_files, "folders": matched_folders}


@router.get("/views/recent")
def view_recent(request: Request, limit: int = 100):
    """Return recently added/opened files across the vault."""
    from api.folder_routes import _serialize_file
    _, owner, db = _get_context(request)
    all_folders = db.get_all_folders(owner)
    folder_id_by_name = {f.name: f.id for f in all_folders}
    files = db.get_recent_files(owner, limit=limit)
    return {"files": [_serialize_file(f, folder_id_by_name) for f in files]}


@router.get("/views/starred")
def view_starred(request: Request):
    """Return all starred files across the vault."""
    from api.folder_routes import _serialize_file
    _, owner, db = _get_context(request)
    all_folders = db.get_all_folders(owner)
    folder_id_by_name = {f.name: f.id for f in all_folders}
    files = db.get_starred_files(owner)
    return {"files": [_serialize_file(f, folder_id_by_name) for f in files]}


@router.get("/views/trash")
def view_trash(request: Request):
    """Return trashed folders and trashed files."""
    from api.folder_routes import _serialize_file
    _, owner, db = _get_context(request)
    all_folders = db.get_all_folders(owner, include_trashed=True)
    folder_id_by_name = {f.name: f.id for f in all_folders}
    trashed_folders = db.get_trashed_folders(owner)
    trashed_files = db.get_trashed_files(owner)
    return {
        "folders": [
            {"id": f.id, "name": f.name, "parent_id": f.parent_id, "trashed_at": f.trashed_at}
            for f in trashed_folders
        ],
        "files": [_serialize_file(f, folder_id_by_name) for f in trashed_files],
    }


@router.post("/files/star")
async def star_file_endpoint(request: Request):
    _, owner, db = _get_context(request)
    body = await request.json()
    folder_id = body.get("folder_id")
    file_id = body.get("file_id")
    starred = bool(body.get("starred", True))
    folder = _resolve_folder(db, int(folder_id), owner)
    if not db.star_file(file_id, folder.name, owner, starred):
        raise HTTPException(status_code=404, detail="File not found")
    return {"starred": starred}


@router.post("/files/touch")
async def touch_file_endpoint(request: Request):
    _, owner, db = _get_context(request)
    body = await request.json()
    folder_id = body.get("folder_id")
    file_id = body.get("file_id")
    folder = _resolve_folder(db, int(folder_id), owner)
    db.touch_file_opened(file_id, folder.name, owner)
    return {"ok": True}


@router.post("/files/rename")
async def rename_file_endpoint(request: Request):
    _, owner, db = _get_context(request)
    body = await request.json()
    folder_id = int(body.get("folder_id"))
    file_id = body.get("file_id", "")
    new_name = _sanitize_filename(body.get("new_name", ""))
    if not new_name:
        raise HTTPException(status_code=400, detail="Valid new filename required")
    folder = _resolve_folder(db, folder_id, owner)
    try:
        if not db.rename_file(file_id, folder.name, owner, new_name):
            raise HTTPException(status_code=404, detail="File not found")
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"message": "File renamed", "new_name": new_name}


@router.post("/files/move")
async def move_file_endpoint(request: Request):
    _, owner, db = _get_context(request)
    body = await request.json()
    src_folder_id = int(body.get("src_folder_id"))
    dst_folder_id = int(body.get("dst_folder_id"))
    file_id = body.get("file_id", "")
    src_folder = _resolve_folder(db, src_folder_id, owner)
    dst_folder = _resolve_folder(db, dst_folder_id, owner)
    try:
        if not db.move_file(file_id, src_folder.name, dst_folder.name, owner):
            raise HTTPException(status_code=404, detail="File not found")
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"message": f"Moved to {dst_folder.name}", "dst_folder_id": dst_folder.id}


@router.post("/files/restore")
async def restore_file_endpoint(request: Request):
    _, owner, db = _get_context(request)
    body = await request.json()
    folder_id = int(body.get("folder_id"))
    file_id = body.get("file_id", "")
    folder = db.get_folder_by_id(folder_id, owner, include_trashed=True)
    if not folder:
        raise HTTPException(status_code=404, detail="Folder not found")
    if not db.restore_file(file_id, folder.name, owner):
        raise HTTPException(status_code=404, detail="File not found")
    return {"message": "File restored"}


@router.post("/trash/empty")
async def empty_trash_endpoint(request: Request):
    """Permanently delete all trashed files and folders from Telegram + DB."""
    storage, owner, db = _get_context(request)
    trashed_files = db.get_trashed_files(owner)
    for tf in trashed_files:
        try:
            if tf.msg_ids:
                await storage.delete_file(tf.folder, tf.msg_ids)
            db.delete_file(tf.path, tf.folder, owner)
        except Exception as exc:
            log.warning("Failed deleting trashed file %s: %s", tf.path, exc)

    trashed_folders = db.get_trashed_folders(owner)
    for tfl in trashed_folders:
        try:
            await storage.delete_folder(tfl.name)
            db.delete_folder(tfl.name, owner)
        except Exception as exc:
            log.warning("Failed deleting trashed folder %s: %s", tfl.name, exc)

    return {"message": "Trash emptied"}


def cleanup_file_task(path: Path):
    """Background task to remove temp file after streaming."""
    try:
        path.unlink(missing_ok=True)
    except Exception:
        pass


@router.get("/folders/{folder_id:int}/download/{file_id:path}")
@router.head("/folders/{folder_id:int}/download/{file_id:path}")
async def download_file(
    folder_id: int,
    file_id: str,
    request: Request,
):
    """Downloads a file by streaming chunks directly from Telegram to the browser."""
    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    folder_name = folder.name

    log.info("SYSTEM: Download request — file_id=%s, folder=%s, owner=%s", file_id, folder_name, owner)

    record = db.get_file(file_id, folder_name, owner)
    if not record:
        log.warning("SYSTEM: Download failed — file not found: %s in folder %s", file_id, folder_name)
        raise HTTPException(status_code=404, detail="File record not found in database")

    if not record.msg_ids:
        raise HTTPException(status_code=404, detail="File has no stored chunks")

    total_size = record.size
    safe_base = Path(file_id).name
    quoted_name = quote(safe_base)

    range_header = request.headers.get("range")
    start = 0
    end = total_size - 1
    is_range = False

    if range_header and total_size > 0:
        range_match = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
        if range_match:
            raw_start, raw_end = range_match.groups()
            if raw_start and raw_end:
                start = int(raw_start)
                end = int(raw_end)
                is_range = True
            elif raw_start:
                start = int(raw_start)
                end = total_size - 1
                is_range = True
            elif raw_end:
                suffix = int(raw_end)
                start = max(0, total_size - suffix)
                end = total_size - 1
                is_range = True

        if is_range:
            if start >= total_size or start < 0 or start > end:
                return Response(
                    status_code=416,
                    headers={
                        "Content-Range": f"bytes */{total_size}",
                        "Accept-Ranges": "bytes",
                    },
                )
            end = min(end, total_size - 1)

    content_length = (end - start + 1) if total_size > 0 else 0
    status_code = 206 if is_range else 200

    ascii_base = safe_base.encode("ascii", "ignore").decode("ascii").replace('"', "") or "download"
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
        "Content-Type": "application/octet-stream",
        "Content-Disposition": f'attachment; filename="{ascii_base}"; filename*=UTF-8\'\'{quoted_name}',
    }
    if is_range:
        headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"

    if request.method == "HEAD":
        return Response(status_code=status_code, headers=headers)

    if total_size == 0:
        return Response(content=b"", status_code=status_code, headers=headers, media_type="application/octet-stream")

    async def stream_generator():
        try:
            async for chunk in storage.stream_file(
                folder_name=folder_name,
                msg_ids=record.msg_ids,
                start=start,
                end=end,
                filename=file_id,
                file_hash=record.hash or "",
                file_size=total_size,
            ):
                yield chunk
        except (asyncio.CancelledError, GeneratorExit):
            return
        except Exception as exc:
            log.warning("SYSTEM: Download stream error for %s: %s", file_id, exc)
            return

    return StreamingResponse(
        stream_generator(),
        status_code=status_code,
        headers=headers,
        media_type="application/octet-stream",
    )


# ──────────────────────────────────────────────────────────────
#  Preview support
#  Extension groups are mirrored in frontend/app.js — keep them in sync.
# ──────────────────────────────────────────────────────────────
IMAGE_TYPES = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
    ".bmp": "image/bmp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
}
VIDEO_TYPES = {
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".mkv": "video/x-matroska", ".m4v": "video/mp4",
    ".avi": "video/x-msvideo", ".flv": "video/x-flv", ".wmv": "video/x-ms-wmv",
    ".mpeg": "video/mpeg", ".mpg": "video/mpeg", ".3gp": "video/3gpp",
}
AUDIO_TYPES = {
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
    ".oga": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
    ".aac": "audio/aac", ".opus": "audio/opus",
}
PDF_TYPES = {".pdf": "application/pdf"}

# Plain-text/code files. Anything listed here (or a file with no extension at
# all) is stored as text/plain rather than its "real" MIME type, so a previewed
# upload can never be re-interpreted as HTML/JS in the app's origin.
TEXT_EXTENSIONS = {
    ".txt", ".text", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv",
    ".json", ".jsonl", ".xml", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".conf", ".env", ".properties", ".html", ".htm", ".xhtml", ".css",
    ".scss", ".sass", ".less", ".js", ".mjs", ".cjs", ".jsx", ".ts",
    ".tsx", ".vue", ".svelte", ".py", ".pyw", ".rb", ".php", ".pl",
    ".lua", ".r", ".go", ".rs", ".java", ".kt", ".kts", ".swift", ".c",
    ".h", ".cpp", ".cc", ".cxx", ".hpp", ".cs", ".m", ".mm", ".sql",
    ".sh", ".bash", ".zsh", ".fish", ".bat", ".cmd", ".ps1", ".dockerfile",
    ".makefile", ".gitignore", ".editorconfig", ".diff", ".patch", ".tex",
    ".graphql", ".gql", ".proto", ".tf", ".gradle", ".rake", ".asm", ".v",
    ".ex", ".exs", ".clj", ".hs", ".scala", ".dart", ".groovy", ".vb",
    ".pas", ".nim", ".zig",
}

PREVIEWABLE_EXTENSIONS = (
    set(IMAGE_TYPES) | set(VIDEO_TYPES) | set(AUDIO_TYPES)
    | set(PDF_TYPES) | TEXT_EXTENSIONS
)


def _get_media_type(filename: str) -> str:
    """Resolve the media type used when streaming a preview."""
    ext = Path(filename).suffix.lower()
    if ext in IMAGE_TYPES:
        return IMAGE_TYPES[ext]
    if ext in VIDEO_TYPES:
        return VIDEO_TYPES[ext]
    if ext in AUDIO_TYPES:
        return AUDIO_TYPES[ext]
    if ext in PDF_TYPES:
        return PDF_TYPES[ext]
    if ext in TEXT_EXTENSIONS or ext == "":
        return "text/plain; charset=utf-8"
    return "application/octet-stream"


def _is_previewable(filename: str) -> bool:
    """Check if a file type supports inline preview."""
    ext = Path(filename).suffix.lower()
    return ext == "" or ext in PREVIEWABLE_EXTENSIONS


@router.get("/folders/{folder_id:int}/preview/{file_id:path}")
@router.head("/folders/{folder_id:int}/preview/{file_id:path}")
async def preview_file(
    folder_id: int,
    file_id: str,
    request: Request,
):
    """Preview a file inline with HTTP Range support for instant media streaming."""
    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    folder_name = folder.name

    log.info("SYSTEM: Preview request — file_id=%s, folder=%s, owner=%s", file_id, folder_name, owner)

    record = db.get_file(file_id, folder_name, owner)
    if not record:
        log.warning("SYSTEM: Preview failed — file not found: %s in folder %s", file_id, folder_name)
        raise HTTPException(status_code=404, detail="File record not found in database")

    if not _is_previewable(file_id):
        raise HTTPException(status_code=400, detail="File type not previewable")

    if not record.msg_ids:
        raise HTTPException(status_code=404, detail="File has no stored chunks")

    total_size = record.size
    media_type = _get_media_type(file_id)

    # ── Verified web-optimized MP4 check (never remux partial sparse files!) ──
    from core.stream_buffer import CACHE_DIR, _is_file_fully_allocated, remux_to_web_mp4, stream_buffer_manager
    clean_stem = Path(file_id).stem.encode("ascii", "ignore").decode("ascii").replace("/", "_").replace(" ", "_") or "file"
    file_hash_pfx = (record.hash or "")[:16]
    web_mp4 = CACHE_DIR / f"sb_{file_hash_pfx}_{clean_stem}.mp4"
    web_mp4_ok = web_mp4.with_suffix(".mp4.ok")

    if web_mp4.exists() and not web_mp4_ok.exists():
        # Discard any corrupt partial remux created before verification existed
        web_mp4.unlink(missing_ok=True)

    if not (web_mp4.exists() and web_mp4_ok.exists() and web_mp4.stat().st_size > 0):
        buf_key = record.hash or f"msgs_{'_'.join(str(m) for m in (record.msg_ids or []))}"
        existing_buf = stream_buffer_manager.get_existing_buffer(buf_key, file_id)
        candidates = [TEMP_DIR / f"upload_{file_id}"] + list(TEMP_DIR.glob(f"upload_*_{Path(file_id).name}"))
        if existing_buf and existing_buf.is_complete():
            candidates.insert(0, existing_buf.path)
        for src in candidates:
            if _is_file_fully_allocated(src, record.size):
                remux_to_web_mp4(src, web_mp4, expected_size=record.size)
                if web_mp4.exists() and web_mp4_ok.exists() and web_mp4.stat().st_size > 0:
                    break

    if web_mp4.exists() and web_mp4_ok.exists() and web_mp4.stat().st_size > 0:
        return FileResponse(
            web_mp4,
            media_type="video/mp4",
            content_disposition_type="inline",
            filename=f"{Path(file_id).stem}.mp4",
        )
    safe_base = Path(file_id).name
    quoted_name = quote(safe_base)

    range_header = request.headers.get("range")
    start = 0
    end = total_size - 1
    is_range = False
    RANGE_WINDOW_MAX = 8 * 1024 * 1024  # 8 MB cap per open-ended HTTP 206 window

    if range_header and total_size > 0:
        range_match = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
        if range_match:
            raw_start, raw_end = range_match.groups()
            if raw_start and raw_end:
                start = int(raw_start)
                end = min(int(raw_end), total_size - 1)
                is_range = True
            elif raw_start:
                start = int(raw_start)
                end = min(total_size - 1, start + RANGE_WINDOW_MAX - 1)
                is_range = True
            elif raw_end:
                suffix = int(raw_end)
                start = max(0, total_size - suffix)
                end = total_size - 1
                is_range = True

        if is_range:
            if start >= total_size or start < 0 or start > end:
                return Response(
                    status_code=416,
                    headers={
                        "Content-Range": f"bytes */{total_size}",
                        "Accept-Ranges": "bytes",
                    },
                )
            end = min(end, total_size - 1)

    content_length = (end - start + 1) if total_size > 0 else 0
    status_code = 206 if is_range else 200

    ascii_base = safe_base.encode("ascii", "ignore").decode("ascii").replace('"', "") or "preview"
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
        "Content-Type": media_type,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": f'inline; filename="{ascii_base}"; filename*=UTF-8\'\'{quoted_name}',
    }
    if is_range:
        headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"

    if request.method == "HEAD":
        return Response(status_code=status_code, headers=headers)

    if total_size == 0:
        return Response(content=b"", status_code=status_code, headers=headers, media_type=media_type)

    async def stream_generator():
        try:
            async for chunk in storage.stream_file(
                folder_name=folder_name,
                msg_ids=record.msg_ids,
                start=start,
                end=end,
                filename=file_id,
                file_hash=record.hash or "",
                file_size=total_size,
            ):
                yield chunk
        except (asyncio.CancelledError, GeneratorExit):
            return
        except Exception as exc:
            log.warning("SYSTEM: Preview stream error for %s: %s", file_id, exc)
            return

    return StreamingResponse(
        stream_generator(),
        status_code=status_code,
        headers=headers,
        media_type=media_type,
    )


@router.delete("/folders/{folder_id:int}/files/{file_id:path}")
async def delete_file(folder_id: int, file_id: str, request: Request, permanent: int = 0):
    """Moves a file to Trash by default, or permanently deletes from Telegram when permanent=1."""
    storage, owner, db = _get_context(request)
    folder = db.get_folder_by_id(folder_id, owner, include_trashed=True)
    if not folder:
        raise HTTPException(status_code=404, detail=f"Folder with id '{folder_id}' not found")
    folder_name = folder.name

    record = db.get_file(file_id, folder_name, owner, include_trashed=True)
    if not record:
        raise HTTPException(status_code=404, detail="File not found")

    if not permanent:
        db.trash_file(file_id, folder_name, owner)
        return {"message": "Moved to Trash", "trashed": True}

    try:
        if record.msg_ids:
            await storage.delete_file(folder_name, record.msg_ids)
        db.delete_file(file_id, folder_name, owner)
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("Delete failed for %s", file_id)
        raise HTTPException(status_code=500, detail=f"Delete failed: {exc}")

    return {"message": "File permanently deleted", "trashed": False}


# ──────────────────────────────────────────────────────────────
#  Cover-art thumbnails, file peek & archive entry inspection
# ──────────────────────────────────────────────────────────────
LAZY_THUMB_MAX_BYTES = 50 * 1024 * 1024   # 50 MB cap for lazy thumbnail fetch
LAZY_ARCHIVE_MAX_BYTES = 80 * 1024 * 1024  # 80 MB cap for lazy archive listing


async def _ensure_local_file_for_inspection(storage, folder_name: str, record, file_id: str, max_bytes: int) -> tuple[Optional[Path], bool]:
    """Return (local_path, should_unlink) for a stored file, downloading only if needed."""
    from core.thumbnails import find_existing_local_source, materialize_bytes_from_storage

    existing = find_existing_local_source(file_id, record.hash or "", record.size)
    if existing is not None:
        return existing, False

    if record.size > max_bytes:
        return None, False

    data = await materialize_bytes_from_storage(storage, folder_name, record, file_id)
    if not data:
        return None, False

    safe_suffix = "".join(Path(file_id).suffixes[-2:]) if Path(file_id).suffix else ""
    tmp_path = TEMP_DIR / f"inspect_{uuid4().hex}{safe_suffix}"
    tmp_path.write_bytes(data)
    return tmp_path, True


@router.get("/folders/{folder_id:int}/thumbnail/{file_id:path}")
async def get_thumbnail(folder_id: int, file_id: str, request: Request, hq: int = 0):
    """Return cached cover-art thumbnail (or lazily generate and cache it)."""
    from core.thumbnails import (
        IMAGE_EXTS, SVG_EXTS, VIDEO_EXTS, AUDIO_EXTS, PDF_EXTS, OFFICE_EXTS,
        cache_key, extract_video_first_frame_from_storage, find_cached_thumbnail,
        find_existing_local_source, get_gen_lock, has_none_sentinel,
        pregenerate_artifacts, thumb_paths,
    )

    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    record = db.get_file(file_id, folder.name, owner)
    if not record:
        raise HTTPException(status_code=404, detail="File not found")

    ext = Path(file_id).suffix.lower()
    if ext not in (IMAGE_EXTS | SVG_EXTS | VIDEO_EXTS | AUDIO_EXTS | PDF_EXTS | OFFICE_EXTS):
        return Response(status_code=204)

    key = cache_key(record.hash or "", file_id)
    cached = find_cached_thumbnail(key, hq=bool(hq))
    if cached:
        media = "image/svg+xml" if cached.suffix == ".svg" else "image/webp"
        return FileResponse(cached, media_type=media, headers={"Cache-Control": "public, max-age=86400"})

    if has_none_sentinel(key):
        return Response(status_code=204)

    if not record.msg_ids or record.size == 0:
        return Response(status_code=204)

    lock = get_gen_lock(key)
    async with lock:
        cached = find_cached_thumbnail(key, hq=bool(hq))
        if cached:
            media = "image/svg+xml" if cached.suffix == ".svg" else "image/webp"
            return FileResponse(cached, media_type=media, headers={"Cache-Control": "public, max-age=86400"})
        if has_none_sentinel(key):
            return Response(status_code=204)

        if ext in VIDEO_EXTS:
            dest_webp, _, none_p = thumb_paths(key)
            local_vid = find_existing_local_source(file_id, record.hash or "", record.size)
            if local_vid is not None:
                await asyncio.to_thread(
                    pregenerate_artifacts, local_vid, file_id, record.hash or "", TEXT_EXTENSIONS
                )
            else:
                await extract_video_first_frame_from_storage(
                    storage, folder.name, record, file_id, dest_webp
                )
            cached = find_cached_thumbnail(key, hq=bool(hq))
            if cached:
                return FileResponse(cached, media_type="image/webp", headers={"Cache-Control": "public, max-age=86400"})
            none_p.touch(exist_ok=True)
            return Response(status_code=204)

        local_path, should_unlink = await _ensure_local_file_for_inspection(
            storage, folder.name, record, file_id, LAZY_THUMB_MAX_BYTES
        )
        if local_path is None:
            return Response(status_code=204)
        try:
            await asyncio.to_thread(
                pregenerate_artifacts, local_path, file_id, record.hash or "", TEXT_EXTENSIONS
            )
        finally:
            if should_unlink:
                local_path.unlink(missing_ok=True)

        cached = find_cached_thumbnail(key, hq=bool(hq))
        if cached:
            media = "image/svg+xml" if cached.suffix == ".svg" else "image/webp"
            return FileResponse(cached, media_type=media, headers={"Cache-Control": "public, max-age=86400"})

        _, _, none_p = thumb_paths(key)
        if ext in AUDIO_EXTS:
            none_p.touch(exist_ok=True)
        return Response(status_code=204)


@router.post("/folders/{folder_id:int}/thumbnail/{file_id:path}")
async def upload_thumbnail(
    folder_id: int,
    file_id: str,
    request: Request,
    file: UploadFile = File(...),
):
    """Store a browser-captured cover thumbnail (e.g. from video frame playback)."""
    from core.thumbnails import save_uploaded_thumbnail

    _, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    record = db.get_file(file_id, folder.name, owner)
    if not record:
        raise HTTPException(status_code=404, detail="File not found")

    raw = await file.read(512 * 1024 + 1)
    if len(raw) > 512 * 1024:
        raise HTTPException(status_code=413, detail="Thumbnail too large")

    saved = await asyncio.to_thread(save_uploaded_thumbnail, raw, record.hash or "", file_id)
    if not saved:
        raise HTTPException(status_code=400, detail="Invalid thumbnail image")
    return {"status": "cached"}


@router.get("/folders/{folder_id:int}/peek/{file_id:path}")
async def peek_file(folder_id: int, file_id: str, request: Request):
    """Return lightweight content preview metadata: text lines, audio tags, slides, or archive entries."""
    from core.thumbnails import (
        AUDIO_EXTS, OFFICE_EXTS, SNIPPET_MAX_BYTES, cache_key, extract_text_peek_from_bytes,
        get_archive_kind, get_gen_lock, materialize_bytes_from_storage,
        pregenerate_artifacts, read_peek_cache, write_peek_cache,
    )

    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    record = db.get_file(file_id, folder.name, owner)
    if not record:
        raise HTTPException(status_code=404, detail="File not found")

    key = cache_key(record.hash or "", file_id)
    cached = read_peek_cache(key)
    if cached is not None:
        return cached

    ext = Path(file_id).suffix.lower()
    is_text = ext in TEXT_EXTENSIONS or ext == ""
    is_archive = get_archive_kind(file_id) is not None
    is_audio = ext in AUDIO_EXTS
    is_office = ext in OFFICE_EXTS
    is_video = ext in VIDEO_TYPES

    if is_video:
        from core.thumbnails import extract_video_first_frame_from_storage, find_existing_local_source, thumb_paths
        local_vid = find_existing_local_source(file_id, record.hash or "", record.size)
        dest_webp, _, _ = thumb_paths(key)
        if local_vid is not None:
            await asyncio.to_thread(
                pregenerate_artifacts, local_vid, file_id, record.hash or "", TEXT_EXTENSIONS
            )
        else:
            await extract_video_first_frame_from_storage(
                storage, folder.name, record, file_id, dest_webp
            )
        return read_peek_cache(key) or {"kind": "video"}

    if not (is_text or is_archive or is_audio or is_office):
        return {"kind": "none"}

    if not record.msg_ids or record.size == 0:
        return {"kind": "text", "language": "Empty", "lines": [], "sample_lines": 0, "truncated": False} if is_text else {"kind": "none"}

    lock = get_gen_lock(key)
    async with lock:
        cached = read_peek_cache(key)
        if cached is not None:
            return cached

        if is_text:
            raw = await materialize_bytes_from_storage(
                storage, folder.name, record, file_id, max_bytes=SNIPPET_MAX_BYTES
            )
            peek = extract_text_peek_from_bytes(raw, file_id)
            write_peek_cache(key, peek)
            return peek

        max_cap = LAZY_ARCHIVE_MAX_BYTES if (is_archive or is_office) else LAZY_THUMB_MAX_BYTES
        local_path, should_unlink = await _ensure_local_file_for_inspection(
            storage, folder.name, record, file_id, max_cap
        )
        if local_path is None:
            return {
                "kind": "archive" if is_archive else ("office" if is_office else "audio"),
                "too_large_for_peek": True,
                "entries": [],
                "total_entries": 0,
                "total_uncompressed": 0,
            }
        try:
            await asyncio.to_thread(
                pregenerate_artifacts, local_path, file_id, record.hash or "", TEXT_EXTENSIONS
            )
        finally:
            if should_unlink:
                local_path.unlink(missing_ok=True)

        return read_peek_cache(key) or {"kind": "none"}


@router.get("/folders/{folder_id:int}/archive-entry/{file_id:path}")
async def read_archive_entry(
    folder_id: int,
    file_id: str,
    request: Request,
    entry: str,
    download: int = 0,
):
    """Stream/preview a single entry inside a .zip, .tar*, or .7z archive."""
    from core.thumbnails import extract_archive_entry_bytes, get_archive_kind

    storage, owner, db = _get_context(request)
    folder = _resolve_folder(db, folder_id, owner)
    record = db.get_file(file_id, folder.name, owner)
    if not record:
        raise HTTPException(status_code=404, detail="Archive not found")

    if not get_archive_kind(file_id):
        raise HTTPException(status_code=400, detail="Unsupported archive format")

    local_path, should_unlink = await _ensure_local_file_for_inspection(
        storage, folder.name, record, file_id, LAZY_ARCHIVE_MAX_BYTES
    )
    if local_path is None:
        raise HTTPException(status_code=413, detail="Archive is larger than 80 MB; download the full archive instead.")

    try:
        data = await asyncio.to_thread(extract_archive_entry_bytes, local_path, file_id, entry)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Entry not found in archive")
    except IsADirectoryError:
        raise HTTPException(status_code=400, detail="Cannot preview a directory entry")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    finally:
        if should_unlink:
            local_path.unlink(missing_ok=True)

    entry_name = Path(entry).name or "entry"
    quoted = quote(entry_name)
    ascii_name = entry_name.encode("ascii", "ignore").decode("ascii").replace('"', "") or "entry"

    if download:
        media_type = "application/octet-stream"
        disp = "attachment"
    else:
        media_type = _get_media_type(entry_name)
        disp = "inline"

    return Response(
        content=data,
        media_type=media_type,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": f'{disp}; filename="{ascii_name}"; filename*=UTF-8\'\'{quoted}',
        },
    )
