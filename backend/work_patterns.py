"""Work patterns for the Workforce Scorecard (Neil, 12/07/2026 - the Time
Doctor gap review, done simply): from what the desktop agent already sends,
per person and week -

- afterHoursMin: computer time on a weekday outside the person's own working
  hours (My Profile > Date & Time; 8:00 AM to 6:00 PM when they set none),
- weekendMin: computer time on a Saturday or Sunday, in their own zone,
- meetingMin: time in a meeting window (Teams, Zoom, Webex, Google Meet) -
  read from the window title and site the agent already keeps, so it is an
  estimate and says so on screen,
- offlineMin: time the agent could not reach Nexus while they were clocked
  in (agent_stretches kind `offline`).

Rules over rows already stored - no new capture, no AI. Shown beside the
person's score as one quiet line; never part of the score itself.
"""
from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func

import models

DEFAULT_START, DEFAULT_END = "08:00", "18:00"
_MEETING_APPS = ("teams", "zoom", "webex")
_MEETING_SITES = ("meet.google.com", "teams.microsoft.com", "teams.live.com", "zoom.us", "webex.com")
_MEETING_WORDS = ("meeting", "call", "huddle")


def is_meeting(app: str, title: str, domain: str) -> bool:
    a, t, d = (app or "").lower(), (title or "").lower(), (domain or "").lower()
    if d and any(d == s or d.endswith("." + s) for s in _MEETING_SITES):
        return d.startswith("meet.") or any(w in t for w in _MEETING_WORDS)
    return any(x in a for x in _MEETING_APPS) and any(w in t for w in _MEETING_WORDS)


def _zone(emp, fallback: str) -> ZoneInfo:
    for z in ((getattr(emp, "time_zone", "") or "").strip(), fallback, "America/Los_Angeles"):
        try:
            if z:
                return ZoneInfo(z)
        except Exception:   # noqa: BLE001 - a bad stored zone falls back
            continue
    return ZoneInfo("America/Los_Angeles")


def _minutes(hhmm: str, default: str) -> int:
    try:
        h, m = (hhmm or default).split(":")[:2]
        return int(h) * 60 + int(m)
    except (ValueError, AttributeError):
        h, m = default.split(":")
        return int(h) * 60 + int(m)


def patterns(db, people: list, start: str, end: str, team_tz: str = "") -> dict:
    """{email: {afterHoursMin, weekendMin, meetingMin, offlineMin}} for the
    people (NexusEmployee rows) over local dates [start, end]. A person with
    nothing recorded is left out."""
    emp_by = {(e.work_email or "").lower(): e for e in people if e.work_email}
    if not emp_by:
        return {}
    out = {}

    def _row(em):
        return out.setdefault(em, {"afterHoursMin": 0, "weekendMin": 0, "meetingMin": 0, "offlineMin": 0})

    secs = {}   # em -> [after, weekend, meeting] seconds
    for r in (db.query(models.AgentActivity.employee_email, models.AgentActivity.at, models.AgentActivity.seconds,
                       models.AgentActivity.app, models.AgentActivity.title, models.AgentActivity.domain)
              .filter(func.lower(models.AgentActivity.employee_email).in_(list(emp_by)),
                      models.AgentActivity.local_date >= start, models.AgentActivity.local_date <= end).all()):
        em = (r[0] or "").lower()
        emp = emp_by.get(em)
        sec = int(r[2] or 0)
        if emp is None or sec <= 0:
            continue
        acc = secs.setdefault(em, [0, 0, 0])
        if is_meeting(r[3], r[4], r[5]):
            acc[2] += sec
        try:
            at = datetime.fromisoformat(str(r[1]).replace("Z", "+00:00"))
        except ValueError:
            continue
        local = (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).astimezone(_zone(emp, team_tz))
        if local.weekday() >= 5:
            acc[1] += sec
            continue
        mins = local.hour * 60 + local.minute
        ws = _minutes(getattr(emp, "work_start", ""), DEFAULT_START)
        we = _minutes(getattr(emp, "work_end", ""), DEFAULT_END)
        if mins < ws or mins >= we:
            acc[0] += sec
    for em, (a, w, m) in secs.items():
        r = _row(em)
        r["afterHoursMin"], r["weekendMin"], r["meetingMin"] = a // 60, w // 60, m // 60
    for em, total in (db.query(models.AgentStretch.employee_email, func.sum(models.AgentStretch.seconds))
                      .filter(models.AgentStretch.kind == "offline",
                              func.lower(models.AgentStretch.employee_email).in_(list(emp_by)),
                              models.AgentStretch.local_date >= start, models.AgentStretch.local_date <= end)
                      .group_by(models.AgentStretch.employee_email).all()):
        if total:
            _row((em or "").lower())["offlineMin"] = int(total) // 60
    return {em: r for em, r in out.items() if any(r.values())}


def words(p: dict) -> str:
    """'2.5h after hours - 1h weekend - 3h in meetings (estimated) - 40m offline'."""
    if not p:
        return ""

    def _h(m):
        m = int(m or 0)
        # Rounded the way the screen rounds (Scorecard.jsx patternWords).
        return f"{m}m" if m < 60 else (str(int(m / 6 + 0.5) / 10).rstrip("0").rstrip(".") + "h")
    parts = []
    if p.get("afterHoursMin"):
        parts.append(f"{_h(p['afterHoursMin'])} after hours")
    if p.get("weekendMin"):
        parts.append(f"{_h(p['weekendMin'])} on the weekend")
    if p.get("meetingMin"):
        parts.append(f"{_h(p['meetingMin'])} in meetings (estimated)")
    if p.get("offlineMin"):
        parts.append(f"{_h(p['offlineMin'])} offline")
    return " - ".join(parts)
