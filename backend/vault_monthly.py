"""Passwords - the monthly audit export, sent by itself (Ankush, 12/08/2026).

Export for an Audit was a button someone had to remember. On the first daily
run of a month, everyone who manages Passwords gets last month's file by
email with a short summary of what happened: how many logins were added,
changed, moved to the trash and deleted for good. The same counts are a bell
and the sentence on Activity (GET /credvault/summary).

This file is the pure part: the month's dates, the counts over log rows and
the workbook. routers/credvault.monthly_audit owns who gets it and what each
person may see (the company walls), and sends it. Never a password: the file
holds what Export for an Audit holds, plus the month's activity.
"""
from datetime import date
from io import BytesIO

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PERSONAL = "personal"     # vault_access_logs.loc on a Personal Vault row - never counted
MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December")


def month_of(day: date) -> tuple:
    """(first day, first day of the next month, "December 2026") - ISO days, the end exclusive."""
    nxt = date(day.year + (day.month == 12), day.month % 12 + 1, 1)
    return date(day.year, day.month, 1).isoformat(), nxt.isoformat(), f"{MONTHS[day.month - 1]} {day.year}"


def month_before(day: date) -> tuple:
    return month_of(date(day.year - (day.month == 1), (day.month - 2) % 12 + 1, 1))


def _imported(name: str) -> int:
    """An import is one log row named "12 credentials"."""
    head = (name or "").split(" ")[0]
    return int(head) if head.isdigit() else 1


def summary(rows) -> dict:
    """Counts over vault_access_logs rows. `changed` and `passwords` are logins,
    not edits: a login saved five times in the month changed once."""
    out = {"added": 0, "changed": 0, "passwords": 0, "trashed": 0, "deleted": 0, "recovered": 0, "shared": 0, "opened": 0}
    changed, rotated = set(), set()
    for r in rows:
        if (r.loc or "") == PERSONAL:
            continue
        a = r.action or ""
        if a == "Created":
            out["added"] += 1
        elif a == "Imported":
            out["added"] += _imported(r.cred_name)
        elif a in ("Edited", "Transferred"):
            if not r.detail:
                continue                      # a save that changed nothing is not a change
            changed.add(r.cred_id or r.id)
            if any((d or {}).get("field") == "Password" for d in (r.detail or [])):
                rotated.add(r.cred_id or r.id)
        elif a == "Removed":
            out["trashed"] += 1
        elif a == "Deleted Permanently":
            out["deleted"] += 1
        elif a == "Recovered":
            out["recovered"] += 1
        elif a in ("Shared", "Shared Outside"):
            out["shared"] += 1
        elif a in ("Revealed", "Copied"):
            out["opened"] += 1
    out["changed"], out["passwords"] = len(changed), len(rotated)
    return out


def words(s: dict) -> str:
    """"12 added - 30 changed (8 with a new password) - 2 moved to the trash"; a count at zero is left out."""
    parts = [
        s["added"] and f"{s['added']} added",
        s["changed"] and f"{s['changed']} changed" + (f" ({s['passwords']} with a new password)" if s["passwords"] else ""),
        s["trashed"] and f"{s['trashed']} moved to the trash",
        s["deleted"] and f"{s['deleted']} deleted for good",
        s["recovered"] and f"{s['recovered']} recovered",
        s["shared"] and f"{s['shared']} shared",
    ]
    return " - ".join(p for p in parts if p) or "no login was added, changed or deleted"


def _cell(v):
    """What a person typed (a login's name, a note of what changed) as a cell
    that is only ever text: a control character openpyxl refuses is dropped -
    one must not void the month's file - and a value Excel would run as a
    formula ("=HYPERLINK(...)") gets a leading apostrophe, which Excel shows
    as plain text."""
    if not isinstance(v, str):
        return v
    v = ILLEGAL_CHARACTERS_RE.sub("", v)
    return "'" + v if v[:1] in ("=", "+", "-", "@") else v


def _sheet(wb, title: str, headers: list, rows: list) -> None:
    ws = wb.create_sheet(title)
    ws.append(headers)
    for cell in ws[1]:
        cell.font = Font(bold=True)
    for r in rows:
        ws.append([_cell(r.get(h, "")) for h in headers])
    for i, h in enumerate(headers, start=1):
        ws.column_dimensions[get_column_letter(i)].width = 44 if h in ("Who Can Open", "Details", "Health") else 24
    ws.freeze_panes = "A2"


LOGIN_HEADERS = ["Name", "Company", "Department", "Type", "Tier", "Owner", "Backup Owner", "Who Can Open",
                 "Last Rotated", "Rotate Every (Days)", "Expires", "Health"]
ACTIVITY_HEADERS = ["When (Pacific)", "Who", "Action", "Login", "Department", "Details"]


def workbook(label: str, s: dict, logins: list, activity: list) -> bytes:
    """Summary, Who Can Open What, Activity - rows are dicts keyed by the headers above."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Summary"
    ws.append([f"Passwords - {label}"])
    ws["A1"].font = Font(bold=True, size=14)
    ws.append([])
    for name, n in (("Added", s["added"]), ("Changed", s["changed"]), ("New Passwords", s["passwords"]),
                    ("Moved to the Trash", s["trashed"]), ("Deleted for Good", s["deleted"]), ("Recovered", s["recovered"]),
                    ("Shared", s["shared"]), ("Opened or Copied", s["opened"])):
        ws.append([name, n])
    ws.append([])
    ws.append(["Logins at the End of the Month", len(logins)])
    ws.append(["Need Attention", sum(1 for r in logins if r.get("Health") not in ("", "Healthy"))])
    ws.append(["No Backup Owner", sum(1 for r in logins if not r.get("Backup Owner"))])
    ws.column_dimensions["A"].width = 34
    _sheet(wb, "Who Can Open What", LOGIN_HEADERS, logins)
    _sheet(wb, "Activity", ACTIVITY_HEADERS, activity)
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()
