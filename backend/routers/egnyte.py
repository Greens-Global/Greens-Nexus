"""Egnyte module endpoints (Jul 2026).

Thin HTTP surface over services/egnyte.py - the shared client. NOTHING here talks
to Egnyte directly; adding a second client is the mistake CLAUDE.md records for
Asana. If a capability is missing, add the verb to the service.

Owner goal (Neil): upload and pull directly, at the right folder level. Egnyte
remains the source of truth - Nexus lists, reads, writes and links, and never
keeps a second copy. Every file response therefore also carries `webUrl`, the
deep link into Egnyte's own UI where permissions, versions and sharing live.

Unconfigured is a first-class state, not an error to hide: /status reports it and
every other route 503s with an actionable message, so the UI can render an
explained empty state before the API key exists.
"""
import mimetypes

import httpx
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Response
from pydantic import BaseModel

from auth import get_current_user, require_level_or_module
from database import get_db
from services import egnyte as svc

router = APIRouter(prefix="/egnyte", tags=["Egnyte"])

# Reads: any signed-in user - the folder's own Egnyte permissions are the real
# boundary and re-implementing them here would drift from them.
# Writes: supervisor+. Uploading into a shared property folder is a real-world
# action with no undo in Nexus, so it is not left at employee level.
# The egnyte grant's levels (11/12/2026): Viewer browses and downloads, Editor
# uploads, renames, moves, copies and makes folders, Full also deletes (to
# Egnyte's Trash). Supervisor+ keep every write as before.
require_writer = require_level_or_module(2, "egnyte", "editor")
require_deleter = require_level_or_module(2, "egnyte", "full")

MAX_UPLOAD_BYTES = 100 * 1024 * 1024   # Egnyte handles larger; this bounds our memory


def _guard():
    if not svc.configured():
        raise HTTPException(503, "Egnyte is not connected yet - set EGNYTE_DOMAIN and EGNYTE_TOKEN")


def _call(fn, *args, **kwargs):
    """Map EgnyteError onto the upstream status. A 404 must stay a 404: a
    property with no Egnyte folder yet is an expected empty state, and flattening
    it to 502 would make the UI say 'Egnyte is broken' for a normal condition."""
    _guard()
    try:
        return fn(*args, **kwargs)
    except svc.EgnyteError as exc:
        raise HTTPException(exc.status, str(exc))
    except httpx.TimeoutException:
        # Oct 22 (Charmi, Change Loan > Browse: "Can't reach Nexus right now"):
        # a slow or unreachable Egnyte escaped as an unhandled 500 - or, past
        # the browser's own 18-second limit, as no answer at all, which the
        # app words as Nexus being down. Say what actually happened.
        raise HTTPException(504, "Egnyte did not answer in time. Try again, or paste the folder's path or Egnyte link instead.")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach Egnyte just now. Try again, or paste the folder's path or Egnyte link instead.")


def _is_privileged(user: dict, db) -> bool:
    """May browse with the SHARED service token: supervisor+ (the module's
    original gate) or an egnyte/hr Access-Group grant (the person card and the
    pickers live behind those)."""
    from auth import _module_level
    return (user["level"] >= 2
            or _module_level(user["email"], "egnyte", db) >= 1
            or _module_level(user["email"], "hr", db) >= 1)


def _browse_token(user: dict, db) -> str | None:
    """Which Egnyte identity this request browses as (Aug 10: "anybody in here
    would only be able to see what they actually have access to").

    With OAuth configured, connecting is REQUIRED for everyone - Global Admin
    included (Visesh: an unconnected friend could still see everything through
    the privileged fallback, which defeated the point). Connected -> the
    caller's OWN token; Egnyte's folder permissions decide everything from
    here, Nexus adds nothing. Without OAuth configured, the old shared-token
    behavior stays, gated to supervisor+/egnyte/hr grants - which also closes
    the old gap where these endpoints accepted ANY signed-in user while only
    the UI pretended supervisor+."""
    import egnyte_oauth
    if egnyte_oauth.oauth_configured():
        tok = egnyte_oauth.token_for(db, user["email"])
        if tok:
            return tok
        raise HTTPException(428, "Connect your Egnyte account to browse files - open Egnyte and press Connect.")
    if _is_privileged(user, db):
        return None
    raise HTTPException(403, "You don't have access to this screen")


@router.get("/status")
def status(user: dict = Depends(get_current_user)):
    """Deliberately does NOT 503 - the UI asks this to decide what to render.

    `service.canRefresh` is the piece worth watching: false means the SHARED
    service token will expire (~30 days) and take every server-mediated surface
    down with a 401 until a human pastes a new one. Reporting it here makes that
    visible NOW rather than discovered as an outage, which is exactly how it was
    discovered the first time. It is separate from `oauth`, which covers this
    caller's own connection.
    """
    import egnyte_oauth
    from database import SessionLocal
    import os
    from urllib.parse import urlparse
    dom_set = bool(os.getenv("EGNYTE_DOMAIN", "").strip())
    out = {"configured": svc.configured(),
           # The company Egnyte's host, for "Paste Egnyte Link" (Tasks, Oct 22
           # 2026) to say up front that only links there are taken.
           "webHost": (urlparse(svc.base_url()).hostname or "").lower() if dom_set else "",
           "service": {"canRefresh": svc.can_refresh(), "expiresAt": svc.token_expires_at()},
           "oauth": {"enabled": egnyte_oauth.oauth_configured(), "connected": False,
                     "egnyteUsername": "", "mustConnect": False}}
    if out["oauth"]["enabled"]:
        _db = SessionLocal()
        try:
            row = egnyte_oauth.get_row(_db, user["email"])
            connected = bool(row and row.access_token_enc)
            out["oauth"]["connected"] = connected
            out["oauth"]["egnyteUsername"] = (row.egnyte_username or "") if row else ""
            # Strict: with OAuth on, browsing requires a personal connection -
            # no privileged shared-view fallback.
            out["oauth"]["mustConnect"] = not connected
        finally:
            _db.close()
    return out


# ── browse / read ────────────────────────────────────────────────────────────

# The browse surface may wait this long on one listing - longer than the
# resolvers' 15s because a Vendors folder with thousands of subfolders
# (Greens Global, OSM - Nov 3, Neil: "please hotfix") can genuinely take
# Egnyte that long to serialize. The frontend passes a 60s timeout for this
# one call, so a slow answer still beats the browser's limit.
_BROWSE_TIMEOUT = 50
# One page of a paged browse. Big enough that ordinary folders never page.
_MAX_PAGE = 1000


@router.get("/folder")
def list_folder(path: str = "", count: int = 0, offset: int = 0,
                user: dict = Depends(get_current_user), db=Depends(get_db)):
    tok = _browse_token(user, db)
    kwargs = {}
    if count:
        kwargs = {"count": max(1, min(count, _MAX_PAGE)), "offset": max(0, offset)}
    data = _call(svc.list_folder, path, token=tok, timeout=_BROWSE_TIMEOUT, **kwargs)
    for f in data["files"]:
        # navigate/file opens the file itself (viewer + Office Online Edit);
        # the folder-style path link cannot address a file.
        f["webUrl"] = svc.file_web_url(f.get("groupId", "")) or svc.web_url(f["path"])
    for d in data["folders"]:
        d["webUrl"] = svc.web_url(d["path"])
    # The folder's own address (12/02/2026): the folder boxes say "Folder found"
    # with Open in Egnyte the moment an address is pasted.
    data["webUrl"] = svc.web_url(data.get("path") or svc.norm(path))
    if count:
        # A full page means there may be more - deliberately NOT read from
        # total_count, whose semantics differ across Egnyte versions. An
        # Egnyte that ignored the paging params answers with everything at
        # once; the client's append-and-dedupe then finds nothing new on
        # "page 2" and stops.
        got = len(data["folders"]) + len(data["files"])
        data["hasMore"] = got >= kwargs["count"]
        data["nextOffset"] = max(0, offset) + got
    return data


@router.get("/folder-by-link")
def folder_by_link(link: str = "", user: dict = Depends(get_current_user), db=Depends(get_db)):
    """The folder an Egnyte folder-number link (/navigate/folder/<id>) points
    at (12/02/2026: every form of address pasted in a folder box becomes the
    folder). Read as the caller, like a browse."""
    found = svc.link_id(link)
    if not found or found[0] != "folder":
        raise HTTPException(400, "That is not an Egnyte folder link. Open the folder in Egnyte and copy the address from the address bar.")
    data = _call(svc.folder_by_id, found[1], token=_browse_token(user, db))
    return {**data, "webUrl": svc.web_url(data["path"])}


# Types the viewer may render IN Nexus. An allowlist, not a blocklist, and the
# reason is security rather than tidiness: the UI renders these through a blob:
# URL, which inherits the APP's origin, so an HTML or SVG file out of Egnyte
# would execute as first-party script - stored XSS by way of a file upload.
# Anything not named here still downloads perfectly well; it just does not get
# to choose its own content type.
_PREVIEWABLE = {
    "application/pdf",
    "image/png", "image/jpeg", "image/gif", "image/webp",
    "text/plain", "text/csv", "text/markdown",
}
# guess_type is inconsistent across platforms for these, so pin them.
_EXTRA_TYPES = {
    ".md": "text/markdown", ".markdown": "text/markdown",
    ".csv": "text/csv", ".log": "text/plain", ".txt": "text/plain",
}


def preview_type(name: str) -> str | None:
    """The content type this file may be shown as, or None if it may only be
    downloaded. Server-side is where this decision has to live - the client
    mirrors it to pick a viewer, but a client-only rule is not a rule."""
    ext = ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else ""
    guessed = _EXTRA_TYPES.get(ext) or mimetypes.guess_type(name)[0]
    return guessed if guessed in _PREVIEWABLE else None


@router.get("/file")
def get_file(path: str, inline: bool = False, user: dict = Depends(get_current_user),
             db=Depends(get_db)):
    """Streams whatever is at `path`. Unlike the DMS importer this is NOT
    extension-filtered - a property Documents tab must serve what is actually in
    the folder, not only what the importer can convert.

    `inline=true` asks to VIEW rather than download: the response then carries
    the file's real content type so the viewer can render it. That is granted
    only for the allowlist above; anything else is served back as a download
    regardless, so asking for inline can never turn a file into script.
    """
    content = _call(svc.read_file, path, token=_browse_token(user, db))
    name = svc.norm(path).rsplit("/", 1)[-1] or "download"
    kind = preview_type(name) if inline else None
    disposition = "inline" if kind else "attachment"
    return Response(
        content=content,
        media_type=kind or "application/octet-stream",
        headers={
            "Content-Disposition": f'{disposition}; filename="{name}"',
            # Belt and braces: never let a browser sniff its way past the
            # allowlist, and never let a previewed file pull in anything.
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
        },
    )


@router.get("/search")
def search(q: str, folder: str = "", limit: int = 20, user: dict = Depends(get_current_user),
           db=Depends(get_db)):
    """Backs Ctrl+K federation. Nexus indexes nothing - Egnyte does the search."""
    if not (q or "").strip():
        return {"results": []}
    results = _call(svc.search, q.strip(), folder, limit, token=_browse_token(user, db))
    for r in results:
        r["webUrl"] = (svc.web_url(r["path"]) if r.get("isFolder")
                       else svc.file_web_url(r.get("groupId", "")) or svc.web_url(r["path"]))
    return {"results": results}


# ── write ────────────────────────────────────────────────────────────────────

@router.post("/upload")
async def upload(
    folder: str = Form(...),
    file: UploadFile = File(...),
    user: dict = Depends(require_writer),
):
    """Upload INTO a named folder - the owner's "at the right folder level".

    The destination is folder + the file's own name, so a file lands where the
    user is looking rather than in a generic inbox to be re-filed by hand.
    """
    _guard()
    raw = await file.read()
    if not raw:
        raise HTTPException(400, "Empty file")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"File is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    name = (file.filename or "upload").rsplit("/", 1)[-1].strip()
    if not name:
        raise HTTPException(400, "File has no name")
    dest = svc.norm(f"{svc.norm(folder)}/{name}")

    # This endpoint is async (UploadFile.read), so BOTH the token lookup and
    # the Egnyte HTTP call go through to_thread - a sync call here blocks the
    # whole worker for the upload's duration (the Aug 2 freeze class).
    # Same token rule as browsing: with OAuth on, writes happen as the
    # CONNECTED user (Egnyte's audit shows the real person and its permissions
    # bound what they can touch) - never silently as the service account.
    import asyncio
    from database import SessionLocal as _SL

    def _do_upload():
        _db = _SL()
        try:
            _tok = _browse_token(user, _db)
        finally:
            _db.close()
        return _call(svc.upload_file, dest, raw, token=_tok)

    result = await asyncio.to_thread(_do_upload)
    result["webUrl"] = svc.web_url(dest)
    result["uploadedBy"] = user["email"]
    return result


class FolderIn(BaseModel):
    path: str


@router.post("/folder")
def make_folder(body: FolderIn, user: dict = Depends(require_writer), db=Depends(get_db)):
    """Idempotent - 'already exists' is success, because the caller wanted it to
    exist. Lets a property's folder be provisioned on first use."""
    if not (body.path or "").strip():
        raise HTTPException(400, "path is required")
    return _call(svc.create_folder, body.path, token=_browse_token(user, db))


# ── file-manager verbs (Aug 11 - Egnyte parity in the browser) ───────────────
# All run on the CALLER'S token (once OAuth is on), so Egnyte's own folder
# permissions are the real boundary; the Nexus gate mirrors upload's
# supervisor+ floor. Deletes land in Egnyte's Trash, restorable there.

class FsActionIn(BaseModel):
    path: str
    destination: str = ""


def _fs_args(body: FsActionIn, need_destination: bool = True):
    path = (body.path or "").strip()
    if not path:
        raise HTTPException(400, "path is required")
    dest = (body.destination or "").strip()
    if need_destination and not dest:
        raise HTTPException(400, "destination is required")
    return path, dest


@router.post("/fs/move")
def fs_move(body: FsActionIn, user: dict = Depends(require_writer), db=Depends(get_db)):
    path, dest = _fs_args(body)
    return _call(svc.move_item, path, dest, token=_browse_token(user, db))


@router.post("/fs/copy")
def fs_copy(body: FsActionIn, user: dict = Depends(require_writer), db=Depends(get_db)):
    path, dest = _fs_args(body)
    return _call(svc.copy_item, path, dest, token=_browse_token(user, db))


class DescribeIn(BaseModel):
    path: str
    description: str = ""


@router.post("/fs/describe")
def fs_describe(body: DescribeIn, user: dict = Depends(require_writer), db=Depends(get_db)):
    """Set (or clear, with "") a folder's description - Egnyte's own Folder
    Options field, so it shows identically in both UIs."""
    path = (body.path or "").strip()
    if not path:
        raise HTTPException(400, "path is required")
    return _call(svc.set_folder_description, path, (body.description or "").strip(),
                 token=_browse_token(user, db))


@router.post("/fs/delete")
def fs_delete(body: FsActionIn, user: dict = Depends(require_deleter), db=Depends(get_db)):
    """POST rather than DELETE-with-query so the path travels in the body like
    the other fs verbs and never fights URL encoding of '#' folder names."""
    path, _ = _fs_args(body, need_destination=False)
    return _call(svc.delete_item, path, token=_browse_token(user, db))


# ── wiring registry (Aug 10 - Neil's "give you that wiring", minus the you) ──
# Manager+ edits which Egnyte folder each Nexus surface reads/writes, from the
# module's Wiring tab, so re-pointing a surface never needs a deploy or an env
# change. Slots and resolution live in egnyte_wiring.py.

import uuid as _uuid

from sqlalchemy.orm import Session

import egnyte_wiring as wiring
from auth import require_manager, require_module_grant
from database import get_db

_require_hr_read = require_module_grant("hr", "viewer")


@router.get("/wiring")
def wiring_list(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """Every known slot with its effective value + where it came from, plus any
    per-record overrides. The UI renders exactly this - there is no slot that
    exists only in the database."""
    from models import EgnyteWiring
    rows = db.query(EgnyteWiring).all()
    by_slot: dict[str, list] = {}
    for r in rows:
        by_slot.setdefault(r.slot, []).append(r)
    out = []
    for spec in wiring.KNOWN_SLOTS:
        path, source = wiring.effective(spec["slot"])
        out.append({
            **{k: spec[k] for k in ("slot", "group", "label", "description", "kind",
                                    "placeholders", "overrides")},
            "default": spec["default"],
            "effective": {"path": path, "source": source},
            "overrideRows": [
                {"scopeId": r.scope_id, "path": r.path,
                 "updatedBy": r.updated_by, "updatedAt": r.updated_at}
                for r in by_slot.get(spec["slot"], []) if r.scope_id
            ],
            "customized": any(not r.scope_id for r in by_slot.get(spec["slot"], [])),
        })
    return {"slots": out}


class WiringIn(BaseModel):
    path: str
    scope_id: str = ""


@router.put("/wiring/{slot}")
def wiring_set(slot: str, body: WiringIn, user: dict = Depends(require_manager),
               db: Session = Depends(get_db)):
    from models import EgnyteWiring
    spec = wiring.known_slot(slot)
    if not spec:
        raise HTTPException(404, "Unknown wiring slot")
    path = (body.path or "").strip()
    if not path or len(path) > 800:
        raise HTTPException(400, "path is required (use DELETE to reset to the default)")
    scope = (body.scope_id or "").strip().lower()
    if scope and spec["overrides"] is None:
        raise HTTPException(400, "This slot does not take per-record overrides")
    row = (db.query(EgnyteWiring)
           .filter(EgnyteWiring.slot == slot, EgnyteWiring.scope_id == scope)
           .with_for_update().first())
    if row is None:
        row = EgnyteWiring(id=_uuid.uuid4().hex, slot=slot, scope_id=scope, path=path)
        db.add(row)
    row.path = path
    row.updated_by = user["email"]
    row.updated_at = wiring.now_iso()
    db.commit()
    return {"ok": True}


@router.delete("/wiring/{slot}")
def wiring_reset(slot: str, scope_id: str = "", user: dict = Depends(require_manager),
                 db: Session = Depends(get_db)):
    """Remove a stored wiring - the slot falls back to env var / default."""
    from models import EgnyteWiring
    if not wiring.known_slot(slot):
        raise HTTPException(404, "Unknown wiring slot")
    scope = (scope_id or "").strip().lower()
    (db.query(EgnyteWiring)
     .filter(EgnyteWiring.slot == slot, EgnyteWiring.scope_id == scope)
     .delete())
    db.commit()
    return {"ok": True}


@router.get("/my-folder")
def my_folder(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The SIGNED-IN person's own work folder - where Files opens by default.

    Deliberately separate from /person/{email}, which is HR-gated because it
    resolves somebody ELSE's folder (and that folder has a Confidential
    subfolder in it). Here the email is taken from the session and never from
    the request, so the only folder this can ever return is the caller's own,
    and no grant beyond being signed in is needed to learn where you work.

    Answers 200 with folder:null rather than 404 when the person has no wired
    folder - the browser then opens at the root, which is the old behavior, and
    a missing folder is not an error worth showing anyone."""
    from sqlalchemy import func as _f
    from models import NexusEmployee
    email = (user.get("email") or "").lower()
    if not svc.configured() or not email:
        return {"folder": None}
    emp = (db.query(NexusEmployee)
           .filter(_f.lower(NexusEmployee.work_email) == email).first())
    if not emp:
        return {"folder": None}
    try:
        res = wiring.resolve_person_folder("people.person-folder", emp, db)
    except Exception as e:      # a wiring/Egnyte hiccup must not break Files
        print(f"[egnyte] could not resolve own folder for {email}: {type(e).__name__}: {e}")
        return {"folder": None}
    folder = res.get("folder")
    return {"folder": folder, "webUrl": svc.web_url(folder) if folder else None}


@router.get("/person/{email}")
def person_folder(email: str, user: dict = Depends(_require_hr_read),
                  db: Session = Depends(get_db)):
    """Resolve a person's wired Egnyte folder for the HR person card. HR-gated
    (same grant as the card itself) because the person folder contains the
    Confidential subfolder - the employee-safe view is /myhr/egnyte-documents."""
    _guard()
    from sqlalchemy import func as _f
    from models import NexusEmployee
    emp = (db.query(NexusEmployee)
           .filter(_f.lower(NexusEmployee.work_email) == email.lower()).first())
    if not emp:
        raise HTTPException(404, "No HR record for that email")
    _assert_person_scope(emp, user, db)
    res = wiring.resolve_person_folder("people.person-folder", emp, db)
    folder = res["folder"]
    return {
        "email": email.lower(),
        "folder": folder,
        "webUrl": svc.web_url(folder) if folder else None,
        "missing": folder is None,
        "proposed": res["proposed"],
        "source": res["source"],
    }


# ── person-card actions (Aug 10 - "too hard for a normal HR user"): pointing a
# person at a folder and creating their folder set are ONE-CLICK acts on the
# People card, hr-editor gated. The Wiring tab stays the admin backstage for
# templates; nothing here requires understanding a placeholder.

_require_hr_edit = require_module_grant("hr", "editor")


class PersonFolderIn(BaseModel):
    path: str


def _emp_or_404(email: str, db: Session):
    from sqlalchemy import func as _f
    from models import NexusEmployee
    emp = (db.query(NexusEmployee)
           .filter(_f.lower(NexusEmployee.work_email) == email.lower()).first())
    if not emp:
        raise HTTPException(404, "No HR record for that email")
    return emp


def _assert_person_scope(emp, user: dict, db: Session) -> None:
    """Company-scoped People admins (hr_scope) must not resolve a private HR
    folder for someone outside their companies - 404, same as no record."""
    from auth import hr_scope
    scope = hr_scope(user, db)
    if scope is not None and (emp.company or "") not in scope:
        raise HTTPException(404, "No HR record for that email")


def _person_payload(email: str, emp, db):
    res = wiring.resolve_person_folder("people.person-folder", emp, db)
    folder = res["folder"]
    return {"email": email.lower(), "folder": folder,
            "webUrl": svc.web_url(folder) if folder else None,
            "missing": folder is None, "proposed": res["proposed"], "source": res["source"]}


@router.put("/person/{email}/folder")
def person_folder_point(email: str, body: PersonFolderIn,
                        user: dict = Depends(_require_hr_edit), db: Session = Depends(get_db)):
    """Point this person at an EXISTING Egnyte folder (stored as the per-person
    override on people.person-folder; My Documents follows automatically). The
    folder must really exist - a typo would silently point the card at nothing."""
    _guard()
    from models import EgnyteWiring
    emp = _emp_or_404(email, db)
    _assert_person_scope(emp, user, db)
    path = svc.norm((body.path or "").strip())
    if not path:
        raise HTTPException(400, "Pick a folder first")
    try:
        svc.list_folder(path)
    except svc.EgnyteError as exc:
        raise HTTPException(400, "That folder does not exist in Egnyte" if exc.status == 404 else str(exc))
    scope = email.lower()
    row = (db.query(EgnyteWiring)
           .filter(EgnyteWiring.slot == "people.person-folder", EgnyteWiring.scope_id == scope)
           .with_for_update().first())
    if row is None:
        row = EgnyteWiring(id=_uuid.uuid4().hex, slot="people.person-folder", scope_id=scope, path=path)
        db.add(row)
    row.path = path
    row.updated_by = user["email"]
    row.updated_at = wiring.now_iso()
    db.commit()
    import egnyte_docs_cache
    egnyte_docs_cache.forget(email)      # My Documents reads the new folder now
    return _person_payload(email, emp, db)


@router.post("/person/{email}/provision")
def person_folder_provision(email: str, user: dict = Depends(_require_hr_edit),
                            db: Session = Depends(get_db)):
    """Create the person's standard folder set (the person folder and its six
    subfolders, people.person-subfolders) under the wired location.
    Idempotent - an existing folder just gains any missing subfolders."""
    _guard()
    emp = _emp_or_404(email, db)
    _assert_person_scope(emp, user, db)
    try:
        wiring.provision_person_folder(emp, db, subfolders=True)
        import egnyte_docs_cache
        egnyte_docs_cache.forget(email)  # a kept "no folder yet" ends here
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except svc.EgnyteError as exc:
        raise HTTPException(exc.status, str(exc))
    return _person_payload(email, emp, db)


# ── folder groups (Aug 10 - "create me a folder group for people who are
# working from the US and have biweekly salary"). A plain-English prompt is
# parsed by the Claude API into a closed-vocabulary rule (egnyte_wiring
# RULE_FIELDS - the model can only produce conditions the matcher
# understands), previewed with the people it matches, attached to a real
# Egnyte folder, and saved. Membership is evaluated at resolution time, so a
# new hire who fits the rule is wired the day they appear - nobody clicks
# per-person overrides. Manager+ like the rest of the wiring.

import json as _json
import os as _os

import httpx as _httpx

_AI_MODEL = _os.getenv("NEXUS_AI_MODEL", "claude-opus-4-8")
_ANTHROPIC_API_KEY = _os.getenv("ANTHROPIC_API_KEY", "")


def _grounding(db) -> dict:
    """Real values from THIS company's data, given to the model so it maps
    words onto rows that exist instead of inventing labels."""
    from models import HrEntity, NexusEmployee
    ents = db.query(HrEntity).all()
    emps = db.query(NexusEmployee).filter(NexusEmployee.status != "offboarded").all()
    return {
        "entities": [{"name": e.name, "country": e.country or ""} for e in ents],
        "departments": sorted({e.department for e in emps if e.department}),
        "divisions": sorted({(getattr(e, "division", "") or "") for e in emps} - {""}),
    }


def _ai_parse_rule(prompt: str, grounding: dict) -> dict:
    """Prompt -> {name, conditions[], notes}. Raises HTTPException with a
    human message on any failure - the UI shows it verbatim."""
    if not _ANTHROPIC_API_KEY:
        raise HTTPException(503, "AI parsing is not configured (ANTHROPIC_API_KEY is not set on this environment).")
    fields_doc = "\n".join(f"- {k}: {v}" for k, v in wiring.RULE_FIELDS.items())
    ask = (
        "You translate a manager's plain-English description of a group of employees into a "
        "STRICT JSON rule for an internal HR system.\n\n"
        "ALLOWED FIELDS (a condition may use ONLY these; all conditions are ANDed):\n"
        f"{fields_doc}\n\n"
        "REAL DATA in this company (map words onto these, never invent values):\n"
        f"Legal entities: {_json.dumps(grounding['entities'])}\n"
        f"Departments: {_json.dumps(grounding['departments'])}\n"
        f"Divisions: {_json.dumps(grounding['divisions'])}\n\n"
        "Mapping hints: 'working in/from the US' -> entity_country US; 'India team' -> entity_country IN; "
        "'biweekly salary/pay' -> pay_type hourly; 'monthly salary/fixed salary' -> pay_type fixed; "
        "'contractors' -> employment_type contractor.\n\n"
        f"MANAGER'S DESCRIPTION: {prompt}\n\n"
        'Answer with ONLY this JSON (no fences, no prose): {"name": "<short Title Case group name>", '
        '"conditions": [{"field": "<allowed field>", "value": "<value>"}], '
        '"notes": "<anything in the description you could NOT map, else empty string>"}'
    )
    # Errors here are 503/424, NEVER 502: Cloudflare replaces an origin 502
    # with its own branded HTML error page, so the UI showed a bare "API error
    # 502" instead of the real reason (Aug 10). The details below surface
    # verbatim in the UI and the true upstream error is printed to the logs.
    try:
        with _httpx.Client(timeout=60) as client:
            r = client.post(
                "https://api.anthropic.com/v1/messages",
                headers={"x-api-key": _ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01",
                         "content-type": "application/json"},
                json={"model": _AI_MODEL, "max_tokens": 500,
                      "messages": [{"role": "user", "content": ask}]},
            )
        if r.status_code != 200:
            snippet = (r.text or "")[:200]
            print(f"[egnyte-groups] AI call failed: HTTP {r.status_code}: {snippet}")
            raise HTTPException(424, f"The AI service answered {r.status_code}: {snippet}")
        text = "".join(b.get("text", "") for b in r.json().get("content", []) if b.get("type") == "text").strip()
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"[egnyte-groups] AI call failed: {type(e).__name__}: {e}")
        raise HTTPException(503, f"The AI service could not be reached ({type(e).__name__}) - try again in a moment.")
    if text.startswith("```"):
        text = text.strip("`").removeprefix("json").strip()
    try:
        parsed = _json.loads(text)
    except Exception:
        raise HTTPException(424, "The AI answer could not be understood - try rephrasing the description.")
    conditions, dropped = [], []
    for c in (parsed.get("conditions") or []):
        f, v = (c.get("field") or "").strip(), str(c.get("value") or "").strip()
        if f in wiring.RULE_FIELDS and v:
            conditions.append({"field": f, "value": v})
        elif f or v:
            dropped.append(f or v)
    notes = (parsed.get("notes") or "").strip()
    if dropped:
        notes = (notes + " " if notes else "") + f"Ignored unmappable condition(s): {', '.join(dropped)}."
    if not conditions:
        raise HTTPException(400, "Nothing in that description mapped to people data - try naming a country, company, department, pay cycle, or employment type.")
    return {"name": (parsed.get("name") or "").strip() or "New Folder Group",
            "conditions": conditions, "notes": notes}


def _suggest_folders(rule: list, db) -> list:
    """Existing HR parent folders that plausibly host this cohort - the
    entities the rule points at, their Human Resources buckets. Best effort,
    capped, and only ever REAL folders (walked, not constructed)."""
    from models import HrEntity
    want_country = next((c["value"] for c in rule if c["field"] == "entity_country"), "")
    want_company = next((c["value"] for c in rule if c["field"] == "company"), "")
    ents = db.query(HrEntity).all()
    fold = wiring._fold
    cands = [e for e in ents
             if (not want_country or fold(e.country or "") == fold(want_country))
             and (not want_company or fold(want_company) in fold(e.name or ""))]
    out = []
    try:
        roots = svc.list_folder("/Shared/#Entities")["folders"]
    except svc.EgnyteError:
        return out
    by_fold = {fold(f["name"]): f for f in roots}
    for e in cands[:5]:
        ename = fold(e.name or "")
        hit = by_fold.get(ename) or next(
            (f for k, f in by_fold.items() if ename and ename in k), None)
        if not hit:
            continue
        try:
            hr = next((f for f in svc.list_folder(hit["path"])["folders"]
                       if fold(f["name"]) in ("human resources", "hr")), None)
            if not hr:
                continue
            for sub in svc.list_folder(hr["path"])["folders"]:
                if fold(sub["name"]) in ("contractors", "employees"):
                    out.append(sub["path"])
        except svc.EgnyteError:
            continue
        if len(out) >= 4:
            break
    return out[:4]


class GroupDraftIn(BaseModel):
    prompt: str


class GroupIn(BaseModel):
    name: str
    prompt: str = ""
    rule: list
    path: str


def _ser_group(row, count=None) -> dict:
    return {"id": row.id, "name": row.name, "prompt": row.prompt or "",
            "rule": row.rule or [], "path": row.path, "enabled": bool(row.enabled),
            "createdBy": row.created_by, "createdAt": row.created_at,
            **({"memberCount": count} if count is not None else {})}


@router.get("/folder-groups/options")
def folder_group_options(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """Dropdown vocabulary for the no-AI rule builder: every field the matcher
    understands, with value choices drawn from THIS company's real data - so
    the builder can only produce conditions that can actually match someone."""
    g = _grounding(db)
    countries = sorted({(e.get("country") or "").strip().upper() for e in g["entities"]} - {""})
    return {"values": {
        "entity_country": countries,
        "company": sorted(e["name"] for e in g["entities"] if e.get("name")),
        "department": g["departments"],
        "division": g["divisions"],
        "employment_type": ["full_time", "part_time", "contractor", "intern"],
        "status": ["onboarding", "active", "inactive"],
        "pay_type": ["hourly", "fixed"],
        "pay_currency": ["USD", "INR"],
    }}


class GroupPreviewIn(BaseModel):
    rule: list


@router.post("/folder-groups/preview")
def folder_group_preview(body: GroupPreviewIn, user: dict = Depends(require_manager),
                         db: Session = Depends(get_db)):
    """Who a rule matches, without any AI in the loop - the dropdown builder's
    live preview. Same membership evaluation the saved group will use."""
    rule = [c for c in (body.rule or [])
            if isinstance(c, dict) and (c.get("field") or "") in wiring.RULE_FIELDS and str(c.get("value") or "").strip()]
    if not rule:
        raise HTTPException(400, "Add at least one condition")
    members = wiring.people_matching(rule, db)
    return {
        "rule": rule,
        "members": [{"email": (m.work_email or "").lower(), "name": wiring.person_label(m)} for m in members],
        "folderSuggestions": _suggest_folders(rule, db),
    }


@router.post("/folder-groups/draft")
def folder_group_draft(body: GroupDraftIn, user: dict = Depends(require_manager),
                       db: Session = Depends(get_db)):
    _guard()
    prompt = (body.prompt or "").strip()
    if len(prompt) < 8:
        raise HTTPException(400, "Describe the group in a sentence - who is it for?")
    parsed = _ai_parse_rule(prompt, _grounding(db))
    members = wiring.people_matching(parsed["conditions"], db)
    return {
        "name": parsed["name"],
        "rule": parsed["conditions"],
        "notes": parsed["notes"],
        "members": [{"email": (m.work_email or "").lower(), "name": wiring.person_label(m)} for m in members],
        "folderSuggestions": _suggest_folders(parsed["conditions"], db),
    }


@router.get("/folder-groups")
def folder_groups_list(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    from models import EgnyteFolderGroup
    rows = db.query(EgnyteFolderGroup).order_by(EgnyteFolderGroup.created_at.desc()).all()
    return {"groups": [_ser_group(r, len(wiring.people_matching(r.rule or [], db))) for r in rows]}


@router.post("/folder-groups")
def folder_group_create(body: GroupIn, user: dict = Depends(require_manager),
                        db: Session = Depends(get_db)):
    _guard()
    from models import EgnyteFolderGroup
    name = (body.name or "").strip()
    path = svc.norm((body.path or "").strip())
    rule = [c for c in (body.rule or [])
            if isinstance(c, dict) and (c.get("field") or "") in wiring.RULE_FIELDS and str(c.get("value") or "").strip()]
    if not name:
        raise HTTPException(400, "Give the group a name")
    if not rule:
        raise HTTPException(400, "The group needs at least one condition")
    if path in ("", "/", "/Shared"):
        raise HTTPException(400, "Pick the group's folder first")
    try:
        svc.list_folder(path)
    except svc.EgnyteError as exc:
        raise HTTPException(400, "That folder does not exist in Egnyte" if exc.status == 404 else str(exc))
    row = EgnyteFolderGroup(id=_uuid.uuid4().hex, name=name, prompt=(body.prompt or "").strip(),
                            rule=rule, path=path, enabled=1,
                            created_by=user["email"], created_at=wiring.now_iso(),
                            updated_by=user["email"], updated_at=wiring.now_iso())
    db.add(row)
    db.commit()
    return _ser_group(row, len(wiring.people_matching(rule, db)))


@router.delete("/folder-groups/{gid}")
def folder_group_delete(gid: str, user: dict = Depends(require_manager),
                        db: Session = Depends(get_db)):
    from models import EgnyteFolderGroup
    n = db.query(EgnyteFolderGroup).filter(EgnyteFolderGroup.id == gid).delete()
    db.commit()
    if not n:
        raise HTTPException(404, "No such folder group")
    return {"ok": True}


@router.post("/folder-groups/{gid}/sync")
def folder_group_sync(gid: str, user: dict = Depends(require_manager),
                      db: Session = Depends(get_db)):
    """Make Egnyte match the rule: every matching person gets a subfolder in
    the group folder (found by folded name-match, created with the standard
    Contractor Documents + Confidential set when missing). One folder listing,
    not one walk per person."""
    _guard()
    from models import EgnyteFolderGroup
    row = db.query(EgnyteFolderGroup).filter(EgnyteFolderGroup.id == gid).first()
    if not row:
        raise HTTPException(404, "No such folder group")
    members = wiring.people_matching(row.rule or [], db)
    try:
        children = svc.list_folder(row.path)["folders"]
    except svc.EgnyteError as exc:
        raise HTTPException(exc.status, f"Could not open the group folder: {exc}")
    fold = wiring._fold
    by_fold = [(fold(f["name"]), f["name"]) for f in children]
    existing, created, errors = [], [], []
    for m in members:
        label = wiring.person_label(m)
        want = fold(label)
        if not want:
            continue
        hit = next((n for k, n in by_fold if k == want), None) \
            or next((n for k, n in by_fold if k.startswith(want)), None) \
            or next((n for k, n in by_fold if want in k), None)
        if hit:
            existing.append({"name": label, "folder": f"{row.path}/{hit}"})
            continue
        target = svc.norm(f"{row.path}/{label}")
        try:
            svc.create_folder(target)
            for sub in ("Contractor Documents", "Confidential"):
                try:
                    svc.create_folder(f"{target}/{sub}")
                except svc.EgnyteError:
                    pass
            created.append({"name": label, "folder": target})
        except svc.EgnyteError as exc:
            errors.append({"name": label, "error": str(exc)})
    return {"members": len(members), "created": created, "existing": existing, "errors": errors}
