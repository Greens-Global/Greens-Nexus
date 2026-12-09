"""Signed upload links for the browser (security fix, 12/09/2026).

Every upload in the app used to go browser -> Supabase storage with the PUBLIC
anon key, which meant storage had to allow anon INSERT on the evidence buckets -
and the anon key ships in the JS bundle, so anyone on the internet could write
files of any type and size into the private buckets. Now the browser asks THIS
route first:

    POST /storage/upload-url  {bucket, path, contentType, size}

and gets back a one-time signed upload token minted with the service key (the
same Supabase call `kb_media.signed_video_upload` already made for training
videos). The bytes still go browser -> Supabase directly, never through Azure;
the stored URL is still the canonical `.../object/public/<bucket>/<path>`.
Once this is deployed the anon INSERT policies are dropped
(docs/Security-Storage-Policies.md) and storage takes nothing without a token.

The route refuses, before anything is signed:
  - a caller who is not signed in (get_current_user),
  - a bucket that is not listed in POLICIES,
  - a path outside the folders that bucket's features already write to (each
    rule is a full-match pattern; segments are a short safe charset - no '..',
    no leading dot, no backslash, no control or URL characters),
  - a content type that bucket does not take (HTML, SVG and script are never
    taken anywhere: the frontend helper sends them as a plain download),
  - a size over the bucket's cap,
  - and, where the path names a record and a cheap check exists, a caller who
    may not write to that record (a construction job, a note's board, Build
    Mode, Investor Relations, Accounting, Asset Management).

Tokens are minted with upsert off, so a path that already holds a file can never
be overwritten. Rate limiting is the global middleware's.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Callable, Optional
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

import auth
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/storage", tags=["Storage"])

MB = 1024 * 1024

# One path segment: what every upload helper already writes (ids, timestamps,
# sanitized file names). No '/', no '\\', no '%', '?', '#', no spaces, and it
# never starts with a dot - so '.' and '..' can never be a segment.
SEG = r"[A-Za-z0-9_@][A-Za-z0-9._@()+~=,-]{0,199}"
MAX_PATH = 512

IMAGES = frozenset({"image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif"})
OFFICE = frozenset({
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/plain", "text/csv",
})
VIDEO = frozenset({"video/mp4", "video/quicktime", "video/webm"})
AUDIO = frozenset({"audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav",
                   "audio/x-m4a", "audio/m4a"})
# Never stored anywhere: a page or script a signed link would render on the
# storage domain. lib/signedUpload.js sends these as application/octet-stream.
ACTIVE = frozenset({
    "text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript",
    "application/javascript", "application/x-javascript", "application/ecmascript",
    "text/xml", "application/xml",
})
_CT = re.compile(r"^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$")


def _any_file(ct: str) -> bool:
    return ct not in ACTIVE


def _in(*sets) -> Callable[[str], bool]:
    allowed = frozenset().union(*sets)
    return lambda ct: ct in allowed


def _image_or(*sets) -> Callable[[str], bool]:
    allowed = frozenset().union(*sets)
    return lambda ct: ct in allowed or (ct.startswith("image/") and ct not in ACTIVE)


# ── Record checks: (user, db, match) -> None or raise 403/404 ────────────────
def _deny(msg: str = "You can't upload files here"):
    raise HTTPException(403, msg)


def _grant(user: dict, db: Session, module_id: str, min_level: str, bypass: int) -> bool:
    if int(user.get("level") or 0) >= bypass:
        return True
    return auth._module_level(user.get("email") or "", module_id, db) >= auth._MODULE_LEVEL_RANK[min_level]


def _check_construction(user: dict, db: Session, m: re.Match) -> None:
    import models
    from routers import construction
    p = db.query(models.ConstructionProject).filter(models.ConstructionProject.id == m.group("rec")).first()
    if not p or (p.deleted_at or ""):
        raise HTTPException(404, "Job not found")
    if not construction._may_read(db, user, p):
        raise HTTPException(404, "Job not found")


def _check_board(user: dict, db: Session, m: re.Match) -> None:
    import models
    from routers import notes
    n = db.query(models.NexusNote).filter(models.NexusNote.id == m.group("rec")).first()
    if not n or notes._access(n, (user.get("email") or "").strip().lower()) not in ("owner", "edit"):
        raise HTTPException(404, "Note not found")


def _check_build_mode(user: dict, db: Session, m: re.Match) -> None:
    from routers import dev_notes
    if not dev_notes._allowed(user, db):
        _deny("Build Mode is not enabled for you")


def _check_ir(user: dict, db: Session, m: re.Match) -> None:
    # require_ir_edit: a manager, or an Investor Relations Editor grant.
    if not _grant(user, db, "investor-relations", "editor", auth._LEVELS["manager"]):
        _deny("You don't have access to Investor Relations")


def _check_accounting(user: dict, db: Session, m: re.Match) -> None:
    if not _grant(user, db, "accounting", "viewer", auth._LEVELS["administrator"]):
        _deny("You don't have access to Accounting")


def _check_assets(user: dict, db: Session, m: re.Match) -> None:
    # require_asset_write: the same gate as the per-row save the URL lands in.
    if not _grant(user, db, "property-asset", "editor", auth._LEVELS["administrator"]):
        _deny("You don't have access to Asset Management")


@dataclass(frozen=True)
class Rule:
    pattern: str
    check: Optional[Callable] = None


@dataclass(frozen=True)
class Bucket:
    types: Callable[[str], bool]
    max_bytes: int
    rules: tuple = field(default_factory=tuple)


def _rx(p: str) -> re.Pattern:
    return re.compile(p.replace("{S}", SEG).replace("{R}", f"(?P<rec>{SEG})"))


# Each bucket: the folders its upload helpers write (read from every helper in
# frontend/src - keep in step when a feature adds a folder).
POLICIES: dict = {
    # components/Assignments.jsx, inventory/ui/photos.jsx, inventory/manage/BatchPhotoModal.jsx
    "item-photos": Bucket(_in(IMAGES), 25 * MB, (
        Rule("item-photos/{S}"), Rule("items/_batch/{S}"), Rule("items/{S}/{S}"),
    )),
    # inventory/checkout/AllocateModal, EmployeeAcceptModal, ReceiptConfirmModal
    "checkout-photos": Bucket(_in(IMAGES), 25 * MB, (
        Rule("checkout-photos/{S}/{S}"), Rule("receipt-photos/{S}/{S}"),
    )),
    # contexts/InventoryContext (<checkoutId>/), RequisitionContext (<reqId>/), ReturnPending (left/)
    "return-photos": Bucket(_in(IMAGES), 25 * MB, (Rule("{S}/{S}"),)),
    # tickets/evidenceUpload.js: flat <kind>-<ts>-<rand>.<ext>
    "ticket-evidence": Bucket(_any_file, 100 * MB, (Rule("{S}"),)),
    # views/Testing.jsx (flat), devnotes/lib/upload.js (dev-notes/<noteId>/)
    "qa-evidence": Bucket(_in(IMAGES, VIDEO), 100 * MB, (
        Rule("{S}"), Rule("dev-notes/{S}/{S}", _check_build_mode),
    )),
    # tasks/lib.js storeTaskFile folders, investor/lib/upload.js callers
    "task-files": Bucket(_any_file, 50 * MB, (
        Rule("(?:tasks|notes|whats-new)/{S}"),
        Rule("notes/boards/{R}/{S}", _check_board),
        Rule("announcements/{S}/{S}"),
        Rule("forms/{S}/{S}"),
        Rule("incidents/{S}/{S}"),
        Rule("accounting/(?:loan-schedules|liability-recons)/{S}/{S}", _check_accounting),
    )),
    # investor/CommitmentsTab, investor/DocumentsTab
    "ir-documents": Bucket(_in(IMAGES, OFFICE), 25 * MB, (
        Rule("(?:commitments|documents)/{S}/{S}", _check_ir),
    )),
    # construction/lib/upload.js: construction/<projectId>/<uuid>.<ext>
    "construction-media": Bucket(_in(IMAGES, VIDEO, AUDIO, {"application/pdf"}), 100 * MB, (
        Rule("construction/{R}/{S}", _check_construction),
    )),
    # asset/lib/upload.js: <photos|documents>/<propertyId|unfiled>/
    "asset-files": Bucket(_image_or(OFFICE), 25 * MB, (
        Rule("(?:photos|documents)/{S}/{S}", _check_assets),
    )),
    # PUBLIC on purpose (e-sign signers load it with no login) - but only the
    # app writes to it: lib/docBuilderUpload.js callers.
    "document-images": Bucket(_in(IMAGES), 10 * MB, (
        Rule("(?:letterheads|templates|email-theme)/{S}"), Rule("{S}/{S}"),
    )),
}
_COMPILED = {b: [(_rx(r.pattern), r.check) for r in pol.rules] for b, pol in POLICIES.items()}


def check_request(user: dict, db: Session, bucket: str, path: str, content_type: str, size: int) -> tuple:
    """(bucket, path, content_type) when the upload is allowed; raises HTTPException otherwise."""
    bucket = (bucket or "").strip()
    pol = POLICIES.get(bucket)
    if not pol:
        raise HTTPException(400, "Uploads are not taken in that place")
    path = path or ""
    if (not path or len(path) > MAX_PATH or path.startswith("/") or "\\" in path
            or any(seg in ("", ".", "..") for seg in path.split("/"))):
        raise HTTPException(400, "That file path is not allowed")
    ct = (content_type or "").split(";")[0].strip().lower() or "application/octet-stream"
    if not _CT.match(ct) or not pol.types(ct):
        raise HTTPException(415, "That kind of file can't be uploaded here")
    try:
        size = int(size or 0)
    except (TypeError, ValueError):
        size = 0
    if size <= 0:
        raise HTTPException(400, "That file is empty")
    if size > pol.max_bytes:
        raise HTTPException(413, f"That file is over {pol.max_bytes // MB} MB")
    for rx, chk in _COMPILED[bucket]:
        m = rx.fullmatch(path)
        if m:
            if chk:
                chk(user, db, m)
            return bucket, path, ct
    raise HTTPException(400, "That file path is not allowed")


def _supabase_url() -> str:
    return (os.getenv("SUPABASE_URL", "") or "").rstrip("/")


def _service_key() -> str:
    return os.getenv("SUPABASE_SERVICE_KEY", "") or ""


def sign_upload(bucket: str, path: str) -> str:
    """A one-time upload token for bucket/path (valid ~2 hours, upsert off)."""
    base, key = _supabase_url(), _service_key()
    if not (base and key):
        raise HTTPException(503, "File storage is not configured on this server")
    with httpx.Client(timeout=20) as c:
        r = c.post(f"{base}/storage/v1/object/upload/sign/{bucket}/{quote(path, safe='/')}",
                   headers={"Authorization": f"Bearer {key}", "apikey": key, "x-upsert": "false"}, json={})
    if r.status_code >= 300:
        raise HTTPException(502, f"Storage refused the upload link ({r.status_code})")
    signed = (r.json() or {}).get("url") or ""
    token = signed.split("token=", 1)[1].split("&", 1)[0] if "token=" in signed else ""
    if not token:
        raise HTTPException(502, "Storage returned no upload token")
    return token


class UploadUrlIn(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    bucket: str
    path: str
    content_type: str = Field("", alias="contentType")
    size: int = 0


@router.post("/upload-url")
def upload_url(body: UploadUrlIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A signed, one-time upload token for one file; the bytes then go
    browser -> Supabase (lib/signedUpload.js)."""
    bucket, path, ct = check_request(user, db, body.bucket, body.path, body.content_type, body.size)
    return {"bucket": bucket, "path": path, "token": sign_upload(bucket, path), "contentType": ct}
