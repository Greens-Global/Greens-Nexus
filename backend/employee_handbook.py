"""Employee Handbook in Workday > My Documents (Neil, 12/02/2026).

One link - the handbook's FOLDER, never a file: a file link keeps pointing at
the old handbook after a new one is issued - set under Settings > Hiring &
Onboarding > Employee Handbook and shown to California EMPLOYEES only
("Only California, only employees"): never a contractor wherever they are,
never an employee in another state or country. Hourly, salaried and
time-tracking-exempt employees all get it ("this has nothing to do with time.
This has to do with employment").

Where a person works: the State on their People record when one is picked;
with none, what work_state.resolve works out (work sites, punches, location,
the company) - the answer the California Review already uses. Unknown = not
shown, and HR picks the State.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

import ca_breaks
import scoped_settings
import work_state

KEY = "hr.employee_handbook"
MAX_URL = 500


class HandbookError(ValueError):
    pass


def url(db: Session) -> str:
    return str(scoped_settings.saved(db, KEY).get("url") or "")


def save(db: Session, value: str, actor: str) -> str:
    """Keep the link ('' clears it). https only: it is drawn as a link for staff."""
    link = (value or "").strip()
    if link and (not link.lower().startswith("https://") or len(link) > MAX_URL or any(c.isspace() for c in link)):
        raise HandbookError("Enter the folder's link, starting with https://")
    scoped_settings.save(db, KEY, "", {"url": link}, actor)
    db.commit()
    return link


def applies(db: Session, emp) -> bool:
    """A California employee?"""
    if emp is None or (emp.employment_type or "") == "contractor" or (emp.identity_type or "internal") != "internal":
        return False
    country = ca_breaks.country_of(db, emp.work_email or "", emp)
    if country and country not in ("US", "USA"):
        return False
    own = (emp.state or "").strip()
    if own:   # a State HR picked always decides, whatever the company's address says
        return (work_state.STATES.get(own.lower()) or own.upper()) == "CA"
    return work_state.resolve(db, emp)["state"] == "CA"


def link_for(db: Session, emp) -> str:
    """The link this person sees in My Documents ('' = none)."""
    link = url(db)
    return link if link and applies(db, emp) else ""
