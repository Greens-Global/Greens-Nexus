"""The day someone left, on the company's clock (People review, 12/29/2026).

  * `exit_statement._left_entry` returns the NEWEST status-log entry that
    marked them Left. The log is newest first, and walked backward a rehire
    who left again was given their first leaving's last day.
  * A notice handed on to a leaver's backup says the day they left: the last
    day on their record, else today where the company works - never the UTC
    date, a day ahead from 4 PM Pacific.
  * The clear-up task a handover makes is due a week from the company's
    today, not the server's.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_leaving_days.py -q
"""
import atexit
import os
import tempfile
import unittest
import uuid
from datetime import date

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import exit_statement  # noqa: E402
import hr_checklists  # noqa: E402
import hr_life_events  # noqa: E402
import leaver_asks  # noqa: E402
from routers import task_projects  # noqa: E402

N = models.NexusNotification
LEAVER, BACK = "leaver.days@example.com", "back.days@example.com"
# Newest first, as every writer keeps it.
TWICE = [{"from": "active", "to": "offboarded", "effectiveDate": "2026-12-11", "at": "2026-12-12T15:00:00+00:00"},
         {"from": "offboarded", "to": "active", "effectiveDate": "", "at": "2026-06-01T15:00:00+00:00"},
         {"from": "active", "to": "offboarded", "effectiveDate": "2025-03-31", "at": "2025-04-01T15:00:00+00:00"}]


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.NexusEmployee, models.HrLifeEvent, models.Task, models.TaskProject):
            self.db.query(m).delete()
        self.db.commit()

    def person(self, email, first, status="active", log=None):
        p = models.NexusEmployee(id=str(uuid.uuid4()), work_email=email, first_name=first, last_name="Days",
                                 display_name=f"{first} Days", status=status, status_log=log or [])
        self.db.add(p)
        self.db.commit()
        return p

    def patch(self, obj, name, value):
        self.addCleanup(setattr, obj, name, getattr(obj, name))
        setattr(obj, name, value)


class TheLatestLeaving(Base):
    def test_the_newest_left_entry_wins(self):
        emp = self.person(LEAVER, "Lee", "offboarded", TWICE)
        self.assertEqual(exit_statement._left_entry(emp)["effectiveDate"], "2026-12-11")
        # With no separation event, the exit reads its last day from it.
        self.assertEqual(exit_statement.exit_of(self.db, emp)["lastDay"], "2026-12-11")

    def test_none_is_empty(self):
        self.assertEqual(exit_statement._left_entry(self.person(LEAVER, "Lee", "active", TWICE[1:2])), {})
        self.assertEqual(exit_statement._left_entry(self.person("x@example.com", "Ex")), {})


class TheDayOnAHandedOnNotice(Base):
    def _hand_on(self, emp):
        self.person(BACK, "Bea")
        self.db.add(N(id=str(uuid.uuid4()), type="custom_alert", recipient=LEAVER, title="Shift Request to Approve",
                      body="Line one", ref_id="shift-1", item_name="", requested_by="", action="", actioned=False,
                      read_by="", company="", created_at="2026-12-10T10:00:00+00:00", priority=1))
        self.db.commit()
        leaver_asks.hand_on(self.db, emp, BACK, "hr@example.com")
        self.db.commit()
        return self.db.query(N).filter(N.recipient == BACK).one().body

    def test_it_says_their_last_day(self):
        body = self._hand_on(self.person(LEAVER, "Lee", "offboarded", TWICE))
        self.assertTrue(body.endswith("Was waiting on Lee Days, who left on 12/11/2026."), body)

    def test_with_no_last_day_it_is_today_where_the_company_works(self):
        # 5 PM Pacific on 12/29 is already 12/30 in UTC: the notice says 12/29.
        self.patch(hr_life_events, "_today", lambda: "2026-12-29")
        body = self._hand_on(self.person(LEAVER, "Lee", "offboarded"))
        self.assertTrue(body.endswith("who left on 12/29/2026."), body)

    def test_a_date_that_is_not_one_reads_as_today(self):
        self.patch(hr_life_events, "_today", lambda: "2026-12-29")
        log = [{"to": "offboarded", "effectiveDate": "soon"}]
        self.assertEqual(leaver_asks._left_day(self.person(LEAVER, "Lee", "offboarded", log)), "2026-12-29")


class TheClearUpTask(Base):
    def test_it_is_due_a_week_from_the_companys_today(self):
        self.patch(hr_checklists, "_today", lambda: date(2026, 12, 29))
        self.person(LEAVER, "Lee", "offboarded")
        self.db.add(models.Task(id="t-held", title="Held", assignee_email=LEAVER, project_id="", parent_task_id="",
                                created_at="2026-12-01T00:00:00+00:00"))
        self.db.commit()
        out = task_projects.handover_person(self.db, LEAVER, BACK)
        self.db.commit()
        self.assertEqual(self.db.get(models.Task, out["taskId"]).due_on, "2027-01-05")


if __name__ == "__main__":
    unittest.main()
