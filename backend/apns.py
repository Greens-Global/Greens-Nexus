"""Apple Push (APNs) for the Nexus iPhone app - the native half of push.py.

The iPhone app registers its device token with POST /push/apns (routers/
push.py) into nexus_apns_devices. push.py's outbox - fed by the bell's
after_insert hook - sends every bell row to the person's Web Push browsers
AND their registered iPhones in the same pass; this module is only the
Apple side: the provider token and one HTTP/2 request per device.

  configured()      - APNS_KEY_ID, APNS_TEAM_ID and the .p8 key (APNS_KEY,
                      the file's contents, or APNS_KEY_PATH) are all present
  provider_token()  - the ES256 JWT Apple wants (header kid, claims iss +
                      iat), reused for TOKEN_TTL_SEC (Apple refuses one
                      older than an hour and throttles fresh ones)
  payload_for(...)  - the notification body the app reads
  send(client, device, payload) -> (ok, error, gone)

Ships DARK: with any setting missing nothing is queued for an iPhone and
nothing is sent (the key is not issued yet). `/health` reports
`secrets.apns`.

A token Apple says is gone - 410 Unregistered, or 400 BadDeviceToken /
DeviceTokenNotForTopic - is deleted by the caller. A 403 about the provider
token (expired / invalid) drops the cached JWT so the next send signs anew.
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone

KEY_ID = "APNS_KEY_ID"
TEAM_ID = "APNS_TEAM_ID"
KEY = "APNS_KEY"
KEY_PATH = "APNS_KEY_PATH"

HOSTS = {"production": "https://api.push.apple.com", "sandbox": "https://api.sandbox.push.apple.com"}
BUNDLE_IDS = ("com.greensglobal.nexus", "com.greensglobal.nexus.beta", "com.greensglobal.nexus.dev")
ENVIRONMENTS = tuple(HOSTS)
GONE_REASONS = ("BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered")
TOKEN_TTL_SEC = 50 * 60
SEND_TIMEOUT = 10
TTL_SECONDS = 24 * 3600

_lock = threading.Lock()
_token: dict = {"jwt": "", "at": 0.0, "kid": ""}


def _normalize_pem(raw: str) -> str:
    """The .p8 key as PEM, however it was pasted. The Azure portal's value box
    is one line, so line breaks often arrive as spaces or as "\\n" escapes;
    someone may also paste only the base64 middle. Rebuild a clean PEM."""
    body = raw.replace("\\n", "\n")
    begin, end = "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"
    if begin in body and end in body:
        body = body.split(begin, 1)[1].split(end, 1)[0]
    elif "-----BEGIN" in body:
        # Some other PEM type: leave it for the key loader to report.
        return body.strip()
    b64 = "".join(body.split())
    lines = [b64[i:i + 64] for i in range(0, len(b64), 64)]
    return "\n".join([begin, *lines, end])


def _private_key() -> str:
    raw = os.getenv(KEY, "").strip()
    if raw:
        return _normalize_pem(raw)
    path = os.getenv(KEY_PATH, "").strip()
    if path:
        try:
            with open(path, "r", encoding="utf-8") as f:
                return f.read().strip()
        except OSError:
            return ""
    return ""


def configured() -> bool:
    return bool(os.getenv(KEY_ID, "").strip() and os.getenv(TEAM_ID, "").strip()
                and (os.getenv(KEY, "").strip() or os.getenv(KEY_PATH, "").strip()))


def reset_token() -> None:
    with _lock:
        _token.update(jwt="", at=0.0, kid="")


def provider_token(now: float | None = None) -> str:
    """The ES256 provider JWT, cached ~50 minutes. Raises when the key does
    not load (the caller records that as the send's error)."""
    import jwt
    t = time.time() if now is None else now
    kid = os.getenv(KEY_ID, "").strip()
    with _lock:
        if _token["jwt"] and _token["kid"] == kid and t - _token["at"] < TOKEN_TTL_SEC:
            return _token["jwt"]
        key = _private_key()
        if not key:
            raise RuntimeError("APNs key missing")
        tok = jwt.encode({"iss": os.getenv(TEAM_ID, "").strip(), "iat": int(t)}, key,
                         algorithm="ES256", headers={"kid": kid})
        _token.update(jwt=tok, at=t, kid=kid)
        return tok


def payload_for(title: str, body: str, url: str, ntype: str, ref: str) -> dict:
    return {"aps": {"alert": {"title": title or "Nexus", "body": body or ""}, "sound": "default",
                    "thread-id": ntype or "notice"},
            "url": url or "/", "type": ntype or "", "ref_id": ref or ""}


def make_client():
    """One HTTP/2 client per send pass (APNs is HTTP/2 only; `h2` is in
    requirements.txt). Tests replace this."""
    import httpx
    return httpx.Client(http2=True, timeout=SEND_TIMEOUT)


def send(client, device, payload: dict) -> tuple[bool, str, bool]:
    """-> (ok, error, gone). `gone` = Apple says the token is dead for this
    app; the caller deletes the device row."""
    env = device.environment if device.environment in HOSTS else "production"
    url = f"{HOSTS[env]}/3/device/{device.token}"
    try:
        headers = {"authorization": f"bearer {provider_token()}", "apns-topic": device.bundle_id,
                   "apns-push-type": "alert", "apns-priority": "10",
                   "apns-expiration": str(int(datetime.now(timezone.utc).timestamp()) + TTL_SECONDS)}
        r = client.post(url, headers=headers, content=json.dumps(payload, separators=(",", ":")).encode())
    except Exception as e:   # DNS, TLS, a timeout, a key that will not load
        return False, (str(e) or type(e).__name__)[:300], False
    if r.status_code == 200:
        return True, "", False
    try:
        reason = (r.json() or {}).get("reason", "")
    except ValueError:
        reason = ""
    if r.status_code == 403 and reason in ("ExpiredProviderToken", "InvalidProviderToken"):
        reset_token()
    gone = r.status_code == 410 or (r.status_code == 400 and reason in GONE_REASONS)
    return False, f"apns {r.status_code} {reason}".strip()[:300], gone
