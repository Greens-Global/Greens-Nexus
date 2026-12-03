"""Workday's My Documents, kept for hours across every worker (12/02/2026).

Egnyte gives Nexus 1,000 API calls a day, and on 12/02/2026 they ran out
before lunch: Charmi could not open a person's Egnyte folder and signed Time
Sheets could not file. My Documents was the big spender - every Workday visit
by every person found their folder (a walk of the tree, up to 25 searches for
someone with no folder) and listed each subfolder, and the answer was kept
three minutes in ONE of eight worker processes (cache.myhr_egnyte_docs).

Here the answer is kept in the database, shared by every worker and instance:
FRESH_S for a folder's listing, MISS_S for "no folder yet". An answer is kept
only when Egnyte said nothing but yes or "not there" while it was made
(services.egnyte.watch) - a throttled or broken call is never remembered as
"no folder". Anything Nexus writes into Egnyte (services.egnyte.upload_file)
drops the kept listing of the folder it wrote into, so a signed Time Sheet
shows at once; a file HR drops in Egnyte by hand shows within FRESH_S.

Rows live in nexus_settings under KEY; they hold file names and the folder
path - the same the person's own My Documents shows them - never contents.
"""
import json
import time

KEY = "egnyte.docs:"
FRESH_S = 4 * 3600
MISS_S = 12 * 3600


def _session():
    from database import SessionLocal
    return SessionLocal()


def get(email: str):
    """The kept answer for this person, or None when there is none or it is old."""
    email = (email or "").strip().lower()
    if not email:
        return None
    import models
    db = _session()
    try:
        row = db.query(models.NexusSetting).filter(models.NexusSetting.key == KEY + email).first()
        if row is None:
            return None
        try:
            kept = json.loads(row.value or "{}")
        except ValueError:
            return None
        data = kept.get("data")
        if not isinstance(data, dict):
            return None
        life = FRESH_S if data.get("available") else MISS_S
        return data if time.time() - float(kept.get("at") or 0) < life else None
    except Exception:  # noqa: BLE001 - a cache that fails is a cache miss
        return None
    finally:
        db.close()


def put(email: str, data: dict) -> None:
    email = (email or "").strip().lower()
    if not email or not isinstance(data, dict):
        return
    import models
    db = _session()
    try:
        value = json.dumps({"at": time.time(), "folder": data.get("folder") or "", "data": data})
        row = db.query(models.NexusSetting).filter(models.NexusSetting.key == KEY + email).first()
        if row is None:
            db.add(models.NexusSetting(key=KEY + email, value=value, updated_by="egnyte-docs-cache"))
        else:
            row.value = value
        db.commit()
    except Exception as e:  # noqa: BLE001 - two workers saving the same person; either answer is fine
        print(f"[egnyte-docs] could not keep a listing: {type(e).__name__}: {str(e)[:200]}")
        db.rollback()
    finally:
        db.close()


def forget(email: str) -> None:
    """Drop one person's kept answer (their folder was pointed or created)."""
    email = (email or "").strip().lower()
    if not email:
        return
    import models
    db = _session()
    try:
        db.query(models.NexusSetting).filter(models.NexusSetting.key == KEY + email).delete(
            synchronize_session=False)
        db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()
    finally:
        db.close()


def written(path: str) -> int:
    """Nexus wrote `path` into Egnyte: drop every kept listing of a folder it
    sits in. Returns how many were dropped."""
    from services import egnyte as svc
    target = svc.norm(path).lower()
    import models
    db = _session()
    dropped = 0
    try:
        for row in db.query(models.NexusSetting).filter(models.NexusSetting.key.like(KEY + "%")).all():
            try:
                folder = (json.loads(row.value or "{}").get("folder") or "").strip()
            except ValueError:
                folder = ""
            if folder and target.startswith(svc.norm(folder).lower() + "/"):
                db.delete(row)
                dropped += 1
        if dropped:
            db.commit()
    except Exception:  # noqa: BLE001 - at worst the listing is FRESH_S old
        db.rollback()
    finally:
        db.close()
    return dropped
