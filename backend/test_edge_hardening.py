"""Edge hardening, security review of 12/09/2026.

Covers: the ETag layer keeps a route's no-store and forces it on vault / PFS /
HR / sign-in answers; a capped public body is refused when it streams in with
no Content-Length; the deep health probe answers with no error text; the audit
row never holds a link token and never names the person a forged JWT claims;
Server-Timing only for a signed-in caller; the API docs are off on Azure and
the local origins leave the CORS list there; the GitHub webhook's body cap and
delivery de-duplication.

Run alone (one file per process, CLAUDE.md):
    python -m pytest test_edge_hardening.py
"""
import _testdb  # noqa: F401 - FIRST import: throwaway DATABASE_URL (unittest skips conftest)

import base64
import hashlib
import hmac
import json
import os
import unittest
from unittest import mock

os.environ.pop("NEXUS_SKIP_AUTH", None)   # the audit actor must come from auth, not the dev bypass

from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import middleware_hardening as mh  # noqa: E402


def _forged_jwt(email: str) -> str:
    def b64(d):
        return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return f"{b64({'alg': 'none'})}.{b64({'preferred_username': email})}.sig"


class ETagKeepsNoStore(unittest.TestCase):
    def setUp(self):
        app = FastAPI()

        @app.get("/tasks/list")
        def plain():
            return {"rows": [1, 2, 3]}

        @app.get("/reports/secret")
        def told_no_store():
            return JSONResponse({"x": 1}, headers={"Cache-Control": "no-store"})

        for path in ("/credvault/list", "/pfs/statements", "/hr/people", "/myhr/me", "/vault-share/abc",
                     "/external-auth/me", "/esign/public/tok123", "/auth/me", "/hr-incidents/list"):
            app.add_api_route(path, lambda: {"secret": True}, methods=["GET"])
        app.add_middleware(mh.ETagMiddleware)
        self.c = TestClient(app)

    def test_ordinary_json_still_revalidates(self):
        r = self.c.get("/tasks/list")
        self.assertEqual(r.headers["cache-control"], "private, no-cache")
        self.assertIn("etag", r.headers)
        self.assertEqual(self.c.get("/tasks/list", headers={"If-None-Match": r.headers["etag"]}).status_code, 304)

    def test_a_routes_no_store_is_kept(self):
        r = self.c.get("/reports/secret")
        self.assertEqual(r.headers["cache-control"], "no-store")
        self.assertNotIn("etag", r.headers)

    def test_vault_pfs_hr_and_sign_in_answers_are_never_stored(self):
        for path in ("/credvault/list", "/pfs/statements", "/hr/people", "/myhr/me", "/vault-share/abc",
                     "/external-auth/me", "/esign/public/tok123", "/auth/me", "/hr-incidents/list"):
            r = self.c.get(path)
            self.assertEqual(r.status_code, 200, path)
            self.assertEqual(r.headers["cache-control"], "no-store", path)
            self.assertNotIn("etag", r.headers, path)

    def test_the_list_matches_whole_segments(self):
        self.assertFalse(mh.no_store_path("/hrm-like/x"))
        self.assertFalse(mh.no_store_path("/authors"))
        self.assertTrue(mh.no_store_path("/pfs"))


class StreamedBodyCap(unittest.TestCase):
    def setUp(self):
        self._saved = mh.RequestRateLimit.ENABLED
        mh.RequestRateLimit.ENABLED = False      # the cap holds with the limiter off too
        self.read = []
        app = FastAPI()

        @app.post("/careers/apply/{op}")
        async def apply(op: str, request: Request):
            self.read.append(len(await request.body()))
            return {"ok": True}

        @app.post("/client-errors/boot")
        async def boot(request: Request):
            self.read.append(len(await request.body()))
            return {"ok": True}

        @app.post("/tasks/free")
        async def free(request: Request):
            return {"n": len(await request.body())}

        app.add_middleware(mh.RequestRateLimit)
        self.c = TestClient(app)

    def tearDown(self):
        mh.RequestRateLimit.ENABLED = self._saved

    @staticmethod
    def _chunks(n_chunks, size):
        def gen():
            for _ in range(n_chunks):
                yield b"x" * size
        return gen()

    def test_a_chunked_upload_past_the_cap_is_413(self):
        # A generator body goes out chunked: no Content-Length to refuse on.
        r = self.c.post("/careers/apply/o1", content=self._chunks(12, 1024 * 1024))
        self.assertEqual(r.status_code, 413)
        self.assertIn("too large", r.json()["detail"])
        self.assertEqual(self.read, [])          # the route never got the body

    def test_the_boot_beacon_is_small(self):
        r = self.c.post("/client-errors/boot", content=self._chunks(4, 8 * 1024))
        self.assertEqual(r.status_code, 413)
        self.assertEqual(self.c.post("/client-errors/boot", content=b'{"stage":"x"}').status_code, 200)

    def test_a_body_under_the_cap_still_arrives(self):
        r = self.c.post("/careers/apply/o1", content=self._chunks(2, 1024))
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.read, [2048])

    def test_a_declared_length_past_the_cap_is_refused_before_reading(self):
        r = self.c.post("/hr/intake/public/tok", content=b"x",
                        headers={"Content-Length": str(2 * 1024 * 1024)})
        self.assertEqual(r.status_code, 413)

    def test_uncapped_routes_are_untouched(self):
        r = self.c.post("/tasks/free", content=self._chunks(3, 1024 * 1024))
        self.assertEqual(r.json()["n"], 3 * 1024 * 1024)


class TokenPathsAreRedacted(unittest.TestCase):
    def test_link_tokens_leave_the_path(self):
        tok = "A" * 43
        self.assertEqual(mh.redact_token_path(f"/vault-share/{tok}/verify"), "/vault-share/<token>/verify")
        self.assertEqual(mh.redact_token_path(f"/construction-outside/{tok}/done/12"),
                         "/construction-outside/<token>/done/12")
        self.assertEqual(mh.redact_token_path(f"/esign/public/{tok}/sign"), "/esign/public/<token>/sign")
        self.assertEqual(mh.redact_token_path(f"/hr/intake/public/{tok}"), "/hr/intake/public/<token>")
        self.assertEqual(mh.redact_token_path(f"/timeclock/ical/{tok}.ics"), "/timeclock/ical/<token>")
        self.assertEqual(mh.redact_token_path(f"/unit-map/t/{tok}"), "/unit-map/t/<token>")
        self.assertEqual(mh.redact_token_path("/esign/public/copy-code"), "/esign/public/copy-code")
        self.assertEqual(mh.redact_token_path("/mail-actions/card"), "/mail-actions/card")
        self.assertEqual(mh.redact_token_path("/tasks/abc"), "/tasks/abc")


class AuditRowsNameOnlyVerifiedPeople(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import database
        import models
        models.Base.metadata.create_all(bind=database.engine)
        from audit import AuditMiddleware
        app = FastAPI()

        @app.post("/vault-share/{token}/verify")
        def verify(token: str):
            return {"ok": True}

        @app.post("/tasks/{tid}/touch")
        def touch(tid: str, request: Request):
            # Stand-in for auth.get_current_user: a verified person.
            if request.headers.get("x-test-verified"):
                import audit_capture
                audit_capture.note_identity("real.person@greensglobal.com")
            return {"ok": True}

        app.add_middleware(AuditMiddleware)
        cls.c = TestClient(app)

    def _last(self):
        import database
        import models
        db = database.SessionLocal()
        try:
            return db.query(models.AuditLog).order_by(models.AuditLog.id.desc()).first()
        finally:
            db.close()

    def test_a_link_token_never_reaches_the_audit_row(self):
        tok = "Zq9" * 15
        r = self.c.post(f"/vault-share/{tok}/verify")
        self.assertEqual(r.status_code, 200)
        row = self._last()
        self.assertNotIn(tok, row.details or "")
        self.assertNotIn(tok, row.resource_id or "")
        self.assertIn("/vault-share/<token>/verify", row.details)

    def test_a_forged_jwt_is_written_as_anonymous(self):
        self.c.post("/tasks/t1/touch", headers={"Authorization": "Bearer " + _forged_jwt("ceo@greensglobal.com")})
        row = self._last()
        self.assertEqual(row.user_email, "anonymous")

    def test_the_person_auth_resolved_is_named(self):
        self.c.post("/tasks/t2/touch", headers={"x-test-verified": "1",
                                                "Authorization": "Bearer " + _forged_jwt("ceo@greensglobal.com")})
        self.assertEqual(self._last().user_email, "real.person@greensglobal.com")

    def test_access_codes_are_secret_fields(self):
        import audit_capture
        for name in ("access_code", "accessCode", "gate_code", "verify_token", "totp_enc"):
            self.assertTrue(audit_capture.is_secret_field(name), name)
        for name in ("code", "entity_code", "postal_code", "task_code"):
            self.assertFalse(audit_capture.is_secret_field(name), name)


class AppSettingsOnAzure(unittest.TestCase):
    def test_docs_are_off_on_azure_unless_asked_for(self):
        self.assertEqual(mh.api_docs_kwargs({}), {})
        off = mh.api_docs_kwargs({"WEBSITE_SITE_NAME": "greens-nexus-api"})
        self.assertEqual(off, {"docs_url": None, "redoc_url": None, "openapi_url": None})
        self.assertEqual(mh.api_docs_kwargs({"WEBSITE_SITE_NAME": "x", "NEXUS_API_DOCS": "true"}), {})
        app = FastAPI(**off)
        c = TestClient(app)
        for path in ("/docs", "/redoc", "/openapi.json"):
            self.assertEqual(c.get(path).status_code, 404, path)

    def test_local_origins_leave_cors_on_azure(self):
        azure = mh.cors_origins({"WEBSITE_SITE_NAME": "greens-nexus-api"})
        self.assertEqual(azure, ["https://nexus.greensglobal.com", "https://dev.nexus.greensglobal.com"])
        self.assertIn("http://localhost:5173", mh.cors_origins({}))

    def test_a_database_error_is_logged_without_its_values(self):
        from sqlalchemy.exc import IntegrityError
        exc = IntegrityError("INSERT INTO people (email) VALUES (%(email)s)",
                             {"email": "secret.person@greensglobal.com"},
                             Exception("duplicate key (email)=(secret.person@greensglobal.com)"))
        line = mh.describe_exception(exc)
        self.assertIn("INSERT INTO people", line)
        self.assertNotIn("secret.person", line)
        self.assertTrue(mh.is_database_error(exc))


class HealthReadyHasNoErrorText(unittest.TestCase):
    def test_not_ready_says_nothing_about_why(self):
        import main

        class _Boom:
            def execute(self, *_a, **_k):
                raise RuntimeError("password authentication failed for user nexus_admin at 10.0.0.5")

            def close(self):
                pass
        main._PROBES._kept.clear()
        with mock.patch("database.SessionLocal", _Boom):
            r = TestClient(main.app).get("/health/ready")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json(), {"status": "not_ready"})
        self.assertNotIn("password", r.text)
        main._PROBES._kept.clear()

    def test_the_answer_is_kept_a_few_seconds(self):
        calls = []
        cache = mh.ProbeCache(ttl=60)
        for _ in range(3):
            cache.get("ready", lambda: calls.append(1) or (200, {}))
        self.assertEqual(len(calls), 1)


class ServerTimingOnlyForSignedIn(unittest.TestCase):
    def setUp(self):
        import audit_capture
        import request_timing
        app = FastAPI()

        @app.get("/tasks/mine")
        def mine(request: Request):
            if request.headers.get("x-test-verified"):
                audit_capture.note_identity("real.person@greensglobal.com")
            return {"ok": True}

        @app.post("/external-auth/request-code")
        def code():
            return {"ok": True}

        class _Ctx:          # AuditMiddleware's context, as in main.py
            def __init__(self, inner):
                self.inner = inner

            async def __call__(self, scope, receive, send):
                if scope["type"] != "http":
                    return await self.inner(scope, receive, send)
                _c, token = audit_capture.begin_request(scope["path"], scope["method"])
                try:
                    await self.inner(scope, receive, send)
                finally:
                    audit_capture.end_request(token)
        app.add_middleware(_Ctx)
        app.add_middleware(request_timing.RequestTiming)
        self.c = TestClient(app)

    def test_anonymous_and_forged_callers_get_no_header(self):
        self.assertNotIn("server-timing", self.c.get("/tasks/mine").headers)
        r = self.c.get("/tasks/mine", headers={"Authorization": "Bearer " + _forged_jwt("x@greensglobal.com")})
        self.assertNotIn("server-timing", r.headers)
        self.assertNotIn("server-timing", self.c.post("/external-auth/request-code").headers)

    def test_a_signed_in_caller_gets_it(self):
        r = self.c.get("/tasks/mine", headers={"x-test-verified": "1"})
        self.assertIn("server-timing", r.headers)


class GitHubWebhook(unittest.TestCase):
    def setUp(self):
        from database import get_db
        from routers import github_webhook as gw
        self.gw = gw
        gw._seen.clear()
        app = FastAPI()
        app.include_router(gw.router)
        app.dependency_overrides[get_db] = lambda: None
        self.c = TestClient(app)
        self.env = mock.patch.dict(os.environ, {"GITHUB_WEBHOOK_SECRET": "s3cret"})
        self.env.start()

    def tearDown(self):
        self.env.stop()

    def _sig(self, body: bytes) -> str:
        return "sha256=" + hmac.new(b"s3cret", body, hashlib.sha256).hexdigest()

    def test_an_oversized_body_is_refused_before_the_signature(self):
        with mock.patch.object(self.gw, "MAX_BODY", 1024), \
                mock.patch.object(self.gw, "_verify_signature") as verify:
            r = self.c.post("/webhooks/github", content=(b"x" * 600 for _ in range(4)))
        self.assertEqual(r.status_code, 413)
        verify.assert_not_called()

    def test_a_replayed_delivery_is_ignored(self):
        body = b'{"zen": "hi"}'
        h = {"X-Hub-Signature-256": self._sig(body), "X-GitHub-Event": "ping", "X-GitHub-Delivery": "d-1"}
        self.assertEqual(self.c.post("/webhooks/github", content=body, headers=h).json(), {"ok": True})
        self.assertEqual(self.c.post("/webhooks/github", content=body, headers=h).json(),
                         {"ok": True, "duplicate": True})

    def test_an_unsigned_delivery_id_is_not_remembered(self):
        body = b'{"zen": "hi"}'
        bad = {"X-Hub-Signature-256": "sha256=00", "X-GitHub-Event": "ping", "X-GitHub-Delivery": "d-2"}
        self.assertEqual(self.c.post("/webhooks/github", content=body, headers=bad).status_code, 401)
        good = {**bad, "X-Hub-Signature-256": self._sig(body)}
        self.assertEqual(self.c.post("/webhooks/github", content=body, headers=good).json(), {"ok": True})


if __name__ == "__main__":
    unittest.main()
