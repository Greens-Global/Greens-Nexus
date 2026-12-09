"""Seal the bank accounts, National IDs and PANs already stored in plain text
(security pass, 12/09/2026; the column types are in sealed_types.py).

Runs once at startup (main.py `_tier_seeds`, under its advisory lock) and
records itself in nexus_settings under MARK. It reads the raw JSON with Core
(no ORM types, removed rows included), seals what is still plain through the
SAME code the ORM uses on a save, and writes back only rows that changed -
idempotent: a sealed value is never sealed twice, so running it again finds
nothing. Never loses data: a row it cannot seal is left exactly as it is and
only its id is logged (never a value), and the mark is written only when
every row went through, so a failed row is tried again next boot.
"""
import sys
from datetime import datetime, timezone

from sqlalchemy import JSON, String, column, select, table, update
from sqlalchemy.orm import Session

import sealed_types

MARK = "security.pii_sealed_2026_12_09"

_EMP = table("nexus_employees", column("id", String), column("personal", JSON),
             column("bank", JSON), column("compliance", JSON))
_TYPES = {"personal": sealed_types.SealedPersonal(), "bank": sealed_types.SealedBankList(),
          "compliance": sealed_types.SealedCompliance()}


def seal_row(raw: dict) -> dict:
    """The columns of one raw row that change when sealed ({} = nothing to do)."""
    out = {}
    for name, typ in _TYPES.items():
        val = raw.get(name)
        sealed = typ.process_bind_param(val, None)
        if sealed != val:
            out[name] = sealed
    return out


def _plain_left(name: str, val) -> bool:
    """A value of a sealed key still in plain text (the key would not encrypt)."""
    keys = _TYPES[name].KEYS
    items = val if isinstance(val, list) else [val]
    return any(isinstance(d, dict) and isinstance(d.get(k), str) and d.get(k)
               and not sealed_types.is_sealed(d.get(k)) for d in items for k in keys)


def apply_once(db: Session) -> dict | None:
    """Seal every plain value. Returns {"sealed": n, "failed": n} or None when
    the mark is already there. Commits."""
    from models import NexusSetting
    if db.get(NexusSetting, MARK):
        return None
    sealed = failed = 0
    rows = db.execute(select(_EMP.c.id, _EMP.c.personal, _EMP.c.bank, _EMP.c.compliance)).all()
    for r in rows:
        try:
            changes = seal_row({"personal": r.personal, "bank": r.bank, "compliance": r.compliance})
            if not changes:
                continue
            # the value is sealed only if it really opens again - else leave the row
            for name, val in changes.items():
                if _TYPES[name].process_result_value(val, None) != _TYPES[name].process_result_value(
                        getattr(r, name), None):
                    raise ValueError("round trip differs")
                if _plain_left(name, val):
                    raise ValueError("not sealed")
            db.execute(update(_EMP).where(_EMP.c.id == r.id).values(**changes))
            db.commit()
            sealed += 1
        except Exception as e:   # noqa: BLE001 - one row never stops the rest
            db.rollback()
            failed += 1
            print(f"[pii] could not seal person {r.id}: {type(e).__name__}", file=sys.stderr)
    if not failed:
        now = datetime.now(timezone.utc).isoformat()
        db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
        db.commit()
    return {"sealed": sealed, "failed": failed}
