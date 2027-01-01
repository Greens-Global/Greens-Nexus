"""Employee Handbook in Workday > My Documents (Neil, 12/02/2026).

The handbook's FOLDER, never a file - a file keeps being the old handbook
after a new one is issued - set under Settings > Hiring & Onboarding >
Employee Handbook and shown to California EMPLOYEES only ("Only California,
only employees"): never a contractor wherever they are, never an employee in
another state or country. Hourly, salaried and time-tracking-exempt employees
all get it ("this has nothing to do with time. This has to do with
employment").

The setting is ONE value, in one of two forms:
  - the folder's Egnyte path ("/Shared/Human Resources/Employee Handbook"):
    its files are listed in My Documents and open inside Nexus like every
    other document there (Pranshu, 12/02/2026), read through Nexus's own
    Egnyte connection;
  - a share link ("https://..."): one row that opens Egnyte in a new tab - an
    Egnyte page cannot be shown inside Nexus.

Where a person works: the State on their People record when one is picked;
with none, what work_state.resolve works out (work sites, punches, location,
the company) - the answer the California Review already uses - except that
the Street Address on the record (the address Microsoft 365 shows, e.g.
"P.O. Box 100, Springfield, CA 90000") comes before the company's sites and
address (Pranshu, 12/10/2026: "if the state field is not given, Nexus should
read street address"). For the handbook only: pay rules keep resolve as it
is. Unknown = not shown, and HR picks the State.
"""
from __future__ import annotations

from urllib.parse import unquote

from sqlalchemy.orm import Session

import ca_breaks
import scoped_settings
import work_state

KEY = "hr.employee_handbook"
MAX_LEN = 500
_EGNYTE_APP_MARK = "#storage/files/1"   # the folder's address in the Egnyte web app carries its path after this


class HandbookError(ValueError):
    pass


def url(db: Session) -> str:
    """The saved value: a folder path, a share link, or ''."""
    return str(scoped_settings.saved(db, KEY).get("url") or "")


def folder(db: Session) -> str:
    """The Egnyte folder whose files My Documents lists ('' = a link, or nothing)."""
    value = url(db)
    return value if value.startswith("/") else ""


def _clean_folder(value: str) -> str:
    from services import egnyte as svc
    path = svc.norm(value)
    if len(path) < 2 or any(seg in (".", "..") for seg in path.split("/")):
        raise HandbookError("That is not an Egnyte folder path")
    if not svc.configured():
        raise HandbookError("Egnyte is not connected, so Nexus cannot open that folder. Use the share link instead.")
    try:
        svc.list_folder(path)
    except svc.EgnyteError:
        raise HandbookError("Nexus could not open that Egnyte folder. Check the path, and that Nexus may read it.")
    return path


def save(db: Session, value: str, actor: str) -> str:
    """Keep the folder path or the link ('' clears it)."""
    text = (value or "").strip()
    if _EGNYTE_APP_MARK in text:   # the folder's address pasted from the Egnyte web app
        text = unquote(text.split(_EGNYTE_APP_MARK, 1)[1])
    if len(text) > MAX_LEN:
        raise HandbookError("That is too long")
    if text.startswith("/"):
        text = _clean_folder(text)
    elif text and (not text.lower().startswith("https://") or any(c.isspace() for c in text)):
        # https only: a link is drawn as a link for staff.
        raise HandbookError("Enter the folder's Egnyte path (it starts with /Shared) or its link (https://)")
    scoped_settings.save(db, KEY, "", {"url": text}, actor)
    db.commit()
    return text


def applies(db: Session, emp, ctx: dict | None = None) -> bool:
    """A California employee? (`ctx`: work_state.preload, for a whole roster.)"""
    if emp is None or (emp.employment_type or "") == "contractor" or (emp.identity_type or "internal") != "internal":
        return False
    return works_in_ca(db, emp, ctx)


def sees(db: Session, emp, ctx: dict | None = None) -> bool:
    """Who the handbook kept in Nexus is for: a California employee, one who
    signs in as a guest included (Neil, 12/31/2026). Never a contractor or an
    `external`. applies() stays narrower - bereavement leave reads it."""
    if emp is None or (emp.employment_type or "") == "contractor" or (emp.identity_type or "internal") not in ("internal", "guest"):
        return False
    return works_in_ca(db, emp, ctx)


def works_in_ca(db: Session, emp, ctx: dict | None = None) -> bool:
    """Is their work in California, however they sign in? (applies() is this
    and an internal account: some of our employees sign in as guests, and
    benefit_eligibility.py must not miss them.)"""
    country = ca_breaks.country_of(db, emp.work_email or "", emp)
    if country and country not in ("US", "USA"):
        return False
    own = (emp.state or "").strip()
    if own:   # a State HR picked always decides, whatever the company's address says
        return (work_state.STATES.get(own.lower()) or own.upper()) == "CA"
    found = work_state.resolve(db, emp, ctx)
    if found["source"] in ("site", "punches", "location"):   # where they actually work outranks an address
        return found["state"] == "CA"
    street = work_state.state_from_address(getattr(emp, "street_address", "") or "")
    return (street or found["state"]) == "CA"


def link_for(db: Session, emp) -> str:
    """The share link this person opens in a new tab ('' = none, or a folder is set)."""
    link = url(db)
    return link if link.startswith("https://") and applies(db, emp) else ""


def folder_for(db: Session, emp) -> str:
    """The folder this person may read ('' = none)."""
    path = folder(db)
    return path if path and applies(db, emp) else ""


def files_for(db: Session, emp) -> list | None:
    """The handbook folder's files for this person - its own files, then those
    of each subfolder (one level, as My Documents lists a person's folder).
    [] = not theirs to see; None = Egnyte did not answer.
    shortcut: read from Egnyte on every Workday visit, add a short cache if the handbook's audience grows past a few dozen people."""
    path = folder_for(db, emp)
    if not path:
        return []
    import egnyte_wiring as wiring
    groups = wiring.list_person_document_groups(path)
    if groups is None:
        return None
    return list(groups.get("rootFiles") or []) + [f for g in groups.get("folders") or [] for f in g.get("files") or []]


def may_read(db: Session, emp, path: str) -> bool:
    """May this person open this Egnyte file as part of the handbook?"""
    from services import egnyte as svc
    root = folder_for(db, emp)
    want = svc.norm(path)
    if not root or any(seg in (".", "..") for seg in want.split("/")):
        return False
    return want.startswith(svc.norm(root) + "/")
