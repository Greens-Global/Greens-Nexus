"""Authenticated viewer for the evidence buckets (Sep 22, 2026).

Checkout, receipt, return, ticket and QA photos used to sit in PUBLIC Supabase
buckets: anyone holding a URL (or guessing one) could open them with no login
(Neil's security-debt list). The buckets are private now, and this is the only
read path:

    GET /files/view?u=<the stored public-style URL>[&download=1]

The stored value in the database never changes - it is still the canonical
`.../storage/v1/object/public/<bucket>/<path>` string that `_validate_photo_url`
in items.py accepts - so no data migration, no export changes, no email
template changes. api.js rewrites those strings to this endpoint on the way
INTO the browser and back on the way OUT (see frontend/src/lib/storageView.js),
so no screen had to learn a new URL shape.

The response is a 302 to a short-lived signed URL minted with the service key.
The bytes still stream from Supabase, not through Azure; the browser follows
the redirect for <img>, <a>, <iframe> and fetch alike, and the private
Cache-Control keeps a repeat view off this endpoint for most of the signature's
life. Signed URLs are cached per object in-process so a page of 40 thumbnails
costs 40 storage calls once, not on every render.

Only the buckets listed in PROTECTED_BUCKETS are served, and only paths under
them: this is not a general storage proxy. Avatars and logos stay public on
purpose (they are shown to everyone and embedded in email).

A signed-in person holding a URL is not enough for every bucket (12/09/2026):
where the owning module's rule is clear, the file opens only for someone that
rule lets read the record naming it (`_may_open`), else 404 -

  ir-documents            Investor Relations' GP read gate (require_ir_view),
                          or an investor's own portal documents by the
                          portal's rule (a deal they are scoped to and in,
                          a fund-wide document or one addressed to them).
  task-files/incidents/   a Corrective Action case naming the file (evidence
                          or the signed copy), by hr_incidents.Reach.

Every other bucket and prefix still opens for any signed-in caller.
"""
import os
import threading
import time
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/files", tags=["Files"])

_SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "")

# Keep in step with PROTECTED_BUCKETS in frontend/src/lib/storageView.js and
# the `update storage.buckets set public = false` applied on dev + prod.
PROTECTED_BUCKETS = frozenset({
    "checkout-photos",
    "item-photos",
    "return-photos",
    "ticket-evidence",
    "qa-evidence",
    "task-files",       # task and ticket attachments, inbound email attachments, inline images
    "ir-documents",     # investor relations documents and signed commitments
    "construction-media",  # jobsite daily-log photos, video and voice notes (+ thumbnails)
    "asset-files",      # Asset Management photos and record documents (warranties, invoices, plans)
    "kb-media",         # Knowledge Base page images and step photos (Oct 2026 rebuild)
})
# Still public on purpose: `avatars` and company logos (shown to everyone,
# embedded in email), `agent-dist` (installer downloads), and
# `document-images` - letterheads and artwork inside e-sign documents, which
# external signers open from a token link with NO Nexus login, so a private
# bucket would blank every logo on every document they sign. Making that one
# private means the e-sign public route has to rewrite image URLs to signed
# ones on the way out; not done yet.

_SIGN_TTL_SEC = 3600            # signature lifetime
_REUSE_SEC = 2700               # hand out a cached signature for 45 min of that hour
_BROWSER_CACHE_SEC = 1500       # the redirect itself: safe well inside the reuse window
_cache: dict[str, tuple[float, str]] = {}
_lock = threading.Lock()


def parse_public_url(u: str):
    """(bucket, path) for a canonical public-style URL of a protected bucket, else None."""
    if not _SUPABASE_URL or not u:
        return None
    prefix = f"{_SUPABASE_URL}/storage/v1/object/public/"
    if not u.startswith(prefix):
        return None
    rest = u[len(prefix):].split("?", 1)[0].split("#", 1)[0]
    bucket, _, path = rest.partition("/")
    if bucket not in PROTECTED_BUCKETS or not path:
        return None
    if ".." in path or path.startswith("/") or "\\" in path:
        return None
    return bucket, path


def _sign(bucket: str, path: str) -> str:
    key = f"{bucket}/{path}"
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < _REUSE_SEC:
            return hit[1]
    r = httpx.post(
        f"{_SUPABASE_URL}/storage/v1/object/sign/{bucket}/{quote(path, safe='/')}",
        json={"expiresIn": _SIGN_TTL_SEC},
        headers={"apikey": _SERVICE_KEY, "Authorization": f"Bearer {_SERVICE_KEY}"},
        timeout=10,
    )
    if r.status_code == 404:
        raise HTTPException(404, "File not found")
    if r.status_code != 200:
        raise HTTPException(502, f"Storage refused to sign the file ({r.status_code})")
    signed = (r.json() or {}).get("signedURL") or ""
    if not signed:
        raise HTTPException(502, "Storage returned no signed URL")
    if signed.startswith("/"):
        signed = f"{_SUPABASE_URL}/storage/v1{signed}"
    with _lock:
        _cache[key] = (now, signed)
        if len(_cache) > 20000:
            _cache.clear()
    return signed


def fetchable_url(u: str) -> str:
    """A URL the SERVER (or an API it hands the URL to) can GET without a Nexus
    login: a short-lived signed URL for an object in a protected bucket, else
    `u` unchanged. Background jobs that used to fetch the canonical
    /object/public/ URL go through this, since a private bucket answers that
    URL with an error. Raises like _sign when storage refuses."""
    parsed = parse_public_url(u)
    if not parsed or not _SERVICE_KEY:
        return u
    return _sign(*parsed)


def _naming(db: Session, column, bucket: str, path: str) -> list:
    """The rows whose `column` holds this object's URL (any host spelling of
    the canonical public URL; a query string ignored)."""
    tail = f"/{bucket}/{path}"
    rows = db.query(column.class_).filter(column.contains(tail, autoescape=True)).limit(200).all()
    return [r for r in rows
            if (getattr(r, column.key) or "").split("?", 1)[0].split("#", 1)[0].endswith(tail)]


def _ir_may_open(db: Session, user: dict, path: str) -> bool:
    from routers import investor_relations as ir
    try:
        ir.require_ir_view(user=user, db=db)
        return True                        # GP staff: every IR document, as the IR screens
    except HTTPException:
        pass
    # The investor portal: a document the portal's deal page lists for them.
    try:
        ir.require_ir_portal(user=user, db=db)
    except HTTPException:
        return False
    import models
    docs = _naming(db, models.IrDocument.file_url, "ir-documents", path)
    if not docs:
        return False
    investor = ir._my_investor_record(user, db)
    if investor is None:
        return False
    funds = ir._my_visible_fund_ids(user, db)
    for d in docs:
        if funds is not None and d.fund_id not in funds:
            continue
        if (d.investor_id or "") not in ("", investor.id):
            continue
        if (db.query(models.IrCommitment.id)
                .filter(models.IrCommitment.investor_id == investor.id,
                        models.IrCommitment.fund_id == d.fund_id).first()):
            return True
    return False


def _incident_may_open(db: Session, user: dict, path: str) -> bool:
    import hr_incidents
    import models
    ids = {r.incident_id for r in _naming(db, models.HrIncidentEvidence.file_url, "task-files", path)}
    ids |= {r.incident_id for r in _naming(db, models.HrCorrectiveNotice.signed_copy_url, "task-files", path)}
    for iid in ids:
        inc = db.get(models.HrIncident, iid)
        if inc is not None and hr_incidents.Reach(db, user, inc).any:
            return True
    return False


def _may_open(db: Session, user: dict, bucket: str, path: str) -> bool:
    """The owning module's read rule, where there is a clear one (see the
    module docstring); True for everything else."""
    if bucket == "ir-documents":
        return _ir_may_open(db, user, path)
    if bucket == "task-files" and path.startswith("incidents/"):
        return _incident_may_open(db, user, path)
    return True


@router.get("/view")
def view_file(u: str = Query(..., max_length=1000), download: int = 0,
              user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    parsed = parse_public_url(u)
    if not parsed:
        raise HTTPException(400, "Not a Nexus evidence file")
    bucket, path = parsed
    # 404, never 403: a file the caller may not open does not admit it exists.
    if not _may_open(db, user, bucket, path):
        raise HTTPException(404, "File not found")
    if not _SERVICE_KEY:
        raise HTTPException(503, "File viewing is not configured on this deployment (SUPABASE_SERVICE_KEY)")
    url = _sign(bucket, path)
    if download:
        url += ("&" if "?" in url else "?") + "download"
    return RedirectResponse(url, status_code=302,
                            headers={"Cache-Control": f"private, max-age={_BROWSER_CACHE_SEC}"})
