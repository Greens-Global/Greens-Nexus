"""A person's National ID and bank account numbers (Neil, 12/29/2026).

The two numbers People keeps about a person - the National ID (SSN, Aadhaar or
another, `nexus_employees.personal["nationalId"]`) and each bank account number
(`nexus_employees.bank[i]["number"]`) - are encrypted where they are kept, the
server sends only the last four to any screen, and the whole number goes out
only when someone presses Show, each Show recorded.

This is the ONE place they are sealed, opened and shown. A writer stores
through `seal` / `personal_in` / `bank_in` / `bank_add`; a screen is fed by
`personal_out` / `bank_out`; the few server-side uses that need the whole
number (the Show route, a contractor's invoice) read it through `national_id`
/ `bank_number` / `unseal`. Never read or write the two keys any other way.

Sealed = "enc:" + secret_box (the vault key), the federal forms' own form
(routers/esign.py). A value that is not sealed is a row the one-time pass has
not reached yet and reads as it is, so nothing breaks before it runs.

Never in a log, a bell, an email or an audit row: not the number, and not its
sealed form either.
"""
from __future__ import annotations

import hashlib
import json
import logging
import time
import uuid
from datetime import datetime, timezone
from typing import Optional

import secret_box

log = logging.getLogger(__name__)

PREFIX = "enc:"
MARK = "people.numbers_sealed_2026_12_29"
SHOWN = {"nationalId": "Showed a National ID", "bank": "Showed a bank account number",
         "docNumber": "Showed a right-to-work document number"}
ENTER_NUMBER = "Enter the account number."

_NOT_STORED = ("number", "numberLast4")           # never copied from a request or to a screen as they are
_LAST_KEYS = ("nationalIdLast4", "nationalIdLast")   # what a screen is sent, and its older name
_MASK_CHARS = ("\u2022", "*")
_BULLET = "\u2022"
_MAX_CHARS = 120
_BATCH = 50
_LOG_EVERY_S = 60.0
_last_logged = {"cannot_open": 0.0, "no_key": 0.0}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _say(kind: str, line: str) -> None:
    """One line, at most once a minute a kind: a list of people whose numbers
    cannot be opened must not write a line a person on every load."""
    now = time.monotonic()
    if _last_logged[kind] and now - _last_logged[kind] < _LOG_EVERY_S:
        return
    _last_logged[kind] = now
    log.warning(line)


def is_sealed(value) -> bool:
    return isinstance(value, str) and value.startswith(PREFIX)


def looks_masked(value) -> bool:
    """What a screen shows in place of the number, sent back unchanged."""
    return any(c in str(value or "") for c in _MASK_CHARS)


def seal(value: str) -> str:
    """'' stays ''; a sealed value is returned as it is; anything else is
    trimmed and sealed. With no key at all (a deployed API never starts
    without one - secret_box.require_key_on_azure) the save is not failed:
    the value is kept as it was typed and one line says so, without it."""
    v = str(value or "").strip()
    if not v or is_sealed(v):
        return v
    try:
        return PREFIX + secret_box.encrypt(v)
    except RuntimeError:
        _say("no_key", "[person_secrets] no vault key: a number was kept unsealed")
        return v


def unseal(value: str) -> str:
    """The number in the clear. A value not sealed yet is returned as it is;
    one that cannot be opened (another key) reads as nothing on file."""
    v = str(value or "").strip()
    if not is_sealed(v):
        return v
    try:
        return secret_box.decrypt(v[len(PREFIX):]).strip()
    except (ValueError, RuntimeError):
        _say("cannot_open", "[person_secrets] a sealed number could not be opened (vault key mismatch)")
        return ""


def keep_or_seal(held, value) -> str:
    """The sealed form to store for `value`: the one already on file when it
    is the same number - a save that changed nothing must not read as a
    change - else newly sealed."""
    v = str(value or "").strip()
    if v and is_sealed(held) and unseal(held) == v:
        return held
    return seal(v)


def last4(value: str) -> str:
    """The last four letters and digits of the number, '' when there is none.
    A number shorter than four shows none of itself - a dot a character - so
    the last four is never the whole number."""
    plain = unseal(value)
    if not plain:
        return ""
    chars = [c for c in plain if c.isalnum()]
    if len(chars) < 4:
        return _BULLET * max(1, len(chars))
    return "".join(chars[-4:])


# -- National ID ---------------------------------------------------------------
def personal_out(personal: Optional[dict]) -> dict:
    """The personal block as a screen gets it: never the National ID, only its
    last four ('' = none on file). A copy - the stored block is not touched."""
    out = dict(personal) if isinstance(personal, dict) else {}
    number = out.pop("nationalId", "")
    out.pop("nationalIdLast", None)
    out["nationalIdLast4"] = last4(number)
    return out


def personal_in(stored: Optional[dict], incoming: dict) -> dict:
    """What a save merges into the stored block. The last four a screen was
    sent never comes back in. `nationalId`: "" clears it; a mask, the number
    already on file or nothing at all leaves it as it is; anything else is
    trimmed and sealed. Every other key passes through untouched."""
    out = {k: v for k, v in (incoming or {}).items() if k not in _LAST_KEYS}
    if "nationalId" not in out:
        return out
    raw = out["nationalId"]
    v = "" if raw is None else str(raw).strip()
    held = (stored.get("nationalId") or "") if isinstance(stored, dict) else ""
    if raw is None or looks_masked(v) or is_sealed(v):
        out.pop("nationalId")                     # unchanged
    elif not v:
        out["nationalId"] = ""
    else:
        out["nationalId"] = keep_or_seal(held, v[:_MAX_CHARS])
        if out["nationalId"] == held:
            out.pop("nationalId")                 # the number already on file
    return out


def national_id(emp) -> str:
    """The whole National ID, for the Show route. Never for a screen."""
    personal = getattr(emp, "personal", None)
    return unseal(personal.get("nationalId")) if isinstance(personal, dict) else ""


# -- the right-to-work document ---------------------------------------------------
# Compliance keeps one document's number, and the document can BE the National ID
# (People review, 01/01/2027: it was kept and sent whole). The same three rules.
def compliance_out(compliance: Optional[dict]) -> dict:
    """The compliance block as a screen gets it: the document number's last
    four only ('' = none on file). A copy - the stored block is not touched."""
    out = dict(compliance) if isinstance(compliance, dict) else {}
    if "docNumber" in out:
        out["docNumberLast4"] = last4(out.pop("docNumber"))
    return out


def compliance_in(stored: Optional[dict], incoming: dict) -> dict:
    """What a save merges into the stored block - personal_in's rule for the
    document number: "" clears it, a mask or nothing leaves it as it is."""
    out = {k: v for k, v in (incoming or {}).items() if k != "docNumberLast4"}
    if "docNumber" not in out:
        return out
    v = str(out["docNumber"] or "").strip()
    held = (stored.get("docNumber") or "") if isinstance(stored, dict) else ""
    if out["docNumber"] is None or looks_masked(v) or is_sealed(v):
        out.pop("docNumber")
    else:
        out["docNumber"] = keep_or_seal(held, v[:_MAX_CHARS])
    return out


def doc_number(emp) -> str:
    """The whole document number, for the Show route. Never for a screen."""
    compliance = getattr(emp, "compliance", None)
    return unseal(compliance.get("docNumber")) if isinstance(compliance, dict) else ""


# -- bank accounts ---------------------------------------------------------------
def _accounts(bank) -> list:
    return [a for a in (bank or []) if isinstance(a, dict)] if isinstance(bank, list) else []


def _account_id(acc: dict, index: int) -> str:
    """The account's id, else one made from where it stands and what is not
    secret about it - the same on every read until the list is next saved,
    which gives it a real one. Never made from the number."""
    held = str(acc.get("id") or "").strip()
    if held:
        return held
    basis = "|".join([str(index)] + [str(acc.get(k) or "") for k in ("holder", "bankName", "routingOrIfsc", "type")])
    return "t" + hashlib.sha256(basis.encode()).hexdigest()[:23]


def bank_out(bank: Optional[list]) -> list:
    """The accounts as a screen gets them: everything but the number, and its
    last four."""
    out = []
    for i, acc in enumerate(_accounts(bank)):
        row = {"id": _account_id(acc, i), "bankName": "", "holder": "", "routingOrIfsc": "", "type": ""}
        row.update({k: v for k, v in acc.items() if k not in _NOT_STORED and k != "id"})
        row["numberLast4"] = last4(acc.get("number"))
        out.append(row)
    return out


def bank_in(stored: Optional[list], incoming: Optional[list]) -> list:
    """The list to store from a save. The screen sends the whole list, in its
    order: an account it leaves out is removed. An account that names one on
    file (`id`) and brings no number - or the mask it was shown - keeps the
    number on file; one that brings a number has it sealed; one with neither
    is refused (ValueError). Every stored account has an id."""
    held = {_account_id(a, i): a for i, a in enumerate(_accounts(stored))}
    out = []
    for acc in incoming or []:
        if not isinstance(acc, dict):
            continue
        old = held.pop(str(acc.get("id") or "").strip(), None)
        typed = str(acc.get("number") or "").strip()
        if looks_masked(typed) or is_sealed(typed):
            typed = ""
        if typed:
            number = keep_or_seal((old or {}).get("number"), typed[:_MAX_CHARS])
        elif old is not None:
            number = seal(old.get("number") or "")
        else:
            raise ValueError(ENTER_NUMBER)
        row = {k: v for k, v in (old or {}).items() if k not in _NOT_STORED}
        row.update({k: v for k, v in acc.items() if k not in _NOT_STORED and k != "id"})
        row["id"] = str((old or {}).get("id") or "").strip() or uuid.uuid4().hex
        row["number"] = number
        out.append(row)
    return out


def bank_add(bank: list, account: dict) -> bool:
    """Add one account to `bank` (changed in place) unless its number is
    already on the list - how a signed packet's bank account reaches Pay &
    Benefits. The number is sealed and the account given an id. Returns
    whether it was added."""
    number = unseal(account.get("number"))
    if not number or any(unseal(a.get("number")) == number for a in _accounts(bank)):
        return False
    row = {k: v for k, v in account.items() if k not in _NOT_STORED}
    row["id"] = str(row.get("id") or "").strip() or uuid.uuid4().hex
    row["number"] = seal(number)
    bank.append(row)
    return True


def bank_number(emp, account_id: str) -> str:
    """The whole number of one of their accounts, '' when there is no such
    account. For the Show route. Never for a screen."""
    want = str(account_id or "").strip()
    if not want:
        return ""
    for i, acc in enumerate(_accounts(getattr(emp, "bank", None))):
        if _account_id(acc, i) == want:
            return unseal(acc.get("number"))
    return ""


# -- Show ------------------------------------------------------------------------
def note_shown(db, user: dict, emp, what: str) -> None:
    """One audit row a Show - who, whose and which kind of number, never the
    number. Under Act As the row names the real person and who they acted as.
    Commits, so a number is never handed over without its row."""
    from models import AuditLog
    import audit_capture
    if what not in SHOWN:
        raise ValueError("what must be nationalId, bank or docNumber")
    ctx = audit_capture.current()
    me = str((user or {}).get("email") or "").strip().lower()
    real = ((ctx.actor if ctx is not None and ctx.actor else "")
            or str((user or {}).get("real_email") or "").strip().lower() or me)
    acting_as = ((ctx.acting_as if ctx is not None else "")
                 or (me if (user or {}).get("acting_as") and me != real else ""))
    details = {"employee": getattr(emp, "work_email", "") or ""}
    if acting_as:
        details["acting_as"] = acting_as
    db.add(AuditLog(timestamp=_now(), user_email=real, user_role=str((user or {}).get("role") or ""),
                    action=SHOWN[what], resource_type="employee", resource_id=getattr(emp, "id", "") or "",
                    details=json.dumps(details), module="people", kind="view", acting_as=acting_as))
    db.commit()


# -- the one-time pass -------------------------------------------------------------
def _sealed_personal(personal) -> tuple:
    """(the block to store or None when nothing changes, how many sealed)."""
    if not isinstance(personal, dict):
        return None, 0
    raw = personal.get("nationalId")
    v = str(raw or "").strip()
    if not v or is_sealed(v):
        return None, 0
    sealed = seal(v)
    if not is_sealed(sealed):
        raise RuntimeError("no vault key")
    return {**personal, "nationalId": sealed}, 1


def _sealed_bank(bank) -> tuple:
    """(the list to store or None, numbers sealed, accounts given an id)."""
    if not isinstance(bank, list) or not bank:
        return None, 0, 0
    out, sealed_n, ids = [], 0, 0
    for acc in bank:
        if not isinstance(acc, dict):
            out.append(acc)
            continue
        row = dict(acc)
        v = str(row.get("number") or "").strip()
        if v and not is_sealed(v):
            row["number"] = seal(v)
            if not is_sealed(row["number"]):
                raise RuntimeError("no vault key")
            sealed_n += 1
        if not str(row.get("id") or "").strip():
            row["id"] = uuid.uuid4().hex
            ids += 1
        out.append(row)
    return (out if sealed_n or ids else None), sealed_n, ids


def _sealed_snapshot(snap) -> Optional[dict]:
    """A contractor invoice's frozen copy of the account number, sealed."""
    bank = snap.get("bank") if isinstance(snap, dict) else None
    v = str(bank.get("number") or "").strip() if isinstance(bank, dict) else ""
    if not v or is_sealed(v):
        return None
    sealed = seal(v)
    if not is_sealed(sealed):
        raise RuntimeError("no vault key")
    return {**snap, "bank": {**bank, "number": sealed}}


def _may_seal_here(db) -> str:
    """'' when the pass may run on this database, else why not. A laptop with
    no vault key seals with the key in the repo: fine on its own SQLite, but
    on a shared database the deployed API could never open what it wrote."""
    if secret_box.KEY_CONFIGURED:
        return ""
    if db.get_bind().dialect.name == "sqlite":
        return ""
    return "no vault key on a shared database"


def _chunks(ids: list) -> list:
    return [ids[i:i + _BATCH] for i in range(0, len(ids), _BATCH)]


def seal_existing_once() -> dict:
    """Seal what is on file from before this shipped: every National ID,
    every bank account number (each account given an id) and the copy of the
    account number a contractor invoice froze. Once, by a nexus_settings mark
    written LAST - a pass that died halfway runs again and skips what is
    already sealed. Removed and offboarded people included. `updated_at` is
    not touched: nobody edited these records. One audit row, counts only.

    Answers {ran, why, people, nationalIds, accounts, ids, invoices, failed}.
    Own session; a few statements a batch of 50 - started at boot."""
    from database import SessionLocal
    from models import AuditLog, ContractorInvoice, NexusEmployee, NexusSetting
    import audit_capture
    out = {"ran": False, "why": "", "people": 0, "nationalIds": 0, "accounts": 0, "ids": 0, "invoices": 0,
           "failed": 0}
    db = SessionLocal()
    try:
        if db.get(NexusSetting, MARK):
            return {**out, "why": "already done"}
        why = _may_seal_here(db)
        if why:
            return {**out, "why": why}
        with audit_capture.system_job("person_secrets.seal_existing_once"):
            ids = [r[0] for r in db.query(NexusEmployee.id).execution_options(include_deleted=True)
                   .order_by(NexusEmployee.id).all()]
            for chunk in _chunks(ids):
                rows = (db.query(NexusEmployee).filter(NexusEmployee.id.in_(chunk))
                        .execution_options(include_deleted=True).with_for_update().all())
                for emp in rows:
                    try:
                        personal, n_ids = _sealed_personal(emp.personal)
                        bank, n_acc, n_new = _sealed_bank(emp.bank)
                    except Exception as e:   # noqa: BLE001 - one record never stops the pass
                        out["failed"] += 1
                        print(f"[person_secrets] not sealed for {emp.id}: {type(e).__name__}")
                        continue
                    # New objects, so the JSON columns are seen as changed.
                    if personal is not None:
                        emp.personal = personal
                    if bank is not None:
                        emp.bank = bank
                    if personal is not None or bank is not None:
                        out["people"] += 1
                    out["nationalIds"] += n_ids
                    out["accounts"] += n_acc
                    out["ids"] += n_new
                db.commit()
            inv_ids = [r[0] for r in db.query(ContractorInvoice.id).order_by(ContractorInvoice.id).all()]
            for chunk in _chunks(inv_ids):
                for inv in (db.query(ContractorInvoice).filter(ContractorInvoice.id.in_(chunk))
                            .with_for_update().all()):
                    try:
                        snap = _sealed_snapshot(inv.snapshot)
                    except Exception as e:   # noqa: BLE001
                        out["failed"] += 1
                        print(f"[person_secrets] invoice copy not sealed for {inv.id}: {type(e).__name__}")
                        continue
                    if snap is not None:
                        inv.snapshot = snap
                        out["invoices"] += 1
                db.commit()
            if out["failed"]:
                # No mark: the next boot tries again and skips what is sealed.
                return {**out, "ran": True, "why": "some records could not be sealed"}
            now = _now()
            counts = {k: out[k] for k in ("people", "nationalIds", "accounts", "ids", "invoices")}
            db.add(AuditLog(timestamp=now, user_email="system", user_role="",
                            action="Sealed National IDs and bank account numbers", resource_type="employee",
                            resource_id="", details=json.dumps(counts), module="people", kind="update"))
            db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
            db.commit()
        return {**out, "ran": True}
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def preview(db) -> dict:
    """What the one-time pass would find, counted and nothing written - no
    number, no name."""
    from models import ContractorInvoice, NexusEmployee, NexusSetting
    out = {"done": bool(db.get(NexusSetting, MARK)), "mayRun": not _may_seal_here(db),
           "nationalIdsPlain": 0, "nationalIdsSealed": 0, "accountsPlain": 0, "accountsSealed": 0,
           "accountsWithNoNumber": 0, "accountsWithNoId": 0, "invoicesPlain": 0, "invoicesSealed": 0}
    for personal, bank in (db.query(NexusEmployee.personal, NexusEmployee.bank)
                           .execution_options(include_deleted=True).all()):
        v = str(personal.get("nationalId") or "").strip() if isinstance(personal, dict) else ""
        if v:
            out["nationalIdsSealed" if is_sealed(v) else "nationalIdsPlain"] += 1
        for acc in _accounts(bank):
            n = str(acc.get("number") or "").strip()
            out["accountsWithNoNumber" if not n else "accountsSealed" if is_sealed(n) else "accountsPlain"] += 1
            if not str(acc.get("id") or "").strip():
                out["accountsWithNoId"] += 1
    for (snap,) in db.query(ContractorInvoice.snapshot).all():
        bank = snap.get("bank") if isinstance(snap, dict) else None
        n = str(bank.get("number") or "").strip() if isinstance(bank, dict) else ""
        if n:
            out["invoicesSealed" if is_sealed(n) else "invoicesPlain"] += 1
    return out
