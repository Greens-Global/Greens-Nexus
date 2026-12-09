"""Operations settings (Oct 21 2026) - Settings > Operations > Push to Cubby.

  GET /facility-ops/settings   the Push to Cubby switch, whether a write key is set,
                               whether this copy of Nexus pushes at all, the last flips
  PUT /facility-ops/settings   {"cubbyPushOn": bool}

Storage, the audit row and the write client live in `ops_cubby_push.py`.

Gates:
  - View: anyone who can open Operations (level 2+ or an Operations grant).
    The screens read `pushOn` to decide between Push and Mark Entered.
  - Change: a Super Administrator (level 5) only (Neil, 12/09/2026: "Only
    Super Administrators may turn the Push to Cubby switch on or off; every
    change is logged"). Turning pushing on lets Nexus change live prices and
    rents in Cubby. No grant opens it - an Operations Full grant does not, and
    an Administrator does not. Anyone else gets a 403 in plain words, never a
    401 (a 401 reads as a dead sign-in). Every flip is audited by
    `ops_cubby_push.save`.
"""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import ops_cubby_push
from auth import get_current_user, require_level_or_module
from database import get_db

router = APIRouter(prefix="/facility-ops/settings", tags=["Operations"])

require_view = require_level_or_module(2, "operations", "viewer")

SAVE_LEVEL = 5  # Super Administrator
NOT_ALLOWED = "Only a Super Administrator can turn pushing to Cubby on or off."


def _can_save(user: dict) -> bool:
    try:
        return int(user.get("level") or 0) >= SAVE_LEVEL
    except (TypeError, ValueError):
        return False


def _out(db: Session, can_edit: bool) -> dict:
    s = ops_cubby_push.get_state(db)
    return {"cubbyPushOn": s["on"], "writeConfigured": ops_cubby_push.write_configured(),
            "writeKeyEnv": ops_cubby_push.WRITE_KEY_ENV,
            "pushHere": ops_cubby_push.writes_allowed_here(),
            "updatedBy": s["updatedBy"], "updatedAt": s["updatedAt"],
            "history": ops_cubby_push.history(db), "canEdit": can_edit}


@router.get("")
def get_settings(user: dict = Depends(require_view), db: Session = Depends(get_db)):
    return _out(db, _can_save(user))


class SettingsBody(BaseModel):
    cubbyPushOn: bool


def require_save(user: dict = Depends(get_current_user)) -> dict:
    """The gate as a dependency, so the 403 comes before the body is read."""
    if not _can_save(user):
        raise HTTPException(status_code=403, detail=NOT_ALLOWED)
    return user


@router.put("")
def put_settings(body: SettingsBody, user: dict = Depends(require_save), db: Session = Depends(get_db)):
    try:
        ops_cubby_push.save(db, body.cubbyPushOn, user)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))
    print(f"[ops-settings] push to Cubby turned {'on' if body.cubbyPushOn else 'off'} by {user['email']}")
    return _out(db, True)
