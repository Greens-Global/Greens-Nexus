"""Ops Site Map + the customer unit map (Neil, Ops review Oct 20 2026).

Two routers over the same site models (routers/site_models.py, Neil's, read-only
from here):

  ops     /facility-ops/site-map...   Operations grant. The Site Map tab: the
          owner model for the facility picked in Operations plus, per unit, the
          facts behind the layers (occupancy, days vacant, our rate against the
          market median for that size), the facility's Customer Entrance, and
          the customer links. Per unit (`/unit`, Oct 20 2026): the tenant's
          name and lease / money facts and the unit's tickets - staff only,
          the same Operations read as the Collections and Units tabs.
  public  /unit-map/...               No login. ONE customer's unit on the map:
          the site geometry, the gates, the path steps and that unit - never
          another unit's number, never occupancy, never tenant data.

The customer link is `/find/<token>`. The token is `<payload><hmac>` (urlsafe
base64) over {model id, unit} with the server's signing secret
(secret_box.signing_secret, same as the iCal feed and the task links) under its
own context, so editing the unit or the facility in the URL breaks the
signature. A link minted from 12/2026 carries its own end (`e`, inside the
signature): TOKEN_TTL_DAYS, a year - a customer keeps their unit for months,
and a link forwarded on or left in an old inbox stops pointing at their unit
once the tenancy is likely over. Links minted before that have no end; they
keep working until LEGACY_UNTIL (also a year), then stop. An expired link
asks the office for a new one, and the Cubby template link below mints a
fresh token every time it is opened, so a customer who uses the email again
is never stuck.

Cubby's message templates can only fill in variables (`${...}`), so Cubby
cannot sign a token. For the rental confirmation email there is a template
link instead: `/find/u?f=<model id>&k=<facility key>&unit=<unit>`. The facility
key is an HMAC of the model id - it proves the link came from us for THAT
facility, and the server turns it into the signed token. Someone holding the
key can ask for another unit number at that facility; what they get back is
that unit's place on the map, which is what the old /map page already shows
for every unit, and still no occupancy or tenant data. See
docs/Customer-Unit-Map.md.

Both public routes are in RequestRateLimit.SENSITIVE_PREFIXES (30 / minute
per IP) and TOKEN_PATH_PREFIXES (the trip log never records a token).
"""
import asyncio
import base64
import hmac
import json
import math
import time
from datetime import date, datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models
import ops_market
import secret_box
from app_url import app_url
from auth import get_current_user, require_level_or_module
from database import get_db
from routers import site_models

_SIGNER = secret_box.Signer("unit-map", "nexus-unit-map-DEV-ONLY-key-set-NEXUS_VAULT_KEY")
_CONTEXT = b"unit-map:v1:"
_KEY_CONTEXT = b"unit-map-facility:v1:"
_SIG_LEN = 16
_KEY_LEN = 9          # bytes -> 12 url-safe characters
_UNIT_MAX = 12
TOKEN_TTL_DAYS = 365
# Tokens minted before expiry existed carry no `e`; accepted until this day.
LEGACY_UNTIL = datetime(2027, 12, 31, tzinfo=timezone.utc).timestamp()
SETTING_PREFIX = "unit_map:entrance:"
MARKET_BAND = 0.05    # within 5% of the market median counts as "at market"

ops_router = APIRouter(
    prefix="/facility-ops/site-map",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(2, "operations", "viewer"))],
)
public_router = APIRouter(prefix="/unit-map", tags=["Customer Unit Map"])
require_ops_edit = require_level_or_module(2, "operations", "editor")


# ── Tokens ────────────────────────────────────────────────────────────────

def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def clean_unit(unit: str) -> str:
    """Same short forms as the map's search box: `c14` and `C 214` -> C014 / C214."""
    s = "".join((unit or "").split()).upper()
    if len(s) > _UNIT_MAX or not all(ch.isalnum() or ch == "-" for ch in s):
        return ""
    if len(s) >= 2 and s[0].isalpha() and s[1:].isdigit() and len(s) <= 4:
        return s[0] + s[1:].zfill(3)
    if len(s) >= 3 and s[0].isalpha() and s[-1].isalpha() and s[1:-1].isdigit() and len(s) <= 5:
        return s[0] + s[1:-1].zfill(3) + s[-1]
    return s


def make_token(pid: str, unit: str, now: Optional[float] = None) -> str:
    expires = int((time.time() if now is None else now) + TOKEN_TTL_DAYS * 86400)
    payload = json.dumps({"p": pid, "u": unit, "e": expires}, separators=(",", ":")).encode()
    sig = _SIGNER.mac(_CONTEXT + payload)[:_SIG_LEN]
    return _b64(payload + sig)


def parse_token(token: str, now: Optional[float] = None) -> Optional[Dict[str, str]]:
    """{"pid", "unit"} for a well-signed token that has not run out, else None."""
    try:
        raw = _unb64(token or "")
        if len(raw) <= _SIG_LEN:
            return None
        payload, sig = raw[:-_SIG_LEN], raw[-_SIG_LEN:]
        if len(sig) != _SIG_LEN or not _SIGNER.verify(_CONTEXT + payload, sig, _SIG_LEN):
            return None
        data = json.loads(payload)
        pid, unit = str(data.get("p") or ""), str(data.get("u") or "")
        if not pid or not unit:
            return None
        now = time.time() if now is None else now
        ends = data.get("e")
        if ends is None:
            if now > LEGACY_UNTIL:     # an old link with no end of its own
                return None
        elif not isinstance(ends, int) or now > ends:
            return None
        return {"pid": pid, "unit": unit}
    except Exception:
        return None


def facility_key(pid: str) -> str:
    return _b64(_SIGNER.mac(_KEY_CONTEXT + pid.encode())[:_KEY_LEN])


def check_facility_key(pid: str, key: str) -> bool:
    """A key made before the derived signing key (12/09/2026) still opens."""
    ok = False
    for m in _SIGNER.macs(_KEY_CONTEXT + pid.encode()):
        ok = (bool(key) and hmac.compare_digest(_b64(m[:_KEY_LEN]), key)) or ok
    return ok


def customer_url(pid: str, unit: str) -> str:
    return f"{app_url()}/find/{make_token(pid, unit)}"


def template_url(pid: str, unit_placeholder: str = "${unit.name}") -> str:
    return f"{app_url()}/find/u?f={pid}&k={facility_key(pid)}&unit={unit_placeholder}"


# ── Entrance ──────────────────────────────────────────────────────────────

def gate_latlng(model: Dict[str, Any], uv) -> Optional[Dict[str, float]]:
    """A point of the model's local frame (u, v meters) as lat / lng. The frame
    stores the bearing of +u and the north direction in (u, v): north meters =
    u*n0 + v*n1, east meters = u*n1 - v*n0."""
    f = model.get("frame") or {}
    n = f.get("north")
    if not n or uv is None or not f.get("mPerDegLat") or not f.get("mPerDegLon"):
        return None
    u, v = float(uv[0]), float(uv[1])
    north = u * n[0] + v * n[1]
    east = u * n[1] - v * n[0]
    return {"lat": round(f["lat0"] + north / f["mPerDegLat"], 6), "lng": round(f["lon0"] + east / f["mPerDegLon"], 6)}


def _read_setting(db: Session, pid: str) -> Dict[str, Any]:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTING_PREFIX + pid).first()
    if not row or not row.value:
        return {}
    try:
        data = json.loads(row.value)
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def entrance_for(db: Session, model: Dict[str, Any], staff: bool = False) -> Dict[str, Any]:
    """The Customer Entrance: the facility's setting when there is one, else the
    model's main gate. Never the street address pin (Fairfield: that pin lands
    in the landscape yard next door)."""
    pid = (model.get("property") or {}).get("id") or ""
    s = _read_setting(db, pid)
    gates = model.get("gates") or []
    gate = gates[0] if gates else {}
    if isinstance(s.get("lat"), (int, float)) and isinstance(s.get("lng"), (int, float)):
        out = {"lat": s["lat"], "lng": s["lng"], "note": s.get("note") or "", "source": "setting", "name": gate.get("name") or "Entrance"}
    else:
        at = gate_latlng(model, gate.get("uv"))
        out = {**(at or {"lat": None, "lng": None}), "note": "", "source": "gate" if at else "none", "name": gate.get("name") or "Entrance"}
    if out.get("lat") is not None:
        out["mapsUrl"] = f"https://www.google.com/maps/dir/?api=1&destination={out['lat']},{out['lng']}"
    if staff:
        out["updatedBy"] = s.get("updatedBy") or ""
        out["updatedAt"] = s.get("updatedAt") or ""
    return out


# ── Customer view ─────────────────────────────────────────────────────────

def customer_view(db: Session, pid: str, unit: str) -> Dict[str, Any]:
    """The site with ONE unit on it. Built from the snapshot geometry only, so a
    customer's page load never calls Cubby and carries no occupancy at all."""
    model = site_models.load_model(pid)   # 404s for an unknown id
    pub = site_models.public_view(model)
    hit = next((u for u in pub["units"] if u.get("n") == unit), None)
    if hit is None:
        raise HTTPException(status_code=404, detail="This unit is not on the map yet - the office can point you to it.")
    building = next((b for b in pub["buildings"] if b.get("id") == hit.get("b")), None)
    zone = next((z for z in (pub.get("zones") or []) if z.get("id") == hit.get("b")), None)
    return {
        "property": pub["property"], "frame": pub["frame"], "image": pub["image"], "imageWide": pub["imageWide"],
        "parcel": pub["parcel"], "pad": pub["pad"], "gates": pub["gates"], "buildings": pub["buildings"],
        "zones": pub["zones"], "units": [hit], "sources": [], "layout": pub["layout"],
        "live": {"source": "snapshot", "unplaced": []},
        "unit": hit, "building": (building or {}).get("name") or (zone or {}).get("name") or "",
        "entrance": entrance_for(db, model),
    }


def _customer(db: Session, pid: str, unit: str) -> Dict[str, Any]:
    return customer_view(db, pid, unit)


@public_router.get("/t/{token}")
async def public_unit_map(token: str, db: Session = Depends(get_db)):
    data = parse_token(token)
    if not data:
        raise HTTPException(status_code=404, detail="This link is not valid. Ask the office for a new one.")
    return await asyncio.to_thread(_customer, db, data["pid"], data["unit"])


@public_router.get("/u")
async def public_unit_map_template(f: str = "", k: str = "", unit: str = "", db: Session = Depends(get_db)):
    """The Cubby template link: a facility key + a unit number -> the signed token
    and the same customer view, so the page can swap its address to /find/<token>."""
    pid = (f or "").strip()
    if not site_models._SLUG.fullmatch(pid) or not check_facility_key(pid, (k or "").strip()):
        raise HTTPException(status_code=404, detail="This link is not valid. Ask the office for a new one.")
    name = clean_unit(unit)
    if not name:
        raise HTTPException(status_code=404, detail="This link has no unit number. Ask the office for a new one.")
    view = await asyncio.to_thread(_customer, db, pid, name)
    return {**view, "token": make_token(pid, name)}


# ── Ops: model + layer facts ──────────────────────────────────────────────

def model_for_facility(facility_id: str) -> Optional[str]:
    for m in site_models.list_models():
        if m.get("cubbyFacilityId") and m["cubbyFacilityId"] == facility_id:
            return m["id"]
    return None


def _days_between(a: str, b: date) -> Optional[int]:
    try:
        return max(0, (b - date.fromisoformat((a or "")[:10])).days)
    except ValueError:
        return None


def market_verdict(rate: int, median: Optional[int]) -> Optional[str]:
    if not rate or not median:
        return None
    if rate < median * (1 - MARKET_BAND):
        return "under"
    if rate > median * (1 + MARKET_BAND):
        return "over"
    return "at"


def unit_facts(rent_roll: List[dict], leases: List[dict], market: Dict[str, dict], today: date) -> Dict[str, dict]:
    """Per unit name: status, rent, street rate, days vacant (from the last
    move-out Cubby has for the unit) and our rate against the market median for
    its size. `market` is ops_market.latest_rates output. Pure."""
    last_out: Dict[str, str] = {}
    for le in leases:
        uid, out = le.get("unitId") or "", (le.get("moveOutDate") or "")[:10]
        if uid and out and out <= today.isoformat() and out > last_out.get(uid, ""):
            last_out[uid] = out
    facts: Dict[str, dict] = {}
    for r in rent_roll:
        name = (r.get("unitName") or "").strip().upper()
        if not name:
            continue
        status = r.get("status") or ""
        rented = status == "RENTED"
        rent = int(r.get("monthlyRentalAmount") or 0) if rented else 0
        street = int(r.get("standardRate") or 0)
        group = (r.get("pricingGroupName") or "").strip()
        parking = "parking" in group.lower()
        seen = market.get(ops_market.size_key(r.get("width"), r.get("depth"), parking), {}) if r.get("width") and r.get("depth") else {}
        rates = sorted(o["rate_cents"] for o in seen.values())
        median = int(round(sorted(rates)[len(rates) // 2] if len(rates) % 2 else (rates[len(rates) // 2 - 1] + rates[len(rates) // 2]) / 2)) if rates else None
        ours = rent if rented else street
        vacant_since = last_out.get(r.get("unitId") or "") if status == "VACANT" else ""
        facts[name] = {
            "status": "rented" if rented else "vacant" if status == "VACANT" else "off-market",
            "type": group, "rent": rent, "street": street, "rate": ours,
            "vacantSince": vacant_since, "daysVacant": _days_between(vacant_since, today) if vacant_since else None,
            "marketMedian": median, "marketCount": len(rates),
            "market": market_verdict(ours, median) if len(rates) >= ops_market.MIN_COMPETITORS else None,
            "marketPct": round(100 * (ours - median) / median) if median and ours and len(rates) >= ops_market.MIN_COMPETITORS else None,
        }
    return facts


def facility_kpis(rent_roll: List[dict], receivables: List[dict], leases: List[dict], today: date) -> Dict[str, Any]:
    """The panel's money line (Visesh, Oct 20 2026): rent roll, past due (and
    how many tenants owe), economic occupancy (rent of the leased units over the
    street rate of every rentable unit) and this month's move-ins / move-outs.
    Pure; synced rows only. Cents throughout."""
    rented = [r for r in rent_roll if r.get("status") == "RENTED"]
    rentable = [r for r in rent_roll if r.get("status") in ("RENTED", "VACANT")]
    rent = sum(int(r.get("monthlyRentalAmount") or 0) for r in rented)
    potential = sum(int(r.get("standardRate") or 0) for r in rentable)
    owing = [e for e in receivables if int(e.get("totalAmount") or 0) > 0]
    month, today_s = today.isoformat()[:7], today.isoformat()
    ins = sum(1 for le in leases if _day(le.get("moveInDate"))[:7] == month and _day(le.get("moveInDate")) <= today_s)
    outs = sum(1 for le in leases if _day(le.get("moveOutDate"))[:7] == month and _day(le.get("moveOutDate")) <= today_s)
    return {
        "rentRoll": rent, "potential": potential,
        "economicPct": round(100 * rent / potential, 1) if potential else None,
        "pastDue": sum(int(e.get("totalAmount") or 0) for e in owing),
        "pastDueTenants": len({e.get("customerId") or e.get("unitId") for e in owing}),
        "moveIns": ins, "moveOuts": outs, "month": month,
    }


def _cubby_rows(facility_id: str):
    import cubby
    for fac, raw in cubby._rows():
        if fac.get("facilityId") == facility_id:
            return fac, raw
    return None, None


def _site_map(db: Session, facility_id: str) -> Dict[str, Any]:
    pid = model_for_facility(facility_id)
    if not pid:
        raise HTTPException(status_code=404, detail="No site model for this facility yet")
    model = site_models.with_live(site_models.load_model(pid))
    fac, raw = None, None
    try:
        fac, raw = _cubby_rows(facility_id)
    except Exception as e:  # noqa: BLE001 - the map still draws from the model's own Cubby link
        print(f"[unit_map] cubby rows unavailable: {type(e).__name__}")
    today = date.today()
    facts: Dict[str, dict] = {}
    kpis: Optional[Dict[str, Any]] = None
    if raw:
        try:
            today = date.fromisoformat(raw["today"].isoformat() if hasattr(raw.get("today"), "isoformat") else str(raw.get("today")))
        except (ValueError, TypeError):
            pass
        rates = db.query(models.OpsCompetitorRate).filter(models.OpsCompetitorRate.facility_id == facility_id).all()
        active = {c.id for c in db.query(models.OpsCompetitor).filter(models.OpsCompetitor.facility_id == facility_id,
                                                                   models.OpsCompetitor.active == True).all()}  # noqa: E712
        obs = [{"competitor_id": r.competitor_id, "width": r.width, "depth": r.depth, "parking": bool(r.parking),
                "rate_cents": r.rate_cents, "observed_on": r.observed_on, "created_at": r.created_at}
               for r in rates if r.competitor_id in active]
        market = ops_market.latest_rates(obs, today)
        facts = unit_facts(raw.get("rent_roll") or [], raw.get("leases") or [], market, today)
        kpis = facility_kpis(raw.get("rent_roll") or [], raw.get("receivables") or [], raw.get("leases") or [], today)
    return {
        "facilityId": facility_id, "modelId": pid, "facility": (fac or {}).get("name") or (model.get("property") or {}).get("name") or "",
        "model": model, "facts": facts, "kpis": kpis, "asOf": today.isoformat(),
        "marketBand": MARKET_BAND, "minCompetitors": ops_market.MIN_COMPETITORS,
        "entrance": entrance_for(db, model, staff=True),
        "cubbyTemplate": template_url(pid),
    }


@ops_router.get("/facilities")
async def site_map_facilities():
    """Which Operations facilities have a site model, keyed by Cubby facility id."""
    rows = await asyncio.to_thread(site_models.list_models)
    return [{"facilityId": m["cubbyFacilityId"], "modelId": m["id"], "name": m["name"]} for m in rows if m.get("cubbyFacilityId")]


@ops_router.get("")
async def site_map(facility_id: str, db: Session = Depends(get_db)):
    return await asyncio.to_thread(_site_map, db, facility_id)


class LinkIn(BaseModel):
    facility_id: str
    unit: str


@ops_router.post("/customer-link")
async def customer_link(body: LinkIn):
    pid = await asyncio.to_thread(model_for_facility, body.facility_id)
    if not pid:
        raise HTTPException(status_code=404, detail="No site model for this facility yet")
    name = clean_unit(body.unit)
    units = {u.get("n") for u in (await asyncio.to_thread(site_models.load_model, pid)).get("units", [])}
    if not name or name not in units:
        raise HTTPException(status_code=400, detail=f"Unit {name or body.unit} is not on this facility's map")
    return {"url": customer_url(pid, name), "unit": name}


class EntranceIn(BaseModel):
    facility_id: str
    lat: Optional[float] = None
    lng: Optional[float] = None
    note: Optional[str] = ""


def _save_entrance(db: Session, body: EntranceIn, email: str) -> Dict[str, Any]:
    pid = model_for_facility(body.facility_id)
    if not pid:
        raise HTTPException(status_code=404, detail="No site model for this facility yet")
    model = site_models.load_model(pid)
    key = SETTING_PREFIX + pid
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == key).first()
    now = datetime.now(timezone.utc).isoformat()
    if body.lat is None and body.lng is None:
        if row:
            db.delete(row)          # back to the model's main gate
            db.commit()
        return entrance_for(db, model, staff=True)
    if body.lat is None or body.lng is None or not (math.isfinite(body.lat) and math.isfinite(body.lng)) \
            or not (-90 <= body.lat <= 90 and -180 <= body.lng <= 180):
        raise HTTPException(status_code=400, detail="Enter both a latitude and a longitude")
    # A pin far from the site is a typo (a dropped minus sign, swapped fields)
    gate = gate_latlng(model, ((model.get("gates") or [{}])[0]).get("uv")) or {}
    if gate and (abs(gate["lat"] - body.lat) > 0.02 or abs(gate["lng"] - body.lng) > 0.02):
        raise HTTPException(status_code=400, detail="That point is more than a mile from this facility - check the numbers")
    value = json.dumps({"lat": round(body.lat, 6), "lng": round(body.lng, 6), "note": (body.note or "").strip()[:300],
                        "updatedBy": email, "updatedAt": now})
    if row is None:
        row = models.NexusSetting(key=key)
        db.add(row)
    row.value, row.updated_by, row.updated_at = value, email, now
    db.commit()
    return entrance_for(db, model, staff=True)


@ops_router.put("/entrance")
async def save_entrance(body: EntranceIn, db: Session = Depends(get_db), user: dict = Depends(require_ops_edit)):
    return await asyncio.to_thread(_save_entrance, db, body, (user or {}).get("email") or "")


# ── Ops: one unit's tenant, lease and tickets (Oct 20 2026) ───────────────
#
# What the unit card shows for a leased unit: the tenant's NAME and the lease /
# money facts (move-in, rent vs street, balance and days past due, autopay,
# the next rent change, lease status) plus a link into Cubby. Never a phone,
# email or street address: the output is built key by key below, nothing is
# passed through from Cubby's row. Staff only (the ops router's Operations
# read); the public customer map never reaches any of this.

AGING_DAYS = {"d0_30": 0, "d30_60": 30, "d60_90": 60, "d90_120": 90, "d120_plus": 120}
TICKETS_RECENT = 5


def _day(v) -> str:
    s = str(v or "")[:10]
    try:
        date.fromisoformat(s)
        return s
    except ValueError:
        return ""


def unit_detail(row: dict, receivable: Optional[dict], leases: List[dict], today: date) -> Dict[str, Any]:
    """One rent-roll line (+ that unit's receivable and leases) -> the card's
    facts. Pure; whitelisted keys only."""
    import cubby
    status = row.get("status") or ""
    rented = status == "RENTED"
    out: Dict[str, Any] = {
        "unit": (row.get("unitName") or "").strip().upper(),
        "status": "rented" if rented else "vacant" if status == "VACANT" else "off-market",
        "type": (row.get("pricingGroupName") or "").strip(), "street": int(row.get("standardRate") or 0),
        "tenant": None, "vacantSince": "", "daysVacant": None,
    }
    uid = row.get("unitId") or ""
    mine = [le for le in leases if (le.get("unitId") or "") == uid]
    today_s = today.isoformat()
    if not rented:
        outs = sorted(d for d in (_day(le.get("moveOutDate")) for le in mine) if d and d <= today_s)
        if outs and status == "VACANT":
            out["vacantSince"] = outs[-1]
            out["daysVacant"] = _days_between(outs[-1], today)
        return out
    current = [le for le in mine if not (_day(le.get("moveOutDate")) and _day(le.get("moveOutDate")) <= today_s)]
    lease = max(current, key=lambda le: _day(le.get("moveInDate")), default={})
    rec = receivable or {}
    balance = int(rec.get("totalAmount") or 0)
    ranges = {cubby.AGING_KEYS.get(x.get("range"), "unknown"): x.get("amount") or 0 for x in rec.get("ranges") or []}
    oldest = next((k for k in ("d120_plus", "d90_120", "d60_90", "d30_60", "d0_30") if ranges.get(k)), "")
    paid = _day(row.get("paidThroughDate"))
    days_due = 0
    if balance > 0:
        days_due = (today - date.fromisoformat(paid)).days if paid and paid < today_s else AGING_DAYS.get(oldest, 0)
    move_in = _day(row.get("moveInDate")) or _day(lease.get("moveInDate"))
    change = None
    if lease.get("rentChangeScheduledDate") and lease.get("rentChangeNewRentAmount") is not None:
        change = {"date": _day(lease.get("rentChangeScheduledDate")), "rent": int(lease.get("rentChangeNewRentAmount") or 0)}
    move_out = _day((lease.get("scheduledMoveOut") or {}).get("moveOutDate"))
    overlocked = bool(row.get("overlockApplied"))
    out["tenant"] = {
        "name": (row.get("customerName") or "").strip(),
        "moveIn": move_in, "daysInUnit": _days_between(move_in, today) if move_in else None,
        "rent": int(row.get("monthlyRentalAmount") or 0),
        "balance": balance, "daysPastDue": days_due,
        "paidThrough": paid, "autoPay": bool(row.get("autoPayEnabled")),
        "rentChange": change, "moveOut": move_out, "overlocked": overlocked,
        "leaseStatus": "moving-out" if move_out else "overlocked" if overlocked else "past-due" if balance > 0 else "current",
        "cubbyUrl": cubby._tenant_url(row.get("customerId") or ""),
        # Cubby's id for the tenant: opens the Operations drill-down (ledger).
        "customerId": row.get("customerId") or "",
    }
    return out


COVERAGE_KIND = {"ORGANISATION": "facility", "ORGANIZATION": "facility", "PRIVATE_POLICY": "private"}
PAY_METHOD = {"CREDIT_CARD": "Card", "OFFLINE_CARD": "Card (Offline)", "ACH": "ACH", "CASH": "Cash", "CHECK": "Check",
              "DIRECT_DEBIT": "Direct Debit"}
PAY_STATUS = {"SUCCEEDED": "Paid", "DECLINED": "Declined", "REJECTED": "Rejected", "FAILED": "Failed",
              "DIRECT_DEBIT_RETURN": "Returned", "DISPUTED": "Disputed", "REFUNDED": "Refunded", "PENDING": "Pending"}
PAYMENTS_SHOWN = 3


def _all_rows():
    """[(facility, raw)] for every facility - the tenant's units elsewhere and
    their payments. The synced cubby_* rows behind the Operations summary."""
    import cubby
    return cubby._rows()


def _short_name(fac: dict) -> str:
    name = (fac.get("name") or "").strip()
    return name.replace("Greens Storage", "").strip() or name


def _compliance_missing(lease_id: str, facility_id: str) -> Optional[List[str]]:
    """Open lease documents from the Lease Compliance report's last saved answer
    (ops_report_cache) - never a live Cubby call. None = not known yet."""
    if not lease_id:
        return None
    import ops_reports
    from database import SessionLocal
    db = SessionLocal()
    try:
        row = db.get(models.OpsReportCache, f"compliance:{facility_id}:current")
        payload = (row.payload or {}) if row else None
    finally:
        db.close()
    if payload is None:
        return None
    hit = next((c for c in payload.get("compliances") or [] if c.get("leaseId") == lease_id), None)
    if hit is None:
        return None
    docs = {x.get("type"): (x.get("status") or "").upper() for x in hit.get("documents") or []}
    return [label for t, _, label in ops_reports.DOC_TYPES if docs.get(t) and docs[t] not in ops_reports.DOC_OK]


def _word(code: str) -> str:
    return (code or "").replace("_", " ").title()


def tenant_extras(customer_id: str, facility_id: str, unit: str, lease: dict, rows) -> Dict[str, Any]:
    """The tenant card's second half (Visesh, Oct 20 2026): the tenant's other
    units here and at the other facilities, their last payments, and the
    lease's coverage. Pure; built key by key - a payment's reason text, a
    policy number and every contact field stay behind."""
    import cubby
    others: List[Dict[str, Any]] = []
    pays: List[dict] = []
    for fac, raw in rows or []:
        fid = fac.get("facilityId") or ""
        for r in (raw or {}).get("rent_roll") or []:
            name = (r.get("unitName") or "").strip().upper()
            if customer_id and r.get("customerId") == customer_id and r.get("status") == "RENTED" \
                    and not (fid == facility_id and name == unit):
                others.append({"unit": name, "facilityId": fid, "facility": _short_name(fac), "here": fid == facility_id,
                               "rent": int(r.get("monthlyRentalAmount") or 0)})
        pays += [p for p in (raw or {}).get("payments") or [] if customer_id and p.get("customerId") == customer_id]
    others.sort(key=lambda x: (not x["here"], x["facility"], x["unit"]))
    pays.sort(key=lambda p: p.get("createdAt") or "", reverse=True)
    payments = [{"date": _day(p.get("createdAt")), "amount": int(p.get("amount") or 0),
                 "method": PAY_METHOD.get(p.get("methodType") or "", _word(p.get("methodType") or "")),
                 "status": PAY_STATUS.get(p.get("status") or "", _word(p.get("status") or "")),
                 "failed": (p.get("status") or "") in cubby.FAILED_PAYMENT}
                for p in pays[:PAYMENTS_SHOWN]]
    lease = lease or {}
    cov = lease.get("coverage") or {}
    kind = COVERAGE_KIND.get((cov.get("coverageType") or "").upper(), "none")
    coverage = {"kind": kind, "amount": int(cov.get("coverageAmount") or 0) if kind == "facility" else 0,
                "premium": int(cov.get("premiumAmount") or 0) if kind == "facility" else 0,
                "policyOnFile": bool(lease.get("privatePolicyNumber")) if kind == "private" else False,
                "policyExpires": _day(lease.get("privatePolicyExpirationDate")) if kind == "private" else ""}
    return {"otherUnits": others, "payments": payments, "coverage": coverage}


def _ticket_row(t) -> Dict[str, Any]:
    from property_links import CLOSED_STATES
    return {"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or "new",
            "priority": t.priority or "medium", "createdAt": t.created_at or "", "resolvedAt": t.resolved_at or "",
            "closed": (t.status or "") in CLOSED_STATES}


def unit_tickets(db: Session, facility_id: str, unit: str, user: dict) -> Dict[str, Any]:
    """Open and recently closed tickets on this unit of the facility's property.
    A private property stays private and the company wall applies, as on the
    maintenance layer (facility_maintenance_map.build_map)."""
    import auth
    import property_links
    import ticket_property_link as L
    prop = L.property_for_facility(db, facility_id)
    if prop is None or not property_links.viewable(prop, user):
        return {"property": None, "open": [], "recent": []}
    ids = property_links.group_ids(db, prop, user)
    want = " ".join((unit or "").split()).lower()
    scope = auth.company_scope(user, db)
    rows = [t for t in db.query(models.TaskTicket).filter(models.TaskTicket.property_asset_id.in_(ids)).all()
            if " ".join((t.property_unit or "").split()).lower() == want and not (t.deleted_at or "")
            and (scope is None or (t.company_id or "") in scope)]
    rows.sort(key=lambda t: t.created_at or "", reverse=True)
    items = [_ticket_row(t) for t in rows]
    recent = sorted((x for x in items if x["closed"]), key=lambda x: x["resolvedAt"] or x["createdAt"], reverse=True)
    return {"property": {"id": prop.id, "name": property_links.display_name(prop)},
            "open": [x for x in items if not x["closed"]], "recent": recent[:TICKETS_RECENT]}


def _unit_card(db: Session, facility_id: str, unit: str, user: dict) -> Dict[str, Any]:
    name = clean_unit(unit)
    if not name:
        raise HTTPException(status_code=400, detail="Enter a unit number")
    out: Dict[str, Any] = {"unit": name, "status": "", "tenant": None, "connected": False}
    try:
        _fac, raw = _cubby_rows(facility_id)
    except Exception as e:  # noqa: BLE001 - the tickets still answer without Cubby
        print(f"[unit_map] cubby rows unavailable: {type(e).__name__}")
        raw = None
    if raw:
        today = date.today()
        try:
            today = date.fromisoformat(str(raw.get("today"))[:10])
        except (ValueError, TypeError):
            pass
        row = next((r for r in raw.get("rent_roll") or [] if (r.get("unitName") or "").strip().upper() == name), None)
        out["connected"] = True
        if row is not None:
            rec = next((e for e in raw.get("receivables") or [] if (e.get("unitId") or "") == (row.get("unitId") or "")), None)
            out.update(unit_detail(row, rec, raw.get("leases") or [], today))
            t = out.get("tenant")
            if t:
                uid = row.get("unitId") or ""
                lease = max((le for le in raw.get("leases") or [] if (le.get("unitId") or "") == uid
                             and not (_day(le.get("moveOutDate")) and _day(le.get("moveOutDate")) <= today.isoformat())),
                            key=lambda le: _day(le.get("moveInDate")), default={})
                try:
                    rows = _all_rows()
                except Exception as e:  # noqa: BLE001 - this facility's own rows still answer
                    print(f"[unit_map] all cubby rows unavailable: {type(e).__name__}")
                    rows = [({"facilityId": facility_id}, raw)]
                t.update(tenant_extras(t["customerId"], facility_id, name, lease, rows))
                try:
                    t["compliance"] = _compliance_missing(lease.get("leaseId") or "", facility_id)
                except Exception as e:  # noqa: BLE001 - the card shows no compliance line
                    print(f"[unit_map] compliance unavailable: {type(e).__name__}")
                    t["compliance"] = None
    out["tickets"] = unit_tickets(db, facility_id, name, user)
    return out


@ops_router.get("/unit")
async def site_map_unit(facility_id: str, unit: str, db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    return await asyncio.to_thread(_unit_card, db, facility_id, unit, user)


def _ticket_tenant(db: Session, property_id: str, unit: str, user: dict) -> Dict[str, Any]:
    import property_links
    import ticket_property_link as L
    pid = (property_id or "").strip()
    prop = db.get(models.PropertyAsset, pid) if pid else None
    want = " ".join((unit or "").split()).upper()
    if prop is None or not property_links.viewable(prop, user) or not want or want == L.COMMON_AREA.upper():
        return {"tenant": ""}
    fid = L.facility_for_property(db, prop)
    if not fid:
        return {"tenant": ""}
    try:
        _fac, raw = _cubby_rows(fid)
    except Exception:  # noqa: BLE001 - nothing to add without Cubby
        return {"tenant": ""}
    row = next((r for r in (raw or {}).get("rent_roll") or [] if (r.get("unitName") or "").strip().upper() == want), None)
    if not row or row.get("status") != "RENTED":
        return {"tenant": ""}
    return {"tenant": (row.get("customerName") or "").strip()}


@ops_router.get("/tenant")
async def ticket_tenant(property_id: str = "", unit: str = "", db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    """The tenant renting a ticket's unit (the ticket drawer's property block). Name only, staff only."""
    return await asyncio.to_thread(_ticket_tenant, db, property_id, unit, user)
