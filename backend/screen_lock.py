"""The screen lock (Neil, 01/01/2027): "a screen lockout for people who step
away from their desks", for a computer somebody shares a room with. Design:
https://claude.ai/artifact/KAo8RqVmphMZrRooUw5uB5

The rules, each Neil's:
- COMPUTERS ONLY. A phone, a tablet, the phone app, the desktop agent and an
  assistant's token never lock. The browser decides first (lib/computer.js),
  and `lock` refuses a phone's or a tablet's browser again here.
- NO PIN, NO LOCK. Nobody is ever locked out of Nexus by a lock they did not
  set up: without a row in nexus_screen_pins `lock` refuses.
- After an hour away from Nexus (Settings > Security, `screenLockMin`); a
  person may pick a shorter time for themselves, never a longer one.
- A 4 digit PIN, set and changed after a one-time code. Too many wrong ones
  (`screenLockTries`) shut the PIN off on that computer until a fresh sign-in,
  and the person is told: a bell (their phone rings with it) and an email.

How it holds: the lock is on the SESSION (server_sessions.locked_at), one
browser's sign-in. While it is set auth._email_from_session refuses every
request of that browser with a 423, so a refresh, a new tab or a typed address
meets the lock too. Every other device of the person is another session and is
untouched. With no page open to notice the hour, the next request does
(`lock_if_gone`).

Nobody walks past it by signing in: Microsoft remembers the last person, so a
"new" sign-in could be one click. While the person has a locked computer, a
sign-in as them from ANY computer must be a password typed after that lock
(`must_type`, auth_bff.callback) - cookies cleared, somebody else signed in
meanwhile, or another browser. A locked session that is signed out is kept,
emptied (`end_session`), to remember it. Phones and tablets are never asked.

Everything here belongs to the person SIGNED IN (the session's own email),
never to the person they are acting as.
"""
import hashlib
import json
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import func, or_

import secret_box
import ua_summary
from models import AuditLog, NexusNotification, NexusScreenPin, ServerSession, VaultOtpSession

CODE = "screen_locked"
PIN_DIGITS = 4
OTP_PURPOSE = "screen_pin"
SEEN_LAG_SEC = 300          # bff_session.get_session writes "seen now" at most this often
VERIFIED_SEC = 600          # a checked code, or a fresh sign-in, lets a PIN be set for this long
CHOICES_MIN = (5, 10, 15, 30, 60, 120)
COMPUTERS = ("Windows", "macOS", "ChromeOS", "Linux")
TITLE = "Someone Tried to Unlock Your Nexus"
# What a locked browser may still reach: the lock itself, who is signed in,
# and signing out. The two clock feeds only ever ADD a record of a shift that
# is running (a screenshot, a place on the trail): locking the screen must not
# switch off what a clocked-in person has agreed to.
OPEN_PATHS = ("/screen-lock", "/auth/me", "/auth/logout",
              "/timeclock/screenshot", "/timeclock/location-trail/ping")


def _iso(when=None) -> str:
    return (when or datetime.now(timezone.utc)).isoformat()


def _parse(iso):
    try:
        t = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
        return t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _within(iso, seconds: int) -> bool:
    t = _parse(iso)
    return bool(t and (datetime.now(timezone.utc) - t).total_seconds() < seconds)


def _setting(key: str, db):
    import security_config
    return security_config.get(key, db)


# ── the gate (auth._email_from_session) ─────────────────────────────────────

def may_pass(path: str) -> bool:
    p = (path or "").rstrip("/")
    return any(p == o or p.startswith(o + "/") for o in OPEN_PATHS)


def refuse_if_locked(row, path: str) -> None:
    """423 for a locked session's request. Never a 401 (the app reads that as
    a dead sign-in) and never a 403 (an answer about what the person may do)."""
    if (getattr(row, "locked_at", "") or "") and not may_pass(path):
        raise HTTPException(status_code=423, detail={"code": CODE, "message": "Nexus is locked. Enter your PIN to go on."})


def is_computer(user_agent: str) -> bool:
    """A computer's browser. An iPad asking for desktop pages calls itself a
    Mac, which only the browser can tell (lib/computer.js checks the touch
    points); everything that says it is a phone or a tablet stops here."""
    ua = user_agent or ""
    if re.search(r"Mobile|Android|iPhone|iPad|iPod|Tablet", ua, re.I) and "Tablet PC" not in ua:
        return False
    return ua_summary.summarize(ua).split(" ")[0] in COMPUTERS


# ── the PIN ─────────────────────────────────────────────────────────────────

def _stretch(pin: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), 200_000).hex()


def _seal(pin: str) -> str:
    """Salted, stretched, then encrypted with the server's key: 10,000 PINs are
    tried in minutes against a hash alone, so a copy of the table is not enough."""
    salt = secrets.token_hex(16)
    return secret_box.encrypt(f"{salt}${_stretch(pin, salt)}")


def _matches(pin: str, sealed: str) -> bool:
    try:
        salt, want = secret_box.decrypt(sealed or "").split("$", 1)
        return secrets.compare_digest(_stretch(pin or "", salt), want)
    except ValueError:       # unreadable: no PIN opens it, a fresh sign-in does
        return False


def too_easy(pin: str) -> bool:
    """The ones tried first: 1111, 1234, 4321, 1212, 1122, a year, the middle
    column of a keypad. lib/screenPin.js says the same to the person typing."""
    return (len(set(pin)) == 1 or pin in "01234567890" or pin in "09876543210"
            or pin[:2] == pin[2:] or (pin[0] == pin[1] and pin[2] == pin[3])
            or pin[:2] in ("19", "20") or pin in ("2580", "0852"))


def pin_row(db, email: str):
    return db.query(NexusScreenPin).filter(NexusScreenPin.email == (email or "").lower()).first()


def is_guest(db, email: str) -> bool:
    import auth
    return bool((auth._external_record(email) or {}).get("external"))


def verified(db, sess) -> bool:
    """May this session set a PIN now? After a code; or, for a first PIN, right
    after signing in; or after a fresh sign-in made because the PIN was lost."""
    if _within(sess.pin_reset_at, VERIFIED_SEC):
        return True
    if pin_row(db, sess.user_email) is None and _within(sess.created_at, VERIFIED_SEC):
        return True
    return db.query(VaultOtpSession).filter(
        VaultOtpSession.email == sess.user_email, VaultOtpSession.purpose == OTP_PURPOSE,
        VaultOtpSession.expires_at > _iso()).first() is not None


def set_pin(db, sess, pin: str) -> None:
    if sess.locked_at:
        raise HTTPException(423, {"code": CODE, "message": "Unlock Nexus first."})
    if not re.fullmatch(r"[0-9]{%d}" % PIN_DIGITS, pin or ""):
        raise HTTPException(400, f"A PIN is {PIN_DIGITS} digits.")
    if too_easy(pin):
        raise HTTPException(400, "Too easy to guess. Pick another.")
    if not verified(db, sess):
        raise HTTPException(403, {"code": "screen_pin_code_required", "message": "Check the code we sent you first."})
    row = pin_row(db, sess.user_email)
    changed = row is not None
    if row is None:
        row = NexusScreenPin(email=sess.user_email, minutes=None, created_at=_iso())
        db.add(row)
    row.pin_enc, row.updated_at = _seal(pin), _iso()
    sess.pin_reset_at, sess.lock_tries = "", 0
    # One code sets one PIN.
    db.query(VaultOtpSession).filter(VaultOtpSession.email == sess.user_email,
                                     VaultOtpSession.purpose == OTP_PURPOSE).delete(synchronize_session=False)
    sess.lock_ready = 1               # only a computer has the PIN screen
    _audit(db, sess, "screen_pin_changed" if changed else "screen_pin_set")
    db.commit()


def _audit(db, sess, action: str) -> None:
    db.add(AuditLog(timestamp=_iso(), user_email=sess.user_email, action=action, resource_type="screen_lock",
                    resource_id="", ip_address=(sess.ip or "")[:60],
                    details=json.dumps({"device": sess.ua_summary or ""})))


# ── locking and unlocking ───────────────────────────────────────────────────

def minutes_for(db, row) -> int:
    """The company's limit, or the person's own when it is shorter."""
    top = int(_setting("screenLockMin", db))
    own = int(row.minutes or 0) if row else 0
    return min(top, own) if own else top


def ready(db, sess, user_agent: str) -> None:
    """The page said this browser is a computer (an iPad can look like a Mac
    from here): from now on the hour is kept here too, with no page open."""
    if is_computer(user_agent) and not sess.lock_ready:
        sess.lock_ready = 1
        db.commit()


def _shut(db, sess, at: str) -> None:
    """The number of tries is fixed here: a limit changed in Settings while
    somebody is locked neither takes the right PIN away nor gives one back."""
    sess.locked_at, sess.lock_tries, sess.lock_left = at, 0, int(_setting("screenLockTries", db))


def lock(db, sess, user_agent: str) -> None:
    if sess.locked_at:
        return
    if not _setting("screenLock", db):
        raise HTTPException(409, {"code": "screen_lock_off", "message": "The screen lock is turned off."})
    if not is_computer(user_agent):
        raise HTTPException(409, {"code": "not_a_computer", "message": "Only a computer locks."})
    if pin_row(db, sess.user_email) is None:
        raise HTTPException(409, {"code": "no_pin", "message": "Set a PIN first."})
    _shut(db, sess, _iso())
    sess.lock_ready = 1
    db.commit()


def lock_if_gone(db, sess) -> None:
    """Nothing was asked for the whole time: nobody was here (bff_session.
    get_session, before it writes "seen now"). Runs only when the last request
    is over 5 minutes old, so ordinary use pays nothing. The caller commits."""
    if not getattr(sess, "lock_ready", 0) or sess.locked_at:
        return
    seen = _parse(sess.last_seen)
    if seen is None or not _setting("screenLock", db):
        return
    row = pin_row(db, sess.user_email)
    # last_seen may be this much behind the real last request: somebody working
    # with a 5 minute limit must never meet the lock.
    due = seen + timedelta(minutes=minutes_for(db, row), seconds=SEEN_LAG_SEC)
    if row is not None and datetime.now(timezone.utc) >= due:
        _shut(db, sess, _iso(due))


def unlock(db, sess, pin: str, *, ip: str = "", user_agent: str = "") -> dict:
    """Opens the session, or says how many tries are left. Each try is counted
    BEFORE it is checked, in one conditional write, so guesses sent together
    cannot share a count."""
    not_locked = HTTPException(409, {"code": "not_locked", "message": "Nexus is not locked."})
    out = HTTPException(400, {"code": "screen_lock_out", "triesLeft": 0, "message": "Too many tries."})
    if not sess.locked_at:
        # Never "right": a page that covered itself before the server knew would
        # open on any four digits. It locks, then asks again (lib/screenLock.js).
        raise not_locked
    mine = db.query(ServerSession).filter(ServerSession.id == sess.id, ServerSession.locked_at != "")
    took = mine.filter(ServerSession.lock_left > 0).update(
        {ServerSession.lock_left: ServerSession.lock_left - 1, ServerSession.lock_tries: ServerSession.lock_tries + 1},
        synchronize_session=False)
    db.commit()
    db.refresh(sess)
    if not took:
        raise out if sess.locked_at else not_locked       # opened meanwhile in another tab
    row = pin_row(db, sess.user_email)
    if row is not None and _matches(pin, row.pin_enc):
        sess.locked_at, sess.lock_tries, sess.lock_left = "", 0, 0
        db.commit()
        return {"ok": True, "who": sess.user_email}
    left = int(sess.lock_left or 0)
    if left > 0:
        raise HTTPException(400, {"code": "screen_pin_wrong", "triesLeft": left, "message": "That PIN didn't match."})
    # The last one. Two wrong PINs at once can both see it: one of them tells the person.
    if mine.filter(ServerSession.lock_left == 0).update({ServerSession.lock_left: -1}, synchronize_session=False):
        _audit(db, sess, "screen_lock_out")
        db.commit()
        alert(db, sess, int(sess.lock_tries or 0), ip, user_agent)
    raise out


# ── signing in and out around it ────────────────────────────────────────────

def locked_session(db, sid: str):
    row = db.query(ServerSession).filter(ServerSession.id == sid).first() if sid else None
    return row if row is not None and (row.locked_at or "") else None


def must_type(db, email: str, auth_time: float, user_agent: str) -> bool:
    """Is a sign-in on this computer older than a lock of this person's? Then
    it is Microsoft remembering them, not them. Off with the lock itself:
    Settings > Security is the way out if this ever keeps someone from signing in."""
    if not is_computer(user_agent) or not _setting("screenLock", db):
        return False
    rows = db.query(ServerSession).filter(ServerSession.user_email == (email or "").lower(),
                                          or_(ServerSession.locked_at != "", ServerSession.lock_ready == 1)).all()
    if ua_summary.summarize(user_agent) == "macOS - Safari":
        # An iPad calls itself exactly this, and a tablet is never asked: only
        # somebody whose locked computer IS a Mac is.
        rows = [r for r in rows if (r.ua_summary or "").startswith("macOS")]
    for r in rows:
        lock_if_gone(db, r)            # left with no page open, and nothing has asked since
    db.commit()
    locks = [t for t in (_parse(r.locked_at) for r in rows if r.locked_at) if t]
    return bool(locks) and auth_time < max(locks).timestamp() - 120       # the two clocks may disagree a little


def end_session(db, row) -> None:
    """Signing a browser out. A locked one leaves the fact of the lock behind,
    with nothing in it that signs anybody in (bff_session.get_session refuses a
    session with no CSRF token); the daily sweep clears it with the idle ones."""
    if row.locked_at:
        row.access_token_enc = row.refresh_token_enc = row.id_token_enc = secret_box.encrypt("")
        row.csrf_token = ""
    else:
        db.delete(row)


def signed_in(db, old_sid: str, new_sid: str) -> None:
    """A browser that was locked has a new sign-in, proven after the lock. The
    same person may pick a new PIN without a code; somebody else changes
    nothing about the lock that was there."""
    old = locked_session(db, old_sid)
    if old is None or old_sid == new_sid:
        return
    new = db.query(ServerSession).filter(ServerSession.id == new_sid).first()
    if new is not None and new.user_email == old.user_email:
        new.pin_reset_at, new.lock_tries = _iso(), int(old.lock_tries or 0)   # the tries: said once, where the new PIN is picked
        db.delete(old)
    else:
        end_session(db, old)
    db.commit()


# ── what the screen shows ───────────────────────────────────────────────────

def clock_line(db, email: str):
    """{state: in|break|out, minutes, at} for the line under the date, or None
    for someone who keeps no time. `minutes` is right at `at` (now); the screen
    counts on from there. Never a schedule, a place or a pay figure."""
    from models import TimePunch
    from routers import timeclock as tc
    punches = (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                                          TimePunch.at >= (datetime.now(timezone.utc) - timedelta(hours=40)).strftime("%Y-%m-%dT%H:%M:%S"))
               .order_by(TimePunch.at.asc()).all())
    last = punches[-1] if punches else None
    now = datetime.now(timezone.utc)
    if last is None or last.kind == "out" or tc._stale_open_shift(last):
        return None if tc.exempt_flags(db, email).get("time_tracking_exempt") else {"state": "out", "minutes": 0, "at": _iso(now)}
    if last.kind == "break_start":
        start = _parse(last.at) or now
        return {"state": "break", "minutes": max(0, int((now - start).total_seconds() // 60)), "at": _iso(now)}
    # Worked today, the running stretch included: the same day the clock shows.
    day = next((p.local_date for p in reversed(punches) if p.kind == "in"), last.local_date)
    worked, since = 0.0, None
    for p in punches:
        t = _parse(p.at)
        if p.local_date != day or t is None:
            continue
        if p.kind in ("in", "break_end"):
            since = t
        elif since is not None:
            worked += (t - since).total_seconds()
            since = None
    if since is not None:
        worked += (now - since).total_seconds()
    return {"state": "in", "minutes": max(0, int(worked // 60)), "at": _iso(now)}


def waiting(db, sess) -> int:
    """How many bells rang since the lock - the number only, never what."""
    return int(db.query(func.count(NexusNotification.id)).filter(
        func.lower(NexusNotification.recipient) == sess.user_email,
        NexusNotification.created_at >= sess.locked_at,
        or_(NexusNotification.ref_id.is_(None), NexusNotification.ref_id != _alert_ref(sess))).scalar() or 0)


def state(db, sess, user_agent: str = "") -> dict:
    """Everything the lock screen and My Profile need, and nothing else. A
    phone's or a tablet's answer is one word, and costs no read."""
    locked = bool(sess.locked_at)
    if not locked and not is_computer(user_agent):
        return {"on": False, "locked": False}
    row = pin_row(db, sess.user_email)
    top = int(_setting("screenLockMin", db))
    out = {"on": bool(_setting("screenLock", db)) and is_computer(user_agent), "locked": locked, "pinSet": row is not None,
           "who": sess.user_email,          # a page left open must not take another person's PIN (lib/screenLock.js)
           "ready": bool(sess.lock_ready), "minutes": minutes_for(db, row), "ownMinutes": (row.minutes if row else None),
           "maxMinutes": top, "choices": [m for m in CHOICES_MIN if m < top],
           "triesLeft": max(0, int(sess.lock_left or 0)) if locked and row is not None else 0}
    if not locked:
        # Just back from the lock by signing in: offer a new PIN, and say what happened.
        out["resetPin"] = ({"wrongTries": int(sess.lock_tries or 0)} if _within(sess.pin_reset_at, VERIFIED_SEC) else None)
        out["justSignedIn"] = _within(sess.created_at, VERIFIED_SEC)
    if locked:
        out.update({"lockedAt": sess.locked_at, "guest": is_guest(db, sess.user_email)})
        # The two extras never stand between a person and their PIN.
        for key, read in (("clock", lambda: clock_line(db, sess.user_email)), ("waiting", lambda: waiting(db, sess))):
            try:
                out[key] = read()
            except Exception as e:   # noqa: BLE001
                db.rollback()
                print(f"[screen-lock] {key} left out: {type(e).__name__}: {e}")
                out[key] = None
    return out


# ── telling the person ──────────────────────────────────────────────────────

def _alert_ref(sess) -> str:
    return "screenlock:" + hashlib.sha256((sess.id or "").encode()).hexdigest()[:24]


def alert(db, sess, tries: int, ip: str = "", user_agent: str = "") -> None:
    """One bell (the phone push follows it, push.py) and one email. A failure
    here never changes what the lock answers: it is already shut."""
    try:
        import ip_location
        import sign_in_watch as sw
        from notify_company import notification_company
        to = sess.user_email
        zone = sw.person_zone(db, to)
        rows = [("When", sw.when_text(_iso(), zone)), ("Location", ip_location.lookup(ip)),      # where it is now, not where it signed in
                ("Device", ua_summary.summarize(user_agent) or sess.ua_summary or "Unrecognized device"), ("IP Address", ip)]
        where = " - ".join(v for k, v in rows if v and k != "IP Address")
        db.add(NexusNotification(
            id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=TITLE,
            body=f"{tries} wrong PINs. {where}. It stays locked. If this was not you, sign that computer out.",
            ref_id=_alert_ref(sess), item_name="", requested_by="screen_lock", action=json.dumps(sw.ACTION),
            actioned=False, read_by="", company=notification_company(db, to), created_at=_iso(), priority=0))
        sw._mail_after_commit(db, [(to, TITLE, sw.facts_email_html(
            db, to, title=TITLE,
            intro=f"{tries} wrong PINs were typed on a computer where you are signed in to Nexus. It is locked, and a PIN no longer opens it.",
            rows=rows, closing="Not you? Open Profile > Security and sign out other devices, then change your PIN and tell your administrator.",
            why="You get this because someone typed too many wrong PINs on a computer signed in to your Nexus account."))])
        db.commit()
    except Exception as e:   # noqa: BLE001
        db.rollback()
        print(f"[screen-lock] alert failed: {type(e).__name__}: {e}")
