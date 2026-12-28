"""Microsoft 365 contact info, kept in step with People both ways (Neil, 10/07).

"We should be able to select office, office phone, have all of these fields
inside Nexus and change it there and it updates [in Microsoft 365]. Change it
in MS, it updates in Nexus. It's a two-way sync." HR keeps people's details in
Nexus; IT should not have to edit them in the M365 admin center.

The fields are the M365 admin center's contact and job info, minus fax:
mobile phone, office phone, office, street address, city, state, ZIP,
country or region, job title and department.

How a change is told apart from a difference - a three-way merge per field.
`NexusEmployee.m365_sync["base"]` holds each field as Microsoft 365 last had
it (the common ancestor):
  - M365 moved off the base and Nexus did not  -> M365's value comes into Nexus
  - Nexus moved off the base (M365 did or not) -> Nexus's value goes to M365;
    when both moved, Nexus wins - HR is the source of truth for people
  - no base yet (first sync) -> an empty Nexus field takes M365's value, a
    filled one is pushed
Writes to Entra follow the same switch as every other one
(hr._entra_writes_enabled - production only); pulling is allowed everywhere.
Nothing here runs on the event loop: the loop hands each pass to a thread.
"""
import asyncio
import json
from datetime import datetime, timezone

import httpx

from countries import country_code, country_name
import job_switch

SYNC_EVERY_SEC = 15 * 60

# (Nexus column, Graph user property)
FIELDS = (
    ("phone", "mobilePhone"),
    ("office_phone", "businessPhones"),
    ("location", "officeLocation"),
    ("street_address", "streetAddress"),
    ("city", "city"),
    ("state", "state"),
    ("postal_code", "postalCode"),
    ("country", "country"),
    ("job_title", "jobTitle"),
    ("department", "department"),
)
CONTACT_COLUMNS = frozenset(f for f, _ in FIELDS)
_SELECT = "id," + ",".join(a for _, a in FIELDS)
_SELECT_ALL = _SELECT + ",mail,userPrincipalName,displayName,givenName,surname"   # what link_new matches on
LABELS = {"phone": "Mobile phone", "office_phone": "Office phone", "location": "Office",
          "street_address": "Street address", "city": "City", "state": "State or province",
          "postal_code": "ZIP or postal code", "country": "Country or region",
          "job_title": "Job title", "department": "Department"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clean(v) -> str:
    return " ".join(str(v or "").split())


def remote_value(g: dict, attr: str) -> str:
    """A Graph user's property in Nexus's shape."""
    if attr == "businessPhones":
        phones = g.get("businessPhones") or []
        return _clean(phones[0]) if phones else ""
    if attr == "country":
        raw = _clean(g.get("country"))
        return country_code(raw) or raw   # an unknown name stays as typed
    return _clean(g.get(attr))


def local_value(emp, field: str) -> str:
    """A Nexus field as it would read in Microsoft 365."""
    v = _clean(getattr(emp, field, ""))
    if field == "job_title":
        from routers.hr import _m365_job_title   # levels stay in Nexus, never in Entra
        return _clean(_m365_job_title(v))
    if field == "country":
        return v.upper()
    return v


def graph_value(field: str, value: str):
    """A Nexus value as Graph wants it. Empty clears the property."""
    if field == "office_phone":
        return [value] if value else []
    if field == "country":
        return (country_name(value) or value) if value else None
    return value or None


def _state(emp) -> dict:
    return emp.m365_sync if isinstance(emp.m365_sync, dict) else {}


def _base(emp) -> dict:
    b = _state(emp).get("base")
    return dict(b) if isinstance(b, dict) else {}


def _save_state(emp, base: dict, error: str = "") -> None:
    # A new dict, so SQLAlchemy sees the JSON column change.
    emp.m365_sync = {**_state(emp), "base": base, "at": _now(), "error": error[:300]}


def merge(emp, g: dict) -> tuple[dict, set]:
    """Apply what changed in Microsoft 365 to `emp`; say what Nexus must push.
    Returns ({field: (old, new)} pulled into Nexus, {fields to push})."""
    base = _base(emp)
    pulled, to_push = {}, set()
    for field, attr in FIELDS:
        r = remote_value(g, attr)
        loc = local_value(emp, field)
        if r == loc:
            base[field] = r
            continue
        b = base.get(field)
        if b is None:   # first sync: fill an empty Nexus field, otherwise Nexus wins
            m365_moved, nexus_moved = (not loc and bool(r)), bool(loc)
        else:
            m365_moved, nexus_moved = r != b, loc != b
        if m365_moved and not nexus_moved:
            if field == "country" and r and len(r) != 2:
                continue   # a country Nexus has no code for - leave Nexus as is
            old = getattr(emp, field, "") or ""
            setattr(emp, field, r)
            pulled[field] = (old, r)
            base[field] = r
        elif nexus_moved:
            to_push.add(field)
    _save_state(emp, base)
    return pulled, to_push


# Graph's "sensitive" user properties: an app (User.ReadWrite.All) may not set
# them on an account that holds an Entra admin role - the whole PATCH is refused
# with Authorization_RequestDenied. Of the seven, these two are the only ones
# Nexus sends; everything else (name, title, department, office, address) an
# app may write on anyone (Neil, 12/23/2026: saving his own record failed).
ADMIN_LOCKED = ("mobilePhone", "businessPhones")
ADMIN_LOCKED_NOTE = ("Microsoft lets only an Entra admin change the phone numbers of an account "
                     "that holds an admin role - change them in the Entra admin center.")


def patch_user(token: str, m365_id: str, payload: dict) -> list:
    """PATCH the Entra user. When Microsoft refuses because the account holds an
    admin role, send the rest again without the phones. Returns the attributes
    left out (empty = all of it landed); raises when the rest is refused too."""
    def send(body):
        return httpx.patch(f"https://graph.microsoft.com/v1.0/users/{m365_id}",
                           headers={"Authorization": f"Bearer {token}"}, json=body, timeout=20)
    r = send(payload)
    if r.is_success:
        return []
    locked = [a for a in ADMIN_LOCKED if a in payload]
    if r.status_code == 403 and "Authorization_RequestDenied" in r.text and locked:
        rest = {k: v for k, v in payload.items() if k not in ADMIN_LOCKED}
        if not rest:
            return locked
        r = send(rest)
        if r.is_success:
            return locked
    raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")


def push(token: str, emp, fields) -> list:
    """PATCH these fields onto the person's Entra account - an emptied field
    clears it there too - and record the ones that landed as the new base (an
    admin's phones stay waiting, with the reason). Raises on failure."""
    fields = [f for f in fields if f in CONTACT_COLUMNS]
    if not fields:
        return []
    payload = {}
    for field, attr in FIELDS:
        if field in fields:
            payload[attr] = graph_value(field, local_value(emp, field))
    left_out = patch_user(token, emp.m365_id, payload)
    landed = [f for f, a in FIELDS if f in fields and a not in left_out]
    base = _base(emp)
    for f in landed:
        base[f] = local_value(emp, f)
    _save_state(emp, base, ADMIN_LOCKED_NOTE if left_out else "")
    return [a for f, a in FIELDS if f in landed]


def fetch_user(token: str, m365_id: str) -> dict:
    r = httpx.get(f"https://graph.microsoft.com/v1.0/users/{m365_id}?$select={_SELECT}",
                  headers={"Authorization": f"Bearer {token}"}, timeout=20)
    if not r.is_success:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return r.json()


def _fetch_all(token: str) -> dict:
    out, url = {}, f"https://graph.microsoft.com/v1.0/users?$select={_SELECT_ALL}&$top=999"
    while url:
        r = httpx.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=30)
        if not r.is_success:
            raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
        data = r.json()
        for g in data.get("value", []):
            if g.get("id"):
                out[g["id"].lower()] = g
        url = data.get("@odata.nextLink")
    return out


def _audit(db, emp, pulled: dict) -> None:
    from models import AuditLog
    db.add(AuditLog(timestamp=_now(), user_email="microsoft365-sync", user_role="system",
                    action="Updated from Microsoft 365", resource_type="employee", resource_id=emp.id,
                    details=json.dumps({"employee": emp.work_email,
                                        "changes": {k: [str(a)[:120], str(b)[:120]] for k, (a, b) in pulled.items()}})[:4000]))


def sync_one(db, token: str, emp, g: dict, writes: bool) -> dict:
    """Merge one person and push what Nexus owns. Commits nothing."""
    pulled, to_push = merge(emp, g)
    if pulled:
        emp.updated_at = _now()
        _audit(db, emp, pulled)
    pushed, error = [], ""
    if to_push and writes:
        try:
            pushed = push(token, emp, to_push)
        except Exception as e:   # noqa: BLE001 - recorded on the row, the run goes on
            error = str(e)[:300]
            _save_state(emp, _base(emp), error)
    return {"pulled": sorted(pulled), "pushed": pushed, "error": error,
            "waiting": sorted(to_push) if not writes else []}


def sync_person(db, emp) -> dict:
    """One person, now (the People profile's Refresh). Commits."""
    from routers.hr import _entra_writes_enabled, _graph_token
    if not (emp.m365_id or "").strip():
        return {"pulled": [], "pushed": [], "error": "Not linked to a Microsoft 365 account."}
    token = _graph_token()
    out = sync_one(db, token, emp, fetch_user(token, emp.m365_id), _entra_writes_enabled())
    db.commit()
    sync_photos(db, token, [emp])
    return out


def sync_all() -> dict:
    """Every linked person. Synchronous - run it off the event loop."""
    if job_switch.off("m365_contact_sync"):   # Workflows > Automations switch
        return {"checked": 0, "pulled": 0, "pushed": 0, "failed": 0}
    from database import SessionLocal
    from models import NexusEmployee
    from routers.hr import _entra_writes_enabled, _graph_token
    db = SessionLocal()
    stats = {"checked": 0, "pulled": 0, "pushed": 0, "failed": 0}
    try:
        people = db.query(NexusEmployee).all()
        if not people:
            return stats
        token = _graph_token()
        remote = _fetch_all(token)
        link_new(db, people, remote)
        emps = [e for e in people if (e.m365_id or "").strip() and (e.status or "") != "offboarded"]
        writes = _entra_writes_enabled()
        for emp in emps:
            g = remote.get((emp.m365_id or "").lower())
            if not g:
                continue   # account gone - the directory sync owns unlinking
            stats["checked"] += 1
            try:
                r = sync_one(db, token, emp, g, writes)
                stats["pulled"] += bool(r["pulled"])
                stats["pushed"] += bool(r["pushed"])
                stats["failed"] += bool(r["error"])
                db.commit()
            except Exception as e:   # noqa: BLE001 - one person never stops the rest
                db.rollback()
                stats["failed"] += 1
                print(f"[m365-contact] {emp.work_email}: {type(e).__name__}: {str(e)[:200]}")
        stats["photos"] = sync_photos(db, token, emps)
        return stats
    finally:
        db.close()


def link_new(db, people, remote: dict) -> int:
    """Link a person to their Microsoft 365 account by work email (12/28/2026).
    Only the two-way sync button did this, so anyone added after its last press
    got no photo and no contact sync. An exact, unambiguous email match on a
    company domain only; never someone removed from Nexus, a shared mailbox or
    an account another person already holds. Commits."""
    from models import HrRemovedIdentity
    from routers.hr import _entity_domain_map, _in_company_domain, _is_non_person, _primary_addr
    waiting = [e for e in people if not (e.m365_id or "").strip() and (e.work_email or "").strip()
               and (e.status or "") != "offboarded"]
    if not waiting:
        return 0
    domains = tuple(_entity_domain_map(db))
    removed = db.query(HrRemovedIdentity).all()
    taken = {(e.m365_id or "").lower() for e in people} | {(t.m365_id or "").lower() for t in removed}
    gone = {(t.work_email or "").lower() for t in removed}
    accounts, holders = {}, {}
    for gid, g in remote.items():
        accounts.setdefault(_primary_addr(g), []).append((gid, g))
    for e in people:
        if (e.status or "") != "offboarded":
            holders[(e.work_email or "").strip().lower()] = holders.get((e.work_email or "").strip().lower(), 0) + 1
    linked = 0
    for emp in waiting:
        addr = emp.work_email.strip().lower()
        found = accounts.get(addr, [])
        if len(found) != 1 or holders[addr] != 1 or addr in gone or not _in_company_domain(addr, domains):
            continue
        gid, g = found[0]
        if gid in taken or _is_non_person(g):
            continue
        emp.m365_id = g["id"]
        emp.updated_at = _now()
        _audit(db, emp, {"m365_id": ("", g["id"])})
        linked += 1
    db.commit()
    return linked


# Photos: a new picture in Microsoft 365 replaces the one in Nexus within a pass
# (12/28/2026; before, only a person with no picture was ever filled in).
# m365_sync["photo"] is the tag of the Microsoft photo last seen, so a photo
# uploaded in Nexus stays until the Microsoft one actually changes.
PHOTOS_PER_PASS = 25


def _photo_tags(token: str, emps) -> dict:
    """{m365 id: tag} for everyone who has a Microsoft photo, 20 to a request."""
    out = {}
    for i in range(0, len(emps), 20):   # Graph's $batch limit
        chunk = emps[i:i + 20]
        r = httpx.post("https://graph.microsoft.com/v1.0/$batch",
                       headers={"Authorization": f"Bearer {token}"}, timeout=30,
                       json={"requests": [{"id": str(n), "method": "GET", "url": f"/users/{e.m365_id}/photo"}
                                          for n, e in enumerate(chunk)]})
        if not r.is_success:
            raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
        for a in r.json().get("responses", []):
            tag = (a.get("body") or {}).get("@odata.mediaEtag") if a.get("status") == 200 else ""
            if tag:
                out[chunk[int(a["id"])].m365_id] = tag
            elif a.get("status") not in (200, 404):   # 404 = no photo set
                print(f"[m365-contact] photo check {chunk[int(a['id'])].work_email}: Graph {a.get('status')}")
    return out


def sync_photos(db, token: str, emps) -> int:
    """Bring in new and changed Microsoft photos. Commits; never raises."""
    import avatar_files
    from routers.hr import pull_entra_photo
    try:
        tags = _photo_tags(token, emps)
    except Exception as e:   # noqa: BLE001 - photos never fail the contact sync
        print(f"[m365-contact] photo check failed: {type(e).__name__}: {str(e)[:200]}")
        return 0
    done = 0
    for emp in emps:
        tag, seen, old = tags.get(emp.m365_id), _state(emp).get("photo"), (emp.photo_url or "").strip()
        if not tag or (old and seen == tag):
            continue
        try:
            # A picture from before tags were kept may be the person's own Nexus
            # upload: note the Microsoft one, replace it only when that changes.
            if not (old and not seen):
                if done >= PHOTOS_PER_PASS:
                    break
                if pull_entra_photo(emp, token) != "updated":
                    print(f"[m365-contact] photo {emp.work_email}: could not be copied, trying again next pass")
                    db.rollback()
                    continue
                done += 1
            emp.m365_sync = {**_state(emp), "photo": tag}
            db.commit()
            if old and emp.photo_url != old:
                avatar_files.forget(db, old, emp.id)
        except Exception as e:   # noqa: BLE001 - one person never stops the rest
            db.rollback()
            print(f"[m365-contact] photo {emp.work_email}: {type(e).__name__}: {str(e)[:200]}")
    return done


async def m365_contact_sync_loop():
    """Every 15 minutes (deployed worker only, main.py)."""
    while True:
        try:
            s = await asyncio.to_thread(sync_all)
            if s.get("pulled") or s.get("pushed") or s.get("failed"):
                print(f"[m365-contact] {s}")
        except Exception as e:   # noqa: BLE001
            print(f"[m365-contact] pass failed: {type(e).__name__}: {e}")
        await asyncio.sleep(SYNC_EVERY_SEC)
