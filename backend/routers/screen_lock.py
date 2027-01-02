"""/screen-lock - the lock on a shared computer (Neil, 01/01/2027; the rules
are in screen_lock.py).

  GET  /screen-lock              this browser's lock: on, locked, pinSet, minutes...
  POST /screen-lock/lock         lock it (a computer, with a PIN set)
  POST /screen-lock/ready        the page says this is a computer: keep the hour with no page open
  POST /screen-lock/unlock       {pin}
  GET  /screen-lock/code         where a code can go (masked)
  POST /screen-lock/code         {channel: sms|email}
  POST /screen-lock/code/check   {challengeId, code}
  PUT  /screen-lock/pin          {pin}
  PUT  /screen-lock/minutes      {minutes|null}

Every route works on the SESSION's own person, so nothing here reads
get_current_user (Act As would answer as somebody else).
"""
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

import bff_session as bff
import client_ip
import screen_lock as lock
from database import get_db
from models import VaultOtpSession

router = APIRouter(prefix="/screen-lock", tags=["Screen Lock"])


def browser_session(request: Request, db: Session = Depends(get_db)):
    """This browser's own sign-in, or the 401 the app reads as signed out."""
    row = bff.get_session(db, request.cookies.get(bff.SESSION_COOKIE, "")) if bff.configured() else None
    if row is None:
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    return row


def open_session(sess=Depends(browser_session)):
    if sess.locked_at:
        raise HTTPException(423, {"code": lock.CODE, "message": "Unlock Nexus first."})
    return sess


def _ua(request: Request) -> str:
    return request.headers.get("user-agent", "")


@router.get("")
def read(request: Request, sess=Depends(browser_session), db: Session = Depends(get_db)):
    return lock.state(db, sess, _ua(request))


@router.post("/lock")
def lock_now(request: Request, sess=Depends(browser_session), db: Session = Depends(get_db)):
    lock.lock(db, sess, _ua(request))
    return lock.state(db, sess, _ua(request))


@router.post("/ready")
def ready(request: Request, sess=Depends(browser_session), db: Session = Depends(get_db)):
    lock.ready(db, sess, _ua(request))
    return {"ok": True}


class PinIn(BaseModel):
    pin: str = ""


@router.post("/unlock")
def unlock(body: PinIn, request: Request, sess=Depends(browser_session), db: Session = Depends(get_db)):
    return lock.unlock(db, sess, body.pin, ip=client_ip.client_ip(request), user_agent=_ua(request))


@router.get("/code")
def code_targets(sess=Depends(open_session), db: Session = Depends(get_db)):
    from routers.credvault import otp_targets
    return {**otp_targets({"email": sess.user_email}, db), "needed": not lock.verified(db, sess)}


class CodeIn(BaseModel):
    channel: str = "sms"


@router.post("/code")
def send_code(body: CodeIn, sess=Depends(open_session), db: Session = Depends(get_db)):
    from routers.credvault import _create_otp_challenge
    return _create_otp_challenge(db, sess.user_email, lock.OTP_PURPOSE,
                                 "email" if body.channel == "email" else "sms", about="screen lock PIN")


class CheckIn(BaseModel):
    challengeId: str = ""
    code: str = ""


@router.post("/code/check")
def check_code(body: CheckIn, sess=Depends(open_session), db: Session = Depends(get_db)):
    from routers.credvault import _consume_otp_challenge
    ch = _consume_otp_challenge(db, body.challengeId, sess.user_email, lock.OTP_PURPOSE, body.code)
    now = datetime.now(timezone.utc)
    db.add(VaultOtpSession(id=str(uuid.uuid4()), email=sess.user_email, purpose=lock.OTP_PURPOSE, channel=ch.channel,
                           expires_at=(now + timedelta(seconds=lock.VERIFIED_SEC)).isoformat(), created_at=now.isoformat()))
    db.commit()
    return {"ok": True}


@router.put("/pin")
def put_pin(body: PinIn, request: Request, sess=Depends(open_session), db: Session = Depends(get_db)):
    lock.set_pin(db, sess, body.pin)
    return lock.state(db, sess, _ua(request))


class MinutesIn(BaseModel):
    minutes: int | None = None


@router.put("/minutes")
def put_minutes(body: MinutesIn, request: Request, sess=Depends(open_session), db: Session = Depends(get_db)):
    row = lock.pin_row(db, sess.user_email)
    if row is None:
        raise HTTPException(409, {"code": "no_pin", "message": "Set a PIN first."})
    if body.minutes is not None and body.minutes not in lock.CHOICES_MIN:
        raise HTTPException(400, "Pick one of the times in the list.")
    row.minutes = body.minutes
    db.commit()
    return lock.state(db, sess, _ua(request))
