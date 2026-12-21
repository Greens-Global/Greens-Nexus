"""Who may open dev (Neil, 12/18/2026, dev_access.py).

Only the `dev-access` grant opens the dev API - a 403, never a 401, for
anyone else; production and a laptop are never gated; the one-time pass makes
the Dev Access group from Build Mode's people and never runs twice.
"""
import os
import unittest
from unittest import mock

import _testdb  # noqa: F401 - a throwaway database, before `database` is imported

from fastapi import HTTPException

import auth
import database
import dev_access
import models

DEV = {"WEBSITE_SITE_NAME": "greens-nexus-api-dev"}
PROD = {"WEBSITE_SITE_NAME": "greens-nexus-api"}


def _level(levels):
    return mock.patch.object(auth, "_module_level", side_effect=lambda e, m, db: levels.get((e, m), 0))


class Gate(unittest.TestCase):
    def setUp(self):
        dev_access.invalidate()

    def test_dev_refuses_someone_without_the_grant_with_a_403(self):
        with mock.patch.dict(os.environ, DEV), _level({}):
            with self.assertRaises(HTTPException) as ctx:
                dev_access.check("guest@example.com")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("dev site", ctx.exception.detail)

    def test_dev_lets_the_grant_in_at_any_level(self):
        rank = auth._MODULE_LEVEL_RANK["viewer"]
        with mock.patch.dict(os.environ, DEV), _level({("it@example.com", "dev-access"): rank}):
            dev_access.check("it@example.com")

    def test_a_tier_alone_does_not_open_dev(self):
        with mock.patch.dict(os.environ, DEV), _level({("boss@example.com", "build-mode"): 3}):
            with self.assertRaises(HTTPException):
                dev_access.check("boss@example.com")

    def test_production_and_a_laptop_are_never_gated(self):
        for env in (PROD, {"WEBSITE_SITE_NAME": ""}):
            with mock.patch.dict(os.environ, env), _level({}):
                dev_access.check("anyone@example.com")


class Seed(unittest.TestCase):
    def setUp(self):
        models.Base.metadata.create_all(bind=database.engine)
        self.db = database.SessionLocal()
        for m in (models.NexusGroupMember, models.NexusGroup):
            self.db.query(m).delete()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == dev_access.MARK).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _group(self, gid, modules, people):
        self.db.add(models.NexusGroup(id=gid, name=gid, department="", allowed_modules=modules,
                                      created_by="t", created_at="", is_job_role=0, tier="",
                                      description="", company_id=""))
        for e in people:
            self.db.add(models.NexusGroupMember(group_id=gid, email=e, added_by="t", added_at=""))
        self.db.commit()

    def test_production_never_gets_the_group(self):
        self._group("bm", "build-mode:full", ["a@example.com"])
        for env in (PROD, {"WEBSITE_SITE_NAME": ""}):
            with mock.patch.dict(os.environ, env):
                self.assertIsNone(dev_access.apply_once(self.db))
        self.assertEqual(self.db.query(models.NexusGroup).count(), 1)

    def test_build_modes_people_get_dev_access_once(self):
        self._group("bm", "build-mode:full", ["a@example.com", "b@example.com"])
        with mock.patch.dict(os.environ, DEV):
            res = dev_access.apply_once(self.db)
        self.assertEqual(res["group"], "Dev Access")
        self.assertEqual(res["added"], ["a@example.com", "b@example.com"])
        g = self.db.query(models.NexusGroup).filter(models.NexusGroup.name == "Dev Access").one()
        self.assertEqual(g.allowed_modules, "dev-access:full")
        self.assertEqual(g.is_job_role, 0)
        with mock.patch.dict(os.environ, DEV):
            self.assertIsNone(dev_access.apply_once(self.db))   # the mark: never again

    def test_a_group_that_already_grants_it_is_left_alone(self):
        self._group("mine", "dev-access:viewer", ["c@example.com"])
        with mock.patch.dict(os.environ, DEV):
            res = dev_access.apply_once(self.db)
        self.assertEqual(res["group"], "")
        self.assertEqual(self.db.query(models.NexusGroup).count(), 1)


if __name__ == "__main__":
    unittest.main()
