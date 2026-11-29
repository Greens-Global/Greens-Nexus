"""Operations pricing: every competitor listing, kept (Neil, 11/29/2026).

The StorTrack import (ops_stortrack.py) writes one price per competitor, size
and kind per day into `ops_competitor_rates`; when a competitor lists several
such units at different prices, one survives by chance. This module keeps
them ALL in `ops_competitor_listings`, in the shape ops_market_web reads, so
"the lowest matching web price stands for a competitor" is taken from the
competitor's real list.

OFF BY DEFAULT (Neil, 11/29/2026: "build it but not activate until my express
written permission"). The switch is the `nexus_settings` row

    key "ops_pricing"   value {"captureListings": true}

There is no screen for it yet and no code default turns it on: without that
row, or with anything but a JSON true in it, `capture` writes nothing. Turn it
on only with Neil's written permission. Nothing here changes a screen or
sends anything to Cubby; `ops_competitor_rates` and every screen that reads
it are untouched.

How a run is saved: the rows are grouped by (our facility, store, day). A
group whose listings are exactly what is already saved is left alone; a group
that differs (the feed corrected that day, or a listing came or went) is
replaced as a set, in the same transaction. Nothing outside the days a run
read is touched. The first run after the switch is turned on saves only the
days that run reads (the import's 3-day overlap), which is enough for the
market: it uses each store's newest day.

`capture` is what the import calls: it never raises - a failure here is
rolled back, printed by type, and reported in the import's state row, and the
rates import that ran before it stays committed.

Blocking (database); the import already runs in a thread.
"""
from __future__ import annotations

import json
import uuid
from collections import Counter
from datetime import datetime, timezone

import ops_market_web

SETTINGS_KEY = "ops_pricing"
CAPTURE_FLAG = "captureListings"

# What makes two saved listings the same listing (the name is display only).
_CONTENT = ("width", "depth", "parking", "space_type", "climate", "drive_up", "web_cents", "regular_cents",
            "promo", "weight")


def capture_on(db) -> bool:
    """Is saving listings switched on? False on anything but a stored JSON
    true - when in doubt, off."""
    try:
        import models
        row = db.get(models.NexusSetting, SETTINGS_KEY)
        value = json.loads(row.value) if row and row.value else {}
        return isinstance(value, dict) and value.get(CAPTURE_FLAG) is True
    except Exception:  # noqa: BLE001 - when in doubt, the switch is off
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        return False


def _key(item: dict) -> tuple:
    return (item["facility_id"], item["store"], item["day"])


def _content(item: dict) -> tuple:
    return tuple(item.get(f) for f in _CONTENT)


def _as_item(r) -> dict:
    """A saved row in the shape ops_market_web.listing gives."""
    return {"facility_id": r.facility_id, "store": r.store_key, "name": r.store_name or "", "day": r.day,
            "width": r.width, "depth": r.depth, "parking": bool(r.parking), "space_type": r.space_type or "",
            "climate": r.climate, "drive_up": r.drive_up, "web_cents": r.web_cents,
            "regular_cents": r.regular_cents, "promo": r.promo or "", "weight": r.weight or ""}


def save(db, rows: list[dict], now: datetime | None = None) -> dict:
    """Save warehouse rows (cubby_warehouse.STOR_TRACK_COLUMNS) as listings
    and commit. Safe to run again over the same rows. Raises on a database
    error with nothing saved - call `capture` from a job."""
    import models
    L = models.OpsCompetitorListing
    items = [x for x in (ops_market_web.listing(r) for r in rows) if x]
    counts = {"listingsRead": len(rows), "listingsUsable": len(items), "listingsSaved": 0,
              "storeDaysReplaced": 0, "storeDaysUnchanged": 0}
    if not items:
        return counts
    groups: dict[tuple, list[dict]] = {}
    for it in items:
        groups.setdefault(_key(it), []).append(it)
    days = [it["day"] for it in items]
    saved: dict[tuple, Counter] = {}
    for r in (db.query(L).filter(L.facility_id.in_(sorted({it["facility_id"] for it in items})),
                                 L.day >= min(days), L.day <= max(days)).all()):
        item = _as_item(r)
        saved.setdefault(_key(item), Counter())[_content(item)] += 1
    now_s = (now or datetime.now(timezone.utc)).isoformat()
    for key, group in groups.items():
        if saved.get(key) == Counter(_content(it) for it in group):
            counts["storeDaysUnchanged"] += 1
            continue
        if key in saved:
            fid, store, day = key
            db.query(L).filter(L.facility_id == fid, L.store_key == store, L.day == day).delete(synchronize_session=False)
            counts["storeDaysReplaced"] += 1
        for it in group:
            db.add(L(id=str(uuid.uuid4()), facility_id=it["facility_id"], store_key=it["store"],
                     store_name=it["name"], day=it["day"], width=it["width"], depth=it["depth"],
                     parking=it["parking"], space_type=it["space_type"], climate=it["climate"],
                     drive_up=it["drive_up"], web_cents=it["web_cents"], regular_cents=it["regular_cents"],
                     promo=it["promo"], weight=it["weight"], created_at=now_s))
            counts["listingsSaved"] += 1
    db.commit()
    return counts


def capture(db, rows: list[dict]) -> dict:
    """What the StorTrack import calls after its own commit. {} while the
    switch is off; the counts when it saved; {"listingsError": ...} when it
    could not. Never raises."""
    if not capture_on(db):
        return {}
    try:
        return save(db, rows)
    except Exception as e:  # noqa: BLE001 - must never fail the rates import
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        print(f"[ops-pricing] listings not saved ({type(e).__name__})")
        return {"listingsError": type(e).__name__}


def load(db, facility_id: str, since_day: str = "") -> list[dict]:
    """One facility's saved listings from `since_day` on, as
    ops_market_web.market reads them."""
    import models
    L = models.OpsCompetitorListing
    q = db.query(L).filter(L.facility_id == facility_id)
    if since_day:
        q = q.filter(L.day >= since_day)
    return [_as_item(r) for r in q.order_by(L.day, L.store_key, L.web_cents, L.id).all()]
