"""Passwords' asks, settled once the login moves on (Neil, 12/10/2026, plan
https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt; routers/credvault.py).

Each kind answers from the record it names - never from age:

  Access Request      ref_id "vault-request:<VaultShareRequest id>" (since
                      12/11/2026; the request id alone could be taken for a
                      login's id, which every other Passwords bell carries).
                      Owed while the request is pending; anyone deciding it,
                      an offboard closing it or the login being erased
                      settles it for EVERY approver. An older ask carries the
                      login's id only: settled once nothing is pending on
                      that login, else left (it cannot tell which request).
  Moved to the Trash  ref_id = the login. Owed while it sits in the trash.
  Needs Attention     ref_id = the login (vault_alerts). Owed while the
                      password is weak, breached, reused or shown outside.
  Found in a Breach   ref_id = the login. Owed while it is flagged breached.
  Change the Password ref_id = the login (an outside share ended). Owed while
                      that outside share is newer than the password.
  Expires Soon / Expires Today / Expired
                      ref_id = the login. Owed while the login is inside its
                      warning days or past its expiry.
  Change the Logins a Leaver Could Open
                      ref_id = the leaver; since 12/11/2026 the action names
                      the logins (`creds`). Owed while one of them is live
                      and its password is older than the notice. An older
                      notice without the list is left.
  Code Requested      ref_id "vault-head-code:<VaultOtpChallenge id>" (since
                      12/11/2026). The head is asked to pass a code on; once
                      the code is used or its stored expiry passes, nothing is
                      owed. The bell never carries the code (it goes by email).

A login erased, or in the trash, owes no alert. The yearly access check
(vault_review) is a rollup with its own resolve path and is not here.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

import bell_settle
from bell_reconcile import _action, _memo, check

REQUEST = "vault-request:"
HEAD_CODE = "vault-head-code:"

ACCESS_TYPE = "vault_access"
ACCESS_REQUEST = "Passwords - Access Request"
TRASH_TITLE = "Passwords - Moved to the Trash"
ATTENTION_TITLE = "Passwords - Needs Attention"
CHANGE_TITLE = "Passwords - Change the Password"
EXPIRY_TYPES = ("vault_expiry", "vault_expired")
# The kinds that answer from the login alone (ref_id = the login's id).
LOGIN_KINDS = ("vault_attention", "vault_breach", *EXPIRY_TYPES)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _cred(db, cred_id):
    import models
    return db.get(models.VaultCredential, cred_id) if cred_id else None


# ── Access Request ───────────────────────────────────────────────────────────

def request_owed(db, row, memo=None):
    import models
    memo = {} if memo is None else memo
    ref = row.ref_id or ""
    if ref.startswith(REQUEST):
        r = db.get(models.VaultShareRequest, ref[len(REQUEST):])
        if r is None or (r.status or "") != "pending":
            return False
        c = _cred(db, r.cred_id)
        if c is None:
            return False
        if row.recipient in {(c.owner_email or "").lower(), (c.backup_owner_email or "").lower(),
                             (r.owner_email or "").lower()} - {""}:
            return True
        return None                         # an admin or a head may decide too - not ours to judge
    if not ref:
        return None
    # Before 12/11/2026 the ask carried the login's id only.
    pending = _memo(memo, ("pending", ref), lambda: db.query(models.VaultShareRequest.id)
                    .filter(models.VaultShareRequest.cred_id == ref,
                            models.VaultShareRequest.status == "pending").first())
    return None if pending else False


@check("passwords_request", lambda N: (N.type == ACCESS_TYPE) & N.title.like(f"{ACCESS_REQUEST}%"))
def _request(db, row, memo):
    return request_owed(db, row, memo)


def settle_request(db, r) -> int:
    """A request decided, closed or gone: every approver's ask for it."""
    import models
    n = bell_settle.settle(db, ref_id=REQUEST + r.id, types=(ACCESS_TYPE,), title_prefixes=(ACCESS_REQUEST,))
    try:
        # An older ask names only the login: settled once nothing else on it waits
        # (autoflush is off, so this request is left out by id).
        others = (db.query(models.VaultShareRequest.id)
                  .filter(models.VaultShareRequest.cred_id == r.cred_id, models.VaultShareRequest.status == "pending",
                          models.VaultShareRequest.id != r.id).first())
    except Exception:   # noqa: BLE001 - a notice never costs the save
        return n
    if not others:
        n += bell_settle.settle(db, ref_id=r.cred_id, types=(ACCESS_TYPE,), title_prefixes=(ACCESS_REQUEST,))
    return n


# ── Moved to the Trash ───────────────────────────────────────────────────────

@check("passwords_trash", lambda N: (N.type == "vault_change") & N.title.like(f"{TRASH_TITLE}%"))
def _trash(db, row, memo):
    if not row.ref_id:
        return None
    c = _cred(db, row.ref_id)
    return bool(c is not None and c.deleted_at)


# ── The alerts about one login ───────────────────────────────────────────────

def _exposed(db, c) -> bool:
    """vault_external.exposed_ids for one login, read against the login in
    hand (an edit in this request has not been flushed yet)."""
    import models
    rotated = c.rotated_at or ""
    return any((made or "") >= rotated for (made,) in db.query(models.VaultExternalShare.created_at)
               .filter(models.VaultExternalShare.cred_id == c.id).all())


def _reused(db, c) -> bool:
    import models
    if not c.secret_hash:
        return False
    return db.query(models.VaultCredential.id).filter(
        models.VaultCredential.secret_hash == c.secret_hash, models.VaultCredential.deleted_at == "",
        models.VaultCredential.id != c.id).first() is not None


def login_owed(db, row, memo=None):
    """The alerts that name a login (vault_alerts, vault_breach, an outside
    share ended): owed while the login still reads the way the alert says."""
    import vault_alerts
    if not row.ref_id:
        return None
    c = _cred(db, row.ref_id)
    if c is None or c.deleted_at:
        return False
    t = row.type or ""
    if t == "vault_breach":
        return bool(c.breached)
    if t in EXPIRY_TYPES:
        from routers.credvault import _days_since, _days_until
        left = vault_alerts.days_left(c, _days_since, _days_until)     # the alerts' own count
        return left is not None and left <= max(vault_alerts.WARN_DAYS)
    if t == "vault_attention":
        title = row.title or ""
        if title.startswith(CHANGE_TITLE):
            return _exposed(db, c)
        if title.startswith(ATTENTION_TITLE):
            return bool(vault_alerts.attention(c, _reused(db, c), _exposed(db, c)))
    return None


@check("passwords_login", lambda N: N.type.in_(LOGIN_KINDS))
def _login(db, row, memo):
    return login_owed(db, row, memo)


# ── A leaver's logins ────────────────────────────────────────────────────────

def offboard_owed(db, row, memo=None):
    ids = _action(row).get("creds")
    if not isinstance(ids, list) or not ids:
        return None                        # before 12/11/2026 the notice did not name the logins
    since = row.created_at or ""
    for cid in ids:
        c = _cred(db, str(cid))
        if c is None or c.deleted_at:
            continue
        if (c.rotated_at or "") > since:
            continue                       # a new password since the leaver went
        return True
    return False


@check("passwords_offboard", lambda N: N.type == "vault_offboard")
def _offboard(db, row, memo):
    return offboard_owed(db, row, memo)


# ── The department head's code ───────────────────────────────────────────────

@check("passwords_head_code", lambda N: N.ref_id.like(HEAD_CODE + "%"))
def _head_code(db, row, memo):
    import models
    ch = db.get(models.VaultOtpChallenge, (row.ref_id or "")[len(HEAD_CODE):])
    if ch is None or ch.consumed_at:
        return False
    return (ch.expires_at or "") > _now()


def settle_head_code(db, challenge_id: str) -> int:
    return bell_settle.settle(db, ref_id=HEAD_CODE + challenge_id, types=("vault_head_code",))


# ── At the module's own saves ────────────────────────────────────────────────

def settle_login(db, c) -> int:
    """After a login was saved, trashed, restored or erased: every alert,
    trash ask and leaver ask about it that its record no longer backs.
    Never raises - a notice never costs the save."""
    import models
    from sqlalchemy import or_
    N = models.NexusNotification
    n = 0
    try:
        live = or_(N.actioned == False, N.actioned.is_(None))   # noqa: E712
        about = (N.ref_id == c.id) & (N.type.in_(LOGIN_KINDS) | ((N.type == "vault_change") & N.title.like(f"{TRASH_TITLE}%")))
        leaver = (N.type == "vault_offboard") & N.action.like(f"%{json.dumps(c.id)}%")
        for row in db.query(N).filter(live, about | leaver).all():
            if row.type == "vault_change":
                owed = _trash(db, row, {})
            elif row.type == "vault_offboard":
                owed = offboard_owed(db, row)
            else:
                owed = login_owed(db, row)
            if owed is False:
                bell_settle.close(row)
                n += 1
    except Exception as e:   # noqa: BLE001
        print(f"[bell-settle] passwords {c.id}: {type(e).__name__}: {str(e)[:160]}")
    return n


def settle_erased(db, c) -> int:
    """A login deleted for good: every ask about it - its pending requests
    (both shapes), its alerts, the trash ask and its place on a leaver's list."""
    import models
    n = 0
    try:
        for (rid,) in (db.query(models.VaultShareRequest.id)
                       .filter(models.VaultShareRequest.cred_id == c.id, models.VaultShareRequest.status == "pending").all()):
            n += bell_settle.settle(db, ref_id=REQUEST + rid, types=(ACCESS_TYPE,), title_prefixes=(ACCESS_REQUEST,))
    except Exception as e:   # noqa: BLE001
        print(f"[bell-settle] passwords {c.id}: {type(e).__name__}: {str(e)[:160]}")
    n += bell_settle.settle(db, ref_id=c.id, types=(ACCESS_TYPE,), title_prefixes=(ACCESS_REQUEST,))
    return n + settle_login(db, c)
