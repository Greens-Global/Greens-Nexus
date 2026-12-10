"""Connect each Asset Management property to its Egnyte folder, once (Neil, 12/09/2026:
"asset management needs an egnyte connection to the folder").

The pin, Find Folder and the read-only Documents tab already exist
(routers/property_assets.py); what was missing was the pins themselves - on dev
4 of ~30 properties had one. The module's own Egnyte tree is the create root
(`/Shared/--Asset Management` by default): one folder per property, a storage
site as "NN - GS <Site>", anything else by its street line ("910 S. El Camino
Real"). This pass pins an UNPINNED property to the one folder there whose name
is its site or its street line, and nothing else:

  * never a vehicle or equipment (they share street lines with residences),
    never a private asset (officers pin those themselves), never a trashed one;
  * a property with two candidate folders, or a folder two properties would
    take, is left for a person (Details > Egnyte Folder > Find Folder);
  * an existing pin is never touched; the row is re-read under the workspace
    lock and stamped (`updated_at`), so a tab holding the old row gets a
    conflict and re-pulls instead of saving the pin away; one Activity Log
    row per pin says Nexus did it.

Runs until it has listed the root once (Egnyte not set up or not answering =
try again in an hour), then writes MARK and never runs again.
"""
import asyncio
import json
import re
import time
import uuid
from datetime import datetime, timezone

from database import SessionLocal
from models import NexusSetting, PropertyActivityLog, PropertyAsset, PropertyWorkspaceMeta

MARK = "property_assets.egnyte_autopin_2026_12_09"
_SKIP_TYPES = {"vehicle", "heavy equipment", "equipment"}
_WORDS = {"drive": "dr", "road": "rd", "avenue": "ave", "street": "st", "south": "s", "north": "n",
          "east": "e", "west": "w", "place": "pl", "highway": "hwy", "lane": "ln", "parkway": "pkwy",
          "boulevard": "blvd", "court": "ct"}


def _site(name: str) -> str:
    """'Greens Storage, Valley Center (South)' and '02 - GS Valley Center' -> 'valley center'."""
    n = re.sub(r"\(.*?\)", "", (name or "").lower())
    n = re.sub(r"^\s*\d+\s*-\s*", "", n)
    n = re.sub(r"^(greens storage,?|greens|gs)\s+", "", n.strip())
    return re.sub(r"\s+", " ", n).strip(" ,.-")


def _street(line: str) -> str:
    """'910 S El Camino Real, San Clemente' and '910 S. El Camino Real' -> '910 s el camino real'.
    Only a line that starts with a house number counts."""
    first = (line or "").split(",")[0].lower()
    words = [_WORDS.get(w, w) for w in re.sub(r"[^a-z0-9 ]", " ", first).split()]
    return " ".join(words) if words and words[0][0].isdigit() else ""


def _private(payload: dict) -> bool:
    v = payload.get("private")
    return v is True or str(v).strip().lower() == "true"


def plan(assets, folders) -> dict:
    """{asset id: folder path} for the unambiguous pairs. `assets` are
    PropertyAsset-like rows, `folders` the root's [{"name", "path"}]."""
    by_site, by_street = {}, {}
    for f in folders:
        if f["name"].startswith("#"):
            continue                                    # #Template, #Inactive
        by_site.setdefault(_site(f["name"]), set()).add(f["path"])
        if _street(f["name"]):
            by_street.setdefault(_street(f["name"]), set()).add(f["path"])
    picks = {}
    for a in assets:
        p = a.payload or {}
        kind = str(a.asset_type or p.get("assetType") or "").strip().lower()
        if str(p.get("egnyteFolder") or "").strip() or p.get("deleted") or _private(p) or kind in _SKIP_TYPES:
            continue
        hits = set(by_site.get(_site(a.name), set()) if _site(a.name) else set())
        hits |= by_street.get(_street(str(p.get("address") or "")), set()) if _street(str(p.get("address") or "")) else set()
        if len(hits) == 1:
            picks[a.id] = hits.pop()
    taken = {}
    for path in picks.values():
        taken[path] = taken.get(path, 0) + 1
    return {aid: path for aid, path in picks.items() if taken[path] == 1}


def apply_once(db, list_folder=None) -> dict | None:
    """Pin what `plan` finds; None when already done or Egnyte cannot be read
    (no mark then - the loop tries again). Commits."""
    from services import egnyte as egnyte_svc
    if db.get(NexusSetting, MARK):
        return None
    if list_folder is None:
        if not egnyte_svc.configured():
            return None
        list_folder = egnyte_svc.list_folder
    root = egnyte_svc.create_root()
    try:
        folders = list_folder(root)["folders"]
    except Exception as e:  # noqa: BLE001 - Egnyte down: try again next hour
        print(f"[asset-egnyte-autopin] could not list {root}: {e}")
        return None
    picks = plan(db.query(PropertyAsset).all(), folders)
    meta = db.query(PropertyWorkspaceMeta).filter(PropertyWorkspaceMeta.id == 1).with_for_update().first()
    db.expire_all()
    now, pinned = datetime.now(timezone.utc).isoformat(), {}
    for aid, path in picks.items():
        row = db.get(PropertyAsset, aid)
        if row is None or str((row.payload or {}).get("egnyteFolder") or "").strip():
            continue                                    # pinned by a person meanwhile
        try:
            path = egnyte_svc.normalize_pinned_folder(path)
        except ValueError:
            continue
        row.payload = {**(row.payload or {}), "egnyteFolder": path}
        row.updated_at, row.updated_by = now, "Nexus"
        lid = f"egnyte-pin-{uuid.uuid4().hex[:12]}"
        db.add(PropertyActivityLog(id=lid, property_id=aid, created_at=now, payload={
            "id": lid, "ts": now, "user": "Nexus", "section": "Property", "property": row.name, "propertyId": aid,
            "action": "edited", "item": row.name, "changes": [{"field": "Egnyte Folder", "from": "", "to": path}]}))
        pinned[aid] = path
    if meta is not None and pinned:
        meta.ts = int(time.time() * 1000)
    db.add(NexusSetting(key=MARK, value=json.dumps(pinned), updated_by="startup", updated_at=now))
    db.commit()
    return pinned


def _run():
    """(what was pinned or None, whether the pass is finished for good)."""
    db = SessionLocal()
    try:
        done = apply_once(db)
        return done, db.get(NexusSetting, MARK) is not None
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


async def autopin_loop():
    from leader import is_background_leader
    await asyncio.sleep(90)                             # let startup settle
    while True:
        if is_background_leader():
            try:
                done, finished = await asyncio.to_thread(_run)
                if done is not None:
                    print(f"[asset-egnyte-autopin] connected {len(done)} propert{'y' if len(done) == 1 else 'ies'}: "
                          f"{', '.join(sorted(done)) or 'none'}")
                if finished:
                    return
            except Exception as e:  # noqa: BLE001
                print(f"[asset-egnyte-autopin] error: {e}")
        await asyncio.sleep(3600)
