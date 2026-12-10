"""Underwriting: packages received and what was read out of them (Neil,
12/09/2026: "We should be able to upload packages received and it should
strip the data and put it into a format that is understandable here ... I'd
like to use my tokens on that and build that into the mcp").

A PACKAGE is the files a seller or broker sent, kept on the deal (or waiting
with no deal yet - `deal_id` ''). A READING is what was pulled out of it, in
the one format `underwriting_reading.clean` lets through. Three readers file
one: the browser's rules (spreadsheets and PDFs with a text layer, no tokens),
a person's own assistant through the Nexus MCP server (their tokens, never
Nexus's - nexus_mcp_tools), and Nexus AI, dormant behind the one switch.

The rules that hold everywhere here:

- A reading is a DRAFT. Filing one changes no deal, no model and no market
  study. A person goes through it on the deal's Received tab and keeps what
  they tick; what they keep is saved by the model's own save, with its rev.
- The files are in the private `task-files` bucket under `underwriting/`,
  opened only through the signed-in viewer (routers/files.py).
- Nothing is deleted: a package is removed (`removed_at`) and can come back.
- The access is Underwriting's own: Viewer reads, Editor files and decides.
"""
from __future__ import annotations

import threading
import uuid
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import models
import secret_box
import underwriting_ai
import underwriting_reading as R
from database import get_db
from routers import files as files_router
from routers.underwriting import _ai, _deal_or_404, _log, _names, _now, _sized, _who, can_edit, can_read

router = APIRouter(prefix="/underwriting", tags=["Underwriting"])

FOLDER = "underwriting/"            # inside the private task-files bucket
MAX_FILES = 40
MAX_PACKAGES = 200                  # on one deal
MAX_READINGS = 30                   # on one package
INLINE_MAX = 400_000                # a data: URL, on a machine with no storage only


# ── Shapes ─────────────────────────────────────────────────────────────────

def _file_ok(url: str) -> bool:
    parsed = files_router.parse_public_url(url)
    if parsed:
        return parsed[0] == "task-files" and parsed[1].startswith(FOLDER)
    # A developer's machine with no storage keeps a small file inline. Never on a deployed API.
    return (not secret_box.ON_AZURE and not files_router._SUPABASE_URL
            and url.startswith("data:") and len(url) <= INLINE_MAX)


def _clean_files(raw, user: dict) -> list:
    out = []
    for f in raw or []:
        name, url = (f.name or "").strip()[:200], (f.url or "").strip()
        if not name or not _file_ok(url):
            raise HTTPException(400, f"\"{name or 'A file'}\" was not stored in the Underwriting folder - add it again")
        out.append({"id": uuid.uuid4().hex[:12], "name": name, "url": url, "size": max(0, int(f.size or 0)),
                    "type": (f.type or "").strip()[:100], "addedBy": user["email"], "addedAt": _now()})
    return out


def _reading_out(r: models.UwReading, names: dict, with_data: bool = True) -> dict:
    out = {"id": r.id, "packageId": r.package_id, "source": r.source or "rules", "reader": r.reader or "",
           "readerName": _who(names, r.reader), "status": r.status or "draft", "kept": r.kept or {},
           "decidedBy": r.decided_by or "", "decidedByName": _who(names, r.decided_by) if r.decided_by else "",
           "decidedAt": r.decided_at or "", "createdAt": r.created_at or "", "counts": R.counts(r.data or {}),
           "summary": (r.data or {}).get("summary") or ""}
    if with_data:
        out["data"] = r.data or {}
    return out


def _package_out(p: models.UwPackage, names: dict, readings: list, with_data: bool = True) -> dict:
    return {"id": p.id, "dealId": p.deal_id or "", "name": p.name or "", "sender": p.sender or "", "note": p.note or "",
            "files": [{**f, "addedByName": _who(names, f.get("addedBy", ""))} for f in (p.files or [])],
            "createdBy": p.created_by or "", "createdByName": _who(names, p.created_by), "createdAt": p.created_at or "",
            "updatedAt": p.updated_at or "", "removedAt": p.removed_at or "",
            "readings": [_reading_out(r, names, with_data) for r in readings]}


def _package_or_404(db: Session, package_id: str, lock: bool = False, removed: Optional[bool] = False) -> models.UwPackage:
    q = db.query(models.UwPackage).filter(models.UwPackage.id == package_id)
    if lock:
        q = q.with_for_update()
    p = q.first()
    if p is None or (removed is False and p.removed_at) or (removed is True and not p.removed_at):
        raise HTTPException(404, "Package not found")
    return p


def _readings_for(db: Session, package_ids: list) -> dict:
    """Every package's readings, newest first, in ONE statement."""
    out: dict = {pid: [] for pid in package_ids}
    if package_ids:
        for r in (db.query(models.UwReading).filter(models.UwReading.package_id.in_(package_ids))
                  .order_by(models.UwReading.created_at.desc()).all()):
            out[r.package_id].append(r)
    return out


def packages_of(db: Session, deal_id: str, with_data: bool = True) -> list:
    """A deal's live packages ('' = the ones on no deal yet), newest first, with their readings."""
    rows = (db.query(models.UwPackage)
            .filter(models.UwPackage.deal_id == (deal_id or ""), models.UwPackage.removed_at == "")
            .order_by(models.UwPackage.created_at.desc()).limit(MAX_PACKAGES).all())
    by_package = _readings_for(db, [p.id for p in rows])
    emails = [p.created_by for p in rows]
    for p in rows:
        emails += [f.get("addedBy", "") for f in (p.files or [])]
        emails += [e for r in by_package[p.id] for e in (r.reader, r.decided_by)]
    names = _names(db, emails)
    return [_package_out(p, names, by_package[p.id], with_data) for p in rows]


def _one(db: Session, p: models.UwPackage) -> dict:
    readings = _readings_for(db, [p.id])[p.id]
    names = _names(db, [p.created_by] + [f.get("addedBy", "") for f in (p.files or [])]
                   + [e for r in readings for e in (r.reader, r.decided_by)])
    return _package_out(p, names, readings)


# ── What the routes and the MCP tools both do ─────────────────────────────────

def add_package(db: Session, user: dict, *, deal_id: str, name: str, sender: str = "", note: str = "",
                files: Optional[list] = None) -> models.UwPackage:
    if deal_id:
        _deal_or_404(db, deal_id, user)
        live = (db.query(models.UwPackage)
                .filter(models.UwPackage.deal_id == deal_id, models.UwPackage.removed_at == "").count())
        if live >= MAX_PACKAGES:
            raise HTTPException(400, "This deal has as many packages as it can hold - remove one first")
    now = _now()
    p = models.UwPackage(id=str(uuid.uuid4()), deal_id=deal_id or "", name=name.strip()[:200] or "Package",
                         sender=sender.strip()[:200], note=note.strip()[:2000], files=files or [],
                         created_by=user["email"], created_at=now, updated_by=user["email"], updated_at=now,
                         removed_at="", removed_by="")
    db.add(p)
    if deal_id:
        _log(db, deal_id, user, "package_added", p.name)
    return p


def file_reading(db: Session, user: dict, package: models.UwPackage, source: str, data: Any) -> tuple:
    """(reading, dropped, again). A DRAFT on the package; `again` = this very reading was filed already."""
    if source not in R.SOURCES:
        raise HTTPException(422, "Unknown reader")
    reading, dropped = R.clean(_sized(data, R.MAX_READING_BYTES, "The reading"))
    if R.is_empty(reading):
        raise HTTPException(400, "Nothing in that reading could be used"
                            + (": " + "; ".join(dropped[:6]) if dropped else ""))
    mark = R.digest(reading)
    same = (db.query(models.UwReading)
            .filter(models.UwReading.package_id == package.id, models.UwReading.digest == mark).first())
    if same is not None:
        return same, dropped, True
    if db.query(models.UwReading).filter(models.UwReading.package_id == package.id).count() >= MAX_READINGS:
        raise HTTPException(400, "This package has been read as many times as it can hold")
    row = models.UwReading(id=str(uuid.uuid4()), package_id=package.id, source=source, reader=user["email"],
                           data=reading, digest=mark, status="draft", kept={}, decided_by="", decided_at="",
                           created_at=_now())
    db.add(row)
    package.updated_by, package.updated_at = user["email"], _now()
    return row, dropped, False


# A stored file's bytes, for the MCP tool that hands an assistant its text.
_text_cache: dict = {}
_text_lock = threading.Lock()


def _fetch(url: str) -> bytes:
    if url.startswith("data:"):
        import base64
        head, _, body = url.partition(",")
        return base64.b64decode(body) if ";base64" in head else body.encode()
    r = httpx.get(files_router.fetchable_url(url), timeout=40, follow_redirects=True)
    if r.status_code != 200:
        raise HTTPException(424, "The file could not be opened from storage")
    if len(r.content) > R.FILE_MAX:
        raise HTTPException(400, "That file is too large to read here")
    return r.content


def file_of(package: models.UwPackage, file_id: str) -> dict:
    for f in package.files or []:
        if f.get("id") == file_id:
            return f
    raise HTTPException(404, "File not found")


def file_text(package: models.UwPackage, file_id: str) -> dict:
    """{name, kind, text, pages, pictures} for one stored file; the last few are kept in memory for paging."""
    f = file_of(package, file_id)
    key = f"{package.id}:{file_id}"
    with _text_lock:
        hit = _text_cache.get(key)
    if hit is None:
        try:
            hit = {"name": f["name"], **R.text_of(f["name"], _fetch(f["url"]))}
        except HTTPException:
            raise
        except Exception:  # noqa: BLE001 - a file that will not parse is said plainly, never a stack trace
            raise HTTPException(400, "That file could not be read as text")
        with _text_lock:
            if len(_text_cache) >= 8:
                _text_cache.pop(next(iter(_text_cache)))
            _text_cache[key] = hit
    return hit


def file_picture(package: models.UwPackage, file_id: str, page: int):
    f = file_of(package, file_id)
    return R.picture(f["name"], _fetch(f["url"]), page)


# ── Routes ─────────────────────────────────────────────────────────────────

class FileIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    url: str = Field(min_length=1, max_length=INLINE_MAX)
    size: int = 0
    type: str = ""


class PackageIn(BaseModel):
    dealId: str = ""
    name: str = Field(default="", max_length=200)
    sender: str = Field(default="", max_length=200)
    note: str = Field(default="", max_length=2000)
    files: list[FileIn] = Field(default_factory=list, max_length=MAX_FILES)


@router.get("/packages")
def list_packages(deal_id: str = "", user: dict = Depends(can_read), db: Session = Depends(get_db)):
    """A deal's packages with their readings; no deal_id = the ones waiting on no deal yet."""
    if deal_id:
        _deal_or_404(db, deal_id, user, trashed=None)
    return {"packages": packages_of(db, deal_id)}


@router.post("/packages")
def create_package(body: PackageIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    files = _clean_files(body.files, user)
    name = body.name.strip() or (files[0]["name"].rsplit(".", 1)[0] if files else "")
    p = add_package(db, user, deal_id=body.dealId.strip(), name=name, sender=body.sender, note=body.note, files=files)
    db.commit()
    return {"package": _one(db, p)}


class PackagePatch(BaseModel):
    name: Optional[str] = Field(default=None, max_length=200)
    sender: Optional[str] = Field(default=None, max_length=200)
    note: Optional[str] = Field(default=None, max_length=2000)
    dealId: Optional[str] = None


@router.patch("/packages/{package_id}")
def patch_package(package_id: str, body: PackagePatch, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    p = _package_or_404(db, package_id, lock=True)
    if body.name is not None and body.name.strip():
        p.name = body.name.strip()
    if body.sender is not None:
        p.sender = body.sender.strip()
    if body.note is not None:
        p.note = body.note.strip()
    if body.dealId is not None and body.dealId.strip() != (p.deal_id or ""):
        target = body.dealId.strip()
        if target:
            _deal_or_404(db, target, user)
            _log(db, target, user, "package_added", p.name)
        if p.deal_id:
            _log(db, p.deal_id, user, "package_moved", p.name)
        p.deal_id = target
    p.updated_by, p.updated_at = user["email"], _now()
    db.commit()
    return {"package": _one(db, p)}


class FilesIn(BaseModel):
    files: list[FileIn] = Field(min_length=1, max_length=MAX_FILES)


@router.post("/packages/{package_id}/files")
def add_files(package_id: str, body: FilesIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    p = _package_or_404(db, package_id, lock=True)
    files = list(p.files or []) + _clean_files(body.files, user)
    if len(files) > MAX_FILES:
        raise HTTPException(400, f"A package holds {MAX_FILES} files at most")
    p.files = files                       # a new list: the JSON column sees the change
    p.updated_by, p.updated_at = user["email"], _now()
    db.commit()
    return {"package": _one(db, p)}


@router.post("/packages/{package_id}/remove")
def remove_package(package_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    p = _package_or_404(db, package_id, lock=True)
    p.removed_at, p.removed_by = _now(), user["email"]
    if p.deal_id:
        _log(db, p.deal_id, user, "package_removed", p.name)
    db.commit()
    return {"ok": True}


@router.post("/packages/{package_id}/restore")
def restore_package(package_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    p = _package_or_404(db, package_id, lock=True, removed=True)
    p.removed_at, p.removed_by = "", ""
    db.commit()
    return {"package": _one(db, p)}


class ReadingIn(BaseModel):
    source: str = "rules"
    data: dict


@router.post("/packages/{package_id}/readings")
def add_reading(package_id: str, body: ReadingIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    """The browser's own reading (rules), or Nexus AI's draft the person asked for. An
    assistant's reading comes through the Nexus MCP server, never through here."""
    if body.source not in ("rules", "nexus_ai"):
        raise HTTPException(422, "Unknown reader")
    if body.source == "nexus_ai" and not underwriting_ai.configured():
        raise HTTPException(424, "AI is not connected")
    p = _package_or_404(db, package_id, lock=True)
    row, dropped, again = file_reading(db, user, p, body.source, body.data)
    db.commit()
    names = _names(db, [row.reader, row.decided_by])
    return {"reading": _reading_out(row, names), "dropped": dropped, "again": again}


class DecideIn(BaseModel):
    status: str
    kept: dict = Field(default_factory=dict)


@router.post("/readings/{reading_id}/decide")
def decide_reading(reading_id: str, body: DecideIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    """Record what a person did with a reading. What they kept was already saved by the
    model's own save - this only says so, with who and when."""
    if body.status not in R.STATUSES:
        raise HTTPException(422, "Unknown state")
    row = db.query(models.UwReading).filter(models.UwReading.id == reading_id).with_for_update().first()
    if row is None:
        raise HTTPException(404, "Reading not found")
    p = _package_or_404(db, row.package_id)
    row.status = body.status
    row.kept = _sized(body.kept, 20_000, "What was kept") if body.status == "kept" else {}
    row.decided_by, row.decided_at = (user["email"], _now()) if body.status != "draft" else ("", "")
    if p.deal_id and body.status == "kept":
        _log(db, p.deal_id, user, "reading_kept", p.name)
    db.commit()
    names = _names(db, [row.reader, row.decided_by])
    return {"reading": _reading_out(row, names)}


# ── Nexus AI, dormant (underwriting_ai.py) ────────────────────────────────────

class AiReadingIn(BaseModel):
    text: str = Field(min_length=40, max_length=underwriting_ai.TEXT_MAX)
    files: list[str] = Field(default_factory=list, max_length=30)


@router.post("/ai/reading")
def ai_reading(body: AiReadingIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    """A package's text read by Nexus AI into the reading format. Returns the DRAFT and
    saves nothing: the person's browser files it like any other reading."""
    names = [n.strip()[:160] for n in body.files if n.strip()]
    source = "Nexus AI, from " + (", ".join(names[:4]) if names else "the package")

    def run():
        reading, _ = R.clean({**R.from_offering(underwriting_ai.offering(body.text), source[:160]), "files": names})
        return {"reading": reading}
    return _ai("reading", user, db, run)
