"""The hiring packet keeps asking (Neil, 12/18/2026).

    "It should send a reminder email every day to them that this is pending."
    "Can we add an SMS notification saying your hiring packet is not yet
     complete, please check your email ... come up with some gentle SMS."

Once a day, every hiring packet that is waiting on the PERSON - their
details (intake) or their signature (sent, their turn) - gets one email to
their personal address and one short text. It stops by itself: signed,
declined, expired, voided, the candidate rejected or the person gone are
all "not waiting on them". Never the day it went out, never twice a day.

    intake  a fresh details link each time (only a link's hash is ever kept,
            so yesterday's cannot be sent again; the email says so)
    sent    Nexus Sign's own invitation again - the same link

Settings > Emails & Reminders > Hiring Paperwork Reminders: "hiringPacket" {enabled, text}.
A text also needs texting on for the company (Settings > Workflows) and the
SMS key on the server; without either the email still goes.

Runs from reminders_loop in a worker thread, own session, a commit per
packet BEFORE its email leaves (a link never mailed ahead of its record).
"""
import secrets
from datetime import datetime, timezone

from models import HrCandidate, HrLifeEvent, HrSignEvent, HrSignParty, HrSignRequest, NexusEmployee

SMS = ("Hi {first}, this is {company}. Your onboarding paperwork is still waiting for you - "
       "please check your email from us to finish it. Thank you!")


def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _waiting_on_person(db, ev: HrLifeEvent):
    """('intake', None) | ('sent', party) | None."""
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first() if ev.candidate_id else None
    if cand is not None and cand.stage == "rejected":
        return None
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev.employee_id else None
    if emp is not None and (emp.status or "") not in ("active", "onboarding"):
        return None
    if ev.status == "intake":
        if ev.intake_expires_on and ev.intake_expires_on[:10] < _today():
            return None                                   # a dead link is HR's to send again
        return ("intake", None)
    if ev.status != "sent" or not ev.sign_request_id or (ev.inputs or {}).get("in_person"):
        return None                                       # signing on paper, face to face: never emailed a link
    from routers.esign import _its_their_turn
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    if req is None or req.status != "pending" or (req.expires_on and req.expires_on[:10] < _today()):
        return None
    me = (ev.subject_email or "").lower()
    for p in db.query(HrSignParty).filter(HrSignParty.request_id == req.id).order_by(HrSignParty.ordinal).all():
        if (p.email or "").lower() == me and _its_their_turn(req, p):
            return ("sent", (req, p))
    return None


def _last_contact(db, ev: HrLifeEvent, what) -> str:
    """The day (YYYY-MM-DD) this person last heard about it."""
    days = [(ev.inputs or {}).get("reminded_on") or ""]
    if what[0] == "intake":
        days.append((ev.intake_sent_at or "")[:10])
    else:
        req, party = what[1]
        # The day the envelope was made counts: a packet that opens straight after the details
        # form (Submit And Continue) sends them no invitation, so there is no "sent" to find.
        days.append((req.created_at or "")[:10])
        days += [(e.at or "")[:10] for e in db.query(HrSignEvent).filter(
            HrSignEvent.request_id == req.id, HrSignEvent.party_id == party.id,
            HrSignEvent.type.in_(("sent", "reminded"))).all()]
    return max(days)


def _text(db, ev: HrLifeEvent, company: str) -> bool:
    import sentdm
    try:
        from workflows import settings as wf_settings
        if not wf_settings.get(db, ev.entity_id or "").get("textMessages", True):
            return False
    except Exception:   # noqa: BLE001 - a settings read that fails keeps texting as it is by default (on)
        pass
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first() if ev.candidate_id else None
    phone = sentdm.normalize_phone((ev.intake or {}).get("phone") or (cand.phone if cand is not None else "") or "")
    if not phone or not sentdm.configured():
        return False
    first = ((ev.intake or {}).get("first_name") or (ev.subject_name or "").split(" ")[0] or "there").strip()
    ok, _detail = sentdm.send_text(phone, SMS.format(first=first, company=company))
    return ok


def remind_one(db, ev: HrLifeEvent, cfg: dict) -> bool:
    """One packet, one reminder - or nothing when it is not this person's
    move, or they already heard today. Commits, then sends."""
    import hr_life_email
    import hr_life_events as hle
    import role_change as rc
    what = _waiting_on_person(db, ev)
    if what is None or _last_contact(db, ev, what) >= _today():
        return False
    company = hr_life_email._context(db, ev)[0]
    ev.inputs = {**(ev.inputs or {}), "reminded_on": _today()}       # reassigned, never mutated in place (JSON column)
    if what[0] == "intake":
        token = secrets.token_urlsafe(32)
        ev.intake_token_hash = hle._token_hash(token)                 # the newest link is the one that works
        subject, html = hr_life_email.intake_email(db, ev, hle.intake_link(token))
        html = html.replace("</body>", '<div style="font-family:Arial,sans-serif;font-size:12px;color:#6b7280;'
                                       'padding:0 40px 24px">This link replaces the one in our earlier email.</div></body>')
        db.commit()
        rc.send_emails([(ev.subject_email, f"Reminder: {subject}", html, hr_life_email.intake_from(db, ev))])
    else:
        from routers.esign import _log, _notify_party
        req, party = what[1]
        _notify_party(db, party, req, "")
        _log(db, req.id, "reminded", "automatic hiring paperwork reminder", party_id=party.id)
        db.commit()
    if cfg.get("text", True):
        try:
            _text(db, ev, company)
        except Exception as e:   # noqa: BLE001 - a text is an extra, never a reason to lose the email
            print(f"[packet-chase] text not sent: {type(e).__name__}")
    return True


def run_daily() -> int:
    """How many people were reminded."""
    import hr_reminder_config
    from database import SessionLocal
    db = SessionLocal()
    sent = 0
    try:
        cfg = hr_reminder_config.get_config(db)["hiringPacket"]
        if not cfg["enabled"]:
            return 0
        ids = [r.id for r in db.query(HrLifeEvent.id).filter(HrLifeEvent.kind == "hire",
                                                             HrLifeEvent.status.in_(("intake", "sent"))).all()]
        for eid in ids:
            try:
                ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == eid).with_for_update().first()
                if ev is not None and remind_one(db, ev, cfg):
                    sent += 1
                else:
                    db.rollback()
            except Exception as e:   # noqa: BLE001 - one packet never stops the rest
                db.rollback()
                print(f"[packet-chase] {eid} skipped: {type(e).__name__}: {e}")
        if sent:
            print(f"[packet-chase] {sent} reminder(s) sent")
        return sent
    finally:
        db.close()
