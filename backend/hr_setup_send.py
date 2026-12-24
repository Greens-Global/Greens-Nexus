"""Sending the setup emails (Neil, 12/24/2026; the letters are hr_setup_email.py).

  temporary password -> PERSONAL email, the moment Provision makes the account.
                        On its own: never the username, never stored or logged,
                        and never left in the sending mailbox's Sent Items.
  account ready      -> PERSONAL email, right after it. Held when the password
                        email failed (its first step would be untrue) or the
                        person has no manager (it promises one).
  first day          -> WORK email, from 6 AM their time on the start date. Only
                        people who start on or after the day this was released.

`hr_setup_emails` keeps one row a person, email and start date: the claim that
stops a second automatic send, and what HR can be told. All three are from Human
Resources and the company, replies to the company's HR mailbox.

Runs from setup_email_loop (main.py's lifespan) every 15 minutes, in a thread.
Switches: Workflows > Automations (`hr_setup_emails`), Settings > Emails &
Reminders > First Day Email.
"""
import asyncio
import os
from datetime import datetime, timedelta, timezone

import job_switch
from models import HrProvisionRun, HrSetupEmail, NexusEmployee, NexusSetting

SINCE = "hr.setup_emails_from"          # the day this was released
CHECK_EVERY_SEC = 15 * 60
SEND_HOUR, LATE_DAYS, TRIES = 6, 14, 3
NO_MANAGER = "No manager on the record. Add one, then send it."


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def apply_once(db) -> dict | None:
    """At startup, once: the onboarding learning paths, and the day first day
    emails begin. Needs Neil's own People record, so an empty or test database
    is left alone. Returns what the paths pass made, or None."""
    import hr_onboarding_training
    owner = "neil@greensglobal.com"
    if db.get(NexusSetting, SINCE) or db.query(NexusEmployee.id).filter(NexusEmployee.work_email == owner).first() is None:
        return None
    made = hr_onboarding_training.seed_paths(db, owner)
    now = _now()
    db.add(NexusSetting(key=SINCE, value=now[:10], updated_by=owner, updated_at=now))
    db.commit()
    return made


# ── one send ─────────────────────────────────────────────────────────────────

def _record(db, emp, kind: str) -> HrSetupEmail:
    key = f"{emp.id}:{kind}:{(emp.start_date or '')[:10]}"
    row = db.get(HrSetupEmail, key)
    if row is None:
        row = HrSetupEmail(id=key, employee_id=emp.id, kind=kind, status="", error="", tries=0, to_email="", sent_at="", sent_by="", created_at=_now())
        db.add(row)
    return row


def _done(db, row, ok: bool, detail: str, to: str, by: str) -> None:
    row.status, row.to_email, row.sent_by, row.tries = "sent" if ok else "failed", to, by, (row.tries or 0) + 1
    row.error = "" if ok else (detail or "")[:300]
    row.sent_at = _now() if ok else (row.sent_at or "")
    db.commit()


def _mail(to: str, c: dict, subject: str, html: str) -> tuple:
    from routers import esign
    sender = os.getenv("NEXUS_FROM_EMAIL", "")
    if not sender:
        return False, "NEXUS_FROM_EMAIL not set"
    return esign._graph_send_mail(from_addr=sender, display_name=f"Human Resources, {c['company']}", to_email=to, subject=subject,
                                  html=html, reply_to=c["hr"]["email"])


def send_password(db, emp, password: str, by: str) -> tuple:
    """(ok, detail). Graph's JSON send, not the MIME one the rest use: only it can
    keep the message out of Sent Items. The From name reads Nexus for that reason."""
    import graph_mail
    import httpx
    import hr_setup_email
    row, sender = _record(db, emp, "password"), os.getenv("NEXUS_FROM_EMAIL", "")
    if not emp.personal_email or not sender:
        ok, detail = False, "no personal email on file" if not emp.personal_email else "NEXUS_FROM_EMAIL not set"
    else:
        c = hr_setup_email.context_for(db, emp)
        subject, html = hr_setup_email.temporary_password(c, password)
        try:
            r = httpx.post(f"https://graph.microsoft.com/v1.0/users/{sender}/sendMail",
                           headers={"Authorization": f"Bearer {graph_mail._graph_token()}"}, timeout=20,
                           json={"message": {"subject": subject, "body": {"contentType": "HTML", "content": html},
                                             "toRecipients": [{"emailAddress": {"address": emp.personal_email}}],
                                             "replyTo": [{"emailAddress": {"address": c["hr"]["email"]}}]}, "saveToSentItems": False})
            ok, detail = r.is_success, "" if r.is_success else f"the mail service answered {r.status_code}"
        except Exception as e:   # noqa: BLE001 - the type only: an error's text could echo the message
            ok, detail = False, type(e).__name__
    _done(db, row, ok, detail, emp.personal_email or "", by)
    return ok, detail


def password_emailed(db, emp) -> bool:
    return db.query(HrSetupEmail.id).filter(HrSetupEmail.employee_id == emp.id, HrSetupEmail.kind == "password",
                                            HrSetupEmail.status == "sent").first() is not None


def send_account(db, emp, by: str) -> tuple:
    """Account Ready, to the personal email. (ok, detail)."""
    import hr_setup_email
    if not emp.personal_email:
        return False, "no personal email on file"
    c = hr_setup_email.context_for(db, emp)
    if c["missing"]:
        return False, NO_MANAGER
    c["password_sent"] = password_emailed(db, emp)
    row = _record(db, emp, "account")
    ok, detail = _mail(emp.personal_email, c, *hr_setup_email.account_ready(c))
    _done(db, row, ok, detail, emp.personal_email, by)
    return ok, detail


# ── the first day pass ───────────────────────────────────────────────────────

def _due(db, emp, now) -> bool:
    from zoneinfo import ZoneInfo
    import item_due
    local = now.astimezone(ZoneInfo(item_due.zone_for(db, emp.work_email)))
    day = local.strftime("%Y-%m-%d")
    fresh = (now - timedelta(minutes=30)).isoformat()      # a new mailbox needs a little while to open
    if db.query(HrProvisionRun.id).filter(HrProvisionRun.employee_id == emp.id, HrProvisionRun.started_at > fresh).first() is not None:
        return False
    return emp.start_date[:10] < day or (emp.start_date[:10] == day and local.hour >= SEND_HOUR)


def _hold(db, row, emp) -> None:
    """No manager yet: say so to HR once, and look again on the next pass."""
    if row.status == "held":
        return
    import hr_access
    from routers.hr import _hr_notify
    name = (emp.display_name or f"{emp.first_name} {emp.last_name or ''}").strip()
    row.status, row.error = "held", NO_MANAGER
    for hr in hr_access.hr_contacts(db, emp.company or ""):
        _hr_notify(db, hr, f"First Day Email Waiting: {name}", f"{name} has no manager on their record. Add one and the email goes out by itself.",
                   ref_id=row.id, action={"view": "hr", "sub": f"employee:{emp.id}"})
    db.commit()


def run_first_day(now=None) -> int:
    if job_switch.off("hr_setup_emails"):
        return 0
    import hr_reminder_config
    import hr_setup_email
    from database import SessionLocal
    now, sent, db = now or datetime.now(timezone.utc), 0, SessionLocal()
    try:
        since = getattr(db.get(NexusSetting, SINCE), "value", "") or ""
        if not since or not hr_reminder_config.get_config(db)["firstDayEmail"]["enabled"]:
            return 0
        low = max(since, (now - timedelta(days=LATE_DAYS)).strftime("%Y-%m-%d"))
        high = (now + timedelta(days=1)).strftime("%Y-%m-%d")
        people = (db.query(NexusEmployee).filter(NexusEmployee.start_date >= low, NexusEmployee.start_date <= high + "~",
                                                 NexusEmployee.status.in_(("active", "onboarding")), NexusEmployee.m365_id != "",
                                                 NexusEmployee.work_email != "").all())
        for eid in [p.id for p in people]:
            try:
                emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).with_for_update().first()
                if emp is None or emp.deleted_at or not emp.m365_id or not _due(db, emp, now):
                    db.rollback()
                    continue
                row = _record(db, emp, "first_day")
                if row.status in ("sent", "sending") or (row.tries or 0) >= TRIES:
                    db.rollback()
                    continue
                c = hr_setup_email.context_for(db, emp)
                if c["missing"]:
                    _hold(db, row, emp)
                    continue
                row.status = "sending"
                db.commit()              # claimed before it leaves: never twice
                ok, detail = _mail(emp.work_email, c, *hr_setup_email.setup_guide(c))
                _done(db, row, ok, detail, emp.work_email, "nexus")
                sent += 1 if ok else 0
            except Exception as e:   # noqa: BLE001 - one person never stops the rest
                db.rollback()
                print(f"[setup-email] {eid} skipped: {type(e).__name__}: {str(e)[:120]}")
        return sent
    finally:
        db.close()


async def setup_email_loop():
    await asyncio.sleep(300)
    while True:
        try:
            n = await asyncio.to_thread(run_first_day)
            if n:
                print(f"[setup-email] {n} first day email(s) sent")
        except Exception as e:   # noqa: BLE001 - the loop never dies
            print(f"[setup-email] pass failed: {type(e).__name__}")
        await asyncio.sleep(CHECK_EVERY_SEC)
