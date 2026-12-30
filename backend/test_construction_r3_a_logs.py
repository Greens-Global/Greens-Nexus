"""Daily logs, the 12/29/2026 build (routers/construction.py).

Pins: a log is never dated after the jobsite's today; one draft per person and
day (a second start answers with the first); a draft never submitted can be
discarded by its author; a save over somebody else's save is a 409 that carries
the saved log, and a person's own queued saves never conflict; a manager's own
log is approved as it is filed and rings nobody; figures are real numbers in
range; the list answers the last 60 days; every body is typed.

Run: python -m pytest test_construction_r3_a_logs.py -q -p no:cacheprovider
"""
import os
import tempfile
from datetime import timedelta

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.pop("ANTHROPIC_API_KEY", None)

import construction_company  # noqa: E402
import models  # noqa: E402
from construction_jobs_testkit import ADMIN, CREW, CREW2, MGR_A, MGR_A2, JobsBase, iso  # noqa: E402

P = "/construction/projects"
L = "/construction/logs"


class Base(JobsBase):
    tmp_db = _DB

    def setUp(self):
        super().setUp()
        self.today = construction_company.local_today(self.db, self.db.get(models.ConstructionProject, "pa"))

    def day(self, back=0):
        return (self.today - timedelta(days=back)).isoformat()

    def start(self, who=CREW, **body):
        self.as_(who)
        return self.client.post(f"{P}/pa/logs", json=body)

    def bells(self, kind):
        self.db.expire_all()
        N = models.NexusNotification
        return [b for b in self.db.query(N).filter(N.type == f"construction_{kind}").all() if not b.actioned]

    def raw(self, method, url, text):
        return self.client.request(method, url, content=text, headers={"content-type": "application/json"})


class Dates(Base):
    def test_a_log_is_never_dated_after_today(self):
        r = self.start(log_date=self.day(-1))
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "A log cannot be dated after today."))
        self.assertEqual(self.start(log_date=self.day(2)).status_code, 201)       # an earlier day is owed
        lid = self.start(notes_raw="x").json()["id"]
        self.assertEqual(self.client.patch(f"{L}/{lid}", json={"log_date": self.day(-3)}).status_code, 422)
        self.assertEqual(self.start(log_date="2026-02-30").status_code, 422)

    def test_the_list_is_the_last_60_days_unless_asked(self):
        for i, back in enumerate((1, 59, 61, 200)):
            self.db.add(models.ConstructionDailyLog(id=f"l{i}", project_id="pa", log_date=self.day(back), author_email=CREW,
                                                    status="submitted", notes_raw="x", deleted_at="", created_at=iso()))
        self.db.commit()
        self.as_(MGR_A)
        self.assertEqual([x["id"] for x in self.client.get(f"{P}/pa/logs").json()], ["l0", "l1"])
        older = self.client.get(f"{P}/pa/logs?date_from={self.day(100)}").json()
        self.assertEqual([x["id"] for x in older], ["l0", "l1", "l2"])
        self.assertEqual(self.client.get(f"{P}/pa/logs?date_from=last-year").status_code, 422)


class OneDraft(Base):
    def test_a_second_start_answers_with_the_first(self):
        first = self.start(id="log-phone-0001", notes_raw="first").json()
        again = self.start(id="log-laptop-0002")
        self.assertEqual((again.status_code, again.json()["id"]), (201, first["id"]))
        self.db.query(models.ConstructionDailyLog).filter_by(id=first["id"]).update({"author_email": CREW.upper()})
        self.db.commit()
        self.assertEqual(self.start().json()["id"], first["id"])                 # whatever the address's case
        self.assertEqual(self.db.query(models.ConstructionDailyLog).count(), 1)
        self.assertNotEqual(self.start(who=CREW2).json()["id"], first["id"])     # each person their own
        self.assertNotEqual(self.start(log_date=self.day(1)).json()["id"], first["id"])


class Discard(Base):
    def test_the_author_discards_a_draft_that_was_never_submitted(self):
        lid = self.start(notes_raw="oops").json()["id"]
        self.db.add(models.ConstructionMedia(id="m1", project_id="pa", daily_log_id=lid, kind="photo", url="u",
                                             uploaded_by=CREW, uploaded_at=iso(), deleted_at="", duplicate_of=""))
        self.db.commit()
        self.as_(CREW2)
        self.assertEqual(self.client.delete(f"{L}/{lid}").status_code, 403)
        self.as_(MGR_A)
        self.assertEqual(self.client.delete(f"{L}/{lid}").status_code, 403)       # the author's alone
        self.as_(CREW)
        self.assertEqual(self.client.delete(f"{L}/{lid}").status_code, 204)
        self.assertEqual(self.client.delete(f"{L}/{lid}").status_code, 204)       # asked twice, the same
        self.assertTrue(self.fresh(models.ConstructionDailyLog, lid).deleted_at)  # kept, not erased
        self.assertTrue(self.fresh(models.ConstructionMedia, "m1").deleted_at)
        self.assertEqual(self.client.get(f"{P}/pa/logs").json(), [])
        self.assertNotEqual(self.start().json()["id"], lid)                       # the day starts clean
        act = self.db.query(models.ConstructionActivity).filter_by(entity_id=lid, type="discarded").all()
        self.assertEqual(len(act), 1)

    def test_a_log_that_was_submitted_is_the_days_record(self):
        lid = self.start(notes_raw="done").json()["id"]
        self.assertEqual(self.client.post(f"{L}/{lid}/submit", json={}).status_code, 200)
        r = self.client.delete(f"{L}/{lid}")
        self.assertEqual(r.status_code, 409)
        self.assertIn("kept", r.json()["detail"])
        # Sent back is a draft again in all but name - and it was in front of a reviewer.
        self.as_(MGR_A)
        self.client.post(f"{L}/{lid}/review", json={"decision": "needs_info", "note": "which bay?"})
        self.as_(CREW)
        self.assertEqual(self.client.delete(f"{L}/{lid}").status_code, 409)


class SavedSince(Base):
    def test_somebody_elses_save_is_a_conflict_that_carries_the_saved_log(self):
        log = self.start(notes_raw="mine").json()
        opened = log["modifiedAt"]
        self.assertTrue(opened)
        self.as_(MGR_A)                                   # a reviewer fixes the crew count meanwhile
        self.assertEqual(self.client.patch(f"{L}/{log['id']}", json={"crew_size": 6}).status_code, 200)
        self.as_(CREW)
        r = self.client.patch(f"{L}/{log['id']}", json={"notes_raw": "mine, later", "expected_modified_at": opened})
        self.assertEqual(r.status_code, 409)
        body = r.json()["detail"]
        self.assertIn("Someone else changed this log", body["message"])
        self.assertEqual((body["log"]["crewSize"], body["log"]["notes"]), (6, "mine"))
        self.assertEqual(self.fresh(models.ConstructionDailyLog, log["id"]).notes_raw, "mine")
        keep = self.client.patch(f"{L}/{log['id']}", json={"notes_raw": "mine, later", "expected_modified_at": body["modifiedAt"]})
        self.assertEqual((keep.status_code, keep.json()["crewSize"], keep.json()["notes"]), (200, 6, "mine, later"))

    def test_a_persons_own_queued_saves_never_conflict(self):
        log = self.start().json()
        for text in ("one", "two", "three"):               # an outbox, each with the stamp the sheet opened with
            r = self.client.patch(f"{L}/{log['id']}", json={"notes_raw": text, "expected_modified_at": log["modifiedAt"]})
            self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["notes"], "three")
        self.assertEqual(self.client.patch(f"{L}/{log['id']}", json={"notes_raw": "four"}).status_code, 200)   # nothing sent: as before


class ManagersOwnLog(Base):
    def test_it_is_approved_as_it_is_filed_and_rings_nobody(self):
        job = self.db.get(models.ConstructionProject, "pa")
        job.manager_emails = [MGR_A, MGR_A2]
        self.db.commit()
        lid = self.start(who=MGR_A, notes_raw="walked the site").json()["id"]
        out = self.client.post(f"{L}/{lid}/submit", json={"signed_name": "Mgr Person"}).json()
        self.assertEqual((out["status"], out["reviewedBy"], out["reviewNote"]), ("approved", MGR_A, "Filed by a job manager"))
        self.assertTrue(out["reviewedAt"] and out["submittedAt"])
        self.assertEqual(self.bells("log_submitted"), [])
        self.assertEqual(self.client.get("/construction/review-queue").json(), [])
        self.as_(MGR_A2)
        self.assertEqual(self.client.get("/construction/review-queue").json(), [])
        self.assertEqual(self.client.get("/construction/overview").json()["pendingReview"], 0)
        # Another manager may still reopen it, with a reason; it then waits for a second person.
        self.assertEqual(self.client.post(f"{L}/{lid}/reopen", json={"reason": "wrong crew count"}).status_code, 200)
        self.assertEqual([x["id"] for x in self.client.get("/construction/review-queue").json()], [lid])

    def test_the_crews_log_still_goes_to_review(self):
        lid = self.start(notes_raw="formed the footing").json()["id"]
        out = self.client.post(f"{L}/{lid}/submit", json={}).json()
        self.assertEqual((out["status"], out["reviewedBy"]), ("submitted", ""))
        self.assertEqual([b.recipient for b in self.bells("log_submitted")], [MGR_A])

    def test_an_administrator_filing_for_someone_does_not_approve_it(self):
        lid = self.start(notes_raw="x").json()["id"]
        self.as_(ADMIN)
        out = self.client.post(f"{L}/{lid}/submit", json={}).json()
        self.assertEqual(out["status"], "submitted")


class Figures(Base):
    def test_a_figure_is_a_real_number_in_range(self):
        lid = self.start(notes_raw="x").json()["id"]
        for text in ('{"hours_worked": Infinity}', '{"temperature_f": NaN}', '{"delays": [{"cause": "weather", "hours": Infinity}]}'):
            r = self.raw("PATCH", f"{L}/{lid}", text)
            self.assertEqual(r.status_code, 422, text)
            self.assertIn("not a number", r.json()["detail"])
        for body, words in (({"crew_size": 1000}, "Crew size"), ({"crew_size": -1}, "Crew size"),
                            ({"crew_size": 2, "hours_worked": 49}, "24 a person"), ({"hours_worked": -1}, "24 a person"),
                            ({"temperature_f": 900}, "temperature")):
            r = self.client.patch(f"{L}/{lid}", json=body)
            self.assertEqual(r.status_code, 422, body)
            self.assertIn(words, r.json()["detail"])
        ok = self.client.patch(f"{L}/{lid}", json={"crew_size": 2, "hours_worked": 16, "temperature_f": 71.5})
        self.assertEqual((ok.status_code, ok.json()["hoursWorked"]), (200, 16))
        # The hours are held against the crew already saved.
        self.assertEqual(self.client.patch(f"{L}/{lid}", json={"hours_worked": 48.5}).status_code, 422)
        self.as_(MGR_A)
        self.assertEqual(self.client.get(f"{P}/pa/logs").status_code, 200)
        self.assertEqual(self.client.get("/construction/review-queue").status_code, 200)

    def test_a_point_off_the_map_is_dropped_never_refused(self):
        r = self.start(notes_raw="x", gps_latitude=500, gps_longitude=10)
        self.assertEqual(r.status_code, 201, r.text)
        row = self.fresh(models.ConstructionDailyLog, r.json()["id"])
        self.assertEqual((row.gps_latitude, row.gps_longitude), (0.0, 0.0))

    def test_text_has_a_length(self):
        lid = self.start().json()["id"]
        self.assertEqual(self.client.patch(f"{L}/{lid}", json={"notes_raw": "x" * 20_001}).status_code, 422)
        self.assertEqual(self.client.patch(f"{L}/{lid}", json={"notes_raw": "x" * 20_000}).status_code, 200)


class TypedBodies(Base):
    def test_a_review_note_that_is_not_words_is_refused_not_a_server_error(self):
        lid = self.start(notes_raw="x").json()["id"]
        self.client.post(f"{L}/{lid}/submit", json={})
        self.as_(MGR_A)
        for body in ({"decision": "needs_info", "note": 5}, {"decision": "approve", "note": ["a"]}, {"decision": "maybe"},
                     {"decision": "needs_info", "note": "  "}):
            self.assertEqual(self.client.post(f"{L}/{lid}/review", json=body).status_code, 422, body)
        self.assertEqual(self.fresh(models.ConstructionDailyLog, lid).status, "submitted")
        self.assertEqual(self.client.post(f"{L}/{lid}/review", json={"decision": "approve"}).status_code, 200)
        self.assertEqual(self.client.post(f"{L}/{lid}/reopen", json={"reason": ["x"]}).status_code, 422)
        self.assertEqual(self.client.post(f"{L}/{lid}/reopen", json={"reason": "wrong day"}).status_code, 200)


if __name__ == "__main__":
    import unittest
    unittest.main()
