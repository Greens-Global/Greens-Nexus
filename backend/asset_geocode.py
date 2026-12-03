"""Asset Management geocoding, on the server (Oct 21 2026).

The portfolio map used to geocode every address from the browser, one call a
second to nominatim.openstreetmap.org, on every open - against Nominatim's
usage policy, a leak of the portfolio's addresses from every viewer's machine,
and a map that opened on all of North America and filled at a pin a second.

Now a loop here (main.py lifespan, in a thread, never on the event loop) looks
up each asset's address ONCE through the same Nominatim endpoint the location
setup already uses (site_address.py), paced at one request a second with a
User-Agent, and keeps the point on the asset's payload:

    payload["geo"] = {"lat": 33.1, "lng": -117.1, "for": "<the address it stands for>", "at": "<iso>"}

A miss is kept too (lat/lng None) so an address Nominatim cannot place is not
asked again for a month; a changed address is looked up again because `for`
no longer matches. Private assets (officers' residences) are never sent out.
The workspace ts is bumped whenever a point lands so open tabs pull it.

A GOOGLE MAPS LINK places the asset first (Neil, 12/02/2026: "google maps
should be the main driver"). The link's own point is read by the same reader
HR Work Sites and Construction use (maps_link.py) and written by the SERVER
only - never taken from a tab:

    payload["geo"] = {"lat", "lng", "source": "link", "link": <the link>, "precision", "at"}

on the row save for a full link or coordinates (no network), and by this loop
for a short share link (opened on Google hosts only) or an older link saved
before the check. A link that cannot be read is remembered on the address
point (`badLink`, `badLinkWhy`), the address places the pin meanwhile, and the
link is tried again a day later or as soon as it changes. A typed address with
no link is still looked up through Nominatim as before.
"""
import asyncio
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from database import SessionLocal
from models import PropertyAsset, PropertyWorkspaceMeta
import job_switch

PACE_SECONDS = 1.1          # Nominatim: at most one request a second (enforced by nominatim_pace)
BATCH = 25                  # assets per pass
RETRY_MISS_DAYS = 30
RETRY_BAD_LINK_DAYS = 1     # a short link Google would not open right now may open tomorrow
MAX_LINK = 2000
_UA = "GreensNexus/1.0 (asset portfolio map; one lookup per address)"


def address_of(payload: dict) -> str:
    """The address string the map pins - street, city, state, country - or ''."""
    if not payload or not (payload.get("address") or payload.get("city")):
        return ""
    parts = [str(payload.get(k) or "").strip() for k in ("address", "city", "state", "country")]
    return ", ".join(p for p in parts if p)


def link_of(payload: dict) -> str:
    """The asset's Google Maps link: `mapUrl`, else the "Google Maps Link" row
    of an older snapshot. '' when there is none."""
    v = str((payload or {}).get("mapUrl") or "").strip()
    if v:
        return v
    for g in (payload or {}).get("snapshot") or []:
        for f in (g.get("fields") or []) if isinstance(g, dict) else []:
            if isinstance(f, dict) and str(f.get("label") or "").strip().lower() == "google maps link":
                return str(f.get("value") or "").strip()
    return ""


def _older_than(at, days: int, now: datetime) -> bool:
    try:
        when = datetime.fromisoformat(str(at or "").replace("Z", "+00:00"))
    except ValueError:
        return True
    return now - when > timedelta(days=days)


def _link_geo(point: dict, link: str, now: datetime) -> dict:
    return {"lat": point["lat"], "lng": point["lng"], "source": "link", "link": link,
            "precision": point.get("precision") or "", "at": now.isoformat()}


def place_from_link(payload: dict, existing: Optional[dict], now: Optional[datetime] = None):
    """On a row save: the pin from the asset's Google Maps link, written by the
    server. None = save the row; (status, message) = refuse it, which happens
    only for a link that CHANGED in this save and cannot be read - an older
    link nobody touched never blocks a save (this loop marks it instead)."""
    from maps_link import MapLinkError, needs_resolving, parse_point
    now = now or datetime.now(timezone.utc)
    old = existing or {}
    old_geo = old.get("geo") if isinstance(old.get("geo"), dict) else {}
    geo = payload.get("geo") if isinstance(payload.get("geo"), dict) else {}
    # A link point is the server's: what a tab sends as one is never kept.
    if geo.get("source") == "link" or geo.get("badLink"):
        payload.pop("geo", None)
    link = link_of(payload)
    if not link:
        return None
    if old_geo.get("link") == link or old_geo.get("badLink") == link:
        payload["geo"] = old_geo                    # this link was read before
        return None
    changed = link != link_of(old)
    if len(link) > MAX_LINK:
        return (400, "Google Maps Link: that is too long to be a Google Maps link.") if changed else None
    if needs_resolving(link):
        return (400, "Google Maps Link: paste the link in the Google Maps Link box so Nexus can open it.") if changed else None
    try:
        point = parse_point(link)
    except MapLinkError as e:
        return (400, f"Google Maps Link: {e}") if changed else None
    payload["geo"] = _link_geo(point, link, now)
    return None


def needs_lookup(payload: dict, now: Optional[datetime] = None) -> bool:
    if payload.get("private") or payload.get("deleted"):
        return False
    now = now or datetime.now(timezone.utc)
    link = link_of(payload)
    geo = payload.get("geo") or {}
    if link:
        if geo.get("source") == "link" and geo.get("link") == link:
            return False
        if geo.get("badLink") != link or _older_than(geo.get("at"), RETRY_BAD_LINK_DAYS, now):
            return True
        # A link that cannot be read: the address places the pin as before.
    addr = address_of(payload)
    if not addr:
        return False
    geo = payload.get("geo") or {}
    if geo.get("for") != addr:
        return True
    if geo.get("lat") is None:                      # a miss: ask again after a month
        return _older_than(geo.get("at"), RETRY_MISS_DAYS, now)
    return False


def _place(payload: dict, fetch, resolve, now: datetime) -> dict:
    """The new geo for a row needs_lookup picked: from its link when the link
    reads, else from the address (the link's failure kept on it)."""
    from maps_link import MapLinkError
    link = link_of(payload)
    geo = payload.get("geo") or {}
    bad = {}
    if link:
        if geo.get("badLink") == link and not _older_than(geo.get("at"), RETRY_BAD_LINK_DAYS, now):
            bad = {"badLink": link, "badLinkWhy": geo.get("badLinkWhy") or ""}
        else:
            try:
                return _link_geo(resolve(link), link, now)
            except MapLinkError as e:
                bad = {"badLink": link, "badLinkWhy": str(e)}
    addr = address_of(payload)
    if not addr:
        return {"lat": None, "lng": None, "at": now.isoformat(), **bad}
    hit = fetch(addr)                               # raises when Nominatim is unhappy
    return {"lat": hit[0] if hit else None, "lng": hit[1] if hit else None,
            "for": addr, "at": now.isoformat(), **bad}


def _nominatim_search(query: str) -> Optional[tuple]:
    import httpx
    with httpx.Client(timeout=8.0, headers={"User-Agent": _UA, "Accept": "application/json"}) as c:
        r = c.get("https://nominatim.openstreetmap.org/search",
                  params={"format": "json", "limit": 1, "q": query})
    if r.status_code != 200:
        raise RuntimeError(f"nominatim {r.status_code}")
    rows = r.json() or []
    if not rows:
        return None
    return float(rows[0]["lat"]), float(rows[0]["lon"])


def paced_search(query: str) -> Optional[tuple]:
    """_nominatim_search behind the process-wide pacer (nominatim_pace.py),
    shared with the Customer Map loop, so the two together stay at one a second."""
    import nominatim_pace
    nominatim_pace.wait_turn()
    return _nominatim_search(query)


def geocode_pending(db, fetch=None, limit: int = BATCH, pace=None, resolve=None) -> int:
    """Places assets whose link or address has no point yet; how many it wrote.
    `fetch(query) -> (lat, lng) | None`, `resolve(link) -> maps_link point`
    and `pace()` are injectable for tests."""
    from maps_link import resolve_link
    fetch = fetch or paced_search                   # waits its turn with every other loop
    resolve = resolve or resolve_link
    pace = pace if pace is not None else (lambda: None)
    now = datetime.now(timezone.utc)
    done = 0
    for p in db.query(PropertyAsset).all():
        if done >= limit:
            break
        payload = dict(p.payload or {})
        if not needs_lookup(payload, now):
            continue
        key = (link_of(payload), address_of(payload))
        try:
            geo = _place(payload, fetch, resolve, now)
        except Exception as e:  # noqa: BLE001 - one bad lookup must not stop the pass
            print(f"[asset-geocode] {p.id}: {e}")
            break                                   # the service is unhappy; try again next pass
        # The lookup took a second or more; someone may have saved this asset
        # meanwhile. Write the point onto the row as it is NOW, and only if the
        # link and address are still the ones looked up.
        db.query(PropertyWorkspaceMeta).filter(PropertyWorkspaceMeta.id == 1).with_for_update().first()
        db.refresh(p)
        payload = dict(p.payload or {})
        if (link_of(payload), address_of(payload)) != key:
            db.rollback()
            pace()
            continue
        payload["geo"] = geo
        p.payload = payload
        meta = db.get(PropertyWorkspaceMeta, 1)
        if meta is not None:
            meta.ts = int(time.time() * 1000)
        db.commit()
        done += 1
        pace()
    return done


def run_pass() -> int:
    if job_switch.off("asset_geocode"):   # Workflows > Automations switch
        return 0
    db = SessionLocal()
    try:
        return geocode_pending(db)
    finally:
        db.close()


async def geocode_loop():
    from leader import is_background_leader
    await asyncio.sleep(45)                         # let startup settle
    while True:
        if not is_background_leader():            # one worker talks to Nominatim, not eight
            await asyncio.sleep(60)
            continue
        try:
            n = await asyncio.to_thread(run_pass)
            if n:
                print(f"[asset-geocode] placed {n} asset{'s' if n != 1 else ''}")
        except Exception as e:  # noqa: BLE001
            print(f"[asset-geocode] loop error: {e}")
        await asyncio.sleep(600)
