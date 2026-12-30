"""A person's numbers beyond the mobile and the work phone (Neil, 12/24/2026:
"if someone has multiple numbers, there's no place to provision those").

`nexus_employees.other_phones` = [{kind, number, hrOnly}]. The mobile
(`phone`) stays the one sign-in codes and texts go to and the work phone
(`office_phone`) the one Outlook shows - Microsoft 365 holds one of each, so
these stay in Nexus. An HR Only number is read by HR and the person, never by
the Contact Directory or a manager's view of their team.

Each number is kept in the one standard form (Neil, 12/29/2026,
phone_format.py): "+1 (555) 123-4567", "+91 98765 43210"."""
import re

from phone_format import same_number, standard

KINDS = ("Work Mobile", "Direct Line", "Personal Mobile", "WhatsApp", "Home", "Other")
MOST = 10


def clean(rows, country: str = "") -> list:
    """What may be stored; a blank row is left out. Raises ValueError with the
    words to show. `country` is the person's (their own, else their
    company's): ten digits typed with no code are an Indian number for someone
    in India and a US one otherwise. A number that is not plainly one number -
    an extension, say - is kept as typed."""
    out, seen = [], set()
    for r in rows or []:
        number = " ".join(str((r or {}).get("number") or "").split())
        if not number:
            continue
        kind = r.get("kind") if r.get("kind") in KINDS else "Other"
        digits = re.sub(r"\D", "", number)
        if not 6 <= len(digits) <= 17 or len(number) > 40:
            raise ValueError(f"{number[:40]} is not a phone number.")
        number = standard(number, country)
        digits = re.sub(r"\D", "", number)
        # The same number twice, however each was typed, is kept once.
        if digits in seen or any(same_number(number, o["number"], country) for o in out):
            continue
        seen.add(digits)
        out.append({"kind": kind, "number": number, "hrOnly": bool(r.get("hrOnly"))})
    if len(out) > MOST:
        raise ValueError(f"{MOST} other numbers at most.")
    return out


def of(emp) -> list:
    return list(emp.other_phones or [])


def shared(rows) -> list:
    """The ones everybody may see, with no mark that others exist."""
    return [{"kind": r["kind"], "number": r["number"]} for r in rows or [] if not r.get("hrOnly")]
