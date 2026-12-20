"""
database.py – SQLAlchemy persistence layer for Telegram Drive.

Supports both PostgreSQL (via DATABASE_URL) and SQLite (fallback for local dev).

Tables:
    files    – maps files to Telegram message IDs (folder-scoped)
    folders  – maps user folders to Telegram channel IDs
    users    – web app users (simple password auth)
"""

import json
import time
import logging
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from sqlalchemy import (
    create_engine,
    Boolean,
    Column,
    Integer,
    BigInteger,
    Float,
    String,
    Text,
    UniqueConstraint,
    MetaData,
    Table,
    inspect,
    text,
    select,
    delete,
    update,
    func,
)
from sqlalchemy.orm import Session, sessionmaker, declarative_base

from config.settings import DATABASE_URL, DB_PATH

log = logging.getLogger(__name__)

Base = declarative_base()


# ──────────────────────────────────────────────
# SQLAlchemy Models
# ──────────────────────────────────────────────
class FileModel(Base):
    __tablename__ = "files"
    id = Column(Integer, primary_key=True, autoincrement=True)
    path = Column(String, nullable=False)
    hash = Column(String, nullable=False)
    size = Column(BigInteger, nullable=False)
    chunks = Column(Integer, nullable=False)
    folder = Column(String, nullable=False)
    owner = Column(String, nullable=False, default="default")
    msg_ids = Column(Text, nullable=False)  # JSON array
    timestamp = Column(Float, nullable=False)
    is_starred = Column(Boolean, nullable=False, default=False)
    is_trashed = Column(Boolean, nullable=False, default=False)
    trashed_at = Column(Float, nullable=True)
    last_opened_at = Column(Float, nullable=True)
    __table_args__ = (
        UniqueConstraint("path", "folder", "owner", name="uq_file_path_folder_owner"),
    )


class FolderModel(Base):
    __tablename__ = "folders"
    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String, nullable=False)
    channel_id = Column(BigInteger, nullable=False)
    owner = Column(String, nullable=False, default="default")
    parent_id = Column(Integer, nullable=True, default=None)
    created_at = Column(Float, nullable=False)
    is_pinned = Column(Boolean, nullable=False, default=False)
    color = Column(String, nullable=False, default="stone")
    is_trashed = Column(Boolean, nullable=False, default=False)
    trashed_at = Column(Float, nullable=True)
    __table_args__ = (
        UniqueConstraint("name", "parent_id", "owner", name="uq_folder_name_parent_owner"),
    )


class UserModel(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True, autoincrement=True)
    username = Column(String, unique=True, nullable=False)
    password_hash = Column(String, nullable=False)
    created_at = Column(Float, nullable=False)


# ──────────────────────────────────────────────
# Data transfer objects (kept for backward compat)
# ──────────────────────────────────────────────
@dataclass
class FileRecord:
    """Represents a single synced file."""
    path: str
    hash: str
    size: int
    chunks: int
    folder: str
    owner: str = "default"
    msg_ids: List[int] = field(default_factory=list)
    timestamp: float = 0.0
    id: Optional[int] = None
    is_starred: bool = False
    is_trashed: bool = False
    trashed_at: Optional[float] = None
    last_opened_at: Optional[float] = None

    def msg_ids_json(self) -> str:
        return json.dumps(self.msg_ids)

    @staticmethod
    def from_model(m: FileModel) -> "FileRecord":
        return FileRecord(
            id=m.id,
            path=m.path,
            hash=m.hash,
            size=m.size,
            chunks=m.chunks,
            folder=m.folder,
            owner=m.owner,
            msg_ids=json.loads(m.msg_ids),
            timestamp=m.timestamp,
            is_starred=bool(getattr(m, "is_starred", False)),
            is_trashed=bool(getattr(m, "is_trashed", False)),
            trashed_at=getattr(m, "trashed_at", None),
            last_opened_at=getattr(m, "last_opened_at", None),
        )


@dataclass
class FolderRecord:
    """Represents a storage folder (Telegram channel)."""
    name: str
    channel_id: int
    owner: str = "default"
    parent_id: Optional[int] = None
    created_at: float = 0.0
    id: Optional[int] = None
    is_pinned: bool = False
    color: str = "stone"
    is_trashed: bool = False
    trashed_at: Optional[float] = None

    @staticmethod
    def from_model(m: FolderModel) -> "FolderRecord":
        return FolderRecord(
            id=m.id,
            name=m.name,
            channel_id=m.channel_id,
            owner=m.owner,
            parent_id=m.parent_id,
            created_at=m.created_at,
            is_pinned=bool(getattr(m, "is_pinned", False)),
            color=getattr(m, "color", None) or "stone",
            is_trashed=bool(getattr(m, "is_trashed", False)),
            trashed_at=getattr(m, "trashed_at", None),
        )


# ──────────────────────────────────────────────
# Database manager
# ──────────────────────────────────────────────
class Database:
    """SQLAlchemy-based database wrapper. Uses Postgres if DATABASE_URL is set, else SQLite."""

    def __init__(self) -> None:
        self._engine = None
        self._SessionLocal = None
        self._cache_lock = threading.RLock()
        self._folders_cache: Dict[str, List[FolderRecord]] = {}
        self._files_cache: Dict[str, List[FileRecord]] = {}

    def _invalidate_folders(self, owner: Optional[str] = None) -> None:
        with self._cache_lock:
            if owner is None:
                self._folders_cache.clear()
            else:
                self._folders_cache.pop(owner, None)

    def _invalidate_files(self, owner: Optional[str] = None) -> None:
        with self._cache_lock:
            if owner is None:
                self._files_cache.clear()
            else:
                self._files_cache.pop(owner, None)

    def connect(self) -> None:
        if DATABASE_URL:
            url = DATABASE_URL
            # Railway / Render sometimes provide postgres:// but SQLAlchemy needs postgresql://
            if url.startswith("postgres://"):
                url = url.replace("postgres://", "postgresql://", 1)
            log.info("SYSTEM: Connecting to PostgreSQL...")
            try:
                self._engine = create_engine(
                    url,
                    pool_pre_ping=True,
                    pool_size=12,
                    max_overflow=12,
                )
                self._SessionLocal = sessionmaker(bind=self._engine)
                Base.metadata.create_all(self._engine)
                self._ensure_schema_columns()
                log.info("SYSTEM: PostgreSQL connected and tables verified.")
                return
            except Exception as exc:
                log.error("SYSTEM: PostgreSQL connection failed: %s", exc)
                if self._engine:
                    self._engine.dispose()
                    self._engine = None
                raise RuntimeError(
                    "DATABASE_URL is configured but PostgreSQL connection failed. "
                    "Refusing SQLite fallback in production to prevent index drift. "
                    f"Original error: {exc}"
                ) from exc

        log.info("SYSTEM: No DATABASE_URL — using local SQLite at %s", DB_PATH)
        self._engine = create_engine(f"sqlite:///{DB_PATH}", connect_args={"check_same_thread": False})
        self._SessionLocal = sessionmaker(bind=self._engine)
        Base.metadata.create_all(self._engine)
        self._ensure_schema_columns()
        log.info("SYSTEM: SQLite database tables created/verified.")

    def _ensure_schema_columns(self) -> None:
        """Safely add new product columns to pre-existing SQLite/Postgres tables."""
        assert self._engine is not None
        insp = inspect(self._engine)
        is_pg = self._engine.dialect.name == "postgresql"
        bool_false = "BOOLEAN NOT NULL DEFAULT FALSE" if is_pg else "BOOLEAN NOT NULL DEFAULT 0"

        migrations = {
            "files": {
                "is_starred": bool_false,
                "is_trashed": bool_false,
                "trashed_at": "DOUBLE PRECISION" if is_pg else "FLOAT",
                "last_opened_at": "DOUBLE PRECISION" if is_pg else "FLOAT",
            },
            "folders": {
                "is_pinned": bool_false,
                "color": "VARCHAR NOT NULL DEFAULT 'stone'",
                "is_trashed": bool_false,
                "trashed_at": "DOUBLE PRECISION" if is_pg else "FLOAT",
            },
        }

        with self._engine.begin() as conn:
            for table_name, cols in migrations.items():
                if not insp.has_table(table_name):
                    continue
                existing = {c["name"] for c in insp.get_columns(table_name)}
                for col_name, col_ddl in cols.items():
                    if col_name not in existing:
                        conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_ddl}"))
                        log.info("SYSTEM: Migrated %s.%s", table_name, col_name)

    def close(self) -> None:
        if self._engine:
            self._engine.dispose()
            self._engine = None

    def _session(self) -> Session:
        assert self._SessionLocal is not None
        return self._SessionLocal()

    # --- Files CRUD ----------------------------------------------------------
    def upsert_file(self, record: FileRecord) -> None:
        with self._session() as session:
            existing = session.query(FileModel).filter_by(
                path=record.path, folder=record.folder, owner=record.owner
            ).first()
            if existing:
                existing.hash = record.hash
                existing.size = record.size
                existing.chunks = record.chunks
                existing.msg_ids = record.msg_ids_json()
                existing.timestamp = time.time()
                existing.is_trashed = False
                existing.trashed_at = None
            else:
                session.add(FileModel(
                    path=record.path,
                    hash=record.hash,
                    size=record.size,
                    chunks=record.chunks,
                    folder=record.folder,
                    owner=record.owner,
                    msg_ids=record.msg_ids_json(),
                    timestamp=time.time(),
                    is_starred=record.is_starred,
                    is_trashed=False,
                ))
            session.commit()
        self._invalidate_files(record.owner)

    def get_file(self, path: str, folder: str, owner: str, include_trashed: bool = False) -> Optional[FileRecord]:
        for f in self.get_all_files(owner, include_trashed=include_trashed):
            if f.path == path and f.folder == folder:
                return f
        return None

    def get_files_in_folder(self, folder: str, owner: str, include_trashed: bool = False) -> List[FileRecord]:
        return [f for f in self.get_all_files(owner, include_trashed=include_trashed) if f.folder == folder]

    def get_all_files(self, owner: str, include_trashed: bool = False) -> List[FileRecord]:
        with self._cache_lock:
            cached = self._files_cache.get(owner)
        if cached is None:
            with self._session() as session:
                models = session.query(FileModel).filter_by(
                    owner=owner
                ).order_by(FileModel.folder, FileModel.path).all()
                cached = [FileRecord.from_model(m) for m in models]
            with self._cache_lock:
                self._files_cache[owner] = cached
        if include_trashed:
            return list(cached)
        return [f for f in cached if not f.is_trashed]

    def get_trashed_files(self, owner: str) -> List[FileRecord]:
        return sorted(
            [f for f in self.get_all_files(owner, include_trashed=True) if f.is_trashed],
            key=lambda f: f.trashed_at or 0.0,
            reverse=True,
        )

    def get_starred_files(self, owner: str) -> List[FileRecord]:
        return [f for f in self.get_all_files(owner, include_trashed=False) if f.is_starred]

    def get_recent_files(self, owner: str, limit: int = 80) -> List[FileRecord]:
        files = self.get_all_files(owner, include_trashed=False)
        files.sort(key=lambda f: max(f.last_opened_at or 0.0, f.timestamp or 0.0), reverse=True)
        return files[:limit]

    def star_file(self, path: str, folder: str, owner: str, starred: bool) -> bool:
        with self._session() as session:
            m = session.query(FileModel).filter_by(path=path, folder=folder, owner=owner).first()
            if not m:
                return False
            m.is_starred = bool(starred)
            session.commit()
        self._invalidate_files(owner)
        return True

    def touch_file_opened(self, path: str, folder: str, owner: str) -> None:
        with self._session() as session:
            m = session.query(FileModel).filter_by(path=path, folder=folder, owner=owner).first()
            if m:
                m.last_opened_at = time.time()
                session.commit()
                self._invalidate_files(owner)

    def rename_file(self, path: str, folder: str, owner: str, new_path: str) -> bool:
        with self._session() as session:
            conflict = session.query(FileModel).filter_by(path=new_path, folder=folder, owner=owner).first()
            if conflict:
                raise ValueError(f"A file named '{new_path}' already exists in '{folder}'")
            m = session.query(FileModel).filter_by(path=path, folder=folder, owner=owner).first()
            if not m:
                return False
            m.path = new_path
            session.commit()
        self._invalidate_files(owner)
        return True

    def move_file(self, path: str, src_folder: str, dst_folder: str, owner: str) -> bool:
        if src_folder == dst_folder:
            return True
        with self._session() as session:
            conflict = session.query(FileModel).filter_by(path=path, folder=dst_folder, owner=owner).first()
            if conflict:
                raise ValueError(f"A file named '{path}' already exists in '{dst_folder}'")
            m = session.query(FileModel).filter_by(path=path, folder=src_folder, owner=owner).first()
            if not m:
                return False
            m.folder = dst_folder
            session.commit()
        self._invalidate_files(owner)
        return True

    def trash_file(self, path: str, folder: str, owner: str) -> bool:
        with self._session() as session:
            m = session.query(FileModel).filter_by(path=path, folder=folder, owner=owner).first()
            if not m:
                return False
            m.is_trashed = True
            m.trashed_at = time.time()
            session.commit()
        self._invalidate_files(owner)
        return True

    def restore_file(self, path: str, folder: str, owner: str) -> bool:
        with self._session() as session:
            m = session.query(FileModel).filter_by(path=path, folder=folder, owner=owner).first()
            if not m:
                return False
            m.is_trashed = False
            m.trashed_at = None
            session.commit()
            # Ensure target folder is also restored if it was trashed
            fm = session.query(FolderModel).filter_by(name=folder, owner=owner).first()
            if fm and fm.is_trashed:
                fm.is_trashed = False
                fm.trashed_at = None
                session.commit()
        self._invalidate_files(owner)
        self._invalidate_folders(owner)
        return True

    def delete_file(self, path: str, folder: str, owner: str) -> None:
        with self._session() as session:
            session.query(FileModel).filter_by(
                path=path, folder=folder, owner=owner
            ).delete()
            session.commit()
        self._invalidate_files(owner)

    def delete_files_in_folder(self, folder: str, owner: str) -> None:
        with self._session() as session:
            session.query(FileModel).filter_by(
                folder=folder, owner=owner
            ).delete()
            session.commit()
        self._invalidate_files(owner)

    def get_total_storage(self, owner: str) -> int:
        return sum(f.size for f in self.get_all_files(owner))

    # --- Folders CRUD --------------------------------------------------------
    def upsert_folder(self, record: FolderRecord) -> None:
        with self._session() as session:
            existing = session.query(FolderModel).filter_by(
                name=record.name, parent_id=record.parent_id, owner=record.owner
            ).first()
            if existing:
                existing.channel_id = record.channel_id
                existing.is_trashed = False
                existing.trashed_at = None
            else:
                session.add(FolderModel(
                    name=record.name,
                    channel_id=record.channel_id,
                    owner=record.owner,
                    parent_id=record.parent_id,
                    created_at=time.time(),
                    is_pinned=record.is_pinned,
                    color=record.color or "stone",
                    is_trashed=False,
                ))
            session.commit()
            if existing:
                folder_id = existing.id
            else:
                created = session.query(FolderModel).filter_by(
                    name=record.name, parent_id=record.parent_id, owner=record.owner
                ).first()
                folder_id = created.id if created else None
        self._invalidate_folders(record.owner)
        return folder_id

    def get_folder(self, name: str, owner: str, parent_id: Optional[int] = None, include_trashed: bool = False) -> Optional[FolderRecord]:
        for f in self.get_all_folders(owner, include_trashed=include_trashed):
            if f.name == name and f.parent_id == parent_id:
                return f
        return None

    def get_folder_by_id(self, folder_id: int, owner: str, include_trashed: bool = False) -> Optional[FolderRecord]:
        for f in self.get_all_folders(owner, include_trashed=include_trashed):
            if f.id == folder_id:
                return f
        return None

    def get_child_folders(self, parent_id: Optional[int], owner: str, include_trashed: bool = False) -> List[FolderRecord]:
        """Get all direct child folders of the given parent."""
        return [f for f in self.get_all_folders(owner, include_trashed=include_trashed) if f.parent_id == parent_id]

    def get_descendant_folder_ids(self, folder_id: int, owner: str, include_trashed: bool = True) -> List[int]:
        folders = self.get_all_folders(owner, include_trashed=include_trashed)
        by_parent: Dict[Optional[int], List[int]] = {}
        for f in folders:
            by_parent.setdefault(f.parent_id, []).append(f.id)
        result = []
        stack = [folder_id]
        seen = set()
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            result.append(cur)
            stack.extend(by_parent.get(cur, []))
        return result

    def get_folder_path(self, folder_id: int, owner: str) -> List[FolderRecord]:
        """Return the full path from root to the given folder (breadcrumb chain)."""
        by_id = {f.id: f for f in self.get_all_folders(owner, include_trashed=True)}
        path = []
        current_id = folder_id
        seen = set()
        while current_id is not None and current_id not in seen:
            seen.add(current_id)
            folder = by_id.get(current_id)
            if folder is None:
                break
            path.append(folder)
            current_id = folder.parent_id
        path.reverse()
        return path

    def get_all_folders(self, owner: str, include_trashed: bool = False) -> List[FolderRecord]:
        with self._cache_lock:
            cached = self._folders_cache.get(owner)
        if cached is None:
            with self._session() as session:
                models = session.query(FolderModel).filter_by(
                    owner=owner
                ).order_by(FolderModel.name).all()
                cached = [FolderRecord.from_model(m) for m in models]
            with self._cache_lock:
                self._folders_cache[owner] = cached
        if include_trashed:
            return list(cached)
        return [f for f in cached if not f.is_trashed]

    def get_trashed_folders(self, owner: str) -> List[FolderRecord]:
        return sorted(
            [f for f in self.get_all_folders(owner, include_trashed=True) if f.is_trashed],
            key=lambda f: f.trashed_at or 0.0,
            reverse=True,
        )

    def set_folder_meta(
        self,
        folder_id: int,
        owner: str,
        is_pinned: Optional[bool] = None,
        color: Optional[str] = None,
    ) -> bool:
        with self._session() as session:
            m = session.query(FolderModel).filter_by(id=folder_id, owner=owner).first()
            if not m:
                return False
            if is_pinned is not None:
                m.is_pinned = bool(is_pinned)
            if color is not None:
                m.color = color
            session.commit()
        self._invalidate_folders(owner)
        return True

    def trash_folder(self, folder_id: int, owner: str) -> bool:
        desc_ids = self.get_descendant_folder_ids(folder_id, owner, include_trashed=True)
        if not desc_ids:
            return False
        now = time.time()
        with self._session() as session:
            folders = session.query(FolderModel).filter(
                FolderModel.id.in_(desc_ids),
                FolderModel.owner == owner,
            ).all()
            folder_names = [f.name for f in folders]
            for f in folders:
                f.is_trashed = True
                f.trashed_at = now
            if folder_names:
                session.query(FileModel).filter(
                    FileModel.folder.in_(folder_names),
                    FileModel.owner == owner,
                    FileModel.is_trashed == False,
                ).update({"is_trashed": True, "trashed_at": now}, synchronize_session=False)
            session.commit()
        self._invalidate_folders(owner)
        self._invalidate_files(owner)
        return True

    def restore_folder(self, folder_id: int, owner: str) -> bool:
        desc_ids = self.get_descendant_folder_ids(folder_id, owner, include_trashed=True)
        if not desc_ids:
            return False
        with self._session() as session:
            folders = session.query(FolderModel).filter(
                FolderModel.id.in_(desc_ids),
                FolderModel.owner == owner,
            ).all()
            folder_names = [f.name for f in folders]
            for f in folders:
                f.is_trashed = False
                f.trashed_at = None
            if folder_names:
                session.query(FileModel).filter(
                    FileModel.folder.in_(folder_names),
                    FileModel.owner == owner,
                ).update({"is_trashed": False, "trashed_at": None}, synchronize_session=False)
            session.commit()
        self._invalidate_folders(owner)
        self._invalidate_files(owner)
        return True

    def delete_folder(self, name: str, owner: str) -> None:
        with self._session() as session:
            session.query(FolderModel).filter_by(
                name=name, owner=owner
            ).delete()
            session.commit()
        self._invalidate_folders(owner)

    def rename_folder(self, old_name: str, new_name: str, owner: str) -> None:
        with self._session() as session:
            session.query(FolderModel).filter_by(
                name=old_name, owner=owner
            ).update({"name": new_name})
            session.query(FileModel).filter_by(
                folder=old_name, owner=owner
            ).update({"folder": new_name})
            session.commit()
        self._invalidate_folders(owner)
        self._invalidate_files(owner)

    # --- Users CRUD ----------------------------------------------------------
    def create_user(self, username: str, password_hash: str) -> None:
        with self._session() as session:
            existing = session.query(UserModel).filter_by(username=username).first()
            if existing:
                existing.password_hash = password_hash
            else:
                session.add(UserModel(
                    username=username,
                    password_hash=password_hash,
                    created_at=time.time(),
                ))
            session.commit()

    def get_user(self, username: str) -> Optional[UserModel]:
        with self._session() as session:
            return session.query(UserModel).filter_by(username=username).first()

    # --- Bulk operations (for DB rebuild) ------------------------------------
    def clear_owner_data(self, owner: str) -> None:
        """Clear all files and folders for an owner (before rebuild)."""
        with self._session() as session:
            session.query(FileModel).filter_by(owner=owner).delete()
            session.query(FolderModel).filter_by(owner=owner).delete()
            session.commit()
        self._invalidate_folders(owner)
        self._invalidate_files(owner)
