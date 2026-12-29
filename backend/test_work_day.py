"""People > Work Logs: what a person closed on each day (Neil, 12/27/2026:
"show the tasks and tickets closed on that day ... simply and in a good
summary") - work_day.py, read by GET /hr/employees/{id}/bod.

Pins:
  * a task is the person's when THEY ticked it - never an assignee somebody
    else ticked it for - on the day it was on THEIR clock, and only while it
    is still completed;
  * a ticket is theirs when they are its assignee and it is resolved or
    closed; an Ask HR ticket is never there, not even as a count;
  * a thing is NAMED only where the reader could open it in its own module -
    the rest are counted;
  * the posts come back as before, with `closed` beside them.

Run: python -m pytest test_work_day.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import models                                   # noqa: E402
import work_day                                 # noqa: E402
from construction_jobs_testkit import A, ADMIN, CREW, CREW2, MGR_A, JobsBase  # noqa: E402

DAY = "2026-12-22"
EVENING = "2026-12-23T02:00:00+00:00"           # 6:00 PM on 12/22 in California


class WorkDay(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self.db.query(models.TimeBod).delete()
        self.n = 0

    def task(self, title, ticked_by=CREW, at=EVENING, done=True, **kw):
        self.n += 1
        tid = f"t{self.n}"
        self.db.add(models.Task(id=tid, code=f"TASK-{self.n}", title=title, assignee_email=CREW, assignee_emails=[CREW],
                                completed=done, completed_at=at if done else "", created_at=at, modified_at=at,
                                created_by=kw.pop("created_by", CREW), **kw))
        self.db.add(models.TaskActivity(id=f"a{self.n}", entity_kind="task", entity_id=tid, type="completed",
                                        actor_email=ticked_by, at=at))
        return tid

    def ticket(self, code, subject, status="closed", **kw):
        self.db.add(models.TaskTicket(id=code, code=code, subject=subject, status=status, assignee_email=CREW,
                                      requester_email=MGR_A, company_id=A, created_at=EVENING,
                                      resolved_at=EVENING if status in ("resolved", "closed") else "", **kw))

    def seed(self):
        self.task("Walk the lot")
        self.task("Private errand", access_level="private", owner_email=MGR_A, created_by=MGR_A)
        self.task("Ticked by the manager", ticked_by=MGR_A)
        self.task("Ticked, then reopened", done=False)
        self.ticket("TKT-1", "Gate keypad")
        self.ticket("TKT-2", "Still open", status="open")
        self.ticket("TKT-3", "Ask HR about leave", confidential_desk="hr")
        self.db.commit()

    def test_counts_what_they_ticked_on_their_own_day(self):
        self.seed()
        out = work_day.closed_by_day(self.db, {"email": ADMIN, "role": "owner", "level": 5}, CREW, "2026-12-20", "2026-12-26")
        # 02:00 UTC on 12/23 is the evening of 12/22 for them - that is the day.
        self.assertEqual(list(out), [DAY])
        day = out[DAY]
        self.assertEqual(day["taskCount"], 2)
        self.assertEqual(sorted(t["title"] for t in day["tasks"]), ["Private errand", "Walk the lot"])
        self.assertEqual(day["ticketCount"], 1)
        self.assertEqual([k["subject"] for k in day["tickets"]], ["Gate keypad"])

    def test_names_only_what_the_reader_could_open(self):
        self.seed()
        reader = {"email": CREW2, "role": "employee", "level": 1}
        day = work_day.closed_by_day(self.db, reader, CREW, DAY, DAY)[DAY]
        self.assertEqual(day["taskCount"], 2)
        self.assertEqual([t["title"] for t in day["tasks"]], ["Walk the lot"])      # the private one is counted, not named
        self.assertEqual(day["ticketCount"], 1)
        self.assertEqual(day["tickets"], [])                                          # not on the desk, not on the ticket

    def test_an_ask_hr_ticket_is_never_there(self):
        self.ticket("TKT-9", "Ask HR about pay", confidential_desk="hr")
        self.db.commit()
        out = work_day.closed_by_day(self.db, {"email": ADMIN, "role": "owner", "level": 5}, CREW, DAY, DAY)
        self.assertEqual(out, {})

    def test_outside_the_range_or_no_email_is_nothing(self):
        self.seed()
        admin = {"email": ADMIN, "role": "owner", "level": 5}
        self.assertEqual(work_day.closed_by_day(self.db, admin, CREW, "2026-12-23", "2026-12-26"), {})
        self.assertEqual(work_day.closed_by_day(self.db, admin, "", DAY, DAY), {})

    def test_the_work_log_read_carries_it_beside_the_posts(self):
        self.seed()
        self.db.add(models.TimeBod(id="b1", employee_email=CREW, kind="bod", local_date=DAY, message="Open the office",
                                   created_at="2026-12-22T16:00:00+00:00"))
        self.db.commit()
        self.as_(ADMIN)
        r = self.client.get(f"/hr/employees/e-{CREW}/bod?start=2026-12-20&end=2026-12-26")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual([p["message"] for p in body["logs"]], ["Open the office"])
        self.assertEqual(body["closed"][DAY]["taskCount"], 2)
        self.assertEqual(body["closed"][DAY]["ticketCount"], 1)


if __name__ == "__main__":
    import unittest
    unittest.main()
