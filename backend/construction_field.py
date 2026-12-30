"""Construction in the field (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 3 "Field and
Closeout"). The daily log that drafts itself, its delay lines, the morning
reminder for a missing log, and the facts the photo timeline and the weekly
report read. AI is OFF (ai_switch): nothing here calls a model - the log is
drafted from rows Nexus already holds, and the person adds what was unusual
(dictation is the browser's own speech recognition).

THE SELF-DRAFTING LOG. When someone opens today's log on a job, `prefill`
gathers, for that jobsite day (the jobsite's own zone, construction_company):

  weather   the jobsite's forecast for the day (construction_weather.site_weather,
            Open-Meteo through the widget's cache) - the day's sky, high, low and
            chance of rain, plus the reading at the moment the log was drafted
            (the "observed" temperature). Stored with weather_source 'forecast'
            until the person types over it ('typed').
  crew      Time Clock punches stamped with the jobsite that day
            (time_punches.jobsite, construction_labor.hours): how many people and
            how many hours. HOURS ONLY, never pay; the names and each person's
            hours only for a job reviewer (a crew member sees the totals).
  photos    the job's photos taken that day (the same privacy as the logs).
  punch     punch items marked Done and Verified that day.
  forms     form entries filed to the job that day (title, who, when - never
            the answers, which stay behind the Forms reach rule).
  delays    a suggested weather delay line when a Weather Call delayed, shortened
            or cancelled shifts at the jobsite that day (weather_call.py).

Everything is editable; the log keeps `prefill` as the record of where each
number came from.

DELAY LINES. A log's `delays` is [{cause, hours, note}] - one line per delay,
causes from DELAY_CAUSES. A delay line puts the Delay tag on the log (and a
weather cause the Weather tag), so the dashboard counts it; the weekly
report adds the hours by cause (`delay_summary`).

THE MORNING REMINDER. Once a day per job, from 7 AM jobsite time, when the
day before was worked on the job (a published placement at the jobsite that
a Weather Call did not cancel, or a punch stamped with it) and nobody filed a
log for it: ONE bell to the job's superintendent (else its managers), updated
in place day to day (construction_notify.bell, family "log_missing"). A day a
Weather Call cancelled at the jobsite is never asked for. `reminder_tick`
runs in `field_loop` (main.py lifespan, leader only, in a thread). The bell
opens Daily Logs on the job and starts THAT day's log (`missing_link`), and it
is settled by its job and the day in that link (`missing_day`,
`close_reminder`, 12/29/2026) - never by reading its words. Nobody who left
is asked (`reminder_recipients`).

PERMITS RUNNING OUT (Neil, 12/27/2026). `permit_tick`: a live job's managers
get a bell 30 days and 7 days before a permit on the job expires and the day
it does, in the jobsite's morning - one bell per manager, job and day the
permits run out, naming how many ("6 permits expire 02/02/2027 on GS
Temecula Renovation"), rewritten in place at each step and settled once none
of them is left to renew (`settle_permits`).
"""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy.orm import Session

import construction_company
import models

DELAY_CAUSES = ("weather", "inspection", "material", "labor", "owner", "design", "equipment", "other")
DELAY_LABEL = {"weather": "Weather", "inspection": "Inspection", "material": "Material", "labor": "Labor",
               "owner": "Owner or Client", "design": "Design or RFI", "equipment": "Equipment", "other": "Other"}
MAX_DELAYS = 12
REMIND_FROM_HOUR = 7          # jobsite-local: the morning bell waits for the day to start
TICK_SEC = 15 * 60
_MARKS_KEY = "construction_log_reminders"
PERMIT_STEPS = (30, 7, 0)     # days before a permit expires that ring
PERMIT_LAPSED = 7             # one lapsed longer than this never rings


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _zone(db: Session, p) -> ZoneInfo:
    return ZoneInfo(construction_company.zone_of(db, p))


def local_day_of(iso: str, tz: ZoneInfo) -> str:
    """'' or the jobsite-local YYYY-MM-DD of an ISO timestamp."""
    s = str(iso or "").strip()
    if "T" not in s:
        return s[:10]      # a plain day is that day on any clock (12/30/2026: midnight UTC read as the day before)
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return s[:10]
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(tz).date().isoformat()


def taken_at(raw: str, day: str, tz: ZoneInfo) -> str:
    """When a photo was taken, as it is kept (12/30/2026): a UTC moment, or a
    plain day when only the day is known. `raw` is what the file says - its
    clock time with no zone is the jobsite's (`tz`), whatever computer it was
    uploaded from. `day` is the Photo Date a person gave: it wins, and the
    file's own time is kept when it is of that day."""
    s = str(raw or "").strip()
    if "T" in s:
        try:
            d = datetime.fromisoformat(s.replace("Z", "+00:00"))
            s = (d if d.tzinfo else d.replace(tzinfo=tz)).astimezone(timezone.utc).isoformat()
        except (ValueError, OverflowError):
            s = ""
    elif not is_day(s):
        s = ""
    return day if day and local_day_of(s, tz) != day else s


def is_day(v) -> bool:
    """A real calendar day, YYYY-MM-DD (12/27/2026): "2026-13-45" has the
    shape of one, was saved, and then broke every reader of the row."""
    s = str(v or "")
    try:
        return len(s) == 10 and date.fromisoformat(s).isoformat() == s
    except ValueError:
        return False


def hours_words(hours) -> str:
    """Hours a person reads: '7h 30m', never 7.5 (Neil, 11/04/2026) - the
    Time Sheet's own words."""
    from timesheet_review import _hm
    return _hm(float(hours or 0) * 60)


def _us(day: str) -> str:
    try:
        return date.fromisoformat(str(day or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return str(day or "")


# ── Delay lines ──────────────────────────────────────────────────────────────

def clean_delays(value) -> list:
    """The delay lines a client sent, cleaned; raises ValueError with a
    sentence for the 422."""
    if value in (None, ""):
        return []
    if not isinstance(value, list):
        raise ValueError("Delays must be a list.")
    if len(value) > MAX_DELAYS:
        raise ValueError(f"A daily log holds at most {MAX_DELAYS} delay lines.")
    out = []
    for d in value:
        if not isinstance(d, dict):
            raise ValueError("Each delay line needs a cause and the hours lost.")
        cause = str(d.get("cause") or "").strip().lower()
        if cause not in DELAY_CAUSES:
            raise ValueError("Pick what caused the delay.")
        try:
            hours = round(float(d.get("hours") or 0), 2)
        except (TypeError, ValueError):
            raise ValueError("Hours lost must be a number.")
        if hours < 0 or hours > 24:
            raise ValueError("Hours lost must be between 0 and 24.")
        out.append({"cause": cause, "hours": hours, "note": str(d.get("note") or "").strip()[:300]})
    return out


def tags_with_delays(tags: list, delays: list) -> list:
    """A delay line flags the day: Delay, and Weather for a weather cause."""
    got = list(tags or [])
    if delays and "delay" not in got:
        got.append("delay")
    if any(d.get("cause") == "weather" for d in delays or []) and "weather" not in got:
        got.append("weather")
    return got


def delay_summary(logs) -> dict:
    """{total, byCause: {cause: hours}, weather, lines: [{date, cause, hours, note}]}
    over the delay lines of these logs - the weekly report's weather-delay
    summary, from what the crew wrote, never a guess."""
    by, lines = {}, []
    for lg in logs:
        for d in (getattr(lg, "delays", None) or []):
            if not isinstance(d, dict):
                continue
            c = d.get("cause") or "other"
            h = float(d.get("hours") or 0)
            by[c] = round(by.get(c, 0) + h, 2)
            lines.append({"date": lg.log_date, "cause": c, "hours": h, "note": d.get("note") or ""})
    return {"total": round(sum(by.values()), 2), "byCause": by, "weather": by.get("weather", 0.0),
            "lines": sorted(lines, key=lambda x: x["date"])}


# ── Subs on site (Round Two, 11/05/2026) ─────────────────────────────────────
# A log's `subs` is [{name, headcount, hours}] - one line per subcontractor on
# site that day. Free text for the name until the job's subs are Intacct
# vendors (plan item 7); the weekly report sums them beside the crew.
MAX_SUBS = 12


def clean_subs(value) -> list:
    if value in (None, ""):
        return []
    if not isinstance(value, list):
        raise ValueError("Subs on site must be a list.")
    if len(value) > MAX_SUBS:
        raise ValueError(f"A daily log holds at most {MAX_SUBS} subcontractor lines.")
    out = []
    for s in value:
        if not isinstance(s, dict) or not str(s.get("name") or "").strip():
            raise ValueError("Each subcontractor line needs the sub's name.")
        try:
            headcount = int(s.get("headcount") or 0)
            hours = round(float(s.get("hours") or 0), 2)
        except (TypeError, ValueError):
            raise ValueError("A sub's headcount and hours must be numbers.")
        if not (0 <= headcount <= 500) or not (0 <= hours <= 24 * 500):
            raise ValueError("A sub's headcount is 0 to 500 and its hours 0 to 12,000.")
        out.append({"name": str(s["name"]).strip()[:120], "headcount": headcount, "hours": hours})
    return out


def sub_summary(logs) -> dict:
    """{crewDays, hours, byName: {name: hours}} over these logs' sub lines."""
    days, hours, by = 0, 0.0, {}
    for lg in logs:
        for s in (getattr(lg, "subs", None) or []):
            if not isinstance(s, dict):
                continue
            days += int(s.get("headcount") or 0)
            h = float(s.get("hours") or 0)
            hours += h
            by[s.get("name") or "?"] = round(by.get(s.get("name") or "?", 0) + h, 2)
    return {"crewDays": days, "hours": round(hours, 2), "byName": by}


# ── The self-drafting log ────────────────────────────────────────────────────

def _weather_text(o: dict) -> str:
    from construction_weather import sky_words
    bits = [sky_words(o.get("code"))]
    unit = o.get("tempUnit") or "°F"
    if o.get("high") is not None and o.get("low") is not None:
        bits.append(f"high {round(o['high'])}{unit} / low {round(o['low'])}{unit}")
    if o.get("past"):
        # A day that is over has what fell, not a chance of it.
        if (o.get("inches") or 0) >= 0.01:
            bits.append(f"{o['inches']:.2f} in of rain")
    elif (o.get("chance") or 0) >= 10:      # a 1% chance is no news on a jobsite
        bits.append(f"{int(o['chance'])}% chance of rain")
    if (o.get("windMax") or 0) >= 15:
        bits.append(f"wind to {round(o['windMax'])} {o.get('windUnit') or 'mph'}")
    return ", ".join(b for b in bits if b and b != "-")


def weather_for(db: Session, p, day: str) -> dict | None:
    """The jobsite's weather for `day`: {text, code, high, low, chance,
    temperatureF, observedAt, source}. None when the site has no map point or
    nothing reaches the day. Never raises.

    Today and the days ahead come from the forecast. A day that is over -
    yesterday's log, the one the morning bell asks for - reads what the day
    actually was (construction_weather.past_outlook, 12/29/2026): the
    forecast starts today, so that log used to draft no weather at all."""
    import construction_weather
    if not construction_weather.has_point(p):
        return None
    today = construction_company.local_today(db, p).isoformat()
    fc = {}
    try:
        from weather_watch import DEFAULTS
        if day < today:
            o = construction_weather.past_outlook(p, day, DEFAULTS)
        else:
            from routers.weather import forecast_for
            fc = forecast_for(p.latitude, p.longitude, "imperial")
            o = construction_weather.day_outlook(fc, day, DEFAULTS)
    except Exception as e:   # noqa: BLE001 - weather that cannot be read leaves the box empty
        print(f"[construction-field] weather {p.id}: {e}")
        return None
    if not o:
        return None
    cur = (fc.get("current") or {}) if isinstance(fc, dict) else {}
    observed = None
    if day == today and cur.get("temp") is not None:
        observed = cur.get("temp")
    return {"text": _weather_text(o), "code": o.get("code"), "high": o.get("high"), "low": o.get("low"),
            "chance": o.get("chance"), "flag": o.get("flag") or "",
            "temperatureF": round(observed if observed is not None else (o.get("high") or 0)),
            "observedAt": _now() if observed is not None else "", "source": "forecast"}


def crew_for(db: Session, p, day: str, *, full: bool) -> dict:
    """Crew and hours from the day's punches at the jobsite. `full` (a job
    reviewer) adds each person's hours; otherwise totals only."""
    import construction_labor
    T = models.TimePunch
    key = construction_labor.key_for(p.id)
    worked = construction_labor.hours(db, p, date_from=day, date_to=day)
    hours_by = dict(worked.get("byPerson") or {})
    on_clock = {(em or "").lower() for (em,) in db.query(T.employee_email).filter(
        T.jobsite == key, T.local_date == day, T.kind == "in", (T.voided == 0) | (T.voided.is_(None))).distinct().all()}
    people = sorted(set(hours_by) | {e for e in on_clock if e})
    out = {"count": len(people), "hours": round(sum(hours_by.values()), 2)}
    if full:
        names = construction_company.people_names(db, people)
        out["people"] = [{"email": e, "name": names.get(e, ""), "hours": hours_by.get(e, 0)} for e in people]
    return out


def _visible_log_ids(db: Session, user: dict, p) -> set:
    from routers.construction import _may_review, _me
    L = models.ConstructionDailyLog
    me, reviewer = _me(user), _may_review(db, user, p)
    return {lg.id for lg in db.query(L).filter(L.project_id == p.id, L.deleted_at == "").all()
            if lg.status != "draft" or reviewer or (lg.author_email or "").lower() == me}


def visible_photos(db: Session, user: dict, p, kinds=("photo",), ok: set | None = None) -> list:
    """The job's media the caller may see: a submitted log's to everyone on
    the job, a draft's only to its author (and reviewers) - the logs' privacy -
    and every job photo (no log). Removed ones never. `ok` is the caller's
    visible log ids when the caller already worked them out
    (`_visible_log_ids`) - a screen that needs the photos twice reads the
    logs once."""
    M = models.ConstructionMedia
    ok = _visible_log_ids(db, user, p) if ok is None else ok
    rows = db.query(M).filter(M.project_id == p.id, M.deleted_at == "", M.kind.in_(list(kinds))).all()
    return [m for m in rows if not (m.daily_log_id or "") or m.daily_log_id in ok]


def newest_photos(db: Session, user: dict, p, limit: int = 60) -> list:
    """The job's newest photos for the Field tab, newest first: the daily
    logs' (by the logs' privacy) AND the job photos that belong to no log
    (12/29/2026 - a photo added from the Photos tab or a punch item's Done
    photo never showed there). Two statements."""
    L = models.ConstructionDailyLog
    from routers.construction import _may_review, _me
    me, reviewer = _me(user), _may_review(db, user, p)
    logs = {lg.id: lg for lg in db.query(L).filter(L.project_id == p.id, L.deleted_at == "").all()}
    ok = {i for i, lg in logs.items() if lg.status != "draft" or reviewer or (lg.author_email or "").lower() == me}
    rows = sorted(visible_photos(db, user, p, ok=ok), key=_taken, reverse=True)[:max(1, min(int(limit or 60), 200))]
    return [{"id": m.id, "url": m.url or "", "thumbnailUrl": m.thumbnail_url or m.url or "",
             "takenAt": _taken(m), "logId": m.daily_log_id or "",
             "logDate": (logs[m.daily_log_id].log_date if m.daily_log_id in logs else ""),
             "caption": m.caption or m.description or ""} for m in rows]


def _taken(m) -> str:
    return m.taken_at or m.uploaded_at or ""


def photos_on(db: Session, user: dict, p, day: str) -> list:
    tz = _zone(db, p)
    out = [m for m in visible_photos(db, user, p) if local_day_of(_taken(m), tz) == day]
    out.sort(key=_taken)
    return out


def punch_on(db: Session, p, day: str) -> dict:
    """Punch items marked Done and Verified on `day` (jobsite-local)."""
    import construction_tasks
    tp = construction_tasks.task_project(db, p)
    if tp is None:
        return {"done": [], "verified": []}
    sec = construction_tasks.punch_section(db, tp, create=False)
    ver = construction_tasks.verified_status(db, tp, create=False)
    if sec is None:
        return {"done": [], "verified": []}
    tz = _zone(db, p)
    T, PM = models.Task, models.ConstructionPunchMeta
    rows = db.query(T).filter(T.project_id == tp.id, T.section_id == sec.id, T.completed.is_(True)).all()
    meta = {m.task_id: m for m in db.query(PM).filter(PM.task_id.in_([t.id for t in rows] or [""])).all()}
    done, verified = [], []
    for t in rows:
        m = meta.get(t.id)
        when_done = (m.done_at if m and m.done_at else "") or t.completed_at or ""
        if local_day_of(when_done, tz) == day:
            done.append({"id": t.id, "title": t.title or "", "location": (m.location_text if m else "") or ""})
        if ver is not None and t.status == ver.id and m and m.verified_at and local_day_of(m.verified_at, tz) == day:
            verified.append({"id": t.id, "title": t.title or "", "location": m.location_text or ""})
    return {"done": done, "verified": verified}


def forms_on(db: Session, p, day: str, user: dict) -> list:
    """The form entries filed to the job that day that the reader may see
    (form_audience.viewer_reach - the ONE Forms reach rule, review M5)."""
    import form_audience
    tz = _zone(db, p)
    E = models.DocFormEntry
    reach = form_audience.viewer_reach(db, user)
    rows = db.query(E).filter(E.linked_project_id == p.id, E.deleted_at == "").all()
    rows = [e for e in rows if local_day_of(e.submitted_at, tz) == day and reach(e)]
    names = construction_company.people_names(db, [e.submitted_by for e in rows])
    return [{"id": e.id, "title": e.title or "Form", "submittedBy": (e.submitted_by or "").lower(),
             "submittedByName": names.get((e.submitted_by or "").lower(), ""), "submittedAt": e.submitted_at or "",
             "status": e.status or "submitted"} for e in sorted(rows, key=lambda e: e.submitted_at or "")]


def _hhmm_minutes(v: str):
    try:
        return int(v[:2]) * 60 + int(v[3:5])
    except (TypeError, ValueError, IndexError):
        return None


def weather_call_delay(db: Session, p, day: str) -> dict | None:
    """A suggested delay line when a Weather Call moved the jobsite's shifts
    that day: the most hours any one placement lost (a crew's day, not the
    sum of everyone's)."""
    import construction_labor
    S = models.ScheduledShift
    rows = (db.query(S).filter(S.jobsite == construction_labor.key_for(p.id), S.work_date == day,
                               S.published == 1, S.pending_delete == 0).all())
    lost, kinds = 0.0, set()
    for r in rows:
        st = (r.weather_status or "")
        if st not in ("cancelled", "delayed", "shortened"):
            continue
        kinds.add(st)
        s0, e0 = _hhmm_minutes(r.original_start_hhmm or r.start_hhmm or ""), _hhmm_minutes(r.original_end_hhmm or r.end_hhmm or "")
        s1, e1 = _hhmm_minutes(r.start_hhmm or ""), _hhmm_minutes(r.end_hhmm or "")
        if None in (s0, e0):
            continue
        planned = (e0 - s0) % 1440 or 1440
        if st == "cancelled":
            gone = planned
        elif None in (s1, e1):
            gone = 0
        else:
            gone = max(0, planned - ((e1 - s1) % 1440 or 1440))
        lost = max(lost, gone / 60.0)
    if not kinds:
        return None
    words = {"cancelled": "cancelled", "delayed": "delayed", "shortened": "ended early"}
    return {"cause": "weather", "hours": round(lost, 2),
            "note": "Weather Call: shifts " + " and ".join(words[k] for k in sorted(kinds)) + "."}


def prefill(db: Session, user: dict, p, day: str) -> dict:
    """Everything the daily log drafts itself from (see the module docstring)."""
    from routers.construction import _may_review
    full = _may_review(db, user, p)
    photos = photos_on(db, user, p, day)
    names = construction_company.people_names(db, [m.uploaded_by for m in photos])
    suggested = weather_call_delay(db, p, day)
    return {
        "date": day,
        "weather": weather_for(db, p, day),
        "crew": crew_for(db, p, day, full=full),
        "photos": [{"id": m.id, "url": m.url or "", "thumbnailUrl": m.thumbnail_url or m.url or "",
                    "takenAt": _taken(m), "uploadedBy": (m.uploaded_by or "").lower(),
                    "uploadedByName": names.get((m.uploaded_by or "").lower(), ""),
                    "logId": m.daily_log_id or "", "caption": m.caption or m.description or "",
                    "tags": list(m.tags or []), "location": m.location_text or ""} for m in photos],
        "punch": punch_on(db, p, day),
        "forms": forms_on(db, p, day, user),
        "suggestedDelays": [suggested] if suggested else [],
        "delayCauses": [{"key": k, "label": DELAY_LABEL[k]} for k in DELAY_CAUSES],
    }


def apply_prefill(l, pre: dict) -> None:
    """Fill an EMPTY new log's conditions from the prefill (never over what
    the person sent) and keep the record of where they came from."""
    w = pre.get("weather") or {}
    if not (l.weather or "").strip() and w.get("text"):
        l.weather = w["text"][:200]
        l.weather_source = "forecast"
        if not l.temperature_f and w.get("temperatureF") is not None:
            l.temperature_f = float(w["temperatureF"] or 0)
    crew = pre.get("crew") or {}
    if not l.crew_size and crew.get("count"):
        l.crew_size = int(crew["count"])
    if not l.hours_worked and crew.get("hours"):
        l.hours_worked = float(crew["hours"])
    if not (l.delays or []) and pre.get("suggestedDelays"):
        l.delays = list(pre["suggestedDelays"])
        l.tags = tags_with_delays(list(l.tags or []), l.delays)
    l.prefill = {
        "at": _now(),
        "weather": ({k: w.get(k) for k in ("text", "high", "low", "chance", "temperatureF", "observedAt", "source")}
                    if w else None),
        "crew": {"count": crew.get("count", 0), "hours": crew.get("hours", 0)},
        "photos": [x["id"] for x in pre.get("photos") or []],
        "punchDone": [x["id"] for x in (pre.get("punch") or {}).get("done") or []],
        "punchVerified": [x["id"] for x in (pre.get("punch") or {}).get("verified") or []],
        "forms": [x["id"] for x in pre.get("forms") or []],
    }


# ── The morning reminder ─────────────────────────────────────────────────────

def worked_day(db: Session, p, day: str) -> bool:
    """Was `day` a working day on the job? A published placement at the
    jobsite that a Weather Call did not cancel, or a punch stamped with it.
    A day every placement of which was weather-cancelled is not (and its
    punches alone do not make it one - the crew was sent home)."""
    import construction_labor
    S, T = models.ScheduledShift, models.TimePunch
    key = construction_labor.key_for(p.id)
    rows = (db.query(S.weather_status).filter(S.jobsite == key, S.work_date == day, S.published == 1,
                                              S.pending_delete == 0).all())
    if rows and all((r[0] or "") == "cancelled" for r in rows):
        return False
    if any((r[0] or "") != "cancelled" for r in rows):
        return True
    return db.query(T.id).filter(T.jobsite == key, T.local_date == day, T.kind == "in",
                                 (T.voided == 0) | (T.voided.is_(None))).first() is not None


def has_log(db: Session, p, day: str) -> bool:
    L = models.ConstructionDailyLog
    return db.query(L.id).filter(L.project_id == p.id, L.log_date == day, L.deleted_at == "",
                                 L.status != "draft").first() is not None


def reminder_recipients(db: Session, p) -> list:
    """Who is asked for the job's log: its superintendent, else its managers,
    else whoever reviews it - and never someone who left (12/29/2026: a
    superintendent who had gone was still the only one asked)."""
    from construction_notify import here, reviewers
    sup = here(db, [getattr(p, "superintendent_email", "") or ""])
    if sup:
        return sup
    return sorted(here(db, p.manager_emails)) or reviewers(db, p)


def _marks(db: Session) -> dict:
    import json
    row = db.get(models.NexusSetting, _MARKS_KEY)
    try:
        return json.loads(row.value) if row and row.value else {}
    except ValueError:
        return {}


MARKS_KEEP_DAYS = 120


def _prune_marks(marks: dict, today: date | None = None) -> None:
    """Drop the marks whose day is long past (12/29/2026): every mark's value
    is the day it was about, and the one row held every permit, inspection and
    paper that ever rang. In place."""
    keep = ((today or datetime.now(timezone.utc).date()) - timedelta(days=MARKS_KEEP_DAYS)).isoformat()
    for k in [k for k, v in marks.items() if is_day(v) and v < keep]:
        del marks[k]


def _save_marks(db: Session, marks: dict) -> None:
    import json
    _prune_marks(marks)
    row = db.get(models.NexusSetting, _MARKS_KEY)
    if row is None:
        db.add(models.NexusSetting(key=_MARKS_KEY, value=json.dumps(marks)))
    else:
        row.value = json.dumps(marks)


def remind_one(db: Session, p, now: datetime | None = None, marks: dict | None = None) -> bool:
    """Ask for yesterday's log on one job when it is missing. True when a
    bell went out. Once per job and day (marks)."""
    import construction_notify
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    local = now.astimezone(_zone(db, p))
    if local.hour < REMIND_FROM_HOUR:
        return False
    today = local.date()
    yday = (today - timedelta(days=1)).isoformat()
    marks = marks if marks is not None else _marks(db)
    if marks.get(p.id) == yday:
        return False
    if (p.status or "active") != "active" or p.archived or (p.deleted_at or ""):
        return False
    if not worked_day(db, p, yday) or has_log(db, p, yday):
        return False
    to = reminder_recipients(db, p)
    for em in to:
        construction_notify.bell(
            db, kind="log_missing", family=("log_missing",), recipient=em, ref_id=f"log-missing:{p.id}",
            title="Daily Log Missing",
            body=f"No daily log was filed for {p.name} on {_us(yday)}. Open it to file that day's log.",
            # The bell opens Daily Logs on the job and starts THAT day's log
            # (12/29/2026): it used to ask for a day nobody could file.
            label="File the Log", sub=missing_link(p.id, yday),
            company=getattr(p, "company_id", "") or "")
    marks[p.id] = yday
    return bool(to)


def owed_logs(db: Session, me: str, now: datetime | None = None) -> list:
    """[(job, day)] - the daily logs `me` is the one asked for right now:
    the morning reminder's own rule (Neil, 12/04/2026, construction plan
    Round Two - Tasks: "yesterday's daily log in My Work"). The same job,
    the same day, the same people (reminder_recipients), from the same hour
    of the jobsite's morning, and gone the moment a log is filed - never a
    second rule. My Work reads it (my_work_sources._daily_log)."""
    me = (me or "").strip().lower()
    if not me:
        return []
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    P = models.ConstructionProject
    out = []
    for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all():
        if p.archived:
            continue
        sup = (getattr(p, "superintendent_email", "") or "").strip().lower()
        if sup and sup != me:
            continue     # cheap: a named superintendent is the only one asked
        local = now.astimezone(_zone(db, p))
        if local.hour < REMIND_FROM_HOUR:
            continue
        yday = (local.date() - timedelta(days=1)).isoformat()
        if me not in reminder_recipients(db, p):
            continue
        if worked_day(db, p, yday) and not has_log(db, p, yday):
            out.append((p, yday))
    return out


def missing_link(job_id: str, day: str) -> str:
    """Where a missing-log bell opens: Daily Logs on the job, starting the
    log for `day` (the screens' `activity:<job>:<YYYY-MM-DD>` address)."""
    return f"activity:{job_id}:{day}"


def missing_day(row) -> str:
    """The day a missing-log bell asks for, YYYY-MM-DD, or ''. Read from the
    bell's own link (12/29/2026) - never from its wording, which a change of
    copy would have broken without a sound. A bell rung before the link
    carried the day still has it only in its words: the last date they name."""
    import json
    import re
    try:
        sub = str((json.loads(row.action or "") or {}).get("sub") or "")
    except (TypeError, ValueError, AttributeError):
        sub = ""
    day = sub.rsplit(":", 1)[-1] if sub.count(":") >= 2 else ""
    if is_day(day):
        return day
    on = re.search(r"\bon (\d{2})/(\d{2})/(\d{4})\b(?!.*\bon \d{2}/\d{2}/\d{4}\b)", row.body or "")
    day = f"{on.group(3)}-{on.group(1)}-{on.group(2)}" if on else ""
    return day if is_day(day) else ""


def close_reminder(db: Session, p, day: str) -> int:
    """A log filed for the day a missing-log bell asked about: that bell is
    settled (bell_settle.close - into its reader's Closed list), found by its
    job and its day. A bell asking for another day stays."""
    import bell_settle
    R = models.NexusNotification
    n = 0
    for row in (db.query(R).filter(R.ref_id == f"log-missing:{p.id}", R.type == "construction_log_missing",
                                   (R.actioned.is_(False)) | (R.actioned.is_(None))).all()):
        if missing_day(row) == day:
            row.title = "Daily Log Filed"
            row.body = f"The daily log for {p.name} on {_us(day)} was filed."
            bell_settle.close(row)
            n += 1
    return n


def reminder_tick(db: Session, now: datetime | None = None) -> int:
    P = models.ConstructionProject
    marks = _marks(db)
    n = 0
    for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all():
        # One commit per job (review L9): a job that fails never takes another
        # job's bell or mark with it.
        try:
            if remind_one(db, p, now=now, marks=marks):
                n += 1
            _save_marks(db, marks)
            db.commit()
        except Exception as e:   # noqa: BLE001 - one job never stops the rest
            db.rollback()
            marks = _marks(db)
            print(f"[construction-field] reminder {p.id}: {e}")
    return n


def _inspection_words(p, r, days: int) -> tuple:
    """(title, body) for an inspection `days` away on the jobsite's clock."""
    what = f"{r.title or 'Inspection'}{' with ' + r.ahj if r.ahj else ''}"
    if days >= 1:
        return "Inspection Tomorrow", f"{what} on {p.name} is scheduled for {_us(r.due_on)}."
    if days == 0:
        return "Inspection Today", f"{what} on {p.name} is scheduled for today, {_us(r.due_on)}."
    return "Inspection Result Needed", f"{what} on {p.name} was scheduled for {_us(r.due_on)}. Record how it went."


def inspection_tick(db: Session, now: datetime | None = None) -> int:
    """An inspection with no result yet (Round Two, 11/05/2026): one bell to
    the superintendent, else the managers, the morning before it is due and
    again the morning of the day - once per record, due date and step (the
    loop's marks, insp:<record id> and insp:<record id>:day). The one bell
    says what is true that day (12/29/2026): it read "Inspection Tomorrow"
    on the day itself and for as long as no result was typed - once the day
    has gone it reads "Inspection Result Needed", where its reader left it.
    One record that cannot be read never stops the others' bells."""
    import construction_notify
    R, P, N = models.ConstructionCloseoutRecord, models.ConstructionProject, models.NexusNotification
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    jobs = {p.id: p for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all()}
    recs = (db.query(R).filter(R.project_id.in_(list(jobs) or [""]), R.deleted_at == "", R.kind == "inspection",
                               R.result.in_(("", "pending")), R.due_on != "").all()) if jobs else []
    recs = [(r.id, r.project_id) for r in recs]
    marks = _marks(db)
    stale = None          # {ref: [open bells still worded for a day that has gone]}, read when first needed
    n = 0
    for rid, pid in recs:
        try:
            r, p = db.get(R, rid), db.get(P, pid)
            if r is None or p is None or not is_day(r.due_on):
                continue
            local = now.astimezone(_zone(db, p))
            if local.hour < REMIND_FROM_HOUR:
                continue
            days = (date.fromisoformat(r.due_on) - local.date()).days
            if days < 0:
                if stale is None:
                    stale = {}
                    for b in (db.query(N).filter(N.type == "construction_inspection_due",
                                                 N.title.in_(("Inspection Tomorrow", "Inspection Today")),
                                                 (N.actioned.is_(False)) | (N.actioned.is_(None))).all()):
                        stale.setdefault(b.ref_id or "", []).append(b)
                rows = stale.pop(f"inspection:{r.id}", [])
                if rows:
                    title, body = _inspection_words(p, r, days)
                    for b in rows:
                        b.title, b.body = title, body[:500]
                    db.commit()
                continue
            if days > 1:
                continue
            key = f"insp:{r.id}" if days == 1 else f"insp:{r.id}:day"
            if marks.get(key) == r.due_on:
                continue
            title, body = _inspection_words(p, r, days)
            for em in reminder_recipients(db, p):
                construction_notify.bell(
                    db, kind="inspection_due", family=("inspection_due", "inspection_failed"), recipient=em,
                    ref_id=f"inspection:{r.id}", title=title, body=body,
                    label="Open Permits", sub=f"project:{p.id}:permits",
                    company=getattr(p, "company_id", "") or "")
            marks[key] = r.due_on
            _save_marks(db, marks)
            db.commit()
            n += 1
        except Exception as e:   # noqa: BLE001 - one record never stops the rest
            db.rollback()
            marks = _marks(db)
            stale = None
            print(f"[construction-field] inspection {rid}: {type(e).__name__}: {e}")
    return n


# ── Permits running out (Neil, 12/27/2026) ───────────────────────────────────

PERMIT_REF = "permits"


def permit_ref(job_id: str, day: str) -> str:
    """The bell's record: the job and the day its permits run out."""
    return f"{PERMIT_REF}:{job_id}:{day}"


def permits_due(db: Session, job_ids) -> dict:
    """{(job id, day): [permit, ...]} - the permits that run out on a day and
    still need renewing: not finaled (`passed`), not removed. One read."""
    R = models.ConstructionCloseoutRecord
    ids = sorted({j for j in job_ids if j})
    out: dict = {}
    if not ids:
        return out
    for r in (db.query(R).filter(R.project_id.in_(ids), R.deleted_at == "", R.kind == "permit", R.end_on != "",
                                 (R.result != "passed") | (R.result.is_(None))).order_by(R.number, R.created_at).all()):
        if is_day(r.end_on):
            out.setdefault((r.project_id, r.end_on), []).append(r)
    return out


def _live_job(p) -> bool:
    return p is not None and not (p.deleted_at or "") and not p.archived and (p.status or "active") == "active"


def _permit_words(p, rows: list, day: str, days: int) -> tuple:
    """(title, body) for the permits of one job that run out on one day."""
    n = len(rows)
    one = n == 1
    if days < 0:
        title, verb = ("Permit Expired" if one else "Permits Expired"), "expired"
    elif days == 0:
        title, verb = ("Permit Expires Today" if one else "Permits Expire Today"), ("expires" if one else "expire")
    else:
        title, verb = ("Permit Expiring" if one else "Permits Expiring"), ("expires" if one else "expire")
    names = [(r.number or r.title or "").strip() for r in rows]
    names = [x for x in names if x]
    listed = ", ".join(names[:3]) + (f" and {len(names) - 3} more" if len(names) > 3 else "")
    return title, (f"{n} permit{'' if one else 's'} {verb} {_us(day)} on {p.name}{': ' + listed if listed else ''}. "
                   f"Renew {'it' if one else 'them'}, or mark {'it' if one else 'them'} finaled.")


def permit_tick(db: Session, now: datetime | None = None) -> int:
    """The 30 day, 7 day and last day bells. A step a down server slept
    through rings the next morning; a permit added late rings for the step it
    is already inside. Once per permit, day and step (the loop's marks).
    Returns how many job days rang."""
    import construction_notify
    P = models.ConstructionProject
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    jobs = {p.id: p for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all() if _live_job(p)}
    marks = _marks(db)
    n = 0
    for (jid, day), rows in sorted(permits_due(db, list(jobs)).items()):
        p = jobs[jid]
        local = now.astimezone(_zone(db, p))
        days = (date.fromisoformat(day) - local.date()).days
        if local.hour < REMIND_FROM_HOUR or days > PERMIT_STEPS[0] or days < -PERMIT_LAPSED:
            continue
        step = min(s for s in PERMIT_STEPS if days <= s)
        keys = [f"permit:{r.id}:{day}:{step}" for r in rows]
        if all(marks.get(k) for k in keys):
            continue
        title, body = _permit_words(p, rows, day, days)
        for em in construction_notify.reviewers(db, p):
            construction_notify.bell(
                db, kind="permit_expiring", family=("permit_expiring",), recipient=em, ref_id=permit_ref(jid, day),
                title=title, body=body, label="Open Permits", sub=f"project:{jid}:permits",
                company=getattr(p, "company_id", "") or "")
        for k in keys:
            marks[k] = day
        n += 1
    if n:
        _save_marks(db, marks)
    db.commit()
    return n


def settle_permits(db: Session, p) -> int:
    """After a permit on the job was renewed, finaled or removed, or the job
    closed: a bell whose day has no permit left to renew is settled; one with
    fewer left says so where its reader left it. The caller flushed its
    change; returns how many settled."""
    import bell_settle
    N = models.NexusNotification
    rows = (db.query(N).filter(N.type == "construction_permit_expiring", N.ref_id.like(f"{PERMIT_REF}:{p.id}:%"),
                               (N.actioned.is_(False)) | (N.actioned.is_(None))).all())
    if not rows:
        return 0
    due = permits_due(db, [p.id]) if _live_job(p) else {}
    today = construction_company.local_today(db, p)
    n = 0
    for b in rows:
        day = (b.ref_id or "").rsplit(":", 1)[-1]
        left = due.get((p.id, day))
        if left:
            b.title, b.body = _permit_words(p, left, day, (date.fromisoformat(day) - today).days)
        else:
            bell_settle.close(b)
            n += 1
    return n


async def field_loop():
    """The morning reminder, every TICK_SEC on the leader - DB work, in a
    thread (never on the event loop)."""
    from database import SessionLocal
    await asyncio.sleep(180)
    while True:
        try:
            def _pass():
                db = SessionLocal()
                try:
                    from vendor_compliance import expiry_tick
                    n = 0
                    # One that fails never takes the others' morning with it (12/27/2026).
                    for tick in (reminder_tick, inspection_tick, permit_tick, expiry_tick):
                        try:
                            n += tick(db)
                        except Exception as e:   # noqa: BLE001
                            db.rollback()
                            print(f"[construction-field] {tick.__name__}: {type(e).__name__}: {e}")
                    return n
                finally:
                    db.close()
            n = await asyncio.to_thread(_pass)
            if n:
                print(f"[construction-field] {n} reminder(s)")
        except Exception as e:  # noqa: BLE001 - the loop must outlive one bad pass
            print(f"[construction-field] pass skipped: {e}")
        await asyncio.sleep(TICK_SEC)
