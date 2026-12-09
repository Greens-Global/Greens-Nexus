"""Nexus Sign link tokens at rest (security pass, 12/09/2026).

A party's signing-link token, an envelope's public verify token and a party's
access code are sealed with secret_box (models: `SealedString`), because the
links are sent again (reminders, Copy Link, the certificate's QR) and the
access code is shown to the sender - so they must be recoverable, but never
readable from a copy of the database. A token is FOUND by its sha256
(`token_hash` / `verify_token_hash`, kept in step by listeners in models.py).

A row written before this (or by a worker still running the old code during a
deploy) has a plain token and no hash: the lookup falls back to the plain
value, and `backfill` (startup, nexus_settings mark) seals and hashes them
all. A value with ":" in it is never looked up - a link token is url-safe, so
that is a stored "enc:" value somebody copied, never a link.
"""
import sys
from datetime import datetime, timezone

from sqlalchemy import String, column, or_, select, table, type_coerce, update
from sqlalchemy.orm import Session

import sealed_types

MARK = "security.sign_tokens_sealed_2026_12_09"


def _usable(token: str) -> bool:
    return bool(token) and ":" not in token


def party_by_token(db: Session, token: str):
    from models import HrSignParty
    if not _usable(token):
        return None
    h = sealed_types.token_hash(token)
    party = db.query(HrSignParty).filter(HrSignParty.token_hash == h).first()
    if party is None:   # legacy: plain token, no hash yet
        party = (db.query(HrSignParty)
                 .filter(type_coerce(HrSignParty.token, String) == token, or_(HrSignParty.token_hash == "", HrSignParty.token_hash.is_(None)))
                 .first())
    return party


def request_by_verify_token(db: Session, token: str):
    from models import HrSignRequest
    if not _usable(token):
        return None
    h = sealed_types.token_hash(token)
    req = db.query(HrSignRequest).filter(HrSignRequest.verify_token_hash == h).first()
    if req is None:
        req = (db.query(HrSignRequest)
               .filter(type_coerce(HrSignRequest.verify_token, String) == token,
                       or_(HrSignRequest.verify_token_hash == "",
                           HrSignRequest.verify_token_hash.is_(None)))
               .first())
    return req


_PARTIES = table("hr_sign_parties", column("id", String), column("token", String),
                 column("token_hash", String), column("access_code", String))
_REQUESTS = table("hr_sign_requests", column("id", String), column("verify_token", String),
                  column("verify_token_hash", String))


def _plan(raw_token: str, raw_hash: str, extra: dict) -> dict:
    """The column changes that seal one row ({} = already done)."""
    out = {}
    plain = sealed_types.unseal(raw_token or "")
    if sealed_types.is_sealed(plain):
        raise ValueError("token does not open")
    want_hash = sealed_types.token_hash(plain)
    if (raw_hash or "") != want_hash:
        out["hash"] = want_hash
    if raw_token and not sealed_types.is_sealed(raw_token):
        out["token"] = sealed_types.seal(raw_token)
    for k, v in extra.items():
        if v and not sealed_types.is_sealed(v):
            out[k] = sealed_types.seal(v)
    for k in ("token", *extra):
        if k in out and not sealed_types.is_sealed(out[k]):
            raise ValueError("not sealed")
    return out


def backfill(db: Session) -> dict | None:
    """Seal and hash every plain token / access code. Idempotent; a row that
    cannot be sealed is left as it is (logged by id only) and the mark waits
    for a boot where every row went through. Returns counts, or None when the
    mark is already there."""
    from models import NexusSetting
    if db.get(NexusSetting, MARK):
        return None
    done = failed = 0
    for r in db.execute(select(_PARTIES)).all():
        try:
            p = _plan(r.token, r.token_hash, {"access_code": r.access_code})
            if not p:
                continue
            vals = {"token_hash": p["hash"]} if "hash" in p else {}
            vals.update({k: p[k] for k in ("token", "access_code") if k in p})
            db.execute(update(_PARTIES).where(_PARTIES.c.id == r.id).values(**vals))
            db.commit()
            done += 1
        except Exception as e:   # noqa: BLE001
            db.rollback()
            failed += 1
            print(f"[sign tokens] could not seal party {r.id}: {type(e).__name__}", file=sys.stderr)
    for r in db.execute(select(_REQUESTS)).all():
        try:
            p = _plan(r.verify_token, r.verify_token_hash, {})
            if not p:
                continue
            vals = {"verify_token_hash": p["hash"]} if "hash" in p else {}
            if "token" in p:
                vals["verify_token"] = p["token"]
            db.execute(update(_REQUESTS).where(_REQUESTS.c.id == r.id).values(**vals))
            db.commit()
            done += 1
        except Exception as e:   # noqa: BLE001
            db.rollback()
            failed += 1
            print(f"[sign tokens] could not seal envelope {r.id}: {type(e).__name__}", file=sys.stderr)
    if not failed:
        now = datetime.now(timezone.utc).isoformat()
        db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
        db.commit()
    return {"sealed": done, "failed": failed}
