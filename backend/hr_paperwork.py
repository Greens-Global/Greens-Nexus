"""Hiring paperwork: is this person's done? ONE rule (Neil, 12/18/2026).

    "If the onboarding paperwork is not complete, that same message should
    come up in the time card. And it should go to the employee: you cannot
    get paid until it is actually done."
    "Where is the big red flashing light saying send Anushka everything?"

Read by the person's own Time Clock notice (GET /myhr/paperwork), HR's line
on a Time Sheet, the People list, and the daily reminder (hr_packet_chase).
Never a second rule - a new reader calls `state` / `state_map`.

`state` answers None when there is nothing to say: the packet is signed, or
the person was hired before Nexus sent packets. Otherwise:

    {"status": ..., "onThem": bool, "eventId": ...}

status is the hiring packet's own (intake, review, awaiting_sender, sent,
declined, expired), or
    voided       - the packet was voided after a signed offer
    not_started  - the offer is signed and no packet followed it
    missing      - no offer and no packet at all, for someone who started on
                   or after MISSING_FROM (the Anushka case: an account and
                   no documents). HR sees this one; the person is never told
                   they cannot be paid for paperwork nobody sent them.
"""
from typing import Optional

from sqlalchemy.orm import Session

from models import HrLifeEvent, HrSignParty, NexusEmployee

# People who started before this were hired on paper, before Nexus sent
# packets - never flagged as missing. A person HR marks as on file
# (compliance.paperworkOnFile) is not flagged either.
MISSING_FROM = "2026-12-01"
ON_THEM = ("intake", "sent", "declined", "expired")
_HERE = ("active", "onboarding")


def _of(events: list, emp, signed: frozenset = frozenset()) -> Optional[dict]:
    hires = [e for e in events if e.kind == "hire"]
    live = next((e for e in hires if e.status != "voided"), None)
    offer_signed = any(e.kind == "offer" and e.status == "completed" for e in events)
    if live is not None:
        if live.status == "completed":
            return None
        if live.id in signed:
            # They did their part: what is left is the company's signature (or
            # HR's to send again). Never "you can't be paid until you sign".
            return {"status": "awaiting_sender" if live.status == "sent" else live.status, "onThem": False,
                    "eventId": live.id}
        return {"status": live.status, "onThem": live.status in ON_THEM, "eventId": live.id}
    if hires and offer_signed:
        return {"status": "voided", "onThem": False, "eventId": hires[0].id}
    if offer_signed:
        return {"status": "not_started", "onThem": False, "eventId": ""}
    if hires or any(e.kind == "offer" for e in events):
        return None                       # an offer still out, or all voided before anything was signed
    started = (emp.start_date or emp.created_at or "")[:10]
    if (emp.identity_type or "internal") != "internal" or started < MISSING_FROM:
        return None
    if (emp.compliance or {}).get("paperworkOnFile"):
        return None
    return {"status": "missing", "onThem": False, "eventId": ""}


def state_map(db: Session, employees: list) -> dict:
    """{employee id: state} for the people whose paperwork is not done - one
    query for a whole list. People who left are never in it."""
    here = [e for e in employees if (e.status or "") in _HERE]
    if not here:
        return {}
    by_emp: dict = {}
    rows = (db.query(HrLifeEvent)
            .filter(HrLifeEvent.employee_id.in_([e.id for e in here]), HrLifeEvent.kind.in_(("offer", "hire")))
            .order_by(HrLifeEvent.created_at.desc()).all())
    for r in rows:
        by_emp.setdefault(r.employee_id, []).append(r)
    # Whose packet they have signed themselves, the rest still to come.
    out_now = {r.sign_request_id: r for r in rows if r.kind == "hire" and r.sign_request_id
               and r.status in ("sent", "declined", "expired")}
    signed = frozenset(
        out_now[p.request_id].id for p in db.query(HrSignParty.request_id, HrSignParty.email)
        .filter(HrSignParty.request_id.in_(list(out_now)), HrSignParty.status == "signed").all()
        if (p.email or "").lower() == (out_now[p.request_id].subject_email or "").lower()) if out_now else frozenset()
    out = {}
    for e in here:
        st = _of(by_emp.get(e.id, []), e, signed)
        if st:
            out[e.id] = st
    return out


def state(db: Session, emp: Optional[NexusEmployee]) -> Optional[dict]:
    return state_map(db, [emp]).get(emp.id) if emp is not None else None


# What HR reads, in the row's own line.
HR_WORDS = {
    "intake": "Hiring paperwork not done - waiting for their details",
    "sent": "Hiring paperwork not done - waiting for them to sign",
    "review": "Hiring paperwork not done - waiting for HR to check it",
    "awaiting_sender": "Hiring paperwork not done - waiting for the company to sign",
    "declined": "Hiring paperwork declined - send it again",
    "expired": "Hiring paperwork link expired - send it again",
    "voided": "Hiring paperwork voided - start it again",
    "not_started": "Hiring paperwork not started",
    "missing": "Paperwork missing - no offer or hiring packet on file",
}


def hr_line(st: Optional[dict]) -> str:
    return HR_WORDS.get((st or {}).get("status"), "") if st else ""
