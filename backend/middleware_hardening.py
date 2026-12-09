"""Edge hardening for the API (Aug 1, 2026): HTTP revalidation, auth-failure
throttling, and a security event trail.

ETagMiddleware - transfer-layer caching for every JSON GET. The server hashes
the response body and replies 304 (no body) when the browser's copy is
current. The endpoint still runs (this saves wire transfer, not compute - the
compute side is cache.py's job), but a 300 KB item list that hasn't changed
becomes a ~200-byte round trip, and the browser's HTTP cache serves the body.
No client changes needed: fetch() speaks conditional requests natively.

AuthFailureThrottle - counts 401s per client IP. Ordinary users produce almost
none (one at most when a token expires mid-flight, and api.js silently
retries), so a stream of them is credential probing. The whole office can sit
behind one NAT IP, which is why only FAILURES count and the threshold is
generous - a tripped throttle blocks that IP briefly and writes a security
event, converting silent brute force into a visible, rate-limited one.

security_log - security-relevant moments (throttle trips, lockouts) go to the
audit_logs table AND stdout, so they survive log rotation and show up in the
in-app Activity Log where someone will actually see them.

All state is in-process per gunicorn worker (no Redis in this stack) - an
attacker rotating across all 8 workers gets 8x the thresholds, which still
collapses abuse by orders of magnitude. See cache.py for the same tradeoff.
"""
import asyncio
import collections
import hashlib
import json
import os
import threading
import time
from datetime import datetime, timezone

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response

from client_ip import client_ip as _shared_client_ip, rate_key as _rate_key


def security_log(action: str, detail: str, ip: str = "", email: str = "") -> None:
    """Best-effort: a security event must never break the request it rode in on."""
    print(f"[security] {action}: {detail} ip={ip} user={email}")
    try:
        from database import SessionLocal
        from models import AuditLog
        db = SessionLocal()
        try:
            db.add(AuditLog(
                timestamp=datetime.now(timezone.utc).isoformat(),
                user_email=email or "anonymous",
                action=f"security_{action}",
                resource_type="security",
                details=json.dumps({"detail": detail}),
                ip_address=ip,
            ))
            db.commit()
        finally:
            db.close()
    except Exception as e:              # noqa: BLE001
        print(f"[security] audit write skipped: {e}")


def _evict(table, cap: int, stale) -> None:
    """Trim a least-recently-touched-first table: drop entries from the old end
    while they are stale or the table is over cap. The old end is where the
    expired entries sit, so they go first and a caller still being counted
    keeps its count - clearing the whole table (what this replaces) reset
    every attacker at once. A few entries per call, never a scan."""
    for _ in range(4):
        if not table:
            return
        key = next(iter(table))
        if len(table) <= cap and not stale(table[key]):
            return
        del table[key]


# Routes whose path IS the credential (a signed or random link, no login). ONE
# list: the rate limiter's trip log names the prefix only, and audit.py writes
# the path with the token segment replaced (security review, 12/09/2026: link
# tokens were landing in audit_logs.details.path and resource_id).
TOKEN_PATH_PREFIXES = ("/timeclock/ical/", "/task-changelog-feed/", "/unit-map/", "/documents/word-file/",
                       "/construction-outside/", "/vault-share/", "/esign/public/", "/hr/intake/public/",
                       "/mail-actions/", "/briefing-actions/")
# Fixed words that sit where a token would (a static page, a sub-route) - kept.
_TOKEN_PATH_WORDS = {"copy-code", "t", "u", "card", "page", "sitemap.xml"}
_LONG_SEGMENT = 20


def redact_token_path(path: str) -> str:
    """The path with any link token in it replaced by <token>: the first
    segment after a token prefix (unless it is one of the route's fixed words)
    and any longer segment after it (/unit-map/t/<token>, a file name)."""
    path = path or ""
    for pre in TOKEN_PATH_PREFIXES:
        if path.startswith(pre):
            segs = path[len(pre):].split("/")
            out = []
            for i, seg in enumerate(segs):
                if seg and ((i == 0 and seg not in _TOKEN_PATH_WORDS) or len(seg) >= _LONG_SEGMENT):
                    out.append("<token>")
                else:
                    out.append(seg)
            return pre + "/".join(out)
    return path


# Answers that must never sit in the browser's disk cache: logins, personal
# financial statements, HR records, shared logins, outside sign-in codes, public
# signing links and the sign-in routes. A response under these is `no-store`
# whatever the route said, and never gets an ETag (security review, 12/09/2026).
NO_STORE_SEGMENTS = {"credvault", "pfs", "pfs-access", "hr", "myhr", "vault-share", "external-auth", "auth"}
NO_STORE_PREFIXES = ("/esign/public/", "/hr-", "/auth/")


def no_store_path(path: str) -> bool:
    path = path or ""
    first = path.split("/")[1] if path.count("/") >= 1 else ""
    return first in NO_STORE_SEGMENTS or path.startswith(NO_STORE_PREFIXES)


def _client_ip(request) -> str:
    # The LAST trusted hop, or CF-Connecting-IP when that hop is Cloudflare -
    # never the first X-Forwarded-For entry, which the caller writes. Shared
    # with audit.py so the limiter and the audit trail name the same address.
    return _shared_client_ip(request)


class ETagMiddleware(BaseHTTPMiddleware):
    _MAX_BODY = 4 * 1024 * 1024        # don't buffer file downloads

    async def dispatch(self, request, call_next):
        response = await call_next(request)
        if no_store_path(request.url.path):
            # Vault, PFS, HR, sign-in: never stored, never revalidated. A
            # route's own no-store (with its extras) stays as it wrote it.
            if "no-store" not in response.headers.get("cache-control", "").lower():
                response.headers["cache-control"] = "no-store"
            if "etag" in response.headers:
                del response.headers["etag"]
            return response
        if "no-store" in response.headers.get("cache-control", "").lower():
            return response               # the route said never store it - keep that
        if (request.method != "GET"
                or response.status_code != 200
                or "etag" in response.headers
                or not response.headers.get("content-type", "").startswith("application/json")):
            return response
        # Materialize the streamed body to hash it (JSON payloads are already
        # fully in memory upstream; the size cap keeps blobs out).
        body = b""
        async for chunk in response.body_iterator:
            body += chunk
            if len(body) > self._MAX_BODY:
                async def _rest(head=body, it=response.body_iterator):
                    yield head
                    async for c in it:
                        yield c
                response.body_iterator = _rest()
                return response
        etag = f'W/"{hashlib.sha256(body).hexdigest()[:32]}"'
        headers = dict(response.headers)
        headers.pop("content-length", None)
        headers["etag"] = etag
        # no-cache = store but REVALIDATE every use; the 304 is what makes the
        # stored copy usable. private keeps corporate proxies out of it.
        headers["cache-control"] = "private, no-cache"
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return Response(content=body, status_code=200, headers=headers,
                        media_type=response.media_type)


class AuthFailureThrottle(BaseHTTPMiddleware):
    WINDOW_SEC = 300
    MAX_FAILURES = 150                 # per IP per window - generous headroom for a shared office NAT
    BLOCK_SEC = 120
    MAX_IPS = 10000                    # bound memory under spoofed floods

    def __init__(self, app):
        super().__init__(app)
        self._lock = threading.Lock()
        self._failures = collections.OrderedDict()   # ip -> [timestamps], least recently failed first
        self._blocked: dict = {}       # ip -> unblock_at

    async def dispatch(self, request, call_next):
        ip = _rate_key(_client_ip(request))      # an IPv6 line counts as its /64
        now = time.time()
        with self._lock:
            unblock = self._blocked.get(ip, 0)
            if unblock > now:
                blocked = True
            else:
                blocked = False
                self._blocked.pop(ip, None)
        if blocked:
            return Response(content=json.dumps({"detail": "Too many failed requests - try again shortly."}),
                            status_code=429, media_type="application/json")
        response = await call_next(request)
        # Only ANONYMOUS 401s count. A request carrying a Bearer token is a real
        # user whose token merely expired (api.js refreshes and retries silently)
        # - never brute force. This makes it impossible for a signed-in user to
        # be throttled by a neighbor's failures on a shared office IP. The
        # backstop still catches the thing it's for: floods of credential-less
        # requests hammering the API.
        had_bearer = request.headers.get("authorization", "").startswith("Bearer ")
        if response.status_code == 401 and not had_bearer:
            with self._lock:
                hits = [t for t in self._failures.get(ip, []) if now - t < self.WINDOW_SEC]
                hits.append(now)
                self._failures[ip] = hits
                self._failures.move_to_end(ip)
                _evict(self._failures, self.MAX_IPS, lambda h: now - h[-1] >= self.WINDOW_SEC)
                tripped = len(hits) > self.MAX_FAILURES and ip not in self._blocked
                if tripped:
                    self._blocked[ip] = now + self.BLOCK_SEC
            if tripped:
                # security_log writes to the database - off the event loop.
                await asyncio.to_thread(
                    security_log, "auth_throttle_tripped",
                    f"{len(hits)} auth failures in {self.WINDOW_SEC}s - blocked {self.BLOCK_SEC}s",
                    ip=ip)
        return response


class RequestRateLimit(BaseHTTPMiddleware):
    """Per-caller request budget (Sep 22, 2026 - "no rate limiting" had been on
    the security-debt list since June).

    Budgets, all per rolling minute:
      * a signed-in caller (BFF session cookie or Bearer token) - AUTHED_PER_MIN,
        keyed on a hash of that credential, so one person's runaway tab can never
        throttle a colleague on the same office NAT. Only a credential that
        auth.get_current_user has already resolved to a person on this worker
        counts (12/09/2026); an unverified one is on the IP's anonymous budget;
      * an anonymous caller - ANON_PER_MIN per IP;
      * anyone on a credential-taking route (login, external codes, e-sign
        public links, the boot beacon) - SENSITIVE_PER_MIN per IP, which is
        what turns guessing into a slow, logged affair. ALWAYS per IP: these
        routes take their credential in the request itself, so an Authorization
        header or session cookie there proves nothing and must not buy the
        signed-in budget (a junk "Bearer x" used to, with a fresh bucket per
        header value);
      * anyone on a credential-taking route whose real callers share an address
        (Outlook's action servers, GitHub's webhook senders, a whole office
        opening the same briefing email) - SHARED_SOURCE_PER_MIN per IP, the
        anonymous number, and likewise never lifted by a header;
      * everyone - IP_CEILING per IP as a backstop, so rotating fake tokens does
        not buy unlimited budget.

    Sliding window in process memory: gunicorn runs several workers, so the real
    ceiling is a few multiples of these numbers - they are a flood backstop,
    not a fair-use meter. Exactly /health and /version are exempt (probes; the
    deep /health/* readouts ask the database and are counted), OPTIONS is
    exempt (preflights carry no credential). NEXUS_RATE_LIMIT=off disables it.
    A trip logs once per caller per five minutes as security_rate_limited."""
    WINDOW = 60
    AUTHED_PER_MIN = int(os.getenv("NEXUS_RL_AUTHED", "900"))
    ANON_PER_MIN = int(os.getenv("NEXUS_RL_ANON", "120"))
    SENSITIVE_PER_MIN = int(os.getenv("NEXUS_RL_SENSITIVE", "30"))
    IP_CEILING = int(os.getenv("NEXUS_RL_IP", "3000"))
    SENSITIVE_PREFIXES = ("/auth/login", "/auth/callback", "/external-auth/", "/esign/public/",
                          "/client-errors/boot", "/stepup/", "/pfs-access/",
                          "/marketing/gbp/oauth/callback", "/marketing/ads/oauth/callback",
                          "/qa/ci-results", "/qa/e2e-specs",
                          "/timeclock/agent/self-enroll", "/timeclock/agent/release",
                          "/hr/intake/public/",
                          "/timeclock/ical/",   # the calendar subscribe feed: a signed link, no login (Shifts Phase 3a)
                          "/credvault/personal/lock/",   # the Personal Vault password: guessed online (Oct 29 2026)
                          "/credvault/head-code/",   # a department head code: guessed online (11/13/2026)
                          "/vault-share/",   # a login shared outside Nexus: a link + code, no login (11/13/2026)
                          "/task-changelog-feed/",   # What's New RSS: a signed link, no login (Oct 16 2026)
                          "/unit-map/",   # customer unit map: a signed link, no login (Oct 20 2026)
                          "/documents/word-file/",   # Open in Word: a signed 15-minute link, no login (11/05/2026)
                          "/dev-notes/tokens",   # Build Mode: mints Build Tokens (credential-minting, Oct 24 2026)
                          "/nexus-mcp/tokens",   # Nexus MCP: mints tokens (11/30/2026)
                          "/dev-notes/cloud",   # Build Mode: takes a Claude Code trigger token (11/12/2026)
                          "/careers/apply/",   # public job application: personal data + a resume, no login (Oct 27 2026)
                          "/construction-outside/",   # Construction outside links: one RFI or one sub's punch list, no login (11/11/2026)
                          "/auth/preview-")   # Build Mode hosted previews: the sign-in handoff and its claim (11/13/2026)
    # Routes whose path IS the credential: the trip log names the prefix,
    # never the token (the security log is durable). The module's one list.
    TOKEN_PATH_PREFIXES = TOKEN_PATH_PREFIXES
    SHARED_SOURCE_PER_MIN = int(os.getenv("NEXUS_RL_SHARED", "120"))
    SHARED_SOURCE_PREFIXES = ("/mail-actions/", "/briefing-actions/", "/webhooks/github",
                              "/webhooks/teams/")   # Graph change notifications (kudos on Teams, 11/12/2026)
    # The shallow probes only, matched EXACTLY (12/09/2026): a prefix match
    # also waved /health/ready and /health/leader past the per-IP ceiling, and
    # those two ask the database.
    EXEMPT_PATHS = frozenset({"/health", "/version"})
    # Public bodies with a cap (anonymous callers, or a credential in the
    # path). Refused on the Content-Length header before a byte is read, AND
    # counted as the body streams in (a chunked upload carries no length and
    # used to pass the header check), so the cap holds either way.
    BODY_CAPS_BYTES = (("/careers/apply/", 11 * 1024 * 1024),
                       # an outside answer (at most 3 files of 20 MB) or one Done photo
                       ("/construction-outside/", 61 * 1024 * 1024),
                       # a signer's page: one returned paper / upload (15 MB,
                       # services/sign_uploads.MAX_BYTES) or drawn signatures
                       ("/esign/public/", 16 * 1024 * 1024),
                       # a candidate's details form: typed answers only
                       ("/hr/intake/public/", 1024 * 1024),
                       # the boot-failure beacon: a few short strings
                       ("/client-errors/boot", 16 * 1024),
                       # GitHub's pushes are well under this (it caps at 25 MB)
                       ("/webhooks/github", 5 * 1024 * 1024))
    BODY_CAPS = tuple(p for p, _ in BODY_CAPS_BYTES)
    BODY_METHODS = ("POST", "PUT", "PATCH")
    # A bearer / session value is counted on the signed-in budget only once a
    # request carrying it has been resolved by auth.get_current_user (the
    # audit context's actor - a verified identity). Until then it shares the
    # per-IP anonymous budget, so a made-up Authorization header no longer buys
    # a fresh 900/min bucket per value (12/09/2026).
    VERIFIED_TTL = 2 * 3600
    MAX_VERIFIED = 20000
    ENABLED = os.getenv("NEXUS_RATE_LIMIT", "on").strip().lower() not in ("off", "0", "false", "no")
    MAX_KEYS = 20000                 # bound memory under spoofed floods
    MAX_LOGGED = 5000

    @classmethod
    def _log_path(cls, path: str) -> str:
        """What the trip log says: the path, but a token-bearing route is
        named by its prefix only (Shifts Phase 3a review, Oct 15)."""
        for pre in cls.TOKEN_PATH_PREFIXES:
            if path.startswith(pre):
                return pre + "<token>"
        return path[:80]

    def __init__(self, app):
        super().__init__(app)
        self._lock = threading.Lock()
        # Both least recently touched first, which is the order _evict trims in.
        self._hits = collections.OrderedDict()       # key -> deque[timestamp]
        self._logged = collections.OrderedDict()     # key -> last security_log timestamp
        self._verified = collections.OrderedDict()   # credential key -> when auth last resolved it

    @staticmethod
    def _credential(request):
        """The caller's credential key ('' = none): a hash of the bearer, else
        of the session cookie. Never the value itself."""
        auth = request.headers.get("authorization", "")
        if auth:
            return "a:" + hashlib.sha1(auth.encode()).hexdigest()[:20]
        sid = request.cookies.get("nx_session", "")
        if sid:
            return "s:" + hashlib.sha1(sid.encode()).hexdigest()[:20]
        return ""

    def _identity(self, request, ip: str, now: float = None):
        """(bucket key, signed-in?). Signed in only for a credential auth has
        already verified on this worker; anything else is the IP's."""
        cred = self._credential(request)
        if cred:
            now = time.time() if now is None else now
            with self._lock:
                seen = self._verified.get(cred)
            if seen is not None and now - seen < self.VERIFIED_TTL:
                return cred, True
        return "ip:" + ip, False

    def _note_verified(self, request) -> None:
        """After the route ran: did auth resolve a real person for this
        request? Then its credential has earned the signed-in budget."""
        cred = self._credential(request)
        if not cred:
            return
        try:
            import audit_capture
            ctx = audit_capture.current()
        except Exception:   # noqa: BLE001
            ctx = None
        if ctx is None or not ctx.actor:
            return
        now = time.time()
        with self._lock:
            self._verified[cred] = now
            self._verified.move_to_end(cred)
            _evict(self._verified, self.MAX_VERIFIED, lambda t: now - t >= self.VERIFIED_TTL)

    def _cap_for(self, scope):
        if scope.get("type") != "http" or scope.get("method") not in self.BODY_METHODS:
            return None
        path = scope.get("path", "")
        if not path.startswith(self.BODY_CAPS):
            return None
        return next(n for pre, n in self.BODY_CAPS_BYTES if path.startswith(pre))

    async def __call__(self, scope, receive, send):
        cap = self._cap_for(scope)
        if cap is None:
            return await super().__call__(scope, receive, send)
        state = {"seen": 0, "over": False, "started": False}

        async def counted_receive():
            if state["over"]:
                raise _BodyTooLarge()
            message = await receive()
            if message.get("type") == "http.request":
                state["seen"] += len(message.get("body") or b"")
                if state["seen"] > cap:
                    state["over"] = True
                    raise _BodyTooLarge()
            return message

        async def guarded_send(message):
            if state["over"]:
                return                    # the route's own answer is replaced by the 413 below
            if message.get("type") == "http.response.start":
                state["started"] = True
            await send(message)

        try:
            await super().__call__(scope, counted_receive, guarded_send)
        except _BodyTooLarge:
            state["over"] = True
        except Exception:
            if not state["over"]:
                raise
        if state["over"] and not state["started"]:
            await _too_large()(scope, receive, send)

    def _count(self, key: str, limit: int, now: float) -> bool:
        """Record one hit under key; True when the caller is over its budget."""
        dq = self._hits.get(key)
        if dq is None:
            dq = self._hits[key] = collections.deque()
        self._hits.move_to_end(key)      # a refused hit still marks the caller active
        while dq and now - dq[0] >= self.WINDOW:
            dq.popleft()
        if len(dq) >= limit:
            return True
        dq.append(now)
        return False

    async def dispatch(self, request, call_next):
        path = request.url.path
        if path.startswith(self.BODY_CAPS) and request.method in self.BODY_METHODS:
            # Refused on the header, before a byte of the body is read
            # (release review, Oct 27 2026): the apply form takes one resume.
            # A body with no length is counted as it streams (__call__).
            cap = next(n for pre, n in self.BODY_CAPS_BYTES if path.startswith(pre))
            try:
                size = int(request.headers.get("content-length") or 0)
            except ValueError:
                size = 0
            if size > cap:
                return _too_large()
        if not self.ENABLED or request.method == "OPTIONS":
            return await call_next(request)
        if path in self.EXEMPT_PATHS:
            return await call_next(request)
        ip = _rate_key(_client_ip(request)) or "?"   # an IPv6 line counts as its /64
        check_verified = False
        # Credential-taking routes are keyed on the IP whatever headers came
        # with the request - see the class docstring.
        if path.startswith(self.SENSITIVE_PREFIXES):
            key, limit, who = "sens:" + ip, self.SENSITIVE_PER_MIN, "sensitive route"
        elif path.startswith(self.SHARED_SOURCE_PREFIXES):
            key, limit, who = "shared:" + ip, self.SHARED_SOURCE_PER_MIN, "sensitive route"
        else:
            key, authed = self._identity(request, ip)
            limit = self.AUTHED_PER_MIN if authed else self.ANON_PER_MIN
            who = "signed-in" if authed else "anonymous"
            check_verified = True         # a verified credential keeps its mark fresh
        now = time.time()
        with self._lock:
            over = self._count(key, limit, now) or self._count("ceil:" + ip, self.IP_CEILING, now)
            _evict(self._hits, self.MAX_KEYS, lambda dq: not dq or now - dq[-1] >= self.WINDOW)
            log_it = over and now - self._logged.get(key, 0) > 300
            if log_it:
                self._logged[key] = now
                self._logged.move_to_end(key)
                _evict(self._logged, self.MAX_LOGGED, lambda t: now - t > 300)
        if over:
            if log_it:
                await asyncio.to_thread(
                    security_log, "rate_limited",
                    f"over {limit}/min on {self._log_path(path)} ({who})", ip=ip)
            return Response(content=json.dumps({"detail": "Too many requests - slow down and try again in a moment."}),
                            status_code=429, media_type="application/json",
                            headers={"Retry-After": "10"})
        response = await call_next(request)
        if check_verified and response.status_code != 401:
            self._note_verified(request)
        return response


class _BodyTooLarge(Exception):
    """Raised from the counted receive once a capped body passes its cap."""


def _too_large():
    return Response(content=json.dumps({"detail": "That upload is too large."}),
                    status_code=413, media_type="application/json")


# ── App settings that differ on Azure (12/09/2026) ──────────────────────────

def on_azure(env=None) -> bool:
    env = os.environ if env is None else env
    return bool((env.get("WEBSITE_SITE_NAME") or "").strip())


def api_docs_kwargs(env=None) -> dict:
    """FastAPI's /docs, /redoc and /openapi.json map every route of the API for
    anyone who asks. Off on Azure unless NEXUS_API_DOCS=true is set there on
    purpose; on a laptop they stay."""
    env = os.environ if env is None else env
    wanted = (env.get("NEXUS_API_DOCS") or "").strip().lower() in ("1", "true", "on", "yes")
    if on_azure(env) and not wanted:
        return {"docs_url": None, "redoc_url": None, "openapi_url": None}
    return {}


_LOCAL_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173",
                  "http://localhost:5174",   # Knowledge Base standalone dev workspace
                  "http://127.0.0.1:5174")
_SITE_ORIGINS = ("https://nexus.greensglobal.com", "https://dev.nexus.greensglobal.com")


def cors_origins(env=None) -> list:
    """The origins whose pages may call the API with credentials. A local Vite
    server is a developer's laptop - never an origin a deployed API trusts (any
    page served from localhost on a visitor's machine would be)."""
    return list(_SITE_ORIGINS) if on_azure(env) else [*_LOCAL_ORIGINS, *_SITE_ORIGINS]


def describe_exception(exc) -> str:
    """One log line for an unhandled exception that never carries a value: a
    SQLAlchemy error's own text includes the bound parameters (an email, a
    name, a figure) and its driver's message can quote a row - so for those
    only the driver error's class and the statement are kept."""
    try:
        from sqlalchemy.exc import SQLAlchemyError, StatementError
    except Exception:   # noqa: BLE001
        return f"{type(exc).__name__}: {exc}"
    if isinstance(exc, StatementError):
        orig = type(exc.orig).__name__ if getattr(exc, "orig", None) is not None else type(exc).__name__
        stmt = " ".join(str(exc.statement or "").split())[:500]
        return f"{type(exc).__name__} ({orig}) statement: {stmt}"
    if isinstance(exc, SQLAlchemyError):
        return f"{type(exc).__name__} (database error, details withheld)"
    return f"{type(exc).__name__}: {exc}"


def is_database_error(exc) -> bool:
    try:
        from sqlalchemy.exc import SQLAlchemyError
    except Exception:   # noqa: BLE001
        return False
    return isinstance(exc, SQLAlchemyError) or any(
        type(e).__module__.split(".")[0] in ("psycopg2", "psycopg", "sqlite3", "asyncpg")
        for e in (exc, getattr(exc, "__cause__", None)) if e is not None)


class ProbeCache:
    """The deep health probes' answer, kept a few seconds (12/09/2026) so a
    burst of probes is one database round trip, not one each."""

    def __init__(self, ttl: float = 5.0):
        self.ttl = ttl
        self._lock = threading.Lock()
        self._kept: dict = {}

    def get(self, name: str, compute):
        now = time.monotonic()
        with self._lock:
            hit = self._kept.get(name)
            if hit is not None and now - hit[0] < self.ttl:
                return hit[1]
        value = compute()
        with self._lock:
            self._kept[name] = (time.monotonic(), value)
        return value
