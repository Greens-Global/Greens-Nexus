"""A person's numbers beyond the mobile and the work phone (Neil, 12/24/2026:
"if someone has multiple numbers, there's no place to provision those").

`nexus_employees.other_phones` = [{kind, number, hrOnly}]. The mobile
(`phone`) stays the one sign-in codes and texts go to and the work phone
(`office_phone`) the one Outlook shows - Microsoft 365 holds one of each, so
these stay in Nexus. An HR Only number is read by HR and the person, never by
the Contact Directory or a manager's view of their team."""
import re

KINDS = ("Work Mobile", "Direct Line", "Personal Mobile", "WhatsApp", "Home", "Other")
MOST = 10


def clean(rows) -> list:
    """What may be stored; a blank row is left out. Raises ValueError with the
    words to show."""
    out, seen = [], set()
    for r in rows or []:
        number = " ".join(str((r or {}).get("number") or "").split())
        if not number:
            continue
        kind = r.get("kind") if r.get("kind") in KINDS else "Other"
        digits = re.sub(r"\D", "", number)
        if not 6 <= len(digits) <= 17 or len(number) > 40:
            raise ValueError(f"{number[:40]} is not a phone number.")
        if digits in seen:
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
