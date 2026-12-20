"""
folder_routes.py – Folder CRUD endpoints for Telegram Drive.

Each folder maps to a private Telegram channel prefixed with TGDrive_.
Uses the StorageProvider abstraction.
Supports hierarchical sub-folders: each folder has an optional parent_id.
When a sub-folder is created, the bot posts a link message in the parent channel.
"""

import logging
from pathlib import Path

from fastapi import APIRouter, Request, HTTPException

from api.auth_routes import require_auth
from storage.database import FolderRecord

log = logging.getLogger(__name__)

router = APIRouter()

_PEEK_VISUAL_EXTS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".bmp", ".svg",
    ".mp4", ".mov", ".webm", ".mkv", ".m4v", ".pdf", ".ppt", ".pptx", ".doc", ".docx",
}


def _file_peek_duration(file_hash: str, file_path: str) -> str:
    try:
        from core.thumbnails import cache_key, read_peek_cache
        data = read_peek_cache(cache_key(file_hash or "", file_path))
        if data and data.get("duration_str"):
            return data["duration_str"]
    except Exception:
        pass
    return ""


def _serialize_file(f, folder_id_by_name: dict) -> dict:
    return {
        "id": f.path,
        "name": f.path,
        "size": f.size,
        "folder": f.folder,
        "folder_id": folder_id_by_name.get(f.folder),
        "chunks": f.chunks,
        "timestamp": f.timestamp,
        "last_opened_at": f.last_opened_at,
        "is_starred": bool(getattr(f, "is_starred", False)),
        "is_trashed": bool(getattr(f, "is_trashed", False)),
        "trashed_at": getattr(f, "trashed_at", None),
        "hash": f.hash,
        "duration_str": _file_peek_duration(f.hash, f.path),
    }


def _build_folder_cards(folders: list, all_folders: list, all_files: list) -> list:
    folder_id_by_name = {fl.name: fl.id for fl in all_folders}
    sub_counts: dict[int, int] = {}
    for fl in all_folders:
        if fl.parent_id is not None:
            sub_counts[fl.parent_id] = sub_counts.get(fl.parent_id, 0) + 1

    files_by_folder: dict[str, list] = {}
    for fi in all_files:
        files_by_folder.setdefault(fi.folder, []).append(fi)

    cards = []
    for f in folders:
        folder_files = files_by_folder.get(f.name, [])
        # Pick up to 2 visual/cover files for folder strip peeking thumbnails
        visual = [
            fi for fi in sorted(folder_files, key=lambda x: x.timestamp or 0, reverse=True)
            if Path(fi.path).suffix.lower() in _PEEK_VISUAL_EXTS
        ]
        if len(visual) < 2:
            for fi in folder_files:
                if fi not in visual:
                    visual.append(fi)
                if len(visual) >= 2:
                    break
        peek_files = [
            {
                "id": fi.path,
                "name": fi.path,
                "folder_id": f.id,
                "hash": fi.hash,
            }
            for fi in visual[:2]
        ]
        cards.append({
            "id": f.id,
            "name": f.name,
            "channel_id": f.channel_id,
            "parent_id": f.parent_id,
            "is_pinned": bool(getattr(f, "is_pinned", False)),
            "color": getattr(f, "color", "stone") or "stone",
            "file_count": len(folder_files),
            "subfolder_count": sub_counts.get(f.id, 0),
            "peek_files": peek_files,
        })
    return cards


def _get_context(request: Request):
    """Extract storage, owner, and DB."""
    owner = require_auth(request)
    storage = request.app.state.storage
    db = request.app.state.db
    return storage, owner, db


@router.get("/folders")
async def list_folders(request: Request, parent_id: int = None):
    """
    List folders. If parent_id is given, return only children of that folder.
    If parent_id is None, return root-level folders.
    """
    storage, owner, db = _get_context(request)

    folders = db.get_child_folders(parent_id, owner)

    # If root and DB is empty (first time), ensure default folder exists
    # storage.list_folders() reads from DB so it can't be used as a fallback
    if parent_id is None and not folders:
        try:
            from config.settings import DEFAULT_FOLDER_NAME
            channel_id = 0
            if hasattr(storage, '_storage_channel_id') and storage._storage_channel_id:
                channel_id = storage._storage_channel_id
            db.upsert_folder(FolderRecord(
                name=DEFAULT_FOLDER_NAME,
                channel_id=channel_id,
                owner=owner,
                parent_id=None,
            ))
            folders = db.get_child_folders(None, owner)
        except Exception as exc:
            log.warning("SYSTEM: Failed to ensure default folder: %s", exc)

    return [
        {
            "id": f.id,
            "name": f.name,
            "channel_id": f.channel_id,
            "parent_id": f.parent_id,
        }
        for f in folders
    ]


@router.get("/folders/all")
async def list_all_folders(request: Request):
    """Return all folders for the current owner (powers sidebar tree & Miller columns)."""
    _, owner, db = _get_context(request)
    folders = db.get_all_folders(owner)
    return [
        {
            "id": f.id,
            "name": f.name,
            "channel_id": f.channel_id,
            "parent_id": f.parent_id,
        }
        for f in folders
    ]


@router.get("/library")
async def get_library_overview(request: Request):
    """Overview endpoint powering the Everything library view."""
    storage, owner, db = _get_context(request)

    all_folders = db.get_all_folders(owner)
    if not all_folders:
        try:
            from config.settings import DEFAULT_FOLDER_NAME
            channel_id = getattr(storage, "_storage_channel_id", 0) or 0
            db.upsert_folder(FolderRecord(
                name=DEFAULT_FOLDER_NAME,
                channel_id=channel_id,
                owner=owner,
                parent_id=None,
            ))
            all_folders = db.get_all_folders(owner)
        except Exception as exc:
            log.warning("SYSTEM: Failed to ensure default folder: %s", exc)

    all_files = db.get_all_files(owner)
    folder_id_by_name = {f.name: f.id for f in all_folders}
    root_folders = [f for f in all_folders if f.parent_id is None]
    folder_cards = _build_folder_cards(root_folders, all_folders, all_files)

    sorted_files = sorted(all_files, key=lambda f: f.timestamp or 0.0, reverse=True)
    trashed_count = len(db.get_trashed_files(owner)) + len(db.get_trashed_folders(owner))

    return {
        "total_files": len(all_files),
        "total_folders": len(all_folders),
        "trashed_count": trashed_count,
        "folders": folder_cards,
        "files": [_serialize_file(f, folder_id_by_name) for f in sorted_files],
    }


@router.get("/folders/view")
async def get_folder_view(request: Request, folder_id: int = None):
    """Single-roundtrip endpoint returning breadcrumbs, child folders, and files."""
    storage, owner, db = _get_context(request)

    all_folders = db.get_all_folders(owner)
    all_files = db.get_all_files(owner)
    folder_id_by_name = {f.name: f.id for f in all_folders}
    trashed_count = len(db.get_trashed_files(owner)) + len(db.get_trashed_folders(owner))

    if folder_id is None:
        root_folders = [f for f in all_folders if f.parent_id is None]
        if not root_folders:
            try:
                from config.settings import DEFAULT_FOLDER_NAME
                channel_id = getattr(storage, "_storage_channel_id", 0) or 0
                db.upsert_folder(FolderRecord(
                    name=DEFAULT_FOLDER_NAME,
                    channel_id=channel_id,
                    owner=owner,
                    parent_id=None,
                ))
                all_folders = db.get_all_folders(owner)
                root_folders = [f for f in all_folders if f.parent_id is None]
            except Exception as exc:
                log.warning("SYSTEM: Failed to ensure default folder: %s", exc)
        return {
            "folder_id": None,
            "breadcrumbs": [],
            "folders": _build_folder_cards(root_folders, all_folders, all_files),
            "files": [],
            "trashed_count": trashed_count,
        }

    folder = db.get_folder_by_id(folder_id, owner)
    if not folder:
        raise HTTPException(status_code=404, detail=f"Folder with id '{folder_id}' not found")

    breadcrumbs = db.get_folder_path(folder_id, owner)
    child_folders = [f for f in all_folders if f.parent_id == folder_id]
    files = sorted(
        [f for f in all_files if f.folder == folder.name],
        key=lambda f: f.timestamp or 0.0,
        reverse=True,
    )

    return {
        "folder_id": folder_id,
        "folder_name": folder.name,
        "breadcrumbs": [{"id": f.id, "name": f.name} for f in breadcrumbs],
        "folders": _build_folder_cards(child_folders, all_folders, all_files),
        "files": [_serialize_file(f, folder_id_by_name) for f in files],
        "trashed_count": trashed_count,
    }


@router.get("/folders/{folder_id:int}/path")
async def get_folder_path(folder_id: int, request: Request):
    """Return the breadcrumb path from root to this folder."""
    _, owner, db = _get_context(request)

    path = db.get_folder_path(folder_id, owner)
    return [
        {
            "id": f.id,
            "name": f.name,
            "channel_id": f.channel_id,
            "parent_id": f.parent_id,
        }
        for f in path
    ]


@router.post("/folders")
async def create_folder(request: Request):
    """Create a new folder, optionally as a child of parent_id."""
    storage, owner, db = _get_context(request)

    body = await request.json()
    name = body.get("name", "").strip()
    parent_id = body.get("parent_id", None)  # None = root folder

    if not name:
        raise HTTPException(status_code=400, detail="Folder name required")

    existing = db.get_folder(name, owner, parent_id=parent_id)
    if existing:
        raise HTTPException(status_code=409, detail="Folder already exists")

    try:
        result = await storage.create_folder(name)
        folder_id = db.upsert_folder(FolderRecord(
            name=name,
            channel_id=result["channel_id"],
            owner=owner,
            parent_id=parent_id,
        ))

        # If this is a sub-folder, post a link message in the parent channel
        if parent_id is not None:
            parent = db.get_folder_by_id(parent_id, owner)
            if parent:
                try:
                    link = await storage.get_channel_link(name)
                    await storage.send_message(
                        parent.name,
                        f"📁 Sub-folder: {name}\n🔗 {link}"
                    )
                except Exception as link_err:
                    log.warning(
                        "SYSTEM: Could not post sub-folder link in parent channel: %s",
                        link_err,
                    )

        return {
            "message": f"Folder '{name}' created",
            "id": folder_id,
            "name": name,
            "channel_id": result["channel_id"],
            "parent_id": parent_id,
        }
    except Exception as exc:
        log.exception("Failed to create folder %s", name)
        raise HTTPException(status_code=500, detail=f"Failed to create folder: {exc}")


@router.put("/folders/{folder_id:int}")
async def rename_folder(folder_id: int, request: Request):
    """Rename a folder by its ID."""
    storage, owner, db = _get_context(request)

    body = await request.json()
    new_name = body.get("name", "").strip()
    if not new_name:
        raise HTTPException(status_code=400, detail="New folder name required")

    existing = db.get_folder_by_id(folder_id, owner)
    if not existing:
        raise HTTPException(status_code=404, detail="Folder not found")

    try:
        await storage.rename_folder(existing.name, new_name)
        db.rename_folder(existing.name, new_name, owner)
        return {"message": f"Folder renamed to '{new_name}'"}
    except Exception as exc:
        log.exception("Failed to rename folder %s", existing.name)
        raise HTTPException(status_code=500, detail=f"Failed to rename: {exc}")


@router.patch("/folders/{folder_id:int}")
async def update_folder_meta(folder_id: int, request: Request):
    """Update folder pin/color metadata."""
    _, owner, db = _get_context(request)
    body = await request.json()
    ok = db.set_folder_meta(
        folder_id,
        owner,
        is_pinned=body.get("is_pinned"),
        color=body.get("color"),
    )
    if not ok:
        raise HTTPException(status_code=404, detail="Folder not found")
    return {"message": "Folder updated"}


@router.post("/folders/{folder_id:int}/restore")
async def restore_folder_endpoint(folder_id: int, request: Request):
    """Restore a trashed folder and its files."""
    _, owner, db = _get_context(request)
    if not db.restore_folder(folder_id, owner):
        raise HTTPException(status_code=404, detail="Folder not found")
    return {"message": "Folder restored"}


@router.delete("/folders/{folder_id:int}")
async def delete_folder(folder_id: int, request: Request, permanent: int = 0):
    """Move a folder to Trash (default) or permanently delete from Telegram when permanent=1."""
    storage, owner, db = _get_context(request)

    from config.settings import DEFAULT_FOLDER_NAME

    existing = db.get_folder_by_id(folder_id, owner, include_trashed=True)
    if not existing:
        raise HTTPException(status_code=404, detail="Folder not found")

    if existing.name == DEFAULT_FOLDER_NAME and existing.parent_id is None:
        raise HTTPException(status_code=400, detail="Cannot delete the default folder")

    if not permanent:
        db.trash_folder(folder_id, owner)
        return {"message": f"Folder '{existing.name}' moved to Trash", "trashed": True}

    # Permanent delete across all descendants
    desc_ids = db.get_descendant_folder_ids(folder_id, owner, include_trashed=True)
    all_folders = {f.id: f for f in db.get_all_folders(owner, include_trashed=True)}
    for did in reversed(desc_ids):
        target = all_folders.get(did)
        if not target:
            continue
        try:
            t_files = db.get_files_in_folder(target.name, owner, include_trashed=True)
            for tf in t_files:
                if tf.msg_ids:
                    await storage.delete_file(target.name, tf.msg_ids)
            await storage.delete_folder(target.name)
            db.delete_files_in_folder(target.name, owner)
            db.delete_folder(target.name, owner)
        except Exception as exc:
            log.warning("Failed permanent delete for folder %s: %s", target.name, exc)

    return {"message": f"Folder '{existing.name}' permanently deleted", "trashed": False}
