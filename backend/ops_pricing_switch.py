"""Operations pricing: the one place its off switches are read (Neil,
11/29/2026: "build it but not activate until my express written permission").

Every new pricing piece that could be seen or could save anything is behind a
flag in ONE `nexus_settings` row:

    key "ops_pricing"   value {"captureListings": true, "reviewScreen": true}

  captureListings  the StorTrack import also saves every competitor listing
                   (ops_competitor_listings.py)
  reviewScreen     the read-only Pricing Review screen and its route exist
                   (routers/ops_pricing_review.py)

All of them are OFF until that row says otherwise. There is no screen for the
row and no code default turns a flag on; only a stored JSON `true` counts.
Turn one on only with Neil's written permission. No flag here ever sends
anything to Cubby - that stays behind Operations' own Push to Cubby switch.
"""
from __future__ import annotations

import json

SETTINGS_KEY = "ops_pricing"
FLAGS = ("captureListings", "reviewScreen")


def on(db, flag: str) -> bool:
    """Is this flag switched on? False on anything but a stored JSON true -
    an unknown flag, a missing row, bad JSON, a database error: off."""
    if flag not in FLAGS:
        return False
    try:
        import models
        row = db.get(models.NexusSetting, SETTINGS_KEY)
        value = json.loads(row.value) if row and row.value else {}
        return isinstance(value, dict) and value.get(flag) is True
    except Exception:  # noqa: BLE001 - when in doubt, the switch is off
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        return False
