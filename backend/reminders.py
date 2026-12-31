"""Daily HR reminder job (roadmap Section H).

One background task, started from main.py, that scans every morning for:
  - right-to-work / visa documents nearing (or just past) expiry
  - contractor contract ends
  - HR documents (uploads with expires_on) nearing expiry; a certification
    (hr_certifications) also rings the person and their manager
  - upcoming new starters
  - candidate interviews happening today
  - pending e-sign requests nearing their expiry date

Which days each of those fires on (and whether it fires at all) is set by an
admin in Settings > Global Settings > Notifications & Communications, stored
by hr_reminder_config.py (defaults = the values that used to be hard-coded
here). A reminder fires only on a day whose offset is IN the configured list,
so changing the list can never replay a day that has already passed.

Notifications go to the HR team (every member of an Access Group granting the
hr module) via the standard server-side bell - plus the reporting manager for
new starters. Each check dedupes per (type, ref, day) so an app restart never
double-pings.
"""

import asyncio
import os
import json
import re
import uuid
from datetime import datetime, timezone, timedelta

import hr_reminder_config
from database import SessionLocal
from notify_company import notification_company
from models import (
    NexusEmployee,
    NexusNotification,
    NexusGroup,
    NexusGroupMember,
    HrCandidate,
    HrDocument,
    HrSignRequest,
    HrSignParty,
    HrSignEvent,
)
import job_switch

_SCAN_HOUR_UTC = 13  # ~6am PT / 6:30pm IST - start of the US workday

# E-sign auto-chase (see section 9 of run_daily_scan). Deliberately gentle by
# default: three days of silence before a nudge, and at most three nudges
# ever - after that the envelope is the sender's problem, not the signer's
# inbox's. Both numbers are admin-set now (hr_reminder_config "esignChase");
# these are the defaults it ships with.
_CHASE_AFTER_DAYS = hr_reminder_config.DEFAULTS["esignChase"]["firstNudgeAfterDays"]
_MAX_AUTO_CHASES = hr_reminder_config.DEFAULTS["esignChase"]["maxNudges"]


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us_day(iso: str) -> str:
    """'2026-10-04' -> '10/04/2026' for reminder text; anything else as-is."""
    try:
        return datetime.strptime((iso or "")[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def _hr_team_emails(db) -> list:
    """Everyone with a People (`hr`) grant who has not left. The grant is
    matched whole: "hr:" also sits inside Workday's "myhr:", which sent every
    New Starter bell to nearly everyone (12/22/2026)."""
    from hr_checklists import drop_left
    out = set()
    for g in db.query(NexusGroup).all():
        if any(m.strip().lower().startswith("hr:") for m in (g.allowed_modules or "").split(",")):
            for m in (
                db.query(NexusGroupMember)
                .filter(NexusGroupMember.group_id == g.id)
                .all()
            ):
                out.add(m.email.lower())
    return drop_left(db, sorted(out))


def _already_sent(db, ntype: str, ref_id: str, recipient: str) -> bool:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return (
        db.query(NexusNotification)
        .filter(
            NexusNotification.type == ntype,
            NexusNotification.ref_id == ref_id,
            NexusNotification.recipient == recipient,
            NexusNotification.created_at.like(f"{today}%"),
        )
        .first()
        is not None
    )


def _notify(
    db,
    ntype: str,
    recipient: str,
    title: str,
    body: str,
    ref_id: str = "",
    action: dict = None,
    requested_by: str = "",
    priority: int = 0,
) -> bool:
    recipient = (recipient or "").strip().lower()
    if not recipient or _already_sent(db, ntype, ref_id, recipient):
        return False
    db.add(
        NexusNotification(
            id=str(uuid.uuid4()),
            type=ntype,
            recipient=recipient,
            title=title,
            body=body,
            ref_id=ref_id,
            item_name="",
            requested_by=requested_by,
            action=json.dumps(action) if action else "",
            actioned=False,
            read_by="",
            company=notification_company(db, recipient),
            created_at=_now_iso(),
            priority=1 if priority else 0,
        )
    )
    return True


def interview_reminders(db, now: datetime = None) -> int:
    """Every booked round in the next 24 hours, to whoever added the candidate
    (else who booked it), on THEIR clock. This pass runs once a day at 6 AM
    Pacific, so an interview before the next one - tomorrow in India - is said
    now. It used to print UTC ("7:30 AM" for 1:00 PM in India), hours after
    the interview was over, and only for the last round booked (12/28/2026)."""
    from zoneinfo import ZoneInfo
    import item_due
    from models import HrInterview
    now = now or datetime.now(timezone.utc)
    zones, n = item_due.Zones(db), 0
    rows = (db.query(HrInterview, HrCandidate).join(HrCandidate, HrCandidate.id == HrInterview.candidate_id)
            .filter(HrInterview.status == "scheduled", HrInterview.at >= now.strftime("%Y-%m-%d"),
                    HrInterview.at < (now + timedelta(days=2)).strftime("%Y-%m-%d"),
                    HrCandidate.stage.notin_(("hired", "rejected"))).order_by(HrInterview.at).all())
    for iv, c in rows:
        try:
            at = datetime.fromisoformat(iv.at.replace("Z", "+00:00"))
        except ValueError:
            continue
        at = at if at.tzinfo else at.replace(tzinfo=timezone.utc)
        if not now < at <= now + timedelta(days=1):
            continue
        to = (c.created_by or iv.organizer_email or "").strip().lower()
        try:
            zone = ZoneInfo(zones.get(to) or "America/Los_Angeles")
        except Exception:   # noqa: BLE001 - an unknown zone reads as Pacific
            zone = ZoneInfo("America/Los_Angeles")
        there = at.astimezone(zone)
        day = "Today" if there.date() == now.astimezone(zone).date() else "Tomorrow"
        name = f"{c.first_name} {c.last_name}".strip()
        clock = f"{there:%I:%M %p}".lstrip("0") + f" {there.tzname() or ''}".rstrip()
        n += _notify(db, "hr_interview", to, f"Interview {day} - {name}",
                     f"{name} ({c.role_title or 'candidate'}) - interview on {there:%m/%d/%Y} at {clock}.",
                     ref_id=iv.id, action={"view": "hr", "sub": f"hr-hiring-{c.id}"}, requested_by=name)
    return n


def _ever_sent(db, ntype: str, ref_id: str, recipient: str) -> bool:
    """Like _already_sent but across all days - for alerts that should fire at
    most once ever per ref (e.g. one overtime ping per person per week)."""
    recipient = (recipient or "").strip().lower()
    return (
        db.query(NexusNotification)
        .filter(
            NexusNotification.type == ntype,
            NexusNotification.ref_id == ref_id,
            NexusNotification.recipient == recipient,
        )
        .first()
        is not None
    )


def _days_until(date_str: str):
    try:
        d = datetime.strptime(date_str.strip()[:10], "%Y-%m-%d").date()
        return (d - datetime.now(timezone.utc).date()).days
    except Exception:
        return None


def _fires(entry: dict, d) -> bool:
    """Whether a date reminder configured by `entry` (one hr_reminder_config
    type) fires today, for something `d` days away (negative = already past).

    Exact offsets only: a day fires when it is IN the list, never "within N
    days". So adding an earlier day (say 90 while a visa is 45 days out)
    cannot retro-fire a day that has passed, and a shortened list simply
    stops firing - together with the per-day dedupe in _notify, changing the
    list mid-period can neither duplicate nor flood."""
    if d is None or not entry.get("enabled"):
        return False
    if d >= 0:
        return d in entry.get("daysBefore", ())
    return -d in entry.get("daysAfter", ())


# ── Expiring papers: settled once renewed (Neil, 12/10/2026, bell_settle) ────
# "Right-to-Work Expiry" (hr_expiry, ref = the person) and "Document
# Expiring" / "Certification Expiring" / "Certification Expires Today"
# (hr_doc_expiry, ref = the document) ask for renewed papers. They are
# settled once the record says nobody owes that move any more - never by
# age: the date moved later or was cleared, the document was deleted, a
# certification was replaced by a later one under its name
# (hr_certifications), or the person left. A bell carries the date it asks
# about in its action ("expires"); an older one is read by the date in its
# words, and left alone when it names none. bell_checks/hr_papers.py asks
# papers_owed every half hour; the routes that renew settle at once
# (settle_papers).

PAPER_TYPES = ("hr_expiry", "hr_doc_expiry")
_DAY_IN_WORDS = re.compile(r"\((\d{2})/(\d{2})/(\d{4})\)")
_DAYS_AGO = re.compile(r"expired (\d+)d ago")


def _asked_day(row) -> str:
    """The expiry date (YYYY-MM-DD) a paper bell asks about, '' when it does not say."""
    try:
        a = json.loads(row.action or "")
    except (TypeError, ValueError):
        a = {}
    day = str((a or {}).get("expires") or "")[:10] if isinstance(a, dict) else ""
    if len(day) == 10:
        return day
    body = row.body or ""
    m = _DAY_IN_WORDS.search(body)
    if m:
        return f"{m.group(3)}-{m.group(1)}-{m.group(2)}"
    sent = (row.created_at or "")[:10]
    try:
        sent_day = datetime.strptime(sent, "%Y-%m-%d")
    except ValueError:
        return ""
    if "expires today" in body:
        return sent
    m = _DAYS_AGO.search(body)
    if m:
        return (sent_day - timedelta(days=int(m.group(1)))).strftime("%Y-%m-%d")
    return ""


def papers_owed(db, row, memo=None):
    """Does an expiring-papers bell still ask for renewed papers? True /
    False / None (cannot tell - left alone)."""
    import hr_certifications
    memo = {} if memo is None else memo
    if not row.ref_id or row.type not in PAPER_TYPES:
        return None
    if row.type == "hr_expiry":
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == row.ref_id).first()
        if emp is None or (emp.status or "") == "offboarded":
            return False                    # the person is gone or left
        now = str((emp.compliance or {}).get("expiryDate") or "")[:10]
    else:
        doc = db.query(HrDocument).filter(HrDocument.id == row.ref_id).first()
        if doc is None:
            return False                    # deleted
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == doc.employee_id).first()
        if emp is None or (emp.status or "") == "offboarded":
            return False
        if doc.kind == hr_certifications.KIND:
            key = ("certs", doc.employee_id)
            if key not in memo:
                memo[key] = hr_certifications.replaced_ids(
                    db.query(HrDocument).filter(HrDocument.employee_id == doc.employee_id,
                                                HrDocument.kind == hr_certifications.KIND).all())
            if doc.id in memo[key]:
                return False                # renewed: a later one under its name replaced it
        now = (doc.expires_on or "")[:10]
    if not now:
        return False                        # no expiry on file any more
    asked = _asked_day(row)
    if not asked:
        return None
    return now <= asked                     # a later date = renewed


def settle_papers(db, ref_id: str) -> int:
    """Settle the open paper bells about `ref_id` (a person or a document)
    that papers_owed answers a plain no for. Never raises."""
    import bell_settle
    if not ref_id:
        return 0
    try:
        rows = (db.query(NexusNotification)
                .filter(NexusNotification.ref_id == ref_id, NexusNotification.type.in_(PAPER_TYPES),
                        (NexusNotification.actioned == False) | NexusNotification.actioned.is_(None))   # noqa: E712
                .all())
        n, memo = 0, {}
        for row in rows:
            if papers_owed(db, row, memo) is False:
                bell_settle.close(row)
                n += 1
        return n
    except Exception as e:   # noqa: BLE001 - a notice must never cost the save it rides on
        print(f"[reminders] settle papers {ref_id}: {type(e).__name__}: {str(e)[:160]}")
        return 0


def run_esign_chase(db) -> int:
    """Chase the signer who is holding a pending envelope up. Returns how many
    notifications were created (the nudge itself is a bell + email to the
    party; the count is the sender-facing "we have stopped chasing" alert).

    The sender already gets an "expiring soon" nudge (section 6), but that
    only tells the SENDER to go press Remind by hand; nothing ever reached
    the person actually holding the envelope up, so a request with no
    expiry date could sit silently forever. This is that missing half.

    State lives entirely in the hr_sign_events log - no new columns: the
    last sent/reminded/viewed event dates the last contact, and the count
    of automatic reminders caps the chasing. That also makes the whole
    thing self-deduping across restarts (a nudge today moves "last
    contact" to today, so tomorrow's scan skips it).
    """
    sent = 0
    chase_cfg = hr_reminder_config.get_config(db)["esignChase"]
    after_days = chase_cfg["firstNudgeAfterDays"]
    max_chases = chase_cfg["maxNudges"]
    if not chase_cfg["enabled"] or max_chases <= 0:
        return 0
    from routers.esign import _its_their_turn, _notify_party, _log, SYSTEM_SENDER

    _today_d = datetime.now(timezone.utc).date()
    pending_reqs = (
        db.query(HrSignRequest).filter(HrSignRequest.status == "pending").all()
    )
    chased = 0
    for req in pending_reqs:
        # An envelope past its date is run_esign_expiry's, not chased.
        if req.expires_on and (_days_until(req.expires_on) or 0) < 0:
            continue
        parties = (
            db.query(HrSignParty)
            .filter(HrSignParty.request_id == req.id)
            .order_by(HrSignParty.ordinal)
            .all()
        )
        for p in parties:
            if not _its_their_turn(req, p):
                continue
            events = (
                db.query(HrSignEvent)
                .filter(
                    HrSignEvent.request_id == req.id,
                    HrSignEvent.party_id == p.id,
                )
                .all()
            )
            contacts = [
                e.at for e in events
                if e.type in ("sent", "reminded", "viewed") and e.at
            ]
            if not contacts:
                continue  # never notified at all - nothing to chase yet
            auto_sent = sum(
                1 for e in events
                if e.type == "reminded" and (e.detail or "").startswith("automatic")
            )
            # A cap lowered below what was already sent just stops chasing.
            if auto_sent >= max_chases:
                continue
            try:
                last = datetime.fromisoformat(max(contacts)).date()
            except ValueError:
                continue
            quiet_days = (_today_d - last).days
            if quiet_days < after_days:
                continue
            sender = (req.created_by or "").split("@")[0].replace(".", " ").title()
            try:
                _notify_party(db, p, req, sender)
            except Exception as ex:  # noqa: BLE001 - one bad party never stops the sweep
                print(f"[reminders] e-sign chase failed for {p.email}: {ex}")
                continue
            _log(
                db,
                req.id,
                "reminded",
                f"automatic reminder - no response in {quiet_days} day"
                f"{'s' if quiet_days != 1 else ''} "
                f"({auto_sent + 1} of {max_chases})",
                party_id=p.id,
            )
            chased += 1
            # Last automatic nudge: hand it back to the sender, who can
            # still Remind, extend or void by hand.
            if auto_sent + 1 >= max_chases and req.created_by != SYSTEM_SENDER:
                sent += _notify(
                    db,
                    "esign_stalled",
                    req.created_by,
                    "Signature Request Still Unsigned",
                    f'"{req.title}" has been waiting on {p.name} for {quiet_days} days. '
                    f"Automatic reminders have stopped - remind, extend or void it.",
                    ref_id=req.id,
                    action={"view": "documents", "sub": "documents-esign"},
                )
    if chased:
        print(f"[reminders] e-sign: chased {chased} stalled signature(s)")

    return sent


def run_esign_expiry(db) -> int:
    """Flip pending envelopes that passed their expiry date and tell the sender.
    Expiry used to be lazy (esign._check_expiry runs only when someone opens the
    request), so a passed-expiry envelope kept reading as "pending" on every
    list until somebody happened to click it - and the sender was never told."""
    sent = 0
    from routers.esign import _check_expiry

    for req in db.query(HrSignRequest).filter(HrSignRequest.status == "pending").all():
        _check_expiry(db, req)
        if req.status == "expired":
            sent += _notify(
                db,
                "esign_expired",
                req.created_by,
                "Signature Request Expired",
                f'"{req.title}" reached its expiry date without being fully signed. '
                f"Send it again if it is still needed.",
                ref_id=req.id,
                action={"view": "documents", "sub": "documents-esign"},
            )
    return sent


def run_chain_verification(db) -> int:
    """Replay every e-sign envelope's audit hash chain and alert on divergence.

    A chain that is only checked when somebody asks is a chain nobody trusts:
    the whole value of tamper EVIDENCE is that the evidence surfaces on its
    own, close to when the tampering happened, rather than years later in
    discovery when it is also a surprise to us. This runs nightly over every
    envelope and bells the administrators on the first divergence.

    Returns the number of envelopes whose chain failed to replay.
    """
    from routers.esign import _verify_chain

    broken = []
    checked = 0
    ids = [r.id for r in db.query(HrSignRequest.id).all()]
    for rid in ids:
        events = (db.query(HrSignEvent).filter(HrSignEvent.request_id == rid)
                  .order_by(HrSignEvent.seq).all())
        if not events:
            continue
        result = _verify_chain(events)
        if not result["chainAvailable"]:
            continue                      # predates the chain - not a failure
        checked += 1
        if result["valid"] is False:
            broken.append(rid)

    if broken:
        # Deliberately loud and deliberately NOT self-healing. There is no
        # correct automatic response to a broken audit chain: rewriting it
        # would destroy the only evidence of what happened.
        print(f"[reminders] AUDIT CHAIN DIVERGENCE on {len(broken)} envelope(s): "
              f"{', '.join(broken[:20])}")
        for email in _admin_emails(db):
            _notify(
                db, "esign_chain_broken", email,
                "E-Sign Audit Trail Integrity Alert",
                f"{len(broken)} signature envelope(s) failed audit-chain verification "
                f"tonight: {', '.join(broken[:5])}"
                f"{'...' if len(broken) > 5 else ''}. The stored events no longer match "
                "their hash chain. Do not modify the records - escalate this.",
                ref_id=broken[0],
                action={"view": "documents", "sub": "documents-esign"},
            )
    else:
        print(f"[reminders] e-sign audit chains verified - {checked} envelope(s), no divergence")
    return len(broken)


def _admin_emails(db) -> list:
    """Administrators, for integrity alerts - the same group-grant idiom
    _hr_team_emails uses, but scoped to the admin module."""
    from hr_checklists import drop_left
    out = set()
    for g in db.query(NexusGroup).all():
        if "admin:" in (g.allowed_modules or ""):
            for m in db.query(NexusGroupMember).filter(NexusGroupMember.group_id == g.id).all():
                out.add(m.email.lower())
    return drop_left(db, sorted(out))


def run_daily_scan() -> int:
    """Run all checks once. Returns how many notifications were created."""
    if job_switch.off("reminders"):   # Workflows > Automations switch
        return 0
    db = SessionLocal()
    sent = 0
    try:
        hr_team = _hr_team_emails(db)
        employees = (
            db.query(NexusEmployee)
            .filter(NexusEmployee.status.in_(["active", "onboarding"]))
            .all()
        )
        act = {"view": "hr", "sub": "hr-people"}
        # Admin-set timing (hr_reminder_config). Exact-offset matching only.
        rcfg = hr_reminder_config.get_config(db)
        rtw, cend_cfg = rcfg["rightToWork"], rcfg["contractEnd"]
        starter_cfg, doc_cfg = rcfg["newStarter"], rcfg["documentExpiry"]
        esx_cfg = rcfg["esignExpiring"]

        # Time sheet reminder (Neil, 11/12/2026 - timesheet_due.py, the ONE
        # rule the Daily Briefing reads too): every pay type - hourly,
        # salaried bi-weekly or monthly, contractors (India included) - on
        # the person's own local date, a bell on the period's last day and
        # one the day after it closed while it has not been sent. Until
        # then this nudged hourly people only, on the UTC date, on the last
        # day only. Exempt people and empty periods never get one.
        import timesheet_due
        _us = lambda iso: datetime.strptime(iso, "%Y-%m-%d").strftime("%m/%d/%Y")  # noqa: E731

        for e in employees:
            name = f"{e.first_name} {e.last_name}".strip()

            # 0. Time sheet reminder (timesheet_due.bell_for)
            if e.work_email:
                # A savepoint, so a failed read cannot leave the scan's
                # transaction aborted for everyone after this person.
                sp = db.begin_nested()
                try:
                    bell = timesheet_due.bell_for(db, e.work_email.lower())
                    sp.commit()
                except Exception as ex:   # noqa: BLE001 - one person's time sheet never stops the scan
                    sp.rollback()
                    print(f"[reminders] time sheet bell failed for {e.work_email}: {ex}")
                    bell = None
                if bell:
                    sent += _notify(
                        db, timesheet_due.BELL_TYPE, e.work_email,
                        "Submit Your Time Sheet", bell["body"],
                        ref_id=bell["ref_id"], action=bell["action"], priority=1,
                    )
                # 0b. Approved, not signed yet: one bell a day until it is
                # (timesheet_due.unsigned; Pranshu, 12/01/2026).
                sp = db.begin_nested()
                try:
                    sign = timesheet_due.sign_bell_for(db, e.work_email.lower())
                    if sign and not _already_sent(db, timesheet_due.BELL_TYPE, sign["ref_id"], e.work_email.lower()):
                        timesheet_due.end_sign_bells(db, e.work_email, sign["start"])   # yesterday's
                        sent += _notify(
                            db, timesheet_due.BELL_TYPE, e.work_email,
                            "Sign Your Time Sheet", sign["body"],
                            ref_id=sign["ref_id"], action=sign["action"], priority=1,
                        )
                    sp.commit()
                except Exception as ex:   # noqa: BLE001 - one person's time sheet never stops the scan
                    sp.rollback()
                    print(f"[reminders] sign bell failed for {e.work_email}: {ex}")

            # 1. Right-to-work / visa doc expiry (compliance.expiryDate)
            exp = (e.compliance or {}).get("expiryDate", "")
            d = _days_until(exp) if exp else None
            if _fires(rtw, d):
                msg = (
                    f"{name}'s right-to-work document expired {abs(d)}d ago."
                    if d < 0
                    else f"{name}'s right-to-work document expires in {d} day{'s' if d != 1 else ''} ({_us_day(exp)})."
                )
                for r in hr_team:
                    sent += _notify(
                        db,
                        "hr_expiry",
                        r,
                        "Right-to-Work Expiry",
                        msg,
                        ref_id=e.id,
                        action={**act, "expires": exp[:10]},   # the date it asks about (papers_owed)
                    )

            # 2. Contractor contract end (contractor.contract_end)
            cend = (e.contractor or {}).get("contract_end", "")
            d = _days_until(cend) if cend else None
            if _fires(cend_cfg, d):
                msg = f"{name}'s contract ends in {d} day{'s' if d != 1 else ''} ({_us_day(cend)})."
                for r in hr_team:
                    sent += _notify(
                        db,
                        "hr_contract_end",
                        r,
                        "Contract Ending",
                        msg,
                        ref_id=e.id,
                        action=act,
                    )

            # 3. Upcoming start dates (next 7 days, onboarding people)
            d = (
                _days_until(e.start_date)
                if e.start_date and e.status == "onboarding"
                else None
            )
            if _fires(starter_cfg, d):
                when = "today" if d == 0 else f"in {d} day{'s' if d != 1 else ''}"
                msg = f"{name} ({e.job_title or e.department or 'new hire'}) starts {when}."
                for r in set(
                    hr_team + ([e.manager_email.lower()] if e.manager_email else [])
                ):
                    sent += _notify(
                        db,
                        "hr_new_starter",
                        r,
                        "New Starter",
                        msg,
                        ref_id=e.id,
                        action=act,
                    )

        # 4. HR document expiries (uploads with expires_on)
        # A certification (12/10/2026, hr_certifications) is named in the
        # bell, rings the person and their manager as well as HR, and only
        # while the person works here and no later one replaced it.
        import hr_certifications
        replaced = (hr_certifications.replaced_ids(
            db.query(HrDocument).filter(HrDocument.kind == hr_certifications.KIND).all())
            if doc_cfg["enabled"] else set())
        for doc in (db.query(HrDocument).filter(HrDocument.expires_on != "").all()
                    if doc_cfg["enabled"] else []):
            d = _days_until(doc.expires_on)
            if _fires(doc_cfg, d):
                emp = (
                    db.query(NexusEmployee)
                    .filter(NexusEmployee.id == doc.employee_id)
                    .first()
                )
                who = (
                    f"{emp.first_name} {emp.last_name}".strip()
                    if emp
                    else "an employee"
                )
                if doc.kind == hr_certifications.KIND:
                    if doc.id in replaced or emp is None or emp.status not in ("active", "onboarding"):
                        continue
                    words = hr_certifications.reminder_words(doc, who, d, _us_day(doc.expires_on))
                    # One bell each: the person (their own words) first, then
                    # the manager and HR - someone who is both hears once.
                    # Deduped here: the session does not autoflush, so the
                    # per-day check in _notify cannot see this pass's bells.
                    own = (emp.work_email or "").strip().lower()
                    if own:
                        sent += _notify(db, "hr_doc_expiry", own, words["title"], words["own"],
                                        ref_id=doc.id, action={"view": "myhr", "sub": "ask-hr:new",
                                                               "expires": doc.expires_on[:10]})
                    told = {own}
                    for r in [(emp.manager_email or "").strip().lower(), *hr_team]:
                        if r and r not in told:
                            told.add(r)
                            sent += _notify(db, "hr_doc_expiry", r, words["title"], words["others"],
                                            ref_id=doc.id, action={**act, "expires": doc.expires_on[:10]})
                    continue
                msg = f"{who}'s document \"{doc.file_name}\" expires in {d} day{'s' if d != 1 else ''} ({_us_day(doc.expires_on)})."
                for r in hr_team:
                    sent += _notify(
                        db,
                        "hr_doc_expiry",
                        r,
                        "Document Expiring",
                        msg,
                        ref_id=doc.id,
                        action={**act, "expires": doc.expires_on[:10]},
                    )

        # 5. Interviews coming up (candidate owner)
        sent += interview_reminders(db)

        # 6. Pending e-sign requests close to their expiry date (sender)
        for req in (
            db.query(HrSignRequest)
            .filter(HrSignRequest.status == "pending", HrSignRequest.expires_on != "")
            .all()
            if esx_cfg["enabled"] else []
        ):
            d = _days_until(req.expires_on)
            if _fires(esx_cfg, d):
                sent += _notify(
                    db,
                    "esign_expiring",
                    req.created_by,
                    "Signature Request Expiring",
                    f"\"{req.title}\" is still unsigned and expires in {d} day{'s' if d != 1 else ''}. Send a reminder or extend it.",
                    ref_id=req.id,
                    action={"view": "documents", "sub": "documents-esign"},
                )

        # 7. Time & attendance - alert each person's manager the morning after.
        # Runs ~6am PT (_SCAN_HOUR_UTC), so "yesterday" (UTC date - 1) is the workday
        # that just ended for the US team. SKIP this whole section on off-hour BOOT
        # runs (Azure restarts on every deploy): at an odd UTC hour "yesterday_utc"
        # can be a US worker's still-in-progress day and would false-alarm everyone
        # mid-shift. The HR sections above are date-based and safe at any hour.
        now_utc = datetime.now(timezone.utc)
        if _SCAN_HOUR_UTC - 1 <= now_utc.hour <= _SCAN_HOUR_UTC + 2:
            from routers.timeclock import (
                _compute_timecard,
                _day_summaries,
                _live_punches,
            )

            y_dt = now_utc.date() - timedelta(days=1)
            yesterday = y_dt.strftime("%Y-%m-%d")
            today = now_utc.date().strftime("%Y-%m-%d")
            # Sunday-anchored week, to match the (Sunday-anchored) pay period so OT
            # isn't split at a period boundary.
            wk_start = y_dt - timedelta(days=(y_dt.weekday() + 1) % 7)
            wk_end = wk_start + timedelta(days=6)
            tc_act = {"view": "timeclock"}
            import shift_rules
            salaried = shift_rules.salaried_emails(db)

            for e in employees:
                # One employee's bad data must never sink the whole scan (which would
                # discard every alert already built this morning - single commit below).
                try:
                    name = f"{e.first_name} {e.last_name}".strip()
                    mgr = (e.manager_email or "").strip().lower()

                    # 7a. Missed clock-out - pair across midnight (fetch through today)
                    # so a legit overnight shift that clocked out after midnight is NOT
                    # falsely flagged; only a genuinely unclosed in flags missing_out.
                    ysum = _day_summaries(
                        _live_punches(db, e.work_email, yesterday, today)
                    ).get(yesterday, {})
                    if "missing_out" in (ysum.get("flags") or []):
                        msg = (
                            f"{name} clocked in on {_us_day(yesterday)} but never clocked out - "
                            f"their time needs a correction before payroll."
                        )
                        ref = f"{e.work_email}:{yesterday}"
                        for r in filter(None, {mgr, (e.work_email or "").lower()}):
                            sent += _notify(
                                db,
                                "time_missed_out",
                                r,
                                "Missing Clock-Out",
                                msg,
                                ref_id=ref,
                                action=tc_act,
                                requested_by=name,
                            )

                    # 7b. Overtime - over 40h in the current (Sunday-anchored) week.
                    # One ping per person per week, to the manager, when OT first appears.
                    # Never for a salaried person (Neil, 11/04/2026: fixed monthly
                    # pay or exempt from time tracking - leadership works long days
                    # and has nothing to do with overtime): shift_rules.salaried_emails.
                    if mgr and (e.work_email or "").lower() not in salaried:
                        ot = _compute_timecard(
                            db,
                            e.work_email,
                            wk_start.strftime("%Y-%m-%d"),
                            wk_end.strftime("%Y-%m-%d"),
                        )["totals"]["otMin"]
                        wk_ref = f"{e.work_email}:{wk_start.strftime('%Y-%m-%d')}"
                        if ot > 0 and not _ever_sent(db, "time_overtime", wk_ref, mgr):
                            msg = (
                                f"{name} is into overtime this week - {ot // 60}h {ot % 60:02d}m "
                                f"over 40h so far (week of {_us_day(wk_start.strftime('%Y-%m-%d'))})."
                            )
                            sent += _notify(
                                db,
                                "time_overtime",
                                mgr,
                                "Overtime This Week",
                                msg,
                                ref_id=wk_ref,
                                action=tc_act,
                                requested_by=name,
                            )
                except Exception as ex:
                    print(f"[reminders] time&attendance skipped {e.work_email}: {ex}")
                    continue

        # 8-9. E-sign chasing: nudge a stalled signer, and expire what is past
        # its date. Both live in their own functions so they can be tested (and
        # re-run) without the rest of this scan.
        sent += run_esign_chase(db)
        sent += run_esign_expiry(db)

        # 9a. Time sheets due for their approver's decision (Neil, 12/02/2026 -
        # timesheet_approve_due.py): one bell per approver per pay period the
        # last scan before the deadline, one more once it is overdue.
        import timesheet_approve_due
        sp = db.begin_nested()
        try:
            sent += timesheet_approve_due.run(db)
            sp.commit()
        except Exception as ex:   # noqa: BLE001 - never stops the rest of the scan
            sp.rollback()
            print(f"[reminders] approval-due bells failed: {ex}")

        # 9b. Nightly audit-chain verification across every envelope.
        run_chain_verification(db)

        # 9c. E-sign retention. Does nothing until a document class is given a
        # retention period, and only DELETES when NEXUS_ESIGN_RETENTION_ENFORCE
        # is set - otherwise it reports what it would remove. Legal holds win
        # either way.
        from routers.esign import run_retention_sweep
        _enforce = (os.getenv("NEXUS_ESIGN_RETENTION_ENFORCE", "") or "").strip().lower()             in ("1", "true", "yes")
        run_retention_sweep(db, dry_run=not _enforce)

        # 10. Field-tracking retention: purge raw location pings past the window
        # (data-minimization guardrail - keep only recent breadcrumbs).
        from routers.timeclock import purge_old_track_pings

        cut = purge_old_track_pings(db)
        if cut:
            print(f"[reminders] purged {cut} expired location ping(s)")

        db.commit()
        print(f"[reminders] daily scan complete - {sent} notification(s)")
        return sent
    except Exception as e:
        db.rollback()
        print(f"[reminders] scan failed: {e}")
        return 0
    finally:
        db.close()


async def reminders_loop():
    """Run once shortly after boot (covers restarts/deploys), then daily at
    _SCAN_HOUR_UTC. Dedupe makes the boot run safe."""
    await asyncio.sleep(60)  # let migrations/startup settle
    while True:
        try:
            await asyncio.to_thread(run_daily_scan)
        except Exception as e:
            print(f"[reminders] loop error: {e}")
        # Equipment reminders (overdue checkouts, asset date alerts): own
        # session + commit, so neither scan's failure rolls back the other.
        try:
            import equipment_reminders
            await asyncio.to_thread(equipment_reminders.run_daily)
        except Exception as e:
            print(f"[reminders] equipment loop error: {e}")
        # Onboarding / offboarding checklists: sync + one reminder per owner.
        try:
            import hr_checklists
            await asyncio.to_thread(hr_checklists.run_daily)
        except Exception as e:
            print(f"[reminders] checklist loop error: {e}")
        # Hiring paperwork waiting on a new hire (Neil, 12/18/2026): one email
        # (and a short text) a day until it is done (hr_packet_chase.py).
        try:
            import hr_packet_chase
            await asyncio.to_thread(hr_packet_chase.run_daily)
        except Exception as e:
            print(f"[reminders] packet chase error: {e}")
        # Probation ending (Oct 27 2026): one bell + email per manager / HR
        # contact, once per end date (hr_probation.py).
        try:
            import hr_probation
            await asyncio.to_thread(hr_probation.run_daily)
        except Exception as e:
            print(f"[reminders] probation loop error: {e}")
        # Vacation, 401(k) and health eligibility (Neil, 12/30/2026): a task, a
        # bell and an email to HR ahead of each date (benefit_eligibility.py).
        try:
            import benefit_eligibility
            await asyncio.to_thread(benefit_eligibility.run_daily)
        except Exception as e:
            print(f"[reminders] benefit eligibility error: {e}")
        # Idempotency keys (field offline, Neil 11/03/2026): stored answers
        # older than 7 days go (idempotency.py) - a phone's outbox resends
        # within minutes or days of the write, never a week later.
        try:
            import idempotency
            await asyncio.to_thread(idempotency.purge_expired)
        except Exception as e:
            print(f"[reminders] idempotency purge error: {e}")
        # Federal forms edition watch (Neil, 11/02/2026): one bell per form
        # and state to HR contacts and administrators (federal_forms/watch.py).
        try:
            from federal_forms import watch as federal_watch
            await asyncio.to_thread(federal_watch.run_daily)
        except Exception as e:
            print(f"[reminders] federal forms watch error: {e}")
        # Records Audit: missing details / expired documents, one bell per company.
        try:
            import hr_record_audit
            await asyncio.to_thread(hr_record_audit.run_daily)
        except Exception as e:
            print(f"[reminders] records audit loop error: {e}")
        # Hiring steps waiting: one bell per person who can move them (hiring_stalled.py).
        try:
            import hiring_stalled
            await asyncio.to_thread(hiring_stalled.run_daily)
        except Exception as e:
            print(f"[reminders] hiring steps waiting loop error: {e}")
        # Open "Decide on" tasks follow whoever makes the final call now (hiring_decision.follow).
        try:
            import hiring_decision
            await asyncio.to_thread(hiring_decision.run_daily)
        except Exception as e:
            print(f"[reminders] hiring decider loop error: {e}")
        # Recurring property maintenance: 15-day reminders, and a ticket for
        # any service that came due with none opened (maintenance_services.py).
        try:
            import maintenance_services
            await asyncio.to_thread(maintenance_services.run_daily)
        except Exception as e:
            print(f"[reminders] maintenance services loop error: {e}")
        # Credential Vault: rotation due / overdue and hard expiry, to the owner
        # and backup owner, once a day (routers/credvault.py). Replaces the
        # old once-a-day check the browser did only when the owner opened the
        # screen.
        try:
            from routers import credvault
            await asyncio.to_thread(credvault.run_daily_rotation_reminders)
            # ...and the daily Have I Been Pwned pass (vault_breach.py).
            await asyncio.to_thread(credvault.run_daily_breach_scan)
            # ...and, on the first run of a month, last month's audit file (vault_monthly.py).
            await asyncio.to_thread(credvault.run_monthly_audit)
        except Exception as e:
            print(f"[reminders] credential vault loop error: {e}")
        # Knowledge Base (Oct 2026): assignment rules, renewals, training and
        # sign-off reminders, the Monday manager / owner digests (kb_daily.py).
        try:
            import kb_daily
            await asyncio.to_thread(kb_daily.run_daily)
        except Exception as e:
            print(f"[reminders] knowledge base loop error: {e}")
        # Links health (11/08/2026): once a week, is every company link still
        # reachable (links_health.py; two misses in a row mark it).
        try:
            import links_health
            await asyncio.to_thread(links_health.run_daily)
        except Exception as e:
            print(f"[reminders] links health loop error: {e}")
        now = datetime.now(timezone.utc)
        nxt = now.replace(hour=_SCAN_HOUR_UTC, minute=0, second=0, microsecond=0)
        if nxt <= now:
            nxt += timedelta(days=1)
        await asyncio.sleep((nxt - now).total_seconds())


# ── Nightly Nexus -> M365 writeback (Neil, Aug 11) ───────────────────────────
# HR updated roles in Nexus and forgot the per-person "Push to M365" click, so
# the two directories drifted apart for weeks. This job makes the push
# automatic: once a night, every linked person's profile is written back to
# Entra. The writeback is idempotent (Graph PATCH of the same values is a
# no-op), so re-running never hurts; a person who fails is logged and skipped,
# never allowed to stop the rest of the run.
_PUSHBACK_HOUR_UTC = 2   # ~7pm PT / 7:30am IST next day - end of the US workday


def run_m365_pushback() -> dict:
    if job_switch.off("m365_pushback"):   # Workflows > Automations switch
        return {"pushed": 0, "failed": 0, "skipped": True}
    from database import SessionLocal
    from models import NexusEmployee
    from routers.hr import (_graph_token, _graph_writeback, _graph_set_manager,
                            _entra_writes_enabled)
    # Prod-only, like every other Entra write (hr.py, 09/16/2026). Dev is a
    # deployed worker too, so this ran there every night at 02:10 UTC - the
    # same minute as prod's run - and pushed dev's test profiles over the
    # real directory, undoing whatever prod had just written.
    if not _entra_writes_enabled():
        print("[m365-pushback] skipped - Entra writes are off on this environment")
        return {"pushed": 0, "failed": 0, "skipped": True}
    # Merge first (Oct 7): this push sends every profile with Nexus winning,
    # so a change someone made in Microsoft 365 since the last 15-minute pass
    # must come into Nexus before it, not be pushed over.
    try:
        import m365_profile_sync
        m365_profile_sync.sync_all()
    except Exception as e:   # noqa: BLE001 - the push still runs
        print(f"[m365-pushback] contact merge skipped: {type(e).__name__}: {e}")
    db = SessionLocal()
    pushed = failed = 0
    try:
        emps = (db.query(NexusEmployee)
                .filter(NexusEmployee.status != "offboarded").all())
        targets = [e for e in emps if (e.m365_id or "").strip()]
        if not targets:
            return {"pushed": 0, "failed": 0}
        token = _graph_token()
        # A row linked to a shared mailbox or a room is listed for a person
        # to settle, never deleted (Neil, 12/29/2026) - so it is still here,
        # and a person's name must not be written onto that mailbox. An
        # account the directory did not return stays a target, as before.
        try:
            remote = m365_profile_sync._fetch_all(token)
            targets = [e for e in targets
                       if not m365_profile_sync.not_a_person(remote.get((e.m365_id or "").lower()) or {})]
        except Exception as e:   # noqa: BLE001 - the push still runs
            print(f"[m365-pushback] could not tell mailboxes from people: {type(e).__name__}")
        for emp in targets:
            try:
                _graph_writeback(token, emp, db)
                try:
                    _graph_set_manager(token, emp)
                except Exception:   # noqa: BLE001 - manager edge is best-effort
                    pass
                pushed += 1
            except Exception as e:  # noqa: BLE001 - one bad record must not stop the rest
                failed += 1
                print(f"[m365-pushback] {emp.work_email}: {type(e).__name__}: {str(e)[:200]}")
        print(f"[m365-pushback] nightly writeback done - {pushed} pushed, {failed} failed")
        return {"pushed": pushed, "failed": failed}
    finally:
        db.close()


async def m365_pushback_loop():
    """Strictly scheduled - NO boot run. A deploy at 2pm must not fire an
    'end of day' push mid-afternoon; the writeback belongs to its window."""
    while True:
        now = datetime.now(timezone.utc)
        nxt = now.replace(hour=_PUSHBACK_HOUR_UTC, minute=10, second=0, microsecond=0)
        if nxt <= now:
            nxt += timedelta(days=1)
        await asyncio.sleep((nxt - now).total_seconds())
        try:
            await asyncio.to_thread(run_m365_pushback)
        except Exception as e:
            print(f"[m365-pushback] loop error: {type(e).__name__}: {e}")
