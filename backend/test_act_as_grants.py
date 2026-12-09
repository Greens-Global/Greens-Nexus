"""Act As never shows more than the actor's own access (12/09/2026).

Pins:
  * under Act As the grants that count are the target's capped at the real
    actor's own (per module the lower rank; a module the actor lacks is gone),
    through the gates (user dict) AND the module checks that only pass an
    email (the request context auth.get_current_user fills in);
  * a check that failed only because of that cap answers a 403 - never a 401 -
    with words that say so and a reason the app recognizes;
  * /roles/me carries the capped grants and `actAsWithheld`;
  * My Profile > Security and Build Token minting refuse Act As;
  * an actor who LEFT is refused like a leaver signing in;
  * an unknown signing-key id refreshes Microsoft's keys at most once a minute;
  * the main Bearer path takes only tokens issued to the Nexus app itself.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_act_as_grants.py -q
"""
import os
import tempfile
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import jwt as pyjwt  # noqa: E402
from fastapi import Depends, FastAPI, HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import audit_capture  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
ACTOR, TARGET = "boss" + D, "priya" + D


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusRole, models.NexusEmployee,
                  models.ActAsSession):
            self.db.query(m).delete()
        self.db.commit()
        self._flush()

    def tearDown(self):
        self.db.close()
        self._flush()

    def _flush(self):
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()
        auth.invalidate_external_cache()
        act_as._session_cache.clear()

    def grant(self, email, modules):
        gid = str(uuid.uuid4())
        self.db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=modules))
        self.db.add(models.NexusGroupMember(group_id=gid, email=email))
        self.db.commit()
        cache.module_grants.invalidate(email)

    def role(self, email, role):
        self.db.add(models.NexusRole(email=email, role=role))
        self.db.commit()
        auth.invalidate_role_cache(email)

    def person(self, email, first, status="active"):
        self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name=first, work_email=email,
                                         status=status, identity_type="internal"))
        self.db.commit()
        auth.invalidate_external_cache(email)

    def acting(self, real_level=3, level=1):
        return {"email": TARGET, "role": "employee", "level": level, "acting_as": True,
                "real_email": ACTOR, "real_level": real_level}


class TheCap(Base):
    def test_a_module_the_actor_lacks_is_absent_and_levels_are_the_lower(self):
        self.grant(TARGET, "accounting:full,tasks:full,hr:viewer")
        self.grant(ACTOR, "tasks:viewer,hr:full")
        got = auth.grants_of(self.acting(), self.db)
        self.assertEqual(got, {"tasks": 1, "hr": 1})
        self.assertEqual(auth.act_as_withheld(self.acting(), self.db), ["accounting"])

    def test_not_acting_is_unchanged(self):
        self.grant(TARGET, "accounting:full")
        self.assertEqual(auth.grants_of({"email": TARGET, "level": 1}, self.db), {"accounting": 3})

    def test_an_administrator_actor_reaches_every_module_but_the_super_only_ones(self):
        self.grant(TARGET, "accounting:full,pfs:viewer,build-mode:editor")
        got = auth.grants_of(self.acting(real_level=4), self.db)
        self.assertEqual(got, {"accounting": 3})
        self.assertEqual(auth.act_as_withheld(self.acting(real_level=4), self.db), ["build-mode", "pfs"])

    def test_a_super_administrator_still_needs_the_build_mode_grant(self):
        self.grant(TARGET, "accounting:full,build-mode:editor")
        self.assertEqual(auth.grants_of(self.acting(real_level=5), self.db), {"accounting": 3})

    def test_module_checks_that_pass_only_an_email_are_capped_inside_the_request(self):
        self.grant(TARGET, "accounting:full")
        self.assertEqual(auth._module_level(TARGET, "accounting", self.db), 3)
        _ctx, token = audit_capture.begin_request("/x", "GET")
        try:
            audit_capture.note_identity(ACTOR, TARGET)
            self.role(ACTOR, "manager")
            self.assertEqual(auth._module_level(TARGET, "accounting", self.db), 0)
            self.assertEqual(auth._module_level(ACTOR, "accounting", self.db), 0)   # the actor's own, unchanged
        finally:
            audit_capture.end_request(token)
        self.assertEqual(auth._module_level(TARGET, "accounting", self.db), 3)


class TheGates(Base):
    def test_a_grant_only_the_target_holds_is_a_clear_403(self):
        self.grant(TARGET, "accounting:viewer")
        self.person(TARGET, "Priya")
        gate = auth.require_module_grant("accounting")
        with self.assertRaises(HTTPException) as cm:
            gate(user=self.acting(), db=self.db)
        e = cm.exception
        self.assertEqual(e.status_code, 403)
        self.assertEqual(e.headers["X-Nexus-Reason"], "act-as-own-access")
        self.assertEqual(e.detail["reason"], "act-as-own-access")
        self.assertEqual(e.detail["module"], "accounting")
        self.assertEqual(e.detail["message"],
                         "You are acting as Priya. Priya can open Accounting, but you do not have Accounting "
                         "access yourself - Act As never shows more than your own access.")

    def test_both_holding_it_is_allowed(self):
        self.grant(TARGET, "accounting:viewer")
        self.grant(ACTOR, "accounting:viewer")
        self.assertEqual(auth.require_module_grant("accounting")(user=self.acting(), db=self.db)["email"], TARGET)

    def test_the_actors_higher_level_is_capped_at_the_targets(self):
        self.grant(TARGET, "accounting:viewer")
        self.grant(ACTOR, "accounting:full")
        with self.assertRaises(HTTPException) as cm:
            auth.require_module_grant("accounting", "editor")(user=self.acting(), db=self.db)
        self.assertEqual(cm.exception.detail, "You don't have access to this screen")   # the target's own limit

    def test_the_targets_higher_level_is_capped_at_the_actors(self):
        self.grant(TARGET, "accounting:full")
        self.grant(ACTOR, "accounting:viewer")
        self.person(TARGET, "Priya")
        with self.assertRaises(HTTPException) as cm:
            auth.require_module_grant("accounting", "editor")(user=self.acting(), db=self.db)
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("your own Accounting access does not reach it", cm.exception.detail["message"])

    def test_the_family_and_level_gates_refuse_with_a_403_too(self):
        self.grant(TARGET, "tickets:viewer,operations:viewer")
        with self.assertRaises(HTTPException) as cm:
            auth.require_any_module_grant("tasks", "tickets")(user=self.acting(), db=self.db)
        self.assertEqual((cm.exception.status_code, cm.exception.detail["module"]), (403, "tickets"))
        with self.assertRaises(HTTPException) as cm:
            auth.require_level_or_module(4, "operations", "viewer")(user=self.acting(), db=self.db)
        self.assertEqual(cm.exception.status_code, 403)   # never the 401 a dead sign-in reads as
        with self.assertRaises(HTTPException) as cm:
            auth.require_level_or_modules(4, [("operations", "viewer")])(user=self.acting(), db=self.db)
        self.assertEqual(cm.exception.status_code, 403)

    def test_a_level_gate_the_actors_own_tier_passes_still_opens(self):
        self.grant(TARGET, "operations:viewer")
        user = self.acting(real_level=3)
        self.assertEqual(auth.require_level_or_module(3, "operations", "viewer")(user=user, db=self.db), user)

    def test_full_lifts_only_with_the_actors_own_full(self):
        self.grant(TARGET, "tasks:full")
        lift = auth.module_owner_acts_as("tasks", 3)
        self.assertEqual(lift(user=self.acting(), db=self.db)["level"], 1)
        self.grant(ACTOR, "tasks:full")
        self.assertEqual(lift(user=self.acting(), db=self.db)["level"], 3)


class RolesMe(Base):
    def test_roles_me_carries_the_capped_grants_and_what_is_withheld(self):
        from routers import roles
        self.grant(TARGET, "accounting:full,tasks:editor")
        self.grant(ACTOR, "tasks:full")
        out = roles._act_as_access(self.db, self.acting())
        self.assertEqual(out, {"actAsGrants": {"tasks": "editor"}, "actAsWithheld": ["accounting"]})
        self.assertEqual(roles._act_as_access(self.db, {"email": TARGET, "level": 1}), {})


class OwnThings(Base):
    def test_my_sessions_refuse_act_as(self):
        from routers import me_sessions
        with self.assertRaises(HTTPException) as cm:
            me_sessions._not_acting(self.acting())
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIsNone(me_sessions._not_acting({"email": ACTOR, "level": 3}))

    def test_build_token_minting_refuses_act_as(self):
        from routers import dev_notes
        with self.assertRaises(HTTPException) as cm:
            dev_notes.mint_token({"label": "x"}, user=self.acting(), db=self.db)
        self.assertEqual(cm.exception.status_code, 403)
        self.assertEqual(self.db.query(models.DevNoteToken).count(), 0)


class ThroughTheApp(Base):
    """get_current_user with a real Act As session (NEXUS_SKIP_AUTH names the actor)."""

    def setUp(self):
        super().setUp()
        app = FastAPI()

        @app.get("/acct")
        def acct(user: dict = Depends(auth.require_module_grant("accounting"))):
            return {"email": user["email"]}

        self.client = TestClient(app)
        self._env = mock.patch.dict(os.environ, {"NEXUS_DEV_EMAIL": ACTOR})
        self._env.start()
        self.role(ACTOR, "manager")
        now = datetime.now(timezone.utc)
        self.sid = str(uuid.uuid4())
        self.db.add(models.ActAsSession(id=self.sid, real_email=ACTOR, target_email=TARGET,
                                        started_at=_iso(now), expires_at=_iso(now + timedelta(hours=1))))
        self.db.commit()

    def tearDown(self):
        self._env.stop()
        super().tearDown()

    def test_the_403_carries_the_reason_header(self):
        self.grant(TARGET, "accounting:viewer")
        r = self.client.get("/acct", headers={"X-Act-As-Session": self.sid})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.headers.get("x-nexus-reason"), "act-as-own-access")
        self.assertEqual(r.json()["detail"]["reason"], "act-as-own-access")

    def test_an_actor_who_left_is_refused_like_a_leaver(self):
        self.grant(TARGET, "accounting:viewer")
        self.grant(ACTOR, "accounting:viewer")
        self.person(ACTOR, "Boss", status="offboarded")
        r = self.client.get("/acct", headers={"X-Act-As-Session": self.sid})
        self.assertEqual(r.status_code, 403)
        self.assertIn("left", r.json()["detail"])

    def test_an_actor_still_here_gets_in(self):
        self.grant(TARGET, "accounting:viewer")
        self.grant(ACTOR, "accounting:viewer")
        self.person(ACTOR, "Boss")
        r = self.client.get("/acct", headers={"X-Act-As-Session": self.sid})
        self.assertEqual((r.status_code, r.json()), (200, {"email": TARGET}))


class SigningKeys(unittest.TestCase):
    def setUp(self):
        self._saved = dict(auth._jwks_cache)
        auth._jwks_cache.update({"keys": None, "at": 0.0, "tried": 0.0})

    def tearDown(self):
        auth._jwks_cache.clear()
        auth._jwks_cache.update(self._saved)

    def test_an_unknown_kid_refreshes_at_most_once_a_minute(self):
        resp = mock.Mock()
        resp.json.return_value = {"keys": [{"kid": "known", "kty": "RSA"}]}
        resp.raise_for_status.return_value = None
        token = pyjwt.encode({"x": 1}, "k" * 32, algorithm="HS256", headers={"kid": "made-up"})
        clock = [1000.0]
        with mock.patch.object(auth.httpx, "get", return_value=resp) as get, \
                mock.patch.object(auth.time, "time", side_effect=lambda: clock[0]):
            for _ in range(20):
                with self.assertRaises(HTTPException) as cm:
                    auth._get_public_key(token)
                self.assertEqual(cm.exception.status_code, 401)
            self.assertEqual(get.call_count, 1)          # the first fill, then refused from the cache
            clock[0] += 61
            with self.assertRaises(HTTPException):
                auth._get_public_key(token)
            self.assertEqual(get.call_count, 2)          # one refresh a minute
            self.assertEqual(auth._jwks_cache["keys"]["keys"][0]["kid"], "known")

    def test_a_failed_refresh_keeps_the_keys_in_hand(self):
        auth._jwks_cache.update({"keys": {"keys": [{"kid": "known"}]}, "at": time.time() - 7200, "tried": 0.0})
        with mock.patch.object(auth.httpx, "get", side_effect=RuntimeError("down")):
            self.assertEqual(auth._fetch_jwks()["keys"][0]["kid"], "known")


class TheClient(unittest.TestCase):
    def test_only_the_nexus_app_is_a_sign_in_on_the_main_path(self):
        self.assertTrue(auth.bearer_client_ok({"aud": auth.CLIENT_ID}))                 # the SPA's ID token
        self.assertTrue(auth.bearer_client_ok({"azp": auth.CLIENT_ID}))
        self.assertTrue(auth.bearer_client_ok({"appid": auth.CLIENT_ID}))
        self.assertFalse(auth.bearer_client_ok({"azp": "48af08dc-f6d2-435f-b2a7-069abd99c086"}))   # Actionable Messages
        self.assertFalse(auth.bearer_client_ok({"appid": "d3590ed6-52b3-4102-aeff-aad2292ab01c"}))  # Office

    def test_the_bearer_path_refuses_another_apps_token(self):
        from cryptography.hazmat.primitives.asymmetric import rsa
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

        def mint(**extra):
            claims = {"aud": auth.CLIENT_ID, "iss": auth.ISSUER, "exp": int(time.time()) + 600,
                      "preferred_username": "ana" + D, **extra}
            return "Bearer " + pyjwt.encode(claims, key, algorithm="RS256", headers={"kid": "k1"})

        with mock.patch.object(auth, "_get_public_key", return_value=key.public_key()):
            self.assertEqual(auth._email_from_bearer(mint()), "ana" + D)
            with self.assertRaises(HTTPException) as cm:
                auth._email_from_bearer(mint(azp="ea5a67f6-b6f3-4338-b240-c655ddc3cc8e"))
        self.assertEqual(cm.exception.status_code, 401)
        self.assertTrue(cm.exception.detail.startswith("Token "))   # read by session401.js as a dead sign-in


if __name__ == "__main__":
    unittest.main()
