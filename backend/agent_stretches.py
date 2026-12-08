"""Desktop agent stretches and browser sites (Neil, 12/07/2026 - the Time
Doctor gap review, one PR, no browser extension).

Three things the agent now reports beside its app / window minutes:

- SITES: the agent reads the browser's address bar itself (UI Automation on
  Windows, the browser's own answer on a Mac) and sends the HOSTNAME only.
  `clean_host` is the server's half of that promise: whatever arrives, only a
  bare lowercase host is kept - never a path, a query, a port or a login.
- IDLE stretches: no keyboard or mouse input past the policy's prompt
  threshold (`idle_prompt_min`, default 10 minutes).
- UNUSUAL stretches: input on a machine-regular beat, or the pointer
  twitching inside a few pixels, on ONE unchanged window - a mouse jiggler or
  an auto-clicker. Rules, no AI (Nexus AI is off).
- OFFLINE stretches: the agent could not reach Nexus (its heartbeat failed),
  posted once the link is back - the Workforce Scorecard's connectivity line.

The agent sends each stretch every minute under its own id while it lasts;
`upsert` keeps one row per stretch, only while the person is clocked in and
off break, and never lets a start reach back before the shift's clock-in.

What happens with them is a person's call, never the code's: an idle total
past `idle_alert_min` (default 45 minutes a day) rings ONE bell for the
person's manager and backup manager - only those who may already see this
person's monitoring data (the Employee Tracking grant, or Administrator and
above; Neil 10/29/2026) - rewritten in place as the day goes on; both kinds
stand in Workforce Analytics' Monitoring Alerts. Hours, punches and Time
Sheets are NEVER changed: for an hourly employee, time on the clock is hours
worked.
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional

from models import AgentStretch, NexusEmployee, TimePunch

KINDS = ("idle", "unusual", "offline")   # offline = the agent could not reach Nexus
MAX_STRETCHES = 20                 # per post; an agent sends a handful at most
_HOST_RE = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)*$")


# ── Sites ─────────────────────────────────────────────────────────────────────

def clean_host(raw: str) -> str:
    """The bare host of whatever the agent read, or "" - never more than a
    host. 'https://www.YouTube.com/watch?v=1' -> 'youtube.com'; text that is
    not an address (a search being typed, an internal page) -> ''."""
    s = (raw or "").strip().lower()
    if not s or " " in s or len(s) > 2048:
        return ""
    if "://" in s:
        scheme, _, s = s.partition("://")
        if scheme not in ("http", "https"):
            return ""                          # chrome://, file://, edge://, about: ...
    s = s.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    s = s.rsplit("@", 1)[-1]                   # drop any user:pass@
    if s.startswith("["):
        return ""                              # IPv6 literal - not a site anyone rates
    s = s.split(":", 1)[0].strip(".")
    if s.startswith("www."):
        s = s[4:]
    if "." not in s and s != "localhost":
        return ""
    if len(s) > 120 or not _HOST_RE.match(s):
        return ""
    return s


# ── Stretches ─────────────────────────────────────────────────────────────────

def _parse(iso: str) -> Optional[datetime]:
    if not iso:
        return None
    try:
        dt = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def shift_started_at(db, email: str) -> Optional[datetime]:
    """When the person's current shift began: their latest clock-in."""
    row = (db.query(TimePunch.at)
           .filter(TimePunch.employee_email == email, TimePunch.voided == 0, TimePunch.kind == "in")
           .order_by(TimePunch.at.desc()).first())
    return _parse(row[0]) if row else None


def upsert(db, *, device_id: str, email: str, stretches: Iterable, tz_offset_min: int = 0,
           now: Optional[datetime] = None) -> list:
    """Write or extend the posted stretches for `email` (the caller has
    already checked the live shift and the policy). Returns the rows touched.
    A start is clipped to the shift's clock-in; an end is never in the
    future; a stretch that comes out empty is skipped."""
    now = now or datetime.now(timezone.utc)
    floor = shift_started_at(db, email)
    out = []
    for s in list(stretches or [])[:MAX_STRETCHES]:
        kind = (getattr(s, "kind", "") or "").strip().lower()
        sid = (getattr(s, "id", "") or "").strip()[:64]
        start, end = _parse(getattr(s, "started_at", "")), _parse(getattr(s, "ended_at", ""))
        if kind not in KINDS or not sid or start is None or end is None:
            continue
        end = min(end, now)
        if floor is not None and start < floor:
            start = floor
        seconds = int((end - start).total_seconds())
        if seconds <= 0:
            continue
        row_id = f"{device_id}:{sid}"[:160]
        row = db.query(AgentStretch).filter(AgentStretch.id == row_id).first()
        if row is None:
            local = (start - timedelta(minutes=int(tz_offset_min or 0))).date().isoformat()
            row = AgentStretch(id=row_id, device_id=device_id, employee_email=email, kind=kind,
                               local_date=local, started_at=_iso(start), created_at=_iso(now))
            db.add(row)
        elif row.employee_email != email:
            continue                               # a shared PC changed hands mid-stretch: leave it
        row.ended_at = _iso(end)
        row.seconds = max(int(row.seconds or 0), int((end - _parse(row.started_at)).total_seconds()))
        row.open = 0 if getattr(s, "closed", False) else 1
        row.detail = _clean_detail(getattr(s, "detail", None))
        row.updated_at = _iso(now)
        out.append(row)
    db.flush()   # autoflush is off: the day's idle total below must see these rows
    return out


def _clean_detail(d) -> dict:
    """Only the counts the agent works out - small non-negative numbers."""
    if not isinstance(d, dict):
        return {}
    keep = {}
    for k in ("resets", "regularity", "tinyMoves", "minutes"):
        v = d.get(k)
        if isinstance(v, (int, float)) and v == v and 0 <= v < 1e6:
            keep[k] = round(float(v), 3)
    return keep


def day_idle_seconds(db, email: str, local_date: str) -> tuple:
    """(total idle seconds, longest stretch seconds) for one person's day."""
    rows = (db.query(AgentStretch.seconds)
            .filter(AgentStretch.employee_email == email, AgentStretch.kind == "idle",
                    AgentStretch.local_date == local_date).all())
    secs = [int(r[0] or 0) for r in rows]
    return sum(secs), max(secs or [0])


def minutes_words(seconds: int) -> str:
    m = max(0, int(seconds or 0)) // 60
    if m < 60:
        return f"{m} minute{'s' if m != 1 else ''}"
    h, m = divmod(m, 60)
    hours = f"{h} hour{'s' if h != 1 else ''}"
    return f"{hours} {m} minute{'s' if m != 1 else ''}" if m else hours


def _sees_monitoring(db, recipient: str) -> bool:
    """May `recipient` already see a direct report's monitoring data? The
    Employee Tracking grant at any level (Viewer = direct reports), or an
    Administrator and above - the screen's own gate."""
    from auth import _MODULE_LEVEL_RANK, _module_level, level_for
    try:
        if level_for(recipient, db) >= 4:
            return True
        return _module_level(recipient, "employee-tracking", db) >= _MODULE_LEVEL_RANK["viewer"]
    except Exception:
        return False


def idle_bell(db, *, email: str, local_date: str, alert_min: int) -> int:
    """Ring (or quietly rewrite) the one idle bell for this person's day once
    the day's idle passes `alert_min`. Returns how many readers were written."""
    if not alert_min or alert_min <= 0:
        return 0
    total, longest = day_idle_seconds(db, email, local_date)
    if total < alert_min * 60:
        return 0
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    if emp is None:
        return 0
    from notify_rollup import upsert_rollup
    name = f"{emp.first_name or ''} {emp.last_name or ''}".strip() or email.split("@")[0]
    title = f"Idle time today: {name}"
    line = (f"{minutes_words(total)} with no keyboard or mouse activity while clocked in"
            f" (longest stretch {minutes_words(longest)}). Hours are unchanged.")
    action = {"view": "shifts", "sub": "analytics:coverage", "kind": "monitoring_idle", "email": email}
    readers = []
    for r in (emp.manager_email, getattr(emp, "backup_manager_email", "")):
        r = (r or "").strip().lower()
        if r and r != email and r not in readers and _sees_monitoring(db, r):
            readers.append(r)
    for r in readers:
        upsert_rollup(db, recipient=r, key=f"idle:{email}:{local_date}", title=title, line=line,
                      action=action, company=emp.company or "", requested_by=email,
                      replace=True, quiet=True)
    return len(readers)


def flags(db, *, emails: Optional[set], policy_for, names: dict, exempt, since_hours: int = 20) -> list:
    """Monitoring Alerts rows for the last `since_hours`: a person whose idle
    on one day passed their company's `idle_alert_min`, and every unusual
    stretch of at least `unusual_alert_min`. `emails` None = everyone;
    `policy_for(email)` gives the person's policy; `exempt(email)` skips
    leadership, who are never captured."""
    since = _iso(datetime.now(timezone.utc) - timedelta(hours=since_hours))
    q = db.query(AgentStretch).filter(AgentStretch.updated_at >= since)
    if emails is not None:
        if not emails:
            return []
        q = q.filter(AgentStretch.employee_email.in_(list(emails)))
    idle_days, out = {}, []
    for row in q.all():
        em = row.employee_email
        if exempt(em):
            continue
        pol = policy_for(em)
        if not pol.enabled:
            continue
        nm = names.get(em) or em.split("@")[0].replace(".", " ").title()
        if row.kind == "unusual":
            need = int(getattr(pol, "unusual_alert_min", 30) or 0) * 60
            if need and int(row.seconds or 0) >= need:
                out.append({"email": em, "name": nm, "kind": "unusual", "severity": "high",
                            "reason": "Unusual activity",
                            "detail": (f"{minutes_words(row.seconds)} of machine-regular input on one window"
                                       f"{' (still going)' if row.open else ''} - check the screenshots from then."),
                            "startedAt": row.started_at, "endedAt": row.ended_at, "localDate": row.local_date})
        elif row.kind == "idle":
            key = (em, row.local_date)
            tot, lng = idle_days.get(key, (0, 0))
            idle_days[key] = (tot + int(row.seconds or 0), max(lng, int(row.seconds or 0)))
    for (em, day), (tot, lng) in idle_days.items():
        pol = policy_for(em)
        need = int(getattr(pol, "idle_alert_min", 45) or 0) * 60
        if need and tot >= need:
            out.append({"email": em, "name": names.get(em) or em.split("@")[0].replace(".", " ").title(),
                        "kind": "idle", "severity": "warning", "reason": "Idle time",
                        "detail": f"{minutes_words(tot)} idle while clocked in (longest {minutes_words(lng)}). Hours are unchanged.",
                        "localDate": day})
    out.sort(key=lambda f: (f["severity"] != "high", f["name"]))
    return out


def for_person(db, email: str, start: str = "", end: str = "") -> list:
    """One person's stretches over [start, end] (local dates), newest first."""
    q = db.query(AgentStretch).filter(AgentStretch.employee_email == email)
    if start:
        q = q.filter(AgentStretch.local_date >= start)
    if end:
        q = q.filter(AgentStretch.local_date <= end)
    return [{"kind": r.kind, "startedAt": r.started_at, "endedAt": r.ended_at,
             "seconds": int(r.seconds or 0), "open": bool(r.open), "localDate": r.local_date}
            for r in q.order_by(AgentStretch.started_at.desc()).limit(200).all()]
