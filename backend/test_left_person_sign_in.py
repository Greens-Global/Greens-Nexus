"""A person who left cannot sign in (12/05/2026, the integration pass).

Offboard ends a leaver's Nexus sessions and, when People has their Microsoft
account linked, blocks the account. Most rows have no link, and nothing
stopped the NEXT Microsoft sign-in: it came back with the role and Access
Groups the person had. Now the identity gate (auth.apply_external_policy,
which every request goes through) refuses someone whose every People row
says Left.

Pins:
  * Left = refused, with a 403 - never a 401, which the app reads as a dead
    sign-in and answers by going round Microsoft again;
  * nobody else changes: Active, Onboarding, Inactive (a policy call that is
    not made here), an address with no People row, a guest's own rule;
  * a rehire with a new row is let in;
  * an Act As session already running on them stays the actor's to end.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_left_person_sign_in.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"


class ALeaverIsRefused(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.NexusEmployee).delete()
        self.db.commit()
        auth.invalidate_external_cache()

    def tearDown(self):
        self.db.close()
        auth.invalidate_external_cache()

    def person(self, pid, email, status, kind="internal"):
        self.db.add(models.NexusEmployee(id=pid, first_name=pid, work_email=email, status=status, identity_type=kind))
        self.db.commit()
        auth.invalidate_external_cache(email)

    def gate(self, email, **extra):
        return auth.apply_external_policy(None, {"email": email, "role": "manager", "level": 3, **extra})

    def test_someone_who_left_is_refused_with_a_403(self):
        self.person("p1", "gone" + D, "offboarded")
        with self.assertRaises(HTTPException) as ctx:
            self.gate("gone" + D)
        self.assertEqual(ctx.exception.status_code, 403)      # a 401 would loop them through Microsoft
        self.assertIn("left", ctx.exception.detail)

    def test_the_address_is_matched_whatever_its_case(self):
        self.person("p1", "Gone.Person" + D, "offboarded")
        with self.assertRaises(HTTPException):
            self.gate("gone.person" + D)

    def test_everyone_else_is_let_in_as_before(self):
        for i, status in enumerate(("active", "onboarding", "inactive", "staged", "")):
            email = f"here{i}{D}"
            self.person(f"h{i}", email, status)
            self.assertEqual(self.gate(email)["level"], 3, status)
        self.assertEqual(self.gate("nobody" + D)["level"], 3)   # no People row at all

    def test_a_rehire_with_a_new_row_is_let_in(self):
        self.person("old", "back" + D, "offboarded")
        self.person("new", "back" + D, "active")
        self.assertEqual(self.gate("back" + D)["email"], "back" + D)

    def test_coming_back_opens_the_door_again(self):
        self.person("p1", "return" + D, "offboarded")
        with self.assertRaises(HTTPException):
            self.gate("return" + D)
        row = self.db.query(models.NexusEmployee).filter_by(id="p1").one()
        row.status = "active"
        self.db.commit()
        auth.invalidate_external_cache("return" + D)
        self.assertEqual(self.gate("return" + D)["level"], 3)

    def test_an_act_as_session_already_running_is_the_actors_to_end(self):
        self.person("p1", "gone" + D, "offboarded")
        out = self.gate("gone" + D, acting_as=True, real_email="admin" + D)
        self.assertEqual(out["email"], "gone" + D)

    def test_a_guests_own_rule_is_unchanged(self):
        self.person("g1", "guest@outside.example", "inactive", kind="guest")
        with self.assertRaises(HTTPException) as ctx:
            self.gate("guest@outside.example")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("external access", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
