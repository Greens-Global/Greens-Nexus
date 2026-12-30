"""The job's History and removing a photo (12/29/2026; routers/construction.py).

Pins: what was done on a job is read back by the people who review it, newest
first, in words with US dates, a page at a time and for one record; a row that
carries dollars is for cost viewers only; a job photo is removed by its
uploader within 24 hours or by a manager with a reason, never when it is
printed in a published report or proves a verified punch item - and each
refusal says what is true.

Run: python -m pytest test_construction_r3_a_history.py -q -p no:cacheprovider
"""
import os
import tempfile
from datetime import datetime, timedelta, timezone
from unittest import mock

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.pop("ANTHROPIC_API_KEY", None)

from sqlalchemy import event  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import routers.construction as RC  # noqa: E402
from construction_jobs_testkit import CREW, CREW2, MGR_A, MGR_A2, JobsBase, iso  # noqa: E402

P = "/construction/projects"


def ago(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


class Base(JobsBase):
    tmp_db = _DB

    def act(self, i, kind, typ, detail="", at=None, entity_id="", actor=MGR_A):
        self.db.add(models.ConstructionActivity(id=f"a{i}", project_id="pa", entity_kind=kind, entity_id=entity_id or "pa",
                                                type=typ, actor_email=actor, at=at or ago(minutes=100 - i), detail=detail))
        self.db.commit()

    def history(self, query=""):
        r = self.client.get(f"{P}/pa/activity{query}")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()


class History(Base):
    def test_what_was_done_is_read_back_in_words(self):
        self.as_(MGR_A)
        self.assertEqual(self.client.patch(f"{P}/pa", json={"target_finish_on": "2027-03-01", "phase": "Framing"}).status_code, 200)
        r = self.client.patch(f"{P}/pa", json={"target_finish_on": "2027-04-15", "change_reason": "steel is late"})
        self.assertEqual(r.status_code, 200, r.text)
        self.as_(CREW)
        lid = self.client.post(f"{P}/pa/logs", json={"notes_raw": "poured", "log_date": "2026-12-01"}).json()["id"]
        self.client.post(f"/construction/logs/{lid}/submit", json={})
        self.as_(MGR_A)
        self.client.post(f"/construction/logs/{lid}/review", json={"decision": "needs_info", "note": "which bay?"})
        self.client.post(f"{P}/pa/register/rfis", json={"subject": "Slab thickness"})
        self.act(90, "project", "edited", "manager_emails, target_finish_on")       # as it was written before
        self.act(91, "report", "generated", "week of 2026-12-21", actor="")
        self.act(92, "commitment", "commitment_changed", "SC-001 $10,000.00 to $12,500.00: added bay", entity_id="c1")
        self.act(93, "change_order", "sub_applied", "CO-001 approved: SC-001 Gates Inc. $10,000.00 to $12,500.00", entity_id="o1")
        texts = [x["text"] for x in self.history()["rows"]]
        for want in ("Edited the job: changed Phase, Target Finish",
                     "Moved the target finish from 03/01/2027 to 04/15/2027: steel is late",
                     "Filed the daily log for 12/01/2026 - notes only",
                     "Sent the daily log for 12/01/2026 back: which bay?",
                     "Added an RFI: RFI-001 Slab thickness",
                     "Edited the job: changed Managers, Target Finish",
                     "Drafted the weekly report, week of 12/21/2026",
                     "Commitment SC-001 $10,000.00 to $12,500.00: added bay",
                     "CO-001 approved: SC-001 Gates Inc. $10,000.00 to $12,500.00"):
            self.assertIn(want, texts)
        self.assertFalse([t for t in texts if "2026-12" in t or "2027-0" in t], texts)       # never an ISO day
        rows = self.history()["rows"]
        self.assertEqual([r["at"] for r in rows], sorted((r["at"] for r in rows), reverse=True))
        who = {r["text"]: r["actorName"] for r in rows}
        self.assertEqual((who["Added an RFI: RFI-001 Slab thickness"], who["Drafted the weekly report, week of 12/21/2026"]),
                         ("Mgr Person", "Nexus"))
        self.assertEqual({"id", "at", "actorName", "text", "entity", "entityId"}, set(rows[0]))

    def test_a_page_at_a_time_and_one_record(self):
        for i in range(7):
            self.act(i, "rfi", "edited", "status", entity_id="q1" if i % 2 else "q2")
        self.as_(MGR_A)
        first = self.history("?limit=3")
        self.assertEqual(([r["id"] for r in first["rows"]], first["more"]), (["a6", "a5", "a4"], True))
        rest = self.history(f"?limit=10&before={first['rows'][-1]['at'].replace('+', '%2B')}")
        self.assertEqual(([r["id"] for r in rest["rows"]], rest["more"]), (["a3", "a2", "a1", "a0"], False))
        self.assertEqual([r["id"] for r in self.history("?entity_id=q1")["rows"]], ["a5", "a3", "a1"])
        # Rows written at the same instant come together: "before" never skips one.
        same = ago(minutes=500)
        for i in (20, 21, 22):
            self.act(i, "log", "submitted", at=same)
        got = self.history("?limit=8")
        self.assertEqual((len(got["rows"]), got["more"]), (10, False))

    def test_it_is_for_the_people_who_review_the_job_and_costs_three_statements(self):
        self.act(1, "project", "edited", "phase")
        self.as_(CREW)
        self.assertEqual(self.client.get(f"{P}/pa/activity").status_code, 403)
        self.as_(MGR_A)
        self.history()
        n = []
        seen = lambda *a: n.append(1)   # noqa: E731
        for i in range(2, 40):
            self.act(i, "log", "submitted", entity_id=f"l{i}")
        self.history()
        event.listen(database.engine, "before_cursor_execute", seen)
        try:
            self.history()
        finally:
            event.remove(database.engine, "before_cursor_execute", seen)
        many = len(n)
        self.assertLessEqual(many, 8)

    def test_a_row_that_carries_dollars_is_for_cost_viewers(self):
        self.act(1, "commitment", "commitment_changed", "raised from $10,000.00 to $12,500.00")
        self.act(2, "budget_line", "budget_line_changed", "$4,000.00")
        self.act(3, "change_order", "applied", "CO-001 signed: contract $1.00 -> $2.00")
        self.act(4, "project", "budget_lines_added", "3 lines, $9,000.00")
        self.act(5, "change_order", "sent", "CO-001 sent to the owner for $2,500.00")
        self.act(6, "project", "edited", "phase")
        self.as_(MGR_A)
        self.assertEqual(len(self.history()["rows"]), 6)
        with mock.patch.object(RC, "_may_see_cost", return_value=False):
            rows = self.history()["rows"]
        self.assertEqual([r["id"] for r in rows], ["a6", "a5"])
        self.assertNotIn("$", str(rows))
        self.assertIn("an amount", rows[1]["text"])


class Photos(Base):
    def photo(self, mid, by=CREW, age_hours=1, **kw):
        self.db.add(models.ConstructionMedia(id=mid, project_id="pa", daily_log_id=kw.pop("log", ""), kind=kw.pop("kind", "photo"),
                                             url=f"https://x/{mid}.jpg", uploaded_by=by, uploaded_at=ago(hours=age_hours),
                                             deleted_at="", duplicate_of="", **kw))
        self.db.commit()

    def remove(self, mid, who, reason=""):
        self.as_(who)
        return self.client.delete(f"/construction/media/{mid}" + (f"?reason={reason}" if reason else ""))

    def test_a_job_photo_added_by_mistake_can_be_removed(self):
        self.photo("m1")
        self.photo("m2", age_hours=30)
        self.photo("m3", age_hours=30)
        r = self.remove("m1", CREW2)
        self.assertEqual((r.status_code, r.json()["detail"]), (403, "You can only remove a photo you added."))
        self.assertEqual(self.remove("m1", CREW).status_code, 204)                      # its uploader, within 24 hours
        late = self.remove("m2", CREW)
        self.assertEqual(late.status_code, 403)
        self.assertIn("24 hours", late.json()["detail"])
        self.assertEqual(self.remove("m2", MGR_A).status_code, 422)                     # a manager says why
        self.assertEqual(self.remove("m2", MGR_A, "wrong%20job").status_code, 204)
        self.assertEqual(self.remove("m3", MGR_A2, "x" * 501).status_code, 422)
        self.assertTrue(self.fresh(models.ConstructionMedia, "m2").deleted_at)          # kept, never erased
        act = self.db.query(models.ConstructionActivity).filter_by(entity_id="m2", type="deleted").one()
        self.assertEqual(act.detail, "wrong job")

    def test_what_is_printed_or_proves_a_verified_item_stays_and_says_so(self):
        self.photo("m1")
        self.photo("m2")
        self.photo("m3")
        self.photo("d1", kind="drawing")
        self.db.add(models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-14", version=1,
                                                    status="published", deleted_at="", media_ids=["m1"]))
        self.db.add(models.ConstructionPunchMeta(task_id="t1", project_id="pa", done_media_id="m2", verified_at=iso(),
                                                 verified_by=MGR_A))
        self.db.add(models.ConstructionPunchMeta(task_id="t2", project_id="pa", done_media_id="m3", verified_at=""))
        self.db.commit()
        for mid, words in (("m1", "published weekly report"), ("m2", "punch item that was verified"), ("d1", "Drawings tab")):
            for who in (CREW, MGR_A):
                r = self.remove(mid, who, "mistake")
                self.assertEqual(r.status_code, 409, (mid, who))
                self.assertIn(words, r.json()["detail"])
                self.assertNotIn("daily log", r.json()["detail"])
        self.assertEqual(self.remove("m3", CREW).status_code, 204)                      # Done, not verified yet

    def test_a_daily_logs_photo_keeps_its_rule(self):
        self.db.add(models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-12-01", author_email=CREW,
                                                status="submitted", submitted_at=iso(), notes_raw="x", deleted_at=""))
        self.photo("m1", log="l1")
        for who in (CREW, MGR_A):
            r = self.remove("m1", who, "mistake")
            self.assertEqual(r.status_code, 409)
            self.assertIn("submitted daily log", r.json()["detail"])


if __name__ == "__main__":
    import unittest
    unittest.main()
