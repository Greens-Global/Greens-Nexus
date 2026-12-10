"""Underwriting: one of OUR OWN facilities, as a reading (12/09/2026).

An expansion, a conversion or a refinance of a property we already run starts
from what Operations holds - the units that exist today, what tenants pay and
what we ask - instead of a rent roll typed over again. This file turns a
facility's rows (`cubby_units`, the 15-minute Cubby sync) into the ONE reading
format (`underwriting_reading.clean`), so it is gone through on the deal's
Received tab like any package: a DRAFT, nothing in the deal until a person
ticks it.

The rules:

- Read only. Underwriting never writes to Operations or to Cubby.
- By Operations' own rule: the route (routers/underwriting_own.py) asks
  `ops_access.reach` which facilities the caller has; this file is handed rows.
- Unit types, counts and rents only. NEVER a tenant: no name, no unit number,
  no move-in date - the reading is an aggregate by size and type.
- Cubby's money is in cents; a reading is in dollars.
- A mailbox is not storage space (`ops_portfolio.is_mailbox`) and is left out,
  as Operations' own occupancy leaves it out.
"""
from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import ops_portfolio

MAX_TYPES = 150          # underwriting_reading.LIMITS["units"]


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


HOME_ZONE = "America/Los_Angeles"          # the company's clock, when a facility names no zone of its own


def _zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name or HOME_ZONE)
    except Exception:  # noqa: BLE001 - a zone name Cubby sent that this machine does not know
        return ZoneInfo(HOME_ZONE)


def local_day(iso: str, zone: str = "") -> str:
    """The day a stamp fell on at the facility, as 'YYYY-MM-DD': a sync at 1:15 AM
    UTC on the 9th was the evening of the 8th in California. '' when it is not a date."""
    try:
        d = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return ""
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(_zone(zone)).strftime("%Y-%m-%d")


def us_day(iso: str, zone: str = "") -> str:
    """'2026-12-09T15:04:00+00:00' -> '12/09/2026' on the facility's clock; '' when it is not a date."""
    day = local_day(iso, zone)
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}" if day else ""


def today(zone: str = "") -> str:
    return us_day(datetime.now(timezone.utc).isoformat(), zone)


def mix(rows) -> dict:
    """`rows`: (unit_name, data) per cubby_units row. The unit mix by size and
    type, and the totals the facts are worked out from."""
    groups: dict = {}
    t = {"units": 0, "occupied": 0, "sf": 0.0, "offMarket": 0, "mailboxes": 0, "rent": 0.0, "street": 0.0,
         "noStreet": 0, "noSize": 0}
    for unit_name, data in rows:
        d = data or {}
        rr, un = d.get("rentRoll") or {}, d.get("unit") or {}
        if not rr and not un:
            continue
        if ops_portfolio.is_mailbox({**rr, "unitName": rr.get("unitName") or unit_name}):
            t["mailboxes"] += 1
            continue
        w, dp = _f(rr.get("width") or un.get("width")), _f(rr.get("depth") or un.get("depth"))
        kind = (rr.get("pricingGroupName") or "").strip()
        size = f"{w:g}x{dp:g}" if w and dp else ""
        label = " ".join(x for x in (size, kind) if x) or "Other"
        status = ops_portfolio.unit_status(rr, un)
        rented = status == "occupied"
        street = _f(rr.get("standardRate")) / 100
        rent = _f(rr.get("monthlyRentalAmount")) / 100 if rented else 0.0
        g = groups.setdefault(label, {"label": label, "count": 0, "sf": round(w * dp), "occupied": 0, "rent": 0.0,
                                      "street": 0.0, "priced": 0})
        g["count"] += 1
        g["occupied"] += 1 if rented else 0
        g["rent"] += rent
        if street > 0:
            g["street"] += street
            g["priced"] += 1
        else:
            t["noStreet"] += 1
        t["units"] += 1
        t["occupied"] += 1 if rented else 0
        t["sf"] += w * dp
        t["rent"] += rent
        t["street"] += street
        t["noSize"] += 0 if size else 1
        if status in ("damaged", "unrentable"):
            t["offMarket"] += 1
    units = [{"label": g["label"][:60], "count": g["count"], "sf": g["sf"] or None, "occupied": g["occupied"],
              "rate": round(g["rent"] / g["occupied"], 2) if g["occupied"] else None,
              "streetRate": round(g["street"] / g["priced"], 2) if g["priced"] else None}
             for g in groups.values()]
    units.sort(key=lambda u: (u["sf"] or 0, u["label"].lower()))
    return {"units": units, "totals": t}


def _many(n: int, one: str, more: str = "") -> str:
    return f"{n:,} {one if n == 1 else (more or one + 's')}"


def reading(name: str, rows, *, synced_at: str = "", place: dict | None = None, zone: str = "") -> dict:
    """The facility as a reading (before `underwriting_reading.clean`). `place`:
    the address, city and state of its property, only when the caller may open it."""
    m = mix(rows)
    t, units = m["totals"], m["units"]
    as_of = us_day(synced_at, zone) or today(zone)
    src = f"Operations, as of {as_of}"
    left = 0
    if len(units) > MAX_TYPES:          # the smallest groups are the ones named, never silently dropped
        keep = sorted(units, key=lambda u: -u["count"])[:MAX_TYPES]
        left = sum(u["count"] for u in units) - sum(u["count"] for u in keep)
        units = sorted(keep, key=lambda u: (u["sf"] or 0, u["label"].lower()))
    for u in units:
        u["source"] = src

    facts = [{"key": "name", "value": name, "source": src}]
    for key in ("address", "city", "state"):
        if (place or {}).get(key):
            facts.append({"key": key, "value": place[key], "source": "Asset Management"})
    if t["units"]:
        facts.append({"key": "unitCount", "value": t["units"], "source": src})
        facts.append({"key": "physicalOccPct", "value": round(100 * t["occupied"] / t["units"], 1), "source": src,
                      "quote": f"{t['occupied']:,} of {_many(t['units'], 'unit')} rented"})
    if t["sf"] and not t["noSize"]:
        facts.append({"key": "nrsf", "value": round(t["sf"]), "source": src})
    if t["street"] > 0 and not t["noStreet"]:
        facts.append({"key": "economicOccPct", "value": round(min(100.0, 100 * t["rent"] / t["street"]), 1),
                      "source": src, "quote": "Rent tenants pay now over every unit at its standard rate"})

    notes = []
    if t["offMarket"]:
        notes.append({"text": f"{_many(t['offMarket'], 'unit is', 'units are')} off the market in Operations "
                              "(repairs, cleaning or held back). They are counted in the mix as not rented.",
                      "source": src})
    if t["noSize"]:
        notes.append({"text": f"{_many(t['noSize'], 'unit has', 'units have')} no size in Operations, so the rentable "
                              "square feet are not stated here.", "source": src})
    if t["noStreet"]:
        notes.append({"text": f"{_many(t['noStreet'], 'unit has', 'units have')} no standard rate in Operations, so "
                              "economic occupancy is not stated here.", "source": src})
    if left:
        notes.append({"text": f"{_many(left, 'unit')} in the smallest unit types did not fit in this reading.",
                      "source": src})

    parts = [_many(t["units"], "unit") + f" in {_many(len(units), 'type')}"] if t["units"] else []
    if t["units"]:
        parts.append(f"{t['occupied']:,} rented")
    summary = (f"{name} as Operations held it on {as_of}: {', '.join(parts)}."
               + (f" {_many(t['mailboxes'], 'mailbox', 'mailboxes')} left out." if t["mailboxes"] else "")
               if parts else "")
    return {"summary": summary, "files": [], "facts": facts if t["units"] else [], "units": units, "notes": notes}
