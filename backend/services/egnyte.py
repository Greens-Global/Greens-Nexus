"""Egnyte client - the ONE path in and out of Egnyte.

Owner goal (Neil, Jul 2026): "they can upload and pull directly and at the right
folder level." Egnyte stays the source of truth; Nexus never re-uploads content
into Supabase and never keeps a second copy. So this module is deliberately a
thin, complete verb set over Egnyte's public API rather than a sync engine:
list / read / write / mkdir / search / link.

WHY THIS FILE EXISTS AT ALL. The browse+fetch pair used to live inline in
routers/documents.py, scoped to one job (importing a doc into the DMS). The Asana
lesson in CLAUDE.md is explicit - a second inbound path silently carries less
than the first and the two drift. Rather than add a parallel client for the Asset
module, the Documents endpoints now call THIS module, so every caller shares one
implementation of auth, path normalisation and error handling. Add capability
here; do not add a second client.

CONFIG. EGNYTE_DOMAIN + EGNYTE_TOKEN. Unconfigured is a first-class state:
`configured()` is False and callers return 503 rather than raising - the module
must render (empty, explained) before the key exists.

SERVICE TOKEN LIFETIME. Egnyte access tokens last ~30 days, so an install that
only ever reads EGNYTE_TOKEN from the environment goes dark once a month with a
401 that reads to users as "Egnyte rejected the connection". Given a client id +
secret + refresh token, the SERVICE token now refreshes itself: a 401 triggers
one refresh-and-retry, and the new tokens are persisted so the recovery survives
a restart. The env var is the SEED; the nexus_settings row is the live value once
a refresh has happened, because Azure App Service settings cannot be rewritten
from inside the app.

This applies to the SERVICE token only. Per-USER OAuth tokens (egnyte_oauth.py,
Aug 10) carry their own refresh, done before use in token_for(); a 401 on one of
those is that module's business and is passed straight back rather than being
"fixed" by swapping in the service identity, which would silently show a person
files they cannot see.
"""
from __future__ import annotations

import contextvars
import os
import re
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote, unquote

import httpx

# Egnyte's public API. fs = metadata, fs-content = bytes.
_FS = "/pubapi/v1/fs"
_FS_CONTENT = "/pubapi/v1/fs-content"
_SEARCH = "/pubapi/v1/search"
_TOKEN = "/puboauth/token"   # POST only - a GET here answers "Incorrect request type"

TIMEOUT_META = 20
# A folder listing is what a browser waits on, and the app gives up on a
# request at 18 seconds (api.js FETCH_TIMEOUT_MS) - a 20-second wait here
# meant a slow Egnyte never got its "did not answer in time" back to the
# screen, only "Can't reach Nexus right now" (Oct 22).
TIMEOUT_LIST = 15
TIMEOUT_BYTES = 120          # as-builts and scans are large; 60 was tight

# nexus_settings keys. Values are Fernet-encrypted (secret_box, NEXUS_VAULT_KEY),
# matching how asana_user_tokens stores the same class of secret.
_K_ACCESS = "egnyte.access_token"
_K_REFRESH = "egnyte.refresh_token"
_K_EXPIRES = "egnyte.expires_at"     # ISO, not a secret, stored in the clear

# Postgres advisory lock. Eight gunicorn workers can hit the same 401 at once;
# without this they would all refresh, and if Egnyte ever rotates the refresh
# token the losers would burn one that is no longer valid. Same technique as
# _acquire_pull_lock in asana_sync.py, different key.
_REFRESH_LOCK_KEY = 0x45474E59  # "EGNY"


class EgnyteError(RuntimeError):
    """Egnyte answered, but not with success. Carries the upstream status so the
    router can map 404 -> 404 instead of flattening everything to 502."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


def base_url() -> str:
    """EGNYTE_DOMAIN normally holds a bare domain (e.g. cloud.greensglobal.com,
    or `greensglobal` which gets .egnyte.com appended) and always resolves to
    https://. An explicit http:// or https:// prefix is honored as-is - that only
    matters for pointing at a local mock during testing; no real deployment sets
    it that way."""
    dom = os.getenv("EGNYTE_DOMAIN", "").strip().rstrip("/")
    if dom.startswith(("http://", "https://")):
        return dom
    if "." not in dom:
        dom = f"{dom}.egnyte.com"
    return f"https://{dom}"


def configured() -> bool:
    return bool(os.getenv("EGNYTE_DOMAIN", "").strip() and service_token())


def _auth(token: str | None = None) -> tuple[str, dict[str, str]]:
    """Returns (base_url, headers).

    `token` (Aug 10): a per-USER OAuth token - when given, the call runs as
    that person and Egnyte's own folder permissions decide what they can see
    or touch. None = the shared service token, for server-mediated surfaces
    (property resolution, person-docs, e-sign archival, construction, folder
    groups) that are scoped and gated in Nexus instead."""
    return base_url(), {"Authorization": f"Bearer {token or service_token()}"}


# ── service-token store ──────────────────────────────────────────────────────
# The env var seeds this; once a refresh happens the DB row is authoritative.
# Every read tolerates a missing table, a missing row and a ciphertext written
# under a different NEXUS_VAULT_KEY - all three mean "nothing stored yet", and
# none of them should take the Egnyte module down.

def _client_secret() -> str:
    """Accepts either name. EGNYTE_OAUTH_CLIENT_SECRET is what egnyte_oauth.py
    reads for the per-user app; when the same Egnyte app backs both, one setting
    covers both and nobody has to notice the difference."""
    return (os.getenv("EGNYTE_CLIENT_SECRET", "").strip()
            or os.getenv("EGNYTE_OAUTH_CLIENT_SECRET", "").strip()
            or os.getenv("EGNYTE_SECRET", "").strip())


def _client_id() -> str:
    return (os.getenv("EGNYTE_API_KEY", "").strip()
            or os.getenv("EGNYTE_OAUTH_CLIENT_ID", "").strip())


def _setting(key: str, *, secret: bool = True) -> str:
    try:
        import secret_box
        from database import SessionLocal
        from models import NexusSetting
        db = SessionLocal()
        try:
            row = db.query(NexusSetting).filter(NexusSetting.key == key).first()
            if not row or not row.value:
                return ""
            return secret_box.decrypt(row.value) if secret else row.value
        finally:
            db.close()
    except Exception:      # noqa: BLE001 - see the note above; never fatal
        return ""


def _save_settings(values: dict[str, tuple[str, bool]]) -> None:
    """{key: (value, is_secret)} upserted in one transaction."""
    import secret_box
    from database import SessionLocal
    from models import NexusSetting
    now = datetime.now(timezone.utc).isoformat()
    db = SessionLocal()
    try:
        for key, (value, is_secret) in values.items():
            row = db.query(NexusSetting).filter(NexusSetting.key == key).first()
            stored = secret_box.encrypt(value) if is_secret else value
            if row:
                row.value, row.updated_by, row.updated_at = stored, "egnyte-refresh", now
            else:
                db.add(NexusSetting(key=key, value=stored, updated_by="egnyte-refresh", updated_at=now))
        db.commit()
    finally:
        db.close()


def service_token() -> str:
    """The shared token to send. A refreshed token in the database wins over the
    env var, because the env var is a seed that Azure will keep serving forever."""
    return _setting(_K_ACCESS) or os.getenv("EGNYTE_TOKEN", "").strip()


def service_refresh_token() -> str:
    return _setting(_K_REFRESH) or os.getenv("EGNYTE_REFRESH_TOKEN", "").strip()


def can_refresh() -> bool:
    """Whether a service-token 401 is recoverable without a human. Reported by
    /egnyte/status so the missing piece is visible BEFORE the token expires
    rather than discovered as an outage."""
    return bool(_client_id() and _client_secret() and service_refresh_token())


def token_expires_at() -> str:
    return _setting(_K_EXPIRES, secret=False)


def _refresh_service_token(stale: str) -> str:
    """Exchange the refresh token for a new service access token. Returns the
    new token, or "" if it could not be refreshed.

    `stale` is the token that just 401'd. After taking the lock we re-read the
    store: if another worker already refreshed, its token differs from `stale`
    and we use that rather than spending our refresh token on a second exchange.
    """
    if not can_refresh():
        return ""
    from sqlalchemy import text
    from database import SessionLocal

    db = SessionLocal()
    try:
        # Transaction-scoped, so it releases on commit/rollback even if the
        # exchange raises. Postgres only; SQLite laptops run one process.
        try:
            db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _REFRESH_LOCK_KEY})
        except Exception:  # noqa: BLE001 - SQLite has no advisory locks
            db.rollback()

        current = service_token()
        if current and current != stale:
            return current                      # another worker got there first

        try:
            resp = httpx.post(
                f"{base_url()}{_TOKEN}",
                data={
                    "grant_type": "refresh_token",
                    "client_id": _client_id(),
                    "client_secret": _client_secret(),
                    "refresh_token": service_refresh_token(),
                },
                timeout=TIMEOUT_META,
            )
        except Exception as exc:   # noqa: BLE001 - network failure is not fatal
            print(f"[egnyte] service token refresh failed to send: {exc}")
            return ""

        if not resp.is_success:
            print(f"[egnyte] service token refresh rejected ({resp.status_code}): {resp.text[:160]}")
            return ""

        payload = resp.json()
        new_access = (payload.get("access_token") or "").strip()
        if not new_access:
            return ""

        values: dict[str, tuple[str, bool]] = {_K_ACCESS: (new_access, True)}
        # A refresh response may omit refresh_token - keep the one we hold when
        # it does, and adopt the new one when Egnyte rotates it.
        if payload.get("refresh_token"):
            values[_K_REFRESH] = (payload["refresh_token"], True)
        try:
            secs = int(payload.get("expires_in") or 0)
        except (TypeError, ValueError):
            secs = 0
        if secs:
            values[_K_EXPIRES] = ((datetime.now(timezone.utc) + timedelta(seconds=secs)).isoformat(), False)
        _save_settings(values)
        print("[egnyte] service access token refreshed")
        return new_access
    finally:
        db.commit()   # releases the advisory lock
        db.close()


# Waiting out a busy Egnyte (Charmi, 12/01/2026: signed Time Sheets never
# reached Egnyte). Filing makes several calls in a row, which Egnyte throttles;
# one 429 in the middle sank the whole filing. Inside `patient(seconds)` a
# throttled call waits and is sent again until those seconds are used up, and
# a lookup that still fails raises instead of reading as "no such folder"
# (egnyte_wiring._list_children). Only filing turns it on - a screen never waits.
_PATIENT: contextvars.ContextVar = contextvars.ContextVar("egnyte_patient", default=None)


def is_patient() -> bool:
    return _PATIENT.get() is not None


@contextmanager
def patient(seconds: float):
    """The outermost one sets the time; one inside it changes nothing."""
    if is_patient():
        yield
        return
    mark = _PATIENT.set({"until": time.monotonic() + seconds})
    try:
        yield
    finally:
        _PATIENT.reset(mark)


# What a load cost and whether Egnyte said anything but yes or "not there"
# (12/02/2026: the 1,000-call daily quota ran out). A screen that keeps an
# answer for hours (egnyte_docs_cache) keeps it only when nothing went wrong:
# a throttled or broken call must never be remembered as "no folder".
_WATCH: contextvars.ContextVar = contextvars.ContextVar("egnyte_watch", default=None)


@contextmanager
def watch():
    """{"calls": n, "trouble": bool} for every call made inside it - this
    thread, and pool threads started through run_in_context."""
    state = {"calls": 0, "trouble": False, "statuses": []}
    mark = _WATCH.set(state)
    try:
        yield state
    finally:
        _WATCH.reset(mark)


def run_in_context(fn):
    """fn wrapped to run under the caller's context (watch, patient) in a
    worker thread - a ThreadPoolExecutor does not carry it over by itself."""
    ctx = contextvars.copy_context()
    return lambda *a, **k: ctx.copy().run(fn, *a, **k)


def _note(resp: httpx.Response) -> None:
    state = _WATCH.get()
    if state is not None:
        state["calls"] += 1
        if not resp.is_success and resp.status_code != 404:
            state["trouble"] = True
            state["statuses"].append(resp.status_code)


def _throttled(resp: httpx.Response) -> bool:
    if resp.status_code == 429:
        return True
    if resp.status_code != 403:
        return False
    text = resp.text.lower()
    return "over qps" in text or "over rate" in text


def _send(method: str, url: str, token: str | None = None, **kwargs) -> httpx.Response:
    """_send_once, waiting out throttling inside patient()."""
    wait = 1.0
    while True:
        resp = _send_once(method, url, token, **dict(kwargs))
        state = _PATIENT.get()
        if state is None or not _throttled(resp):
            return resp
        if time.monotonic() + wait > state["until"]:
            return resp
        time.sleep(wait)
        wait = min(wait * 2, 8.0)


def _send_once(method: str, url: str, token: str | None = None, **kwargs) -> httpx.Response:
    """EVERY Egnyte call goes through here.

    One place attaching the token is one place that can notice the token died
    and fix it. The retry is deliberately single: if the fresh token also 401s
    the credentials are wrong rather than stale, and looping would turn a config
    error into a hammering loop against Egnyte.

    A per-user token is never refreshed here - see the module docstring.
    """
    base_headers = kwargs.pop("headers", {})
    sending = token or service_token()
    headers = {**base_headers, "Authorization": f"Bearer {sending}"}
    resp = httpx.request(method, url, headers=headers, **kwargs)
    if resp.status_code != 401 or token is not None:
        _note(resp)
        return resp
    fresh = _refresh_service_token(sending)
    if not fresh or fresh == sending:
        _note(resp)
        return resp
    headers["Authorization"] = f"Bearer {fresh}"
    resp = httpx.request(method, url, headers=headers, **kwargs)
    _note(resp)
    return resp


def norm(path: str) -> str:
    """Egnyte paths are absolute and slash-prefixed. Normalising in ONE place
    keeps '', 'Shared/x', '/Shared/x' and 'Shared/x/' all meaning the same
    folder - callers pass whatever the UI gave them."""
    p = (path or "").strip().replace("\\", "/")
    while "//" in p:
        p = p.replace("//", "/")
    p = "/" + p.strip("/")
    return p


def _url_path(path: str) -> str:
    """Percent-encode a normalised path for use in a URL.

    REQUIRED, not cosmetic: folder names here contain '#' (#Entities, #Reports,
    #Unsorted, #Needs Classification, #Inactive). Concatenating those into a URL
    string makes httpx read the '#' as a FRAGMENT delimiter and silently drop the
    rest - so /Shared/#Entities was requested as /Shared and Egnyte cheerfully
    returned the parent, which looked like "the folder won't open". safe="/"
    keeps separators intact while encoding '#', '?', spaces and the rest.

    A '.' or '..' segment is refused here, for EVERY call (12/02/2026): httpx
    resolves dot segments before it sends, so '<my folder>/../<another>' passed
    a caller's "starts with my folder" check and then read the other folder.
    No real Egnyte path has one."""
    return quote(_no_dot_segments(path), safe="/")


def _no_dot_segments(path: str) -> str:
    """The normalised path, or a 403 when a segment is '.' or '..'. Checked
    AFTER norm(), which turns a backslash into a slash - so 'x\\..\\y' is caught."""
    target = norm(path)
    if any(seg in (".", "..") for seg in target.split("/")):
        raise EgnyteError("That Egnyte path is not allowed", 403)
    return target


def _raise(resp: httpx.Response, what: str) -> None:
    if resp.is_success:
        return
    # Preserve 404/403 so the caller can distinguish "no such folder" (expected
    # for a property with no Egnyte folder yet) from "Egnyte is broken".
    status = resp.status_code if resp.status_code in (401, 403, 404, 409) else 502
    # Rate limiting is "slow down", not "broken" and not "no access" (Nov 4
    # 2026): Egnyte throttles a per-user OAuth key past a few calls a second,
    # answering 429 - or 403 "Developer Over Qps/Rate". Flattened to 502 it
    # reached the browser as Cloudflare's own Bad Gateway page with the reason
    # hidden; read as 403 a busy folder looked like a folder you may not see.
    # 429 lets a caller back off and retry.
    if _throttled(resp):
        status = 429
    raise EgnyteError(f"{what}: {resp.text[:200]}", status)


# ── read ─────────────────────────────────────────────────────────────────────

def list_folder(path: str = "", token: str | None = None, count: int | None = None,
                offset: int = 0, timeout: int | None = None) -> dict[str, Any]:
    """Folder listing. Returns folders + files with the fields the UI needs.

    `count`/`offset` (Nov 3 - Priyanka/Urmi: the picker died with "Can't reach
    Nexus" on Greens Global's and OSM's Vendors folders): ask Egnyte for a PAGE
    of a huge folder instead of all of it. Sorted by name when paging so pages
    are stable. Egnyte versions that ignore the params just answer with the
    whole listing, which is exactly what no-paging callers get today - the
    caller's dedupe-and-append handles either. `timeout` lets the browse route
    wait longer than the 15s the server-side resolvers want."""
    target = norm(path)
    params: dict[str, Any] = {}
    if count:
        params = {"count": count, "offset": max(0, offset),
                  "sort_by": "name", "sort_direction": "ascending"}
    resp = _send("GET", f"{base_url()}{_FS}{_url_path(target)}", token,
                 params=params or None, timeout=timeout or TIMEOUT_LIST)
    _raise(resp, "Could not browse Egnyte")
    data = resp.json()
    return {
        # Egnyte's own paging fields when it sent them (total_count arrives on
        # paged listings); callers that did not page see no difference.
        **({"totalCount": data["total_count"]} if isinstance(data.get("total_count"), int) else {}),
        "path": data.get("path", target),
        "isFolder": data.get("is_folder", True) is not False,      # a file's path answers here too
        # The folder's own description (Egnyte's "Add a description" feature) -
        # a Folder Options field, so it rides on the folder's OWN object, not
        # on the child rows of the parent's listing.
        "description": data.get("folder_description", ""),
        "folders": [
            {
                "name": f.get("name", ""),
                "path": f.get("path", ""),
                # Egnyte sends folder mtimes as epoch MILLISECONDS (files get
                # RFC-1123 strings); the frontend date helpers take both, so
                # pass it through as-is. 0/missing -> "" so the UI shows blank.
                "modified": f.get("lastModified") or "",
            }
            for f in (data.get("folders") or [])
        ],
        "files": [
            {
                "name": f.get("name", ""),
                "path": f.get("path", ""),
                "size": f.get("size", 0),
                "entryId": f.get("entry_id", ""),
                # Stable file identity across versions - what the Egnyte web
                # app's /navigate/file/<id> deep link keys on (verified live
                # Aug 11; entry_id there 404s). Powers file_web_url below.
                "groupId": f.get("group_id", ""),
                "modified": f.get("last_modified", ""),
                "uploadedBy": f.get("uploaded_by", ""),
                # First-upload time (epoch ms) and version count - the listing
                # already carries them; the Details dialog shows them.
                "uploaded": f.get("uploaded") or "",
                "versions": f.get("num_versions", 0),
                "locked": bool(f.get("locked")),
            }
            for f in (data.get("files") or [])
        ],
    }


def read_file(path: str, token: str | None = None) -> bytes:
    """Raw bytes. Deliberately NOT extension-filtered - that is a per-caller
    policy (the DMS importer only accepts docx/pdf/txt; a property Documents tab
    must show and download whatever is actually in the folder)."""
    resp = _send("GET", f"{base_url()}{_FS_CONTENT}{_url_path(path)}", token, timeout=TIMEOUT_BYTES)
    _raise(resp, "Could not fetch file from Egnyte")
    return resp.content


def search(query: str, folder: str = "", limit: int = 20, token: str | None = None) -> list[dict[str, Any]]:
    """Full-text search, optionally scoped to a folder. Backs the Ctrl+K
    federation ("Temecula HVAC warranty") without Nexus indexing anything.

    GET with query PARAMS - not POST with a JSON body. The endpoint answers a
    JSON body with 400 "JSON property query not supported by the endpoint", so
    search returned an error for every term it was ever given; nobody noticed
    because the browser's search box was the only caller. The limit parameter is
    `count`, and `folder` really does scope (verified live: scoping to
    /Shared/--Asset Management returns only paths beneath it).
    """
    params: dict[str, Any] = {"query": query, "count": max(1, min(limit, 100))}
    if folder:
        params["folder"] = norm(folder)
    resp = _send("GET", f"{base_url()}{_SEARCH}", token, params=params, timeout=TIMEOUT_META)
    _raise(resp, "Could not search Egnyte")
    out = []
    for r in (resp.json().get("results") or []):
        out.append({
            "name": r.get("name", ""),
            "path": r.get("path", ""),
            "snippet": r.get("snippet", ""),
            "size": r.get("size", 0),
            "groupId": r.get("group_id", ""),
            "modified": r.get("last_modified", ""),
            "uploadedBy": r.get("uploaded_by", ""),
            "isFolder": bool(r.get("is_folder")),
        })
    return out


# ── write ────────────────────────────────────────────────────────────────────

def upload_file(path: str, content: bytes, token: str | None = None) -> dict[str, Any]:
    """Write bytes to an EXACT Egnyte path (folder + filename).

    This is the half that did not exist before, and it is the whole point of the
    owner's ask: uploading at the right folder level rather than dropping files
    into a generic bucket and re-filing them by hand. The caller resolves the
    folder (see folder_for_property) and passes a full destination path."""
    target = norm(path)
    resp = _send(
        "POST", f"{base_url()}{_FS_CONTENT}{_url_path(target)}", token,
        headers={"Content-Type": "application/octet-stream"},
        content=content,
        timeout=TIMEOUT_BYTES,
    )
    _raise(resp, "Could not upload to Egnyte")
    try:
        # A signed Time Sheet shows on My Documents at once, not hours later.
        import egnyte_docs_cache
        egnyte_docs_cache.written(target)
    except Exception:  # noqa: BLE001 - the upload itself went through
        pass
    return {
        "path": target,
        "entryId": resp.headers.get("X-Sha512-Checksum", "") and resp.headers.get("ETag", ""),
        "name": target.rsplit("/", 1)[-1],
    }


def create_folder(path: str, token: str | None = None) -> dict[str, Any]:
    """Idempotent: Egnyte answers 403/405 when the folder already exists, which
    is success for our purposes - the caller wanted it to exist."""
    target = norm(path)
    resp = _send("POST", f"{base_url()}{_FS}{_url_path(target)}", token,
                 json={"action": "add_folder"}, timeout=TIMEOUT_META)
    # A throttled 403 says nothing about the folder - it is not "already there".
    if resp.status_code in (403, 405, 409) and not _throttled(resp):
        return {"path": target, "created": False, "existed": True}
    _raise(resp, "Could not create Egnyte folder")
    return {"path": target, "created": True, "existed": False}


def set_folder_description(path: str, description: str, token: str | None = None) -> dict[str, Any]:
    """Folder Options PATCH - the same field Egnyte's own "Add a description"
    writes, so a description set in Nexus shows in Egnyte and vice versa.
    Empty string clears it."""
    target = norm(path)
    resp = _send("PATCH", f"{base_url()}{_FS}{_url_path(target)}", token,
                 json={"folder_description": description or ""}, timeout=TIMEOUT_META)
    _raise(resp, "Could not update the folder description")
    return {"path": target, "description": description or ""}


def move_item(path: str, destination: str, token: str | None = None) -> dict[str, Any]:
    """Move (or rename - same verb, destination carries the new name) a file or
    folder. Destination is the FULL new path including the item's name."""
    # The destination travels in the body, where _url_path never sees it.
    src, dest = norm(path), _no_dot_segments(destination)
    resp = _send("POST", f"{base_url()}{_FS}{_url_path(src)}", token,
                 json={"action": "move", "destination": dest}, timeout=TIMEOUT_META)
    _raise(resp, "Could not move that item in Egnyte")
    return {"path": dest, "from": src}


def copy_item(path: str, destination: str, token: str | None = None) -> dict[str, Any]:
    resp = _send("POST", f"{base_url()}{_FS}{_url_path(norm(path))}", token,
                 json={"action": "copy", "destination": _no_dot_segments(destination)}, timeout=TIMEOUT_META)
    _raise(resp, "Could not copy that item in Egnyte")
    return {"path": norm(destination), "from": norm(path)}


def delete_item(path: str, token: str | None = None) -> dict[str, Any]:
    """Delete a file or folder. Egnyte moves it to its own Trash, where it can
    be restored from the Egnyte UI - this is not a hard destroy."""
    target = norm(path)
    resp = _send("DELETE", f"{base_url()}{_FS}{_url_path(target)}", token, timeout=TIMEOUT_META)
    _raise(resp, "Could not delete that item in Egnyte")
    return {"path": target, "deleted": True}


# ── linking ──────────────────────────────────────────────────────────────────

def web_url(path: str) -> str:
    """Deep link into Egnyte's own UI. Every surface that lists a file should
    offer this - Nexus shows the folder, Egnyte remains where people manage
    permissions, versions and sharing."""
    base, _ = _auth()
    return f"{base}/app/index.do#storage/files/1{_url_path(path)}"


def file_web_url(group_id: str) -> str:
    """Deep link that opens a FILE directly in Egnyte's full-screen viewer,
    with Edit (Office Online) one click away - verified live Aug 11. Keys on
    group_id (stable across versions); the folder-style path link above cannot
    address a file ("Unable to load folder"). "" when the id is missing so
    callers can fall back."""
    if not (group_id or "").strip():
        return ""
    base, _ = _auth()
    return f"{base}/navigate/file/{group_id.strip()}"


# ── folder resolution ────────────────────────────────────────────────────────
# The owner's phrase "at the right folder level" is a naming contract, not a
# guess. Resolution LISTS and MATCHES rather than building a path from a prefix,
# because the real folder names are not uniform. Roots and subfolders are
# overridable by env so a re-org does not need a deploy.

# Priority order. Per Visesh (Jul 30): a property resolves to its ENTITY folder
# under /Shared/#Entities - that is where the documents people actually want
# live (Financials, Insurance, Lease, Legal, Operations, Properties, Sale).
# /Shared/--Asset Management stays as a fallback and is NOT dead weight: sites
# like Temecula exist only there, with the per-system folders (HVAC, Electrical,
# Plumbing, ...) under "Property Plans and Maps". Dropping it would have traded
# one wrong folder for eight missing ones.
_DEFAULT_ROOTS = ("/Shared/#Entities", "/Shared/--Asset Management")

# Checked in order against a resolved property folder's ACTUAL children; the
# first that exists wins. Two entries because the two roots differ: entity
# folders keep property documents under "Properties", asset-management folders
# under "Property Plans and Maps".
_DEFAULT_PLANS_SUBFOLDERS = ("Property Plans and Maps", "Properties")

# Stripped before comparing a folder name to a site name, so one rule covers
# every naming style instead of one special case per style.
_LEGAL_SUFFIXES = (", llc", " llc", ", inc", " inc", ", l.p.", ", lp", " lp",
                   ", pvt. ltd", ", pvt ltd", " pvt ltd")
_SITE_PREFIXES = ("greens ", "gs ")


def property_roots() -> list[str]:
    """Roots to search, highest priority first. The wiring registry (Egnyte
    module - Wiring tab, slot property.roots) wins over the env vars, which win
    over the defaults - see egnyte_wiring.effective for the full order.
    EGNYTE_PROPERTIES_ROOTS takes a comma-separated list; the older singular
    EGNYTE_PROPERTIES_ROOT still works and pins resolution to exactly one root."""
    from egnyte_wiring import effective
    raw, _src = effective("property.roots")
    if raw:
        return [norm(p) for p in raw.split(",") if p.strip()]
    return [norm(p) for p in _DEFAULT_ROOTS]


def plans_subfolders() -> list[str]:
    from egnyte_wiring import effective
    raw, _src = effective("property.plans-subfolders")
    if raw:
        return [s.strip() for s in raw.split(",") if s.strip()]
    return list(_DEFAULT_PLANS_SUBFOLDERS)


def _site_key(name: str) -> str:
    """Reduce a folder name to the bare site it refers to.

    Verified against the live tenant (Jul 30). Folder names carry a company
    prefix, a legal suffix, or both, and the two roots disagree about which:
        "Greens Escondido, LLC"  -> escondido      (#Entities)
        "GS Temecula"            -> temecula       (--Asset Management)
        "Greens Valley Center, LLC" -> valley center
    Comparing on this key is what lets "Escondido" find its folder under either
    convention. It also keeps neighbours distinct: "Valley Center Inv 1, LLC"
    reduces to "valley center inv 1", so an exact-key match on "valley center"
    still prefers the entity folder over the investment vehicle."""
    n = (name or "").strip().lower()
    for suf in _LEGAL_SUFFIXES:
        if n.endswith(suf):
            n = n[: -len(suf)]
            break
    for pre in _SITE_PREFIXES:
        if n.startswith(pre):
            n = n[len(pre):]
            break
    return n.strip(" ,.-")


def create_root() -> str:
    """Where a NEW property folder gets made - deliberately NOT the root we read
    from first. /Shared/#Entities is a legal-entity register: creating a company
    in it from a property screen would be a finance and legal act wearing the
    costume of a documents one, and a mis-named entity there is not something
    Nexus should be able to do. New properties get a working folder under asset
    management, which is what that root is for."""
    from egnyte_wiring import raw_value
    wired = raw_value("property.create-root") or ""
    explicit = wired.strip() or os.getenv("EGNYTE_CREATE_ROOT", "").strip()
    return norm(explicit) if explicit else property_roots()[-1]


def folder_for_property(site: str) -> str:
    """PROPOSED path for a site that has no folder yet. Only for the create-it
    flow; use resolve_property_folder() to find something that already exists."""
    return norm(f"{create_root()}/{site}")


def resolve_property_folder(site: str) -> str | None:
    """Find a property's real folder by listing each root and matching.

    Matching is exact-name, then site-key, then substring - all within one root
    before moving to the next, so the higher-priority root wins even on a weaker
    match. Substring is last because it is the loose one ("918 el camino").

    Returns None when nothing matches anywhere - the caller reports `missing`
    and offers to create, which is correct for a genuinely new property.
    """
    want = (site or "").strip().lower()
    if not want:
        return None
    for root in property_roots():
        try:
            names = [f["name"] for f in list_folder(root)["folders"]]
        except EgnyteError:
            continue        # a missing/forbidden root must not hide the others
        for matches in (
            lambda n: n.lower() == want,
            lambda n: _site_key(n) == want,
            lambda n: want in n.lower(),
        ):
            for n in names:
                if matches(n):
                    return norm(f"{root}/{n}")
    return None


def find_property_folder(site: str) -> tuple[str | None, str]:
    """resolve_property_folder for a filer that runs UNATTENDED (the
    construction Egnyte sweep, 11/03/2026) - nobody is looking at the answer
    before a file lands in it, so a loose guess is not acceptable.

    Returns (folder, why), why = 'matched' | 'ambiguous' | 'no_match':
      - an exact name, or a site-key match (`_site_key` of the folder equals
        the site or its own site key), root by root in priority order;
      - else a substring match ONLY when it is the one such folder across
        every root - two candidates is 'ambiguous', never a pick;
      - nothing is 'no_match'.
    Raises EgnyteError(502) when a root that could change the answer (one
    before the match, or any root for a substring answer) failed with
    anything but a 404: a partial outage must be retried, never read as
    "no folder" or let a lower-priority root win. A missing root (404) is
    skipped, as resolve_property_folder skips it."""
    want = (site or "").strip().lower()
    if not want:
        return None, "no_match"
    keys = {want, _site_key(want)}
    failure = None
    listings = []
    for root in property_roots():
        try:
            names = [f["name"] for f in list_folder(root)["folders"]]
        except EgnyteError as e:
            if e.status != 404 and failure is None:
                failure = e
            continue
        for matches in (lambda n: n.lower() == want, lambda n: _site_key(n) in keys):
            for n in names:
                if matches(n):
                    if failure is not None:
                        raise EgnyteError(f"Could not list a property folder root: {failure}", 502)
                    return norm(f"{root}/{n}"), "matched"
        listings.append((root, names))
    if failure is not None:
        raise EgnyteError(f"Could not list a property folder root: {failure}", 502)
    hits = [norm(f"{root}/{n}") for root, names in listings for n in names if want in n.lower()]
    if len(hits) == 1:
        return hits[0], "matched"
    return None, ("ambiguous" if hits else "no_match")


# ── a property's PINNED folder (Neil, 11/03/2026) ────────────────────────────
# "Should a property be able to pin its exact Egnyte folder instead of matching
# by name?" - yes. The pin is the Asset Management asset's `egnyteFolder`
# (routers/property_assets checks it on the row save); the construction filer
# reads it before any name match (construction_worker.property_folder).

_WEB_PATH_MARK = "#storage/files/1"

# The ONE reader of an Egnyte web address (Neil, 12/02/2026: "when we copy the
# url from egnyte web it's not working. Make it work with the standard Egnyte
# web url (it has "%") in the URLs"). The address bar form is
# .../app/index.do#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra;
# a link that travelled through Teams or Outlook arrives with the "#" before
# "storage" written %23 as well. The folder's own "#", spaces and the rest are
# percent codes and are decoded once. frontend/src/egnyte/lib.js readEgnytePaste
# is the same rule for the folder boxes - change both together.
_WEB_LINK = re.compile(r"(?:#|%23)storage/files/1(/[^?]*)", re.I)
_NAVIGATE = re.compile(r"/navigate/(folder|file)/([0-9a-f-]{36})", re.I)


def link_path(value: str) -> str | None:
    """The folder path inside an Egnyte web address, decoded - None when the
    value is not one (a plain path, or Egnyte's folder-number link, which only
    Egnyte can turn into a path: folder_by_id)."""
    m = _WEB_LINK.search(value or "")
    return unquote(m.group(1)) if m else None


def link_id(value: str) -> tuple[str, str] | None:
    """('folder' | 'file', id) for Egnyte's /navigate/... link, else None."""
    m = _NAVIGATE.search(value or "")
    return (m.group(1).lower(), m.group(2).lower()) if m else None


def folder_by_id(folder_id: str, token: str | None = None) -> dict[str, Any]:
    """A folder by Egnyte's own id (the /navigate/folder/<id> link): its path
    and name. Read as the caller, so nobody learns a folder they cannot open."""
    fid = (folder_id or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f-]{36}", fid):
        raise EgnyteError("That is not an Egnyte folder link.", 400)
    resp = _send("GET", f"{base_url()}{_FS}/ids/folder/{fid}", token, params={"list_content": "false"}, timeout=TIMEOUT_META)
    _raise(resp, "Could not look that folder up in Egnyte")
    data = resp.json()
    path = norm(data.get("path") or "")
    if path == "/":
        raise EgnyteError("Egnyte did not say where that folder is.", 404)
    return {"path": path, "name": data.get("name", "")}


def pin_roots() -> list[str]:
    """Where a pinned property folder may live: the property roots, plus the
    root new property folders are made in when that is somewhere else."""
    roots = list(property_roots())
    try:
        made = create_root()
    except Exception:
        made = ""
    if made and made.lower() not in {r.lower() for r in roots}:
        roots.append(made)
    return roots


def normalize_pinned_folder(path: str) -> str:
    """A pinned folder as it is stored: '' for none, else the normalized
    absolute path (one slash between segments, each segment trimmed). Takes a
    pasted Egnyte folder link (`.../app/index.do#storage/files/1/Shared/...`)
    as its path. Raises ValueError with the words to show when the value is
    not a folder inside one of `pin_roots()`, or carries '..' / '.' segments
    or control characters. Makes no Egnyte call - the field saves whether or
    not Egnyte is set up; whether the folder EXISTS is the filer's question."""
    raw = (path or "").strip()
    if not raw:
        return ""
    if raw.lower().startswith(("http://", "https://")):
        linked = link_path(raw)
        if linked is None:
            raise ValueError("Paste the folder's path (it starts with /Shared) or its Egnyte folder link")
        raw = linked
    if any(ord(c) < 32 or ord(c) == 127 for c in raw):
        raise ValueError("The Egnyte folder path has a character a folder name cannot hold")
    segs = [s.strip() for s in raw.replace("\\", "/").split("/")]
    if any(s in (".", "..") for s in segs):
        raise ValueError("The Egnyte folder path may not contain '..' or '.'")
    p = norm("/".join(s for s in segs if s))
    roots = pin_roots()
    low = p.lower()
    if not any(low.startswith(r.lower().rstrip("/") + "/") for r in roots):
        raise ValueError("The Egnyte folder must be a folder inside " + " or ".join(roots))
    return p


def property_folder_candidates(site: str, limit: int = 25) -> dict[str, Any]:
    """For a PERSON pinning a property's folder (Asset Management's Find
    Folder): every folder under the property roots whose name could be the
    site's, best first, and the one the unattended filer would pick by name
    - listed, never pinned for them.

    {"match": path | None, "why": 'matched' | 'ambiguous' | 'no_match',
     "candidates": [{"path", "name", "root", "how"}]}, how = 'exact' |
    'site' | 'contains'. The order and `match` are find_property_folder's
    rule over every root: the first root (in priority order) holding an
    exact or site-key name wins, an exact name first; else one substring
    match across every root, two or more being 'ambiguous'. A missing root
    (404) is skipped; any other failure raises EgnyteError(502) - the person
    tries again rather than seeing half the list."""
    want = (site or "").strip().lower()
    if not want:
        return {"match": None, "why": "no_match", "candidates": []}
    keys = {want, _site_key(want)}
    strong, loose = [], []
    for root in property_roots():
        try:
            names = [f["name"] for f in list_folder(root)["folders"]]
        except EgnyteError as e:
            if e.status == 404:
                continue
            raise EgnyteError(f"Could not list a property folder root: {e}", 502)
        exact = [n for n in names if n.lower() == want]
        site_hits = [n for n in names if n not in exact and _site_key(n) in keys]
        rest = [n for n in names if n not in exact and n not in site_hits and want in n.lower()]
        strong += [{"path": norm(f"{root}/{n}"), "name": n, "root": root, "how": "exact"} for n in exact]
        strong += [{"path": norm(f"{root}/{n}"), "name": n, "root": root, "how": "site"} for n in site_hits]
        loose += [{"path": norm(f"{root}/{n}"), "name": n, "root": root, "how": "contains"} for n in rest]
    if strong:
        match, why = strong[0]["path"], "matched"
    elif len(loose) == 1:
        match, why = loose[0]["path"], "matched"
    else:
        match, why = None, ("ambiguous" if loose else "no_match")
    return {"match": match, "why": why, "candidates": (strong + loose)[:max(1, limit)]}


def folder_exists(path: str) -> bool:
    """True when Egnyte lists `path`, False on a 404. Any other failure
    raises EgnyteError - "Egnyte did not answer" is never "no folder"."""
    try:
        list_folder(path)
    except EgnyteError as e:
        if e.status == 404:
            return False
        raise
    return True


def plans_folder(site_folder: str, child_names: list[str] | None = None) -> str:
    """The documents subfolder inside a resolved property folder.

    Pass the folder's actual child names and the first candidate that EXISTS
    wins - the two roots use different names for the same idea, and picking from
    reality avoids pointing the UI at a folder that was never there.

    When the folder exists but uses neither name, this returns the property
    folder ITSELF rather than an invented subfolder: showing what is really
    there beats an empty state for a path that never existed. Only with no
    children at all (the property is not in Egnyte yet) does it fall back to the
    first candidate, as the path the create-it flow would make."""
    subs = plans_subfolders()
    if child_names is not None:
        by_lower = {n.lower(): n for n in child_names}
        for cand in subs:
            hit = by_lower.get(cand.lower())
            if hit:
                return norm(f"{site_folder}/{hit}")
        return norm(site_folder)
    return norm(f"{site_folder}/{subs[0]}")
