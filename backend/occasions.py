"""What today is to one person, for the Dashboard's greeting (Neil, 12/28/2026:
"greet with holidays like if you sign in on Christmas Eve ... A happy birthday
on their birthday. Just cool fun stuff", and then "take it from good to great").

`today(db, user, day, tz_offset_min)` answers for ONE person and ONE day:
  kind      birthday | anniversary | first-day | holiday | wink | ''
  words     what goes before the name ("Merry Christmas Eve")
  note      one short sentence under it, when there is something true to add
  mark      the small picture (frontend/src/dashboard/GreetingMark.jsx)
  confetti  once, on the days that earn it
  years     an anniversary's number, for its picture
  since     days ago, for a birthday or an anniversary that fell on the weekend
  off       {state: soon | now | back, day} around the person's own vacation
  done      how many of their tasks were finished today
  quiet     no jokes today (see below)

  - What is personal is only ever told to the person themselves: a birth date
    never leaves the server, and someone acting as them is told none of it.
  - QUIET: somebody just back from a full day of sick, parental, bereavement
    or any other leave that is not a holiday gets a plain greeting, never a
    joke about having been away. Only VACATION is greeted as time off. The
    kind of leave is never sent.
  - A holiday comes from two places: the days in this file, by the person's
    country (holiday_policies.person_country), and their own company's holiday
    calendar for the ones whose date moves every year (Diwali, Holi, Eid) -
    always on the REAL date, never the observed one.
  - A solemn day (Memorial Day, Veterans Day, Good Friday) is never made
    festive: a name with no words here gets the ordinary greeting.
  - A start date of January 1 is where People keeps "some time that year"
    (8 of 48 on 12/29/2026), so it is never an anniversary.
No network: this runs each time a Dashboard opens.
"""
import re
from datetime import date, datetime, timedelta

from sqlalchemy import String, cast, func, or_
from sqlalchemy.orm import Session

import holiday_policies
import holiday_sources
from models import HrCompanyHoliday, HrEntity, NexusEmployee, Task, TimeOffRequest

NOTHING = {"kind": "", "words": "", "note": "", "mark": "", "confetti": False, "years": 0, "since": 0,
           "off": None, "done": 0, "quiet": False}

# Time off that says nothing about why (the names People and SwipeClock used).
# Any other kind, full day, makes the days after it QUIET.
PLAIN_LEAVE = {"vacation", "annual", "holiday", "off", "requested off", "approved time off", "1/2 day",
               "closed", "work from home", "other"}
QUIET_DAYS = 10
NUMBERS = ("", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
           "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen", "Twenty")

CHRISTMAS_EVE = ("Merry Christmas Eve", "tree")
CHRISTMAS = ("Merry Christmas", "tree")
NEW_YEARS_EVE = ("Happy New Year's Eve", "fireworks")
NEW_YEAR = ("Happy New Year", "fireworks")
THANKSGIVING = ("Happy Thanksgiving", "leaf")

# A company calendar's own name for a day -> the greeting (whole words of
# holiday_sources.name_key, so "Holi" never matches "Holiday").
BY_NAME = (
    (r"\b(diwali|deepavali)\b", ("Happy Diwali", "diya")),
    (r"\bholi\b", ("Happy Holi", "spark")),
    (r"\beid al fitr\b|\beid ul fitr\b|\beid al adha\b|\beid ul adha\b", ("Eid Mubarak", "moon")),
    (r"\bonam\b", ("Happy Onam", "leaf")),
    (r"\blunar new year\b", ("Happy Lunar New Year", "spark")),
)


def _new_year(day: date) -> bool:
    """January 1 through the first weekday after it - the first day back."""
    if day.month != 1:
        return False
    back = date(day.year, 1, 2)
    while back.weekday() >= 5:
        back += timedelta(days=1)
    return day <= back


def fixed(day: date, country: str = ""):
    """The greeting this day has for everyone, or for one country, or None."""
    md = (day.month, day.day)
    if md == (12, 24):
        return CHRISTMAS_EVE
    if md == (12, 25):
        return CHRISTMAS
    if md == (12, 31):
        return NEW_YEARS_EVE
    if _new_year(day):
        return NEW_YEAR
    if country == "US":
        if md == (7, 4):
            return ("Happy Fourth of July", "fireworks")
        if md == (6, 19):
            return ("Happy Juneteenth", "spark")
        if md == (10, 31):
            return ("Happy Halloween", "pumpkin")
        if day == holiday_sources._nth_weekday(day.year, 11, 3, 4):
            return THANKSGIVING
        if day == holiday_sources._nth_weekday(day.year, 9, 0, 1):
            return ("Happy Labor Day", "spark")
    if country == "IN":
        if md == (1, 26):
            return ("Happy Republic Day", "spark")
        if md == (8, 15):
            return ("Happy Independence Day", "spark")
    return None


def wink(day: date, country: str = ""):
    """The small days: worth a smile, never worth more than the day's own news."""
    md = (day.month, day.day)
    if md == (2, 29):
        return ("Happy Leap Day", "spark")
    if country == "US":
        return {(2, 2): ("Happy Groundhog Day", "spark"), (3, 14): ("Happy Pi Day", "pi"),
                (5, 4): ("Happy May the Fourth", "spark")}.get(md)
    return None


def by_name(name: str):
    key = holiday_sources.name_key(name)
    return next((words for pat, words in BY_NAME if re.search(pat, key)), None)


def _iso(raw):
    try:
        return date.fromisoformat(str(raw or "")[:10])
    except ValueError:
        return None


def comes_round(raw, day: date) -> int:
    """How many years ago `raw` (People's YYYY-MM-DD) was, on the day it comes
    round; 0 on any other day. February 29 is kept on the 28th in a year
    without one."""
    d = _iso(raw)
    if d is None or d.year >= day.year:
        return 0
    try:
        back = d.replace(year=day.year)
    except ValueError:
        back = date(day.year, 2, 28)
    return day.year - d.year if back == day else 0


def _days_to_mark(day: date) -> list:
    """Today - and on a Monday the weekend it follows, newest first."""
    return [day - timedelta(days=n) for n in range(3 if day.weekday() == 0 else 1)]


def personal(person, day: date):
    """Their birthday, their anniversary or their first day, or None."""
    dob = (person.personal or {}).get("dob")
    for d in _days_to_mark(day):
        since = (day - d).days
        if comes_round(dob, d):
            return {"kind": "birthday", "words": "Happy belated birthday" if since else "Happy birthday",
                    "note": "Hope the weekend treated you well." if since else "Hope it's a great one.",
                    "mark": "cake", "confetti": True, "since": since}
    if person.start_date and _iso(person.start_date) == day:
        return {"kind": "first-day", "words": "Welcome aboard", "note": "We're glad you're here.", "mark": "spark", "confetti": True}
    if str(person.start_date or "")[5:10] == "01-01":
        return None
    for d in _days_to_mark(day):
        years, since = comes_round(person.start_date, d), (day - d).days
        if years:
            count = f"{NUMBERS[years] if years < len(NUMBERS) else years} year{'' if years == 1 else 's'}"
            return {"kind": "anniversary", "words": f"{count} {'this weekend' if since else 'today'}",
                    "note": "Thank you for a great first year." if years == 1 else "Thank you for every one of them.",
                    "mark": "years", "years": years, "confetti": True, "since": since}
    return None


def _person(db: Session, email: str):
    rows = (db.query(NexusEmployee.personal, NexusEmployee.country, NexusEmployee.company, NexusEmployee.status,
                     NexusEmployee.start_date)
            .filter(func.lower(NexusEmployee.work_email) == email).all())
    return next((r for r in rows if r.status == "active"), rows[0] if rows else None)


def _workdays_between(a: date, b: date) -> int:
    """Monday to Friday days strictly between two dates."""
    return sum(1 for n in range(1, (b - a).days) if (a + timedelta(days=n)).weekday() < 5)


def time_off(db: Session, email: str, day: date) -> dict:
    """{off, quiet}: where today stands beside the person's own approved full
    days off."""
    rows = (db.query(TimeOffRequest.type, TimeOffRequest.start_date, TimeOffRequest.end_date)
            .filter(func.lower(TimeOffRequest.employee_email) == email, TimeOffRequest.status == "approved",
                    or_(TimeOffRequest.start_time == "", TimeOffRequest.start_time.is_(None)),
                    TimeOffRequest.end_date >= (day - timedelta(days=QUIET_DAYS)).isoformat(),
                    TimeOffRequest.start_date <= (day + timedelta(days=4)).isoformat()).all())
    off, quiet = None, False
    for kind, start, end in rows:
        kind, a, b = (kind or "").strip().lower(), _iso(start), _iso(end)
        if a is None or b is None:
            continue
        if kind not in PLAIN_LEAVE and a <= day:
            quiet = True
        if kind != "vacation":
            continue
        if a <= day <= b:
            off = {"state": "now", "day": ""}
        elif day < a and not _workdays_between(day, a) and off is None:
            off = {"state": "soon", "day": "tomorrow" if (a - day).days == 1 else a.strftime("%A")}
        elif b < day and (b - a).days >= 1 and not _workdays_between(b, day) and off is None:
            off = {"state": "back", "day": ""}     # a single day off is not a trip
    return {"off": None if quiet else off, "quiet": quiet}


def done_today(db: Session, email: str, day: date, tz_offset_min: int) -> int:
    """How many tasks assigned to them were completed on their own calendar day."""
    start = datetime(day.year, day.month, day.day) + timedelta(minutes=tz_offset_min)
    stamp = "%Y-%m-%dT%H:%M:%S"
    return (db.query(func.count(Task.id))
            .filter(Task.completed == True,  # noqa: E712
                    Task.completed_at >= start.strftime(stamp),
                    Task.completed_at < (start + timedelta(days=1)).strftime(stamp),
                    or_(Task.deleted_at == "", Task.deleted_at.is_(None)),
                    or_(func.lower(Task.assignee_email) == email,
                        func.lower(cast(Task.assignee_emails, String)).like(f'%"{email}"%'))).scalar() or 0)


def _from_calendar(db: Session, company: str, country: str, day: date):
    iso = day.isoformat()
    rows = (db.query(HrCompanyHoliday)
            .filter(HrCompanyHoliday.company_id == company,
                    or_(HrCompanyHoliday.date == iso, HrCompanyHoliday.actual_date == iso)).all())
    real = [r for r in rows if (r.actual_date or r.date) == iso and holiday_policies.applies_to(r, country)]
    return next((w for w in (by_name(r.name) for r in holiday_policies.rank(real)) if w), None)


def today(db: Session, user: dict, day: date, tz_offset_min: int = 0) -> dict:
    email = (user.get("email") or "").strip().lower()
    person = _person(db, email) if email else None
    out, country, own = dict(NOTHING), "", None
    if person is not None:
        if not user.get("acting_as"):
            own = personal(person, day)
            out.update(time_off(db, email, day), done=done_today(db, email, day, tz_offset_min))
        home = ""
        if not (person.country or "").strip() and person.company:
            home = db.query(HrEntity.country).filter(HrEntity.id == person.company).scalar() or ""
        country = holiday_policies.person_country(person, home)
    if own:
        out.update(own)
    else:
        found, kind = fixed(day, country), "holiday"
        if found is None and person is not None and person.company:
            found = _from_calendar(db, person.company, country, day)
        if found is None:
            found, kind = wink(day, country), "wink"
        if found:
            out.update(kind=kind, words=found[0], mark=found[1], confetti=(day.month, day.day) == (1, 1))
    if out["quiet"]:
        out["confetti"] = False
    return out
