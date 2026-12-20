"""
thumbnails.py – Cover-art thumbnail generation, file peeking, Office/PPT inspection, and archive browsing.

Generates and caches lightweight previews under `TEMP_DIR / "thumb_cache"` keyed
by content hash so browsing folders never re-downloads files from Telegram:
  - Images: EXIF-oriented WebP cover thumbnails (max 480px)
  - PDFs: Page-1 rendered WebP cover via PyMuPDF
  - Videos: Keyframe WebP cover via ffmpeg or macOS qlmanage (with client fallback)
  - Audio: Embedded album art + ID3/MP4/FLAC/OGG tag metadata
  - Office / PowerPoint (.ppt, .pptx, .doc, .docx, .rtf, .odt): Cover thumbnails + slide/text extraction
  - Text/Code: Opening snippet lines + language metadata for live card cover art
  - Archives (.zip, .tar*, .7z): File manifest listing & single-entry extraction
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import itertools
import json
import logging
import re
import shutil
import subprocess
import tarfile
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from config.settings import TEMP_DIR

log = logging.getLogger(__name__)

THUMB_CACHE_DIR: Path = TEMP_DIR / "thumb_cache"
THUMB_CACHE_DIR.mkdir(parents=True, exist_ok=True)

THUMB_MAX_SIZE = 480
SNIPPET_MAX_BYTES = 24 * 1024
SNIPPET_MAX_LINES = 14
ARCHIVE_MAX_ENTRIES = 1000
ARCHIVE_EXTRACT_LIMIT = 50 * 1024 * 1024  # 50 MB max single entry preview

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".bmp", ".ico", ".tiff", ".tif",
}
SVG_EXTS = {".svg"}
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi", ".flv", ".wmv", ".mpeg", ".mpg", ".3gp"}
AUDIO_EXTS = {".mp3", ".m4a", ".flac", ".ogg", ".oga", ".opus", ".wav", ".aac"}
PDF_EXTS = {".pdf"}
OFFICE_EXTS = {".ppt", ".pptx", ".doc", ".docx", ".xls", ".xlsx", ".odt", ".ods", ".odp", ".rtf"}
ARCHIVE_EXTS = {".zip", ".tar", ".tgz", ".gz", ".bz2", ".xz", ".7z"}

LANGUAGE_MAP = {
    ".py": "Python", ".pyw": "Python", ".js": "JavaScript", ".mjs": "JavaScript",
    ".cjs": "JavaScript", ".jsx": "JSX", ".ts": "TypeScript", ".tsx": "TSX",
    ".rs": "Rust", ".go": "Go", ".java": "Java", ".kt": "Kotlin", ".swift": "Swift",
    ".c": "C", ".h": "C Header", ".cpp": "C++", ".cc": "C++", ".hpp": "C++",
    ".cs": "C#", ".rb": "Ruby", ".php": "PHP", ".html": "HTML", ".htm": "HTML",
    ".css": "CSS", ".scss": "SCSS", ".json": "JSON", ".jsonl": "JSONL",
    ".yaml": "YAML", ".yml": "YAML", ".toml": "TOML", ".xml": "XML",
    ".md": "Markdown", ".markdown": "Markdown", ".csv": "CSV", ".tsv": "TSV",
    ".sql": "SQL", ".sh": "Shell", ".bash": "Bash", ".zsh": "Zsh",
    ".txt": "Plain Text", ".log": "Log", ".env": "Env", ".ini": "INI",
}

_GEN_LOCKS: Dict[str, asyncio.Lock] = {}
_TELEGRAM_FETCH_SEM = asyncio.Semaphore(2)


def get_gen_lock(key: str) -> asyncio.Lock:
    lock = _GEN_LOCKS.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _GEN_LOCKS[key] = lock
    return lock


def cache_key(file_hash: str, file_id: str) -> str:
    """Stable filesystem-safe cache key based on content hash or file_id."""
    if file_hash:
        clean = "".join(c for c in file_hash if c.isalnum())[:24]
        if clean:
            return clean
    return hashlib.sha256(file_id.encode("utf-8", errors="ignore")).hexdigest()[:24]


def _is_tar_archive(filename: str) -> bool:
    lower = filename.lower()
    return (
        lower.endswith(".tar")
        or lower.endswith(".tar.gz")
        or lower.endswith(".tgz")
        or lower.endswith(".tar.bz2")
        or lower.endswith(".tbz2")
        or lower.endswith(".tar.xz")
        or lower.endswith(".txz")
    )


def get_archive_kind(filename: str) -> Optional[str]:
    lower = filename.lower()
    if lower.endswith(".zip"):
        return "zip"
    if _is_tar_archive(lower):
        return "tar"
    if lower.endswith(".7z"):
        return "7z"
    return None


def thumb_paths(key: str) -> Tuple[Path, Path, Path]:
    """Return (webp_path, svg_path, none_sentinel_path)."""
    return (
        THUMB_CACHE_DIR / f"{key}.webp",
        THUMB_CACHE_DIR / f"{key}.svg",
        THUMB_CACHE_DIR / f"{key}.none",
    )


def hq_thumb_path(key: str) -> Path:
    return THUMB_CACHE_DIR / f"{key}.hq.webp"


def peek_cache_path(key: str) -> Path:
    return THUMB_CACHE_DIR / f"{key}.peek.json"


def find_cached_thumbnail(key: str, hq: bool = False) -> Optional[Path]:
    if hq:
        hq_p = hq_thumb_path(key)
        if hq_p.exists() and hq_p.stat().st_size > 0:
            return hq_p
    webp, svg, _ = thumb_paths(key)
    if webp.exists() and webp.stat().st_size > 0:
        return webp
    if svg.exists() and svg.stat().st_size > 0:
        return svg
    return None


def has_none_sentinel(key: str) -> bool:
    _, _, none_p = thumb_paths(key)
    return none_p.exists()


def _save_pil_as_webp(img, dest: Path, max_dim: int = THUMB_MAX_SIZE) -> bool:
    from PIL import Image, ImageOps

    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
    img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".tmp.webp")
    img.save(tmp, format="WEBP", quality=84, method=4)
    tmp.replace(dest)
    return True


def _render_image_thumb(src_path: Path, dest_webp: Path, dest_svg: Path, ext: str) -> Optional[Path]:
    if ext in SVG_EXTS:
        dest_svg.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src_path, dest_svg)
        return dest_svg

    try:
        from PIL import Image
        with Image.open(src_path) as im:
            if getattr(im, "is_animated", False):
                im.seek(0)
            _save_pil_as_webp(im, dest_webp)
            return dest_webp
    except Exception as exc:
        log.debug("Pillow image thumb failed for %s: %s", src_path.name, exc)

    if shutil.which("sips"):
        try:
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                png_out = Path(tmpdir) / "out.png"
                res = subprocess.run(
                    ["sips", "-Z", str(THUMB_MAX_SIZE), "-s", "format", "png", str(src_path), "--out", str(png_out)],
                    capture_output=True, text=True, timeout=20,
                )
                if res.returncode == 0 and png_out.exists():
                    from PIL import Image
                    with Image.open(png_out) as im:
                        _save_pil_as_webp(im, dest_webp)
                        return dest_webp
        except Exception as exc:
            log.debug("sips image thumb failed for %s: %s", src_path.name, exc)
    return None


def _render_pdf_thumb(src_path: Path, dest_webp: Path, max_dim: int = THUMB_MAX_SIZE) -> Optional[Path]:
    try:
        import pymupdf
        from PIL import Image

        doc = pymupdf.open(src_path)
        if len(doc) == 0:
            doc.close()
            return None
        page = doc[0]
        rect = page.rect
        max_side = max(rect.width, rect.height, 1.0)
        scale = min(2.0, max_dim / max_side)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        doc.close()
        im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        _save_pil_as_webp(im, dest_webp, max_dim=max_dim)
        return dest_webp
    except Exception as exc:
        log.warning("PDF thumbnail failed for %s: %s", src_path.name, exc)
        return None


def _get_ffmpeg_exe() -> Optional[str]:
    """Return path to ffmpeg (system PATH or bundled imageio-ffmpeg)."""
    sys_ff = shutil.which("ffmpeg")
    if sys_ff:
        return sys_ff
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def _parse_ffmpeg_duration(stderr_text: str) -> Optional[float]:
    if not stderr_text:
        return None
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", stderr_text)
    if not m:
        return None
    h, mn, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
    return round(h * 3600 + mn * 60 + sec, 1)


def _format_duration_str(seconds: Optional[float]) -> str:
    if seconds is None or seconds < 0:
        return ""
    total = int(round(seconds))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h > 0:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def _render_video_thumb(src_path: Path, dest_webp: Path, key: Optional[str] = None) -> Optional[Path]:
    ffmpeg_exe = _get_ffmpeg_exe()
    if ffmpeg_exe:
        try:
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                jpg_out = Path(tmpdir) / "frame.jpg"
                # Prefer exact 1st frame (00:00:00); fallback to 1s if container starts blank/unseekable
                for seek in ("00:00:00", "00:00:01"):
                    cmd = [ffmpeg_exe, "-y"]
                    if seek != "00:00:00":
                        cmd += ["-ss", seek]
                    cmd += [
                        "-i", str(src_path),
                        "-vframes", "1", "-vf", f"scale={THUMB_MAX_SIZE}:-2",
                        "-q:v", "4", str(jpg_out),
                    ]
                    res = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
                    dur = _parse_ffmpeg_duration(res.stderr or "")
                    if key and dur is not None:
                        write_peek_cache(key, {"kind": "video", "duration": dur, "duration_str": _format_duration_str(dur)})
                    if res.returncode == 0 and jpg_out.exists() and jpg_out.stat().st_size > 0:
                        from PIL import Image
                        with Image.open(jpg_out) as im:
                            _save_pil_as_webp(im, dest_webp)
                            return dest_webp
        except Exception as exc:
            log.debug("ffmpeg video thumb failed for %s: %s", src_path.name, exc)

    if shutil.which("qlmanage"):
        try:
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                res = subprocess.run(
                    ["qlmanage", "-t", "-s", str(THUMB_MAX_SIZE), "-o", tmpdir, str(src_path)],
                    capture_output=True, text=True, timeout=25,
                )
                if res.returncode == 0:
                    pngs = list(Path(tmpdir).glob("*.png"))
                    if pngs:
                        from PIL import Image
                        with Image.open(pngs[0]) as im:
                            _save_pil_as_webp(im, dest_webp)
                            return dest_webp
        except Exception as exc:
            log.debug("qlmanage video thumb failed for %s: %s", src_path.name, exc)

    return None


def _render_office_thumb(src_path: Path, dest_webp: Path, ext: str, size: int = THUMB_MAX_SIZE) -> Optional[Path]:
    """Generate a cover thumbnail for .ppt/.pptx/.doc/.docx/.xls/.xlsx/.rtf/.odt."""
    if size <= THUMB_MAX_SIZE and ext in {".pptx", ".docx", ".xlsx"}:
        try:
            with zipfile.ZipFile(src_path, "r") as zf:
                for cand in ("docProps/thumbnail.jpeg", "docProps/thumbnail.jpg", "docProps/thumbnail.png"):
                    if cand in zf.namelist():
                        from PIL import Image
                        with Image.open(io.BytesIO(zf.read(cand))) as im:
                            _save_pil_as_webp(im, dest_webp, max_dim=size)
                            return dest_webp
        except Exception:
            pass

    if shutil.which("qlmanage"):
        try:
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                res = subprocess.run(
                    ["qlmanage", "-t", "-s", str(size), "-o", tmpdir, str(src_path)],
                    capture_output=True, text=True, timeout=25,
                )
                if res.returncode == 0:
                    pngs = list(Path(tmpdir).glob("*.png"))
                    if pngs:
                        from PIL import Image
                        with Image.open(pngs[0]) as im:
                            _save_pil_as_webp(im, dest_webp, max_dim=size)
                            return dest_webp
        except Exception as exc:
            log.debug("qlmanage office thumb failed for %s: %s", src_path.name, exc)

    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if soffice:
        try:
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                res = subprocess.run(
                    [soffice, "--headless", "--convert-to", "pdf", "--outdir", tmpdir, str(src_path)],
                    capture_output=True, text=True, timeout=45,
                )
                pdfs = list(Path(tmpdir).glob("*.pdf"))
                if res.returncode == 0 and pdfs:
                    return _render_pdf_thumb(pdfs[0], dest_webp, max_dim=size)
        except Exception as exc:
            log.debug("soffice office thumb failed for %s: %s", src_path.name, exc)

    return None


def _inspect_office(src_path: Path, filename: str, key: str) -> Dict[str, Any]:
    """Extract interactive slide deck / document text for .ppt/.pptx/.doc/.docx/.rtf/.odt."""
    ext = Path(filename).suffix.lower()

    if ext == ".pptx":
        try:
            from pptx import Presentation
            prs = Presentation(src_path)
            slides = []
            for idx, slide in enumerate(prs.slides, start=1):
                title = ""
                if slide.shapes.title and slide.shapes.title.text:
                    title = slide.shapes.title.text.strip()
                texts = []
                tables = []
                images = []
                for shape in slide.shapes:
                    if shape.has_text_frame:
                        t = "\n".join(p.text for p in shape.text_frame.paragraphs if p.text.strip()).strip()
                        if t and t != title:
                            texts.append(t)
                    if shape.has_table:
                        rows = []
                        for r in itertools.islice(shape.table.rows, 20):
                            rows.append([c.text.strip() for c in itertools.islice(r.cells, 12)])
                        if rows:
                            tables.append(rows)
                    if getattr(shape, "shape_type", None) == 13:
                        try:
                            blob = shape.image.blob
                            if blob and len(blob) <= 450 * 1024 and len(images) < 4:
                                ctype = shape.image.content_type or "image/png"
                                b64 = base64.b64encode(blob).decode("ascii")
                                images.append(f"data:{ctype};base64,{b64}")
                        except Exception:
                            pass
                notes = ""
                try:
                    if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
                        notes = slide.notes_slide.notes_text_frame.text.strip()
                except Exception:
                    pass
                slides.append({
                    "num": idx,
                    "title": title or f"Slide {idx}",
                    "texts": texts,
                    "tables": tables,
                    "images": images,
                    "notes": notes,
                })
            return {"kind": "slides", "format": "pptx", "slide_count": len(slides), "slides": slides}
        except Exception as exc:
            log.warning("PPTX inspection failed for %s: %s", filename, exc)

    if ext == ".xlsx":
        try:
            import openpyxl
            wb = openpyxl.load_workbook(src_path, read_only=True, data_only=True)
            sheet_name = wb.sheetnames[0] if wb.sheetnames else "Sheet1"
            ws = wb[sheet_name]
            rows = []
            for r in itertools.islice(ws.iter_rows(values_only=True), 60):
                cells = [("" if v is None else str(v))[:80] for v in itertools.islice(r, 12)]
                if any(c.strip() for c in cells):
                    rows.append(cells)
            wb.close()
            return {
                "kind": "sheet",
                "format": "xlsx",
                "sheet_name": sheet_name,
                "sheet_names": list(wb.sheetnames[:10]),
                "rows": rows,
            }
        except Exception as exc:
            log.debug("XLSX inspection failed for %s: %s", filename, exc)

    if ext in {".doc", ".docx", ".rtf", ".odt"}:
        text_out = ""
        if shutil.which("textutil"):
            try:
                res = subprocess.run(
                    ["textutil", "-convert", "txt", "-stdout", str(src_path)],
                    capture_output=True, text=True, timeout=20,
                )
                if res.returncode == 0 and res.stdout.strip():
                    text_out = res.stdout
            except Exception:
                pass
        if not text_out and ext == ".docx":
            try:
                with zipfile.ZipFile(src_path, "r") as zf:
                    xml_bytes = zf.read("word/document.xml")
                root = ET.fromstring(xml_bytes)
                paras = []
                for p in root.iter():
                    if p.tag.endswith("}p"):
                        txt = "".join(t.text or "" for t in p.iter() if t.tag.endswith("}t"))
                        if txt.strip():
                            paras.append(txt)
                text_out = "\n\n".join(paras)
            except Exception:
                pass
        if text_out:
            return {
                "kind": "doc",
                "format": ext.lstrip("."),
                "text": text_out[:200000],
                "lines": [ln[:140] for ln in text_out.splitlines()[:14]],
            }

    hq_webp = hq_thumb_path(key)
    if not hq_webp.exists():
        _render_office_thumb(src_path, hq_webp, ext, size=1400)
    return {
        "kind": "office_visual",
        "format": ext.lstrip("."),
        "has_hq": hq_webp.exists() and hq_webp.stat().st_size > 0,
    }


def _extract_audio_art_and_meta(src_path: Path) -> Tuple[Optional[bytes], Dict[str, Any]]:
    meta: Dict[str, Any] = {"kind": "audio"}
    art_bytes: Optional[bytes] = None
    try:
        import mutagen

        audio = mutagen.File(src_path)
        if audio is None:
            return None, meta

        if getattr(audio, "info", None) and getattr(audio.info, "length", None):
            meta["duration"] = round(float(audio.info.length), 1)

        tags = getattr(audio, "tags", None)
        if tags:
            def first_tag(*keys: str) -> Optional[str]:
                for k in keys:
                    if k in tags:
                        val = tags[k]
                        if isinstance(val, list) and val:
                            return str(val[0])
                        if hasattr(val, "text") and val.text:
                            return str(val.text[0])
                        return str(val)
                return None

            title = first_tag("TIT2", "\xa9nam", "title", "TITLE")
            artist = first_tag("TPE1", "\xa9ART", "artist", "ARTIST")
            album = first_tag("TALB", "\xa9alb", "album", "ALBUM")
            if title:
                meta["title"] = title
            if artist:
                meta["artist"] = artist
            if album:
                meta["album"] = album

            for k in list(tags.keys()):
                if str(k).startswith("APIC"):
                    frame = tags[k]
                    if hasattr(frame, "data") and frame.data:
                        art_bytes = bytes(frame.data)
                        break

            if art_bytes is None and "covr" in tags and tags["covr"]:
                art_bytes = bytes(tags["covr"][0])

        if art_bytes is None and hasattr(audio, "pictures") and audio.pictures:
            art_bytes = bytes(audio.pictures[0].data)
    except Exception as exc:
        log.debug("mutagen metadata extraction failed for %s: %s", src_path.name, exc)

    return art_bytes, meta


def _render_audio_thumb(src_path: Path, dest_webp: Path) -> Tuple[Optional[Path], Dict[str, Any]]:
    art_bytes, meta = _extract_audio_art_and_meta(src_path)
    if art_bytes:
        try:
            from PIL import Image
            with Image.open(io.BytesIO(art_bytes)) as im:
                _save_pil_as_webp(im, dest_webp)
                meta["has_cover"] = True
                return dest_webp, meta
        except Exception as exc:
            log.debug("Audio cover art decode failed for %s: %s", src_path.name, exc)
    meta["has_cover"] = False
    return None, meta


def extract_text_peek_from_bytes(raw: bytes, filename: str) -> Dict[str, Any]:
    """Build a lightweight text/code cover preview dict from initial file bytes."""
    ext = Path(filename).suffix.lower()
    if b"\x00" in raw[:4096]:
        return {"kind": "binary", "language": ext.lstrip(".").upper() or "BINARY"}

    text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    raw_lines = text.split("\n")
    preview_lines = [line[:140] for line in raw_lines[:SNIPPET_MAX_LINES]]
    while preview_lines and not preview_lines[-1].strip():
        preview_lines.pop()

    return {
        "kind": "text",
        "language": LANGUAGE_MAP.get(ext, ext.lstrip(".").upper() or "Text"),
        "lines": preview_lines,
        "sample_lines": len(raw_lines),
        "truncated": len(raw) >= SNIPPET_MAX_BYTES or len(raw_lines) > SNIPPET_MAX_LINES,
    }


def _inspect_archive(src_path: Path, filename: str) -> Optional[Dict[str, Any]]:
    kind = get_archive_kind(filename)
    if not kind:
        return None

    entries: List[Dict[str, Any]] = []
    total_entries = 0
    total_uncompressed = 0

    try:
        if kind == "zip":
            with zipfile.ZipFile(src_path, "r") as zf:
                infos = zf.infolist()
                total_entries = len(infos)
                for info in infos:
                    is_dir = info.is_dir()
                    total_uncompressed += info.file_size
                    if len(entries) < ARCHIVE_MAX_ENTRIES:
                        entries.append({
                            "name": info.filename,
                            "size": info.file_size,
                            "is_dir": is_dir,
                        })
        elif kind == "tar":
            with tarfile.open(src_path, "r:*") as tf:
                members = tf.getmembers()
                total_entries = len(members)
                for m in members:
                    is_dir = m.isdir()
                    total_uncompressed += max(0, m.size)
                    if len(entries) < ARCHIVE_MAX_ENTRIES:
                        entries.append({
                            "name": m.name,
                            "size": max(0, m.size),
                            "is_dir": is_dir,
                        })
        elif kind == "7z":
            import py7zr
            with py7zr.SevenZipFile(src_path, "r") as sz:
                infos = sz.list()
                total_entries = len(infos)
                for info in infos:
                    is_dir = bool(getattr(info, "is_directory", False))
                    size = int(getattr(info, "uncompressed", 0) or 0)
                    total_uncompressed += size
                    if len(entries) < ARCHIVE_MAX_ENTRIES:
                        entries.append({
                            "name": info.filename,
                            "size": size,
                            "is_dir": is_dir,
                        })
    except Exception as exc:
        log.warning("Archive inspection failed for %s: %s", filename, exc)
        return {
            "kind": "archive",
            "format": kind,
            "error": str(exc),
            "total_entries": 0,
            "total_uncompressed": 0,
            "entries": [],
        }

    return {
        "kind": "archive",
        "format": kind,
        "total_entries": total_entries,
        "total_uncompressed": total_uncompressed,
        "entries": entries,
    }


def extract_archive_entry_bytes(src_path: Path, archive_filename: str, entry_name: str) -> bytes:
    """Safely read a single file's bytes out of a .zip, .tar*, or .7z archive."""
    kind = get_archive_kind(archive_filename)
    if not kind:
        raise ValueError("Unsupported archive format")

    norm_target = entry_name.lstrip("./")

    if kind == "zip":
        with zipfile.ZipFile(src_path, "r") as zf:
            info = zf.getinfo(entry_name)
            if info.is_dir():
                raise IsADirectoryError(entry_name)
            if info.file_size > ARCHIVE_EXTRACT_LIMIT:
                raise ValueError("Archive entry exceeds 50 MB preview limit")
            return zf.read(info)

    if kind == "tar":
        with tarfile.open(src_path, "r:*") as tf:
            member = None
            for m in tf.getmembers():
                if m.name == entry_name or m.name.lstrip("./") == norm_target:
                    member = m
                    break
            if member is None:
                raise FileNotFoundError(entry_name)
            if member.isdir():
                raise IsADirectoryError(entry_name)
            if member.size > ARCHIVE_EXTRACT_LIMIT:
                raise ValueError("Archive entry exceeds 50 MB preview limit")
            extracted = tf.extractfile(member)
            if extracted is None:
                raise FileNotFoundError(entry_name)
            return extracted.read()

    if kind == "7z":
        import py7zr
        with py7zr.SevenZipFile(src_path, "r") as sz:
            target_info = None
            for info in sz.list():
                if info.filename == entry_name or info.filename.lstrip("./") == norm_target:
                    target_info = info
                    break
            if target_info is None:
                raise FileNotFoundError(entry_name)
            if getattr(target_info, "is_directory", False):
                raise IsADirectoryError(entry_name)
            if (getattr(target_info, "uncompressed", 0) or 0) > ARCHIVE_EXTRACT_LIMIT:
                raise ValueError("Archive entry exceeds 50 MB preview limit")
            with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
                sz.extract(path=tmpdir, targets=[target_info.filename])
                out_file = Path(tmpdir) / target_info.filename
                if not out_file.exists():
                    raise FileNotFoundError(entry_name)
                return out_file.read_bytes()

    raise ValueError("Unsupported archive format")


def write_peek_cache(key: str, data: Dict[str, Any]) -> None:
    p = peek_cache_path(key)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp.json")
    tmp.write_text(json.dumps(data), encoding="utf-8")
    tmp.replace(p)


def read_peek_cache(key: str) -> Optional[Dict[str, Any]]:
    p = peek_cache_path(key)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def pregenerate_artifacts(
    src_path: Path,
    filename: str,
    file_hash: str,
    text_extensions: set[str],
) -> None:
    """Synchronously generate cached thumbnail and/or peek metadata from a local file."""
    if not src_path.exists():
        return

    key = cache_key(file_hash, filename)
    dest_webp, dest_svg, none_p = thumb_paths(key)
    ext = Path(filename).suffix.lower()

    try:
        if not find_cached_thumbnail(key):
            generated: Optional[Path] = None
            if ext in IMAGE_EXTS or ext in SVG_EXTS:
                generated = _render_image_thumb(src_path, dest_webp, dest_svg, ext)
            elif ext in PDF_EXTS:
                generated = _render_pdf_thumb(src_path, dest_webp)
            elif ext in OFFICE_EXTS:
                generated = _render_office_thumb(src_path, dest_webp, ext)
            elif ext in VIDEO_EXTS:
                generated = _render_video_thumb(src_path, dest_webp, key=key)
            elif ext in AUDIO_EXTS:
                generated, audio_meta = _render_audio_thumb(src_path, dest_webp)
                write_peek_cache(key, audio_meta)

            if generated is None and ext in (VIDEO_EXTS | AUDIO_EXTS):
                none_p.touch(exist_ok=True)

        if (ext in text_extensions or ext == "") and not peek_cache_path(key).exists():
            with open(src_path, "rb") as f:
                raw = f.read(SNIPPET_MAX_BYTES)
            peek = extract_text_peek_from_bytes(raw, filename)
            write_peek_cache(key, peek)

        if ext in OFFICE_EXTS and not peek_cache_path(key).exists():
            office_peek = _inspect_office(src_path, filename, key)
            write_peek_cache(key, office_peek)

        if get_archive_kind(filename) and not peek_cache_path(key).exists():
            manifest = _inspect_archive(src_path, filename)
            if manifest is not None:
                write_peek_cache(key, manifest)

    except Exception as exc:
        log.debug("Artifact pregeneration warning for %s: %s", filename, exc)


def save_uploaded_thumbnail(raw_bytes: bytes, file_hash: str, filename: str) -> Optional[Path]:
    """Validate and cache a client-captured thumbnail (e.g. from browser <video> frame)."""
    if not raw_bytes or len(raw_bytes) > 512 * 1024:
        return None
    key = cache_key(file_hash, filename)
    dest_webp, _, none_p = thumb_paths(key)
    try:
        from PIL import Image
        with Image.open(io.BytesIO(raw_bytes)) as im:
            _save_pil_as_webp(im, dest_webp)
            none_p.unlink(missing_ok=True)
            return dest_webp
    except Exception as exc:
        log.debug("Client thumbnail validation failed for %s: %s", filename, exc)
        return None


def find_existing_local_source(file_id: str, file_hash: str, expected_size: int) -> Optional[Path]:
    """Check if stream_cache or TEMP_DIR already holds the complete file locally."""
    from core.stream_buffer import CACHE_DIR, stream_buffer_manager

    buf_hash = file_hash or ""
    if buf_hash:
        buf = stream_buffer_manager.get_existing_buffer(buf_hash, file_id)
        if buf and len(buf.cached_chunks) >= buf.num_chunks and buf.path.exists():
            return buf.path

    clean_stem = Path(file_id).stem.encode("ascii", "ignore").decode("ascii").replace("/", "_").replace(" ", "_") or "file"
    clean_name = file_id.encode("ascii", "ignore").decode("ascii").replace("/", "_").replace(" ", "_") or "file"
    pfx = buf_hash[:16]
    if pfx:
        mp4_p = CACHE_DIR / f"sb_{pfx}_{clean_stem}.mp4"
        if mp4_p.exists() and mp4_p.stat().st_size > 0:
            return mp4_p
        raw_sb = CACHE_DIR / f"sb_{pfx}_{clean_name}"
        if raw_sb.exists() and raw_sb.stat().st_size == expected_size and expected_size > 0:
            st = raw_sb.stat()
            blocks_bytes = getattr(st, "st_blocks", 0) * 512
            if blocks_bytes == 0 or blocks_bytes >= expected_size * 0.95:
                return raw_sb

    for p in TEMP_DIR.glob(f"upload_*_{Path(file_id).name}"):
        if p.exists() and p.stat().st_size == expected_size:
            return p
    return None


async def extract_video_first_frame_from_storage(
    storage,
    folder_name: str,
    record,
    file_id: str,
    dest_webp: Path,
) -> Optional[Path]:
    """Extract the 1st frame of any Telegram-hosted video via HTTP Range requests.

    Uses a short-lived loopback HTTP server backed by `storage.stream_file`
    so `ffmpeg` fetches ONLY container metadata (moov atom) + the 1st keyframe
    (~1-4 MB) instead of downloading a 500 MB+ video.
    """
    ffmpeg_exe = _get_ffmpeg_exe()
    if not ffmpeg_exe or not record.size:
        return None

    import re as _re
    total_size = int(record.size)
    ext = Path(file_id).suffix.lower() or ".mp4"
    token = hashlib.sha256(f"{file_id}:{record.hash}".encode()).hexdigest()[:16]
    expected_path = f"/{token}{ext}"

    async def _handle_conn(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            raw_hdr = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
            lines = raw_hdr.decode("latin-1", errors="ignore").split("\r\n")
            req_parts = lines[0].split(" ")
            method = req_parts[0].upper() if req_parts else "GET"
            req_path = req_parts[1] if len(req_parts) > 1 else ""
            if req_path != expected_path:
                writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
                return

            range_hdr = ""
            for ln in lines[1:]:
                if ln.lower().startswith("range:"):
                    range_hdr = ln.split(":", 1)[1].strip()
                    break

            start, end = 0, total_size - 1
            is_range = False
            if range_hdr:
                m = _re.match(r"^bytes=(\d*)-(\d*)$", range_hdr)
                if m:
                    rs, re_ = m.groups()
                    if rs and re_:
                        start, end, is_range = int(rs), min(int(re_), total_size - 1), True
                    elif rs:
                        start, end, is_range = int(rs), total_size - 1, True
                    elif re_:
                        start, end, is_range = max(0, total_size - int(re_)), total_size - 1, True

            if start >= total_size or start < 0 or start > end:
                writer.write(f"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_size}\r\nConnection: close\r\n\r\n".encode())
                await writer.drain()
                return

            length = end - start + 1
            status = "206 Partial Content" if is_range else "200 OK"
            hdrs = [
                f"HTTP/1.1 {status}",
                "Accept-Ranges: bytes",
                f"Content-Length: {length}",
                "Content-Type: application/octet-stream",
                "Connection: close",
            ]
            if is_range:
                hdrs.append(f"Content-Range: bytes {start}-{end}/{total_size}")
            writer.write(("\r\n".join(hdrs) + "\r\n\r\n").encode())
            await writer.drain()

            if method != "HEAD":
                async for chunk in storage.stream_file(
                    folder_name=folder_name,
                    msg_ids=record.msg_ids,
                    start=start,
                    end=end,
                    filename=file_id,
                    file_hash=record.hash or "",
                    file_size=total_size,
                ):
                    writer.write(chunk)
                    await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    server = await asyncio.start_server(_handle_conn, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    url = f"http://127.0.0.1:{port}{expected_path}"

    try:
        with tempfile.TemporaryDirectory(dir=THUMB_CACHE_DIR) as tmpdir:
            jpg_out = Path(tmpdir) / "frame1.jpg"
            cmd = [
                ffmpeg_exe, "-y",
                "-i", url,
                "-vframes", "1",
                "-vf", f"scale={THUMB_MAX_SIZE}:-2",
                "-q:v", "4",
                str(jpg_out),
            ]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                _, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=40)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.communicate()
                return None

            stderr_str = (stderr_b or b"").decode(errors="ignore")
            dur = _parse_ffmpeg_duration(stderr_str)
            if dur is not None:
                key = cache_key(record.hash or "", file_id)
                write_peek_cache(key, {"kind": "video", "duration": dur, "duration_str": _format_duration_str(dur)})

            if proc.returncode == 0 and jpg_out.exists() and jpg_out.stat().st_size > 0:
                from PIL import Image
                with Image.open(jpg_out) as im:
                    _save_pil_as_webp(im, dest_webp)
                    return dest_webp
            else:
                log.debug("ffmpeg range 1st-frame failed for %s: %s", file_id, stderr_str[-300:])
    except Exception as exc:
        log.debug("extract_video_first_frame_from_storage error for %s: %s", file_id, exc)
    finally:
        server.close()
        await server.wait_closed()

    return None


async def materialize_bytes_from_storage(
    storage,
    folder_name: str,
    record,
    file_id: str,
    max_bytes: Optional[int] = None,
) -> bytes:
    """Stream up to `max_bytes` (or full file) via storage under the thumbnail semaphore."""
    end_pos = None if max_bytes is None else min(max_bytes - 1, max(0, record.size - 1))
    buf = bytearray()
    async with _TELEGRAM_FETCH_SEM:
        async for chunk in storage.stream_file(
            folder_name=folder_name,
            msg_ids=record.msg_ids,
            start=0,
            end=end_pos,
            filename=file_id,
            file_hash=record.hash or "",
            file_size=record.size,
        ):
            buf.extend(chunk)
            if max_bytes is not None and len(buf) >= max_bytes:
                break
    return bytes(buf[:max_bytes] if max_bytes is not None else buf)
