"""Hiring steps waiting (Pranshu, 11/03/2026, from the multi-company review of
the hiring documents flow): signers are chased by Nexus Sign, but three hiring
steps could sit for weeks with nobody told -

  - the new hire has not sent their details form (a hiring packet in "intake")
  - an offer letter or hiring packet waits for HR's Verify And Send ("review")
  - the offer was signed but the hiring packet never started
    (the `packet_not_started` flag `_apply_offer` raises)

And candidates nobody is moving (12/28/2026 - one sat in Decision for 17 days
after the "Decide on" task was completed without a Yes or No):

  - in Decision with no final call, or with the call made and nothing done
  - in Offer with no offer letter out (expired, declined, voided, never made)
  - already in People, their card still open (hiring_in_people.py)

A step about someone who has left, or was removed from People, is not waiting.

Every morning (reminders_loop, in a thread) each step quiet for at least
`afterDays` (Settings > Emails & Reminders > HR & Compliance Reminders >
Hiring Steps Waiting, default 3) goes on ONE bell per person who can move it, rewritten
in place (CLAUDE.md): raised again when the list changes or `afterDays` after it
was last raised, closed when nothing waits. Who: the verifier for a step waiting
on Verify And Send, and the HR person who started it (else the company's HR
department head and backup / HR contact / Super Administrators, the Records
Audit chain). Nothing goes to the candidate automatically - a new details link
kills the old one, so HR clicks Send Link Again.
"""
import json
import uuid
from datetime import date, datetime, timezone

import job_switch
from models import HrCandidate, HrEntity, HrLifeEvent, HrStageEvent, NexusEmployee, NexusNotification

NTYPE = "hiring_stalled"
ACTION = {"view": "hr", "sub": "hr-hiring"}
_MAX_LINES = 8


def _since(iso: str) -> str:
    return (iso or "")[:10]


def _owners(db, ev, entity) -> list:
    """The HR person who started the step, else the company's HR chain."""
    from hiring_screening import _person
    import hr_record_audit
    if _person(db, ev.created_by):
        return [ev.created_by.strip().lower()]
    return [e.lower() for e in (hr_record_audit.recipients(db, entity) if entity is not None else [])]


def _verifier(db, ev) -> str:
    import hr_packet_docs as hpd
    setting = hpd.event_setting(db, ev)
    if setting is None:
        return ""
    ctx = hpd.event_ctx(db, ev, setting, ev.created_by)
    return (hpd.resolve_role(db, ctx.get("verifier_role") or setting.verify_role or "hr", ctx) or "").lower()


def waiting(db, today: date, after_days: int, cands: dict = None) -> dict:
    """{recipient: [line, ...]} - every hiring step quiet for `after_days` or more.
    `cands`, when given, collects {recipient: {candidate id}} so a bell about
    ONE candidate opens their card (11/14/2026)."""
    from hr_life_events import CANDIDATE_KINDS, us_date
    cutoff = date.fromordinal(today.toordinal() - after_days).isoformat()
    entities = {e.id: e for e in db.query(HrEntity).all()}
    out = {}

    def add(people, line, cid=""):
        for p in dict.fromkeys(people):
            if p:
                out.setdefault(p, []).append(line)
                if cands is not None:
                    cands.setdefault(p, set()).add(cid or "")

    rows = (db.query(HrLifeEvent).filter(HrLifeEvent.kind.in_(CANDIDATE_KINDS),
                                         HrLifeEvent.status.in_(("intake", "review", "completed")))
            .order_by(HrLifeEvent.created_at).all())
    # A person removed from People is not in this read at all (the soft delete).
    eids = {ev.employee_id for ev in rows if ev.employee_id}
    here = {e for (e,) in db.query(NexusEmployee.id).filter(NexusEmployee.id.in_(eids),
                                                            NexusEmployee.status.in_(("active", "onboarding", "staged")))} if eids else set()
    for ev in rows:
        if ev.employee_id and ev.employee_id not in here:
            continue
        try:
            entity = entities.get(ev.entity_id or "")
            co = f" ({entity.name})" if entity is not None and entity.name else ""
            name = ev.subject_name or "A new hire"
            what = "Offer Letter" if ev.kind == "offer" else "Hiring Packet"
            if ev.status == "intake":
                since = _since(ev.intake_sent_at or ev.created_at)
                if since and since <= cutoff:
                    expired = bool(ev.intake_expires_on) and ev.intake_expires_on < today.isoformat()
                    add(_owners(db, ev, entity),
                        f"- {name}{co}: has not {'uploaded their documents' if (ev.inputs or {}).get('details_saved_at') else 'sent their details form'} since {us_date(since)}"
                        f"{' - the link has expired' if expired else ''}. Open their card and click Send Link Again.",
                        ev.candidate_id)
            elif ev.status == "review":
                since = _since(ev.updated_at or ev.created_at)
                if since and since <= cutoff:
                    add([_verifier(db, ev)] + _owners(db, ev, entity),
                        f"- {name}{co}: the {what} has waited for Verify And Send since {us_date(since)}.",
                        ev.candidate_id)
            elif ev.kind == "offer" and any(f.get("code") == "packet_not_started" for f in (ev.flags or [])):
                since = _since(ev.completed_at or ev.updated_at)
                if since and since <= cutoff:
                    add(_owners(db, ev, entity),
                        f"- {name}{co}: signed the offer on {us_date(since)} but the hiring packet has not started. "
                        f"Fix what stopped it, then click Start Hiring Packet on their card.", ev.candidate_id)
        except Exception as e:   # noqa: BLE001 - one bad row never stops the rest
            print(f"[hiring-stalled] skipped {ev.id}: {type(e).__name__}: {e}")
    for cand, line in _quiet_candidates(db, cutoff):
        entity = entities.get(cand.company or "")
        add(_owners(db, cand, entity) or _admins(db), line(f" ({entity.name})" if entity is not None and entity.name else ""), cand.id)
    return out


def _admins(db) -> list:
    import hr_checklists
    return [e.lower() for e in hr_checklists.global_admins(db)]


def _quiet_candidates(db, cutoff: str):
    """(candidate, line(company)) for everyone whose card has not moved since
    `cutoff` and whose next step is a person's."""
    import hiring_decision
    import hiring_in_people
    from hr_life_events import OPEN, us_date
    cands = [c for c in db.query(HrCandidate).filter(HrCandidate.stage.in_(hiring_in_people.OPEN_STAGES))
             .order_by(HrCandidate.created_at).all() if not (c.inactive_at or "").strip()]
    if not cands:
        return
    ids = [c.id for c in cands]
    people = hiring_in_people.people_for(db, cands)
    since: dict = {}
    for e in (db.query(HrStageEvent).filter(HrStageEvent.candidate_id.in_(ids), HrStageEvent.kind == "")
              .order_by(HrStageEvent.created_at).all()):
        if e.from_stage != e.to_stage:
            since[(e.candidate_id, e.to_stage)] = _since(e.created_at)
    offers: dict = {}
    for ev in (db.query(HrLifeEvent).filter(HrLifeEvent.candidate_id.in_(ids), HrLifeEvent.kind == "offer")
               .order_by(HrLifeEvent.created_at).all()):
        offers.setdefault(ev.candidate_id, []).append(ev)
    for c in cands:
        try:
            name = f"{c.first_name} {c.last_name or ''}".strip() or "A candidate"
            entered = since.get((c.id, c.stage)) or _since(c.created_at)
            emp = people.get(c.id)
            if any(ev.status in OPEN for ev in offers.get(c.id, [])):
                continue                          # an offer in progress: said above, or theirs to sign
            if emp is not None:
                if _since(emp.created_at) <= cutoff:
                    yield c, lambda co, n=name: f"- {n}{co}: is already in People, but the card is still open. Open it and hold Mark Hired."
            elif c.stage == "decision" and c.decision:
                if _since(c.decision_at) <= cutoff:
                    what, do = ("Hire", "click Make Offer") if c.decision == "hire" else ("Reject", "click Reject")
                    yield c, lambda co, n=name, d=_since(c.decision_at), w=what, k=do: (
                        f"- {n}{co}: the final call was {w} on {us_date(d)}, and nothing has happened since. Open their card and {k}.")
            elif c.stage == "decision" and entered <= cutoff:
                who = hiring_decision.decider(db, c)
                who = hiring_decision._name(db, who) if who else "the department head"
                yield c, lambda co, n=name, d=entered, w=who: (
                    f"- {n}{co}: in Decision since {us_date(d)} with no final call from {w}. Open their card to make the offer or reject.")
            elif c.stage == "offer":
                last = (offers.get(c.id) or [None])[-1]
                if last is not None and last.status == "completed":
                    continue                      # signed: what follows is said with the packet
                quiet = max(entered, _since(last.updated_at)) if last is not None else entered
                if quiet <= cutoff:
                    how = (f"the offer letter {'was ' if last.status != 'expired' else ''}{last.status} on {us_date(quiet)}"
                           if last is not None else f"in Offer since {us_date(quiet)} with no offer letter out")
                    yield c, lambda co, n=name, h=how: f"- {n}{co}: {h}. Open their card to make the offer again or reject."
        except Exception as e:   # noqa: BLE001 - one bad row never stops the rest
            print(f"[hiring-stalled] skipped candidate {c.id}: {type(e).__name__}: {e}")


def _text(lines: list) -> tuple:
    n = len(lines)
    title = f"Hiring: {n} {'Step Is' if n == 1 else 'Steps Are'} Waiting"
    body = lines[:_MAX_LINES] + ([f"- and {n - _MAX_LINES} more - open People > Hiring"] if n > _MAX_LINES else [])
    return title, "\n".join(body)


def action_for(cand_ids) -> dict:
    """One candidate waiting: their card; several: the board."""
    ids = {c for c in (cand_ids or ()) if c}
    if len(ids) == 1 and "" not in set(cand_ids or ()):
        return {"view": "hr", "sub": f"hr-hiring-{next(iter(ids))}"}
    return ACTION


def _upsert(db, recipient: str, lines: list, again_days: int, cand_ids=None) -> bool:
    row = (db.query(NexusNotification)
           .filter(NexusNotification.type == NTYPE, NexusNotification.recipient == recipient)
           .with_for_update().first())
    now = datetime.now(timezone.utc)
    if not lines:
        if row is None or row.actioned:
            return False
        row.title, row.body, row.actioned = "Hiring: Nothing Is Waiting", "Every hiring step has moved on.", True
        return True
    title, body = _text(lines)
    if row is None:
        db.add(NexusNotification(
            id=str(uuid.uuid4()), type=NTYPE, recipient=recipient, title=title, body=body, ref_id=NTYPE,
            item_name="", requested_by="", action=json.dumps(action_for(cand_ids)), actioned=False, read_by="",
            company="", created_at=now.isoformat()))
        return True
    due = (row.created_at or "")[:10] <= date.fromordinal(now.date().toordinal() - again_days).isoformat()
    if row.title == title and row.body == body and not row.actioned and not due:
        return False
    row.title, row.body, row.read_by, row.actioned = title, body, "", False
    row.action = json.dumps(action_for(cand_ids))
    row.created_at = now.isoformat()
    return True


def run_daily() -> int:
    """The morning pass. Own session and commit, like hr_record_audit.run_daily."""
    if job_switch.off("hiring_stalled"):   # Workflows > Automations switch
        return 0
    import hr_reminder_config
    from database import SessionLocal
    db = SessionLocal()
    try:
        cfg = hr_reminder_config.get_config(db)["hiringStalled"]
        if not cfg["enabled"]:
            return 0
        after = int(cfg["afterDays"])
        cands: dict = {}
        found = waiting(db, datetime.now(timezone.utc).date(), after, cands)
        open_ = {r for (r,) in db.query(NexusNotification.recipient)
                 .filter(NexusNotification.type == NTYPE, NexusNotification.actioned.is_(False))}
        sent = sum(_upsert(db, r, found.get(r, []), after, cands.get(r)) for r in sorted(set(found) | open_))
        db.commit()
        print(f"[hiring-stalled] {sum(map(len, found.values()))} waiting line(s), {sent} bell(s) raised or closed")
        return sent
    except Exception as e:   # noqa: BLE001 - never stops the morning loop
        db.rollback()
        print(f"[hiring-stalled] pass failed: {e}")
        return 0
    finally:
        db.close()
