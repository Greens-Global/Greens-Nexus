"""Certifications on a person's record (Neil, 12/10/2026: "building
certifications is good. I don't think we need a licenses section. Keep it
simple."; the Fingercheck comparison,
https://claude.ai/artifact/3XtVuqnYPHF1jM2pKFWVb3).

A certification is an HrDocument of kind "certificate" - the card or the
certificate itself is the file - with a NAME (`title`, "Forklift Operator")
and an expiry date when it has one. No table of its own, no list of what a
job requires, no licenses section, no second reminder setting.

ONE rule here, read by the person record's Certifications section (the list
route in routers/hr.py), the daily reminders (reminders.py) and the Records
Audit (hr_record_audit.py):

  - A certification's name is its title, else its file name (one filed
    before names existed, or added from an Ask HR attachment, reads by its
    file until HR names it).
  - The one filed LAST under a name is the live one. An older one with the
    same name is REPLACED: it stays on file as history, never rings and is
    never a Records Audit gap.
"""

import re

KIND = "certificate"
TITLE_MAX = 120

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def clean_title(raw) -> str:
    """A name as typed: spaces collapsed, at most TITLE_MAX characters."""
    return " ".join(str(raw or "").split())[:TITLE_MAX]


def clean_date(raw) -> str:
    """'' or a YYYY-MM-DD date; anything else is refused by the caller."""
    s = str(raw or "").strip()[:10]
    return s if not s or _DATE.match(s) else None


def name_of(doc) -> str:
    return clean_title(getattr(doc, "title", "")) or (doc.file_name or "Certification")


def _key(doc) -> str:
    return name_of(doc).lower()


def replaced_ids(docs) -> set:
    """Ids of the certifications a later one with the same name replaced.
    `docs` may hold several people's rows and any kind; only certificates of
    the same person and name are compared."""
    last = {}
    for d in docs:
        if d.kind != KIND:
            continue
        k = (d.employee_id, _key(d))
        cur = last.get(k)
        if cur is None or (d.created_at or "", d.id) > (cur.created_at or "", cur.id):
            last[k] = d
    return {d.id for d in docs if d.kind == KIND and last.get((d.employee_id, _key(d))) is not d}


def _phrase(name: str) -> str:
    """"Forklift Operator certification" - but never "CPR Certification certification"."""
    return name if "certif" in name.lower() else f"{name} certification"


def reminder_words(doc, person: str, days: int, us_day: str) -> dict:
    """The bell's words for a certification `days` away (0 = today):
    {title, others, own} - `others` for HR and the manager, `own` for the
    person, who is asked to send the renewed card through Ask HR."""
    what = _phrase(name_of(doc))
    when = "expires today" if days == 0 else f"expires in {days} day{'s' if days != 1 else ''} ({us_day})"
    return {
        "title": "Certification Expires Today" if days == 0 else "Certification Expiring",
        "others": f"{person}'s {what} {when}.",
        "own": f"Your {what} {when}. Send HR the renewed card through Ask HR.",
    }
