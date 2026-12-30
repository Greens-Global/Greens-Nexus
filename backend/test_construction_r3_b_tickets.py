"""Construction, 12/29/2026 - tickets and jobs say what they did.

Pins:
  * a ticket the person finishing the job may not resolve is left open OUT
    LOUD: a line on the job, a line in the ticket's history and one bell for
    its assignee (it used to be a line in the server log);
  * a ticket that is also on another job still under way is left for that
    job, and resolved when the last one finishes;
  * a reopened ticket puts a closed-out job back to Active, no longer
    "closed out", and tells the job's managers;
  * Start Job is not offered on, and refuses, a ticket that is already
    resolved or closed; a ticket can be taken off a job.

Run: python -m pytest test_construction_r3_b_tickets.py -q -p no:cacheprovider
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import construction_ticket_sync   # noqa: E402
import models                     # noqa: E402
from construction_jobs_testkit import (A, ADMIN, CREW, MGR_A, MGR_A2, JobsBase, iso)  # noqa: E402

construction_ticket_sync.SEND = lambda fn, *a, **kw: None      # no email, no Teams


class Base(JobsBase):
    tmp_db = _tmp.name

    def ticket(self, tid, status="open", assignee=""):
        self.db.add(models.TaskTicket(id=tid, code=tid.upper(), subject=f"Gate motor stuck ({tid})", description="x",
                                      status=status, requester_email=CREW, assignee_email=assignee, company_id=A,
                                      property_asset_id="", property_name="", confidential_desk="",
                                      created_at=iso(), modified_at=iso(), deleted_at=""))
        self.db.commit()

    def link(self, tid, job="pa"):
        self.db.add(models.ConstructionJobLink(id=f"lk-{tid}-{job}", project_id=job, kind="ticket", ref_id=tid,
                                               created_by=MGR_A, created_at=iso(), ended_at="", note=""))
        self.db.commit()

    def complete(self, job="pa", who=MGR_A):
        self.as_(who)
        r = self.client.patch(f"/construction/projects/{job}", json={"status": "complete"})
        self.assertEqual(r.status_code, 200, r.text)

    def bells(self, who, kind):
        self.db.expire_all()
        return self.db.query(models.NexusNotification).filter_by(recipient=who, type=f"construction_{kind}").all()


class LeftOpenOutLoud(Base):
    def test_a_ticket_the_finisher_may_not_resolve_is_said(self):
        self.ticket("t1", status="in_progress", assignee=MGR_A2)
        self.link("t1")
        self.complete()                  # the job's manager does not work the ticket desk
        self.assertEqual(self.fresh(models.TaskTicket, "t1").status, "in_progress")
        acts = [a.detail for a in self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="ticket_left_open")]
        self.assertEqual(acts, ["ticket T1 was left open - the ticket desk resolves it"])
        hist = [a.detail for a in self.db.query(models.TaskActivity).filter_by(entity_kind="ticket", entity_id="t1")]
        self.assertTrue(any("The job Job A was completed in Construction" in d for d in hist), hist)
        rows = self.bells(MGR_A2, "job_done_ticket_open")
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0].title, rows[0].ref_id), ("Job Complete, Ticket Still Open", "pa:t1"))
        self.assertIn("Ticket T1 is still open", rows[0].body)

    def test_a_ticket_also_on_a_job_under_way_waits_for_that_job(self):
        self.db.add(self.job("pa2", "Job A2", A, managers=[MGR_A]))
        self.ticket("t1")
        self.link("t1")
        self.link("t1", "pa2")
        self.complete(who=ADMIN)         # works the desk: would have resolved it
        self.assertEqual(self.fresh(models.TaskTicket, "t1").status, "open")
        acts = [a.detail for a in self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="ticket_left_open")]
        self.assertEqual(acts, ["ticket T1 was left open - it is also on the job Job A2"])
        self.complete("pa2", ADMIN)      # the last job done resolves it
        self.assertEqual(self.fresh(models.TaskTicket, "t1").status, "resolved")


class ReopenedTicket(Base):
    def test_a_closed_out_job_is_no_longer_closed_out_and_its_managers_are_told(self):
        self.ticket("t1", status="resolved")
        self.link("t1")
        job = self.fresh(models.ConstructionProject, "pa")
        job.status, job.closeout = "complete", {"closedOutAt": iso(), "closedOutBy": MGR_A, "signoff": {"status": "signed"}}
        self.db.commit()
        t = self.fresh(models.TaskTicket, "t1")
        t.status = "reopened"            # any path: a plain ORM write
        self.db.commit()
        job = self.fresh(models.ConstructionProject, "pa")
        self.assertEqual(job.status, "active")
        self.assertFalse((job.closeout or {}).get("closedOutAt"))
        # construction_closeout.reopen keeps who closed it out before.
        self.assertEqual(((job.closeout or {}).get("lastClosedOut") or {}).get("by"), MGR_A)
        rows = self.bells(MGR_A, "job_reopened")
        self.assertEqual([(r.title, r.ref_id) for r in rows], [("Job Is Active Again", "pa")])
        self.assertIn("ticket T1 was reopened", rows[0].body)
        # A second reopen rewrites the one bell.
        job.status = "complete"
        self.db.commit()
        t = self.fresh(models.TaskTicket, "t1")
        t.status = "resolved"
        self.db.commit()
        t.status = "reopened"
        self.db.commit()
        self.assertEqual(len(self.bells(MGR_A, "job_reopened")), 1)


class StartAndUnlink(Base):
    def test_start_job_is_not_for_a_finished_ticket(self):
        self.ticket("t-open")
        self.ticket("t-done", status="closed")
        self.as_(ADMIN)
        self.assertTrue(self.client.get("/construction/tickets/t-open/jobs").json()["canStart"])
        self.assertFalse(self.client.get("/construction/tickets/t-done/jobs").json()["canStart"])
        r = self.client.post("/construction/tickets/t-done/start-job", json={})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("already resolved", r.json()["detail"])
        self.assertEqual(self.client.post("/construction/tickets/t-done/start-job", json={"project_id": "pa"}).status_code, 409)
        self.assertEqual(self.client.post("/construction/tickets/t-open/start-job", json={}).status_code, 201)

    def test_a_ticket_can_be_taken_off_a_job(self):
        self.ticket("t1")
        self.as_(ADMIN)
        self.assertEqual(self.client.post("/construction/tickets/t1/start-job", json={"project_id": "pa"}).status_code, 201)
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/projects/pa/tickets/t1/unlink").status_code, 403)
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/construction/projects/pa/tickets/t1/unlink").json(), {"ok": True})
        self.assertEqual(self.client.post("/construction/projects/pa/tickets/t1/unlink").json(), {"ok": True})   # again: the same
        self.assertEqual(self.client.get("/construction/projects/pa/connected").json()["tickets"], [])
        lk = self.db.query(models.ConstructionJobLink).filter_by(project_id="pa", kind="ticket", ref_id="t1").one()
        self.assertTrue(lk.ended_at)                 # ended, never deleted
        self.complete(who=ADMIN)                     # the job's finish no longer resolves it
        self.assertEqual(self.fresh(models.TaskTicket, "t1").status, "open")


if __name__ == "__main__":
    import unittest
    unittest.main()
