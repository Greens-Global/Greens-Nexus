"""A portfolio is its owner's and a Manager's to rename, re-file or bin
(Neil, 12/16/2026). Until then anyone in Tasks could rename or delete anyone's
portfolio. Which projects sit in it is not part of the rule.

Run with: python -m unittest test_portfolio_owner -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers.task_util import gen_id, now_iso  # noqa: E402
from routers.task_projects import (  # noqa: E402
    PortfolioBody, create_portfolio, update_portfolio, delete_portfolio, portfolio_to_dict,
)

OWNER = {"email": "owner@greensglobal.com", "level": 1}
OTHER = {"email": "other@greensglobal.com", "level": 1}
MANAGER = {"email": "manager@greensglobal.com", "level": 3}


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(f"{__name__} must run on its own: python -m unittest {__name__}")


_assert_isolated()


class PortfolioOwnerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()

    def setUp(self):
        _assert_isolated()
        self.db = database.SessionLocal()
        self.db.query(models.TaskPortfolio).delete()
        self.db.query(models.TaskProject).delete()
        self.db.commit()
        made = create_portfolio(PortfolioBody(name="Storage Sites"), user=OWNER, db=self.db)
        self.pid = made["id"]
        now = now_iso()
        self.project = models.TaskProject(id=gen_id(), name="Gate Repairs", owner_email=OTHER["email"],
                                          created_at=now, modified_at=now)
        self.db.add(self.project)
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _row(self):
        self.db.expire_all()
        return self.db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == self.pid).first()

    def _refused(self, call):
        with self.assertRaises(HTTPException) as caught:
            call()
        self.assertEqual(caught.exception.status_code, 403)
        self.assertIn("owner or a Manager", caught.exception.detail)

    def test_someone_else_cannot_rename_it(self):
        self._refused(lambda: update_portfolio(self.pid, PortfolioBody(name="Mine Now"), user=OTHER, db=self.db))
        self.assertEqual(self._row().name, "Storage Sites")

    def test_someone_else_cannot_take_it_over_archive_it_or_move_it(self):
        for body in (PortfolioBody(owner_email=OTHER["email"]), PortfolioBody(archived=True),
                     PortfolioBody(description="Changed")):
            self._refused(lambda b=body: update_portfolio(self.pid, b, user=OTHER, db=self.db))
        row = self._row()
        self.assertEqual(row.owner_email, OWNER["email"])
        self.assertFalse(row.archived)

    def test_someone_else_cannot_bin_it(self):
        self._refused(lambda: delete_portfolio(self.pid, user=OTHER, db=self.db))
        self.assertIsNotNone(self._row())

    def test_the_owner_renames_and_bins_it(self):
        update_portfolio(self.pid, PortfolioBody(name="Storage Sites West"), user=OWNER, db=self.db)
        self.assertEqual(self._row().name, "Storage Sites West")
        delete_portfolio(self.pid, user=OWNER, db=self.db)
        self.assertIsNone(self._row())          # binned rows are hidden from every read

    def test_a_manager_renames_and_bins_it(self):
        update_portfolio(self.pid, PortfolioBody(name="Renamed by a Manager"), user=MANAGER, db=self.db)
        self.assertEqual(self._row().name, "Renamed by a Manager")
        delete_portfolio(self.pid, user=MANAGER, db=self.db)
        self.assertIsNone(self._row())

    def test_filing_a_project_in_it_stays_open_to_others(self):
        out = update_portfolio(self.pid, PortfolioBody(project_ids=[self.project.id]), user=OTHER, db=self.db)
        self.assertEqual(out["projectIds"], [self.project.id])

    def test_the_edit_form_sending_every_field_back_unchanged_is_not_a_change(self):
        row = self._row()
        body = PortfolioBody(name=row.name, description=row.description or "", color=row.color or "",
                             owner_email=row.owner_email.upper(), parent_id="", project_ids=[self.project.id])
        out = update_portfolio(self.pid, body, user=OTHER, db=self.db)
        self.assertEqual(out["projectIds"], [self.project.id])
        self.assertEqual(self._row().name, "Storage Sites")

    def test_with_nobody_named_the_person_who_made_it_is_the_owner(self):
        row = self._row()
        row.owner_email = ""
        row.created_by = OTHER["email"]
        self.db.commit()
        update_portfolio(self.pid, PortfolioBody(name="Made by Other"), user=OTHER, db=self.db)
        self._refused(lambda: update_portfolio(self.pid, PortfolioBody(name="No"), user=OWNER, db=self.db))

    def test_the_screen_is_told_who_made_it(self):
        # The Edit button reads the same fallback (tasks/portfolioAccess.js).
        row = self._row()
        row.owner_email = ""
        row.created_by = OTHER["email"]
        self.db.commit()
        out = portfolio_to_dict(self._row())
        self.assertFalse(out["ownerId"])
        self.assertEqual(out["createdBy"], OTHER["email"])


if __name__ == "__main__":
    unittest.main()
