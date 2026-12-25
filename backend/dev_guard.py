"""Dev never reaches the outside (Neil, call of 12/18/2026; plan
https://claude.ai/artifact/PLVN511e18kSZ8v9QXxQsQ, step 1).

Dev is about to carry a weekly copy of production: real people, real
addresses, real chats. Every outbound call the server makes goes through ONE
rule here, installed at the HTTP client itself (httpx and requests), so no
module - old, new or forgotten - can send around it:

  - Reads (GET, HEAD, OPTIONS) always pass, so dev screens look real.
  - Email, Teams and calendar writes reach ONLY the Dev Testers
    (`dev.testers`, a NexusSetting list of addresses; NEXUS_DEV_TESTERS adds
    more). An email's other recipients are taken off it; nobody left = it is
    not sent. A Teams post goes only to a chat or team whose every member is a
    tester. A calendar event only on a tester's own calendar with testers
    invited.
  - Phone push goes only to testers (`push._send_batch` asks `may_reach`;
    the push services are refused here unless that check let the send in).
  - Everything else that writes outside - Cubby, Intacct, Egnyte, GitHub,
    Google, text messages, Microsoft account changes, any host not named
    here - is refused.

A skipped send answers the caller as if it went (a queue must not retry it
forever); a refused write answers 403 "Refused on dev" so nothing looks
saved. Each one is written to `dev_guard_skips`, the Would Have Sent list.

WHEN it is on: always on the Azure dev API, never on production (a guard
switched on there would stop the company's mail), and on a laptop only when
the laptop talks to a shared Postgres database (the dev one) - a laptop on its
own SQLite, and every test run, is left alone. NEXUS_DEV_GUARD=on / off
decides on a laptop; it cannot turn the guard off on the Azure dev API.

Never add a way to send that skips this file, and never widen the hosts that
may be written to without Neil.
"""
from __future__ import annotations

import base64
import contextvars
import json
import os
import queue
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import urlsplit, unquote

TESTERS_KEY = "dev.testers"
CACHE_SEC = 30.0
MEMBERS_CACHE_SEC = 600.0

# Jobs that must not run on dev even when its Automations list says on: they
# DRAIN production's shared mailboxes (a message read on dev is a message
# production never files) or write people's Microsoft accounts.
FORCED_OFF = frozenset({"task_inbound", "ticket_inbound", "m365_pushback",
                        "department_teams"})

_READ_METHODS = {"GET", "HEAD", "OPTIONS"}
_EMAIL = re.compile(r"[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")

# Sign-in exchanges: a token is not a send.
_TOKEN_HOSTS = {"login.microsoftonline.com", "oauth2.googleapis.com", "accounts.google.com",
                "www.googleapis.com", "openidconnect.googleapis.com"}
# Read-only questions that happen to be POSTs.
_READ_POST_HOSTS = {"overpass-api.de"}
# Web Push services (pywebpush): only inside a send `push` already checked.
_PUSH_HOST = re.compile(r"(^|\.)(fcm\.googleapis\.com|push\.apple\.com|notify\.windows\.com|"
                        r"push\.services\.mozilla\.com|android\.googleapis\.com)$")


# ── When ─────────────────────────────────────────────────────────────────────

def _site() -> str:
    return os.getenv("WEBSITE_SITE_NAME", "").strip().lower()


def is_production() -> bool:
    """The production API: Azure names the site and the name has no "dev"."""
    s = _site()
    return bool(s) and "dev" not in s


def dev_site() -> bool:
    """The Azure dev API (its site name has "dev" in it)."""
    s = _site()
    return bool(s) and "dev" in s


COPIED_KEY = "dev.copied_at"   # written by the weekly copy (step 4)


def here() -> dict:
    """What GET /version tells the browser. Production says nothing more; dev
    says so, with the day of the last copy from production."""
    if not dev_site():
        return {"dev": False}
    copied = ""
    try:
        import database
        import models
        db = database.SessionLocal()
        try:
            row = db.get(models.NexusSetting, COPIED_KEY)
            copied = (row.value if row else "") or ""
        finally:
            db.close()
    except Exception:
        pass
    return {"dev": True, "copiedAt": copied}


def active() -> bool:
    if is_production():
        return False
    if _site():                       # the Azure dev API: always, whatever the setting
        return True
    choice = os.getenv("NEXUS_DEV_GUARD", "").strip().lower()
    if choice in ("on", "1", "true", "yes"):
        return True
    if choice in ("off", "0", "false", "no"):
        return False
    url = os.getenv("DATABASE_URL", "").strip().lower()
    return url.startswith("postgres")   # a laptop on a shared database


def forced_off(job_key: str) -> bool:
    """Read by job_switch.off: these jobs never run while the guard is on."""
    return job_key in FORCED_OFF and active()


# ── Who ──────────────────────────────────────────────────────────────────────

_lock = threading.Lock()
_cache: dict = {"at": None, "testers": frozenset()}


def _parse(value) -> list[str]:
    try:
        raw = json.loads(value) if isinstance(value, str) and value else []
    except (TypeError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for e in raw:
        e = str(e or "").strip().lower()
        if e and "@" in e and e not in out:
            out.append(e)
    return out


def _from_env() -> set[str]:
    return {e.strip().lower() for e in os.getenv("NEXUS_DEV_TESTERS", "").split(",") if "@" in e}


def _read_testers() -> frozenset:
    import database
    import models
    db = database.SessionLocal()
    try:
        row = db.get(models.NexusSetting, TESTERS_KEY)
        return frozenset(_parse(row.value if row is not None else ""))
    finally:
        db.close()


def testers() -> frozenset:
    """The Dev Testers. Never raises: a database that cannot answer = only the
    addresses in NEXUS_DEV_TESTERS (fewer people reached, never more)."""
    now = time.monotonic()
    with _lock:
        at = _cache["at"]
        if at is None or now - at >= CACHE_SEC:
            try:
                _cache["testers"] = _read_testers()
            except Exception:
                _cache["testers"] = frozenset()
            _cache["at"] = now
        stored = _cache["testers"]
    return frozenset(stored | _from_env())


def invalidate() -> None:
    with _lock:
        _cache["at"] = None
        _cache["testers"] = frozenset()
    _members.clear()


def may_reach(email: str) -> bool:
    """True when a send to this address may go out: anywhere the guard is off,
    and only to a Dev Tester where it is on."""
    if not active():
        return True
    return (email or "").strip().lower() in testers()


# ── The Would Have Sent list ─────────────────────────────────────────────────

_log_q: "queue.Queue[dict]" = queue.Queue(maxsize=2000)
_writer_started = False


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def record(kind: str, target: str, people=(), summary: str = "", method: str = "") -> None:
    """Note one skipped or refused send. Never raises and never blocks: the
    row is written by a thread of its own."""
    row = {"id": f"dg_{uuid.uuid4().hex}", "at": _now_iso(), "kind": kind[:20],
           "method": (method or "")[:10], "target": (target or "")[:300],
           "people": ", ".join(sorted({p for p in people if p}))[:1000],
           "summary": (summary or "")[:300]}
    print(f"[dev-guard] {kind} {method} {target} {row['people']}".rstrip())
    try:
        _log_q.put_nowait(row)
    except queue.Full:
        pass
    _start_writer()


def _start_writer() -> None:
    global _writer_started
    with _lock:
        if _writer_started:
            return
        _writer_started = True
    threading.Thread(target=_write_loop, name="dev-guard-log", daemon=True).start()


def _write_loop() -> None:
    while True:
        rows = [_log_q.get()]
        while len(rows) < 100:
            try:
                rows.append(_log_q.get_nowait())
            except queue.Empty:
                break
        try:
            import database
            import models
            db = database.SessionLocal()
            try:
                for r in rows:
                    db.add(models.DevGuardSkip(**r))
                db.commit()
            finally:
                db.close()
        except Exception as e:   # a missing table on a laptop, a dead database
            print(f"[dev-guard] could not keep {len(rows)} skip rows: {e}")


# ── The rule ─────────────────────────────────────────────────────────────────

class Verdict:
    """allow | skip (answer as sent) | refuse (answer 403) | rewrite (send `body`)."""
    __slots__ = ("action", "kind", "people", "summary", "body", "fake")

    def __init__(self, action, kind="", people=(), summary="", body=None, fake=None):
        self.action, self.kind, self.people, self.summary = action, kind, tuple(people), summary
        self.body, self.fake = body, fake


ALLOW = Verdict("allow")
_push_ok: contextvars.ContextVar[bool] = contextvars.ContextVar("dev_guard_push_ok", default=False)


class allow_push:
    """`with dev_guard.allow_push():` around ONE Web Push send that `may_reach`
    already let through."""
    def __enter__(self):
        self._tok = _push_ok.set(True)

    def __exit__(self, *exc):
        _push_ok.reset(self._tok)


def _json(body: bytes):
    try:
        return json.loads(body.decode("utf-8")) if body else None
    except (ValueError, UnicodeDecodeError):
        return None


def _emails_in(body: bytes) -> set[str]:
    try:
        text = body.decode("utf-8", "ignore")
    except Exception:
        return set()
    return {m.lower() for m in _EMAIL.findall(text)}


def _token_user(headers) -> str:
    """Who /me is, from the bearer token's own claims (not verified - it only
    narrows who may be reached, it never grants anything)."""
    auth = (headers.get("authorization") or headers.get("Authorization") or "")
    if not auth.lower().startswith("bearer "):
        return ""
    try:
        part = auth.split()[1].split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    except Exception:
        return ""
    return str(claims.get("upn") or claims.get("preferred_username") or claims.get("unique_name") or "").lower()


# Graph members of a chat or a team, cached (a GET through the same client).
_members: dict = {}


def _graph_members(kind: str, ident: str, headers) -> set[str] | None:
    key = (kind, ident)
    hit = _members.get(key)
    if hit and time.monotonic() - hit[0] < MEMBERS_CACHE_SEC:
        return hit[1]
    import httpx
    url = f"https://graph.microsoft.com/v1.0/{kind}/{ident}/members?$top=999"
    auth = headers.get("authorization") or headers.get("Authorization") or ""
    try:
        r = httpx.get(url, headers={"Authorization": auth}, timeout=10)
        if not r.is_success:
            return None
        found = set()
        for m in (r.json() or {}).get("value", []):
            e = (m.get("email") or "").strip().lower()
            if not e:
                return None          # a member with no address: cannot tell, so no
            found.add(e)
    except Exception:
        return None
    _members[key] = (time.monotonic(), found)
    return found


_MAIL_SEND = re.compile(r"^/(?:v1\.0|beta)/(?:users/([^/]+)|me)/sendMail$", re.I)
_MAIL_DRAFT = re.compile(r"^/(?:v1\.0|beta)/(?:users/([^/]+)|me)/messages$", re.I)
_MAIL_SEND_ID = re.compile(r"^/(?:v1\.0|beta)/(?:users/[^/]+|me)/messages/([^/]+)/send$", re.I)
_MAIL_REPLY = re.compile(r"/messages/[^/]+/(reply|replyAll|forward|createReply|createReplyAll|createForward)$", re.I)
_CHAT = re.compile(r"^/(?:v1\.0|beta)/chats/([^/]+)/", re.I)
_CHAT_NEW = re.compile(r"^/(?:v1\.0|beta)/chats/?$", re.I)
_TEAM = re.compile(r"^/(?:v1\.0|beta)/teams/([^/]+)/channels/", re.I)
_USER = re.compile(r"^/(?:v1\.0|beta)/(?:users/([^/]+)|me)/", re.I)
_SKIPPED_ID = "dev-skipped-"


def _strip(rcpts, allowed) -> tuple[list, list]:
    """The recipients who are testers, and the addresses taken off."""
    keep, gone = [], []
    for r in rcpts or []:
        addr = (((r or {}).get("emailAddress") or {}).get("address") or "").strip().lower()
        if addr and addr in allowed:
            keep.append(r)
        else:
            gone.append(addr)
    return keep, [g for g in gone if g]


def _mail(message: dict, allowed) -> tuple[dict | None, list]:
    """The message with only testers left on it, or None when nobody is."""
    gone_all: list = []
    out = dict(message)
    for field in ("toRecipients", "ccRecipients", "bccRecipients"):
        if field in out:
            keep, gone = _strip(out[field], allowed)
            out[field] = keep
            gone_all += gone
    if not out.get("toRecipients") and not out.get("ccRecipients") and not out.get("bccRecipients"):
        return None, gone_all
    return out, gone_all


def _graph(method: str, path: str, body: bytes, headers) -> Verdict:
    allowed = testers()
    if path.rstrip("/").endswith("/search/query"):
        return ALLOW
    m = _MAIL_SEND_ID.match(path)
    if m:
        if m.group(1).startswith(_SKIPPED_ID):
            return Verdict("skip", "email", fake={})
        return ALLOW                      # its draft was made through this rule
    for rx, wrapped in ((_MAIL_SEND, True), (_MAIL_DRAFT, False)):
        if rx.match(path) and method == "POST":
            data = _json(body) or {}
            message = data.get("message") if wrapped else data
            if not isinstance(message, dict):
                return Verdict("refuse", "email", summary="Unreadable email")
            subject = str(message.get("subject") or "")
            kept, gone = _mail(message, allowed)
            if kept is None:
                return Verdict("skip", "email", gone, subject,
                               fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}", "conversationId": "",
                                     "internetMessageId": ""})
            if not gone:
                return ALLOW
            new = dict(data, message=kept) if wrapped else kept
            return Verdict("rewrite", "email", gone, subject, body=json.dumps(new).encode())
    m = _MAIL_REPLY.search(path)
    if m:
        # A reply goes to whoever wrote the thread - unknown here - so it is
        # skipped; a forward goes out only when everyone it names is a tester.
        data = _json(body) or {}
        msg = data.get("message") if isinstance(data.get("message"), dict) else {}
        named = [(((r or {}).get("emailAddress") or {}).get("address") or "").strip().lower()
                 for r in list(msg.get("toRecipients") or []) + list(data.get("toRecipients") or [])]
        if m.group(1).lower() in ("forward", "createforward") and named and all(a in allowed for a in named):
            return ALLOW
        return Verdict("skip", "email", [a for a in named if a not in allowed], "A reply or forward",
                       fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}"})
    m = _CHAT.match(path)
    if m:
        members = _graph_members("chats", m.group(1), headers)
        if members is not None and members and members <= allowed:
            return ALLOW
        return Verdict("skip", "teams", sorted((members or set()) - allowed),
                       f"Teams chat {m.group(1)[:40]}", fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}"})
    m = _TEAM.match(path)
    if m:
        members = _graph_members("teams", m.group(1), headers)
        if members is not None and members and members <= allowed:
            return ALLOW
        return Verdict("skip", "teams", sorted((members or set()) - allowed),
                       f"Teams channel in team {m.group(1)[:40]}",
                       fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}"})
    if _CHAT_NEW.match(path) and method == "POST":
        upns = [u.lower() for u in re.findall(r"users\('([^']+)'\)", body.decode("utf-8", "ignore"))]
        if upns and all(u in allowed for u in upns):
            return ALLOW
        return Verdict("skip", "teams", [u for u in upns if u not in allowed], "A new Teams chat",
                       fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}"})
    m = _USER.match(path)
    if m:
        who = unquote(m.group(1) or "").lower() or _token_user(headers)
        others = _emails_in(body) - allowed
        kind = "calendar" if "/events" in path.lower() or "/calendar" in path.lower() else "microsoft"
        if who in allowed and not others:
            return ALLOW
        people = sorted(others | ({who} if who and who not in allowed else set()))
        if kind == "calendar":
            return Verdict("skip", kind, people, "A calendar event",
                           fake={"id": f"{_SKIPPED_ID}{uuid.uuid4().hex}"})
        return Verdict("refuse", kind, people, f"{method} {path[:120]}")
    return Verdict("refuse", "microsoft", sorted(_emails_in(body) - allowed), f"{method} {path[:120]}")


_INTACCT_WRITE = re.compile(r"<\s*(create|update|delete|create_\w+|update_\w+|delete_\w+|reverse\w*|apply\w*)\b", re.I)
_GITHUB_MUTATION = re.compile(r'"query"\s*:\s*"\s*mutation\b', re.I)


def _own_supabase(host: str) -> bool:
    url = os.getenv("SUPABASE_URL", "")
    return bool(url) and (urlsplit(url).hostname or "").lower() == host


def _own_accounting(host: str) -> bool:
    url = os.getenv("ACCOUNTING_BASE_URL", "")
    return bool(url) and (urlsplit(url).hostname or "").lower() == host


def _extra_hosts() -> set[str]:
    return {h.strip().lower() for h in os.getenv("NEXUS_DEV_GUARD_ALLOW_HOSTS", "").split(",") if h.strip()}


def decide(method: str, url: str, body: bytes = b"", headers=None) -> Verdict:
    """The one rule. Pure apart from the tester list and a cached members
    read; tests call it directly."""
    method = (method or "GET").upper()
    headers = headers or {}
    if method in _READ_METHODS:
        return ALLOW
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    path = parts.path or "/"
    if host in ("localhost", "127.0.0.1", "::1", "testserver") or host in _extra_hosts():
        return ALLOW
    if host in _TOKEN_HOSTS or host in _READ_POST_HOSTS:
        if host == "www.googleapis.com" and "/token" not in path and "/oauth2" not in path:
            return Verdict("refuse", "google", summary=f"{method} {host}{path[:120]}")
        return ALLOW
    if _own_supabase(host) or _own_accounting(host):
        # Dev's own database storage, and the accounting app the dev API is
        # set up with (its own guard decides what it sends on).
        return ALLOW
    if host == "graph.microsoft.com":
        return _graph(method, path, body, headers)
    if _PUSH_HOST.search(host):
        if _push_ok.get():
            return ALLOW
        return Verdict("skip", "push", summary="A phone push outside the push sender", fake={})
    if host.endswith("intacct.com"):
        if _INTACCT_WRITE.search(body.decode("utf-8", "ignore")):
            return Verdict("refuse", "intacct", summary="An Intacct write")
        return ALLOW
    if host == "api.cubbystorage.com" or host.endswith(".cubbystorage.com"):
        if method == "POST" and path.rstrip("/").endswith("/search"):
            return ALLOW
        return Verdict("refuse", "cubby", summary=f"{method} {path[:120]}")
    if host.endswith("egnyte.com"):
        if method == "POST" and ("/search" in path or "/oauth" in path or "/puboauth" in path):
            return ALLOW
        return Verdict("refuse", "egnyte", summary=f"{method} {path[:120]}")
    if host == "api.github.com":
        if method == "POST" and path.rstrip("/") == "/graphql" and not _GITHUB_MUTATION.search(body.decode("utf-8", "ignore")):
            return ALLOW
        return Verdict("refuse", "github", summary=f"{method} {path[:120]}")
    if host == "googleads.googleapis.com":
        if path.endswith(":search") or path.endswith(":searchStream") or path.endswith(":listAccessibleCustomers"):
            return ALLOW
        return Verdict("refuse", "google", summary=f"{method} {path[:120]}")
    if host.endswith("googleapis.com"):
        if path.endswith(":reportInsights") or path.endswith(":fetchMultiDailyMetricsTimeSeries"):
            return ALLOW
        return Verdict("refuse", "google", summary=f"{method} {host}{path[:120]}")
    if host == "api.anthropic.com":
        # The AI switch decides; a Build Mode trigger is the developer's own.
        return ALLOW
    if host == "api.sent.dm":
        return Verdict("skip", "sms", sorted(_emails_in(body)), "A text message", fake={"id": f"{_SKIPPED_ID}sms"})
    return Verdict("refuse", "other", sorted(_emails_in(body) - testers()), f"{method} {host}{path[:120]}")


# ── Installed at the clients ─────────────────────────────────────────────────

_REFUSED = {"error": "Refused on dev - the dev API does not write to outside systems (dev_guard.py)."}
_installed = False


def _note(v: Verdict, method: str, url: str) -> None:
    parts = urlsplit(url)
    record(v.kind or "other", f"{parts.hostname or ''}{parts.path or ''}", v.people, v.summary, method)


def _httpx_verdict(request) -> Verdict:
    try:
        body = request.content if hasattr(request, "content") else b""
    except Exception:
        body = b""    # a streamed upload: no body to read - judged by its address
    return decide(request.method, str(request.url), body or b"", request.headers)


def _httpx_answer(v: Verdict, request):
    import httpx
    if v.action == "skip":
        return httpx.Response(202, json=v.fake or {}, request=request)
    return httpx.Response(403, json=_REFUSED, request=request)


def _httpx_rewritten(request, v: Verdict):
    import httpx
    headers = {k: val for k, val in request.headers.items() if k.lower() != "content-length"}
    return httpx.Request(request.method, request.url, headers=headers, content=v.body,
                         extensions=request.extensions)


def install() -> bool:
    """Put the rule in front of httpx and requests when the guard is on.
    Returns whether it was installed. Safe to call twice."""
    global _installed
    if _installed or not active():
        return _installed
    import httpx

    orig_send = httpx.Client.send
    orig_asend = httpx.AsyncClient.send

    def send(self, request, *a, **kw):
        v = _httpx_verdict(request)
        if v.action == "allow":
            return orig_send(self, request, *a, **kw)
        _note(v, request.method, str(request.url))
        if v.action == "rewrite":
            return orig_send(self, _httpx_rewritten(request, v), *a, **kw)
        return _httpx_answer(v, request)

    async def asend(self, request, *a, **kw):
        import asyncio
        if request.method.upper() in _READ_METHODS:
            return await orig_asend(self, request, *a, **kw)
        v = await asyncio.to_thread(_httpx_verdict, request)   # may read the database or Graph
        if v.action == "allow":
            return await orig_asend(self, request, *a, **kw)
        await asyncio.to_thread(_note, v, request.method, str(request.url))
        if v.action == "rewrite":
            return await orig_asend(self, _httpx_rewritten(request, v), *a, **kw)
        return _httpx_answer(v, request)

    httpx.Client.send = send
    httpx.AsyncClient.send = asend

    try:
        import requests
        orig_rsend = requests.Session.send

        def rsend(self, request, **kw):
            body = request.body or b""
            if isinstance(body, str):
                body = body.encode("utf-8", "ignore")
            elif not isinstance(body, (bytes, bytearray)):
                body = b""
            v = decide(request.method, request.url, bytes(body), request.headers)
            if v.action == "allow":
                return orig_rsend(self, request, **kw)
            _note(v, request.method, request.url)
            r = requests.Response()
            r.request, r.url = request, request.url
            if v.action == "skip":
                r.status_code, r._content = 202, json.dumps(v.fake or {}).encode()
            else:    # a rewrite is httpx-only: refuse it here rather than send it whole
                r.status_code, r._content = 403, json.dumps(_REFUSED).encode()
            r.headers["Content-Type"] = "application/json"
            return r

        requests.Session.send = rsend
    except ImportError:
        pass

    _installed = True
    print("[dev-guard] on: outbound sends reach Dev Testers only, outside writes are refused")
    return True
