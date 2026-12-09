"""ECRI rent changes against Cubby's own copy of the lease (Neil, 12/09/2026:
"You absolutely cannot mess this up ... it doesn't work perfectly 100% of the
time"). The rules every path shares - the push, the Check button, the Tenant
rates import file and the 15-minute sync - so a row means the same thing
whichever door it came through.

A change row's status (models.OpsRevenueChange.status):

  pending    nothing sent yet
  held       nothing sent: the live check or the date floor stopped it
             (`push_detail` says why). May be pushed again - the live check
             runs again first.
  pushed     sent to Cubby, Cubby's copy not read back yet (also the rows
             sent before 12/09/2026). Never sent again.
  confirmed  Cubby holds what was sent: our amount on the date sent (or, for
             an import file, on a date no earlier than the floor).
  mismatch   Cubby holds something else - a person looks. Never sent again.
  unknown    the send got no answer (a timeout, a 5xx): it may have landed.
             Never sent again; the next push of it, or Check, READS first.
  in_file    in a Tenant rates import file a person downloaded; the sync
             confirms it once Cubby shows the change.
  entered    a person typed it in Cubby by hand.
  failed     Cubby refused it (a 4xx), in Cubby's words. May be pushed again.
  removed    taken out of a Draft batch.

THE FLOOR: Cubby's date is accepted only when it is never earlier than
max(the batch's effective date, the facility's today + the strategy's notice
days). For a row already sent, the date it was sent with is what Cubby must
hold; for an import-file row, "today" is the facility's day the file was
downloaded (Cubby cannot schedule from an earlier day).

Pure where it can be; `reconcile_facility` / `after_sync` touch the database
and never call Cubby - the sync already has the leases.
"""
from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import cubby
import ops_cubby_push
import ops_revenue as rev

PUSHABLE = ("pending", "held", "failed")                  # nothing in Cubby from us: may be sent
SENT = ("pushed", "unknown", "mismatch", "confirmed")     # sent once: never sent again
CHECKABLE = ("unknown", "mismatch", "pushed", "in_file", "confirmed")
RECONCILE = ("pushed", "unknown", "in_file", "confirmed")  # what the sync reads back
DONE = ("confirmed", "entered")                           # what an Applied batch needs, every row
ENTERABLE = ("pending", "held", "failed", "mismatch", "in_file")
SYNC_BATCHES = ("approved", "notified", "applied")
BELL_TYPE = "ops_revenue_mismatch"
BELL_ACTION = json.dumps({"view": "operations", "sub": "revenue"})
# The sync's lease rows were read when its run began. A row sent or read back
# after that is newer than the sync's copy and is left for the next run. When
# the run's start is not known, this far back.
STALE_GUARD = timedelta(minutes=30)


# ── Dates ─────────────────────────────────────────────────────────────────────

def facility_zone(db, facility_id: str) -> str:
    """The facility's time zone from the synced facility row, else California."""
    import models
    f = db.get(models.CubbyFacility, facility_id) if facility_id else None
    zone = ((f.time_zone if f else "") or ((f.data or {}).get("timeZone") if f else "") or "").strip()
    try:
        ZoneInfo(zone)
    except Exception:  # noqa: BLE001 - '' or an unknown name
        return cubby.DEFAULT_TZ
    return zone


def facility_today(zone: str) -> date:
    return cubby._facility_today({"timeZone": zone or cubby.DEFAULT_TZ})


def local_day(stamp: str, zone: str) -> date | None:
    """A UTC iso stamp as the facility's calendar day."""
    try:
        d = datetime.fromisoformat(str(stamp or ""))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    try:
        return d.astimezone(ZoneInfo(zone or cubby.DEFAULT_TZ)).date()
    except Exception:  # noqa: BLE001
        return d.astimezone(ZoneInfo(cubby.DEFAULT_TZ)).date()


def notice_days(b) -> int:
    try:
        return int((b.strategy or {}).get("noticeDays") or rev.DEFAULT_NOTICE_DAYS)
    except (TypeError, ValueError):
        return rev.DEFAULT_NOTICE_DAYS


def floor_for(b, base_day: date) -> date:
    """The earliest change date this batch allows when notice starts on
    `base_day`: never before its effective date, never with less notice."""
    eff = rev._d(b.effective_date) or base_day
    return max(eff, base_day + timedelta(days=notice_days(b)))


def row_floor(b, c, today: date, zone: str) -> date:
    """The floor for a row: from the day it went into a file (or was sent),
    else from today."""
    base = local_day(c.pushed_at, zone) if c.pushed_at and c.status in ("in_file", *SENT) else None
    return floor_for(b, base or today)


def us(d) -> str:
    return rev.us_date(d.isoformat() if isinstance(d, date) else d)


def _int(v):
    try:
        return None if v is None or v == "" else int(v)
    except (TypeError, ValueError):
        return None


# ── Before sending: the live check ───────────────────────────────────────────

def live_problem(c, lease: dict | None) -> str:
    """Why this row must NOT be sent, from Cubby's lease as it is right now -
    or "" when it may go. Never stack a second change on one already there."""
    if lease is None:
        return "Cubby does not list this lease at this facility now, so nothing was sent."
    out = ops_cubby_push.day(lease.get("moveOutDate"))
    if out:
        return (f"Cubby shows this tenant moving out or moved out ({us(out)}), so nothing was sent."
                if rev._d(out) else "Cubby shows a move-out on this lease, so nothing was sent.")
    rent = _int(lease.get("monthlyRentalAmount"))
    if rent is None:
        return "Cubby did not say this lease's current rent, so nothing was sent."
    if rent != int(c.current_cents or 0):
        return (f"Cubby shows the rent is {rev.money(rent)} now, not {rev.money(c.current_cents)} as in this batch, "
                f"so nothing was sent. Build a new batch for this tenant.")
    sched = ops_cubby_push.day(lease.get("rentChangeScheduledDate"))
    if sched:
        amt = _int(lease.get("rentChangeNewRentAmount"))
        what = f"{rev.money(amt)} from {us(sched)}" if amt is not None else f"from {us(sched)}"
        return (f"Cubby already has a rent change scheduled for this lease ({what}), so nothing was sent. "
                f"Nexus never adds a second one.")
    return ""


def schedule_problem(sched: dict | None, floor: date, today: date, days: int, cubby_sends_notice: bool) -> str:
    """Why Cubby's next possible date and notice date cannot be used, or ""."""
    if not sched:
        return "Cubby gave no rent change date for this lease, so nothing was sent."
    when = rev._d(ops_cubby_push.day(sched.get("rentChangeDate")))
    if when is None:
        return "Cubby gave no rent change date for this lease, so nothing was sent."
    if when < floor:
        return (f"Cubby's next possible rent change date for this lease is {us(when)}, earlier than {us(floor)}, "
                f"the first day this batch allows (its effective date and {days} days of notice). Nothing was sent.")
    notice = rev._d(ops_cubby_push.day(sched.get("noticeDate")))
    if notice is None:
        return "Cubby gave no notice date for this lease, so nothing was sent."
    if notice < today:
        return f"Cubby's notice date for this lease, {us(notice)}, has already passed, so nothing was sent."
    if notice > when:
        return (f"Cubby's notice date for this lease, {us(notice)}, is after its rent change date, {us(when)}, "
                f"so nothing was sent.")
    if cubby_sends_notice and (when - notice).days < days:
        return (f"Cubby would send the notice on {us(notice)}, only {(when - notice).days} days before "
                f"{us(when)}; this batch needs {days} days of notice. Nothing was sent.")
    return ""


# ── After sending: Cubby's copy against ours ─────────────────────────────────

def read_back(c, lease: dict | None, floor: date, today: date, prev: str | None = None) -> tuple[str, str, str, str]:
    """(status, words, Cubby's change date, Cubby's notice date) for a row
    that was sent or put in a file, from Cubby's lease. `prev` is the status
    the row is read from (default its own)."""
    prev = prev or c.status
    new = int(c.new_cents or 0)
    expected = rev._d(c.cubby_change_date) if prev != "in_file" else None
    sent = (f"Sent {rev.money(new)} for {us(expected)}" if expected
            else f"The import file asked for {rev.money(new)}" if prev == "in_file"
            else f"Sent {rev.money(new)}")
    keep_date, keep_notice = c.cubby_change_date or "", c.cubby_notice_date or ""
    if lease is None:
        if prev == "in_file":
            return "in_file", "Cubby does not list this lease at this facility now. Check the lease in Cubby.", keep_date, keep_notice
        return "mismatch", f"{sent}; Cubby no longer lists this lease at this facility.", keep_date, keep_notice
    when_s = ops_cubby_push.day(lease.get("rentChangeScheduledDate"))
    when = rev._d(when_s)
    amt = _int(lease.get("rentChangeNewRentAmount"))
    notice_s = ops_cubby_push.day(lease.get("rentChangeNoticeDate")) or keep_notice
    rent = _int(lease.get("monthlyRentalAmount"))
    out = ops_cubby_push.day(lease.get("moveOutDate"))
    if when is None:
        if rent == new and expected is not None and expected <= today:
            return "confirmed", f"Confirmed in Cubby: the rent is {rev.money(new)} from {us(expected)}.", keep_date, keep_notice
        if rent == new:
            return ("mismatch", f"{sent}; Cubby already charges {rev.money(new)} but shows no rent change scheduled. "
                    f"Check in Cubby when the new rent started.", keep_date, keep_notice)
        if out:
            return ("mismatch", f"{sent}; Cubby shows no rent change and the tenant moving out or moved out "
                    f"({us(out)}).", keep_date, keep_notice)
        if prev == "in_file":
            return ("in_file", "Cubby does not show this change yet. It shows once the file is imported in Cubby.",
                    keep_date, keep_notice)
        if prev == "unknown":
            return ("pending", "Cubby shows no rent change for this lease, so the push that got no answer did not "
                    "land. Push it again.", "", "")
        return "mismatch", f"{sent}; Cubby shows no rent change scheduled.", keep_date, keep_notice
    shows = f"Cubby shows {rev.money(amt)} for {us(when)}" if amt is not None else f"Cubby shows a change for {us(when)} with no amount"
    if amt != new:
        return "mismatch", f"{sent}; {shows}.", keep_date, keep_notice
    if expected is not None:
        if when != expected:
            return "mismatch", f"{sent}; {shows}.", keep_date, keep_notice
        return "confirmed", f"Confirmed in Cubby: {rev.money(new)} from {us(when)}.", when.isoformat(), notice_s
    if when < floor:
        return ("mismatch", f"{sent}; {shows}, earlier than {us(floor)}, the first day this batch allows "
                f"(its effective date and its notice days).", keep_date, keep_notice)
    return "confirmed", f"Confirmed in Cubby: {rev.money(new)} from {us(when)}.", when.isoformat(), notice_s


def record(c, status: str, words: str, change_date: str, notice_date: str, stamp: str) -> bool:
    """Write a read-back onto the row. True when the status changed."""
    before = c.status
    c.status, c.push_detail = status, (words or "")[:500]
    c.cubby_change_date, c.cubby_notice_date = change_date or "", notice_date or ""
    c.checked_at = stamp
    if status == "pending":
        c.pushed_by, c.pushed_at = "", ""
    return before != status


def audit(db, batch_id, actor, action, change_id="", **detail):
    import models
    db.add(models.OpsRevenueAudit(id=str(uuid.uuid4()), batch_id=batch_id, change_id=change_id, actor=actor,
                                  action=action, detail=detail, created_at=rev.now_iso()))


# ── The bell: one per batch and person, rewritten in place ───────────────────

def bell_mismatch(db, b, newly: list) -> None:
    """Tell the batch's maker (and whoever sent the rows) that Cubby holds
    something else. ONE un-actioned bell per batch and person, its words
    rewritten in place and shown unread again - never one per row."""
    import models
    from auth import company_of
    if not newly:
        return
    db.flush()      # the session does not autoflush: count the rows just changed too
    total = sum(1 for c in db.query(models.OpsRevenueChange)
                .filter(models.OpsRevenueChange.batch_id == b.id, models.OpsRevenueChange.status == "mismatch").all())
    total = max(total, len(newly))
    people = {(b.created_by or "").strip().lower()} | {(c.pushed_by or "").strip().lower() for c in newly}
    people.discard("")
    title = "Rent Changes Do Not Match Cubby"
    body = (f"{total} rent change{'s' if total != 1 else ''} at {b.facility_name or 'a facility'} (batch effective "
            f"{rev.us_date(b.effective_date)}) {'do' if total != 1 else 'does'} not match what Cubby shows. "
            f"Open Operations, then ECRI Management, to see each one.")
    for em in sorted(people):
        live = (db.query(models.NexusNotification)
                .filter(models.NexusNotification.type == BELL_TYPE, models.NexusNotification.ref_id == b.id,
                        models.NexusNotification.recipient == em,
                        models.NexusNotification.actioned == False).all())  # noqa: E712
        if live:
            for n in live:
                n.title, n.body, n.read_by = title, body, ""
            continue
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type=BELL_TYPE, recipient=em, title=title, body=body, ref_id=b.id,
            item_name=b.facility_name or "", requested_by="", action=BELL_ACTION, actioned=False, read_by="",
            company=company_of(em, db), created_at=rev.now_iso(), priority=0))


# ── The sync's pass ───────────────────────────────────────────────────────────

def _parse(stamp: str) -> datetime | None:
    try:
        d = datetime.fromisoformat(str(stamp or ""))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def reconcile_facility(db, facility_id: str, leases: dict[str, dict], today: date, as_of: datetime,
                       zone: str | None = None) -> dict:
    """Read the facility's sent / in-file / confirmed rows back against the
    leases the sync just stored ({leaseId: lease}). No Cubby call. Commits
    nothing (the caller does). Never changes a batch's status. A row touched
    after `as_of` (sent or read back after the sync read Cubby) waits for the
    next run. Returns counts."""
    import models
    C, B = models.OpsRevenueChange, models.OpsRevenueBatch
    counts = {"checked": 0, "confirmed": 0, "mismatch": 0, "pending": 0, "skipped": 0, "readyToApply": 0}
    if not leases:
        return counts             # an empty lease list is not evidence of anything
    zone = zone or facility_zone(db, facility_id)
    rows = (db.query(C, B).join(B, B.id == C.batch_id)
            .filter(C.facility_id == facility_id, C.status.in_(RECONCILE), B.status.in_(SYNC_BATCHES))
            .with_for_update().populate_existing().all())
    stamp = rev.now_iso()
    newly: dict[str, tuple] = {}
    for c, b in rows:
        if b.status == "applied" and (b.effective_date or "") < today.isoformat():
            continue
        touched = [t for t in (_parse(c.pushed_at), _parse(c.checked_at)) if t is not None]
        if any(t >= as_of for t in touched):
            counts["skipped"] += 1
            continue
        prev = c.status
        status, words, when, notice = read_back(c, leases.get(c.lease_id), row_floor(b, c, today, zone), today)
        if status == "pending":
            # The sync never reopens a row for sending: the push of an unknown
            # row reads Cubby live itself first.
            continue
        if status == prev and words == (c.push_detail or "") and when == (c.cubby_change_date or ""):
            counts["checked"] += 1
            continue
        record(c, status, words, when, notice, stamp)
        counts["checked"] += 1
        if status != prev:
            audit(db, b.id, "cubby-sync", status, change_id=c.id, unit=c.unit_name, was=prev, detail=words)
            if status in counts:
                counts[status] += 1
            if status == "mismatch":
                newly.setdefault(b.id, (b, []))[1].append(c)
    for b, rs in newly.values():
        bell_mismatch(db, b, rs)
    # Report (never act): batches whose every row is now done.
    for bid in {b.id for _, b in rows if b.status in ("approved", "notified")}:
        live = [x.status for x in db.query(C).filter(C.batch_id == bid, C.status != "removed").all()]
        if live and all(s in DONE for s in live):
            counts["readyToApply"] += 1
    return counts


def _run_started(db) -> datetime:
    import models
    R = models.CubbySyncRun
    run = db.query(R).filter(R.status == "running").order_by(R.started_at.desc()).first()
    fallback = datetime.now(timezone.utc) - STALE_GUARD
    got = _parse(run.started_at) if run else None
    return min(got, fallback) if got else fallback


def after_sync(facility_id: str, today_s: str) -> dict:
    """The sync's call, per facility, after its rows are committed (in the
    sync's thread). Its own session; any failure is logged and swallowed by
    the caller - it never sinks the sync."""
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        leases = {}
        for r in db.query(models.CubbyRental).filter(models.CubbyRental.facility_id == facility_id).all():
            d = r.data or {}
            if d.get("leaseId"):
                leases[str(d["leaseId"])] = d
        today = rev._d(today_s) or facility_today(facility_zone(db, facility_id))
        out = reconcile_facility(db, facility_id, leases, today, _run_started(db))
        db.commit()
        if any(out[k] for k in ("confirmed", "mismatch", "readyToApply")):
            print(f"[ops-revenue] {facility_id}: {out['confirmed']} confirmed, {out['mismatch']} not matching Cubby, "
                  f"{out['readyToApply']} batch(es) ready to mark Applied")
        return out
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
