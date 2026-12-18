"""
Hiring's asks are settled once the candidate moves on (Neil, 12/10/2026,
bell_settle.py / bell_reconcile.py, bell_checks/hiring.py): Screen, Decide
on, Final Call On, Interview - and New Applicants. Settled = actioned, off
the bar, into the recipient's Closed list; never deleted. The next step's
bell, rung in the same save, is never settled by it.

Throwaway sqlite.  python -m pytest test_bell_hiring.py -q
"""
import json
import os
import tempfile
import unittest
import uuid

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import atexit  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
import hiring_decision as hd  # noqa: E402
import hiring_openings as ho  # noqa: E402
from routers import hr  # noqa: E402
from routers import hr_interviews as hi  # noqa: E402

N = models.NexusNotification
ENT = "ent-bell"
HR_USER = {"email": "hana.hr@greensglobal.com", "level": 5, "role": "admin"}
HEAD = "head@greensglobal.com"
NEIL = "neil@greensglobal.com"
BO = "bo@greensglobal.com"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.HrCandidate, models.HrStageEvent, models.NexusGroup, models.HrEntity, models.HrDepartment,
                  models.NexusEmployee, models.HrInterview, models.HrInterviewTemplate, models.Task,
                  models.TaskAttachment, models.HrJobOpening):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENT, name="Bell Co"))
        self.db.add(models.NexusGroup(id="role-analyst", name="Senior Analyst", department="Accounting",
                                      is_job_role=1, company_id=ENT))
        for eid, email in (("e-head", HEAD), ("e-neil", NEIL), ("e-bo", BO)):
            self.db.add(models.NexusEmployee(id=eid, work_email=email, first_name=eid[2:].title(), last_name="X",
                                             company=ENT, status="active"))
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email=HEAD))
        self.db.commit()
        # Graph is a side effect: nothing leaves the test.
        real = (hi._graph_create_meeting, hi._graph_cancel_meeting, hi._graph_enable_recording)
        hi._graph_create_meeting = lambda *a, **k: {"eventId": "ev", "joinUrl": "https://teams/x"}
        hi._graph_cancel_meeting = lambda org, ev: ""
        hi._graph_enable_recording = lambda iv: ""

        def restore():
            hi._graph_create_meeting, hi._graph_cancel_meeting, hi._graph_enable_recording = real
        self.addCleanup(restore)

    # ── helpers ──
    def _add(self, stage=None, **kw):
        body = {"first_name": "Jane", "last_name": "Doe", "email": "jane@gmail.com", "phone": "555-0100",
                "company": ENT, "role_id": "role-analyst", "allow_duplicate": True}
        body.update(kw)
        cid = hr.create_candidate(hr.CandidateIn(**body), user=HR_USER, db=self.db)["id"]
        if stage:
            self.db.query(models.HrCandidate).filter_by(id=cid).update({"stage": stage})
            self.db.commit()
        return cid

    def _cand(self, cid):
        self.db.expire_all()
        return self.db.query(models.HrCandidate).filter_by(id=cid).first()

    def _move(self, cid, stage, note=""):
        extra = {"worker_type": "employee"} if stage == "hired" else {}       # Mark Hired By Hand asks (12/18/2026)
        return hr.update_candidate(cid, hr.CandidateUpdate(stage=stage, stage_note=note, **extra), user=HR_USER, db=self.db)

    def _schedule(self, cid, who=(NEIL,), at="2030-11-04T17:00:00Z", **kw):
        return hi.schedule_interview(cid, hi.ScheduleIn(at=at, interviewer_emails=list(who), **kw),
                                     user=HR_USER, db=self.db)

    def _finish(self, iid):
        hi.finish_interview(iid, hi.FinishIn(answers=[]), user=HR_USER, db=self.db)

    def bells(self, prefix, to=None, live=None):
        self.db.expire_all()
        q = self.db.query(N).filter(N.title.like(f"{prefix}%"))
        if to:
            q = q.filter(N.recipient == to)
        rows = q.all()
        if live is not None:
            rows = [n for n in rows if (not n.actioned) == live]
        return rows

    def open_to(self, prefix):
        return sorted(n.recipient for n in self.bells(prefix, live=True))

    def bell(self, to, title, ref, **kw):
        n = N(id=str(uuid.uuid4()), type=kw.get("ntype", "custom_alert"), recipient=to, title=title, body="",
              ref_id=ref, item_name="", requested_by="", action=json.dumps({"view": "hr"}), actioned=False,
              read_by="", company="", created_at="2026-12-10T10:00:00+00:00", priority=0)
        self.db.add(n)
        self.db.commit()
        return n.id

    def is_open(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned

    def reconcile(self):
        return bell_reconcile.reconcile(self.db)


# ── Screen <name> ────────────────────────────────────────────────────────────

class ScreenTests(Base):
    def test_a_reject_settles_every_screeners_bell_kept_in_their_closed_list(self):
        cid = self._add()
        self.assertEqual(self.open_to("Screen "), [HEAD])
        self._move(cid, "rejected", "Not a fit")
        (n,) = self.bells("Screen ")
        self.assertTrue(n.actioned)
        self.assertEqual((n.priority, n.closed_by), (0, HEAD))

    def test_skip_interview_settles_screening_but_not_the_decide_bell_it_rings(self):
        cid = self._add()
        hr.update_candidate(cid, hr.CandidateUpdate(stage="decision", skip_interview=True), user=HR_USER, db=self.db)
        self.assertEqual(self.open_to("Screen "), [])
        self.assertEqual(self.open_to("Decide on "), [HEAD])

    def test_mark_hired_by_hand_settles_it(self):
        cid = self._add()
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"stage": "offer"})
        self.db.commit()
        self._move(cid, "hired", "Signed on paper")
        self.assertEqual(self.open_to("Screen "), [])

    def test_the_check_reads_the_screening_task(self):
        cid = self._add()
        tid = self._cand(cid).screen_task_id
        nid = self.bells("Screen ", to=HEAD)[0].id
        self.reconcile()
        self.assertTrue(self.is_open(nid))                         # open task, still named: owed
        stray = self.bell(BO, "Screen Jane Doe - Senior Analyst", cid)
        self.reconcile()
        self.assertFalse(self.is_open(stray))                      # not on the task: owes nothing
        self.db.query(models.Task).filter_by(id=tid).update({"completed": True})   # done in Tasks
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))

    def test_a_rejected_candidate_settles_by_the_check_too(self):
        cid = self._add()
        nid = self.bells("Screen ", to=HEAD)[0].id
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"stage": "rejected"})   # a bulk write
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))

    def test_no_ref_or_an_unknown_candidate_is_left(self):
        a = self.bell(HEAD, "Screen Old Person - Clerk", "")
        b = self.bell(HEAD, "Screen Old Person - Clerk", "not-a-candidate")
        c = self.bell(HEAD, "Screen Share Tips", "x", ntype="tip")        # another kind altogether
        self.reconcile()
        self.assertTrue(all(self.is_open(x) for x in (a, b, c)))


# ── Decide on <name>, Final Call On <name> ───────────────────────────────────

class DecideTests(Base):
    def setUp(self):
        super().setUp()
        self.cid = self._add("screening")
        self.iv = self._schedule(self.cid)

    def _decision(self):
        self._finish(self.iv["id"])
        self.assertEqual(self._cand(self.cid).stage, "decision")
        return self._cand(self.cid).decision_task_id

    def test_a_vote_settles_the_voters_bell_and_the_final_call_settles_the_rest(self):
        tid = self._decision()
        self.assertEqual(self.open_to("Decide on "), [HEAD, NEIL])
        hd.vote_from_comment(self.db, tid, NEIL, "<p>No - not enough Intacct</p>")
        self.db.commit()
        self.assertEqual(self.open_to("Decide on "), [HEAD])
        hd.vote_from_comment(self.db, tid, HEAD, "<p>Thanks all.</p>")          # a note is not an answer
        self.db.commit()
        self.assertEqual(self.open_to("Decide on "), [HEAD])
        hd.vote_from_comment(self.db, tid, HEAD, "<p>Yes - I will train them</p>")
        self.db.commit()
        self.assertEqual(self.open_to("Decide on "), [])
        # HR's next move, rung in the same save, is not settled by it.
        self.assertEqual(self.open_to("Final Call On "), [HR_USER["email"]])
        self._move(self.cid, "rejected", "Changed our mind")
        self.assertEqual(self.open_to("Final Call On "), [])

    def test_another_round_settles_decide_but_not_the_new_interview_bell(self):
        self._decision()
        self._schedule(self.cid, at="2030-11-09T17:00:00Z")
        self.assertEqual(self.open_to("Decide on "), [])
        self.assertEqual(self.open_to("Interview - "), [NEIL])

    def test_the_old_decider_who_comes_off_the_task_is_settled(self):
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"lead_email": ""})
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": BO})
        self.db.commit()
        self._decision()
        self.assertEqual(self.open_to("Decide on "), [BO, NEIL])
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"lead_email": HEAD})
        self.db.commit()
        self.assertEqual(hd.run_daily(), 1)
        self.assertEqual(self.open_to("Decide on "), [HEAD, NEIL])

    def test_the_check_reads_the_vote_and_the_decision(self):
        tid = self._decision()
        neil = self.bells("Decide on ", to=NEIL)[0].id
        head = self.bells("Decide on ", to=HEAD)[0].id
        self.reconcile()
        self.assertTrue(self.is_open(neil) and self.is_open(head))
        # A vote recorded without the bell being settled (an older build).
        self.db.add(models.HrStageEvent(id=str(uuid.uuid4()), candidate_id=self.cid, from_stage="decision",
                                        to_stage="decision", note="Yes - good", by_email=NEIL, kind="vote",
                                        created_at="2099-01-01T00:00:00+00:00"))
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(neil))
        self.assertTrue(self.is_open(head))
        self.db.query(models.Task).filter_by(id=tid).update({"completed": True})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(head))

    def test_the_final_call_check(self):
        self._decision()
        self.db.query(models.HrCandidate).filter_by(id=self.cid).update({"decision": "hire"})
        self.db.commit()
        nid = self.bell(HR_USER["email"], "Final Call On Jane Doe: Hire", self.cid)
        self.reconcile()
        self.assertTrue(self.is_open(nid))                         # HR still owes the offer
        self.db.query(models.HrCandidate).filter_by(id=self.cid).update({"stage": "offer"})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))

    def test_old_bells_without_a_record_are_left(self):
        a = self.bell(NEIL, "Decide on Old Person - Clerk", "")
        b = self.bell(HR_USER["email"], "Final Call On Old Person: Hire", "")
        self.reconcile()
        self.assertTrue(self.is_open(a) and self.is_open(b))


# ── Interview - <name> ───────────────────────────────────────────────────────

class InterviewTests(Base):
    def test_cancel_settles_it(self):
        cid = self._add("screening")
        iv = self._schedule(cid)
        self.assertEqual(self.open_to("Interview - "), [NEIL])
        hi.cancel_interview(iv["id"], user=HR_USER, db=self.db)
        self.assertEqual(self.open_to("Interview - "), [])

    def test_given_settles_it_but_not_the_decide_bell_it_rings(self):
        cid = self._add("screening")
        iv = self._schedule(cid)
        self._finish(iv["id"])
        self.assertEqual(self.open_to("Interview - "), [])
        self.assertEqual(self.open_to("Decide on "), [HEAD, NEIL])

    def test_reschedule_settles_the_old_bell_and_rings_the_new_one(self):
        cid = self._add("screening")
        iv = self._schedule(cid, who=(NEIL, BO))
        self._schedule(cid, who=(NEIL,), at="2030-11-06T17:00:00Z", replace_interview_id=iv["id"])
        self.assertEqual(len(self.bells("Interview - ", to=NEIL, live=False)), 1)
        self.assertEqual(self.open_to("Interview - "), [NEIL])     # the new round's bell
        self.assertEqual(self.bells("Interview - ", to=BO, live=True), [])

    def test_someone_on_another_round_still_to_give_keeps_it(self):
        cid = self._add("screening")
        first = self._schedule(cid, who=(NEIL, BO))
        self._schedule(cid, who=(NEIL,), at="2030-11-06T17:00:00Z")
        hi.cancel_interview(first["id"], user=HR_USER, db=self.db)
        self.assertEqual(self.open_to("Interview - "), [NEIL, NEIL])
        self.assertEqual(self.bells("Interview - ", to=BO, live=True), [])

    def test_moving_back_cancels_every_round_and_settles_every_bell(self):
        # Both rounds are canceled in one request: the first one's change is
        # not flushed when the second is checked, and still counts as over.
        cid = self._add("screening")
        self._schedule(cid)
        self._schedule(cid, at="2030-11-06T17:00:00Z")
        self.assertEqual(self.open_to("Interview - "), [NEIL, NEIL])
        self._move(cid, "applied", "Start over")
        self.assertEqual(self.open_to("Interview - "), [])

    def test_a_reject_settles_a_live_round_too(self):
        cid = self._add("screening")
        iv = self._schedule(cid)
        hi.update_interview(iv["id"], hi.InterviewPatch(status="live"), user=HR_USER, db=self.db)
        self._move(cid, "rejected", "Walked out")
        self.assertEqual(self.open_to("Interview - "), [])

    def test_the_check_reads_the_rounds(self):
        cid = self._add("screening")
        iv = self._schedule(cid)
        nid = self.bells("Interview - ", to=NEIL)[0].id
        self.reconcile()
        self.assertTrue(self.is_open(nid))
        self.db.query(models.HrInterview).filter_by(id=iv["id"]).update({"status": "completed"})   # a bulk write
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))

    def test_old_bells_without_a_record_are_left(self):
        a = self.bell(NEIL, "Interview - Old Person", "")
        b = self.bell(NEIL, "Interview - Old Person", "gone")
        self.reconcile()
        self.assertTrue(self.is_open(a) and self.is_open(b))


class DeleteTests(Base):
    def test_deleting_the_candidate_settles_every_ask_about_them(self):
        cid = self._add("screening")
        self._schedule(cid)
        news = self.bell(HEAD, "Candidate Moved: Jane Doe", cid)          # news, not an ask
        hr.delete_candidate(cid, user=HR_USER, db=self.db)
        self.assertEqual(self.open_to("Screen ") + self.open_to("Interview - "), [])
        self.assertTrue(self.is_open(news))


# ── New Applicants - <opening> ───────────────────────────────────────────────

class ApplicantTests(Base):
    def _opening(self, **kw):
        base = dict(id="op-1", company=ENT, department="Accounting", title="Clerk", employment_type="full_time",
                    seats=1, description="Books.", status="open", hiring_owner_email=HEAD, created_at="2026-10-19",
                    history=[])
        base.update(kw)
        op = models.HrJobOpening(**base)
        self.db.add(op)
        self.db.commit()
        return op

    def test_settled_once_nobody_waits_in_applied(self):
        op = self._opening()
        cid = self._add(opening_id=op.id)
        ho.notify_new_applicant(self.db, op)
        self.db.commit()
        (n,) = self.bells("New Applicant", to=HEAD)
        self.assertEqual(n.ref_id, "opening:op-1")
        self.reconcile()
        self.assertTrue(self.is_open(n.id))
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"stage": "screening"})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(n.id))

    def test_settled_when_the_opening_is_closed(self):
        op = self._opening()
        self._add(opening_id=op.id)
        ho.notify_new_applicant(self.db, op)
        self.db.commit()
        nid = self.bells("New Applicant", to=HEAD)[0].id
        self.assertEqual(ho.settle_applicants(self.db, op.id), 1)
        self.db.commit()
        self.assertFalse(self.is_open(nid))
        # ...and by the check, for a close no route saw
        again = self.bell(HEAD, "New Applicants - Clerk", "opening:op-1")
        self.db.query(models.HrJobOpening).filter_by(id=op.id).update({"status": "closed"})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(again))

    def test_an_unknown_opening_is_left(self):
        nid = self.bell(HEAD, "New Applicant - Clerk", "opening:gone")
        self.reconcile()
        self.assertTrue(self.is_open(nid))


if __name__ == "__main__":
    unittest.main()
