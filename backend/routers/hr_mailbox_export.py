"""The mailbox export of someone who left.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import httpx
import json
import os
import people_guard
import re
import tempfile
import threading
import time
import uuid
import zipfile
from database import SessionLocal, get_db
from datetime import datetime, timezone
from fastapi import Depends, HTTPException
from models import HrMailboxExport, NexusEmployee
from sqlalchemy.orm import Session
from typing import Optional
from routers import hr
from routers.hr import router

# ---------------------------------------------------------------------------
# Mailbox export - zip every message (.eml) from a person's Entra mailbox.
# Needs the tenant-wide Mail.Read application permission (admin consent); without
# it Graph returns 401/403 and the job is marked with a clear message. Runs in a
# background thread so a large mailbox doesn't block the request.
# ---------------------------------------------------------------------------

_EXPORT_BUCKET  = hr._DOC_BUCKET       # private hr-docs bucket, signed-URL download
_EXPORT_MSG_CAP = 20000             # safety ceiling for very large mailboxes


def _ser_export(j: HrMailboxExport) -> dict:
    return {
        "id": j.id, "employeeId": j.employee_id, "status": j.status, "message": j.message,
        "count": j.count, "total": j.total, "hasFile": bool(j.storage_path),
        "createdAt": j.created_at, "updatedAt": j.updated_at,
    }


def _clean_part(s: str, n: int) -> str:
    """Filesystem-safe but human-readable: keep spaces, drop only illegal chars."""
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip()
    return s[:n].strip()


def _export_filename(m: dict, used: set) -> str:
    """`<date> - <sender> - <subject>.eml`, deduped. Uses the sender's display
    name (falls back to their address, then to the first recipient for sent mail)."""
    ts = (m.get("receivedDateTime") or "")[:10] or "nodate"
    frm = ((m.get("from") or {}).get("emailAddress")) or {}
    who = frm.get("name") or frm.get("address")
    if not who:
        rcpts = m.get("toRecipients") or []
        first = (rcpts[0].get("emailAddress") if rcpts else {}) or {}
        who = ("to " + (first.get("name") or first.get("address"))) if (first.get("name") or first.get("address")) else "unknown"
    who = _clean_part(who, 40) or "unknown"
    subj = _clean_part(m.get("subject") or "no subject", 70) or "no subject"
    base = f"{ts} - {who} - {subj}"
    name = f"{base}.eml"
    i = 2
    while name in used:
        name = f"{base} ({i}).eml"
        i += 1
    used.add(name)
    return name


def _after_export(job_id: str, m365_id: str, ok: bool, why: str = "") -> None:
    """The license waits for the export (Neil, 11/14/2026): once the export
    is done it is released; a failed export keeps it, and the exit says
    "Mailbox export failed - license kept" for HR. So does one that finished
    with messages missing (`ok` with a `why`; People review, 12/29/2026):
    without its license the mailbox is deleted, and those messages with it.
    Its own session, on the export's own thread - never the event loop."""
    db = SessionLocal()
    try:
        job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first() if job else None
        if emp is None:
            return
        import exit_statement
        if ok and why:
            exit_statement.flag_for_email(db, emp.work_email, "mailbox_export_failed", f"{why} - license kept")
        elif ok and not hr._entra_writes_enabled():
            # Only production releases a license (apply_status_change starts
            # no export from another site; this is the backstop).
            exit_statement.flag_for_email(db, emp.work_email, "m365_issue",
                                          f"Mailbox exported, but the license was not released: {hr.M365_NOT_FROM_HERE}")
        elif ok:
            try:
                got = hr._graph_remove_all_licenses(hr._graph_token(), m365_id)
                exit_statement.record_for_email(db, emp.work_email, job.requested_by, "license_released",
                                                f"Mailbox exported, then the license was released ({got})")
            except Exception as e:   # noqa: BLE001 - said on the exit, never silent
                exit_statement.flag_for_email(db, emp.work_email, "m365_issue",
                                              f"Mailbox exported, but the license was not released: {str(e)[:160]}")
        else:
            exit_statement.flag_for_email(db, emp.work_email, "mailbox_export_failed",
                                          "Mailbox export failed - license kept"
                                          + (f" ({why[:160]})" if why else ""))
        db.commit()
    except Exception as e:   # noqa: BLE001
        print(f"[hr] after-export step failed for {job_id}: {e}")
    finally:
        db.close()


def _run_mailbox_export(job_id: str, m365_id: str, release_license: bool = False) -> None:
    """The export; with `release_license` the license is released only once
    it has finished (or kept when it failed) - _after_export."""
    ok, why = False, "it stopped before it finished"
    try:
        ok, why = hr._export_mailbox(job_id, m365_id)
    finally:
        if release_license:
            _after_export(job_id, m365_id, ok, why)


def _export_mailbox(job_id: str, m365_id: str) -> tuple:
    """(finished, why not). Finished WITH a reason = the file is there but
    messages are missing from it - it stopped at the cap, or Microsoft would
    not hand some over - so the caller keeps the license (_after_export)."""
    db = SessionLocal()
    tmp_path = None
    try:
        job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
        if not job:
            return False, "the export job is gone"
        stopped = "Stopped: this person is no longer Inactive or Left, so their mailbox was not exported."
        if not hr._still_leaving(db, job.employee_id):
            raise RuntimeError(stopped)
        job.status = "running"; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        headers = {"Authorization": f"Bearer {hr._graph_token()}"}

        def graph_get(url: str, **kw) -> httpx.Response:
            """One Graph read that survives a long export (People review,
            11/11/2026): an expired token is renewed once (an app token lasts
            about an hour, a big mailbox takes longer), and a throttle (429) or
            a server error is retried with backoff - Retry-After when Graph
            gives it - before the answer is taken as it is."""
            renewed, extra = False, kw.get("extra_headers") or {}
            for attempt in range(5):
                try:
                    r = httpx.get(url, headers={**headers, **extra}, timeout=60)
                except httpx.HTTPError:
                    if attempt == 4:
                        raise
                    time.sleep(2 ** attempt)
                    continue
                if r.status_code == 401 and not renewed:
                    headers["Authorization"] = f"Bearer {hr._graph_token()}"
                    renewed = True
                    continue
                if r.status_code == 429 or r.status_code >= 500:
                    if attempt == 4:
                        return r
                    wait = r.headers.get("Retry-After", "")
                    time.sleep(min(int(wait), 60) if wait.isdigit() else 2 ** attempt)
                    continue
                return r
            return r

        # Total up front so the UI can show a real progress bar (best-effort - a
        # 401/403 here means Mail.Read isn't consented; the message loop reports it).
        try:
            cr = graph_get(f"{hr._GRAPH}/users/{m365_id}/messages/$count", extra_headers={"ConsistencyLevel": "eventual"})
            if cr.is_success and cr.text.strip().isdigit():
                job.total = min(int(cr.text.strip()), hr._EXPORT_MSG_CAP)
                job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        except Exception:
            pass
        tf = tempfile.NamedTemporaryFile(suffix=".zip", delete=False); tf.close(); tmp_path = tf.name
        count = 0
        beat = time.time()   # the last sign of life written to the job (fail_stale_mailbox_exports)
        skipped = []   # messages Graph would not hand over, even after retries - listed, never silent
        capped = False
        used = set()   # keep zip entry names unique + readable
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            url = f"{hr._GRAPH}/users/{m365_id}/messages?$select=id,subject,receivedDateTime,from,toRecipients&$top=100"
            while url:
                if count >= hr._EXPORT_MSG_CAP:
                    capped = True
                    break
                if not hr._still_leaving(db, job.employee_id):   # re-checked every page of 100
                    raise RuntimeError(stopped)
                r = graph_get(url)
                if r.status_code in (401, 403):
                    raise RuntimeError("Graph denied mailbox read - grant the Mail.Read application permission and admin consent.")
                if not r.is_success:
                    raise RuntimeError(f"Graph error: {r.text[:200]}")
                data = r.json()
                for m in data.get("value", []):
                    mid = m.get("id")
                    if not mid:
                        continue
                    if count >= hr._EXPORT_MSG_CAP:
                        capped = True
                        break
                    if time.time() - beat > 300:
                        # Still alive while Microsoft throttles: progress alone is
                        # written every 25 messages, which can be a long while.
                        job.count = count; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
                        beat = time.time()
                    try:
                        mime = graph_get(f"{hr._GRAPH}/users/{m365_id}/messages/{mid}/$value")
                    except httpx.HTTPError as e:
                        mime = None
                        why = type(e).__name__
                    if mime is None or not mime.is_success:
                        skipped.append(f"{m.get('receivedDateTime') or ''}\t{(m.get('subject') or '(no subject)')[:200]}"
                                       f"\t{why if mime is None else mime.status_code}")
                        continue
                    zf.writestr(_export_filename(m, used), mime.content)
                    count += 1
                    # Publish progress every 25 messages so pollers see live movement.
                    if count % 25 == 0:
                        job.count = count; job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
                if capped:
                    break
                url = data.get("@odata.nextLink")
            if skipped:
                zf.writestr("SKIPPED.txt", "Messages Microsoft 365 would not hand over (received, subject, reason):\n"
                            + "\n".join(skipped) + "\n")
        if not hr._still_leaving(db, job.employee_id):   # never store a working colleague's mail
            raise RuntimeError(stopped)
        path = f"exports/{job.employee_id}/{job_id}.zip"
        size = os.path.getsize(tmp_path)

        def chunks():
            # Streamed from disk, never read whole into the API's memory.
            with open(tmp_path, "rb") as fh:
                while True:
                    block = fh.read(1 << 20)
                    if not block:
                        return
                    yield block

        up = httpx.post(
            f"{hr._SUPABASE_URL}/storage/v1/object/{_EXPORT_BUCKET}/{path}",
            headers={**hr._storage_headers(), "Content-Type": "application/zip", "x-upsert": "true",
                     "Content-Length": str(size)},
            content=chunks(), timeout=600,
        )
        if not up.is_success:
            raise RuntimeError(f"Upload failed: {up.text[:200]}")
        job.storage_path = path; job.count = count; job.status = "done"
        # The message says what is NOT in the file too - an export is offboarding evidence.
        parts = [f"{count} message{'s' if count != 1 else ''} exported"]
        if skipped:
            parts.append(f"{len(skipped)} could not be read (listed in SKIPPED.txt)")
        if capped:
            parts.append(f"stopped at the {hr._EXPORT_MSG_CAP:,}-message limit")
        job.message = "; ".join(parts)
        job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        missing = []
        if capped:
            missing.append(f"Mailbox export stopped at the {hr._EXPORT_MSG_CAP:,}-message limit")
        if skipped:
            missing.append(f"{len(skipped)} message{'s' if len(skipped) != 1 else ''} could not be read")
        return True, " and ".join(missing)
    except Exception as e:
        try:
            job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
            if job:
                job.status = "error"; job.message = str(e)[:300]
                job.updated_at = datetime.now(timezone.utc).isoformat(); db.commit()
        except Exception:
            pass
        return False, str(e)[:300]
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
        db.close()


def _audit_mailbox(db: Session, user: dict, emp: NexusEmployee, action: str) -> None:
    from models import AuditLog
    db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                    user_role=str(user.get("role") or ""), action=action,
                    resource_type="employee", resource_id=emp.id,
                    details=json.dumps({"employee": emp.work_email or ""})))


# A job still pending or running this long after its last sign of life has
# lost whatever carried it: the export runs on a thread, and a deploy restarts
# the worker under it. A running export writes its progress every 25 messages.
_EXPORT_STALE_SEC = 1800
EXPORT_INTERRUPTED = "The export was interrupted - start it again"


def _export_live(job: HrMailboxExport) -> bool:
    return (job.status or "") in ("pending", "running")


def fail_stale_mailbox_exports(db: Session, jobs: Optional[list] = None) -> int:
    """Mark the exports nothing will ever finish as failed (People review,
    12/29/2026): one cut off by a restart read "pending" / "running" for good.
    Its license is kept - nothing here releases one - and the offboarding says
    so, as for any failed export. `jobs` = the ones a route already holds
    (no extra read); none given = every live job, for a start-up pass.
    Commits when it changed something. Returns how many it failed."""
    if jobs is None:
        jobs = db.query(HrMailboxExport).filter(HrMailboxExport.status.in_(("pending", "running"))).all()
    now = datetime.now(timezone.utc)
    failed = 0
    for job in jobs:
        if job is None or not _export_live(job):
            continue
        try:
            age = (now - datetime.fromisoformat(job.updated_at or job.created_at or "")).total_seconds()
        except (TypeError, ValueError):
            continue
        if age < _EXPORT_STALE_SEC:
            continue
        job.status, job.message, job.updated_at = "error", EXPORT_INTERRUPTED, now.isoformat()
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first()
        if emp is not None:
            import exit_statement
            exit_statement.flag(db, emp, "mailbox_export_failed",
                                f"Mailbox export failed - license kept ({EXPORT_INTERRUPTED})")
        failed += 1
    if failed:
        db.commit()
    return failed


@router.post("/employees/{eid}/mailbox-export")
def start_mailbox_export(eid: str, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    people_guard.refuse_acting(user, "A mailbox export")   # never through Act As (Neil, 12/29/2026)
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    hr._assert_scope(emp, hr.hr_scope(user, db))
    if not emp.m365_id:
        raise HTTPException(400, "No linked M365 account to export from")
    # A mailbox export belongs to offboarding only (Neil, Oct 22 2026) - the
    # screens start it from Offboard / Change Status; this route re-runs one
    # for someone already Inactive or Left, never for a working colleague.
    if (emp.status or "") not in ("inactive", "offboarded"):
        raise HTTPException(409, "A mailbox export is part of offboarding - offboard this person or set them "
                                 "to Inactive first.")
    hr._assert_may_export(db, user, emp)
    # The mailbox is the real person's on every site (one Microsoft tenant):
    # only production reads it out (People review, 12/29/2026).
    if not hr._entra_writes_enabled():
        raise HTTPException(409, "A mailbox is exported from the production site only - "
                                 "this site does not read real mailboxes.")
    # One export at a time per person (People review, 12/29/2026): a second
    # press while one is on its way gets that one back. One that died is
    # failed first, so it never blocks a new start.
    live = (db.query(HrMailboxExport)
            .filter(HrMailboxExport.employee_id == eid, HrMailboxExport.status.in_(("pending", "running")))
            .order_by(HrMailboxExport.created_at.desc()).all())
    fail_stale_mailbox_exports(db, live)
    running = next((j for j in live if _export_live(j)), None)
    if running is not None:
        return _ser_export(running)
    now = datetime.now(timezone.utc).isoformat()
    job = HrMailboxExport(id=str(uuid.uuid4()), employee_id=eid, requested_by=user["email"],
                          status="pending", created_at=now, updated_at=now)
    db.add(job)
    _audit_mailbox(db, user, emp, "Started a mailbox export")
    db.commit(); db.refresh(job)
    threading.Thread(target=hr._run_mailbox_export, args=(job.id, emp.m365_id), daemon=True).start()
    return _ser_export(job)


@router.get("/employees/{eid}/mailbox-export")
def latest_mailbox_export(eid: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    hr._assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == eid).first(), hr.hr_scope(user, db))
    job = (db.query(HrMailboxExport).filter(HrMailboxExport.employee_id == eid)
           .order_by(HrMailboxExport.created_at.desc()).first())
    fail_stale_mailbox_exports(db, [job])   # one a restart cut off is said as failed on the next look
    return _ser_export(job) if job else None


@router.get("/mailbox-exports/{job_id}")
def mailbox_export_status(job_id: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
    if not job:
        raise HTTPException(404, "Export not found")
    hr._assert_scope(db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first(), hr.hr_scope(user, db))
    fail_stale_mailbox_exports(db, [job])
    return _ser_export(job)


@router.get("/mailbox-exports/{job_id}/url")
def mailbox_export_url(job_id: str, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """The download hands over every message, so it is the export's own rule
    (Neil, 12/29/2026): a People editor, never through Act As, never the
    mailbox of someone above your tier or of an Administrator. Reading how an
    export is going stays open to a viewer - it carries progress only."""
    people_guard.refuse_acting(user, "A mailbox export")
    job = db.query(HrMailboxExport).filter(HrMailboxExport.id == job_id).first()
    if not job or not job.storage_path:
        raise HTTPException(404, "No export file yet")
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == job.employee_id).first()
    hr._assert_scope(emp, hr.hr_scope(user, db))
    import auth
    if emp is not None:
        hr._assert_may_export(db, user, emp)
    elif int(user.get("level", 0) or 0) < auth._LEVELS["owner"]:
        # Removed from Nexus: their tier can no longer be read, so only a
        # Super Administrator opens what is left of their mailbox.
        raise HTTPException(404, "No export file yet")
    resp = httpx.post(
        f"{hr._SUPABASE_URL}/storage/v1/object/sign/{_EXPORT_BUCKET}/{job.storage_path}",
        headers=hr._storage_headers(), json={"expiresIn": 300}, timeout=15,
    )
    if not resp.is_success:
        # 424, not 502 (People review, 12/29/2026) - see push_to_entra.
        raise HTTPException(424, f"Could not sign URL: {resp.text[:200]}")
    if emp is not None:   # every open of someone's whole mailbox is on the record
        _audit_mailbox(db, user, emp, "Downloaded a mailbox export")
        db.commit()
    return {"url": f"{hr._SUPABASE_URL}/storage/v1{resp.json()['signedURL']}", "expiresIn": 300}
