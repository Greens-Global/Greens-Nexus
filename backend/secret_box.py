"""Fernet encryption for secrets stored at rest, outside a request context.

routers/credvault.py already has this logic, but its `_dec` raises
HTTPException - meaningless on the background daemon thread that pushes
comments to Asana (asana_sync.on_comment_added), where nothing is there to
turn it into a response. This module is the same scheme with no FastAPI
dependency: decrypt() raises ValueError and the caller decides.

Deliberately does NOT refactor credvault to import from here - that module is
working, security-sensitive, and has its own reuse-detection hashing; leaving
it alone keeps this change off its blast radius.

Key: NEXUS_VAULT_KEY (a Fernet.generate_key() value), the same env var the
vault uses, so there is one secret to manage on Azure rather than two.
"""
import base64
import hashlib
import hmac
import os
import sys

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

# Key rotation (12/09/2026, the same shape as routers/credvault.py):
# NEXUS_VAULT_KEYS is a comma-separated list, NEWEST FIRST - the newest
# encrypts and signs, every key in it (and NEXUS_VAULT_KEY, when it is not in
# the list) still decrypts and verifies, so a value or a link made under an
# older key keeps working while it is rotated out. NEXUS_VAULT_KEY alone is
# one key, as before.
_KEYS = [k.strip() for k in os.getenv("NEXUS_VAULT_KEYS", "").split(",") if k.strip()]
_SINGLE = os.getenv("NEXUS_VAULT_KEY", "").strip()
if _SINGLE and _SINGLE not in _KEYS:
    _KEYS.append(_SINGLE)
_KEY = _KEYS[0] if _KEYS else ""
# Read by /health so a deployment's key state is visible from outside (Sep 22).
KEY_CONFIGURED = bool(_KEY)
# Same test main.py's NEXUS_SKIP_AUTH refusal uses: App Service sets
# WEBSITE_SITE_NAME on every deployed instance (dev, prod, the staging slot).
ON_AZURE = bool(os.getenv("WEBSITE_SITE_NAME"))

# Sep 30 review: the fallback key below is in the repo, so anything encrypted
# with it - BFF session refresh/access/id tokens, the nx_login cookie (PKCE
# verifier + OAuth state), Egnyte tokens - is readable and forgeable by anyone
# with the source. It is now LOCAL-ONLY: on Azure there is no fallback at all
# (encrypt/decrypt raise) and main.py's lifespan refuses to start, the same way
# it refuses NEXUS_SKIP_AUTH. A deployment missing the key fails its health
# check instead of quietly running on a public key.
_DEV_FALLBACK_SEED = b"nexus-secret-box-DEV-ONLY-key-set-NEXUS_VAULT_KEY"

if _KEY:
    _fernet = MultiFernet([Fernet(k.encode()) for k in _KEYS])
elif ON_AZURE:
    _fernet = None
    print("[secret_box] FATAL: NEXUS_VAULT_KEY is not set on a deployed API. There is no fallback "
          "on Azure - set it in the App Service configuration.", file=sys.stderr)
else:
    # DEV-ONLY fallback so local SQLite dev works without setup. Distinct seed
    # from credvault's so the two stores can't be cross-decrypted by accident.
    _fernet = MultiFernet([Fernet(base64.urlsafe_b64encode(hashlib.sha256(_DEV_FALLBACK_SEED).digest()))])
    print("\n" + "!" * 78 + "\n"
          "[secret_box] WARNING: NEXUS_VAULT_KEY is not set - using the DEV-ONLY fallback key.\n"
          "  That key is in the repo: sessions and tokens encrypted with it are NOT secret.\n"
          "  Fine for local dev; a deployed API refuses to start without the real key.\n"
          + "!" * 78, file=sys.stderr)


def require_key_on_azure() -> None:
    """Called from main.py's lifespan: exit when deployed without the key."""
    if ON_AZURE and not KEY_CONFIGURED:
        print("FATAL: NEXUS_VAULT_KEY must be set on Azure App Service (sessions and OAuth "
              "tokens are encrypted with it). Add it to the application settings and restart.",
              file=sys.stderr)
        sys.exit(1)


def signing_secret(dev_fallback: str) -> bytes:
    """HMAC secret for the signed task links and reply addresses
    (task_mail_actions.py, task_inbound_parse.py), under the same rule as the
    Fernet key above: the real key when it is set, the caller's in-repo value
    on a laptop only. On Azure without the key it is random per process, so
    nothing signed with the in-repo value verifies - the lifespan refuses to
    start there, and this covers whatever imports those modules outside it.

    LEGACY (12/09/2026): the raw vault key as an HMAC key. New code takes a
    `Signer(purpose, dev_fallback)`, which signs on a derived key and still
    verifies what this one signed."""
    if _KEY:
        return _KEY.encode()
    if ON_AZURE:
        return os.urandom(32)
    return dev_fallback.encode()


_SIGN_SALT = b"nexus-signing-v1"


def _derive(raw: bytes, purpose: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=_SIGN_SALT,
                info=purpose.encode()).derive(raw)


class Signer:
    """HMAC-SHA256 for one PURPOSE (a signed link, a reply address, a lookup
    hash), on a key DERIVED for that purpose (HKDF from the vault key), so the
    raw vault key is never an HMAC key and one purpose's MAC means nothing to
    another (12/09/2026). `mac` signs with the newest key's derived key;
    `macs` lists every MAC that still verifies, newest first: each vault key's
    derived key, then each raw key - the signatures made before this change
    (signing_secret) keep verifying. Laptop / Azure-without-the-key: the same
    rule as signing_secret."""

    def __init__(self, purpose: str, dev_fallback: str):
        if _KEYS:
            raws = [k.encode() for k in _KEYS]
        elif ON_AZURE:
            raws = [os.urandom(32)]
        else:
            raws = [dev_fallback.encode()]
        self._keys = [_derive(r, purpose) for r in raws] + raws

    def mac(self, msg: bytes) -> bytes:
        return hmac.new(self._keys[0], msg, hashlib.sha256).digest()

    def macs(self, msg: bytes) -> list[bytes]:
        return [hmac.new(k, msg, hashlib.sha256).digest() for k in self._keys]

    def verify(self, msg: bytes, sig: bytes, length: int = 32) -> bool:
        """`sig` is a MAC cut to `length` bytes."""
        ok = False
        for m in self.macs(msg):
            ok = hmac.compare_digest(m[:length], sig) or ok   # no early exit: one timing for all
        return ok

    def verify_hex(self, msg: bytes, sig: str, length: int = 64) -> bool:
        """`sig` is a hex MAC cut to `length` characters."""
        ok = False
        for m in self.macs(msg):
            ok = hmac.compare_digest(m.hex()[:length], sig) or ok
        return ok


def _box() -> MultiFernet:
    if _fernet is None:
        raise RuntimeError("NEXUS_VAULT_KEY is not set on this deployed API")
    return _fernet


def encrypt(plaintext: str) -> str:
    """Under the newest key (MultiFernet encrypts with its first)."""
    return _box().encrypt((plaintext or "").encode()).decode()


def decrypt(ciphertext: str) -> str:
    """Raises ValueError when the ciphertext doesn't match this key - a token
    encrypted under a different NEXUS_VAULT_KEY (or the dev fallback) can't be
    recovered, and callers treat that the same as "not connected"."""
    if not ciphertext:
        return ""
    try:
        return _box().decrypt(ciphertext.encode()).decode()
    except InvalidToken as e:
        raise ValueError("secret cannot be decrypted (vault key mismatch)") from e
