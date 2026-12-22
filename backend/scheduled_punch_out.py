"""Schedule Punch Out - a PRIVATE feature (Pranshu, 12/01/2026): Pranshu,
Visesh and Sagar only, nobody else, never a setting or a grant.

The person picks a date and time, writes their End of Day message as usual,
and Nexus holds both: at that time it punches them out (stamped at that time)
and posts the message to their Teams chat. The held message is an ordinary
`time_bod` row with `scheduled_out` set - the same queue teams_post.py
delivers, which skips a held row until this module releases it. A manual
punch out is refused while one is held (cancel it first), so the two never
race. Nothing under Act As.

The clock-out reads exactly like one made by hand in the browser (Neil, 12/01/2026, via Pranshu): source
web, no note, and the location, IP and browser captured when it was scheduled
(checked against the geofence, out-of-fence notice and all), at the scheduled
time. Only the `time_bod` row knew it was held, and that is cleared on release.
"""
import asyncio
import json
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

PEOPLE = frozenset({
    "pranshu.pandey@greensglobal.com",
    "visesh.lodha@greensglobal.com",
    "sagar.shoundik@greensglobal.com",
})
MAX_AHEAD = timedelta(hours=24)
LOOP_EVERY_SEC = 30


def may_use(user: dict) -> bool:
    return not user.get("acting_as") and (user.get("email") or "").lower() in PEOPLE


def _iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def held(db, email: str):
    from models import TimeBod
    return (db.query(TimeBod)
            .filter(TimeBod.employee_email == email, TimeBod.scheduled_out != "",
                    TimeBod.scheduled_out.isnot(None))
            .first())


def status_for(db, user: dict):
    """The /timeclock/status field: None for everyone else (the screen shows
    nothing), else {"at": <UTC time held for, or ''>}."""
    if not may_use(user):
        return None
    row = held(db, user["email"])
    return {"at": row.scheduled_out if row else ""}


def check(db, user: dict, when: str, kind: str) -> str:
    """The UTC time to hold a new End of Day for, or an HTTPException."""
    from models import TimePunch
    from routers import timeclock as tc
    if not may_use(user):
        raise HTTPException(404, "Not Found")
    if kind != "eod":
        raise HTTPException(400, "Only an End of Day message can be scheduled.")
    try:
        t = datetime.fromisoformat(when.strip().replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "Pick a date and time.")
    t = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    now = datetime.now(timezone.utc)
    if t <= now + timedelta(minutes=1):
        raise HTTPException(400, "Pick a time in the future.")
    if t > now + MAX_AHEAD:
        raise HTTPException(400, "Pick a time within the next 24 hours.")
    email = user["email"]
    if held(db, email):
        raise HTTPException(409, "A punch out is already scheduled - cancel it first.")
    last = (db.query(TimePunch)
            .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
            .order_by(TimePunch.at.desc()).first())
    if tc._effective_last_kind(last) in (None, "out"):
        raise HTTPException(409, "Clock in first - there is no shift to punch out of.")
    if (t - tc._parse_iso(last.at)) > timedelta(minutes=tc._MAX_SHIFT_MIN):
        raise HTTPException(400, "That is past the 16-hour limit for one shift - pick an earlier time.")
    return _iso(t)


def meta(body, ip: str, ua: str) -> str:
    """What the clock-out is stamped with: where the person was as they scheduled it."""
    return json.dumps({"lat": (body.lat or "").strip()[:24], "lng": (body.lng or "").strip()[:24],
                       "accuracy_m": max(0, int(body.accuracy_m or 0)),
                       "location_off": bool(body.location_off), "ip": ip, "ua": ua})


def fire(db, row) -> bool:
    """Release one held End of Day whose time has come: punch out (when the
    shift is still open), tell the manager, then deliver the Teams post.
    The claim is a conditional UPDATE in the punch's own transaction, so two
    workers can never punch twice."""
    from models import TimeBod, TimePunch, AgentDevice, NexusEmployee
    from routers import timeclock as tc
    import audit_capture
    email, at = row.employee_email, row.scheduled_out
    m = json.loads(row.scheduled_meta or "{}")
    # The Audit Log and Activity must read this exactly like a clock-out the
    # person made in the browser (Neil, 12/01/2026; Sagar, 12/22/2026: "should
    # not look like a scheduled punch out in the audit log") - never "system"
    # or a background job. So the change capture runs under a request-style
    # context for the person at POST /timeclock/punch, the same actor, source
    # and module an ordinary web punch out carries. Cleared in the finally so
    # the loop's next row is unaffected.
    _ctx, _tok = audit_capture.begin_request("/timeclock/punch", "POST", m.get("ip", ""), email)
    try:
        tc._lock_person(db, email)
        n = (db.query(TimeBod).filter(TimeBod.id == row.id, TimeBod.scheduled_out == at)
             .update({TimeBod.scheduled_out: "", TimeBod.scheduled_meta: ""}, synchronize_session=False))
        if not n:
            db.rollback()
            return False
        last = (db.query(TimePunch)
                .filter(TimePunch.employee_email == email, TimePunch.voided == 0)
                .order_by(TimePunch.at.desc()).first())
        tz = (last.tz_offset_min or 0) if last else 0
        punched = False
        if (last and last.kind != "out" and (last.at or "") < at
                and (tc._parse_iso(at) - tc._parse_iso(last.at)) <= timedelta(minutes=tc._MAX_SHIFT_MIN)):
            lat, lng, acc = m.get("lat", ""), m.get("lng", ""), int(m.get("accuracy_m") or 0)
            geo = (dict(tc._LOCATION_OFF) if m.get("location_off") and not tc._has_coords(lat, lng)
                   else tc._geofence(db, lat, lng, acc, email=email, ip=m.get("ip", "")))
            punch = TimePunch(id=str(uuid.uuid4()), employee_email=email, kind="out", at=at,
                              local_date=tc._local_date(at, tz), tz_offset_min=tz,
                              lat=lat, lng=lng, accuracy_m=acc, note="",
                              ip=m.get("ip", ""), user_agent=m.get("ua", ""), source="web",
                              created_by=email, created_at=tc._now_iso(), **geo)
            db.add(punch)
            punched = True
            if geo["geo_status"] == "out_of_fence":          # the same notice a hand-made clock-out sends
                emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
                if emp and emp.manager_email:
                    tc._notify_out_of_fence(db, emp, punch, geo)
            tc.close_track_session(db, email, "clock_out")
            for d in db.query(AgentDevice).filter(AgentDevice.active_email == email).all():
                d.active_email = ""
                d.active_session_id = ""
        else:
            # Shift already closed (a manager's edit, a stale shift): the message still goes.
            print(f"[scheduled-out] {row.id[:8]}: no open shift at {at}, message only")
        db.refresh(row)
        tc._day_report(db, row, tz)
        db.commit()
        if punched:
            tc._stop_task_timer(db, email, at)
    finally:
        audit_capture.end_request(_tok)
    if row.channel_id and row.html and not row.sent:
        import teams_post
        teams_post.deliver_row(db, row)   # a failure stays queued for teams_post_loop
    return True


def _run_once() -> int:
    from database import SessionLocal
    from models import TimeBod
    db = SessionLocal()
    done = 0
    try:
        rows = (db.query(TimeBod)
                .filter(TimeBod.scheduled_out != "", TimeBod.scheduled_out.isnot(None),
                        TimeBod.scheduled_out <= _iso(datetime.now(timezone.utc)))
                .order_by(TimeBod.scheduled_out.asc()).limit(25).all())
        for row in rows:
            try:
                done += 1 if fire(db, row) else 0
            except Exception as e:  # noqa: BLE001 - one bad row never stops the rest
                db.rollback()
                print(f"[scheduled-out] {row.id[:8]} failed: {e}")
    finally:
        db.close()
    return done


async def scheduled_out_loop():
    """Started with the leader's background jobs (main.py); the work rides
    to_thread - never the event loop."""
    while True:
        try:
            n = await asyncio.to_thread(_run_once)
            if n:
                print(f"[scheduled-out] released {n}")
        except Exception as e:  # noqa: BLE001
            print(f"[scheduled-out] pass failed: {e}")
        await asyncio.sleep(LOOP_EVERY_SEC)
