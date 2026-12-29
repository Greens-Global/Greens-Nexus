"""The second list of the 12/28/2026 hiring review: interviews, decisions and
reminders. Paperwork is in test_hiring_review_paperwork.py.

    python -m pytest test_hiring_review_followups.py -q
"""
import unittest
from datetime import datetime, timedelta, timezone

# First: it binds the database to its own throwaway file before anything opens it.
from test_hiring_pipeline import ENT, HR_USER, NEIL, PipelineCase  # isort: skip

import httpx  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import approvals_inbox  # noqa: E402
import hiring_decision as hd  # noqa: E402
import hiring_openings as ho  # noqa: E402
import hiring_screening as hs  # noqa: E402
import hiring_stalled  # noqa: E402
import models  # noqa: E402
import reminders  # noqa: E402
from routers import hr  # noqa: E402
from routers import hr_interviews as hi  # noqa: E402

HEAD = "head@greensglobal.com"
OWNER = HR_USER["email"]


class Case(PipelineCase):
    def setUp(self):
        super().setUp()
        for m in (models.Task, models.HrLifeEvent, models.HrJobOpening):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id="e-head", work_email=HEAD, first_name="Hedy", last_name="Lead", company=ENT, status="active"))
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email=HEAD))
        self.db.commit()

    def _move(self, cid, stage, **kw):
        return hr.update_candidate(cid, hr.CandidateUpdate(stage=stage, **kw), background=None, user=HR_USER, db=self.db)

    def _decision(self):
        cid = self._add(role_id="role-analyst")["id"]
        self._move(cid, "decision", skip_interview=True, stage_note="Met in person")
        return cid

    def _bells(self, like):
        return self.db.query(models.NexusNotification).filter(models.NexusNotification.title.like(like)).all()


class InterviewTests(Case):
    def _remind(self, now):
        self.db.query(models.NexusNotification).delete()
        reminders.interview_reminders(self.db, datetime.fromisoformat(now).replace(tzinfo=timezone.utc))
        self.db.flush()
        return [(n.recipient, n.title, n.body) for n in self._bells("Interview T%")]

    def test_the_reminder_is_on_the_owners_clock_and_before_the_interview(self):
        self.db.add(models.NexusEmployee(id="e-hr", work_email=OWNER, first_name="H", last_name="R", company=ENT, status="active",
                                         time_zone="Asia/Kolkata"))
        self.db.commit()
        cid = self._add()["id"]
        self._schedule(cid, at="2026-12-06T07:30:00Z")                       # 1:00 PM in India
        self.assertEqual(self._remind("2026-12-05T13:00:00"),
                         [(OWNER, "Interview Tomorrow - Jane Doe", "Jane Doe (candidate) - interview on 12/06/2026 at 1:00 PM IST.")])
        self.assertEqual(self._remind("2026-12-06T13:00:00"), [])            # over: it used to come now, saying 7:30 AM

    def test_pacific_days_and_every_round_is_said(self):
        cid = self._add()["id"]
        self._schedule(cid, at="2027-01-05T17:00:00Z")
        self._schedule(cid, at="2027-01-13T01:00:00Z")                       # 5:00 PM Pacific on 01/12
        self.assertEqual(self._stage(cid).interview_at, "2027-01-05T17:00:00Z")   # the next one, not the last booked
        self.assertEqual([b[2] for b in self._remind("2027-01-05T14:00:00")], ["Jane Doe (candidate) - interview on 01/05/2027 at 9:00 AM PST."])
        self.assertEqual([b[1:] for b in self._remind("2027-01-12T14:00:00")],
                         [("Interview Today - Jane Doe", "Jane Doe (candidate) - interview on 01/12/2027 at 5:00 PM PST.")])

    def test_screening_is_due_the_business_day_before_on_the_organizers_day(self):
        cid = self._add(role_id="role-analyst")["id"]
        self._schedule(cid, at="2027-01-13T01:00:00Z")                       # Tuesday 01/12, 5:00 PM Pacific
        self.assertEqual(self.db.get(models.Task, self._stage(cid).screen_task_id).due_on, "2027-01-11")

    def test_a_reschedule_whose_invite_fails_changes_nothing(self):
        for boom in (HTTPException(502, "Graph is down"), httpx.ReadTimeout("slow")):
            cid = self._add()["id"]
            first = self._schedule(cid, at="2027-01-05T17:00:00Z")
            self.invites.clear()

            def fail(*a, **k):
                raise boom
            good, hi._graph_create_meeting = hi._graph_create_meeting, fail
            with self.assertRaises(HTTPException) as e:
                self._schedule(cid, at="2027-01-06T17:00:00Z", replace_interview_id=first["id"])
            hi._graph_create_meeting = good
            self.db.rollback()
            self.assertIn("nothing changed", e.exception.detail)
            self.assertEqual(self.invites, [])                               # the old invite was not withdrawn
            rounds = self.db.query(models.HrInterview).filter_by(candidate_id=cid).all()
            self.assertEqual([(r.at, r.status) for r in rounds], [("2027-01-05T17:00:00Z", "scheduled")])

    def test_a_no_show_rings_no_bell_about_its_recording(self):
        cid = self._add()["id"]
        self._schedule(cid, at="2026-11-02T17:00:00Z")
        self.db.query(models.NexusNotification).delete()

        def none_yet(db, iv):
            raise HTTPException(404, "none")
        real, hi._fetch_recording = hi._fetch_recording, none_yet
        try:
            hi.start_after_meeting(self.db)
            iv = self.db.query(models.HrInterview).filter_by(candidate_id=cid).one()
            while iv.recording_status == "waiting":
                hi.recording_step(self.db, iv)
        finally:
            hi._fetch_recording = real
        self.db.flush()
        self.assertEqual((iv.recording_status, self.db.query(models.NexusNotification).count()), ("failed", 0))

    def test_a_canceled_round_stays_canceled_and_stops_looking_in_teams(self):
        cid = self._add()["id"]
        a = self._schedule(cid, at="2026-11-02T17:00:00Z")
        hi.start_after_meeting(self.db)
        self.db.commit()
        hi.cancel_interview(a["id"], user=HR_USER, db=self.db)
        iv = self.db.get(models.HrInterview, a["id"])
        self.assertEqual((iv.followup_status, iv.recording_status), ("", ""))
        for status in ("live", "completed"):
            with self.assertRaises(HTTPException) as e:
                hi.update_interview(a["id"], hi.InterviewPatch(status=status), background=None, user=HR_USER, db=self.db)
            self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(self._stage(cid).stage, "interview")

    def test_hiring_by_hand_that_is_refused_withdraws_nothing(self):
        cid = self._add()["id"]
        self._schedule(cid)
        self.db.add(models.NexusEmployee(id="e-j", employee_code="GG-9", work_email="j@greensglobal.com", personal_email="jane@gmail.com",
                                         first_name="Jane", last_name="Doe", company=ENT, status="active"))
        self.db.commit()
        self.invites.clear()
        with self.assertRaises(HTTPException) as e:
            self._move(cid, "hired", stage_note="Paper", worker_type="employee")
        self.db.rollback()
        self.assertEqual((e.exception.status_code, self.invites), (409, []))

    def test_interviews_to_give_leaves_out_someone_hired(self):
        cid = self._add()["id"]
        self._schedule(cid, at="2026-10-15T12:30:00Z")
        self.assertEqual(len(approvals_inbox._interviews_to_give(self.db, HR_USER, {})), 1)
        self.db.query(models.HrCandidate).update({"stage": "hired"})
        self.db.commit()
        self.assertEqual(approvals_inbox._interviews_to_give(self.db, HR_USER, {}), [])


class DecisionFollowTests(Case):
    def test_no_concerns_is_not_a_no(self):
        for text in ("No concerns, let's hire her", "No red flags at all", "no real issues", "No objection from me", "No doubt - hire"):
            self.assertEqual(hd.parse_vote(text), "", text)
        for text in ("No", "No, not a fit", "No - too junior", "No way", "no thanks"):
            self.assertEqual(hd.parse_vote(text), "no", text)

    def test_the_final_call_reaches_every_hr_contact_and_never_nobody(self):
        for i, e in enumerate(("hr1@greensglobal.com", "hr2@greensglobal.com")):
            self.db.add(models.NexusEmployee(id=f"e-hr{i}", work_email=e, first_name="A", last_name="B", company=ENT, status="active"))
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": "hr1@greensglobal.com, hr2@greensglobal.com"})
        self.db.commit()
        cid = self._decision()
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"created_by": ""})       # from the careers page
        self.db.commit()
        hd.vote_from_comment(self.db, self._stage(cid).decision_task_id, HEAD, "Yes - strong")
        self.db.commit()
        self.assertEqual({n.recipient for n in self._bells("Final Call On%")}, {"hr1@greensglobal.com", "hr2@greensglobal.com"})

    def test_the_screeners_bell_opens_their_task_and_the_date_is_us(self):
        cid = self._add(role_id="role-analyst", expected_interview_on="2027-01-12")["id"]
        t = self.db.get(models.Task, self._stage(cid).screen_task_id)
        self.assertIn("(expected 01/12/2027)", t.description)
        self.assertIn(t.id, self._bells("Screen %")[0].action)


class ReopenTests(Case):
    """Back in the pipeline: the screening is owed again, unless someone did it."""
    def _rejected(self):
        cid = self._add(role_id="role-analyst")["id"]
        self._move(cid, "rejected", stage_note="Not now")
        t = self._screen(cid)
        self.assertTrue(t.completed)
        return cid, t

    def _screen(self, cid):
        self.db.expire_all()
        return hs._task(self.db, self._stage(cid))

    def test_a_screening_nobody_did_opens_again_with_a_bell(self):
        cid, t = self._rejected()
        self.db.query(models.NexusNotification).delete()
        self.db.commit()
        self._move(cid, "applied", stage_note="Reopened")
        t = self._screen(cid)
        self.assertEqual((t.completed, t.completed_at, t.status), (False, "", "not_started"))
        self.assertEqual({n.recipient for n in self._bells("Screen%")}, {e.lower() for e in t.assignee_emails})

    def test_one_a_person_completed_or_wrote_on_stays_done(self):
        for row in (lambda t: models.TaskActivity(id="act1", entity_id=t.id, type="completed", actor_email=HEAD, at="2026-12-01T00:00:00"),
                    lambda t: models.TaskComment(id="com1", task_id=t.id, author_email=HEAD, body="Strong resume")):
            cid, t = self._rejected()
            self.db.add(row(t))
            self.db.commit()
            self._move(cid, "applied", stage_note="Reopened")
            self.assertTrue(self._screen(cid).completed)


class BoardReadTests(Case):
    def _event(self, cid, at, frm, to, kind="", by=OWNER, note=""):
        self.db.add(models.HrStageEvent(id=f"{cid[:8]}{at}{by}{kind}", candidate_id=cid, from_stage=frm, to_stage=to,
                                        created_at=at, kind=kind, by_email=by, note=note))

    def test_the_board_counts_answers_as_the_card_does_in_one_pass(self):
        ids = [self._decision() for _ in range(4)]
        for m in (models.HrStageEvent, models.HrInterview):
            self.db.query(m).delete()
        for n, cid in enumerate(ids):
            self._event(cid, "2026-12-01T00:00:00", "interview", "decision")
            self.db.add(models.HrInterview(id=f"iv{n}", candidate_id=cid, status="canceled" if n == 3 else "completed",
                                           at="2026-11-30T00:00:00Z", interviewer_emails=[NEIL, "gone@greensglobal.com"]))
        self._event(ids[1], "2026-12-02T00:00:00", "decision", "decision", "vote", HEAD, "Yes, hire her")
        # A line written while they wait never hides an answer given before it.
        self._event(ids[1], "2026-12-03T00:00:00", "decision", "decision", note="Interview canceled")
        # Back for another round: the first answers are the old round's.
        self._event(ids[2], "2026-12-02T00:00:00", "decision", "decision", "vote", HEAD, "Yes, hire her")
        self._event(ids[2], "2026-12-05T00:00:00", "interview", "decision")
        self.db.commit()
        cands = [self._stage(c) for c in ids]
        want = {c.id: sum(1 for v in hd.summary(self.db, c)["votes"] if not v["vote"]) for c in cands}
        self.assertEqual(hd.waiting_counts(self.db, cands), want)
        self.assertEqual(want[ids[1]], want[ids[0]] - 1)
        self.assertEqual(want[ids[2]], want[ids[0]])
        self.assertEqual(hd.waiting_counts(self.db, []), {})

        # More cards of one role ask the database nothing more.
        from sqlalchemy import event
        asked = []
        hook = lambda *a: asked.append(a[2])  # noqa: E731
        event.listen(self.db.get_bind(), "before_cursor_execute", hook)
        try:
            hd.waiting_counts(self.db, cands[:1])
            one, asked[:] = len(asked), []
            hd.waiting_counts(self.db, cands)
        finally:
            event.remove(self.db.get_bind(), "before_cursor_execute", hook)
        self.assertEqual(len(asked), one)

    def test_a_card_that_sat_is_not_fresh_because_a_line_was_written(self):
        cid = self._decision()
        self.db.query(models.HrStageEvent).delete()
        self._event(cid, "2026-11-01T00:00:00", "interview", "decision")
        self._event(cid, "2026-12-20T00:00:00", "decision", "decision", note="Offer letter created")
        self.db.commit()
        row = next(c for c in hr.list_candidates(user=HR_USER, db=self.db) if c["id"] == cid)
        self.assertEqual(row["stageSince"], "2026-11-01T00:00:00")


class RecordingUploadTests(unittest.TestCase):
    def test_a_recording_is_sent_from_the_file_whole_with_its_length(self):
        import hashlib
        import os
        import tempfile
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from unittest import mock

        from routers import esign
        got = {}

        class Storage(BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers["Content-Length"])
                got.update(size=size, chunked=self.headers.get("Transfer-Encoding"), type=self.headers["Content-Type"],
                           sha=hashlib.sha256(self.rfile.read(size)).hexdigest())
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Storage)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        blob = os.urandom(3 * 1024 * 1024 + 7)
        try:
            with tempfile.TemporaryFile() as fh, mock.patch.object(esign, "_storage_configured", lambda: True), \
                    mock.patch.object(hr, "_storage_headers", dict), \
                    mock.patch.object(hr, "_SUPABASE_URL", f"http://127.0.0.1:{srv.server_port}"):
                fh.write(blob)
                fh.seek(0)
                hi._put_file("interviews/x/recording.mp4", fh, "video/mp4")
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(got, {"size": len(blob), "chunked": None, "type": "video/mp4", "sha": hashlib.sha256(blob).hexdigest()})


class StalledTests(Case):
    def setUp(self):
        super().setUp()
        self.db.add(models.NexusEmployee(id="e-hana", work_email=OWNER, first_name="Hana", last_name="R", company=ENT, status="active"))
        self.db.commit()

    def _lines(self, days=30):
        today = (datetime.now(timezone.utc) + timedelta(days=days)).date()
        return {who: "\n".join(lines) for who, lines in hiring_stalled.waiting(self.db, today, 3).items()}

    def test_a_decision_task_closed_without_an_answer_is_said_to_hr(self):
        cid = self._decision()
        t = self.db.get(models.Task, self._stage(cid).decision_task_id)
        hd.vote_from_comment(self.db, t.id, NEIL, "Decided to hire her. Let's proceed.")
        t.completed, t.status = True, "completed"
        self.db.commit()
        self.assertEqual(self._lines(days=1), {})                             # not quiet yet
        said = "\n".join(self._lines().values())
        self.assertIn("Jane Doe (Pipe Co): in Decision since", said)
        self.assertIn("with no final call from Hedy Lead", said)

    def test_a_final_call_nobody_acted_on_and_an_offer_that_ended(self):
        a = self._decision()
        hd.vote_from_comment(self.db, self._stage(a).decision_task_id, HEAD, "Yes")
        b = self._cand("offer", first_name="Bo")
        self.db.add(models.HrLifeEvent(id="ev-b", kind="offer", status="expired", candidate_id=b, entity_id=ENT,
                                       created_at="2026-12-01T00:00:00", updated_at="2026-12-23T09:56:00"))
        self.db.commit()
        said = "\n".join(self._lines().values())
        self.assertIn("the final call was Hire on", said)
        self.assertIn("Bo Doe (Pipe Co): the offer letter expired on", said)
        self.assertNotRegex(said, r"\d{4}-\d\d-\d\d")
        self.db.add(models.HrLifeEvent(id="ev-b2", kind="offer", status="sent", candidate_id=b, entity_id=ENT, created_at="2026-12-24T00:00:00"))
        self.db.commit()
        self.assertNotIn("Bo Doe", "\n".join(self._lines().values()))        # sent again: theirs to sign

    def test_someone_already_in_people_is_said_once_with_the_way_out(self):
        self._decision()
        self.db.add(models.NexusEmployee(id="e-jane", work_email="jd@greensglobal.com", personal_email="jane@gmail.com", first_name="Jane",
                                         last_name="Doe", company=ENT, status="active", created_at="2026-12-11T00:00:00"))
        self.db.commit()
        said = "\n".join(self._lines().values())
        self.assertIn("Jane Doe (Pipe Co): is already in People", said)
        self.assertNotIn("no final call", said)

    def test_a_packet_of_someone_who_left_is_not_waiting(self):
        self.db.add(models.NexusEmployee(id="e-left", work_email="l@greensglobal.com", first_name="Lee", last_name="Ft", company=ENT, status="offboarded"))
        for i, emp in enumerate(("e-left", "e-removed", "")):
            self.db.add(models.HrLifeEvent(id=f"ev-{i}", kind="hire", status="intake", entity_id=ENT, employee_id=emp, subject_name=f"Person {i}",
                                           created_by=OWNER, created_at="2026-12-16T00:00:00", intake_sent_at="2026-12-16T00:00:00", inputs={}))
        self.db.commit()
        said = "\n".join(self._lines().values())
        self.assertNotIn("Person 0", said)
        self.assertNotIn("Person 1", said)
        self.assertIn("Person 2", said)


class BoardTests(Case):
    def _row(self, cid, user=HR_USER):
        return next(c for c in hr.list_candidates(user=user, db=self.db) if c["id"] == cid)

    def test_an_offer_that_ended_says_how(self):
        cid = self._cand("offer")
        self.assertEqual(self._row(cid)["offerState"], "none")
        for i, (status, want) in enumerate((("voided", "voided"), ("sent", "out"), ("expired", "expired"))):
            self.db.add(models.HrLifeEvent(id=f"o{i}", kind="offer", status=status, candidate_id=cid, entity_id=ENT, created_at=f"2026-12-0{i + 1}"))
            self.db.commit()
            self.assertEqual(self._row(cid)["offerState"], want)

    def test_a_viewer_is_told_they_cannot_edit(self):
        cid = self._cand("screening")
        self.assertTrue(self._row(cid)["canEdit"])
        self.assertFalse(self._row(cid, {"email": "viewer@greensglobal.com", "level": 1})["canEdit"])

    def test_a_job_is_listed_through_its_last_day_in_california(self):
        today = hs.today_here().isoformat()
        op = models.HrJobOpening(id="o", status="open", valid_through=today)
        self.assertTrue(ho.is_listed(op))
        op.valid_through = (hs.today_here() - timedelta(days=1)).isoformat()
        self.assertFalse(ho.is_listed(op))

    def test_deleting_a_candidate_withdraws_the_interview_and_is_refused_under_an_open_offer(self):
        cid = self._add(role_id="role-analyst")["id"]
        self._schedule(cid)
        self.db.add(models.HrLifeEvent(id="ev-o", kind="offer", status="sent", candidate_id=cid, entity_id=ENT))
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            hr.delete_candidate(cid, user=HR_USER, db=self.db)
        self.assertEqual(e.exception.status_code, 409)
        self.db.query(models.HrLifeEvent).delete()
        self.db.commit()
        task = self._stage(cid).screen_task_id
        self.invites.clear()
        hr.delete_candidate(cid, user=HR_USER, db=self.db)
        self.assertEqual(self.invites, [("cancel", "ev1")])
        self.assertTrue(self.db.get(models.Task, task).completed)
        with self.assertRaises(HTTPException) as e:
            hr.delete_candidate(cid, user=HR_USER, db=self.db)
        self.assertEqual(e.exception.status_code, 404)


del PipelineCase, Case

if __name__ == "__main__":
    unittest.main()
