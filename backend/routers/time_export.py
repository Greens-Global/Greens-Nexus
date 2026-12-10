"""Time Sheet exports (Neil, Charmi, 12/02/2026): "the csv is downloading all and
not just that employee or that employee's pay period ... should show punch
location data", and the pay rate.

ONE file builder for a person, the active people or everyone who ever punched,
for any dates or all time:

  shifts   one row per clock-in with its clock-out: the hours on the clock, the
           pay rate in effect that day, and where each punch was made;
  punches  one row per punch, breaks and deleted punches included.

The same gate as every payroll file (require_team_read_pay + a fresh step-up)
and the same reach (_visible_emails). Rows are read in batches and written to a
temporary file: all time is 150,000 punches and must not sit in memory. Each
export writes one audit row - who, which people, which dates, never a figure.
"""
import csv
import io
import json
import tempfile
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

import models
from routers.stepup import require_stepup
from database import get_db
from routers import timeclock as tc
from routers.forms import csv_safe

router = APIRouter(prefix="/timeclock", tags=["time-export"])

P = models.TimePunch
_COLS = (P.id, P.employee_email, P.kind, P.at, P.original_at, P.local_date, P.tz_offset_min, P.lat, P.lng,
         P.accuracy_m, P.geo_status, P.work_site_name, P.distance_m, P.source, P.entry_source, P.note,
         P.adjusted_by, P.voided, P.category, P.edit_status)
_WHO = ["Employee", "Email", "Employee Code", "Company", "Department", "Status"]
_RATE = ["Pay Rate", "Rate Per", "Currency"]
_GEO = {"in_fence": "At Site", "out_of_fence": "Away From Site", "no_location": "No Location"}
_KIND = {"in": "Clock In", "out": "Clock Out", "break_start": "Break Start", "break_end": "Break End"}


def _place(p) -> list:
    """Latitude, longitude, location, site, meters from it, GPS accuracy."""
    if p is None:
        return [""] * 6
    has = bool(p.lat and p.lng)
    return [p.lat or "", p.lng or "", _GEO.get(p.geo_status, ""), csv_safe(p.work_site_name or ""),
            p.distance_m if has and p.work_site_name else "", p.accuracy_m if has else ""]


def _places(prefix: str) -> list:
    return [f"{prefix}Latitude", f"{prefix}Longitude", f"{prefix}Location", f"{prefix}Site",
            f"{prefix}Distance (m)", f"{prefix}Accuracy (m)"]


def _source(p) -> str:
    if (p.entry_source or "") == "hr_record":
        return "Added From a Record"
    return {"self_manual": "Employee Fix", "manual": "Added by a Manager",
            "auto_eod": "Automatic"}.get(p.source or "", "Clock")


class _People:
    """Names and pay rates, each person read once."""
    def __init__(self, db: Session):
        self.db = db
        cos = {x.id: x.name or "" for x in db.query(models.HrEntity).all()}
        self.by = {}
        for e in db.query(models.NexusEmployee).execution_options(include_deleted=True).all():
            em = (e.work_email or "").strip().lower()
            if not em or (em in self.by and (e.deleted_at or "")):
                continue
            status = "Removed" if (e.deleted_at or "") else ("Active" if (e.status or "") == "active" else "Inactive")
            self.by[em] = (f"{e.first_name or ''} {e.last_name or ''}".strip() or em, e.employee_code or "",
                           cos.get(e.company or "", ""), e.department or "", status)
        self.rates = {(r.employee_email or "").lower(): r for r in db.query(models.PayrollRate).all()}
        self.hist = {}
        for r in db.query(models.PayrollRateHistory).all():
            self.hist.setdefault((r.employee_email or "").lower(), []).append(r)
        for rows in self.hist.values():
            rows.sort(key=lambda r: ((r.effective_date or ""), (r.created_at or "")))

    def active(self) -> set:
        return {em for em, v in self.by.items() if v[4] == "Active"}

    def who(self, em: str) -> list:
        n, code, co, dept, st = self.by.get(em) or (em, "", "", "", "Removed")
        return [csv_safe(n), em, csv_safe(code), csv_safe(co), csv_safe(dept), st]

    def rate(self, em: str, day: str) -> list:
        """The pay in effect that day; blank when Nexus has none (people from
        before Nexus) - never a 0 that reads as unpaid."""
        hist, row = self.hist.get(em) or [], self.rates.get(em)
        if not hist and row is None:
            return ["", "", ""]
        r = tc._rate_on(self.db, em, day, hist, row)
        month = r["payType"] == "fixed"
        v = r["monthlySalary"] if month else r["hourlyRate"]
        return [f"{v:z.2f}", "Month" if month else "Hour", r["currency"]] if v else ["", "", ""]


def _time(p) -> str:
    return tc._us_time(p.at, p.tz_offset_min or 0) if p is not None else ""


def _shift_rows(people: _People, punches):
    """One row per clock-in, ordered by person and time."""
    em, opened, brk, brk_min = None, None, None, 0.0

    def row(i, o, mins, b, flag):
        p = i or o
        return (people.who(p.employee_email) + [tc._us_day(p.local_date), csv_safe((i.category if i else "") or "Regular"),
                _time(i), tc._us_day(o.local_date) if o is not None else "", _time(o),
                f"{mins / 60:z.2f}" if mins is not None else "", f"{b:z.0f}" if mins is not None else "", flag]
                + people.rate(p.employee_email, p.local_date) + _place(i) + _place(o)
                + [_source(i) if i else "", _source(o) if o is not None else "",
                   csv_safe("; ".join(x for x in dict.fromkeys([(i.note if i else "") or "", (o.note if o else "") or ""]) if x))])
    for p in punches:
        if p.employee_email != em:
            if opened is not None:
                yield row(opened, None, None, 0, "Missing Clock-Out")
            em, opened, brk, brk_min = p.employee_email, None, None, 0.0
        t = tc._parse_iso(p.at)
        if t is None:
            continue
        if p.kind == "in":
            if opened is not None:
                yield row(opened, None, None, 0, "Missing Clock-Out")
            opened, brk, brk_min = p, None, 0.0
        elif p.kind == "break_start" and opened is not None:
            brk = t
        elif p.kind == "break_end" and brk is not None:
            brk_min, brk = brk_min + (t - brk).total_seconds() / 60, None
        elif p.kind == "out":
            if opened is None:
                yield row(None, p, None, 0, "Missing Clock-In")
                continue
            span = t - tc._parse_iso(opened.at)
            # The timecard's own rule: a shift that "lasts" past the longest one
            # allowed is a forgotten clock-out, never hours.
            if span > timedelta(minutes=tc._MAX_SHIFT_MIN):
                yield row(opened, None, None, 0, "Missing Clock-Out")
                yield row(None, p, None, 0, "Missing Clock-In")
            elif tc._unconfirmed_auto_out(p):      # an automatic clock-out pays nothing until someone confirms it
                yield row(opened, p, None, 0, "Automatic Clock-Out - Confirm the Time")
            else:
                if brk is not None:
                    brk_min += (t - brk).total_seconds() / 60
                yield row(opened, p, span.total_seconds() / 60 - brk_min, brk_min, "")
            opened, brk, brk_min = None, None, 0.0
    if opened is not None:
        yield row(opened, None, None, 0, "Missing Clock-Out")


def _punch_rows(people: _People, punches):
    for p in punches:
        yield (people.who(p.employee_email) + [tc._us_day(p.local_date), _KIND.get(p.kind, p.kind), _time(p),
               tc._us_time(p.original_at, p.tz_offset_min or 0) if p.original_at else "",
               csv_safe(p.category or "")] + people.rate(p.employee_email, p.local_date) + _place(p)
               + [_source(p), csv_safe(p.note or ""), p.adjusted_by or "", "Yes" if p.voided else ""])


HEAD = {
    "shifts": _WHO + ["Date", "Category", "Clock In", "Clock-Out Date", "Clock Out", "Hours on the Clock",
                      "Break Minutes", "Needs a Fix"] + _RATE + _places("In ") + _places("Out ")
    + ["In Source", "Out Source", "Note"],
    "punches": _WHO + ["Date", "Punch", "Time", "Original Time", "Category"] + _RATE + _places("")
    + ["Source", "Note", "Changed By", "Deleted"],
}


def _day(v: str) -> str:
    v = (v or "").strip()
    if v:
        try:
            date.fromisoformat(v)
        except ValueError:
            raise HTTPException(400, "That date is not valid.")
    return v


@router.get("/export-time.csv")
def export_time(who: str = "one", email: str = "", start: str = "", end: str = "", layout: str = "shifts",
                user: dict = Depends(tc.require_team_read_pay),
                _su: dict = Depends(require_stepup), db: Session = Depends(get_db)):
    """who: one (email) | active | all. No dates = all time."""
    if who not in ("one", "active", "all") or layout not in HEAD:
        raise HTTPException(400, "Pick who and what to export.")
    start, end = _day(start), _day(end)
    if start and end and start > end:
        raise HTTPException(400, "The first day is after the last day.")
    email = (email or "").strip().lower()
    scope = tc._visible_emails(db, user)
    people = _People(db)
    if who == "one":
        if not email or (scope is not None and email not in scope):
            raise HTTPException(403, "You cannot export this person's time.")
        only = {email}
    else:
        only = people.active() if who == "active" else None
        if scope is not None:
            only = set(scope) if only is None else only & set(scope)
    q = db.query(*_COLS)
    if only is not None:
        q = q.filter(P.employee_email.in_(sorted(only)))
    if layout == "shifts":
        q = q.filter(P.voided == 0)
    if start:
        q = q.filter(P.local_date >= start)
    if end:
        # An overnight shift that starts on the last day clocks out on the next.
        nxt = (tc._parse_iso(end + "T00:00:00") + timedelta(days=1)).date().isoformat()
        q = q.filter(P.local_date <= (nxt if layout == "shifts" else end))
    q = q.order_by(P.employee_email, P.at).yield_per(2000)
    out = tempfile.TemporaryFile()  # closed by the stream below
    text = io.TextIOWrapper(out, encoding="utf-8-sig", newline="", write_through=True)
    w = csv.writer(text)
    w.writerow(HEAD[layout])
    n = 0
    first = tc._us_day(start) if start else ""
    last = tc._us_day(end) if end else ""
    gen = _shift_rows(people, _within(q, end)) if layout == "shifts" else _punch_rows(people, q)
    for r in gen:
        w.writerow(r)
        n += 1
    text.flush()
    text.detach()
    db.add(models.AuditLog(timestamp=tc._now_iso(), user_email=user["email"], user_role=str(user.get("role") or ""),
                           action="Exported time", resource_type="time_punches", resource_id=email if who == "one" else who,
                           module="timeclock", kind="export",
                           details=json.dumps({"who": who, "email": email if who == "one" else "", "layout": layout,
                                               "from": first, "to": last, "rows": n})))
    db.commit()
    name = people.who(email)[0] if who == "one" else {"active": "Active Employees", "all": "All Employees"}[who]
    name = "".join(c for c in name if c.isascii() and (c.isalnum() or c in " -")).strip() or "Employee"
    when = "All Time" if not (start or end) else f"{first or 'Start'} to {last or 'Today'}".replace("/", "-")
    out.seek(0)

    def send():
        try:
            while chunk := out.read(65536):
                yield chunk
        finally:
            out.close()
    return StreamingResponse(send(), media_type="text/csv", headers={
        "Content-Disposition": f'attachment; filename="{name} - {"Shifts" if layout == "shifts" else "Punches"} - {when}.csv"'})


def _within(q, end: str):
    """The day after the last one is read only to close a shift that started
    on it: its own clock-ins are not part of the file."""
    if not end:
        yield from q
        return
    em, live = None, False
    for p in q:
        if p.employee_email != em:
            em, live = p.employee_email, False
        if p.local_date <= end:
            if p.kind in ("in", "out"):
                live = p.kind == "in"
            yield p
        elif live and p.kind != "in":
            live = p.kind != "out"
            yield p
        else:
            live = False
