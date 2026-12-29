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
             Never sent again; the next push of it, Check and the sync only
             READ it - and it NEVER goes back to pending by itself, even when
             Cubby shows nothing (Cubby may still be finishing it). Only a
             person's Not Sent, at least NOT_SENT_WAIT after the send and on
             a fresh read showing no change and the rent unchanged, reopens it.
  in_file    in a Tenant rates import file a person downloaded; the sync
             confirms it once Cubby shows the change.
  entered    a person typed it in Cubby by hand.
  failed     Cubby refused it (a 4xx), in Cubby's words. May be pushed again.
  removed    taken out of a Draft batch, or left out of an Approved or
             Notified batch before anything reached Cubby (Leave Out).
  withdrawn  an in_file row left out (Leave Out): out of the batch like
             removed (no cancel block, not counted for Applied, no letter),
             but the old file may still be imported - so the sync keeps
             reading the lease until `watch_end` (the file's day + WATCH_DAYS)
             and turns it into a mismatch, with the batch's bell, if Cubby
             ever shows the file's amount. Until then the lease stays out of
             every new batch.

THE FLOOR: Cubby's date is accepted only when it is never earlier than
max(the batch's effective date, the facility's today + the strategy's notice
days). For a row already sent, the date it was sent with is what Cubby must
hold; for an import-file row, "today" is the facility's day the file was
downloaded (Cubby cannot schedule from an earlier day). ONCE A TENANT WAS
GIVEN NOTICE (their letter was in a print, or the batch was marked Notified
from the mail merge - `Notices`) Cubby's date must EQUAL the batch's
effective date (`letters_date`), at the push and on an import-file row's
read-back, and the letter must have gone out the notice days before it. The
first print and Mark Notified are refused once that is no longer so.

TWO DATES: `cubby_change_date` is the date Nexus SENT (never overwritten by a
read-back); `cubby_seen_date` is what Cubby itself showed when it was last
read. A confirmed row is what Cubby holds, so its day is the seen date
(ops_revenue.change_day).

LOCK ORDER: every path locks a batch first, then its change rows (ordered by
id) - the push, Check, the import file, Not Sent and the sync alike - so two
of them never wait on each other in a circle.

Pure where it can be; `reconcile_facility` / `after_sync` touch the database
and never call Cubby - the sync already has the leases.
"""
from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import and_, func, or_

import cubby
import ops_cubby_push
import ops_revenue as rev

PUSHABLE = ("pending", "held", "failed")                  # nothing in Cubby from us: may be sent
SENT = ("pushed", "unknown", "mismatch", "confirmed")     # sent once: never sent again
CHECKABLE = ("unknown", "mismatch", "pushed", "in_file", "confirmed")
RECONCILE = ("pushed", "unknown", "in_file", "confirmed", "withdrawn")  # what the sync reads back
DONE = ("confirmed", "entered")                           # what an Applied batch needs, every row
ENTERABLE = ("pending", "held", "failed", "mismatch", "in_file")
# A canceled batch too: a row of it can still be in Cubby or in a file
# (canceled before 12/09/2026, when a cancel did not wait for them).
SYNC_BATCHES = ("approved", "notified", "applied", "canceled")
# A confirmed row is read back until its own Cubby date is this far behind.
CONFIRMED_KEEP_DAYS = 7
# Not Sent waits this long after the send: Cubby may still be finishing it.
NOT_SENT_WAIT = timedelta(minutes=30)
# A left-out import-file row (withdrawn): how long its old file is watched.
WATCH_DAYS = 60
BELL_TYPE = "ops_revenue_mismatch"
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


def us_time(stamp: str, zone: str | None) -> str:
    """A UTC iso stamp as MM/DD/YYYY h:mm AM/PM on the facility's clock."""
    d = _parse(stamp)
    if d is None:
        return ""
    try:
        d = d.astimezone(ZoneInfo(zone or cubby.DEFAULT_TZ))
    except Exception:  # noqa: BLE001
        d = d.astimezone(ZoneInfo(cubby.DEFAULT_TZ))
    hour = d.hour % 12 or 12
    return f"{d.month:02d}/{d.day:02d}/{d.year} {hour}:{d.minute:02d} {'AM' if d.hour < 12 else 'PM'}"


def watch_end(c, zone: str | None) -> date | None:
    """The last day Nexus watches a withdrawn row's old import file: the day
    the file was downloaded (pushed_at, on the facility's clock) + WATCH_DAYS."""
    made = local_day(c.pushed_at, zone) if c.pushed_at else None
    return made + timedelta(days=WATCH_DAYS) if made else None


def shows_file_amount(c, lease: dict | None) -> str:
    """The date words when Cubby shows this row's file amount scheduled or in
    effect ("" when it does not): the old import file landed. A leftover date
    whose amount is not ours does not count."""
    if lease is None:
        return ""
    new = int(c.new_cents or 0)
    if new == int(c.current_cents or 0):
        return ""
    when = ops_cubby_push.day(lease.get("rentChangeScheduledDate"))
    if when and _int(lease.get("rentChangeNewRentAmount")) == new:
        return us(when)
    if _int(lease.get("monthlyRentalAmount")) == new:
        return "now"
    return ""


def what_cubby_showed(lease: dict | None, today: date) -> str:
    """What a read of the lease showed, in words, for a withdrawn row's note."""
    if lease is None:
        return "no lease for this tenant at this facility"
    parts = []
    rent = _int(lease.get("monthlyRentalAmount"))
    parts.append(f"the rent at {rev.money(rent)}" if rent is not None else "no current rent")
    when = ops_cubby_push.day(lease.get("rentChangeScheduledDate"))
    if when and not rev.stale_schedule(lease, today):
        amt = _int(lease.get("rentChangeNewRentAmount"))
        parts.append(f"a rent change {f'to {rev.money(amt)} ' if amt is not None else ''}on {us(when)}")
    out = ops_cubby_push.day(lease.get("moveOutDate"))
    if out:
        parts.append(f"a move-out on {us(out)}")
    return ", ".join(parts) + " - not the change in the file"


class Notices:
    """Who in a batch was given notice, and on which day (12/27/2026). A row's
    letter counts from the first time it was IN a print (the "letters" audit
    row keeps `changeIds`), else - a batch marked Notified whose letters staff
    made from the mail merge - from the day it was marked. Nobody told =
    None: the floor rule applies to that row, whatever its batch says, and
    its letter is printed after with Cubby's own date."""

    def __init__(self, db, b, zone: str | None = None):
        import models
        A = models.OpsRevenueAudit
        self.effective = rev._d(b.effective_date)
        zone = zone or facility_zone(db, b.facility_id)
        self.printed: dict[str, date] = {}
        marked = b.notified_at or ""
        prints, merged = [], []                  # (stamp, ids) that say who was in them
        for a in (db.query(A).filter(A.batch_id == b.id, A.action.in_(("letters", "export")))
                  .order_by(A.created_at).all()):
            ids = (a.detail or {}).get("changeIds")
            if ids is not None:
                (prints if a.action == "letters" else merged).append((a.created_at or "", ids))
        for stamp, ids in prints:
            when = local_day(stamp, zone)
            for i in ids:
                if when is not None:
                    self.printed.setdefault(i, when)
        self.marked = local_day(marked, zone) if marked else (facility_today(zone) if b.status == "notified" else None)
        # Marked Notified with no letter printed here before it: the mail merge
        # is what went out (whoever was in it), or staff's own letters (all).
        before = [ids for stamp, ids in merged if not marked or stamp <= marked]
        if any(not marked or stamp <= marked for stamp, _ in prints):
            self.by_mark: set | None = set()
        else:
            self.by_mark = set().union(*before) if before else None
        # Printed before a print kept its ids: that stamp speaks for every row.
        old = getattr(b, "letters_printed_at", "") or ""
        self.everyone = local_day(old, zone) if old and not prints else None

    def day(self, c) -> date | None:
        """The day this row's tenant was first given notice, or None."""
        days = [self.printed.get(c.id), self.everyone]
        if self.marked is not None and (self.by_mark is None or c.id in self.by_mark):
            days.append(self.marked)
        return min((d for d in days if d is not None), default=None)

    def date(self, c) -> date | None:
        """The day this row's letter names - Cubby must then hold exactly that
        day. None = no letter went out for it."""
        return self.effective if self.day(c) is not None else None


def letters_date(db, b, c) -> date | None:
    """The day the letter this tenant already has names, or None (Notices)."""
    return Notices(db, b).date(c)


def short_notice(b, c, noticed: date) -> bool:
    """Would a letter given on `noticed` leave this tenant fewer days than the
    batch's strategy promises before their rent changes?"""
    when = rev._d(rev.change_day(c, b))
    return when is None or (when - noticed).days < notice_days(b)


def holds(db, facility_id: str) -> dict:
    """{leaseId, or "unit:<unitId>" when the note carries no lease: {"by",
    "at", "text"}} - the tenants whose comments log says "hold rent increases"
    and nobody has taken it back (12/27/2026: it used to do nothing)."""
    import models
    T = models.OpsTenantComment
    out = {}
    for t in (db.query(T).filter(T.facility_id == facility_id, T.hold.is_(True)).order_by(T.created_at).all()):
        if t.withdrawn_at:
            continue
        out[t.lease_id or f"unit:{t.unit_id}"] = {"by": t.author_name or t.author_email or "", "at": t.created_at or "",
                                                  "text": t.text or ""}
    return out


def stored_leases(db, facility_id: str) -> dict[str, dict]:
    """{leaseId: lease} from the last sync's copy - no Cubby call."""
    import models
    return {str(d["leaseId"]): d for d in
            ((r.data or {}) for r in db.query(models.CubbyRental).filter(models.CubbyRental.facility_id == facility_id).all())
            if d.get("leaseId")}


def not_to_tell(db, b, rows, today: date) -> dict[str, str]:
    """{change id: why} for the rows that must get no letter and not be typed
    into Cubby (12/27/2026): a tenant on hold, or one the last sync shows
    moving out, on another rent, or with another change already scheduled. A
    row Cubby already holds is never here - it is past asking."""
    look = [c for c in rows if c.status in PUSHABLE]
    if not look:
        return {}
    held, leases = holds(db, b.facility_id), stored_leases(db, b.facility_id)
    out = {}
    for c in look:
        h = held.get(c.lease_id or f"unit:{c.unit_id}")
        if h:
            out[c.id] = rev.hold_words(h)
        elif c.lease_id and c.lease_id in leases:
            why = live_problem(c, leases[c.lease_id], today)
            if why:
                out[c.id] = why
    return out


def _int(v):
    try:
        return None if v is None or v == "" else int(v)
    except (TypeError, ValueError):
        return None


# ── Before sending: the live check ───────────────────────────────────────────

def nothing_scheduled(lease: dict, today: date | None) -> bool:
    """Cubby shows no rent change to come on this lease: no scheduled date,
    or only a leftover one (rev.stale_schedule: earlier than the facility's
    today and the rent already IS its amount)."""
    if not ops_cubby_push.day(lease.get("rentChangeScheduledDate")):
        return True
    return today is not None and rev.stale_schedule(lease, today)


def live_problem(c, lease: dict | None, today: date | None = None) -> str:
    """Why this row must NOT be sent, from Cubby's lease as it is right now -
    or "" when it may go. Never stack a second change on one already there.
    A scheduled date earlier than `today` that already took effect (the rent
    IS its amount) is Cubby's leftover, not a change (rev.stale_schedule)."""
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
    if sched and not (today is not None and rev.stale_schedule(lease, today)):
        amt = _int(lease.get("rentChangeNewRentAmount"))
        what = f"{rev.money(amt)} from {us(sched)}" if amt is not None else f"from {us(sched)}"
        return (f"Cubby already has a rent change scheduled for this lease ({what}), so nothing was sent. "
                f"Nexus never adds a second one.")
    return ""


def schedule_problem(sched: dict | None, floor: date, today: date, days: int, cubby_sends_notice: bool,
                     exact: date | None = None, noticed: date | None = None) -> str:
    """Why Cubby's next possible date and notice date cannot be used, or "".
    `exact` (letters_date): this tenant's letter is out, so Cubby's date must
    be that day - the floor no longer decides, the day the letter was given
    does (`noticed`): it must leave the strategy's notice days (12/27/2026)."""
    if not sched:
        return "Cubby gave no rent change date for this lease, so nothing was sent."
    when = rev._d(ops_cubby_push.day(sched.get("rentChangeDate")))
    if when is None:
        return "Cubby gave no rent change date for this lease, so nothing was sent."
    if exact is not None:
        if noticed is not None and (exact - noticed).days < days:
            return (f"This tenant's letter went out on {us(noticed)}, only {max((exact - noticed).days, 0)} days before "
                    f"{us(exact)}; this batch needs {days} days of notice. Nothing was sent. Leave this tenant out and "
                    f"build a new batch with a later date.")
        if when != exact:
            return (f"Cubby would change the rent on {us(when)}, but the letters already sent say {us(exact)}. "
                    f"Nothing was sent.")
    elif when < floor:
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

def read_back(c, lease: dict | None, floor: date, today: date, prev: str | None = None, *,
              zone: str | None = None, letters: date | None = None) -> tuple[str, str, str, str]:
    """(status, words, the date Cubby SHOWS, Cubby's notice date) for a row
    that was sent or put in a file, from Cubby's lease. `prev` is the status
    the row is read from (default its own). `letters` (letters_date) = the
    day the letters already sent name: an import-file row Cubby holds for
    another day is a mismatch. The date Cubby shows goes to cubby_seen_date
    (record) - never over cubby_change_date, the date Nexus sent. Never
    returns "pending": an unknown row Cubby shows nothing for stays unknown."""
    prev = prev or c.status
    new = int(c.new_cents or 0)
    sent_day = rev._d(c.cubby_change_date) if prev != "in_file" else None
    from_file = prev == "in_file" or (sent_day is None and prev in ("confirmed", "mismatch"))
    # What Cubby must hold: the date sent, else - a confirmed import-file row - the date it was confirmed for.
    expected = sent_day or (rev._d(getattr(c, "cubby_seen_date", "")) if prev == "confirmed" else None)
    sent = (f"Sent {rev.money(new)} for {us(sent_day)}" if sent_day
            else f"The import file asked for {rev.money(new)}" if from_file
            else f"Sent {rev.money(new)}")
    keep_notice = c.cubby_notice_date or ""
    if lease is None:
        if prev == "in_file":
            return "in_file", "Cubby does not list this lease at this facility now. Check the lease in Cubby.", "", keep_notice
        return "mismatch", f"{sent}; Cubby no longer lists this lease at this facility.", "", keep_notice
    when_s = ops_cubby_push.day(lease.get("rentChangeScheduledDate"))
    when = rev._d(when_s)
    amt = _int(lease.get("rentChangeNewRentAmount"))
    notice_s = ops_cubby_push.day(lease.get("rentChangeNoticeDate")) or keep_notice
    rent = _int(lease.get("monthlyRentalAmount"))
    if when is not None and amt != new and rev.stale_schedule(lease, today):
        # An older change's leftover date (it took effect: the rent IS its
        # amount) - not a change to come, and not ours. Our own change that
        # took effect (its amount = ours) is still read against its date.
        when, amt, notice_s = None, None, keep_notice
    out = ops_cubby_push.day(lease.get("moveOutDate"))
    if when is None:
        # Nothing scheduled. On or after the change day that is a change that
        # took effect - Cubby clears the date and charges the new rent.
        if rent == new and expected is not None and expected <= today:
            return ("confirmed", f"Confirmed in Cubby: the rent is {rev.money(new)} from {us(expected)}.",
                    expected.isoformat(), keep_notice)
        if rent == new:
            return ("mismatch", f"{sent}; Cubby already charges {rev.money(new)} but shows no rent change scheduled. "
                    f"Check in Cubby when the new rent started.", "", keep_notice)
        if out:
            return ("mismatch", f"{sent}; Cubby shows no rent change and the tenant moving out or moved out "
                    f"({us(out)}).", "", keep_notice)
        if prev == "in_file":
            return ("in_file", "Cubby does not show this change yet. It shows once the file is imported in Cubby.",
                    "", keep_notice)
        if prev == "unknown":
            if rent is not None and rent != int(c.current_cents or 0):
                return ("mismatch", f"{sent}; Cubby shows no rent change scheduled and the rent is {rev.money(rent)} "
                        f"now, not {rev.money(c.current_cents)}.", "", keep_notice)
            return ("unknown", f"Not in Cubby as of {us_time(rev.now_iso(), zone)} - Cubby may still be finishing it. "
                    f"Check again later, or mark it Not Sent once it has stayed missing.", "", keep_notice)
        return "mismatch", f"{sent}; Cubby shows no rent change scheduled.", "", keep_notice
    shows = f"Cubby shows {rev.money(amt)} for {us(when)}" if amt is not None else f"Cubby shows a change for {us(when)} with no amount"
    seen = when.isoformat()
    if amt != new:
        return "mismatch", f"{sent}; {shows}.", seen, notice_s
    if expected is not None:
        if when != expected:
            return "mismatch", f"{sent}; {shows}.", seen, notice_s
        return "confirmed", f"Confirmed in Cubby: {rev.money(new)} from {us(when)}.", seen, notice_s
    if letters is not None and when != letters:
        return ("mismatch", f"{sent}; {shows}, but the letters already sent say {us(letters)}.", seen, notice_s)
    if letters is None and when < floor:
        return ("mismatch", f"{sent}; {shows}, earlier than {us(floor)}, the first day this batch allows "
                f"(its effective date and its notice days).", seen, notice_s)
    return "confirmed", f"Confirmed in Cubby: {rev.money(new)} from {us(when)}.", seen, notice_s


def record(c, status: str, words: str, seen_date: str, notice_date: str, stamp: str) -> bool:
    """Write a read-back onto the row: the date Cubby shows goes to
    cubby_seen_date; cubby_change_date (the date Nexus sent) is never
    touched, except that a row reopened (pending - only Not Sent does that)
    forgets what was sent. True when the status changed."""
    before = c.status
    c.status, c.push_detail = status, (words or "")[:500]
    c.cubby_seen_date = seen_date or ""
    c.cubby_notice_date = notice_date or ""
    c.checked_at = stamp
    if status == "pending":
        c.pushed_by, c.pushed_at = "", ""
        c.cubby_change_date, c.cubby_notice_date = "", ""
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
    action = json.dumps({"view": "operations", "sub": "revenue", "facility": b.facility_id})   # opens on ITS facility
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
                n.title, n.body, n.read_by, n.action = title, body, "", action
            continue
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type=BELL_TYPE, recipient=em, title=title, body=body, ref_id=b.id,
            item_name=b.facility_name or "", requested_by="", action=action, actioned=False, read_by="",
            company=company_of(em, db), created_at=rev.now_iso(), priority=0))


def mismatch_left(db, batch_id: str) -> bool:
    import models
    C = models.OpsRevenueChange
    return db.query(C.id).filter(C.batch_id == batch_id, C.status == "mismatch").first() is not None


def settle_mismatch(db, batch_id: str) -> None:
    """The bell is done once no row of its batch disagrees with Cubby. Called
    after every path that moves a row; bell_checks/operations.py is behind it."""
    import bell_settle
    db.flush()
    if not mismatch_left(db, batch_id):
        bell_settle.settle(db, ref_id=batch_id, types=[BELL_TYPE])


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
    next run. A confirmed row stops being read once its own Cubby date
    (seen, else sent) is more than CONFIRMED_KEEP_DAYS behind - whatever the
    batch's status or effective date. Rows of a canceled batch are read too.

    Locks in the push's order (LOCK ORDER above): each batch first, by id,
    then its rows, by id - never the join's own order, which could take a
    row before its batch while a push holds the batch and waits for the row.
    Returns counts."""
    import models
    C, B = models.OpsRevenueChange, models.OpsRevenueBatch
    counts = {"checked": 0, "confirmed": 0, "mismatch": 0, "pending": 0, "skipped": 0, "readyToApply": 0}
    if not leases:
        return counts             # an empty lease list is not evidence of anything
    zone = zone or facility_zone(db, facility_id)
    keep_from = today - timedelta(days=CONFIRMED_KEEP_DAYS)
    # Only batches with something still to read: a confirmed row past its week
    # and a withdrawn one past its watch are left alone (the loop below asks
    # exactly; this keeps old batches from being locked every 15 minutes).
    day = func.coalesce(func.nullif(C.cubby_seen_date, ""), func.nullif(C.cubby_change_date, ""), B.effective_date)
    watched = (today - timedelta(days=WATCH_DAYS + 2)).isoformat()
    bids = sorted({bid for (bid,) in db.query(C.batch_id).join(B, B.id == C.batch_id)
                   .filter(C.facility_id == facility_id, C.status.in_(RECONCILE), B.status.in_(SYNC_BATCHES),
                           or_(C.status.notin_(("confirmed", "withdrawn")),
                               and_(C.status == "confirmed", day >= keep_from.isoformat()),
                               and_(C.status == "withdrawn", C.pushed_at >= watched)))
                   .distinct().all()})
    stamp = rev.now_iso()
    newly: dict[str, tuple] = {}
    seen_batches = []
    for bid in bids:
        b = db.query(B).filter(B.id == bid).with_for_update().populate_existing().first()
        if b is None or b.status not in SYNC_BATCHES:
            continue
        seen_batches.append(b)
        rows = (db.query(C).filter(C.batch_id == bid, C.facility_id == facility_id, C.status.in_(RECONCILE))
                .order_by(C.id).with_for_update().populate_existing().all())
        told = Notices(db, b, zone) if any(c.status not in ("confirmed", "withdrawn") for c in rows) else None
        for c in rows:
            if c.status == "withdrawn":
                end = watch_end(c, zone)
                if end is None or today > end:
                    continue                   # the old file is no longer watched
                touched = [t for t in (_parse(c.pushed_at), _parse(c.checked_at)) if t is not None]
                if any(t >= as_of for t in touched):
                    counts["skipped"] += 1
                    continue
                counts["checked"] += 1
                lease = leases.get(c.lease_id)
                when = shows_file_amount(c, lease)
                if not when:
                    continue
                words = (f"The import file was imported after all - Cubby has {rev.money(c.new_cents)} "
                         f"{'now' if when == 'now' else 'for ' + when}, but this tenant was left out.")
                seen = ops_cubby_push.day((lease or {}).get("rentChangeScheduledDate")) if when != "now" else ""
                record(c, "mismatch", words, seen, c.cubby_notice_date or "", stamp)
                audit(db, b.id, "cubby-sync", "mismatch", change_id=c.id, unit=c.unit_name, was="withdrawn",
                      detail=words)
                counts["mismatch"] += 1
                newly.setdefault(b.id, (b, []))[1].append(c)
                continue
            if c.status == "confirmed":
                day = rev._d(c.cubby_seen_date or c.cubby_change_date or b.effective_date)
                if day is not None and day < keep_from:
                    continue
            touched = [t for t in (_parse(c.pushed_at), _parse(c.checked_at)) if t is not None]
            if any(t >= as_of for t in touched):
                counts["skipped"] += 1
                continue
            prev = c.status
            status, words, seen, notice = read_back(c, leases.get(c.lease_id), row_floor(b, c, today, zone), today,
                                                    zone=zone, letters=told.date(c) if told else None)
            if status == "pending":
                continue          # never: read_back does not reopen a row, and the sync never would
            if status == prev and words == (c.push_detail or "") and seen == (c.cubby_seen_date or ""):
                counts["checked"] += 1
                continue
            record(c, status, words, seen, notice, stamp)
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
    db.flush()
    for b in seen_batches:
        if b.status not in ("approved", "notified"):
            continue
        live = [x.status for x in db.query(C).filter(C.batch_id == b.id, C.status.notin_(rev.OUT)).all()]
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
