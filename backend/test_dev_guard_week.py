"""The dev bar's count (Neil, 12/21/2026: alerts held back "this week"):
sends to people in the last 7 days only - never a refused outside write."""
import unittest
from datetime import datetime, timezone

import _testdb  # noqa: F401 - a throwaway database, before `database` is imported

import database
import models
from routers.dev_guard import alerts_this_week

NOW = datetime(2026, 12, 21, 20, 0, tzinfo=timezone.utc)


class AlertsThisWeek(unittest.TestCase):
    def setUp(self):
        database.Base.metadata.create_all(bind=database.engine)
        self.db = database.SessionLocal()
        self.db.query(models.DevGuardSkip).delete()
        for i, (at, kind) in enumerate([
            ("2026-12-20T10:00:00+00:00", "email"),
            ("2026-12-19T10:00:00+00:00", "teams"),
            ("2026-12-15T10:00:00+00:00", "push"),
            ("2026-12-20T10:00:00+00:00", "cubby"),    # a refused write, not an alert
            ("2026-12-10T10:00:00+00:00", "email"),    # older than a week
        ]):
            self.db.add(models.DevGuardSkip(id=f"s{i}", at=at, kind=kind))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_counts_alerts_from_the_last_seven_days_only(self):
        self.assertEqual(alerts_this_week(self.db, NOW), 3)


if __name__ == "__main__":
    unittest.main()
