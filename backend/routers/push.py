"""Web Push subscriptions (Frontline Reach, Neil 11/02/2026) - the device
half of push.py. A signed-in person registers the browser's push
subscription for the device they are on ("Push to This Device" in My
Profile > Phone Notifications), lists their devices, or removes one. The
config call tells the browser whether the server has keys at all and which
public key to subscribe with. Everything is scoped to the caller's own email;
nobody manages another person's devices.

The iPhone app (Dec 2026) registers its APNs device token the same way:
POST /push/apns after sign-in and on every launch (an upsert by token), POST
/push/apns/remove at sign-out. A token is accepted whether or not the APNs
key is on this server yet, so the devices are ready the day it is. Signed in
by the app's Bearer ID token, like every other route it calls.
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import apns
import push
from auth import get_current_user
from database import get_db
from models import NexusApnsDevice, NexusPushSubscription

router = APIRouter(prefix="/push", tags=["push"])

# The browsers' push services, and nothing else: the leader POSTs to every
# endpoint it holds, so an arbitrary https URL here would be a blind request
# from our server to wherever a signed-in person pointed it.
PUSH_SERVICE_HOSTS = ("fcm.googleapis.com", "updates.push.services.mozilla.com")
PUSH_SERVICE_SUFFIXES = (".push.apple.com", ".notify.windows.com", ".push.services.mozilla.com")


def known_push_service(endpoint: str) -> bool:
    try:
        host = (urlsplit(endpoint).hostname or "").lower()
    except ValueError:
        return False
    return bool(host) and (host in PUSH_SERVICE_HOSTS or host.endswith(PUSH_SERVICE_SUFFIXES))


class Keys(BaseModel):
    p256dh: str
    auth: str


class SubscribeIn(BaseModel):
    endpoint: str
    keys: Keys
    userAgent: Optional[str] = ""


class UnsubscribeIn(BaseModel):
    endpoint: str


def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def _row(s: NexusPushSubscription) -> dict:
    return {"id": s.id, "endpoint": s.endpoint, "userAgent": s.user_agent or "", "createdAt": s.created_at or "",
            "lastOkAt": s.last_ok_at or "", "disabled": bool(s.disabled)}


@router.get("/config")
def config(user: dict = Depends(get_current_user)):   # noqa: ARG001 - signed in only
    """Is push set up on this server, and the public key to subscribe with."""
    return {"enabled": push.configured(), "publicKey": push.public_key() if push.configured() else ""}


@router.post("/subscribe", status_code=201)
def subscribe(body: SubscribeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not push.configured():
        raise HTTPException(409, "Push is not set up on this server yet.")
    ep = (body.endpoint or "").strip()
    if not ep.startswith("https://") or len(ep) > 2000:
        raise HTTPException(400, "That does not look like a push subscription.")
    if not known_push_service(ep):
        raise HTTPException(400, "Unknown push service")
    if not body.keys.p256dh or not body.keys.auth:
        raise HTTPException(400, "The subscription has no keys.")
    now = datetime.now(timezone.utc).isoformat()
    me = _me(user)
    # One row per endpoint: a browser that subscribes again (new keys, or a
    # second person on a shared device) replaces what was there.
    s = db.query(NexusPushSubscription).filter(NexusPushSubscription.endpoint == ep).first()
    if s is None:
        s = NexusPushSubscription(id=f"ps_{uuid.uuid4().hex}", endpoint=ep, created_at=now)
        db.add(s)
    s.email = me
    s.p256dh = body.keys.p256dh
    s.auth = body.keys.auth
    s.user_agent = (body.userAgent or "")[:300]
    s.failures = 0
    s.disabled = False
    db.commit()
    db.refresh(s)
    return _row(s)


@router.delete("/subscribe", status_code=204)
def unsubscribe(body: UnsubscribeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    s = db.query(NexusPushSubscription).filter(NexusPushSubscription.endpoint == (body.endpoint or "").strip(),
                                               NexusPushSubscription.email == me).first()
    if s is not None:
        db.delete(s)
        db.commit()
    return None


@router.get("/subscriptions")
def my_subscriptions(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(NexusPushSubscription).filter(NexusPushSubscription.email == _me(user))
            .order_by(NexusPushSubscription.created_at).all())
    return [_row(s) for s in rows]


# ── iPhone (APNs) ────────────────────────────────────────────────────────────

_APNS_TOKEN = re.compile(r"^[0-9a-f]{32,200}$")


class ApnsIn(BaseModel):
    token: str
    bundle_id: str
    environment: str = "production"


class ApnsRemoveIn(BaseModel):
    token: str


def _apns_token(raw: str) -> str:
    tok = re.sub(r"[\s<>]", "", raw or "").lower()
    if not _APNS_TOKEN.match(tok):
        raise HTTPException(400, "That does not look like an iPhone device token.")
    return tok


@router.post("/apns")
def register_apns(body: ApnsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Upsert the caller's iPhone by token. A token that belonged to someone
    else (a shared phone, a new sign-in) moves to the caller."""
    tok = _apns_token(body.token)
    bundle = (body.bundle_id or "").strip()
    if bundle not in apns.BUNDLE_IDS:
        raise HTTPException(400, "Unknown app")
    env = (body.environment or "").strip().lower()
    if env not in apns.ENVIRONMENTS:
        raise HTTPException(400, "environment must be sandbox or production")
    me = _me(user)
    if not me:
        raise HTTPException(401, "Not signed in")
    now = datetime.now(timezone.utc).isoformat()
    d = db.query(NexusApnsDevice).filter(NexusApnsDevice.token == tok).first()
    if d is None:
        d = NexusApnsDevice(id=f"ad_{uuid.uuid4().hex}", token=tok, created_at=now)
        db.add(d)
    d.email = me
    d.bundle_id = bundle
    d.environment = env
    d.updated_at = now
    d.last_error = ""
    db.commit()
    return {"ok": True}


@router.post("/apns/remove")
def remove_apns(body: ApnsRemoveIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Sign-out: forget the caller's row for this token (someone else's is
    left alone; an unknown token is fine - it is already gone)."""
    tok = re.sub(r"[\s<>]", "", body.token or "").lower()
    d = db.query(NexusApnsDevice).filter(NexusApnsDevice.token == tok, NexusApnsDevice.email == _me(user)).first()
    if d is not None:
        db.delete(d)
        db.commit()
    return {"ok": True}


# ── Push Settings (Neil, 12/31/2026) ─────────────────────────────────────────
# "Only priority notifications", with a list of every type so a person can
# turn any one on or off (iPhone > Profile > Notifications). The choice is
# per person and applies to every device they have (iPhones and browsers).

_TYPE_ID = re.compile(r"^[a-z0-9_\-:.]{1,80}$")


def _type_list(db: Session, prefs: dict) -> list:
    """Every type in use (bells of the last 180 days, anyone's) plus the named
    ones, each with whether it is usually a priority bell and whether it is
    pushed for this person now."""
    from datetime import timedelta

    from sqlalchemy import func

    from models import NexusNotification
    since = (datetime.now(timezone.utc) - timedelta(days=180)).isoformat()
    usual: dict = {t: False for t in push.TYPE_LABELS}
    for t in push.REMINDER_TYPES:
        usual[t] = True
    try:
        for t, top in (db.query(NexusNotification.type, func.max(NexusNotification.priority))
                       .filter(NexusNotification.created_at >= since)
                       .group_by(NexusNotification.type).limit(600).all()):
            if t and _TYPE_ID.match(t):
                usual[t] = usual.get(t, False) or int(top or 0) >= 1
    except Exception as e:   # noqa: BLE001 - the named types still list
        print(f"[push] type list: {e}")
    for t in prefs["types"]:
        usual.setdefault(t, False)
    out = []
    for t, prio in usual.items():
        if t in prefs["types"]:
            on = prefs["types"][t]
        else:
            on = t in push.REMINDER_TYPES or (prio and prefs["priority"])
        out.append({"type": t, "label": push.type_label(t), "group": push.type_group(t),
                    "priority": bool(prio), "on": bool(on), "custom": t in prefs["types"]})
    out.sort(key=lambda r: (r["group"] == "Other", r["group"], r["label"].lower()))
    return out


@router.get("/prefs")
def get_push_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    if not me:
        raise HTTPException(401, "Not signed in")
    prefs = push.push_prefs(db, me)
    return {"priority": prefs["priority"], "types": _type_list(db, prefs)}


class PushPrefsIn(BaseModel):
    priority: Optional[bool] = None
    # type -> True (always push) / False (never) / None (back to the default)
    types: dict[str, Optional[bool]] = {}
    reset: bool = False


@router.put("/prefs")
def put_push_prefs(body: PushPrefsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import json

    from models import NexusPersonPref
    me = _me(user)
    if not me:
        raise HTTPException(401, "Not signed in")
    prefs = {"priority": True, "types": {}} if body.reset else push.push_prefs(db, me)
    if body.priority is not None:
        prefs["priority"] = body.priority
    for t, v in (body.types or {}).items():
        t = (t or "").strip()
        if not _TYPE_ID.match(t):
            raise HTTPException(400, f"Unknown notification type: {t[:40]}")
        if v is None:
            prefs["types"].pop(t, None)
        else:
            prefs["types"][t] = bool(v)
    if len(prefs["types"]) > 600:
        raise HTTPException(400, "Too many types")
    row = db.get(NexusPersonPref, me)
    if row is None:
        row = NexusPersonPref(email=me)
        db.add(row)
    row.push_prefs = json.dumps(prefs, separators=(",", ":"))
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return {"priority": prefs["priority"], "types": _type_list(db, prefs)}
