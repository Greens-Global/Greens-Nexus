"""Authenticator codes for shared logins (Credentials, Oct 29 2026).

A shared account with two-step sign-in (the bank portal, the domain
registrar, the Microsoft admin account) could not live in the vault, because
the code lived on one person's phone. A credential can now hold the
authenticator key the site showed at setup (the text under the QR code, or
the otpauth:// link), encrypted like the password; the vault shows the
current code to whoever may open the credential.

RFC 6238 TOTP: HMAC over the time counter. Most sites use SHA-1, six digits
and 30 seconds (Google Authenticator's defaults); some say otherwise in their
otpauth:// link - algorithm=SHA256 / SHA512, digits=8, period=60 (12/01/2026:
those used to be dropped, so those sites got wrong codes). What is stored
(inside the encrypted totp_enc) is the bare base32 key when the settings are
the defaults - every key saved before stays readable as it is - else a
canonical otpauth://totp/?secret=...&algorithm=...&digits=...&period=... link.
No dependency: hmac + struct from the standard library.
"""
import base64
import hmac
import re
import struct
import time
from hashlib import sha1, sha256, sha512
from urllib.parse import parse_qs, unquote, urlparse

PERIOD = 30
DIGITS = 6
ALGORITHMS = {"SHA1": sha1, "SHA256": sha256, "SHA512": sha512}


def _key(s: str) -> str:
    """A base32 key, cleaned (spaces, dashes, lower case, padding), or ''."""
    s = re.sub(r"[\s\-]", "", s or "").upper().rstrip("=")
    if not s or re.search(r"[^A-Z2-7]", s):
        return ""
    try:
        base64.b32decode(s + "=" * (-len(s) % 8), casefold=True)
    except Exception:
        return ""
    return s


def _link_params(link: str):
    """(secret, algorithm, digits, period) from an otpauth:// link, or None
    when it is not a time-based key we can generate codes for."""
    u = urlparse(unquote(link))
    if u.netloc.lower() != "totp":          # hotp counts uses, not time
        return None
    q = parse_qs(u.query)

    def one(k, default):
        return (q.get(k) or [default])[0]
    algo = str(one("algorithm", "SHA1")).upper().replace("-", "")
    try:
        digits, period = int(one("digits", DIGITS)), int(one("period", PERIOD))
    except ValueError:
        return None
    if algo not in ALGORITHMS or not 6 <= digits <= 8 or not 1 <= period <= 300:
        return None
    return one("secret", ""), algo, digits, period


def normalize(raw: str) -> str:
    """What to store from what a person pastes: the bare key with spaces,
    lower-case or dashes, or the whole otpauth://totp/... link. Returns ''
    when it is not a usable key."""
    s = (raw or "").strip()
    algo, digits, period = "SHA1", DIGITS, PERIOD
    if s.lower().startswith("otpauth://"):
        got = _link_params(s)
        if got is None:
            return ""
        s, algo, digits, period = got
    key = _key(s)
    if not key:
        return ""
    if (algo, digits, period) == ("SHA1", DIGITS, PERIOD):
        return key
    return f"otpauth://totp/?secret={key}&algorithm={algo}&digits={digits}&period={period}"


def parse(stored: str) -> tuple:
    """(base32 key, algorithm, digits, period) from what normalize() stored."""
    if (stored or "").lower().startswith("otpauth://"):
        got = _link_params(stored)
        if got:
            return got
    return stored, "SHA1", DIGITS, PERIOD


def code_at(stored: str, at: float | None = None) -> tuple[str, int]:
    """(code, seconds until it changes) for the stored key, at `at` (now)."""
    secret, algo, digits, period = parse(stored)
    now = time.time() if at is None else at
    counter = int(now // period)
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", counter), ALGORITHMS[algo]).digest()
    offset = digest[-1] & 0x0F
    number = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return f"{number % (10 ** digits):0{digits}d}", period - int(now % period)


def payload(stored: str) -> dict:
    """What the screens get: the code, seconds left, and the period the
    countdown starts again from."""
    code, left = code_at(stored)
    return {"code": code, "left": left, "period": parse(stored)[3]}
