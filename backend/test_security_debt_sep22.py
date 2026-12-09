"""Sep 22, 2026 security-debt fixes (Neil's list): the private-bucket viewer
only serves what it should, the request rate limit trips and recovers, and the
roles directory never hands out guest/external identities."""
import os
import unittest

os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")

from fastapi import FastAPI
from fastapi.testclient import TestClient

import middleware_hardening as mh
from routers import files as files_router


class ParsePublicUrl(unittest.TestCase):
    BASE = "https://example.supabase.co/storage/v1/object/public/"

    def test_protected_bucket_parses(self):
        files_router._SUPABASE_URL = "https://example.supabase.co"
        self.assertEqual(files_router.parse_public_url(self.BASE + "item-photos/a/b.jpg?x=1"),
                         ("item-photos", "a/b.jpg"))

    def test_other_bucket_refused(self):
        files_router._SUPABASE_URL = "https://example.supabase.co"
        self.assertIsNone(files_router.parse_public_url(self.BASE + "avatars/me.png"))
        self.assertIsNone(files_router.parse_public_url(self.BASE + "hr-docs/secret.pdf"))

    def test_traversal_and_foreign_hosts_refused(self):
        files_router._SUPABASE_URL = "https://example.supabase.co"
        self.assertIsNone(files_router.parse_public_url(self.BASE + "item-photos/../hr-docs/x"))
        self.assertIsNone(files_router.parse_public_url("https://evil.example/storage/v1/object/public/item-photos/x.jpg"))
        self.assertIsNone(files_router.parse_public_url(self.BASE + "item-photos/"))
        self.assertIsNone(files_router.parse_public_url(""))


# The credentials the stand-in auth below "verifies" - what
# auth.get_current_user does in the app (it names the person on the audit
# context). Any other Authorization value is a made-up one.
_REAL = {"Bearer abc", "Bearer xyz"}


def _limited_app(**caps):
    import audit_capture
    from fastapi import Request
    app = FastAPI()

    @app.get("/ping")
    def ping(request: Request):
        if request.headers.get("authorization", "") in _REAL:
            audit_capture.note_identity("person@greensglobal.com")
        return {"ok": True}

    @app.get("/health")
    def health():
        return {"ok": True}

    @app.post("/auth/login")
    def login():
        return {"ok": True}

    @app.post("/mail-actions/card")
    def card():
        return {"ok": True}

    app.add_middleware(mh.RequestRateLimit)

    class _AuditContext:      # AuditMiddleware's place in main.py: outside the limiter
        def __init__(self, inner):
            self.inner = inner

        async def __call__(self, scope, receive, send):
            if scope["type"] != "http":
                return await self.inner(scope, receive, send)
            _ctx, token = audit_capture.begin_request(scope["path"], scope["method"])
            try:
                await self.inner(scope, receive, send)
            finally:
                audit_capture.end_request(token)
    app.add_middleware(_AuditContext)
    for k, v in caps.items():
        setattr(mh.RequestRateLimit, k, v)
    return TestClient(app)


class RequestRateLimit(unittest.TestCase):
    def setUp(self):
        self._saved = {k: getattr(mh.RequestRateLimit, k) for k in
                       ("ANON_PER_MIN", "AUTHED_PER_MIN", "SENSITIVE_PER_MIN", "SHARED_SOURCE_PER_MIN",
                        "IP_CEILING", "MAX_KEYS", "ENABLED")}
        mh.RequestRateLimit.ENABLED = True

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(mh.RequestRateLimit, k, v)

    def test_anonymous_budget_trips_with_429_and_retry_after(self):
        c = _limited_app(ANON_PER_MIN=3, IP_CEILING=100)
        for _ in range(3):
            self.assertEqual(c.get("/ping").status_code, 200)
        r = c.get("/ping")
        self.assertEqual(r.status_code, 429)
        self.assertEqual(r.headers.get("retry-after"), "10")
        self.assertIn("Too many requests", r.json()["detail"])

    def test_signed_in_callers_are_budgeted_separately_from_the_ip(self):
        c = _limited_app(ANON_PER_MIN=2, AUTHED_PER_MIN=5, IP_CEILING=100)
        # The first request with a credential is on the IP's budget until auth
        # has verified it once (12/09/2026).
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 200)
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer xyz"}).status_code, 200)
        self.assertEqual(c.get("/ping").status_code, 429)          # anonymous budget spent
        for _ in range(5):                                           # a verified bearer still has its own
            self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 200)
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 429)
        # a different credential is a different budget...
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer xyz"}).status_code, 200)

    def test_ip_ceiling_stops_token_rotation(self):
        c = _limited_app(ANON_PER_MIN=100, AUTHED_PER_MIN=100, IP_CEILING=4)
        for i in range(4):
            self.assertEqual(c.get("/ping", headers={"Authorization": f"Bearer t{i}"}).status_code, 200)
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer fresh"}).status_code, 429)

    def test_sensitive_routes_have_the_tight_anonymous_budget(self):
        c = _limited_app(ANON_PER_MIN=100, SENSITIVE_PER_MIN=2, IP_CEILING=100)
        self.assertEqual(c.post("/auth/login").status_code, 200)
        self.assertEqual(c.post("/auth/login").status_code, 200)
        self.assertEqual(c.post("/auth/login").status_code, 429)
        self.assertEqual(c.get("/ping").status_code, 200)           # the general budget is untouched

    def test_a_junk_bearer_does_not_lift_a_sensitive_route(self):
        # "Bearer x" used to count as signed in: 900/min, and a fresh bucket
        # for every new header value.
        c = _limited_app(ANON_PER_MIN=100, AUTHED_PER_MIN=100, SENSITIVE_PER_MIN=2, IP_CEILING=100)
        self.assertEqual(c.post("/auth/login", headers={"Authorization": "Bearer x"}).status_code, 200)
        self.assertEqual(c.post("/auth/login", headers={"Authorization": "Bearer x"}).status_code, 200)
        self.assertEqual(c.post("/auth/login", headers={"Authorization": "Bearer x"}).status_code, 429)
        for i in range(5):                                           # rotating it buys nothing
            self.assertEqual(c.post("/auth/login", headers={"Authorization": f"Bearer r{i}"}).status_code, 429)
        c.cookies.set("nx_session", "made-up")                       # nor does a session cookie
        self.assertEqual(c.post("/auth/login").status_code, 429)
        c.cookies.clear()
        self.assertEqual(c.post("/auth/login").status_code, 429)    # same bucket as no header at all

    def test_a_signed_in_caller_elsewhere_keeps_the_signed_in_budget(self):
        c = _limited_app(ANON_PER_MIN=1, AUTHED_PER_MIN=5, SENSITIVE_PER_MIN=1, IP_CEILING=100)
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 200)   # verified
        self.assertEqual(c.post("/auth/login", headers={"Authorization": "Bearer abc"}).status_code, 200)
        self.assertEqual(c.post("/auth/login", headers={"Authorization": "Bearer abc"}).status_code, 429)
        for _ in range(5):                                           # the sensitive trip cost it nothing here
            self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 200)
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer abc"}).status_code, 429)

    def test_shared_source_routes_have_their_own_per_ip_budget(self):
        # Outlook's action servers and GitHub's senders: one address, many real
        # callers - looser than the sensitive number, still never per header.
        c = _limited_app(ANON_PER_MIN=100, AUTHED_PER_MIN=100, SENSITIVE_PER_MIN=1,
                         SHARED_SOURCE_PER_MIN=3, IP_CEILING=100)
        for i in range(3):
            self.assertEqual(c.post("/mail-actions/card", headers={"Authorization": f"Bearer t{i}"}).status_code, 200)
        self.assertEqual(c.post("/mail-actions/card", headers={"Authorization": "Bearer fresh"}).status_code, 429)
        self.assertEqual(c.post("/mail-actions/card").status_code, 429)

    def test_credential_taking_routes_are_all_listed(self):
        listed = mh.RequestRateLimit.SENSITIVE_PREFIXES + mh.RequestRateLimit.SHARED_SOURCE_PREFIXES
        for path in ("/auth/login", "/external-auth/verify", "/esign/public/abc", "/mail-actions/card",
                     "/briefing-actions/page", "/webhooks/github", "/webhooks/teams/kudos", "/qa/ci-results", "/qa/e2e-specs",
                     "/timeclock/agent/self-enroll", "/timeclock/agent/release"):
            self.assertTrue(path.startswith(listed), path)

    def test_a_full_table_keeps_the_caller_still_being_counted(self):
        # Past the cap the table used to be cleared outright, which handed
        # every throttled caller a fresh budget.
        c = _limited_app(ANON_PER_MIN=100, AUTHED_PER_MIN=100, SENSITIVE_PER_MIN=2, IP_CEILING=1000, MAX_KEYS=6)
        self.assertEqual(c.post("/auth/login").status_code, 200)
        self.assertEqual(c.post("/auth/login").status_code, 200)
        for i in range(40):                                          # 40 new keys through a table of 6
            self.assertEqual(c.get("/ping", headers={"Authorization": f"Bearer flood{i}"}).status_code, 200)
            self.assertEqual(c.post("/auth/login").status_code, 429)

    def test_eviction_takes_expired_keys_first_and_only_a_few_per_call(self):
        lim = mh.RequestRateLimit(None)
        stale = lambda now: (lambda dq: not dq or now - dq[-1] >= lim.WINDOW)  # noqa: E731
        for i in range(10):
            lim._count(f"old{i}", 5, 0.0)
        for _ in range(3):
            lim._count("live", 5, 100.0)
        mh._evict(lim._hits, 1000, stale(100.0))                     # under the cap: expired ones still go
        self.assertEqual(len(lim._hits), 7)                          # ...four at a time, never a scan
        for _ in range(5):
            mh._evict(lim._hits, 1000, stale(100.0))
        self.assertEqual(list(lim._hits), ["live"])
        self.assertEqual(len(lim._hits["live"]), 3)
        lim._count("newer", 5, 101.0)
        lim._count("live", 5, 102.0)                                 # touched last, so "newer" is the oldest
        mh._evict(lim._hits, 1, stale(102.0))
        self.assertEqual(list(lim._hits), ["live"])
        self.assertEqual(len(lim._hits["live"]), 4)

    def test_probes_and_preflights_are_exempt(self):
        c = _limited_app(ANON_PER_MIN=1, IP_CEILING=1)
        self.assertEqual(c.get("/ping").status_code, 200)
        for _ in range(5):
            self.assertEqual(c.get("/health").status_code, 200)
        self.assertNotEqual(c.options("/ping").status_code, 429)

    def test_deep_health_probes_are_counted(self):
        # /health/ready and /health/leader ask the database: a prefix match on
        # /health used to wave them past even the per-IP ceiling (12/09/2026).
        c = _limited_app(ANON_PER_MIN=2, IP_CEILING=100)
        self.assertEqual(c.get("/health/ready").status_code, 404)    # not on this stand-in app, but counted
        self.assertEqual(c.get("/health/leader").status_code, 404)
        self.assertEqual(c.get("/health/ready").status_code, 429)
        self.assertEqual(c.get("/health").status_code, 200)         # the shallow probe stays exempt

    def test_a_made_up_authorization_header_stays_on_the_anonymous_budget(self):
        c = _limited_app(ANON_PER_MIN=3, AUTHED_PER_MIN=100, IP_CEILING=100)
        for i in range(3):
            self.assertEqual(c.get("/ping", headers={"Authorization": f"Bearer forged{i}"}).status_code, 200)
        # Every new value used to be a fresh 900/min bucket; now they share the IP's.
        self.assertEqual(c.get("/ping", headers={"Authorization": "Bearer forged-again"}).status_code, 429)
        self.assertEqual(c.get("/ping").status_code, 429)
        c.cookies.set("nx_session", "made-up")                       # an unknown session cookie, likewise
        self.assertEqual(c.get("/ping").status_code, 429)


class RolesDirectoryIsCurated(unittest.TestCase):
    """The picker must come from the People list, never straight from nexus_roles."""

    def test_source_is_the_people_list(self):
        import inspect
        from routers import roles
        src = inspect.getsource(roles.get_directory)
        self.assertIn("identity_type", src)
        self.assertIn('"offboarded"', src)
        self.assertIn("allowed", src)


if __name__ == "__main__":
    unittest.main()
