"""Column types that keep a value encrypted at rest (security pass, 12/09/2026).

A value is sealed with secret_box (the vault key) under the same "enc:"
prefix Nexus Sign's sensitive fields and the federal forms use, so one look
at a stored value says whether it is sealed. The ORM opens it on load, so
every reader - the People record, Pay & Benefits, the contractor invoice -
gets exactly what it got before, and every audience rule stays where it was.
What changes is the database: a dump, a backup or the anon key no longer
reads a bank account, an SSN / Aadhaar or a PAN.

Never lose data: a value that does not decrypt (a different vault key) is
kept sealed as it is - on load and on the next save - never blanked, and a
value that cannot be encrypted (no key on a laptop that lost it) is stored
as it came. Legacy plain values read as they are; `pii_backfill` seals them.

The JSON types also keep a mask beside each sealed value - its last four
characters, under `<key>Last4` - for anything that reads the row without the
key. The mask is taken off on load (re-made on every save), so an API answer
carries exactly the keys it always did.
"""
import hashlib
import re
import sys

from sqlalchemy.types import JSON, String, TypeDecorator

import secret_box

PREFIX = "enc:"
MASK_SUFFIX = "Last4"


def is_sealed(v) -> bool:
    return isinstance(v, str) and v.startswith(PREFIX)


def seal(v):
    """"enc:<token>" for a non-empty string; anything else (and an already
    sealed value) as it is."""
    if not isinstance(v, str) or not v or is_sealed(v):
        return v
    try:
        return PREFIX + secret_box.encrypt(v)
    except Exception as e:   # noqa: BLE001 - never lose the value over a missing key
        print(f"[sealed] a value was stored unsealed: {type(e).__name__}", file=sys.stderr)
        return v


def unseal(v):
    """The plain value of a sealed one; a legacy plain value as it is; a
    sealed value this key cannot open stays sealed (never blanked)."""
    if not is_sealed(v):
        return v
    try:
        return secret_box.decrypt(v[len(PREFIX):])
    except Exception:   # noqa: BLE001
        return v


def last4(v) -> str:
    """The last four letters / digits, or '' when the value is too short to
    keep any of it hidden."""
    s = re.sub(r"[^0-9A-Za-z]", "", str(v or ""))
    return s[-4:] if len(s) > 4 else ""


def token_hash(v) -> str:
    """The lookup key of a random link token: sha256, hex ('' for none)."""
    return hashlib.sha256(v.encode()).hexdigest() if isinstance(v, str) and v else ""


def _seal_dict(d: dict, keys: tuple) -> dict:
    out = dict(d)
    for k in keys:
        v = out.get(k)
        mk = k + MASK_SUFFIX
        if isinstance(v, str) and v and not is_sealed(v):
            m = last4(v)
            if m:
                out[mk] = m
            else:
                out.pop(mk, None)
            out[k] = seal(v)
        elif not v:
            out.pop(mk, None)
        # a value still sealed (it did not open on load) keeps its mask as it is
    return out


def _open_dict(d: dict, keys: tuple) -> dict:
    out = dict(d)
    for k in keys:
        v = unseal(out.get(k))
        if is_sealed(v):
            continue            # did not open: keep it and its mask, untouched
        if k in out:
            out[k] = v
        out.pop(k + MASK_SUFFIX, None)
    return out


class _SealedKeysJSON(TypeDecorator):
    """A JSON object whose KEYS are sealed one by one; the rest stays plain
    JSON (the emergency contact, the address, the visa dates are read and
    filtered as before)."""
    impl = JSON
    cache_ok = True
    KEYS: tuple = ()

    def process_bind_param(self, value, dialect):
        return _seal_dict(value, self.KEYS) if isinstance(value, dict) else value

    def process_result_value(self, value, dialect):
        return _open_dict(value, self.KEYS) if isinstance(value, dict) else value


class SealedPersonal(_SealedKeysJSON):
    """nexus_employees.personal: the National ID (SSN / Aadhaar)."""
    KEYS = ("nationalId",)


class SealedCompliance(_SealedKeysJSON):
    """nexus_employees.compliance: the PAN (India)."""
    KEYS = ("pan",)


class SealedBankList(TypeDecorator):
    """nexus_employees.bank: a list of accounts, each with its number and
    routing number / IFSC sealed."""
    impl = JSON
    cache_ok = True
    KEYS = ("number", "routingOrIfsc")

    def process_bind_param(self, value, dialect):
        if not isinstance(value, list):
            return value
        return [_seal_dict(a, self.KEYS) if isinstance(a, dict) else a for a in value]

    def process_result_value(self, value, dialect):
        if not isinstance(value, list):
            return value
        return [_open_dict(a, self.KEYS) if isinstance(a, dict) else a for a in value]


class SealedString(TypeDecorator):
    """A string column kept sealed (a Nexus Sign link token, an access code).
    NEVER filter on it with == (the bind encrypts, so nothing matches): look
    a token up by its hash column."""
    impl = String
    cache_ok = True

    def process_bind_param(self, value, dialect):
        return seal(value)

    def process_result_value(self, value, dialect):
        return unseal(value)
