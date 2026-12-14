"""Operations: the "Push to Cubby" switch and the ONLY Cubby write client.

History: Nexus pushed rate and rent changes to Cubby until Oct 20 2026, when
Visesh asked for nothing to be pushed (commit 09581600 removed it). Oct 21:
"we will keep the feature of pushing but keep it locked and we add a switch
somewhere under settings to turn it on". So the push paths are back, and every
one of them is behind ONE server-side setting:

  NexusSetting `ops_cubby_push` = {"on": bool}     default OFF

  Settings > Operations > Push to Cubby. Only Super Administrators (level 5)
  flip it (Neil, 12/09/2026; routers/ops_settings.py); every flip is an
  AuditLog row (action "ops_cubby_push_switched", who / when / from -> to).

OFF (the default): Nexus only reads from Cubby; staff enter changes in Cubby by
hand and mark them "Entered in Cubby". Every push route refuses (403, PUSH_OFF)
and `_write` below refuses BEFORE any HTTP is attempted, so no Cubby write can
leave the server even if a route forgot its own check.

WHO (Neil, 12/09/2026: "Build with a direct push but let's make it only
available to managers and above"): a push is a Manager and above BY TIER -
`may_push`, the one rule. An Operations grant at Full does not open it (a
grant never replaces a tier check); below Manager a person still marks a
change Entered in Cubby after typing it there. Every push route calls
`require_push(db, user)`, which checks the person first. Bulk rate and rent
changes go DIRECTLY through the API (this reverses the 11/17/2026 "import
file" line for rates and rent increases), one Cubby call per pricing group or
per lease so a refusal stays that row's.

WHERE (12/09/2026): only the PRODUCTION API writes rates and rents to Cubby
(`writes_allowed_here`: WEBSITE_SITE_NAME set and not a dev site). Dev and
a laptop read the same Cubby organization, so a push from them would change
real tenants' rent - they refuse before any HTTP, whatever the switch says.

EVERY WRITE IS READ BACK (12/09/2026, Neil: "it has to work perfectly 100% of
the time"): `read_leases` / `read_groups` read Cubby's own copy after a push,
and a route records a change as confirmed only when Cubby holds what was sent.
A call that timed out is UNKNOWN, never failed: it may have landed, so the
next step is a read, never a second send.

ON: pushes use CUBBY_MANAGER_API_KEY when it is set, else the sync's own
CUBBY_API_KEY, which carries every role for our organization (11/05/2026).
ON with no key at all = a clear 503 (WRITE_MISSING), no crash. Reads stay on ops_rate_mgmt._call, which still refuses anything that is
not a `*/search`; this module is the separate write path.

Blocking I/O - call the write helpers in a thread.
"""
from __future__ import annotations

import copy
import json
import os
from datetime import datetime, timezone

import httpx

import cubby

SETTINGS_KEY = "ops_cubby_push"
WRITE_KEY_ENV = "CUBBY_MANAGER_API_KEY"
# No separate Manager key set = the API key the sync already uses
# (CUBBY_API_KEY). Sagar, 11/05/2026: that key carries every role for our
# organization (Cubby's 07/31/2026 note: "You currently have all roles"), so
# it writes too. A Manager key, when one is set, still wins. Each kind of
# write stays behind its own switch (Push to Cubby; Close Tasks in Cubby).
READ_KEY_ENV = "CUBBY_API_KEY"


def _write_key() -> str:
    return (os.environ.get(WRITE_KEY_ENV, "").strip() or os.environ.get(READ_KEY_ENV, "").strip())
AUDIT_ACTION = "ops_cubby_push_switched"
DEFAULTS = {"on": False}

PUSH_OFF = ("Pushing to Cubby is turned off. Nexus only reads from Cubby: enter the change in Cubby by hand, "
            "then mark it Entered in Cubby here. A Super Administrator can turn pushing on under Settings > "
            "Operations.")
WRITE_MISSING = (f"Pushing to Cubby is turned on, but this server has no Cubby key "
                 f"({WRITE_KEY_ENV} or CUBBY_API_KEY). An administrator needs to add it; until then, enter the "
                 f"change in Cubby and mark it Entered in Cubby here.")


PUSH_LEVEL = 3      # Manager (Neil, 12/09/2026) - by tier only, never a grant
NOT_MANAGER = ("Only a Manager and above can push to Cubby. Enter the change in Cubby by hand and mark it "
               "Entered in Cubby here, or ask a manager to push it.")
ACTING_AS = ("Nothing goes to Cubby while you are acting as someone - exit Act As and push it as yourself.")
SCHEDULE_CHUNK = 50  # lease ids per read of Cubby's next possible rent change dates


NOT_HERE = ("Only the production Nexus pushes to Cubby. This server is a test or local copy and reads from "
            "Cubby only, so a push here would change real tenants. Push from nexus.greensglobal.com.")


def writes_allowed_here() -> bool:
    """True only on the production API (Azure sets WEBSITE_SITE_NAME; a name
    with "dev" in it is the dev API; none = a laptop). Tests patch this."""
    site = os.getenv("WEBSITE_SITE_NAME", "").strip().lower()
    return bool(site) and "dev" not in site


class PushOff(Exception):
    """A Cubby write was attempted while the switch is off. Nothing was sent."""


# ── The switch ───────────────────────────────────────────────────────────────

def _load(db) -> dict:
    import models
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTINGS_KEY).first()
    cfg = copy.deepcopy(DEFAULTS)
    meta = {"updatedBy": "", "updatedAt": ""}
    if row and row.value:
        try:
            saved = json.loads(row.value)
        except (TypeError, ValueError):
            saved = {}
        if isinstance(saved, dict) and isinstance(saved.get("on"), bool):
            cfg["on"] = saved["on"]
        meta = {"updatedBy": row.updated_by or "", "updatedAt": row.updated_at or ""}
    return {**cfg, **meta}


def get_state(db) -> dict:
    """{on, updatedBy, updatedAt}. Read fresh every time: a push decision must
    never come from a stale cache after someone turned the switch off."""
    return _load(db)


def is_on(db) -> bool:
    try:
        return bool(_load(db)["on"])
    except Exception:  # noqa: BLE001 - when in doubt, the switch is off
        return False


def write_configured() -> bool:
    """A Cubby key that may write is set: the Manager key, else the sync's own."""
    return bool(_write_key())


def may_push(user: dict | None) -> bool:
    """The one rule for WHO may push: a Manager and above, by tier - and never
    under Act As (12/09/2026: the tier and the record would be the target's,
    while the person changing real rents is someone else)."""
    if (user or {}).get("acting_as"):
        return False
    try:
        return int((user or {}).get("level") or 0) >= PUSH_LEVEL
    except (TypeError, ValueError):
        return False


def status(db, user: dict | None = None) -> dict:
    """What a screen needs: whether pushing is on and whether it can work,
    and - given the person - whether they may push."""
    on = is_on(db)
    here = writes_allowed_here()
    out = {"pushOn": on, "writeConfigured": write_configured(), "pushHere": here,
           "pushReady": on and write_configured() and here}
    if user is not None:
        out["mayPush"] = may_push(user)
    return out


def save(db, on: bool, user: dict) -> dict:
    """Flip the switch, audit it (who, when, from -> to) and commit."""
    import models
    if not isinstance(on, bool):
        raise ValueError("on must be true or false")
    before = _load(db)["on"]
    now = datetime.now(timezone.utc).isoformat()
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTINGS_KEY).with_for_update().first()
    if not row:
        row = models.NexusSetting(key=SETTINGS_KEY)
        db.add(row)
    row.value = json.dumps({"on": on})
    row.updated_by = user["email"]
    row.updated_at = now
    db.add(models.AuditLog(
        timestamp=now, user_email=user["email"], user_role=user.get("role", ""),
        action=AUDIT_ACTION, resource_type="settings", resource_id=SETTINGS_KEY,
        details=json.dumps({"from": before, "to": on})))
    db.commit()
    try:
        import cache
        cache.settings_config.invalidate(SETTINGS_KEY)
    except Exception:  # noqa: BLE001 - nothing caches this key today; never fail a save on it
        pass
    return get_state(db)


def history(db, limit: int = 20) -> list[dict]:
    """The latest flips, newest first."""
    import models
    rows = (db.query(models.AuditLog)
            .filter(models.AuditLog.action == AUDIT_ACTION, models.AuditLog.resource_id == SETTINGS_KEY)
            .order_by(models.AuditLog.timestamp.desc()).limit(limit).all())
    out = []
    for r in rows:
        try:
            d = json.loads(r.details or "{}")
        except (TypeError, ValueError):
            d = {}
        out.append({"by": r.user_email or "", "at": r.timestamp or "", "from": d.get("from"), "to": d.get("to")})
    return out


def require_push(db, user: dict) -> None:
    """Raise the HTTP answer a push route gives when it cannot push: 403 for
    someone below Manager, 403 when the switch is off, 503 when it is on but
    the write key is missing. Never a 401 (a refusal here is not a dead
    sign-in)."""
    from fastapi import HTTPException
    if (user or {}).get("acting_as"):
        raise HTTPException(status_code=403, detail=ACTING_AS)
    if not may_push(user):
        raise HTTPException(status_code=403, detail=NOT_MANAGER)
    if not is_on(db):
        raise HTTPException(status_code=403, detail=PUSH_OFF)
    if not writes_allowed_here():
        raise HTTPException(status_code=403, detail=NOT_HERE)
    if not write_configured():
        raise HTTPException(status_code=503, detail=WRITE_MISSING)


# ── The write client (blocking; only reachable with the switch on) ───────────

def _write(db, path: str, body: dict, gate=None) -> dict:
    """POST one Cubby write with the Manager-role key. Checks the switch
    FIRST, so with it off nothing leaves the server. Writes are flat bodies
    (no {"where"}), unlike searches. `gate(db) -> bool` is a different
    switch for a different kind of write (cubby_tasks.py closes tasks behind
    its own, never behind the rate-and-rent one); None = the Push to Cubby
    switch above."""
    if not (gate(db) if gate is not None else is_on(db)):
        raise PushOff(PUSH_OFF)
    if gate is None and not writes_allowed_here():
        raise PushOff(NOT_HERE)
    key = _write_key()
    if not key:
        raise cubby.CubbyError(503, WRITE_MISSING)
    try:
        r = httpx.post(f"{cubby.BASE}/{path}", json=body, headers={"Authorization": f"Bearer {key}"}, timeout=60)
    except httpx.HTTPError as e:
        raise cubby.CubbyError(0, f"Cubby could not be reached ({type(e).__name__})") from e
    try:
        data = r.json()
    except Exception:  # noqa: BLE001 - upstream body may not be JSON
        data = {}
    if r.status_code != 200:
        errors = (data.get("errors") if isinstance(data, dict) else None) or [f"Cubby returned {r.status_code}"]
        msg = "; ".join(str(e) for e in errors)
        if r.status_code in (401, 403):
            msg += " - the API key may be a read-only (Search) key; changing Cubby needs a Manager-role key"
        raise cubby.CubbyError(r.status_code, msg)
    return (data.get("data") if isinstance(data, dict) else None) or {}


def change_rate(db, pricing_group_id: str, standard_rate: int | None, web_rate: int | None) -> dict:
    """One pricing group's new Set (standardRate) and Sell (webRate), in cents.
    Only the rates given are sent (None = leave that rate alone in Cubby):
    Cubby changes only the rates in the body, and an explicit webRate on a
    strategy-priced group may pin it, so an unchanged rate is never sent.
    https://cubbystorage.github.io/docs/api/#pricing-groups-change-rates"""
    row: dict = {"pricingGroupId": pricing_group_id}
    if standard_rate is not None:
        row["standardRate"] = int(standard_rate)
    if web_rate is not None:
        row["webRate"] = int(web_rate)
    if len(row) == 1:
        raise ValueError("nothing to change: give a standard rate, a web rate or both")
    return _write(db, "pricing-groups/change-rates", {"pricingGroups": [row]})


# ── Read-back (plain searches, never behind the switch) ──────────────────────

def _search(path: str, where: dict) -> dict:
    import ops_rate_mgmt
    return ops_rate_mgmt._call(path, {"where": where})


def read_leases(facility_id: str, lease_ids=None) -> dict[str, dict]:
    """{lease id: Cubby's lease right now} for one facility (monthlyRentalAmount,
    moveOutDate, rentChangeScheduledDate, rentChangeNewRentAmount...). The
    live check before a push and the read-back after it. Raises CubbyError."""
    leases = _search("leases/search", {"facilityId": facility_id}).get("leases") or []
    want = set(lease_ids) if lease_ids is not None else None
    return {lz["leaseId"]: lz for lz in leases
            if lz.get("leaseId") and (want is None or lz["leaseId"] in want)}


def read_groups(facility_id: str) -> dict[str, dict]:
    """{pricing group id: Cubby's group right now} (standardRate, webRate...),
    fresh - never the rate screen's cache. Raises CubbyError."""
    import ops_rate_mgmt
    groups, _fac = ops_rate_mgmt.pricing_groups(facility_id, fresh=True)
    return {g["pricingGroupId"]: g for g in groups if g.get("pricingGroupId")}


def day(v) -> str:
    """A Cubby date or datetime as YYYY-MM-DD ('' for none)."""
    return str(v or "")[:10]


def unknown(err) -> bool:
    """A CubbyError that leaves the write's outcome UNKNOWN (no answer came
    back: a timeout, a dropped connection, a 5xx) - read before anything else."""
    if getattr(err, "message", "") == WRITE_MISSING:
        return False            # refused before anything was sent
    code = getattr(err, "status", None)
    if code is None:
        code = getattr(err, "status_code", None)
    try:
        code = int(code)
    except (TypeError, ValueError):
        return True
    return code == 0 or code >= 500


def rent_change_schedules(db, lease_ids) -> dict[str, dict]:
    """{lease id: Cubby's next possible rent change date and notice date},
    SCHEDULE_CHUNK leases a call. (A POST under the write key, so it sits
    behind the switch too.) A lease Cubby gives no schedule for is absent."""
    ids = list(dict.fromkeys(i for i in lease_ids if i))
    out: dict[str, dict] = {}
    for k in range(0, len(ids), SCHEDULE_CHUNK):
        got = _write(db, "leases/get-rent-change-schedules", {"leaseIds": ids[k:k + SCHEDULE_CHUNK]})
        for s in got.get("rentChangeSchedules") or []:
            if s.get("leaseId") in ids:
                out[s["leaseId"]] = s
    return out


def rent_change_schedule(db, lease_id: str) -> dict | None:
    """One lease's schedule (rent_change_schedules for one)."""
    return rent_change_schedules(db, [lease_id]).get(lease_id)


def change_rent(db, lease_id: str, new_cents: int, change_date: str, notice: str) -> dict:
    return _write(db, "leases/change-rents", {"leases": [
        {"leaseId": lease_id, "newRentAmount": int(new_cents), "rentChangeDate": change_date, "noticeDate": notice}]})


def set_task_status(db, task_id: str, status: str, gate) -> dict:
    """Mark one Cubby task COMPLETED or OPEN (Cubby tasks <-> Nexus Tasks,
    Neil, Oct 30 2026). Behind `gate` - cubby_tasks.close_in_cubby_on - never
    the rate-and-rent switch. Cubby allows only these two from here: a task
    is never archived by Nexus."""
    if status not in ("COMPLETED", "OPEN"):
        raise ValueError("status must be COMPLETED or OPEN")
    return _write(db, "tasks/update", {"taskId": task_id, "status": status}, gate=gate)


TASK_EDITS = ("description", "dueDate")      # never "title": off for now (Sagar, 12/14/2026)


def edit_task(db, task_id: str, field: str, value: str | None, gate) -> dict:
    """Change ONE of a Cubby task's own fields (None clears it). One field a
    call, so a date Cubby refuses never holds the description back. Cubby
    leaves every field not sent as it is."""
    if field not in TASK_EDITS:
        raise ValueError(f"field must be one of {', '.join(TASK_EDITS)}")
    return _write(db, "tasks/update", {"taskId": task_id, field: value}, gate=gate)
