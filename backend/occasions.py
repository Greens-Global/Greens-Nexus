"""The Dashboard's greeting on a special day (Neil, 12/28/2026: "greet with
holidays like if you sign in on Christmas Eve ... Merry Christmas Eve! Or Happy
New Year! A happy birthday on their birthday. Just cool fun stuff").

`today(db, user, day)` answers for ONE person and ONE day:
  {"kind": "birthday" | "holiday" | "", "words", "mark", "confetti"}
`words` go before the name ("Merry Christmas Eve"), `mark` is the small picture
beside them (frontend/src/dashboard/DeskHome.jsx).

  - A birthday is only ever told to the person whose it is, on the day: the
    date itself never leaves the server, and someone acting as them is told
    nothing.
  - A holiday comes from two places: the days in this file, by the person's
    country (holiday_policies.person_country), and their own company's holiday
    calendar for the ones whose date moves every year (Diwali, Holi, Eid).
  - Greeted on the REAL date, never the observed one.
  - A solemn day (Memorial Day, Veterans Day, Good Friday) is never made
    festive: a name with no words here gets the ordinary greeting.
No network: this runs each time a Dashboard opens.
"""
import re
from datetime import date, timedelta

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import holiday_policies
import holiday_sources
from models import HrCompanyHoliday, HrEntity, NexusEmployee

NOTHING = {"kind": "", "words": "", "mark": "", "confetti": False}

CHRISTMAS_EVE = ("Merry Christmas Eve", "tree")
CHRISTMAS = ("Merry Christmas", "tree")
NEW_YEARS_EVE = ("Happy New Year's Eve", "party")
NEW_YEAR = ("Happy New Year", "party")
THANKSGIVING = ("Happy Thanksgiving", "leaf")

# A company calendar's own name for a day -> the greeting (whole words of
# holiday_sources.name_key, so "Holi" never matches "Holiday").
BY_NAME = (
    (r"\b(diwali|deepavali)\b", ("Happy Diwali", "flame")),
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
            return ("Happy Fourth of July", "spark")
        if md == (6, 19):
            return ("Happy Juneteenth", "spark")
        if md == (10, 31):
            return ("Happy Halloween", "ghost")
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


def by_name(name: str):
    key = holiday_sources.name_key(name)
    return next((words for pat, words in BY_NAME if re.search(pat, key)), None)


def is_birthday(dob: str, day: date) -> bool:
    """`dob` is People's YYYY-MM-DD. February 29 is kept on the 28th in a
    year without one."""
    try:
        born = date.fromisoformat(str(dob or "")[:10])
    except ValueError:
        return False
    if born >= day:
        return False
    try:
        return born.replace(year=day.year) == day
    except ValueError:
        return (day.month, day.day) == (2, 28)


def _person(db: Session, email: str):
    rows = (db.query(NexusEmployee.personal, NexusEmployee.country, NexusEmployee.company, NexusEmployee.status)
            .filter(func.lower(NexusEmployee.work_email) == email).all())
    return next((r for r in rows if r.status == "active"), rows[0] if rows else None)


def _from_calendar(db: Session, company: str, country: str, day: date):
    iso = day.isoformat()
    rows = (db.query(HrCompanyHoliday)
            .filter(HrCompanyHoliday.company_id == company,
                    or_(HrCompanyHoliday.date == iso, HrCompanyHoliday.actual_date == iso)).all())
    real = [r for r in rows if (r.actual_date or r.date) == iso and holiday_policies.applies_to(r, country)]
    return next((w for w in (by_name(r.name) for r in holiday_policies.rank(real)) if w), None)


def today(db: Session, user: dict, day: date) -> dict:
    email = (user.get("email") or "").strip().lower()
    person = _person(db, email) if email else None
    country = ""
    if person is not None:
        if not user.get("acting_as") and is_birthday((person.personal or {}).get("dob"), day):
            return {"kind": "birthday", "words": "Happy birthday", "mark": "cake", "confetti": True}
        home = ""
        if not (person.country or "").strip() and person.company:
            home = db.query(HrEntity.country).filter(HrEntity.id == person.company).scalar() or ""
        country = holiday_policies.person_country(person, home)
    found = fixed(day, country)
    if found is None and person is not None and person.company:
        found = _from_calendar(db, person.company, country, day)
    if found is None:
        return dict(NOTHING)
    return {"kind": "holiday", "words": found[0], "mark": found[1], "confetti": (day.month, day.day) == (1, 1)}
