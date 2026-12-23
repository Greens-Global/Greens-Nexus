"""Write the phone numbers already in HR the way new ones are kept -
"+1 (555) 123-4567", "+91 98765 43210" (Neil, 12/22/2026). People (mobile,
office, emergency contact) and hiring candidates only; accounting is never
read. Nothing runs this on its own.

A number is changed only when it is plainly a US or an Indian one: written
with its country code, or ten digits for someone whose own country (else
their company's) is known. Anything else - an extension, two numbers, a
missing digit - is listed and left for a person to fix. So is a guess the
data argues with (both found on dev, 12/22/2026): a number on a US record
that is someone's Indian number elsewhere, and one written the US way
(951-633-4334) on an India record.

    python phone_cleanup.py            # dry run: prints before -> after
    python phone_cleanup.py --apply    # writes it

Uses DATABASE_URL like the app. Take a backup first.
"""
import argparse
import re

import database
from models import HrCandidate, HrEntity, NexusEmployee


US_SHAPE = re.compile(r"\(?\d{3}\)?[\s.\-]*\d{3}[\s.\-]+\d{4}")


def tidy(raw: str, country: str = "", indian: frozenset = frozenset()) -> str:
    """The number formatted, or '' when it is not certain what it is."""
    text = str(raw or "").strip()
    if not re.fullmatch(r"\+?[\d\s().\-]+", text):
        return ""
    d = re.sub(r"\D", "", text)
    if text.startswith("+"):
        code = "1" if len(d) == 11 and d[0] == "1" else "91" if len(d) == 12 and d.startswith("91") else ""
    elif len(d) == 10:
        code = {"US": "1", "CA": "1", "IN": "91"}.get(country, "")
        if (code == "1" and d in indian) or (code == "91" and US_SHAPE.fullmatch(text)):
            return ""
    else:
        code = "1" if len(d) == 11 and d[0] == "1" else "91" if len(d) == 12 and d.startswith("91") else ""
    n = d[-10:]
    if code == "1" and n[0] in "23456789":
        return f"+1 ({n[:3]}) {n[3:6]}-{n[6:]}"
    if code == "91" and n[0] in "6789":
        return f"+91 {n[:5]} {n[5:]}"
    return ""


def run(db, apply: bool = False) -> tuple:
    """(changed, left) as [(who, field, before, after)] - `after` is '' in left."""
    companies = {e.id: (e.country or "").upper() for e in db.query(HrEntity).all()}
    changed, left = [], []
    people = db.query(NexusEmployee).order_by(NexusEmployee.first_name).all()
    candidates = db.query(HrCandidate).order_by(HrCandidate.first_name).all()

    def country_of(row):
        return (getattr(row, "country", "") or "").upper() or companies.get(row.company, "")

    # Every number already known to be an Indian one, whoever's record it is on.
    indian = frozenset(re.sub(r"\D", "", p)[-10:] for p in (tidy(r.phone, country_of(r)) for r in [*people, *candidates])
                       if p.startswith("+91"))

    def one(who, field, raw, country):
        if not str(raw or "").strip():
            return None
        new = tidy(raw, country, indian)
        if new != raw:
            (changed if new else left).append((who, field, raw, new))
        return new or None

    for e in people:
        who, country = f"{e.first_name} {e.last_name}".strip(), country_of(e)
        for field in ("phone", "office_phone"):
            new = one(who, field, getattr(e, field), country)
            if apply and new:
                setattr(e, field, new)
        emergency = (e.personal or {}).get("emergency")
        new = one(who, "emergency phone", emergency.get("phone"), country) if isinstance(emergency, dict) else None
        if apply and new:
            e.personal = {**e.personal, "emergency": {**emergency, "phone": new}}
    for c in candidates:
        new = one(f"{c.first_name} {c.last_name} (candidate)", "phone", c.phone, country_of(c))
        if apply and new:
            c.phone = new
    if apply:
        db.commit()
    return changed, left


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="write it (default: dry run)")
    args = ap.parse_args()
    db = database.SessionLocal()
    try:
        changed, left = run(db, args.apply)
        print(f"{len(changed)} number(s) {'changed' if args.apply else 'to change (dry run)'}:")
        for who, field, before, after in changed:
            print(f"  {who} - {field}: {before} -> {after}")
        print(f"{len(left)} left as they are, for a person to check:")
        for who, field, before, _ in left:
            print(f"  {who} - {field}: {before}")
    finally:
        db.close()


if __name__ == "__main__":
    main()
