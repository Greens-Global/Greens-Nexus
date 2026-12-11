"""The edition watch (Neil, 11/02/2026): once a day, is the bundled W-4 or
I-9 still the edition to send?

`run_daily()` reads `editions.status` for every form and, the first day a
form reads expiring or expired, bells every HR contact and administrator
once - `ref_id = "fedform:<kind>:<state>:<edition>"`, so the same state of
the same edition never bells twice and the next state (expiring -> expired)
bells once more. Sending an expired edition is refused by the packet builder
and the send route whether or not anyone read the bell; the bell is the
heads-up, not the gate.

The bell asks for a new edition, so it is settled (bell_settle, Neil,
12/10/2026) once the edition it names is no longer the one in Nexus - the
renewed form shipped - or that edition reads current again; an Expiring bell is settled once the
edition has expired and its person has the Expired bell, which takes its
place. `owed` is the
one answer: the daily pass settles by it and bell_checks/federal_forms.py
asks it every half hour. A bell from before the edition rode in the ref
(`fedform:<kind>:<state>`) is read by the edition its own words name, and
left alone when they name none.

Runs inside `reminders.reminders_loop` in a thread, gated by
`job_switch.off("federal_forms")` (Workflows > Automations), with its own
session and commit so a problem here never touches the other passes.
"""
import json
import re
import uuid
from datetime import datetime, timezone

import job_switch

from . import editions
from .registry import FORMS

JOB_KEY = "federal_forms"
REF_PREFIX = "fedform:"
# Where the bell lands: Settings > Hiring & Onboarding > Federal Forms - the
# group itself (`<subject>:<group>`, AdminConsole's resolveSub), where the
# edition status rows live.
ACTION = {"view": "admin", "sub": "hiring:federal-forms", "label": "Open Settings"}


def _title(kind: str, st: dict) -> str:
    title = FORMS[kind]["title"]
    if st["state"] == "expired":
        return f"{title} Edition Expired - Sending Is Paused"
    if kind == "w4":
        return f"{int(FORMS[kind]['edition']) + 1} Form W-4 Due In January"
    return f"{title} Edition Expires {st['expires']}"


def ref_for(kind: str, state: str) -> str:
    """The bell's ref: the form, the state and the edition it is about."""
    return f"{REF_PREFIX}{kind}:{state}:{FORMS[kind]['edition']}"


def _legacy_ref(kind: str, state: str) -> str:
    return f"{REF_PREFIX}{kind}:{state}"


# The edition label an older bell's words name: "The Form I-9 edition in
# Nexus (01/20/25) expired ..." / "... edition in Nexus (01/20/25) expires
# ..." / "The 2026 edition in Nexus can be sent through ...".
_LABEL_IN_WORDS = (re.compile(r"edition in Nexus \(([^)]+)\) expire"),
                   re.compile(r"The (\S+) edition in Nexus can be sent"))


def _label_in_words(body: str) -> str:
    for rx in _LABEL_IN_WORDS:
        m = rx.search(body or "")
        if m:
            return m.group(1)
    return ""


def owed(row, today=None, db=None):
    """Does the edition bell `row` still ask for a move? True while the
    edition it names is still the one in Nexus and still reads expiring or
    expired; False once that edition was replaced or reads current; None
    when the bell does not say which edition it is about."""
    parts = (row.ref_id or "").split(":", 3)
    if len(parts) < 3 or parts[0] + ":" != REF_PREFIX or parts[1] not in FORMS:
        return None
    kind = parts[1]
    if len(parts) == 4:
        current = parts[3] == FORMS[kind]["edition"]
    else:
        label = _label_in_words(row.body)
        if not label:
            return None
        current = label == FORMS[kind]["editionLabel"]
    if not current:
        return False                       # renewed: the edition it named is gone
    state = editions.status(kind, today)["state"]
    if parts[2] == "expiring" and state == "expired" and db is not None:
        # The Expired bell takes its place (Neil, 12/11/2026) - once that
        # person has it, so the ask is never left with no notice at all.
        from models import NexusNotification as N
        told = (db.query(N.id).filter(N.recipient == row.recipient,
                                      N.ref_id.in_((ref_for(kind, "expired"), _legacy_ref(kind, "expired"))))
                .first())
        if told is not None:
            return False
    return state in ("expiring", "expired")


def settle_renewed(db) -> int:
    """Settle every open edition bell `owed` answers a plain no for."""
    import bell_settle
    from models import NexusNotification as N
    n = 0
    rows = (db.query(N).filter(N.ref_id.like(f"{REF_PREFIX}%"), N.requested_by == "federal-forms",
                               (N.actioned == False) | N.actioned.is_(None))   # noqa: E712
            .all())
    for row in rows:
        if owed(row, db=db) is False:
            bell_settle.close(row)
            n += 1
    return n


def recipients(db) -> list:
    """Every company's HR contact plus every administrator and owner, once each."""
    from models import HrEntity, NexusRole
    out = set()
    for ent in db.query(HrEntity).all():
        for e in (ent.hr_contact_email or "").split(","):
            if e.strip():
                out.add(e.strip().lower())
    for r in db.query(NexusRole).filter(NexusRole.role.in_(("owner", "administrator"))).all():
        if r.email:
            out.add(r.email.strip().lower())
    return sorted(out)


def run_daily(db=None) -> int:
    """One pass. Returns the bells written. Own session when none is given."""
    if job_switch.off(JOB_KEY):
        return 0
    from database import SessionLocal
    from models import NexusNotification
    from notify_company import notification_company
    own = db is None
    db = db or SessionLocal()
    written = 0
    try:
        settle_renewed(db)
        people = None
        for kind in FORMS:
            st = editions.status(kind)
            if st["state"] not in ("expiring", "expired"):
                continue
            ref = ref_for(kind, st["state"])
            if people is None:
                people = recipients(db)
            have = {n.recipient for n in db.query(NexusNotification).filter(NexusNotification.ref_id == ref).all()}
            # A bell rung before the edition rode in the ref, about this same
            # edition, already told its person.
            have |= {n.recipient for n in db.query(NexusNotification)
                     .filter(NexusNotification.ref_id == _legacy_ref(kind, st["state"])).all()
                     if _label_in_words(n.body) == FORMS[kind]["editionLabel"]}
            for to in people:
                if to in have:
                    continue
                db.add(NexusNotification(
                    id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=_title(kind, st),
                    body=st["message"], ref_id=ref, item_name="", requested_by="federal-forms",
                    action=json.dumps(ACTION), actioned=False, read_by="",
                    company=notification_company(db, to),
                    created_at=datetime.now(timezone.utc).isoformat(),
                    priority=1 if st["state"] == "expired" else 0))
                written += 1
        db.flush()
        settle_renewed(db)          # an Expiring bell whose Expired one just rang
        db.commit()
        return written
    except Exception as e:   # noqa: BLE001 - one pass never stops the loop
        db.rollback()
        print(f"[federal-forms] edition watch failed: {e}")
        return 0
    finally:
        if own:
            db.close()
