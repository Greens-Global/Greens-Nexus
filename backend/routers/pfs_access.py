"""PFS file lock: a one-time code per FILE, not per module (Charmi, 10/04).

"Add a lock icon next to the different files and when we try to click it, it
should ask for OTP to the file and not to the module, and it should send a
notification to the borrowers via email that your PFS was accessed by this
person at this time, and it should maintain a log."

How it works
  - Every guarantor (a pfs_profiles row - the "file") is locked. Opening one
    asks for a six-digit code, emailed to the person opening it (the viewer,
    never the borrower) through the same Microsoft Graph sender every other
    Nexus email uses (graph_mail).
  - The code is never stored: `code_hash` is sha256("challenge_id:code"),
    salted with an id the caller never sees. It lives 10 minutes, takes 5
    wrong tries, and a new code voids the one before it. Sending is limited
    to one code per 30 seconds and 10 an hour per person.
  - A correct code opens THAT file, for THAT browser session (the
    X-Pfs-Session header, a random id the tab keeps in sessionStorage), for
    90 minutes. A code minted for one file never opens another, and a code
    used in one tab does not open the file in another person's tab.
  - The lock is enforced HERE, on the server, by `file_gate` - a dependency
    on the whole /pfs router (routers/pfs.py) and on the affiliated entities
    router: every read, write and export of a file's data answers 423 until
    the file is open. The front end only follows what the server says.
  - On every unlock the borrowers of the file (the borrower's and the
    co-borrower's email on the Borrower tab) get an email: "Your personal
    financial statement was accessed by <name> on <MM/DD/YYYY at h:mm AM/PM>".
    A borrower opening their own file is not emailed about it.
  - pfs_access_log keeps who, which file, when and what: otp_sent, unlocked,
    failed, viewed, exported, locked, notified. Never a figure, never a code.

Local development (NEXUS_SKIP_AUTH=true): no email is sent - the code is
printed to the server console, so the lock can be tried without a mailbox.
A deployed API with no Graph credentials fails closed (503): a file must never
open on a code that was only ever printed to a log.
"""
import hashlib
import json
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from html import escape
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import auth
import cache
import client_ip
import graph_mail
import models
from auth import require_module_grant
from database import SessionLocal, get_db

_read = require_module_grant("pfs", "viewer", bypass_level="owner")
_edit = require_module_grant("pfs", "editor", bypass_level="owner")

router = APIRouter(prefix="/pfs-access", tags=["Personal Financial Statements - file lock"], dependencies=[Depends(_read)])

CODE_TTL_SEC = 600            # 10 minutes to type the code in
MAX_ATTEMPTS = 5              # wrong tries per code before it is burned
RESEND_COOLDOWN_SEC = 30
MAX_CODES_PER_HOUR = 10       # per person, every file together
UNLOCK_TTL_SEC = 5400         # one code opens the file for 90 minutes (Urmi, 10/14; was 30)
VIEW_LOG_GAP_SEC = 600        # a file re-read every few seconds logs "viewed" once per 10 minutes

# The switch the lock hangs on. On everywhere; the older PFS tests turn it off
# (the lock has its own tests in test_pfs_access.py).
LOCK_ENABLED = os.getenv("NEXUS_PFS_FILE_LOCK", "on").strip().lower() not in ("off", "0", "false", "no")
_ON_AZURE = bool(os.getenv("WEBSITE_SITE_NAME"))
SESSION_HEADER = "X-Pfs-Session"
ACTIONS = ("otp_sent", "unlocked", "failed", "viewed", "exported", "locked", "notified")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _parse(s: str) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(s)
    except (TypeError, ValueError):
        return None


def _hash_code(challenge_id: str, code: str) -> str:
    return hashlib.sha256(f"{challenge_id}:{code}".encode()).hexdigest()


def session_hash(request: Request) -> str:
    """The browser session a grant belongs to: a hash of the tab's random
    X-Pfs-Session id (never stored as sent)."""
    raw = (request.headers.get(SESSION_HEADER) or "").strip()[:200]
    return hashlib.sha256(f"pfs-session:{raw}".encode()).hexdigest()


def _ip(request: Request) -> str:
    # The address we can vouch for (client_ip.py) - the first X-Forwarded-For
    # hop is whatever a caller reaching the origin directly says it is.
    return (client_ip.client_ip(request) or "")[:60]


def log(db: Session, profile_id: str, email: str, action: str, ip: str = "", details: Optional[dict] = None) -> None:
    """One access-log row. `details` names things (a statement id, a format, a
    masked address) - never a figure and never a code."""
    db.add(models.PfsAccessLog(id=str(uuid.uuid4()), profile_id=profile_id, email=(email or "").lower(), action=action,
                               at=_iso(_now()), ip=ip, details=details or {}))


def mask_email(email: str) -> str:
    if "@" not in (email or ""):
        return "••••"
    user, dom = email.split("@", 1)
    return (user[:1] + "•" * max(2, len(user) - 1)) + "@" + dom


def person_name(db: Session, email: str) -> str:
    """The name Nexus People has for an email; the email's own name otherwise."""
    e = (email or "").strip().lower()
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == e).first()
    if emp and (emp.first_name or "").strip():
        return f"{emp.first_name} {emp.last_name or ''}".strip()
    return e.split("@")[0].replace(".", " ").title() if e else "Someone"


def us_datetime(dt: datetime) -> str:
    """MM/DD/YYYY at h:mm AM/PM, Pacific time (the company's clock)."""
    try:
        from zoneinfo import ZoneInfo
        local, tz = dt.astimezone(ZoneInfo("America/Los_Angeles")), "PT"
    except Exception:   # no tz database on this machine
        local, tz = dt.astimezone(timezone.utc), "UTC"
    hour = local.strftime("%I").lstrip("0") or "12"
    return f"{local.strftime('%m/%d/%Y')} at {hour}:{local.strftime('%M %p')} {tz}"


def _profile(db: Session, profile_id: str) -> models.PfsProfile:
    p = db.query(models.PfsProfile).filter(models.PfsProfile.id == profile_id).first()
    if not p:
        raise HTTPException(status_code=404, detail="Profile not found.")
    return p


def borrower_emails(p: models.PfsProfile) -> list[str]:
    """Where a borrower is told about an unlock: the borrower's email and the
    co-borrower's, from the Borrower tab."""
    d = p.details if isinstance(p.details, dict) else {}
    co = d.get("coBorrower") if isinstance(d.get("coBorrower"), dict) else {}
    out = []
    for e in (d.get("email"), co.get("email")):
        e = (e or "").strip().lower()
        if e and "@" in e and e not in out:
            out.append(e)
    return out


# ── The grant ────────────────────────────────────────────────────────────────
def active_grant(db: Session, email: str, profile_id: str, sess: str) -> Optional[models.PfsAccessChallenge]:
    """The used code currently opening this file for this person in this
    browser session, or None."""
    now = _iso(_now())
    return (db.query(models.PfsAccessChallenge)
            .filter(models.PfsAccessChallenge.email == (email or "").lower(),
                    models.PfsAccessChallenge.profile_id == profile_id,
                    models.PfsAccessChallenge.session_hash == sess,
                    models.PfsAccessChallenge.consumed_at != "",
                    models.PfsAccessChallenge.granted_until > now)
            .order_by(models.PfsAccessChallenge.granted_until.desc()).first())


def grant_now(db: Session, email: str, profile_id: str, request: Request, why: str = "created") -> None:
    """Open a file without a code - only for the person who just CREATED it
    (there is nothing in it yet to protect). Logged like any unlock."""
    now = _now()
    db.add(models.PfsAccessChallenge(
        id=str(uuid.uuid4()), profile_id=profile_id, email=(email or "").lower(), session_hash=session_hash(request),
        code_hash="", attempts=0, created_at=_iso(now), expires_at=_iso(now), consumed_at=_iso(now),
        granted_until=_iso(now + timedelta(seconds=UNLOCK_TTL_SEC)), target=""))
    log(db, profile_id, email, "unlocked", _ip(request), {"how": why})
    # An editor limited to certain files keeps the file they just made
    # (Neil, 10/14); someone not limited stays not limited.
    if why == "created" and file_limits(db, [email]):
        db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=(email or "").lower(), module_id=SCOPE_MODULE,
                                       scope_type=SCOPE_TYPE, scope_id=profile_id, created_by=(email or "").lower(),
                                       created_at=_iso(now)))


def _locked(profile_id: str) -> HTTPException:
    return HTTPException(status_code=423, detail={"code": "pfs_locked", "profileId": profile_id,
                                                  "message": "This file is locked. Request a one-time code to open it."})


# ── Which files a person may see (Neil, 10/14: "WHICH PFS they can see, not
# all or none, and then viewer/editor") ─────────────────────────────────────
# nexus_access_scopes rows with module "pfs" (scope_type "pfs_file", scope_id =
# the profile id) limit a person to those files; no rows = every file, as it
# was before. Owners are never limited. Viewer / Editor stays the person's
# "pfs" module grant. Unlike auth.scoped_ids there is no external-user
# fail-close here: the "pfs" grant is itself given person by person by an
# owner, and "no rows" reads "All PFS" on the Access tab.
SCOPE_MODULE = "pfs"
SCOPE_TYPE = "pfs_file"


def file_limits(db: Session, emails=None) -> dict[str, list[str]]:
    """{email: [profile ids]} for everyone limited to certain files."""
    q = db.query(models.NexusAccessScope).filter(models.NexusAccessScope.module_id == SCOPE_MODULE)
    if emails is not None:
        q = q.filter(models.NexusAccessScope.email.in_([e.lower() for e in emails] or [""]))
    out: dict[str, list[str]] = {}
    for r in q.all():
        out.setdefault((r.email or "").lower(), []).append(r.scope_id)
    return {e: sorted(set(v)) for e, v in out.items()}


def allowed_files(db: Session, user: dict) -> Optional[set[str]]:
    """The profile ids the caller may see: None = every file (owners, and
    anyone not limited), a set = only those."""
    if user.get("level", 0) >= auth._LEVELS["owner"]:
        return None
    ids = file_limits(db, [user["email"]]).get(user["email"].lower())
    return set(ids) if ids else None


def check_file(db: Session, user: dict, profile_id: str) -> None:
    """404 for a file the caller is not given - the same answer as a file that
    does not exist, so a limited person cannot tell which files there are."""
    allowed = allowed_files(db, user)
    if allowed is not None and profile_id not in allowed:
        raise HTTPException(status_code=404, detail="Profile not found.")


def file_gate(request: Request, user: dict = Depends(_read)) -> None:
    """The lock, on every route of a file: a path with {profile_id} (or a kept
    statement's {statement_id}, which belongs to one) answers 423 unless the
    caller opened that file with a code in this browser session. Routes without
    either (the list of files, the vocabulary, the ledger pickers) pass.
    A file the caller is not given (allowed_files) answers 404 first.
    Also writes the "viewed" and "exported" rows of the access log."""
    pid = request.path_params.get("profile_id")
    sid = request.path_params.get("statement_id")
    if not pid and not sid:
        return
    db = SessionLocal()
    try:
        if not pid:
            s = db.query(models.PfsStatement).filter(models.PfsStatement.id == sid).first()
            if not s:
                return          # the route answers 404 itself
            pid = s.profile_id
        # Which files the caller is given (Neil, 10/14) - enforced whether or
        # not the lock is on, before anything about the file is answered.
        check_file(db, user, pid)
        if not LOCK_ENABLED:
            return
        if not db.query(models.PfsProfile.id).filter(models.PfsProfile.id == pid).first():
            return              # 404 from the route, not a lock on nothing
        if not active_grant(db, user["email"], pid, session_hash(request)):
            raise _locked(pid)
        route = getattr(request.scope.get("route"), "path", "") or ""
        method = request.method.upper()
        if method == "GET" and route == "/pfs/profiles/{profile_id}":
            gap = _iso(_now() - timedelta(seconds=VIEW_LOG_GAP_SEC))
            recent = (db.query(models.PfsAccessLog.id)
                      .filter(models.PfsAccessLog.profile_id == pid, models.PfsAccessLog.email == user["email"].lower(),
                              models.PfsAccessLog.action == "viewed", models.PfsAccessLog.at > gap).first())
            if not recent:
                log(db, pid, user["email"], "viewed", _ip(request))
                db.commit()
        elif (method == "POST" and route == "/pfs/profiles/{profile_id}/statements") or (method == "GET" and route == "/pfs/statements/{statement_id}"):
            log(db, pid, user["email"], "exported", _ip(request), {"statement": sid} if sid else {"produced": True})
            db.commit()
    finally:
        db.close()


# ── Email ────────────────────────────────────────────────────────────────────
def _shell(title: str, body: str) -> str:
    return f"""<div style="font-family:Inter,Segoe UI,Arial,sans-serif;background:#f3f4f6;padding:28px 12px">
  <table style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border-collapse:collapse;width:100%">
    <tr><td style="background:#14532d;padding:22px 32px">
      <div style="color:#ffffff;font-size:18px;font-weight:800">Greens Nexus</div>
      <div style="color:#bbf7d0;font-size:12.5px;margin-top:4px">{escape(title)}</div>
    </td></tr>
    <tr><td style="padding:24px 32px;font-size:14px;color:#374151;line-height:1.6">{body}</td></tr>
    <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 32px;font-size:11.5px;color:#6b7280;line-height:1.5">
      This is an automated message. Please do not reply.
    </td></tr>
  </table>
</div>"""


def _code_email(code: str, file_name: str) -> str:
    return _shell("Personal Financial Statement - Access Code", f"""
      <p style="margin:0 0 14px">Use this code to open the personal financial statement of <strong>{escape(file_name)}</strong> in Nexus.</p>
      <div style="font-family:Consolas,Menlo,Courier New,monospace;font-size:30px;font-weight:800;letter-spacing:7px;color:#111827;background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:12px 18px;margin:0 0 14px">{escape(code)}</div>
      <p style="margin:0;font-size:12.5px;color:#6b7280">The code expires in 10 minutes and opens this one file for 90 minutes. If you did not ask for it, tell your administrator - the borrower is told every time their file is opened.</p>""")


def _notice_email(viewer: str, when: str) -> str:
    return _shell("Personal Financial Statement - Access Notice", f"""
      <p style="margin:0 0 12px">Your personal financial statement was accessed by <strong>{escape(viewer)}</strong> on {escape(when)}.</p>
      <p style="margin:0;font-size:12.5px;color:#6b7280">Nexus sends this every time your file is opened. If you did not expect it, contact the accounting team.</p>""")


def _send(to: list[str], subject: str, html: str) -> None:
    graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=to, cc=None, subject=subject, html=html)


def _deliver_code(to_email: str, code: str, file_name: str) -> None:
    """Email the code to the viewer. Local dev (NEXUS_SKIP_AUTH): printed to the
    server console instead. A deployed API without mail fails closed."""
    if auth.SKIP_AUTH and not _ON_AZURE:
        print(f"[pfs-lock] DEV (NEXUS_SKIP_AUTH) - code for {to_email}, file {file_name!r}: {code}")
        return
    if not graph_mail.graph_configured():
        print("[pfs-lock] Graph mail not configured - PFS access code NOT sent (fail-closed)")
        raise HTTPException(status_code=503, detail="Access codes cannot be emailed from this deployment yet.")
    try:
        _send([to_email], "Your Nexus PFS Access Code", _code_email(code, file_name))
    except graph_mail.GraphMailError as e:
        print(f"[pfs-lock] code email failed: {e}")
        raise HTTPException(status_code=502, detail="Could not email the code. Please try again in a moment.")


def notify_borrowers(profile_id: str, viewer_email: str, at_iso: str) -> None:
    """Tell the file's borrowers it was opened (after the response: a mail
    outage never keeps a file shut). The outcome goes to the access log."""
    db = SessionLocal()
    try:
        p = db.query(models.PfsProfile).filter(models.PfsProfile.id == profile_id).first()
        if not p:
            return
        to = [e for e in borrower_emails(p) if e != (viewer_email or "").lower()]
        if not to:
            return
        when = us_datetime(_parse(at_iso) or _now())
        viewer = person_name(db, viewer_email)
        sent, error = False, ""
        if auth.SKIP_AUTH and not _ON_AZURE:
            print(f"[pfs-lock] DEV - would tell {', '.join(to)}: accessed by {viewer} on {when}")
            sent = True
        elif graph_mail.graph_configured():
            try:
                _send(to, "Your Personal Financial Statement Was Accessed", _notice_email(viewer, when))
                sent = True
            except graph_mail.GraphMailError as e:
                error = str(e)[:200]
        else:
            error = "mail not configured"
        log(db, profile_id, viewer_email, "notified", "", {"to": [mask_email(e) for e in to], "sent": sent, **({"error": error} if error else {})})
        db.commit()
    finally:
        db.close()


# ── Routes ───────────────────────────────────────────────────────────────────
@router.get("/status")
def status(request: Request, user: dict = Depends(_read), db: Session = Depends(get_db)):
    """Which files are open for the caller in this browser session, until when."""
    now = _iso(_now())
    rows = (db.query(models.PfsAccessChallenge)
            .filter(models.PfsAccessChallenge.email == user["email"].lower(),
                    models.PfsAccessChallenge.session_hash == session_hash(request),
                    models.PfsAccessChallenge.consumed_at != "",
                    models.PfsAccessChallenge.granted_until > now).all())
    unlocked: dict[str, str] = {}
    for r in rows:
        if r.granted_until > unlocked.get(r.profile_id, ""):
            unlocked[r.profile_id] = r.granted_until
    return {"lockEnabled": LOCK_ENABLED, "unlockMinutes": UNLOCK_TTL_SEC // 60, "unlocked": unlocked if LOCK_ENABLED else {}}


@router.post("/files/{file_id}/code")
def request_code(file_id: str, request: Request, user: dict = Depends(_read), db: Session = Depends(get_db)):
    """Email the caller a code that opens this one file."""
    check_file(db, user, file_id)
    p = _profile(db, file_id)
    email = user["email"].lower()
    now = _now()
    C = models.PfsAccessChallenge
    mine = db.query(C).filter(C.email == email, C.code_hash != "")
    if mine.filter(C.created_at > _iso(now - timedelta(hours=1))).count() >= MAX_CODES_PER_HOUR:
        raise HTTPException(status_code=429, detail="Too many codes this hour. Try again later.")

    cid = str(uuid.uuid4())
    code = f"{secrets.randbelow(1_000_000):06d}"
    # The slot is claimed BEFORE the send (12/09/2026): the cooldown and the
    # hourly cap used to be read first and the row added after, so requests
    # sent at once all passed and each emailed a code. The row goes in
    # (committed), THEN both are read with it in; one that loses the race is
    # refused and taken out, never sent (two at the very same moment can both
    # be refused).
    db.add(C(
        id=cid, profile_id=file_id, email=email, session_hash=session_hash(request), code_hash=_hash_code(cid, code),
        attempts=0, created_at=_iso(now), expires_at=_iso(now + timedelta(seconds=CODE_TTL_SEC)), consumed_at="",
        granted_until="", target=email))
    db.commit()
    refuse = ""
    if mine.filter(C.created_at > _iso(now - timedelta(hours=1))).count() > MAX_CODES_PER_HOUR:
        refuse = "Too many codes this hour. Try again later."
    else:
        near = (mine.filter(C.id != cid, C.created_at > _iso(now - timedelta(seconds=RESEND_COOLDOWN_SEC)))
                .order_by(C.created_at.desc()).first())
        if near:
            created = _parse(near.created_at)
            left = RESEND_COOLDOWN_SEC - max(0.0, (now - created).total_seconds()) if created else RESEND_COOLDOWN_SEC
            refuse = f"Please wait {max(1, min(RESEND_COOLDOWN_SEC, int(left) + 1))} seconds before asking for another code."
    if refuse:
        db.query(C).filter(C.id == cid).delete(synchronize_session=False)
        db.commit()
        raise HTTPException(status_code=429, detail=refuse)
    try:
        _deliver_code(email, code, p.name)
    except Exception:
        # Nothing kept when the mail fails, as before: the person may ask again.
        db.rollback()
        db.query(C).filter(C.id == cid).delete(synchronize_session=False)
        db.commit()
        raise
    # A new code voids every unused one for this file: "the code we sent" is one code.
    (db.query(C)
     .filter(C.email == email, C.profile_id == file_id, C.id != cid, C.consumed_at == "")
     .update({C.expires_at: _iso(now)}, synchronize_session=False))
    log(db, file_id, email, "otp_sent", _ip(request), {"to": mask_email(email)})
    db.commit()
    return {"sentTo": mask_email(email), "expiresIn": CODE_TTL_SEC}


class VerifyBody(BaseModel):
    code: str


@router.post("/files/{file_id}/verify")
def verify(file_id: str, body: VerifyBody, request: Request, background: BackgroundTasks,
           user: dict = Depends(_read), db: Session = Depends(get_db)):
    """Check the code; a right one opens the file for 90 minutes in this
    browser session and tells the borrowers."""
    check_file(db, user, file_id)
    _profile(db, file_id)
    email = user["email"].lower()
    sess = session_hash(request)
    code = re.sub(r"\D", "", body.code or "")[:6]
    now = _now()
    row = (db.query(models.PfsAccessChallenge)
           .filter(models.PfsAccessChallenge.email == email, models.PfsAccessChallenge.profile_id == file_id,
                   models.PfsAccessChallenge.session_hash == sess, models.PfsAccessChallenge.consumed_at == "",
                   models.PfsAccessChallenge.code_hash != "")
           .order_by(models.PfsAccessChallenge.created_at.desc()).first())
    if row is None:
        raise HTTPException(status_code=400, detail="Ask for a code first.")
    expires = _parse(row.expires_at)
    if expires is None or now >= expires:
        raise HTTPException(status_code=400, detail="That code has expired. Ask for a new one.")
    # Every try is counted with ONE conditional write BEFORE the compare
    # (12/09/2026): wrong guesses sent at once used to all read attempts=0 and
    # all get compared. The write holds the row until this request commits, so
    # a parallel try waits and then sees the new count.
    took = (db.query(models.PfsAccessChallenge)
            .filter(models.PfsAccessChallenge.id == row.id, models.PfsAccessChallenge.consumed_at == "",
                    models.PfsAccessChallenge.attempts < MAX_ATTEMPTS)
            .update({models.PfsAccessChallenge.attempts: func.coalesce(models.PfsAccessChallenge.attempts, 0) + 1},
                    synchronize_session=False))
    if not took:
        db.commit()
        raise HTTPException(status_code=429, detail="Too many wrong codes. Ask for a new one.")
    if len(code) != 6 or not secrets.compare_digest(_hash_code(row.id, code), row.code_hash or ""):
        tries = (db.query(models.PfsAccessChallenge.attempts)
                 .filter(models.PfsAccessChallenge.id == row.id).scalar() or 0)
        log(db, file_id, email, "failed", _ip(request), {"attempt": tries})
        db.commit()
        left = MAX_ATTEMPTS - tries
        raise HTTPException(status_code=400 if left > 0 else 429,
                            detail=f"That code is not right. {left} {'try' if left == 1 else 'tries'} left." if left > 0
                            else "Too many wrong codes. Ask for a new one.")
    # Consumed with a conditional write too: one right code opens the file once.
    until = _iso(now + timedelta(seconds=UNLOCK_TTL_SEC))
    if not (db.query(models.PfsAccessChallenge)
            .filter(models.PfsAccessChallenge.id == row.id, models.PfsAccessChallenge.consumed_at == "")
            .update({models.PfsAccessChallenge.consumed_at: _iso(now),
                     models.PfsAccessChallenge.granted_until: until}, synchronize_session=False)):
        db.commit()
        raise HTTPException(status_code=400, detail="That code was already used. Ask for a new one.")
    db.refresh(row)
    log(db, file_id, email, "unlocked", _ip(request), {"until": row.granted_until})
    db.commit()
    background.add_task(notify_borrowers, file_id, email, row.consumed_at)
    return {"profileId": file_id, "unlockedUntil": row.granted_until}


@router.post("/files/{file_id}/lock", status_code=204)
def lock(file_id: str, request: Request, user: dict = Depends(_read), db: Session = Depends(get_db)):
    """Close the file again in this browser session before the 90 minutes run out."""
    now = _iso(_now())
    n = (db.query(models.PfsAccessChallenge)
         .filter(models.PfsAccessChallenge.email == user["email"].lower(), models.PfsAccessChallenge.profile_id == file_id,
                 models.PfsAccessChallenge.session_hash == session_hash(request), models.PfsAccessChallenge.granted_until > now)
         .update({models.PfsAccessChallenge.granted_until: now}, synchronize_session=False))
    if n:
        log(db, file_id, user["email"], "locked", _ip(request))
    db.commit()


# ── Who may open PFS: Accounting > Access (Charmi, Oct 7: "Access need to
# include access for PFS") ───────────────────────────────────────────────────
# The grant every PFS route reads is the "pfs" module grant of an Access Group
# (auth.require_module_grant("pfs", ...), bypass for owners only). This screen
# sets it per person through two Access Groups it keeps for the purpose -
# "PFS Viewer" (pfs:viewer) and "PFS Editor" (pfs:editor) - so it writes
# exactly what Roles & Access writes, and both screens show the same thing.
# A "pfs" grant that comes from some OTHER group is shown (`otherGroups`) but
# not changed here. Owners only may change it; every change is audited.
PFS_GROUPS = {"viewer": ("grp-pfs-viewer", "PFS Viewer"), "editor": ("grp-pfs-editor", "PFS Editor")}
_LEVEL_NAMES = {0: "none", 1: "viewer", 2: "editor", 3: "full"}   # "owner" below is the TIER word, never a grant level


def _owner_only(user: dict = Depends(_read)) -> dict:
    if user["level"] < auth._LEVELS["owner"]:
        raise HTTPException(status_code=403, detail="Only an owner can change who sees personal financial statements.")
    return user


def _pfs_groups(db: Session) -> dict[str, tuple[str, int]]:
    """{group id: (name, pfs rank)} for every Access Group granting "pfs"."""
    out = {}
    for g in db.query(models.NexusGroup).all():
        for part in (g.allowed_modules or "").split(","):
            mid, _, lvl = part.strip().partition(":")
            if mid == "pfs":
                rank = auth._MODULE_LEVEL_RANK.get(lvl, auth._MODULE_LEVEL_RANK["viewer"])
                out[g.id] = (g.name or g.id, max(rank, out.get(g.id, ("", 0))[1]))
    return out


def _people(db: Session) -> list[dict]:
    groups = _pfs_groups(db)
    managed_ids = {gid: lvl for lvl, (gid, _n) in PFS_GROUPS.items()}
    members: dict[str, list[str]] = {}
    for m in db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(list(groups) or [""])).all():
        members.setdefault((m.email or "").lower(), []).append(m.group_id)
    owners = {(r.email or "").lower() for r in db.query(models.NexusRole).filter(models.NexusRole.role == "owner").all()}
    limits = file_limits(db)
    names: dict[str, str] = {}
    for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "",
                                                   models.NexusEmployee.status.notin_(("inactive", "offboarded"))).all():
        email = (e.work_email or "").strip().lower()
        if email:
            names[email] = (getattr(e, "display_name", "") or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip() or email
    out = []
    for email in sorted(set(names) | set(members) | owners | set(limits)):
        gids = members.get(email, [])
        rank = max((groups[g][1] for g in gids), default=0)
        managed = max((auth._MODULE_LEVEL_RANK[managed_ids[g]] for g in gids if g in managed_ids), default=0)
        out.append({"email": email, "name": names.get(email) or person_name(db, email), "isOwner": email in owners,
                    "level": "owner" if email in owners else _LEVEL_NAMES.get(rank, "viewer"),
                    "managedLevel": _LEVEL_NAMES.get(managed, "none"),
                    "otherGroups": [{"id": g, "name": groups[g][0], "level": _LEVEL_NAMES.get(groups[g][1], "viewer")}
                                    for g in gids if g not in managed_ids],
                    "files": [] if email in owners else limits.get(email, []),
                    "canChange": email not in owners})
    return out


def _files(db: Session) -> list[dict]:
    """Every PFS file (guarantor), for the "which PFS" picker - names only."""
    return [{"id": r.id, "name": r.name or "(no name)", "archived": bool(r.archived)}
            for r in db.query(models.PfsProfile.id, models.PfsProfile.name, models.PfsProfile.archived)
            .order_by(models.PfsProfile.archived, models.PfsProfile.name).all()]


@router.get("/people")
def pfs_people(user: dict = Depends(_owner_only), db: Session = Depends(get_db)):
    """Everyone on Nexus People (active), plus anyone holding a "pfs" grant,
    with their PFS access. -> {"people": [{email, name, isOwner, level
    ("none"|"viewer"|"editor"|"full"|"owner" - what they get today, from any
    group or the owner role), managedLevel ("none"|"viewer"|"editor" - what
    this screen set), otherGroups [{id, name, level}], files (the profile ids
    the person is limited to; [] = every file), canChange}],
    "levels": ["none", "viewer", "editor"], "files": [{id, name, archived}]}.
    Owners only."""
    return {"people": _people(db), "levels": ["none", "viewer", "editor"], "files": _files(db)}


class PfsLevelBody(BaseModel):
    level: str    # none | viewer | editor
    files: Optional[list[str]] = None   # which files (profile ids); [] = every file; left out = unchanged


def _ensure_group(db: Session, level: str, by: str) -> str:
    gid, name = PFS_GROUPS[level]
    if not db.query(models.NexusGroup).filter(models.NexusGroup.id == gid).first():
        db.add(models.NexusGroup(id=gid, name=name, allowed_modules=f"pfs:{level}", created_by=by, created_at=_iso(_now()),
                                 description=f"Personal Financial Statements - {level}. Kept by Accounting > Access."))
    return gid


@router.put("/people/{email}")
def set_pfs_level(email: str, body: PfsLevelBody, user: dict = Depends(_owner_only), db: Session = Depends(get_db)):
    """Set one person's PFS access: "none" | "viewer" | "editor", and which
    files (`files`: profile ids, [] = every file, left out = unchanged;
    "none" leaves them). Writes the PFS Viewer / PFS Editor group membership
    and the person's "pfs" scope rows; a grant from another group stays (and
    is reported in `otherGroups`) - the file limit applies whatever group
    gives the grant. Audited ("pfs_access_changed").
    -> the person's row as GET /people returns it."""
    email = (email or "").strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=400, detail="Give the person's email.")
    level = (body.level or "").strip().lower()
    if level not in ("none", "viewer", "editor"):
        raise HTTPException(status_code=400, detail="level must be none, viewer or editor")
    if db.query(models.NexusRole).filter(models.NexusRole.email == email, models.NexusRole.role == "owner").first():
        raise HTTPException(status_code=400, detail="An owner always sees personal financial statements.")
    # Files change only when sent. "none" does not clear them: a "pfs" grant
    # from another group would otherwise widen to every file.
    files = None
    if body.files is not None:
        files = sorted({f.strip() for f in body.files if f and f.strip()})
        known = {r.id for r in db.query(models.PfsProfile.id).filter(models.PfsProfile.id.in_(files or [""])).all()}
        if set(files) - known:
            raise HTTPException(status_code=400, detail="One of those files no longer exists. Reload and try again.")
    before = next((p for p in _people(db) if p["email"] == email), None)
    managed_ids = [gid for gid, _n in PFS_GROUPS.values()]
    db.query(models.NexusGroupMember).filter(models.NexusGroupMember.email == email,
                                            models.NexusGroupMember.group_id.in_(managed_ids)).delete(synchronize_session=False)
    if level != "none":
        gid = _ensure_group(db, level, user["email"])
        db.add(models.NexusGroupMember(group_id=gid, email=email, added_by=user["email"], added_at=_iso(_now())))
    if files is not None:
        db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email == email,
                                                 models.NexusAccessScope.module_id == SCOPE_MODULE).delete(synchronize_session=False)
        for fid in files:
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=email, module_id=SCOPE_MODULE, scope_type=SCOPE_TYPE,
                                           scope_id=fid, created_by=user["email"], created_at=_iso(_now())))
    details = {"email": email, "from": (before or {}).get("managedLevel", "none"), "to": level}
    if files is not None:
        details.update({"filesFrom": (before or {}).get("files", []), "filesTo": files})
    db.add(models.AuditLog(timestamp=_iso(_now()), user_email=user["email"], user_role=user.get("role", ""), action="pfs_access_changed",
                           resource_type="pfs", resource_id=email, details=json.dumps(details)))
    db.commit()
    cache.module_grants.invalidate(email)
    row = next((p for p in _people(db) if p["email"] == email), None)
    return row or {"email": email, "name": person_name(db, email), "isOwner": False, "level": level, "managedLevel": level,
                   "otherGroups": [], "files": files or [], "canChange": True}


@router.get("/log")
def access_log(profile_id: Optional[str] = Query(None), limit: int = Query(200, ge=1, le=1000),
               user: dict = Depends(_edit), db: Session = Depends(get_db)):
    """The access log, newest first (owners and editors): who, which file,
    when, what. Names of files come along so the log reads on its own."""
    q = db.query(models.PfsAccessLog)
    allowed = allowed_files(db, user)
    if allowed is not None:   # an editor limited to certain files reads only their log
        q = q.filter(models.PfsAccessLog.profile_id.in_(allowed))
    if profile_id:
        q = q.filter(models.PfsAccessLog.profile_id == profile_id)
    rows = q.order_by(models.PfsAccessLog.at.desc()).limit(limit).all()
    names = {p.id: p.name for p in db.query(models.PfsProfile.id, models.PfsProfile.name)
             .filter(models.PfsProfile.id.in_({r.profile_id for r in rows} or {""})).all()}
    return [{"id": r.id, "profileId": r.profile_id, "fileName": names.get(r.profile_id, "(removed)"), "email": r.email,
             "action": r.action, "at": r.at, "ip": r.ip or "", "details": r.details if isinstance(r.details, dict) else {}} for r in rows]
