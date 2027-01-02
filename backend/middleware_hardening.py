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


def _client_ip(request) -> str:
    # The LAST trusted hop, or CF-Connecting-IP when that hop is Cloudflare -
    # never the first X-Forwarded-For entry, which the caller writes. Shared
    # with audit.py so the limiter and the audit trail name the same address.
    return _shared_client_ip(request)


class ETagMiddleware(BaseHTTPMiddleware):
    _MAX_BODY = 4 * 1024 * 1024        # don't buffer file downloads

    async def dispatch(self, request, call_next):
        response = await call_next(request)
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


_TOO_LARGE = {"detail": "That upload is too large."}


def _count_body(request, cap: int) -> dict:
    """Count a request body WHILE it is being read and stop it past `cap`
    bytes: the request's own receive is wrapped, and once the count passes
    the cap whatever reads the body downstream (a form parser,
    `request.body()`) is told the client has gone - so the route's own code
    never runs on half an upload. Returns {"hit": bool}, which `_capped`
    turns into the 413. Nothing is buffered here."""
    over = {"hit": False}
    inner = getattr(request, "_receive", None)
    if inner is None:
        return over
    seen = 0

    async def counted():
        nonlocal seen
        if over["hit"]:
            return {"type": "http.disconnect"}
        message = await inner()
        if message.get("type") == "http.request":
            seen += len(message.get("body") or b"")
            if seen > cap:
                over["hit"] = True
                return {"type": "http.disconnect"}
        return message
    request._receive = counted
    return over


def _capped(call_next, over: dict):
    """`call_next`, answering 413 when the body it read went past its cap
    (whatever the route made of an upload that stopped half way)."""
    async def run(request):
        try:
            response = await call_next(request)
        except Exception:
            if over["hit"]:
                return Response(content=json.dumps(_TOO_LARGE), status_code=413, media_type="application/json")
            raise
        if not over["hit"]:
            return response
        async for _ in response.body_iterator:      # let the route's own answer finish before it is replaced
            pass
        return Response(content=json.dumps(_TOO_LARGE), status_code=413, media_type="application/json")
    return run


class RequestRateLimit(BaseHTTPMiddleware):
    """Per-caller request budget (Sep 22, 2026 - "no rate limiting" had been on
    the security-debt list since June).

    Budgets, all per rolling minute:
      * a signed-in caller (BFF session cookie or Bearer token) - AUTHED_PER_MIN,
        keyed on a hash of that credential, so one person's runaway tab can never
        throttle a colleague on the same office NAT;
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
    not a fair-use meter. /health and /version are exempt (probes), OPTIONS is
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
                          "/credvault/passkey/",   # a passkey in place of the code (12/11/2026)
                          "/vault-share/",   # a login shared outside Nexus: a link + code, no login (11/13/2026)
                          "/task-changelog-feed/",   # What's New RSS: a signed link, no login (Oct 16 2026)
                          "/unit-map/",   # customer unit map: a signed link, no login (Oct 20 2026)
                          "/documents/word-file/",   # Open in Word: a signed 15-minute link, no login (11/05/2026)
                          "/dev-notes/tokens",   # Build Mode: mints Build Tokens (credential-minting, Oct 24 2026)
                          "/nexus-mcp/tokens",   # Nexus MCP: mints tokens (11/30/2026)
                          "/nexus-mcp/pictures/",   # Nexus MCP: one picture, a signed address (12/23/2026)
                          "/dev-notes/cloud",   # Build Mode: takes a Claude Code trigger token (11/12/2026)
                          "/careers/apply/",   # public job application: personal data + a resume, no login (Oct 27 2026)
                          "/construction-outside/",   # Construction outside links: one RFI or one sub's punch list, no login (11/11/2026)
                          "/auth/preview-")   # Build Mode hosted previews: the sign-in handoff and its claim (11/13/2026)
    # Routes whose path IS the credential: the trip log names the prefix,
    # never the token (the security log is durable).
    TOKEN_PATH_PREFIXES = ("/timeclock/ical/", "/task-changelog-feed/", "/unit-map/", "/documents/word-file/",
                           "/construction-outside/", "/vault-share/", "/hr/intake/public/", "/nexus-mcp/pictures/")
    SHARED_SOURCE_PER_MIN = int(os.getenv("NEXUS_RL_SHARED", "120"))
    SHARED_SOURCE_PREFIXES = ("/mail-actions/", "/briefing-actions/", "/webhooks/github",
                              "/webhooks/teams/",   # Graph change notifications (kudos on Teams, 11/12/2026)
                              # The screen lock (01/01/2027): an office coming back from lunch is one address.
                              # The PIN has its own count (screen_lock.unlock), the code its own (credvault).
                              "/screen-lock/unlock", "/screen-lock/code",
                              # Nexus MCP sign-in (12/07/2026): Claude's connector servers register,
                              # trade codes and refresh for every person from shared addresses.
                              "/nexus-mcp/oauth/register", "/nexus-mcp/oauth/token", "/.well-known/oauth-")
    EXEMPT_PREFIXES = ("/health", "/version")
    # Public uploads refused by Content-Length before the body is read: the
    # careers resume is capped at 10 MB, the multipart form around it is small.
    BODY_CAPS_BYTES = (("/careers/apply/", 11 * 1024 * 1024),
                       # an outside answer (at most 3 files of 20 MB) or one Done photo
                       ("/construction-outside/", 61 * 1024 * 1024),
                       ("/nexus-mcp/pictures/", 15 * 1024 * 1024),
                       ("/hr/intake/public/", 16 * 1024 * 1024))   # one ID or bank paper, 15 MB
    BODY_CAPS = tuple(p for p, _ in BODY_CAPS_BYTES)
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

    @staticmethod
    def _identity(request, ip: str):
        auth = request.headers.get("authorization", "")
        if auth:
            return "a:" + hashlib.sha1(auth.encode()).hexdigest()[:20], True
        sid = request.cookies.get("nx_session", "")
        if sid:
            return "s:" + hashlib.sha1(sid.encode()).hexdigest()[:20], True
        return "ip:" + ip, False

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
        if path.startswith(self.BODY_CAPS) and request.method in ("POST", "PUT"):
            # Refused on the header, before a byte of the body is read
            # (release review, Oct 27 2026): the apply form takes one resume.
            cap = next(n for pre, n in self.BODY_CAPS_BYTES if path.startswith(pre))
            try:
                size = int(request.headers.get("content-length") or 0)
            except ValueError:
                size = 0
            if size > cap:
                return Response(content=json.dumps({"detail": "That upload is too large."}),
                                status_code=413, media_type="application/json")
            # ... and counted as it arrives (12/29/2026): a body sent in chunks
            # carries no Content-Length, so the header check above never saw
            # it and a public route took whatever was sent to it.
            call_next = _capped(call_next, _count_body(request, cap))
        if not self.ENABLED or request.method == "OPTIONS":
            return await call_next(request)
        if path.startswith(self.EXEMPT_PREFIXES):
            return await call_next(request)
        ip = _rate_key(_client_ip(request)) or "?"   # an IPv6 line counts as its /64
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
        return await call_next(request)
