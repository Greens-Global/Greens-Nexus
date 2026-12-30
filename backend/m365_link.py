"""A People record and the Microsoft 365 account it already has (Neil, 12/28/2026).

"Why does provision button come up if they are already provisioned?" Because
the button asked one thing - is this record LINKED to a Microsoft account -
when the question is whether the person HAS one. Accounts made in the
Microsoft admin center are not linked until someone runs the directory sync
(Settings > Tools), so Provision stood on people it could only fail on: three
of its four production runs ended in "already exists".

This module answers the real question for one person:

    account(db, emp)   what stands at their work address in Microsoft 365
    link(db, emp, by)  join the record to that account, when a person asks

A link is always a person's own press, never a pass that runs by itself: the
link also starts the two-way contact sync of their title, department, phones
and address (m365_profile_sync), which is why the automatic link of
12/28/2026 was taken out the same day (Pranshu) - and Neil, asked, said
"Keep it as a press." `preview` says what that
first sync will move each way, so whoever links sees it before they press.

Everything here calls Microsoft Graph: call it from a sync route (FastAPI
runs those in a thread), never from the event loop.
"""
from datetime import datetime, timezone
from types import SimpleNamespace
import json

import httpx
from sqlalchemy import func, or_

import m365_profile_sync

_GRAPH = "https://graph.microsoft.com/v1.0"
# userType / accountEnabled say what KIND of account stands at the address
# (People review, 12/29/2026): a guest is never linked. A disabled account is
# still a person's (the directory sync lists one as Inactive), so it links.
_SELECT = ("id,mail,userPrincipalName,displayName,givenName,surname,userType,accountEnabled,"
           + ",".join(a for _, a in m365_profile_sync.FIELDS))

# What account() answers.
LINKED = "linked"        # the record already carries an account
NOT_STAFF = "not_staff"  # a guest, an outside record or someone who left: no company account to make or link
NONE = "none"            # nothing at the address: Provision can create it
FOUND = "found"          # one account, a person's, nobody else's: it can be linked
BLOCKED = "blocked"      # something stands at the address that cannot be linked - `reason` says what


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def lookup(token: str, addr: str) -> list:
    """Every Microsoft 365 account whose mail or sign-in is this address."""
    addr = (addr or "").strip().lower()
    if not addr:
        return []
    quoted = addr.replace("'", "''")
    r = httpx.get(f"{_GRAPH}/users", headers={"Authorization": f"Bearer {token}"},
                  params={"$filter": f"mail eq '{quoted}' or userPrincipalName eq '{quoted}'", "$select": _SELECT},
                  timeout=20)
    if not r.is_success:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return [g for g in r.json().get("value", []) if g.get("id")]


def guest(g: dict) -> bool:
    """An outside person invited into the tenant: Microsoft marks the account
    Guest and writes #EXT# into its sign-in name."""
    return (g.get("userType") or "").strip().lower() == "guest" or "#ext#" in (g.get("userPrincipalName") or "").lower()


def staff(emp) -> bool:
    """Someone a company account is made for: staff who are still here."""
    return (emp.identity_type or "internal") == "internal" and (emp.status or "") != "offboarded" \
        and not (getattr(emp, "deleted_at", "") or "")


def preview(emp, g: dict) -> dict:
    """What the first contact sync will move once this record is linked to
    `g`: the fields Microsoft 365 fills in here and the ones Nexus sends
    there. Worked out on a copy - the record is not touched."""
    copy = SimpleNamespace(m365_sync={}, **{f: getattr(emp, f, "") or "" for f, _ in m365_profile_sync.FIELDS})
    pulled, to_push = m365_profile_sync.merge(copy, g)
    order = [f for f, _ in m365_profile_sync.FIELDS]
    return {"fromMicrosoft": [f for f in order if f in pulled], "toMicrosoft": [f for f in order if f in to_push]}


def account(db, emp, token: str = "", work_email: str = "") -> dict:
    """What stands in Microsoft 365 for this person. `work_email` is the
    address to look at when the record has none yet (a new hire's, typed in
    Provision). Returns {"state", "email", "reason", "account"} - `account`
    is the Graph user, for the caller's own use, never sent to the browser."""
    from models import HrRemovedIdentity, NexusEmployee
    from routers.hr import _graph_token, _is_non_person

    addr = ((emp.work_email or "").strip() or (work_email or "").strip()).lower()
    out = {"state": NONE, "email": addr, "reason": "", "account": None}
    if (emp.m365_id or "").strip():
        return {**out, "state": LINKED}
    if not staff(emp):
        return {**out, "state": NOT_STAFF}
    if not addr:
        return out
    found = lookup(token or _graph_token(), addr)
    if not found:
        return out
    if len(found) > 1:
        return {**out, "state": BLOCKED, "reason": f"More than one Microsoft 365 account uses {addr}. Settle that in the Microsoft admin center first."}
    g = found[0]
    if guest(g):
        return {**out, "state": BLOCKED,
                "reason": f"{addr} is a guest account in Microsoft 365 - an outside person invited in, not a company account."}
    if _is_non_person(g):
        return {**out, "state": BLOCKED,
                "reason": f"{addr} is a shared mailbox, a room or the account of someone who left in Microsoft 365 - not a person's account."}
    others = (db.query(NexusEmployee)
              .filter(NexusEmployee.id != emp.id,
                      or_(func.lower(NexusEmployee.m365_id) == g["id"].lower(), func.lower(NexusEmployee.work_email) == addr))
              .all())
    held = next((o for o in others if (o.m365_id or "").lower() == g["id"].lower()), None)
    if held:
        # Not by name: the other person may be in a company this caller cannot see.
        return {**out, "state": BLOCKED, "reason": "That Microsoft 365 account is already linked to another person in Nexus."}
    if any((o.status or "") != "offboarded" and not (o.deleted_at or "") for o in others):
        return {**out, "state": BLOCKED, "reason": f"Two people in Nexus use {addr}. Correct the work email on one of them first."}
    # Someone taken out of Nexus on purpose and added again by hand is a
    # deliberate re-add: link() clears the old mark, as adding a person does.
    out["removed"] = [t.id for t in db.query(HrRemovedIdentity).all()
                      if (t.m365_id or "").lower() == g["id"].lower() or (t.work_email or "").lower() == addr]
    return {**out, "state": FOUND, "account": g}


def public(found: dict, emp) -> dict:
    """account()'s answer as the browser gets it."""
    out = {"state": found["state"], "email": found["email"], "reason": found["reason"]}
    if found["state"] == FOUND:
        out["sync"] = preview(emp, found["account"])
    return out


def link(db, emp, by: str, work_email: str = "") -> dict:
    """Join this record to the account at its work address and bring the two
    in step once. Raises ValueError with the reason when it cannot. Commits."""
    from models import AuditLog, HrRemovedIdentity
    from routers.hr import _graph_token, adopt_pending_pay

    token = _graph_token()
    found = account(db, emp, token, work_email)
    if found["state"] == LINKED:
        raise ValueError("They are already linked to a Microsoft 365 account.")
    if found["state"] == NOT_STAFF:
        raise ValueError("Only current staff are linked to a company Microsoft 365 account.")
    if found["state"] == NONE:
        raise ValueError(f"No Microsoft 365 account uses {found['email']}." if found["email"]
                         else "They have no work email to look for. Add it to their record first.")
    if found["state"] == BLOCKED:
        raise ValueError(found["reason"])
    g = found["account"]
    emp.m365_id = g["id"]
    if not (emp.work_email or "").strip():
        emp.work_email = found["email"]
        adopt_pending_pay(db, emp, by)
    emp.updated_at = _now()
    if found.get("removed"):
        db.query(HrRemovedIdentity).filter(HrRemovedIdentity.id.in_(found["removed"])).delete(synchronize_session=False)
    db.add(AuditLog(timestamp=_now(), user_email=by, user_role="", action="Linked to Microsoft 365",
                    resource_type="employee", resource_id=emp.id,
                    details=json.dumps({"employee": emp.work_email, "account": g["id"]})))
    db.commit()
    # The first sync, now, so the person who linked sees what moved. A failure
    # here leaves the link: the 15-minute pass tries again.
    try:
        from routers.hr import _entra_writes_enabled
        result = m365_profile_sync.sync_one(db, token, emp, g, _entra_writes_enabled())
        db.commit()
        m365_profile_sync.sync_photos(db, token, [(emp, emp.m365_id)])
    except Exception as e:   # noqa: BLE001 - the link stands
        db.rollback()
        result = {"pulled": [], "pushed": [], "error": str(e)[:200], "waiting": []}
    return result
