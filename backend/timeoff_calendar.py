"""
Approved time off on the person's Outlook calendar (Neil, 12/05/2026).

An approved time off request shows on the person's own Outlook calendar as
one all-day event, "Out of Office", marked Show As: Out of Office. Outlook
and Teams read that marking themselves, so the person shows as out of office
in both for those days with nothing else to set up, and anyone scheduling
with them sees the days are taken. A request for part of a day is a timed
event for those hours.

OFF until a company turns it on (Neil, 12/05/2026): the `timeoff.outlook`
setting, layered through scoped_settings (Settings > Time Off & Leave > Time
Off in Outlook), resolved by the EMPLOYEE's company. Turning it off takes the
upcoming events back off the calendars.

What it never does:
  - It never says why. The subject and the body are the same for every
    request - a sick day, a bereavement and a vacation read alike. The type,
    the note, the relationship and every other field of the request stay in
    Nexus (the directory's rule: "Time Off", never the type).
  - It never sets an automatic email reply and never touches any event it
    did not make.
  - It never costs anything: the same Calendars.ReadWrite application
    permission Shifts and interviews already use
    (docs/Outlook-Calendar-Setup.md), and Microsoft Graph calendar calls are
    not metered.

How it works. Time off changes status in six places and has no single choke
point, so this RECONCILES instead of queueing: each tick reads the approved
requests that are current or upcoming, compares them with
`time_off_calendar_events` (one row per request that has, or is getting, an
event) and creates, moves or removes what differs. A request that is
cancelled, declined after the fact, or cut short by a manager is picked up
on the next tick whichever route did it. Graph itself - the call, the
status rules and the pause on a missing permission - is shift_calendar's.

Started from main.py's lifespan on the elected leader; every query and every
Graph call runs in a thread. Workflows > Automations switch: timeoff_calendar.
"""
import asyncio
import hashlib
import json
import time
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import job_switch
import models
import scoped_settings
import shift_calendar as sc
from database import SessionLocal

SETTING_KEY = "timeoff.outlook"
SETTING_DEFAULT = {"on": False}
SUBJECT = "Out of Office"
BODY = "Approved time off. Added by Nexus."
CATEGORY = "Nexus Time Off"
BATCH = 50                 # Graph calls a tick at most
SYNC_SEC = 120
PAST_DAYS = 2              # a request that ended longer ago than this is left as it is
JOB = "timeoff_calendar"

_disabled_until: float = 0.0
_disabled_reason: str = ""


def setting(db: Session, company_id: str = "") -> dict:
    cfg = scoped_settings.get(db, SETTING_KEY, SETTING_DEFAULT, company_id)
    return {"on": cfg.get("on") is True}


def _next_day(iso: str) -> str:
    return (datetime.strptime(iso[:10], "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")


def _clock(hhmm: str) -> str:
    h, m = (int(x) for x in (hhmm or "")[:5].split(":"))
    if not (0 <= h < 24 and 0 <= m < 60):
        raise ValueError(hhmm)
    return f"{h:02d}:{m:02d}:00"


def event_payload(req, tz: str) -> dict:
    """The Outlook event for an approved request. All day unless the request
    is for part of ONE day. Nothing of the request but its days."""
    start, end = (req.start_date or "")[:10], (req.end_date or "")[:10] or (req.start_date or "")[:10]
    if end < start:
        end = start
    body = {"subject": SUBJECT, "showAs": "oof", "isReminderOn": False,
            "body": {"contentType": "text", "content": BODY},
            "categories": [CATEGORY], "transactionId": req.id}
    partial = None
    if start == end and (req.start_time or "") and (req.end_time or ""):
        try:
            a, b = _clock(req.start_time), _clock(req.end_time)
            partial = (a, b) if a < b else None
        except ValueError:
            partial = None
    if partial:
        body.update({"isAllDay": False,
                     "start": {"dateTime": f"{start}T{partial[0]}", "timeZone": tz},
                     "end": {"dateTime": f"{start}T{partial[1]}", "timeZone": tz}})
    else:
        # Graph: an all-day event runs midnight to midnight, the end exclusive.
        body.update({"isAllDay": True,
                     "start": {"dateTime": f"{start}T00:00:00", "timeZone": tz},
                     "end": {"dateTime": f"{_next_day(end)}T00:00:00", "timeZone": tz}})
    return body


def _hash(payload: dict, upn: str) -> str:
    body = {k: v for k, v in payload.items() if k != "transactionId"}
    return hashlib.sha256(json.dumps({"upn": upn, **body}, sort_keys=True).encode()).hexdigest()[:40]


class _Ctx:
    """Per-tick lookups, loaded once: the people the tick is about, the
    switch per company, zones."""

    def __init__(self, db: Session, emails=()):
        self.db = db
        self._on = {}
        self._tz = {}
        want = sorted({e for e in emails if e})
        self._emp = {}
        if want:
            from sqlalchemy import func
            N = models.NexusEmployee
            self._emp = {(e.work_email or "").lower(): e for e in
                         db.query(N).filter(func.lower(N.work_email).in_(want)).all()}

    def employee(self, email: str):
        return self._emp.get(email)

    def on(self, company: str) -> bool:
        if company not in self._on:
            self._on[company] = setting(self.db, company or "")["on"]
        return self._on[company]

    def zone(self, email: str) -> str:
        if email not in self._tz:
            import item_due
            self._tz[email] = item_due.zone_for(self.db, email) or "America/Los_Angeles"
        return self._tz[email]


def _em(req) -> str:
    return (req.employee_email or "").strip().lower()


def _valid_day(iso: str) -> bool:
    try:
        datetime.strptime((iso or "")[:10], "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _target(req, ctx: _Ctx):
    """(mailbox, payload) for a request that belongs on a calendar, else
    (None, None): not approved, the company's switch is off, no Microsoft
    365 account, or dates that cannot be read."""
    if req is None or (req.status or "") != "approved":
        return None, None
    email = (req.employee_email or "").strip().lower()
    emp = ctx.employee(email)
    if emp is None or not ctx.on(emp.company or ""):
        return None, None
    upn = (emp.m365_id or "").strip()
    if not upn or not _valid_day(req.start_date):
        return None, None
    if (req.end_date or "") and not _valid_day(req.end_date):
        return None, None
    return upn, event_payload(req, ctx.zone(email))


def _now_iso(now: datetime) -> str:
    return now.strftime("%Y-%m-%dT%H:%M:%S")


def _write(db: Session, req, row, upn: str, payload: dict, graph, now: datetime, out: dict) -> None:
    """Create the event, or move the one that is there. The row and its
    `txn` are stored BEFORE the create is sent, and Graph treats a second
    create with the same transactionId as the first - so a create that
    reached Outlook but was not recorded here is never made twice."""
    E = models.TimeOffCalendarEvent
    if row is None:
        row = E(request_id=req.id, employee_email=_em(req), upn=upn, txn=uuid.uuid4().hex, state="pending",
                end_date=(req.end_date or req.start_date or "")[:10], updated_at=_now_iso(now))
        db.add(row)
        db.commit()
    if row.event_id and (row.upn or upn) != upn:
        # The person's mailbox changed: take it off the old one first.
        sc._remove_event(graph, row.upn, row.event_id)
        row.event_id, row.txn = "", uuid.uuid4().hex
        db.commit()
    if row.event_id:
        status, data = graph("PATCH", f"/users/{upn}/events/{row.event_id}",
                             {k: v for k, v in payload.items() if k != "transactionId"})
        sc._check(status, data, "update")
        if status == 404:
            # Removed in Outlook since. The days changed, so it goes back.
            row.event_id, row.txn = "", uuid.uuid4().hex
            db.commit()
        else:
            out["updated"] += 1
    if not row.event_id:
        status, data = graph("POST", f"/users/{upn}/events", {**payload, "transactionId": row.txn or req.id})
        sc._check(status, data, "create")
        if status == 404 or not (data or {}).get("id"):
            raise sc.GraphError(f"Graph answered {status} on create: no such mailbox", permanent=True)
        row.event_id = data["id"]
        out["created"] += 1
    row.upn, row.synced_hash, row.last_hash = upn, _hash(payload, upn), ""
    row.end_date = (req.end_date or req.start_date or "")[:10]
    row.state, row.last_error, row.attempts = "ok", "", 0
    row.synced_at = row.updated_at = _now_iso(now)


def _waiting(row, want_hash: str, retry_before: str) -> bool:
    """An event that failed as it is now: tried again after
    ERROR_RETRY_SEC, MAX_ATTEMPTS times, then left until the request changes."""
    return (row.state == "error" and (row.last_hash or "") == want_hash
            and (int(row.attempts or 0) >= sc.MAX_ATTEMPTS or (row.updated_at or "") > retry_before))


def sync_once(db: Session, now: datetime = None, graph=None) -> dict:
    """One tick. Commits after every event, so a failure in the middle
    keeps what was done. `disabled` carries the reason when it is paused."""
    global _disabled_until, _disabled_reason
    now = now or datetime.now(timezone.utc)
    out = {"created": 0, "updated": 0, "removed": 0, "errors": 0, "disabled": ""}
    R, E = models.TimeOffRequest, models.TimeOffCalendarEvent
    floor = (now.date() - timedelta(days=PAST_DAYS)).isoformat()
    tracked = {e.request_id: e for e in db.query(E).filter(E.end_date >= floor).all()}
    reqs = {r.id: r for r in db.query(R).filter(R.status == "approved", R.end_date >= floor).all()}
    missing = [rid for rid in tracked if rid not in reqs]
    if missing:   # tracked, but no longer approved - or cut short to a day before the window
        for r in db.query(R).filter(R.id.in_(missing)).all():
            reqs[r.id] = r
    ctx = _Ctx(db, [_em(r) for r in reqs.values()])
    if not tracked and not any(emp is not None and ctx.on(emp.company or "")
                               for emp in (ctx.employee(_em(r)) for r in reqs.values())):
        return out   # off everywhere and nothing of ours on a calendar: no token, no Graph
    if graph is None:
        if _disabled_until > time.monotonic():
            out["disabled"] = _disabled_reason
            return out
        import graph_mail
        if not graph_mail.graph_configured():
            out["disabled"] = "Microsoft Graph is not configured (AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET)."
            return out
        graph = sc._graph_call
    retry_before = _now_iso(now - timedelta(seconds=sc.ERROR_RETRY_SEC))
    calls = 0
    for rid in sorted(set(reqs) | set(tracked)):
        if calls >= BATCH:
            break
        req, row = reqs.get(rid), tracked.get(rid)
        want = ""
        try:
            upn, payload = _target(req, ctx)
            if upn is None:
                if row is None:
                    continue
                if row.state == "error" and int(row.attempts or 0) >= sc.MAX_ATTEMPTS:
                    # Outlook will not let it go: stop asking. The event, if it
                    # is still there, is the person's to delete.
                    print(f"[timeoff-calendar] gave up removing the event for request {rid}: {row.last_error}")
                    db.delete(row)
                elif _waiting(row, "", retry_before):
                    continue
                else:
                    if row.event_id:
                        calls += 1
                        sc._remove_event(graph, row.upn, row.event_id)   # 404: already gone - fine
                        out["removed"] += 1
                    db.delete(row)
            else:
                want = _hash(payload, upn)
                if row is not None and row.state == "ok" and row.event_id and row.synced_hash == want:
                    continue   # as it should be: nothing sent
                if row is not None and _waiting(row, want, retry_before):
                    continue
                calls += 1
                _write(db, req, row, upn, payload, graph, now, out)
            db.commit()
        except sc.GraphPaused as d:
            # The service, not this request: nothing is lost, the tick stops.
            db.rollback()
            _disabled_until, _disabled_reason = time.monotonic() + d.wait, str(d)
            out["disabled"] = str(d)
            print(f"[timeoff-calendar] paused: {d}")
            break
        except Exception as ex:   # noqa: BLE001 - one bad request must not stop the rest
            db.rollback()
            _note_error(db, rid, ex, want, now)
            out["errors"] += 1
    return out


def _note_error(db: Session, rid: str, ex: Exception, want: str, now: datetime) -> None:
    """Keep why a request's event failed, and how often."""
    try:
        row = db.get(models.TimeOffCalendarEvent, rid)
        if row is None:
            return
        permanent = isinstance(ex, sc.GraphError) and ex.permanent
        row.attempts = sc.MAX_ATTEMPTS if permanent else int(row.attempts or 0) + 1
        row.state, row.last_error, row.last_hash, row.updated_at = "error", str(ex)[:300], want, _now_iso(now)
        db.commit()
    except Exception as e:   # noqa: BLE001
        db.rollback()
        print(f"[timeoff-calendar] could not record an error: {e}")


def status(db: Session) -> dict:
    """For the Settings panel: whether Nexus can write to Outlook right now,
    and why not."""
    import graph_mail
    paused = _disabled_until > time.monotonic()
    configured = graph_mail.graph_configured()
    reason = (_disabled_reason if paused else "" if configured else
              "Microsoft Graph is not configured (AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET).")
    return {"ready": configured and not paused, "reason": reason, "setupDoc": sc.SETUP_DOC}


def _tick() -> dict:
    if job_switch.off(JOB):   # Workflows > Automations switch
        return {}
    db = SessionLocal()
    try:
        return sync_once(db)
    except Exception as e:   # noqa: BLE001 - a bad tick must not kill the loop
        db.rollback()
        print(f"[timeoff-calendar] sync failed: {e}")
        return {}
    finally:
        db.close()


async def timeoff_calendar_loop():
    """Started from main.py's lifespan on the elected leader, beside the
    shift calendar loop. Nothing here touches the event loop."""
    await asyncio.sleep(180)
    while True:
        s = await asyncio.to_thread(_tick)
        if s and (s.get("created") or s.get("updated") or s.get("removed") or s.get("errors")):
            print(f"[timeoff-calendar] {s}")
        await asyncio.sleep(SYNC_SEC)
