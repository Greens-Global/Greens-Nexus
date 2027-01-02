"""The authorization boundary as a test suite (SECURITY-TODO item 3).

Three layers:
1. A route sweep: every registered route must either carry an auth dependency
   (get_current_user / require_*) or be on the explicit KNOWN_PUBLIC allowlist.
   Adding a new unauthenticated endpoint fails this test until it is either
   authed or deliberately allowlisted - UI hiding alone is never the boundary.
2. Missing-token behavior: with auth enforcement on, protected endpoints must
   401 without a Bearer token.
3. Grant enforcement: an employee with no role and no Access Group grant gets
   403 from a grant-gated module; an administrator passes.

Runs against a throwaway SQLite file (see _testdb.py):
    python -m unittest test_auth_access
"""
import _testdb  # noqa: F401 - FIRST import: throwaway DATABASE_URL (unittest skips conftest)

import os
import unittest

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models

# Routes that are unauthenticated ON PURPOSE. Each carries its own defense:
# token-as-credential (+ guessing throttle), HMAC signature, device token via
# an inline dependency the sweep already recognizes, or is public read-only
# config/health. Anything new lands here only via deliberate review.
KNOWN_PUBLIC = {
    "/",                                   # API banner
    "/health", "/version",                 # infra probes
    "/health/ready",                       # deep readiness probe (DB check) for blue-green slot warm-up
    "/health/leader",                      # read-only leader-lease readout (which instance runs the loops)
    # Column names the models declare and the DB lacks - no data, no row
    # counts, nothing user-identifying. Unauthenticated on purpose: the
    # failure it reports (every query on a table 500ing while /health stays
    # green) is one you need to diagnose from outside the box, often before
    # anyone can sign in to the module that is broken.
    "/health/schema",
    "/auth/login", "/auth/callback",       # BFF login: OAuth flow can't require auth; callback is state+PKCE guarded
    "/auth/logout",                        # only clears the session cookie; harmless without a valid session
    # Build Mode hosted previews (11/13/2026, build_preview.py): the handoff
    # reads the dev site's own session cookie itself (no session -> sign in
    # first) and checks the Build Mode grant; the claim is pre-session by
    # definition - a single-use 60 s code bound to a PKCE verifier and the
    # preview's origin, the grant checked again.
    "/auth/preview-handoff", "/auth/preview-claim",
    # Nexus MCP sign-in (12/07/2026, routers/nexus_mcp_oauth.py): OAuth
    # discovery and registration are public by the MCP spec and store
    # nothing (the client id is signed); authorize only checks a request and
    # sends the browser to the app's signed-in Allow page; token takes a
    # one-use signed code + PKCE verifier, or a rotated refresh token. All off
    # (404) until NEXUS_MCP=true; register / token / well-known in
    # SHARED_SOURCE_PREFIXES.
    "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/nexus-mcp/mcp",
    "/.well-known/oauth-authorization-server",
    "/nexus-mcp/oauth/register", "/nexus-mcp/oauth/authorize", "/nexus-mcp/oauth/token",
    "/nexus-mcp/pictures/{ticket}",        # a picture for a Teams post: HMAC-signed 15-minute ticket naming the person, checked before the body is read; stores, never reads (mcp_pictures.py)
    "/site-models/public/{pid}",           # customer unit finder (/map/<id>): geometry + unit numbers, never occupancy (routers/site_models.public_view)
    "/unit-map/t/{token}",                 # customer unit map (/find/<token>): HMAC-signed {model, unit}; one unit + geometry, never occupancy (routers/unit_map.py)
    "/unit-map/u",                         # Cubby template link: per-facility HMAC key -> the signed token; same customer view
    # Construction outside links (Round Three item 4, 11/11/2026): the URL token
    # is the credential (only its SHA-256 is stored), it expires and may be
    # revoked, and it reaches ONE RFI or ONE sub's punch list on one job;
    # every write runs as the link's sender (routers/construction_outside.py).
    "/construction-outside/{token}",
    "/construction-outside/{token}/answer",
    "/construction-outside/{token}/done/{task_id}",
    "/branding/config",                    # login screen needs it pre-auth
    "/policy/privacy-notice",              # the public /privacy page, linked from the login screen (legal pass, 11/02/2026)
    "/stepup/config",                      # same posture
    # Boot-failure beacon from public/guard.js: fired while the app cannot
    # load, by a user who usually has no session. Per-IP throttled, every
    # field hard-capped, writes one audit row and nothing else.
    "/client-errors/boot",
    "/webhooks/github",                    # X-Hub-Signature-256 HMAC verified
    # Graph change notifications for kudos posts in Teams (11/12/2026): a
    # notification only marks a post to be read again, and only when its
    # subscription and clientState (SHA-256 kept) are ours; the validation
    # call echoes Graph's token. routers/teams_webhook.py.
    "/webhooks/teams/kudos",
    "/egnyte-oauth/callback",              # same posture: Egnyte redirects a bare browser here, identity comes from the single-use state row (consume_state), never a bearer token
    "/qa/ci-results", "/qa/e2e-specs",     # X-QA-CI-Token header checked inline
    "/esign/local-file/{bucket}/{path:path}",  # local-dev only; 404s when storage configured
    "/esign/public/copy-code",             # static page; the code is in the URL fragment,
                                           # which the browser never sends to us
    "/esign/public/{token}",               # 43-char token is the credential
    "/hr/intake/public/{token}",           # a candidate's details link (Oct 14): 43-char token, sha256 at rest,
                                           # one submit, dies with the offer, same per-IP guessing throttle
    "/hr/intake/public/{token}/files/{doc_id}",    # Upload Documents on that same details link (12/22/2026): only the
    "/hr/intake/public/{token}/another/{doc_id}",  # documents HR asked for, 15 MB each, never handed back
    "/hr/intake/public/{token}/finish",
    "/hr/intake/public/{token}/edit",      # Edit My Details: the new hire's own signing token, past consent and the
                                           # one-time code, only while nobody has signed
    "/documents/word-file/{token}/{filename}",  # Open in Word (11/05/2026, routers/doc_word_link.py): desktop Word
                                           # fetches the .docx through the ms-word: URI with no Nexus session, so
                                           # the HMAC-signed token (the document, the person, a 15-minute expiry,
                                           # minted by the authed POST /documents/word-link) IS the credential;
                                           # it rebuilds the user and runs the same read gate as Export; no-store,
                                           # in SENSITIVE_PREFIXES and TOKEN_PATH_PREFIXES like the feeds above
    "/timeclock/ical/{token}.ics",         # a person's own shift feed for Google / phone calendars (Shifts Phase 3a,
                                           # Oct 15): the HMAC-signed token IS the credential, revocable by rotating
                                           # their salt; own shared shifts only, no-store, in SENSITIVE_PREFIXES
    "/task-changelog-feed/{token}.xml",    # a person's private What's New RSS feed (Oct 16 2026): the same signed-
                                           # token pattern, revocable by rotating their salt; only what they may
                                           # read (changelog_reach.visible), no-store, in SENSITIVE_PREFIXES
    "/esign/public/{token}/sign",          # + access-code lockout
    "/esign/public/{token}/progress",      # + access-code lockout, consent and one-time code
    "/esign/public/{token}/decline",       # + per-IP guessing throttle
    "/esign/public/{token}/download",
    # UETA section 8 retention copy - same token credential, same access-code
    # check and per-IP throttle as the signing view it sits beside.
    "/esign/public/{token}/copy",
    # Approve / acknowledge receipt - same token credential, same access-code
    # check and per-IP throttle as signing.
    "/esign/public/{token}/act",
    # The two gates that stand BEFORE the document renders. Same token
    # credential, same access-code check and same per-IP guessing throttle as
    # signing - and they are necessarily pre-auth, because the whole point is
    # that an external signer has no Nexus account to authenticate with. The
    # one-time code they mint is itself rate-limited and scoped to one party.
    "/esign/public/{token}/consent",
    "/esign/public/{token}/otp/request",
    "/esign/public/{token}/otp/verify",
    # Upload fields. Same token credential and access-code check, and - unlike
    # every other public route here - these run BEHIND both gates: _apply_upload
    # refuses until the party has consented AND spent a one-time code, so the
    # write path is not reachable by a token alone. Type, size and PDF-magic
    # are checked server-side, the file lands in the private bucket the
    # envelope already uses, and the GET only ever serves a row whose party_id
    # matches the token's own party.
    "/esign/public/{token}/upload",
    "/esign/public/{token}/upload/{upload_id}",
    # Returning a signed PAPER copy. Same token credential and access-code
    # check, and behind the consent gate; no one-time code, deliberately -
    # the wet signature on the page is the authentication, and demanding a
    # code from someone who chose not to sign online defeats the option.
    "/esign/public/{token}/paper",
    # The envelope's own history, for the party holding the link. Shows no
    # other party's IP or device - those stay on the certificate, which is
    # not a public page.
    "/esign/public/{token}/history",
    "/esign/public/verify/{verify_token}",
    # Credentials shared with someone outside Nexus (routers/vault_share.py):
    # the 43-char share token is the credential, the password needs a one-time
    # code sent to the address the owner typed, codes lock out after misses,
    # the share expires on its own, and the prefix is in SENSITIVE_PREFIXES
    # (30/min per IP).
    "/vault-share/{token}",
    "/vault-share/{token}/code",
    "/vault-share/{token}/verify",
    "/timeclock/agent/checkin",            # agent device token (get_agent_device)
    "/timeclock/agent/screenshot",
    "/timeclock/agent/activity",
    "/timeclock/track/consent",            # same device-token model
    "/timeclock/track/config",
    "/timeclock/track/start",
    "/timeclock/track/ping",
    "/timeclock/track/stop",
    "/timeclock/track/clock",
    "/timeclock/agent/uninstall.ps1",       # no secrets - only touches the local machine that fetches it
    "/timeclock/agent/self-enroll",         # shared enrollment key gate (secrets.compare_digest); box has no Nexus login yet
    "/timeclock/agent/release",             # shared publish-key gate (secrets.compare_digest); called by CI, no user session
    # External passwordless auth (Aug 18): pre-login by definition. The emailed
    # single-use activation token / 6-digit code IS the credential; hashed at
    # rest, rate-limited via DB counts, generic anti-enumeration responses.
    "/external-auth/activate/lookup",
    "/external-auth/activate/send-code",
    "/external-auth/activate/verify",
    "/external-auth/request-code",
    "/external-auth/login-verify",
    # Forced phone verification at activation (Neil, Aug 25): stage 2 of the
    # same pre-login flow - the emailed activation token + SMS'd activate2
    # code are the credentials, with the same hashing/rate-limit machinery.
    "/external-auth/activate/verify-phone",
    "/external-auth/activate/send-phone-code",
    # Task-email actions (Sept 2026, routers/mail_actions.py). /card is called by
    # Outlook with a Microsoft-signed Actionable Message JWT (issuer, audience,
    # AM app id and our own sender verified); /page is the non-Outlook fallback,
    # authorized by an HMAC-signed, expiring token bound to one task and one
    # recipient. GET /page only renders a form - it never changes anything.
    "/mail-actions/card",
    "/mail-actions/page",
    # Daily Briefing one-click actions (Sep 2026, routers/briefing_actions.py).
    # Same shape as /mail-actions/page: an HMAC-signed, expiring token binds
    # one decision to one recipient. GET only ever renders the confirm page.
    "/briefing-actions/page",
    # Outlook card version of the briefing: verified exactly like /mail-actions/card.
    "/briefing-actions/card",
    # Weather Call acknowledgment link from a text or an email (Oct 2026,
    # routers/weather_call.py). Same shape as /mail-actions/page: an
    # HMAC-signed, expiring token binds one call to one person. GET only
    # renders the Acknowledge button; the button's POST acknowledges.
    "/weather-call/ack",
    # Google Business Profile OAuth return (Oct 2026, routers/marketing_gbp.py):
    # Google redirects a browser here, so no bearer token. The `state` is
    # sealed with secret_box, bound to the admin who started it and expires;
    # rate-limited as a SENSITIVE_PREFIX.
    "/marketing/gbp/oauth/callback",
    "/marketing/ads/oauth/callback",       # Google Ads, the same sealed-state model (routers/marketing_ads.py)
    # The public careers page (Oct 27 2026, routers/careers.py): public by
    # design - job seekers and crawlers. The reads return only the careers
    # copy of an Open opening (hiring_openings.public_opening: no owner,
    # requester, applicants, counts or private pay). The apply POST is a
    # SENSITIVE_PREFIX plus a per-IP hourly cap, a per-opening daily cap, a
    # honeypot, required consent and a magic-byte-checked resume stored in
    # the private hr-docs bucket by the backend.
    "/careers/public/{slug}",
    "/careers/public/{slug}/{opening_id}",
    "/careers/page/{slug}",
    "/careers/page/{slug}/{opening_id}",
    "/careers/sitemap.xml",
    "/careers/apply/{opening_id}",
}

# browser_session / open_session (routers/screen_lock.py, 01/01/2027): the browser's
# own session row, a 401 without one - read past get_current_user on purpose, so a
# locked browser can reach its PIN and Act As never answers for somebody else.
_AUTH_DEP_NAMES = ("get_current_user", "_check", "get_agent_device", "get_addin_user", "browser_session", "open_session")


def _route_dep_names(route):
    names = set()
    stack = [route.dependant]
    while stack:
        d = stack.pop()
        if d.call is not None:
            names.add(getattr(d.call, "__name__", repr(d.call)))
        stack.extend(d.dependencies)
    return names


class TestRouteSweep(unittest.TestCase):
    def test_every_route_authed_or_allowlisted(self):
        offenders = []
        for r in main.app.routes:
            if not isinstance(r, APIRoute):
                continue
            names = _route_dep_names(r)
            authed = any(n in _AUTH_DEP_NAMES or n.startswith("require") for n in names)
            if not authed and r.path not in KNOWN_PUBLIC:
                offenders.append(f"{sorted(r.methods)} {r.path}")
        self.assertEqual(offenders, [],
                         "Unauthenticated routes not on the allowlist:\n  " + "\n  ".join(offenders))

    def test_allowlist_has_no_dead_entries(self):
        live = {r.path for r in main.app.routes if isinstance(r, APIRoute)}
        stale = KNOWN_PUBLIC - live
        self.assertEqual(stale, set(), f"Allowlist entries no longer registered: {stale}")


class TestMissingToken(unittest.TestCase):
    """With enforcement on, no Bearer token means 401 - before any DB work."""

    def setUp(self):
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = False
        self.client = TestClient(main.app)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip

    def test_protected_endpoints_401_without_token(self):
        for path in ("/myhr/directory", "/hr/employees", "/items", "/roles/directory"):
            r = self.client.get(path)
            self.assertEqual(r.status_code, 401, f"{path} -> {r.status_code}")

    def test_garbage_token_401(self):
        r = self.client.get("/myhr/directory", headers={"Authorization": "Bearer not-a-jwt"})
        self.assertEqual(r.status_code, 401)


class TestGrantEnforcement(unittest.TestCase):
    """require_module_grant: role alone never opens a module below the bypass
    level; an explicit grant or admin role does. /hr/employees is the probe
    (require_hr_read = require_module_grant('hr', 'viewer'))."""

    PROBE = "authprobe@greensglobal.com"

    @classmethod
    def setUpClass(cls):
        # These tests write role and grant rows. The database is now an empty
        # throwaway file (_testdb), so build the tables here instead of relying
        # on test_app_boot's startup having run first in the same process.
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.client = TestClient(main.app)
        # Force the dev-identity path regardless of which test module imported
        # auth first (import order flips SKIP_AUTH under full discovery).
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        os.environ["NEXUS_DEV_EMAIL"] = self.PROBE
        self._cleanup()

    def tearDown(self):
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusRole).filter(models.NexusRole.email == self.PROBE).delete()
            db.query(models.NexusGroupMember).filter(
                models.NexusGroupMember.email == self.PROBE).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
        auth.invalidate_role_cache()
        cache.module_grants.invalidate()

    def test_employee_without_grant_403(self):
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 403, r.text)

    def test_administrator_bypasses_grant(self):
        db = database.SessionLocal()
        try:
            db.add(models.NexusRole(email=self.PROBE, role="administrator", assigned_by="test"))
            db.commit()
        finally:
            db.close()
        auth.invalidate_role_cache(self.PROBE)
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)

    def test_group_grant_opens_module_for_employee(self):
        db = database.SessionLocal()
        try:
            grp = models.NexusGroup(id="GRPAUTHTEST01", name="Auth Test Grant",
                                    allowed_modules="hr:viewer", created_by="test",
                                    created_at="2026-08-01T00:00:00Z")
            db.merge(grp)
            db.add(models.NexusGroupMember(group_id="GRPAUTHTEST01", email=self.PROBE,
                                           added_by="test", added_at="2026-08-01T00:00:00Z"))
            db.commit()
            r = self.client.get("/hr/employees")
            self.assertEqual(r.status_code, 200, r.text)
        finally:
            db.query(models.NexusGroupMember).filter(
                models.NexusGroupMember.group_id == "GRPAUTHTEST01").delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(
                models.NexusGroup.id == "GRPAUTHTEST01").delete(synchronize_session=False)
            db.commit()
            db.close()


if __name__ == "__main__":
    unittest.main()
