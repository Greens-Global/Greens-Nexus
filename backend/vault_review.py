"""The yearly owner access review on a company login (Neil, 12/01/2026: once
a year).

Each login's owner (else its backup owner) is asked "Who can open <login> -
still right?" - the people, audiences, live grants and outside shares its
sheet lists under Access. Still Right
(POST /credvault/credentials/{id}/access-reviewed) stamps
vault_credentials.access_reviewed_at; Change is the login's own Edit and
Share, nothing new. A login is due REVIEW_DAYS after its last review, or
after it was added when it was never reviewed.

Where it asks: one My Work row per login (my_work_sources "passwords"), and
ONE bell per reviewer, rolled up by the vault's daily pass
(credvault.run_daily_rotation_reminders, reminders_loop, in a thread) and
rewritten in place - raised again when the list changes or a week after it
was last raised, closed when nothing is due.
"""
import json
import uuid
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func

import models
from notify_company import notification_company

REVIEW_DAYS = 365
NTYPE = "vault_access_review"
AGAIN_DAYS = 7          # an unchanged bell is raised again weekly, like vault_alerts
_MAX_NAMES = 8


def _today() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def due_on(c) -> str:
    """YYYY-MM-DD the login's next review is due, '' when it has no date."""
    last = (c.access_reviewed_at or c.created_at or "").replace("Z", "+00:00")
    try:
        return (date.fromisoformat(last[:10]) + timedelta(days=REVIEW_DAYS)).isoformat()
    except ValueError:
        return ""


def reviewer(c) -> str:
    return (c.owner_email or c.backup_owner_email or "").strip().lower()


def is_due(c, today: str | None = None) -> bool:
    d = due_on(c)
    return bool(d) and not c.deleted_at and d <= (today or _today())


def due_for(db, email: str, today: str | None = None) -> list:
    """The live logins `email` is asked to review, oldest due first."""
    me = (email or "").strip().lower()
    if not me:
        return []
    rows = (db.query(models.VaultCredential)
            .filter(models.VaultCredential.deleted_at == "",
                    (func.lower(models.VaultCredential.owner_email) == me)
                    | (func.lower(models.VaultCredential.backup_owner_email) == me)).all())
    return sorted((c for c in rows if reviewer(c) == me and is_due(c, today)), key=lambda c: (due_on(c), c.name or ""))


def _text(creds: list) -> tuple:
    n = len(creds)
    names = [c.name for c in creds[:_MAX_NAMES]] + ([f"{n - _MAX_NAMES} more"] if n > _MAX_NAMES else [])
    title = f"Passwords - {n} {'Login' if n == 1 else 'Logins'} to Check"
    body = (f"Once a year you check who can open each login you own. Due now: {', '.join(names)}. "
            f"Open {'it' if n == 1 else 'each one'} and press Still Right, or change who can open it.")
    action = {"view": "credvault", "sub": f"cred-{creds[0].id}" if n == 1 else "mine"}
    return title, body, action


def upsert_bell(db, recipient: str, creds: list, create: bool = True) -> bool:
    """The reviewer's ONE bell, rewritten in place. True when it changed.
    `create=False` only updates a bell that is already there."""
    row = (db.query(models.NexusNotification)
           .filter(models.NexusNotification.type == NTYPE, models.NexusNotification.recipient == recipient)
           .with_for_update().first())
    now = datetime.now(timezone.utc)
    if row is None and not create:
        return False
    if not creds:
        if row is None or row.actioned:
            return False
        row.title, row.body, row.actioned = "Passwords - Nothing to Check", "Every login you own has had its yearly check.", True
        return True
    title, body, action = _text(creds)
    if row is None:
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type=NTYPE, recipient=recipient, title=title, body=body, ref_id=NTYPE,
            item_name="", requested_by="", action=json.dumps(action), actioned=False, read_by="",
            company=notification_company(db, recipient), created_at=now.isoformat()))
        return True
    again = (row.created_at or "")[:10] <= (now.date() - timedelta(days=AGAIN_DAYS)).isoformat()
    if row.title == title and row.body == body and not row.actioned and not again:
        return False
    row.title, row.body, row.read_by, row.actioned = title, body, "", False
    row.action = json.dumps(action)
    row.created_at = now.isoformat()
    return True


def bell_pass(db, today: str | None = None) -> int:
    """Every reviewer's bell, from one read of the live logins. The caller commits."""
    by: dict = {}
    for c in db.query(models.VaultCredential).filter(models.VaultCredential.deleted_at == "").all():
        if reviewer(c) and is_due(c, today):
            by.setdefault(reviewer(c), []).append(c)
    open_ = {r for (r,) in db.query(models.NexusNotification.recipient)
             .filter(models.NexusNotification.type == NTYPE, models.NexusNotification.actioned.is_(False))}
    return sum(upsert_bell(db, who, sorted(by.get(who, []), key=lambda c: (due_on(c), c.name or "")))
               for who in sorted(set(by) | open_))
