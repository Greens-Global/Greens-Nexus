"""Cubby (the storage facilities' management system) -> Operations module.

Read-only. Nexus never writes to Cubby: site staff take payments, sign leases
and edit tenants there. What Nexus adds is the view Cubby does not give - all
facilities side by side, what needs a person today, and a daily history.

Cubby's API is action-style JSON over POST (https://cubbystorage.github.io/
docs/api/). Two things bite:
  - every search must be scoped to ONE organization or facility. An unscoped
    search answers 403 "Access Denied", which reads like a bad key and is not.
  - there is no paging and no webhook, so a refresh is a full pull: seven calls
    per facility, run ten at a time.

Since Oct 15 2026 that pull is cubby_sync.py's job: it copies Cubby into the
cubby_* tables every 15 minutes, and the screen, lookup and reports here read
the tables (`summary`). pull() is still used once, when the tables are empty.

Money is integer cents end to end, as Cubby sends it; the screen formats it.

Tenant details: the payload carries a tenant's name, unit and what they owe -
what a manager needs to make a collections call - and a link into Cubby for
the rest. Phone, email, address, date of birth and ID number never leave this
module, and nothing here is logged per tenant.
"""
import asyncio
import os
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import httpx

import ops_unit_classes as uc
from ops_portfolio import _state as _state_of

BASE = os.environ.get("CUBBY_BASE_URL", "https://api.cubbystorage.com/v1").rstrip("/")
APP_URL = "https://app.cubbystorage.com"
DEFAULT_TZ = "America/Los_Angeles"
CACHE_TTL = 600.0            # a screen read is at most 10 minutes old
SYNC_EVERY_SEC = 15 * 60     # the deployed worker re-reads Cubby this often, so nobody has to press Refresh
ACTIVITY_DAYS = 400          # daily move and payment history sent to the screen (its period selector)
HISTORY_MONTHS = 36
FAILED_DAYS = 31             # failed payments are listed row by row this far back

AGING = ("RANGE_0_30", "RANGE_30_60", "RANGE_60_90", "RANGE_90_120", "RANGE_120_PLUS", "RANGE_UNKNOWN")
AGING_KEYS = {"RANGE_0_30": "d0_30", "RANGE_30_60": "d30_60", "RANGE_60_90": "d60_90",
              "RANGE_90_120": "d90_120", "RANGE_120_PLUS": "d120_plus", "RANGE_UNKNOWN": "unknown"}
OPEN_LEAD = {"NEW", "IN_PROGRESS_HOT", "IN_PROGRESS_COLD", "ON_HOLD", "RESERVATION"}
FAILED_PAYMENT = {"DECLINED", "REJECTED", "FAILED", "DIRECT_DEBIT_RETURN", "DISPUTED"}


class CubbyError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class NoList(CubbyError):
    """Cubby answered 200 without the list that was asked for."""


# Lists a facility can really have none of (two of ours have had no open task).
# Cubby may leave such a list out when it is empty, so an answer without one
# never fails the facility - the last copy stays (cubby_sync). The rent roll,
# the units, the leases and the customers are never empty.
MAY_BE_EMPTY = ("receivables", "leads", "tasks", "payments")


def _key() -> str:
    return os.environ.get("CUBBY_API_KEY", "").strip()


def configured() -> bool:
    return bool(_key())


def rows_of(data: dict, key: str, path: str) -> list:
    """The rows of a Cubby answer. An answer WITHOUT the list is a broken one,
    never "none": read as empty it would wipe a facility (12/27/2026)."""
    if not isinstance(data, dict) or key not in data:
        raise NoList(200, f"{path}: Cubby answered without {key}")
    rows = data[key]
    if rows is not None and not isinstance(rows, list):
        raise CubbyError(200, f"{path}: Cubby answered with something that is not a list of {key}")
    return rows or []


def _post(path: str, where: dict) -> dict:
    try:
        r = httpx.post(f"{BASE}/{path}", json={"where": where},
                       headers={"Authorization": f"Bearer {_key()}"}, timeout=60)
    except httpx.HTTPError as e:
        raise CubbyError(0, f"Cubby could not be reached ({type(e).__name__})") from e
    try:
        body = r.json()
    except Exception:  # noqa: BLE001 - upstream body may not be JSON
        body = {}
    if r.status_code != 200:
        errors = body.get("errors") or [f"Cubby returned {r.status_code}"]
        raise CubbyError(r.status_code, f"{path}: {'; '.join(str(e) for e in errors)}")
    return body.get("data") or {}


# ── Pull ──────────────────────────────────────────────────────────────────────

def _facility_today(fac: dict) -> date:
    try:
        return datetime.now(ZoneInfo(fac.get("timeZone") or DEFAULT_TZ)).date()
    except Exception:  # noqa: BLE001 - an unknown zone name must not sink the pull
        return datetime.now(ZoneInfo(DEFAULT_TZ)).date()


def local_day(iso: str, tz: str = "") -> str:
    """The facility's own day (YYYY-MM-DD) of a Cubby timestamp. Cubby sends
    UTC ("2026-10-30T08:54:16Z"), so the first ten characters put a lead made
    after 4 PM in California on the next day (12/09/2026). A bare date, or a
    timestamp with no zone, is already local and kept as it is."""
    s = str(iso or "")
    if len(s) <= 10 or not (s.endswith("Z") or "+" in s[10:] or "-" in s[10:]):
        return s[:10]
    try:
        at = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return at.astimezone(ZoneInfo(tz or DEFAULT_TZ)).date().isoformat()
    except Exception:  # noqa: BLE001 - an odd stamp or zone name keeps its own date
        return s[:10]


def _facility_calls(fac: dict, today: date) -> dict:
    fid = fac["facilityId"]
    scope = {"facilityId": fid}
    return {
        "rent_roll": ("reports/rent-roll", {"facilityIds": [fid], "throughDate": today.isoformat()}, "entries"),
        "receivables": ("reports/aged-receivables", {"facilityIds": [fid]}, "entries"),
        "units": ("units/search", scope, "units"),
        "leases": ("leases/search", scope, "leases"),
        "leads": ("leads/search", scope, "leads"),
        # A lead is a person who is not a tenant yet, so the rent roll cannot
        # name them and leads/search returns only their id. Names are read from
        # here and nothing else is kept.
        "customers": ("customers/search", scope, "customers"),
        "tasks": ("tasks/search", {**scope, "status": "OPEN"}, "tasks"),
        # Both bounds, always: with either one missing Cubby quietly answers
        # with the last month only.
        "payments": ("payments/search", {**scope, "paymentDateOnOrAfter": (today - timedelta(days=ACTIVITY_DAYS)).isoformat(),
                                         "paymentDateOnOrBefore": today.isoformat()}, "payments"),
    }


def pull() -> dict:
    """Everything the module shows, straight from Cubby. Blocking - call it in a thread."""
    orgs = _post("organizations/search", {}).get("organizations", [])
    facilities = []
    for org in orgs:
        facilities += _post("facilities/search", {"organizationId": org["organizationId"]}).get("facilities", [])
    facilities = [f for f in facilities if f.get("enabled", True)]
    facilities.sort(key=lambda f: (f.get("internalName") or f.get("name") or "").strip())
    raws = [{"today": _facility_today(f)} for f in facilities]
    jobs = [(i, name, call) for i, f in enumerate(facilities)
            for name, call in _facility_calls(f, raws[i]["today"]).items()]
    with ThreadPoolExecutor(max_workers=10) as pool:
        for (i, name, call), data in zip(jobs, pool.map(lambda j: _post(j[2][0], j[2][1]), jobs)):
            raws[i][name] = data.get(call[2]) or [] if name in MAY_BE_EMPTY else rows_of(data, call[2], call[0])
    return {"organization": (orgs[0].get("name") if orgs else ""), "facilities": facilities, "raw": raws}


# ── Figures (pure: no I/O, so the tests can feed them fixed rows) ─────────────

def _months_back(today: date, n: int) -> list[str]:
    out, y, m = [], today.year, today.month
    for _ in range(n):
        out.append(f"{y:04d}-{m:02d}")
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return out[::-1]


def _month_end(ym: str, today: date) -> date:
    y, m = int(ym[:4]), int(ym[5:7])
    nxt = date(y + (m == 12), (m % 12) + 1, 1)
    return min(nxt - timedelta(days=1), today)


def _coord(value, limit: float):
    """A map coordinate as a float, or None. Cubby sends latitude and longitude
    as text ("33.4936"); a blank, a word or an out-of-range number is no pin."""
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if -limit <= n <= limit else None


def _tenant_url(customer_id: str) -> str:
    return f"{APP_URL}/tenants/{customer_id}" if customer_id else ""


def task_url(task_id: str) -> str:
    """Where to look for a task in Cubby (the chip on a Nexus task that came
    from Cubby, cubby_tasks.link_for_task). Cubby's own task page is keyed by
    a numeric id its API and warehouse never return (11/03/2026:
    /tasks/my/<api id> just shows the list), so this is the All Tasks list,
    not the task - the chip says "Find in Cubby"."""
    return f"{APP_URL}/tasks/all" if task_id else ""


# A unit leased from a later day (Cubby's own rent-roll status): not rented
# yet, but not empty to rent either, and never "off market".
MOVING_IN = "SCHEDULED_MOVE_IN"


def _unit_customer(row: dict) -> tuple:
    return (row.get("unitId") or "", row.get("customerId") or "")


def _tenancies(rent_roll: list) -> dict:
    """{(unit id, customer id): rent-roll line} for who has each unit now -
    renting it, or about to move in."""
    return {_unit_customer(r): r for r in rent_roll if r.get("customerId") and r.get("status") in ("RENTED", MOVING_IN)}


def owed_by(receivables: list) -> dict:
    """{(unit id, customer id): cents}. What is owed belongs to the person who
    owes it, never to whoever has the unit now: a former tenant's debt read by
    unit alone showed on the new tenant (12/27/2026). A person with two leases
    on one unit owes the sum."""
    out: dict = defaultdict(int)
    for e in receivables:
        out[_unit_customer(e)] += e.get("totalAmount") or 0
    return out


def balance_of(owed: dict, line: dict) -> int:
    """What the tenant on this rent-roll line owes on this unit. A line Cubby
    sent with no customer can only be the unit's own."""
    unit, customer = _unit_customer(line)
    return owed.get((unit, customer), 0) + (owed.get((unit, ""), 0) if customer else 0)


def moved_out_debts(raw: dict) -> list[dict]:
    """The receivables of people who no longer have the unit they owe on."""
    now = _tenancies(raw["rent_roll"])
    return [e for e in raw["receivables"] if e.get("customerId") and e.get("unitId") and _unit_customer(e) not in now]


def summarize_facility(fac: dict, raw: dict, rules: dict | None = None) -> dict:
    """One facility's figures. `rules` (ops_unit_classes.load()) says which
    pricing groups are mailboxes and which records are not units at all;
    None = the defaults."""
    today: date = raw["today"]
    today_s = today.isoformat()
    month = today_s[:7]
    # Every unit is storage, a mailbox, or a switched-off record (ops_unit_classes).
    # Switched-off records count nowhere. Tenants and money (rent roll, past due,
    # locks, autopay) cover storage AND mailboxes; occupancy, vacancy, off market
    # and area cover storage only, and mailboxes get their own counts.
    kind_of = {r.get("unitId"): uc.unit_class(r.get("pricingGroupName"), rules) for r in raw["rent_roll"]}
    rr = [r for r in raw["rent_roll"] if kind_of[r.get("unitId")] != uc.EXCLUDED]
    storage = [r for r in rr if kind_of[r.get("unitId")] == uc.STORAGE]
    boxes = [r for r in rr if kind_of[r.get("unitId")] == uc.MAILBOX]

    def split(rows):
        return ([r for r in rows if r.get("status") == "RENTED"], [r for r in rows if r.get("status") == "VACANT"],
                [r for r in rows if r.get("status") == MOVING_IN],
                [r for r in rows if r.get("status") not in ("RENTED", "VACANT", MOVING_IN)])
    rented = [r for r in rr if r.get("status") == "RENTED"]          # every tenant, mailboxes too
    s_rented, vacant, coming, held = split(storage)
    b_rented, b_vacant, b_coming, b_held = split(boxes)

    def area(rows):
        return round(sum((r.get("width") or 0) * (r.get("depth") or 0) for r in rows))

    rent_roll = sum(r.get("monthlyRentalAmount") or 0 for r in rented)
    mailbox_rent_roll = sum(r.get("monthlyRentalAmount") or 0 for r in b_rented)
    street_rented = sum(r.get("standardRate") or 0 for r in rented)
    vacant_potential = sum(r.get("standardRate") or 0 for r in vacant)

    unit_name = {r["unitId"]: (r.get("unitName") or "").strip() for r in raw["rent_roll"]}
    by_customer = {r["customerId"]: r for r in rented if r.get("customerId")}
    by_unit = {r["unitId"]: r for r in rented}
    tenancies = _tenancies(raw["rent_roll"])
    # A tenant can rent several units. Cubby's payment rows name the tenant
    # only, so a payment is shown against all of that tenant's units.
    units_of = defaultdict(list)
    for r in rented:
        if r.get("customerId"):
            units_of[r["customerId"]].append((r.get("unitName") or "").strip())
    unit_reason = {u["unitId"]: (u.get("rentability") or {}) for u in raw["units"]}

    # Unit types: where the empty units and the pricing room are.
    groups: dict[str, dict] = {}
    for r in rr:
        name = (r.get("pricingGroupName") or "Other").strip()
        g = groups.setdefault(name, {"name": name, "total": 0, "rented": 0, "vacant": 0, "movingIn": 0, "unavailable": 0,
                                     "street": r.get("standardRate") or 0, "rentSum": 0, "vacantPotential": 0,
                                     "width": r.get("width") or 0, "depth": r.get("depth") or 0,
                                     "parking": "parking" in name.lower(), "kind": kind_of[r.get("unitId")]})
        g["total"] += 1
        if r.get("status") == "RENTED":
            g["rented"] += 1
            g["rentSum"] += r.get("monthlyRentalAmount") or 0
        elif r.get("status") == "VACANT":
            g["vacant"] += 1
            g["vacantPotential"] += r.get("standardRate") or 0
        elif r.get("status") == MOVING_IN:
            g["movingIn"] += 1
        else:
            g["unavailable"] += 1
    unit_types = sorted(groups.values(), key=lambda g: (-g["vacantPotential"], g["name"]))

    # Tenants paying under today's street rate (rent-increase candidates). A
    # lease at $0 is a comped unit (an owner's, the facility's), not a tenant to
    # raise, so it stays out of the list and the gap.
    below = [r for r in rented if (r.get("standardRate") or 0) > (r.get("monthlyRentalAmount") or 0) > 0]
    below.sort(key=lambda r: (r.get("standardRate") or 0) - (r.get("monthlyRentalAmount") or 0), reverse=True)
    below_gap = sum((r.get("standardRate") or 0) - (r.get("monthlyRentalAmount") or 0) for r in below)

    # Receivables.
    buckets = dict.fromkeys(AGING_KEYS.values(), 0)
    past_due_rows = []
    for e in raw["receivables"]:
        amounts = {AGING_KEYS.get(x.get("range"), "unknown"): x.get("amount") or 0 for x in e.get("ranges", [])}
        for k, v in amounts.items():
            buckets[k] += v
        oldest = next((AGING_KEYS[k] for k in reversed(AGING[:5]) if amounts.get(AGING_KEYS[k])), "d0_30")
        # The tenancy that owes: this person on this unit. Someone who moved out
        # has none, so the new tenant's autopay, lock and paid-through never
        # show on the old tenant's debt.
        row = (tenancies.get(_unit_customer(e)) if e.get("customerId") else by_unit.get(e.get("unitId"))) or {}
        past_due_rows.append({
            "unit": (e.get("unitName") or "").strip(), "tenant": e.get("customerName") or "",
            "amount": e.get("totalAmount") or 0, "oldest": oldest, "buckets": amounts,
            "autoPay": bool(row.get("autoPayEnabled")), "overlocked": bool(row.get("overlockApplied")),
            "paidThrough": row.get("paidThroughDate") or "", "url": _tenant_url(e.get("customerId")),
            "movedOut": bool(e.get("customerId") and e.get("unitId")) and not row,
        })
    past_due_rows.sort(key=lambda r: -r["amount"])
    past_due = sum(r["amount"] for r in past_due_rows)

    # Locks: place one on a unit Cubby flags, take one off a unit that has paid.
    def lock_row(r):
        return {"unit": (r.get("unitName") or "").strip(), "tenant": r.get("customerName") or "",
                "paidThrough": r.get("paidThroughDate") or "", "url": _tenant_url(r.get("customerId"))}
    to_lock = [lock_row(r) for r in rented if r.get("overlockNeeded") and not r.get("overlockApplied")]
    to_unlock = [lock_row(r) for r in rented if r.get("overlockApplied") and r.get("paid")]

    # Move-ins and move-outs, from the leases themselves.
    leases = raw["leases"]
    months = _months_back(today, HISTORY_MONTHS)
    since = (today - timedelta(days=ACTIVITY_DAYS)).isoformat()
    moved_in, moved_out = defaultdict(int), defaultdict(int)
    move_days: dict[str, list] = {}
    for le in leases:
        mi, mo = le.get("moveInDate") or "", le.get("moveOutDate") or ""
        if mi and mi <= today_s:
            moved_in[mi[:7]] += 1
            if mi >= since:
                move_days.setdefault(mi, [0, 0])[0] += 1
        if mo and mo <= today_s:
            moved_out[mo[:7]] += 1
            if mo >= since:
                move_days.setdefault(mo, [0, 0])[1] += 1
    history = []
    for ym in months:
        end = _month_end(ym, today).isoformat()
        # Storage units only, like the occupancy figure (a lease on a unit
        # Cubby no longer lists counts as storage).
        occupied = sum(1 for le in leases
                       if kind_of.get(le.get("unitId"), uc.STORAGE) == uc.STORAGE
                       and (le.get("moveInDate") or "9") <= end and not ((le.get("moveOutDate") or "") and le["moveOutDate"] <= end))
        history.append({"month": ym, "moveIns": moved_in.get(ym, 0), "moveOuts": moved_out.get(ym, 0), "rented": occupied})

    names = {c.get("customerId"): (c.get("name") or f"{c.get('firstName') or ''} {c.get('lastName') or ''}").strip()
             for c in raw.get("customers", [])}
    active = [le for le in leases if not ((le.get("moveOutDate") or "") and le["moveOutDate"] <= today_s)]

    def lease_row(le, when):
        # A person moving in is on no rented line yet: their name is on the
        # unit's own line, else in Cubby's customer list.
        row = by_customer.get(le.get("customerId")) or tenancies.get(_unit_customer(le)) or {}
        return {"unit": unit_name.get(le.get("unitId"), ""), "tenant": row.get("customerName") or names.get(le.get("customerId"), ""),
                "date": when, "url": _tenant_url(le.get("customerId"))}
    moving_out = sorted((lease_row(le, (le.get("scheduledMoveOut") or {}).get("moveOutDate") or "")
                         for le in active if le.get("scheduledMoveOut")), key=lambda r: r["date"])
    moving_in = sorted((lease_row(le, le["moveInDate"]) for le in active if (le.get("moveInDate") or "") > today_s),
                       key=lambda r: r["date"])
    rent_changes = [le for le in active if le.get("rentChangeScheduledDate") and le.get("rentChangeNewRentAmount") is not None]
    protected = sum(1 for le in active if (le.get("coverage") or {}).get("coverageType") == "ORGANISATION")

    # Leads.
    now = datetime.now(timezone.utc)

    def age_days(iso):
        try:
            return max(0, (now - datetime.fromisoformat((iso or "").replace("Z", "+00:00"))).days)
        except ValueError:
            return 0
    leads = raw["leads"]
    lead_status = defaultdict(int)
    for ld in leads:
        lead_status[ld.get("status") or "UNKNOWN"] += 1
    open_leads = sorted(({
        "tenant": names.get(ld.get("customerId"), ""),
        "status": ld.get("status") or "", "source": (ld.get("customSource") or ld.get("source") or "").strip(),
        "createdAt": ld.get("createdAt") or "", "ageDays": age_days(ld.get("createdAt")),
        "targetMoveIn": ld.get("targetMoveInDate") or "", "url": _tenant_url(ld.get("customerId")),
    } for ld in leads if ld.get("status") in OPEN_LEAD), key=lambda r: -r["ageDays"])
    counted = [ld for ld in leads if ld.get("status") != "DUPLICATE"]

    # Tasks (open only).
    tasks = sorted(({
        "title": (t.get("title") or "").strip(), "dueDate": t.get("dueDate") or "",
        "overdue": bool(t.get("dueDate")) and t["dueDate"] < today_s, "unit": unit_name.get(t.get("unitId"), ""),
    } for t in raw["tasks"]), key=lambda t: t["dueDate"] or "9")

    # Payments, day by day. Cubby only has them from the day a facility moved
    # onto it, so the early part of the window is simply empty.
    daily: dict[str, dict] = {}
    for i in range(ACTIVITY_DAYS - 1, -1, -1):
        d = (today - timedelta(days=i)).isoformat()
        daily[d] = {"date": d, "collected": 0, "failed": 0}
    failed_rows, collected_mtd = [], 0
    for p in raw["payments"]:
        d = (p.get("createdAt") or "")[:10]
        ok = p.get("status") == "SUCCEEDED"
        if ok and d[:7] == month:
            collected_mtd += p.get("amount") or 0
        if d in daily:
            if ok:
                daily[d]["collected"] += p.get("amount") or 0
            elif p.get("status") in FAILED_PAYMENT:
                daily[d]["failed"] += 1
        if p.get("status") in FAILED_PAYMENT and d >= (today - timedelta(days=FAILED_DAYS)).isoformat():
            row = by_customer.get(p.get("customerId")) or {}
            failed_rows.append({"date": d, "amount": p.get("amount") or 0, "method": p.get("methodType") or "",
                                "reason": p.get("reason") or "", "tenant": row.get("customerName") or "",
                                "unit": ", ".join(sorted(units_of.get(p.get("customerId"), []))), "url": _tenant_url(p.get("customerId"))})
    failed_rows.sort(key=lambda r: r["date"], reverse=True)

    return {
        "id": fac["facilityId"],
        "name": fac.get("name") or "",
        "shortName": (fac.get("name") or "").replace("Greens Storage", "").strip() or (fac.get("name") or ""),
        "asOf": today_s,
        # Where the facility is, for Market Rates' nearby search. None when Cubby has no map pin.
        "lat": _coord(fac.get("latitude"), 90), "lng": _coord(fac.get("longitude"), 180),
        # Two-letter state for the Operations State filter (Oct 21). Nexus keeps no
        # address (strip_pii), so it comes from the map pin - Portfolio's rule.
        "state": _state_of(fac),
        # Storage units only. Rentable = rented + vacant. A unit leased from a
        # later day (movingIn) is in neither, nor off market; the rest is.
        "units": {"total": len(storage), "rented": len(s_rented), "vacant": len(vacant), "movingIn": len(coming), "unavailable": len(held)},
        # Mailboxes, counted apart (Neil, Oct 20 2026). Cubby marks an unrented
        # mailbox unrentable, so its occupancy is rented of ALL mailboxes.
        "mailboxes": {"total": len(boxes), "rented": len(b_rented), "vacant": len(b_vacant), "movingIn": len(b_coming),
                      "unavailable": len(b_held)},
        "excludedUnits": len(raw["rent_roll"]) - len(rr),
        "area": {"total": area(storage), "rented": area(s_rented)},
        "rent": {"rentRoll": rent_roll, "mailboxRentRoll": mailbox_rent_roll,
                 "streetRented": street_rented, "vacantPotential": vacant_potential,
                 "belowStreetGap": below_gap, "belowStreetCount": len(below)},
        "autoPay": sum(1 for r in rented if r.get("autoPayEnabled")),
        "protected": protected,
        "pastDue": {"total": past_due, "tenants": len(past_due_rows), "buckets": buckets, "rows": past_due_rows},
        "locks": {"toPlace": to_lock, "toRemove": to_unlock, "applied": sum(1 for r in rr if r.get("overlockApplied"))},
        "history": history,
        "moves": {"insMtd": moved_in.get(month, 0), "outsMtd": moved_out.get(month, 0),
                  "movingOut": moving_out, "movingIn": moving_in,
                  "daily": [{"date": d, "ins": v[0], "outs": v[1]} for d, v in sorted(move_days.items())]},
        "rentChanges": {"count": len(rent_changes),
                        "lift": sum((le.get("rentChangeNewRentAmount") or 0) - (le.get("monthlyRentalAmount") or 0) for le in rent_changes)},
        "unitTypes": unit_types,
        "belowStreet": [{"unit": (r.get("unitName") or "").strip(), "tenant": r.get("customerName") or "",
                         "type": (r.get("pricingGroupName") or "").strip(), "rent": r.get("monthlyRentalAmount") or 0,
                         "street": r.get("standardRate") or 0, "moveIn": r.get("moveInDate") or "",
                         "lastChange": r.get("lastRentChangeDate") or "", "url": _tenant_url(r.get("customerId"))}
                        for r in below],
        "offMarket": sorted(({"unit": (r.get("unitName") or "").strip(), "type": (r.get("pricingGroupName") or "").strip(),
                              "reason": unit_reason.get(r["unitId"], {}).get("unrentableReason") or "OTHER",
                              "note": unit_reason.get(r["unitId"], {}).get("unrentableReasonNote") or "",
                              "street": r.get("standardRate") or 0} for r in held), key=lambda r: r["unit"]),
        "leads": {"total": len(counted), "open": len(open_leads), "reserved": lead_status.get("RESERVATION", 0),
                  "converted": lead_status.get("CONVERTED", 0), "byStatus": dict(lead_status), "rows": open_leads},
        "tasks": {"open": len(tasks), "overdue": sum(1 for t in tasks if t["overdue"]), "rows": tasks},
        "payments": {"collectedMtd": collected_mtd, "daily": list(daily.values()), "failed": failed_rows},
    }


def build(pulled: dict, rules: dict | None = None) -> dict:
    return {
        "organization": pulled.get("organization") or "",
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "unitClasses": rules or uc.DEFAULTS,
        "facilities": [summarize_facility(f, r, rules) for f, r in zip(pulled["facilities"], pulled["raw"])],
    }


def _rules() -> dict:
    """The saved mailbox / excluded words, or the defaults when the setting
    cannot be read (a database blip must not sink the screen). Blocking."""
    try:
        return uc.load()
    except Exception as e:  # noqa: BLE001
        print(f"[cubby] unit classes fell back to defaults: {type(e).__name__}")
        return uc.DEFAULTS


# ── Daily history ─────────────────────────────────────────────────────────────
# Cubby reports today only. One row per facility per day is what lets the
# screen show whether past-due money and the rent roll are going up or down.

def save_snapshots(payload: dict) -> None:
    import models
    from database import SessionLocal
    stamp = datetime.now(timezone.utc).isoformat()
    db = SessionLocal()
    try:
        for f in payload["facilities"]:
            sid = f"{f['id']}:{f['asOf']}"
            row = db.get(models.CubbyDailySnapshot, sid)
            if row is None:
                row = models.CubbyDailySnapshot(id=sid, facility_id=f["id"], snapshot_date=f["asOf"])
                db.add(row)
            # Storage units only from Oct 20 2026 (mailboxes are counted apart).
            row.units_total = f["units"]["total"]
            row.units_rented = f["units"]["rented"]
            row.units_vacant = f["units"]["vacant"]
            row.units_unavailable = f["units"]["unavailable"]
            row.area_total = f["area"]["total"]
            row.area_rented = f["area"]["rented"]
            row.rent_roll_cents = f["rent"]["rentRoll"]
            row.vacant_potential_cents = f["rent"]["vacantPotential"]
            row.past_due_cents = f["pastDue"]["total"]
            row.past_due_tenants = f["pastDue"]["tenants"]
            row.autopay_count = f["autoPay"]
            # Autopay counts mailbox renters too, so its percent is out of these.
            row.renters_total = f["units"]["rented"] + int((f.get("mailboxes") or {}).get("rented") or 0)
            row.captured_at = stamp
        db.commit()
    finally:
        db.close()


def load_trend(days: int = 120) -> list[dict]:
    import models
    from database import SessionLocal
    since = (datetime.now(ZoneInfo(DEFAULT_TZ)).date() - timedelta(days=days)).isoformat()
    db = SessionLocal()
    try:
        rows = (db.query(models.CubbyDailySnapshot)
                .filter(models.CubbyDailySnapshot.snapshot_date >= since)
                .order_by(models.CubbyDailySnapshot.snapshot_date).all())
        return [{"date": r.snapshot_date, "facilityId": r.facility_id, "rented": r.units_rented,
                 "total": r.units_total, "rentRoll": r.rent_roll_cents, "pastDue": r.past_due_cents,
                 "pastDueTenants": r.past_due_tenants} for r in rows]
    finally:
        db.close()


# ── Cached read ───────────────────────────────────────────────────────────────

# Cubby -> database -> screen (Oct 15 2026). cubby_sync.py writes the cubby_*
# tables; everything below reads them and rebuilds the same `pulled` shape
# pull() returns, so summarize_facility / build stay the only calculation.
# The in-process cache only spares the database a re-read on every request.

READ_TTL = 60.0              # a worker re-reads the tables at most once a minute
KICK_EVERY = 600.0           # an empty database kicks a sync at most this often per worker

_cache: tuple[float, dict] | None = None
_pulled: dict | None = None     # the raw rows behind _cache, for lookup and the report exports
_live: tuple[float, dict] | None = None   # a live pull, only while the tables are still empty
_last_kick = 0.0
_lock = threading.Lock()


def _from_db() -> dict | None:
    """The `pulled` structure, read from the cubby_* tables, or None when no
    facility has been synced yet. Blocking."""
    import models as m
    from database import SessionLocal
    db = SessionLocal()
    try:
        facs = db.query(m.CubbyFacility).filter(m.CubbyFacility.enabled.is_(True)).all()
        if not facs:
            return None
        ids = [f.facility_id for f in facs]
        by: dict[str, dict] = {fid: {"rent_roll": [], "units": [], "receivables": [], "leases": [], "leads": [],
                                     "customers": [], "tasks": [], "payments": []} for fid in ids}

        def rows(model, *extra):
            return db.query(model).filter(model.facility_id.in_(ids), *extra).all()

        for u in rows(m.CubbyUnit):
            d = u.data or {}
            if d.get("rentRoll"):
                by[u.facility_id]["rent_roll"].append(d["rentRoll"])
            if d.get("unit"):
                by[u.facility_id]["units"].append(d["unit"])
        for model, key in ((m.CubbyReceivable, "receivables"), (m.CubbyRental, "leases"),
                           (m.CubbyLead, "leads"), (m.CubbyTask, "tasks")):
            for r in rows(model):
                by[r.facility_id][key].append(r.data or {})
        for c in rows(m.CubbyCustomer):
            by[c.facility_id]["customers"].append({"customerId": c.customer_id, "name": c.name})
        since = (datetime.now(timezone.utc).date() - timedelta(days=ACTIVITY_DAYS + 1)).isoformat()
        for p in rows(m.CubbyPayment, m.CubbyPayment.payment_date >= since):
            by[p.facility_id]["payments"].append(p.data or {})
        for raw in by.values():
            raw["rent_roll"].sort(key=lambda r: (r.get("unitName") or ""))
            raw["payments"].sort(key=lambda p: (p.get("createdAt") or ""))

        facilities = [{**(f.data or {}), "facilityId": f.facility_id, "name": f.name or (f.data or {}).get("name") or "",
                       "timeZone": f.time_zone or (f.data or {}).get("timeZone") or DEFAULT_TZ} for f in facs]
        synced = {f.facility_id: f.synced_at or "" for f in facs}
        order = sorted(range(len(facs)), key=lambda i: (facilities[i].get("internalName") or facilities[i]["name"] or "").strip())
        facilities = [facilities[i] for i in order]
        raws = [{**by[f["facilityId"]], "today": _facility_today(f)} for f in facilities]
        R = m.CubbySyncRun
        last = db.query(R).filter(R.status != "running").order_by(R.started_at.desc()).first()
        import cubby_sync
        running = cubby_sync.is_running(db)
        stamps = [synced[f["facilityId"]] for f in facilities]
        return {"organization": facs[0].organization or "", "facilities": facilities, "raw": raws,
                "syncedAt": min(stamps) if all(stamps) else "",
                "facilitySyncedAt": synced,
                "syncStatus": last.status if last else "ok", "syncRunning": running}
    finally:
        db.close()


def _kick_sync() -> None:
    """Start a sync in the background (an empty database on first deploy)."""
    global _last_kick
    if time.monotonic() - _last_kick < KICK_EVERY and _last_kick:
        return
    _last_kick = time.monotonic()
    import cubby_sync

    def go():
        try:
            cubby_sync.sync_all("first-read")
        except Exception as e:  # noqa: BLE001
            print(f"[cubby] first sync failed: {type(e).__name__}")
    threading.Thread(target=go, daemon=True, name="cubby-first-sync").start()


def _load() -> dict:
    global _cache, _pulled, _live
    try:
        pulled = _from_db()
    except Exception as e:  # noqa: BLE001 - a missing table or a database blip falls back to Cubby
        print(f"[cubby] database read failed: {type(e).__name__}")
        pulled = None
    if pulled is None and not configured():
        # Nothing synced and no key on this server: say so instead of failing.
        payload = {"organization": "", "fetchedAt": "", "facilities": [], "trend": [], "syncedAt": "",
                   "syncStatus": "not_configured", "syncRunning": False, "cubbyConfigured": False}
        _cache, _pulled = (time.monotonic(), payload), None
        return payload
    if pulled is None:
        # Nothing synced yet (first deploy): read Cubby live once, kick a sync,
        # and keep showing that pull until the tables fill.
        if _live is None or time.monotonic() - _live[0] > CACHE_TTL:
            _live = (time.monotonic(), pull())
        _kick_sync()
        pulled = {**_live[1], "syncedAt": "", "syncStatus": "live", "syncRunning": True}
    payload = build(pulled, _rules())
    payload["fetchedAt"] = pulled["syncedAt"] or payload["fetchedAt"]
    payload["syncedAt"] = pulled["syncedAt"]
    payload["syncStatus"] = pulled["syncStatus"]
    payload["syncRunning"] = pulled["syncRunning"]
    # The screen reads the tables either way; without the key here they stop moving.
    payload["cubbyConfigured"] = configured()
    for f in payload["facilities"]:
        f["syncedAt"] = (pulled.get("facilitySyncedAt") or {}).get(f["id"], "")
    try:
        payload["trend"] = load_trend()
    except Exception as e:  # noqa: BLE001 - history is a bonus; today's figures still show
        print(f"[cubby] trend skipped: {type(e).__name__}")
        payload["trend"] = []
    _cache = (time.monotonic(), payload)
    _pulled = pulled
    return payload


def summary(fresh: bool = False) -> dict:
    """The module's payload, read from the database (cubby_sync.py fills it).
    Blocking (DB) - call it in a thread. `fresh` re-reads the tables now
    instead of serving this worker's copy (at most a minute old); it never
    calls Cubby. One read at a time per worker - a second caller shares it."""
    hit = _cache
    if hit and not fresh and time.monotonic() - hit[0] < READ_TTL:
        return hit[1]
    with _lock:
        hit = _cache
        if hit and time.monotonic() - hit[0] < (2.0 if fresh else READ_TTL):
            return hit[1]
        return _load()


def forget() -> None:
    """Drop this worker's copy, so the next read sees a sync that just finished."""
    global _cache, _live
    _cache = None
    _live = None


def after_sync() -> None:
    """Called by cubby_sync after a run that saved at least one facility: write
    today's history row from the DATABASE and drop this worker's copy."""
    forget()
    pulled = _from_db()
    if pulled:
        save_snapshots(build(pulled, _rules()))


# ── Lookup and report exports (read from the same rows the screen shows) ─────

def _rows() -> list[tuple[dict, dict]]:
    """[(facility, raw rows)] behind the cached summary. Blocking."""
    summary()
    return list(zip(_pulled["facilities"], _pulled["raw"])) if _pulled else []


def _short(fac: dict) -> str:
    return (fac.get("name") or "").replace("Greens Storage", "").strip() or (fac.get("name") or "")


def _us(iso: str) -> str:
    """YYYY-MM-DD -> MM/DD/YYYY, for an export a person reads."""
    return f"{iso[5:7]}/{iso[8:10]}/{iso[:4]}" if len(iso or "") >= 10 else ""


def _dollars(cents) -> str:
    return f"{(cents or 0) / 100:z.2f}"


def lookup(q: str, limit: int = 12, only: set | None = None) -> list[dict]:
    """Find a unit or a tenant across every facility (`only`: the ids a person
    sees, ops_access.reach; None = all) - the question staff open
    Cubby for most ("is B211 paid?", "what does this tenant rent?"). Blocking."""
    q = (q or "").strip().lower()
    if len(q) < 2:
        return []
    out = []
    for fac, raw in _rows():
        if only is not None and fac["facilityId"] not in only:
            continue
        owed = owed_by(raw["receivables"])

        def rank_of(unit: str, tenant: str):
            # A unit number is matched from its start ("b2" finds B211, not AB21); a name anywhere.
            return 0 if unit.lower() == q else 1 if unit.lower().startswith(q) else 2 if q in tenant.lower() else None

        for r in raw["rent_roll"]:
            unit = (r.get("unitName") or "").strip()
            tenant = r.get("customerName") or ""
            rank = rank_of(unit, tenant)
            if rank is None:
                continue
            rented = r.get("status") == "RENTED"
            coming = r.get("status") == MOVING_IN      # leased from a later day: named, not off market
            out.append((rank, unit, 0, {
                "facility": _short(fac), "facilityId": fac["facilityId"], "unit": unit,
                "type": (r.get("pricingGroupName") or "").strip(),
                "status": ("rented" if rented else "moving-in" if coming
                           else "vacant" if r.get("status") == "VACANT" else "off-market"),
                "street": r.get("standardRate") or 0,
                "tenant": tenant if rented or coming else "",
                "rent": r.get("monthlyRentalAmount") or 0 if rented or coming else 0,
                "balance": balance_of(owed, r) if rented or coming else 0,
                "paidThrough": r.get("paidThroughDate") or "" if rented else "",
                "moveIn": r.get("moveInDate") or "" if rented or coming else "",
                "autoPay": bool(r.get("autoPayEnabled")) if rented else False,
                "overlocked": bool(r.get("overlockApplied")),
                "url": _tenant_url(r.get("customerId")) if rented or coming else "",
            }))
        # Someone who moved out and still owes is found under their own name.
        gone: dict = {}
        for e in moved_out_debts(raw):
            gone.setdefault(_unit_customer(e), e)
        for key, e in gone.items():
            unit, tenant = (e.get("unitName") or "").strip(), e.get("customerName") or ""
            rank = rank_of(unit, tenant)
            if rank is None or not owed[key]:
                continue
            out.append((rank, unit, 1, {
                "facility": _short(fac), "facilityId": fac["facilityId"], "unit": unit,
                "type": (e.get("pricingGroupName") or "").strip(), "status": "moved-out", "street": 0,
                "tenant": tenant, "rent": 0, "balance": owed[key], "paidThrough": "", "moveIn": "",
                "autoPay": False, "overlocked": False, "url": _tenant_url(e.get("customerId")),
            }))
    out.sort(key=lambda t: t[:3])
    return [t[3] for t in out[:limit]]


REPORTS = {"rent-roll": "Rent Roll", "aged-receivables": "Aged Receivables"}


def report(kind: str, facility_id: str = "", only: set | None = None) -> dict:
    """A Cubby report as columns and rows, ready to save as a spreadsheet.
    Tenant name, unit and money only - the same line the screen draws: no
    phone, email or address leaves here. Blocking."""
    cols: list[str] = []
    rows: list[list] = []
    as_of = ""
    for fac, raw in _rows():
        if (facility_id and fac["facilityId"] != facility_id) or (only is not None and fac["facilityId"] not in only):
            continue
        as_of = raw["today"].isoformat()
        name = _short(fac)
        if kind == "rent-roll":
            cols = ["Facility", "Unit", "Unit Type", "Width", "Depth", "Status", "Tenant", "Company", "Move-In Date",
                    "Street Rate", "Monthly Rent", "Rent vs Street", "Paid Through", "Autopay", "Overlocked", "Balance Due"]
            owed = owed_by(raw["receivables"])
            words = {"RENTED": "Rented", MOVING_IN: "Moving In"}
            for r in sorted(raw["rent_roll"], key=lambda r: (r.get("unitName") or "")):
                rented = r.get("status") == "RENTED"
                rows.append([
                    name, (r.get("unitName") or "").strip(), (r.get("pricingGroupName") or "").strip(),
                    r.get("width") or "", r.get("depth") or "",
                    words.get(r.get("status")) or (r.get("status") or "").title(),
                    r.get("customerName") or "", r.get("companyName") or "", _us(r.get("moveInDate") or ""),
                    _dollars(r.get("standardRate")), _dollars(r.get("monthlyRentalAmount")) if rented else "",
                    _dollars((r.get("monthlyRentalAmount") or 0) - (r.get("standardRate") or 0)) if rented else "",
                    _us(r.get("paidThroughDate") or ""), ("Yes" if r.get("autoPayEnabled") else "No") if rented else "",
                    "Yes" if r.get("overlockApplied") else "No", _dollars(balance_of(owed, r)) if rented or r.get("status") == MOVING_IN else "",
                ])
            # What people who moved out still owe, under their own names, so the
            # balances add up to Aged Receivables.
            for e in sorted(moved_out_debts(raw), key=lambda e: (e.get("unitName") or "", e.get("customerName") or "")):
                rows.append([name, (e.get("unitName") or "").strip(), (e.get("pricingGroupName") or "").strip(), "", "", "Moved Out",
                             e.get("customerName") or ""] + [""] * 8 + [_dollars(e.get("totalAmount"))])
        elif kind == "aged-receivables":
            cols = ["Facility", "Unit", "Unit Type", "Tenant", "Total Due"] + ["0-30 Days", "31-60 Days", "61-90 Days", "91-120 Days", "120+ Days"]
            for e in sorted(raw["receivables"], key=lambda e: -(e.get("totalAmount") or 0)):
                by = {x.get("range"): x.get("amount") or 0 for x in e.get("ranges", [])}
                rows.append([name, (e.get("unitName") or "").strip(), (e.get("pricingGroupName") or "").strip(),
                             e.get("customerName") or "", _dollars(e.get("totalAmount"))]
                            + [_dollars(by.get(k)) for k in AGING[:5]])
        else:
            raise CubbyError(404, "No such report")
    return {"title": REPORTS[kind], "asOf": as_of, "columns": cols, "rows": rows}


async def cubby_snapshot_loop():
    """Started from main.py on the deployed API only. Copies Cubby into the
    database every 15 minutes (cubby_sync.sync_all), so the screen is current
    without anybody pressing Refresh, then writes the day's history row from
    the database (cubby_sync calls after_sync) on days nobody opens it.
    Blocking work runs in a thread (CLAUDE.md: never on the event loop)."""
    import cubby_sync
    await asyncio.sleep(180)
    while True:
        try:
            if configured():
                await asyncio.to_thread(cubby_sync.sync_all, "schedule")
            else:
                # Visible in GET /facility-ops/sync and the log, at most once an hour.
                await asyncio.to_thread(cubby_sync.record_not_configured)
        except Exception as e:  # noqa: BLE001
            print(f"[cubby] loop error: {type(e).__name__}: {getattr(e, 'message', '')}")
        # StorTrack (Market Rates, Oct 2026): rides this loop at a lower
        # cadence - ops_stortrack acts only every few hours and does nothing
        # without the warehouse key. Its own try, so it can never stop Cubby.
        try:
            import ops_stortrack
            await asyncio.to_thread(ops_stortrack.sync_if_due)
        except Exception as e:  # noqa: BLE001
            print(f"[stortrack] loop error: {type(e).__name__}")
        await asyncio.sleep(SYNC_EVERY_SEC)
