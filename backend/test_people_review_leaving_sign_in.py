"""A removed person cannot sign in (Neil, 12/29/2026: Remove From Nexus ends
access the way Offboard does; People review).

A removed People row is hidden from every read (database.py's soft-delete
hook), so the identity gate (auth.apply_external_policy, which every request
goes through) found no row for the address - and an internal-domain address
with no row is let in at Employee tier. Removing someone left their sign-in
working.

Pins:
  * removed = refused, with a 403 - never a 401, which the app reads as a
    dead sign-in and answers by going round Microsoft again;
  * Restore, or adding the person again, lets them back in;
  * an address People has never heard of is unchanged (the 12/05/2026 rule);
  * a rehire's live row beside a removed one is let in;
  * a removed guest is refused by the guest's own rule, Act As included.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_leaving_sign_in.py -q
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
REMOVED_AT = "2026-12-29T18:00:00+00:00"


class ARemovedPersonIsRefused(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.NexusEmployee).execution_options(include_deleted=True).delete()
        self.db.commit()
        auth.invalidate_external_cache()

    def tearDown(self):
        self.db.close()
        auth.invalidate_external_cache()

    def person(self, pid, email, status="active", kind="internal", removed=False):
        self.db.add(models.NexusEmployee(id=pid, first_name=pid, work_email=email, status=status, identity_type=kind,
                                         deleted_at=REMOVED_AT if removed else ""))
        self.db.commit()
        auth.invalidate_external_cache(email)

    def gate(self, email, **extra):
        return auth.apply_external_policy(None, {"email": email, "role": "manager", "level": 3, **extra})

    def refusal(self, email, **extra):
        with self.assertRaises(HTTPException) as ctx:
            self.gate(email, **extra)
        return ctx.exception

    def test_someone_removed_is_refused_with_a_403(self):
        self.person("p1", "removed" + D, removed=True)
        e = self.refusal("removed" + D)
        self.assertEqual(e.status_code, 403)                     # a 401 would loop them through Microsoft
        self.assertEqual(e.detail, "This account was removed from Nexus. Contact HR if this is a mistake.")

    def test_the_address_is_matched_whatever_its_case(self):
        self.person("p1", "Removed.Person" + D, removed=True)
        self.assertEqual(self.refusal("removed.person" + D).status_code, 403)

    def test_removed_after_leaving_is_refused_too(self):
        self.person("p1", "gone" + D, status="offboarded", removed=True)
        self.assertEqual(self.refusal("gone" + D).status_code, 403)

    def test_restore_lets_them_back_in(self):
        self.person("p1", "back" + D, removed=True)
        self.assertEqual(self.refusal("back" + D).status_code, 403)
        row = (self.db.query(models.NexusEmployee).execution_options(include_deleted=True)
               .filter_by(id="p1").one())
        row.deleted_at = ""
        self.db.commit()
        # The answer is kept for 60 seconds: Restore must drop it, or they wait a minute.
        self.assertEqual(self.refusal("back" + D).status_code, 403)
        auth.invalidate_external_cache("back" + D)
        self.assertEqual(self.gate("back" + D)["level"], 3)

    def test_removing_someone_shuts_the_door_once_the_kept_answer_is_dropped(self):
        self.person("p1", "here" + D)
        self.assertEqual(self.gate("here" + D)["level"], 3)
        row = self.db.query(models.NexusEmployee).filter_by(id="p1").one()
        row.deleted_at = REMOVED_AT
        self.db.commit()
        auth.invalidate_external_cache("here" + D)               # what Remove From Nexus must call
        self.assertEqual(self.refusal("here" + D).status_code, 403)

    def test_an_address_people_never_heard_of_is_unchanged(self):
        self.assertEqual(self.gate("nobody" + D)["level"], 3)
        self.assertIsNone(auth._external_record("nobody" + D))

    def test_someone_added_again_beside_their_removed_row_is_let_in(self):
        self.person("old", "again" + D, removed=True)
        self.person("new", "again" + D)
        self.assertEqual(self.gate("again" + D)["email"], "again" + D)

    def test_a_live_row_that_says_left_keeps_its_own_sentence(self):
        self.person("old", "left" + D, removed=True)
        self.person("new", "left" + D, status="offboarded")
        self.assertIn("ended when you left", self.refusal("left" + D).detail)

    def test_an_act_as_session_already_running_is_the_actors_to_end(self):
        self.person("p1", "removed" + D, removed=True)
        out = self.gate("removed" + D, acting_as=True, real_email="admin" + D)
        self.assertEqual(out["email"], "removed" + D)

    def test_a_removed_guest_is_refused_by_the_guests_rule_act_as_included(self):
        self.person("g1", "guest@outside.example", kind="guest", removed=True)
        for extra in ({}, {"acting_as": True, "real_email": "admin" + D}):
            e = self.refusal("guest@outside.example", **extra)
            self.assertEqual(e.status_code, 403)
            self.assertIn("external access", e.detail)


if __name__ == "__main__":
    unittest.main()
