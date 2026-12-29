"""Pushes to Intacct finish behind the person who pressed Push (12/29/2026,
ama_push_queue.py): the press answers at once, a line is Pushed only once
Intacct confirms, and nothing is ever sent twice - a restart included."""
import asyncio
import unittest
from unittest import mock

import test_accounting_ask_review as T  # binds the throwaway database first

import accounting_assumptions as assumptions
import ama_push_queue as q
import database
import intacct_client
import models

NOW = "/accounting/ask/reviews/push-now"


class QueueTests(T.PushPageTests):
    # Only this file's own tests: the borrowed class is here for its setup.
    def setUp(self):
        super().setUp()
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.started = []
        self._start, q.start = q.start, self.started.append
        db = database.SessionLocal()
        db.query(models.AccountingAmaPushJob).delete()
        db.commit()
        db.close()

    def tearDown(self):
        q.start = self._start
        super().tearDown()

    def _press(self, ids, **kw):
        r = self.client.post(NOW, json={"ids": ids, "background": True, **kw})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["job"]

    def _jobs(self):
        return self.client.get("/accounting/ask/push-jobs").json()["jobs"]

    def _one(self, model, id_):
        db = database.SessionLocal()
        try:
            return db.get(model, id_)
        finally:
            db.close()

    def _status(self, rid):
        return self._one(models.AccountingAmaLineReview, rid).reclass_status

    def _set(self, job_id, **kw):
        db = database.SessionLocal()
        j = db.get(models.AccountingAmaPushJob, job_id)
        for k, v in kw.items():
            setattr(j, k, v)
        db.commit()
        db.close()

    def _bells(self):
        db = database.SessionLocal()
        try:
            return [n.title for n in db.query(models.NexusNotification).filter(models.NexusNotification.title.like("Push To Intacct:%")).all()]
        finally:
            db.close()

    def test_the_press_answers_before_intacct_and_pushed_waits_for_the_read_back(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        self.assertEqual((self.started, self.fake.updates()), ([job["id"]], []))
        self.assertEqual(self._status(rv["id"]), "Pushing")
        ready = self.client.get("/accounting/ask/push-ready").json()["rows"]
        self.assertEqual([(r["id"], r["pushing"]) for r in ready], [(rv["id"], True)])
        # A second press is refused while the first is under way, however long it takes.
        db = database.SessionLocal()
        db.get(models.AccountingAmaLineReview, rv["id"]).push_started_at = "2026-01-01T00:00:00+00:00"
        db.commit()
        db.close()
        self.assertEqual(self.client.post(NOW, json={"ids": [rv["id"]], "background": True}).status_code, 409)
        asyncio.run(q.run(job["id"]))
        self.assertEqual((self._status(rv["id"]), len(self.fake.updates())), ("Pushed", 1))
        j = self._jobs()[0]
        self.assertEqual((j["state"], j["done"], [r["outcome"] for r in j["results"]]), ("done", 1, ["edited"]))
        self.assertEqual(self._bells(), [])
        self.assertTrue(self._history()["rows"][0]["mayUndo"])
        self.client.post(f"/accounting/ask/push-jobs/{j['id']}/seen")
        self.assertEqual(self._jobs(), [])

    def test_a_refusal_brings_the_line_back_with_the_reason_and_one_bell(self):
        rv = self._propose()
        self.fake.fail_update = "Department is required"
        asyncio.run(q.run(self._press([rv["id"]])["id"]))
        self.assertEqual(self._status(rv["id"]), "Awaiting Bookkeeper")
        self.assertIn("Department is required", self._one(models.AccountingAmaLineReview, rv["id"]).push_error)
        self.assertEqual(self._bells(), ["Push To Intacct: 1 of 1 Entry Did Not Go Through"])

    def test_books_closed_after_the_press_still_hold_it(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        assumptions.AMA_BOOKS_CLOSED_THROUGH = "2026-09-30"
        asyncio.run(q.run(job["id"]))
        self.assertEqual((self._status(rv["id"]), self.fake.updates()), ("Awaiting Bookkeeper", []))

    def test_a_server_that_stopped_after_sending_never_sends_again(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        # The change reached Intacct, and the server stopped before writing anything down.
        with mock.patch.object(q, "_held", wraps=q._held), mock.patch("routers.accounting_ask_review._record", side_effect=RuntimeError("stopped")):
            asyncio.run(q.run(job["id"]))
        self.assertEqual((len(self.fake.updates()), self._status(rv["id"])), (1, "Pushing"))
        asyncio.run(q.run(job["id"]))                       # its worker may still be alive: not taken
        self.assertEqual(self._status(rv["id"]), "Pushing")
        self._set(job["id"], updated_at="2026-01-01T00:00:00+00:00")
        db = database.SessionLocal()
        self.assertEqual(q._waiting(db), [job["id"]])
        db.close()
        asyncio.run(q.run(job["id"]))
        self.assertEqual((len(self.fake.updates()), self._status(rv["id"])), (1, "Pushed"))

    def test_a_server_that_stopped_before_intacct_took_it_hands_the_line_back(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        self._set(job["id"], sending=[rv["id"]])
        asyncio.run(q.run(job["id"]))
        self.assertEqual((self.fake.updates(), self._status(rv["id"])), ([], "Awaiting Bookkeeper"))
        self.assertIn("does not show the change", self._jobs()[0]["results"][0]["error"])

    def test_a_line_never_handed_to_intacct_is_pushed_by_the_next_server(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        self._set(job["id"], worker="gone", state="running", updated_at="2026-01-01T00:00:00+00:00")
        asyncio.run(q.run(job["id"]))
        self.assertEqual((len(self.fake.updates()), self._status(rv["id"])), (1, "Pushed"))

    def test_a_worker_that_lost_the_job_sends_nothing(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        take = q._take

        def taken_over(db, job_id, worker):
            j = take(db, job_id, worker)
            db.query(q.J).filter(q.J.id == job_id).update({"worker": "someone else"})
            return j
        with mock.patch.object(q, "_take", taken_over):
            asyncio.run(q.run(job["id"]))
        self.assertEqual((self.fake.updates(), self._status(rv["id"])), ([], "Pushing"))

    def test_no_answer_from_intacct_is_read_back_not_called_a_no(self):
        for landed, status in ((True, "Pushed"), (False, "Awaiting Bookkeeper")):
            with self.subTest(landed=landed):
                rv = self._propose(**({} if landed else T.body("L2", amount=-2000.0, entry="IA-1293973")))
                real = intacct_client.update_gl_batch

                def silent(update, *a, **k):
                    if landed:
                        real(update, *a, **k)
                    raise intacct_client.IntacctUnsure("Intacct did not answer.")
                with mock.patch.object(intacct_client, "update_gl_batch", silent):
                    asyncio.run(q.run(self._press([rv["id"]])["id"]))
                self.assertEqual(self._status(rv["id"]), status)

    def test_a_previewed_push_sends_only_what_the_preview_showed(self):
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"], "background": True})
        for b in self.fake.batches.values():
            b["lines"][0]["DESCRIPTION"] = "changed since"
        asyncio.run(q.run(r.json()["job"]["id"]))
        self.assertEqual((self.fake.updates(), self._status(rv["id"])), ([], "Awaiting Bookkeeper"))
        self.assertEqual(self._jobs()[0]["results"][0]["outcome"], "stale")

    def test_the_switch_turned_off_meanwhile_sends_nothing(self):
        rv = self._propose()
        job = self._press([rv["id"]])
        assumptions.AMA_PUSH_TO_INTACCT = False
        asyncio.run(q.run(job["id"]))
        self.assertEqual((self.fake.updates(), self._status(rv["id"])), ([], "Awaiting Bookkeeper"))

    def test_the_bell_is_settled_once_nothing_of_the_push_waits(self):
        from bell_checks.accounting import _ama_push
        rv = self._propose()
        self.fake.fail_update = "no"
        job = self._press([rv["id"]])
        asyncio.run(q.run(job["id"]))
        db = database.SessionLocal()
        row = db.query(models.NexusNotification).filter(models.NexusNotification.ref_id == job["id"]).first()
        self.assertTrue(_ama_push(db, row, {}))
        db.get(models.AccountingAmaLineReview, rv["id"]).reclass_status = "Pushed"
        db.flush()
        self.assertIs(_ama_push(db, row, {}), False)
        db.close()


for _n in [n for n in dir(T.PushPageTests) if n.startswith("test_")]:
    setattr(QueueTests, _n, None)       # they run in their own file


def load_tests(loader, tests, pattern):
    return loader.loadTestsFromTestCase(QueueTests)


if __name__ == "__main__":
    unittest.main()
