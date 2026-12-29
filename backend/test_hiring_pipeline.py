"""Hiring pipeline (Neil/Pranshu call, Oct 8) - intake, stage actions,
scheduling and the interview follow-up.

Intake: the role comes from the company's job roles and decides the title and
department; "Other" makes the typed role for the hiring company (and flags
it on Packets until it has one); a role of another
company is refused; email is checked; a candidate can be edited.

Stages: each stage has its own moves; Interview is reached only by
scheduling one (with who it is with - the Teams invite goes to the candidate
and the interviewers); the questionnaire is the role's, else General; another
round from Offer goes back to Interview; reschedule/cancel withdraw invites.

Run with: python -m unittest test_hiring_pipeline -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402
from routers import hr_interviews as hi  # noqa: E402

ENT, OTHER_ENT = "ent-pipe", "ent-other"
HR_USER = {"email": "hana.hr@greensglobal.com", "level": 5, "role": "admin"}
NEIL = "neil@greensglobal.com"


class PipelineCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.HrCandidate, models.HrStageEvent, models.NexusGroup, models.HrEntity,
                  models.HrDepartment, models.NexusEmployee, models.HrInterview, models.HrInterviewTemplate,
                  models.NexusNotification):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENT, name="Pipe Co"))
        self.db.add(models.HrEntity(id=OTHER_ENT, name="Other Co"))
        self.db.add(models.NexusGroup(id="role-analyst", name="Senior Analyst", department="Accounting",
                                      is_job_role=1, company_id=ENT))
        self.db.add(models.NexusGroup(id="role-shared", name="IT Support Associate", department="IT",
                                      is_job_role=1, company_id=""))
        self.db.add(models.NexusGroup(id="role-elsewhere", name="Chef", department="Kitchen",
                                      is_job_role=1, company_id=OTHER_ENT))
        self.db.add(models.NexusEmployee(id="e-neil", work_email=NEIL, first_name="Neil", last_name="K",
                                         company=ENT, status="active"))
        self.db.commit()
        # Graph is a side effect: record the invites instead of sending them.
        self.invites = []
        self.recorded, self.files = [], {}      # auto-record calls; hr-docs objects written
        self.record_problem = ""
        self._real_meet, self._real_cancel = hi._graph_create_meeting, hi._graph_cancel_meeting
        self._real_enable, self._real_put = hi._graph_enable_recording, hi._put_file

        def enable(iv):
            self.recorded.append(iv.join_url)
            return self.record_problem
        hi._graph_enable_recording = enable
        hi._put_file = lambda path, content, ctype: self.files.__setitem__(
            path, (len(content if isinstance(content, bytes) else content.read()), ctype))

        def meet(*a, **k):
            self.invites.append((a, k))
            return {"eventId": f"ev{len(self.invites)}", "joinUrl": "https://teams/x"}

        def cancel(org, ev):
            self.invites.append(("cancel", ev))
            return ""
        hi._graph_create_meeting, hi._graph_cancel_meeting = meet, cancel

    def tearDown(self):
        hi._graph_create_meeting, hi._graph_cancel_meeting = self._real_meet, self._real_cancel
        hi._graph_enable_recording, hi._put_file = self._real_enable, self._real_put
        self.db.close()

    def _add(self, **kw):
        # allow_duplicate: most tests add several Janes on purpose; the
        # duplicate warning has its own test.
        body = {"first_name": "Jane", "last_name": "Doe", "email": "jane@gmail.com", "phone": "555-0100", "company": ENT,
                "allow_duplicate": True}
        body.update(kw)
        return hr.create_candidate(hr.CandidateIn(**body), user=HR_USER, db=self.db)

    def _cand(self, stage="applied", **kw):
        c = self._add(**kw)
        self.db.query(models.HrCandidate).filter_by(id=c["id"]).update({"stage": stage})
        self.db.commit()
        return c["id"]

    def _schedule(self, cid, **kw):
        body = {"at": "2026-11-02T17:00:00Z"}
        body.update(kw)
        return hi.schedule_interview(cid, hi.ScheduleIn(**body), user=HR_USER, db=self.db)

    def _stage(self, cid):
        self.db.expire_all()
        return self.db.query(models.HrCandidate).filter_by(id=cid).first()


class IntakeTests(PipelineCase):
    def test_options_offer_the_company_roles_and_shared_ones_with_departments(self):
        out = hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)
        names = {r["name"]: r["department"] for r in out["roles"]}
        self.assertEqual(names, {"Senior Analyst": "Accounting", "IT Support Associate": "IT"})
        self.assertIn("Accounting", out["departments"])
        self.assertIn("LinkedIn", out["sources"])

    def test_role_supervisor_defaults_to_the_department_head_however_it_is_spelled(self):
        # Neil, Oct 22 (34:45): "Supervisor should be the department head" - the role says
        # "Accounting", the department list says "accounting ".
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="accounting ", lead_email="Head@greensglobal.com"))
        self.db.commit()
        out = hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)
        mgr = {r["name"]: r["defaultManagerEmail"] for r in out["roles"]}
        self.assertEqual(mgr, {"Senior Analyst": "head@greensglobal.com", "IT Support Associate": ""})

    def test_all_roles_for_questionnaire_links(self):
        out = hr.hiring_options(all_roles=True, user=HR_USER, db=self.db)
        self.assertEqual(len(out["roles"]), 3)
        self.assertIn("Other Co", [r["companyName"] for r in out["roles"]])

    def test_role_decides_title_and_department(self):
        c = self._add(role_id="role-analyst", role_title="typed by hand", department="Wrong")
        self.assertEqual((c["roleId"], c["roleTitle"], c["department"]), ("role-analyst", "Senior Analyst", "Accounting"))

    def test_other_makes_the_typed_role_for_the_hiring_company(self):
        # Neil, Oct 12: "Other" creates the role for that company - the typed
        # title and department are kept, and the candidate points at it.
        c = self._add(role_title="Leasing Coordinator", department="Operations")
        self.assertEqual((c["roleTitle"], c["department"], c["roleCreated"]),
                         ("Leasing Coordinator", "Operations", "Leasing Coordinator"))
        role = self.db.query(models.NexusGroup).filter_by(id=c["roleId"]).first()
        self.assertEqual((role.name, role.department, role.company_id, role.is_job_role, role.created_from),
                         ("Leasing Coordinator", "Operations", ENT, 1, "hiring"))
        self.assertEqual(role.allowed_modules, "")      # access is an administrator's call
        # The company now offers it like any other role.
        opts = hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)
        self.assertIn(("Leasing Coordinator", ENT), [(r["name"], r["companyId"]) for r in opts["roles"]])

    def test_other_reuses_a_role_of_that_name_instead_of_duplicating(self):
        c = self._add(role_title="senior analyst", department="Anything")
        self.assertEqual((c["roleId"], c["roleTitle"], c["department"], c["roleCreated"]),
                         ("role-analyst", "Senior Analyst", "Accounting", ""))
        c2 = self._add(role_title="IT Support Associate")       # shared roles count too
        self.assertEqual((c2["roleId"], c2["roleCreated"]), ("role-shared", ""))
        self.assertEqual(self.db.query(models.NexusGroup).filter_by(is_job_role=1).count(), 3)   # the three seeded, nothing new

    def test_a_hiring_born_role_is_flagged_on_packets_until_one_names_it(self):
        from routers import hr_life_events as hle_router
        c = self._add(role_title="Leasing Coordinator", department="Operations")
        flagged = hle_router.list_packets(user=HR_USER, db=self.db)["rolesNeedingPacket"]
        self.assertEqual([(r["id"], r["name"], r["companyId"]) for r in flagged],
                         [(c["roleId"], "Leasing Coordinator", ENT)])
        # A role made in Settings > Access is never flagged.
        self.assertNotIn("role-analyst", [r["id"] for r in flagged])
        # A hiring packet for the role clears it.
        self.db.add(models.HrPacketSetting(id="pk-lease", entity_id=ENT, event="hire", template_id="t1",
                                           role_ids=[c["roleId"]]))
        self.db.commit()
        self.assertEqual(hle_router.list_packets(user=HR_USER, db=self.db)["rolesNeedingPacket"], [])

    def test_role_of_another_company_is_refused(self):
        with self.assertRaises(HTTPException) as e:
            self._add(role_id="role-elsewhere")
        self.assertIn("different company", e.exception.detail)

    def test_bad_email_is_refused(self):
        with self.assertRaises(HTTPException):
            self._add(email="not-an-email")

    def test_edit_fixes_the_email_and_changes_the_role(self):
        c = self._add(email="jane.typo@gmail.com")
        out = hr.update_candidate(c["id"], hr.CandidateUpdate(email="Jane.Doe@Gmail.com", role_id="role-shared"),
                                  user=HR_USER, db=self.db)
        self.assertEqual((out["email"], out["roleTitle"], out["department"]), ("jane.doe@gmail.com", "IT Support Associate", "IT"))


class EditUpToOfferTests(PipelineCase):
    """Neil, 12/08/2026: "edit and update at any stage of that process" -
    up to Offer (Pranshu); from Offer on only the email changes."""

    def _edit(self, cid, **kw):
        return hr.update_candidate(cid, hr.CandidateUpdate(**kw), user=HR_USER, db=self.db)

    def test_in_decision_everything_still_changes_and_the_timeline_says_what(self):
        cid = self._cand("decision", role_id="role-analyst")
        out = self._edit(cid, first_name="Janet", phone="555-0199", role_id="role-shared", expected_start="2027-01-04")
        self.assertEqual((out["firstName"], out["roleTitle"]), ("Janet", "IT Support Associate"))
        edits = [r for r in hr.candidate_history(cid, user=HR_USER, db=self.db) if r["kind"] == "edit"]
        self.assertEqual(len(edits), 1)
        line = edits[0]["note"]
        self.assertIn("Role changed from Senior Analyst to IT Support Associate.", line)
        self.assertIn("Expected start set to 01/04/2027.", line)
        self.assertIn("Phone changed.", line)
        self.assertNotIn("555-0199", line)               # contact details are not repeated in the record
        self.assertEqual(edits[0]["byEmail"], HR_USER["email"])

    def test_saving_the_same_values_writes_no_line(self):
        cid = self._cand("interview")
        c = self._stage(cid)
        self._edit(cid, first_name=c.first_name, phone=c.phone)
        self.assertFalse([r for r in hr.candidate_history(cid, user=HR_USER, db=self.db) if r["kind"] == "edit"])

    def test_from_offer_on_only_the_email_changes(self):
        for stage in ("offer", "hired"):
            cid = self._cand(stage)
            for change in ({"first_name": "Other"}, {"phone": "555-0111"}, {"role_id": "role-shared"},
                           {"company": OTHER_ENT}, {"expected_start": "2027-02-01"}):
                with self.assertRaises(HTTPException) as e:
                    self._edit(cid, **change)
                self.assertEqual(e.exception.status_code, 409, (stage, change))
            self.assertIn("only the email", e.exception.detail)
        cid = self._cand("offer", email="jane.typo@gmail.com")
        c = self._stage(cid)
        out = self._edit(cid, email="jane.doe@gmail.com", first_name=c.first_name)   # unchanged values pass
        self.assertEqual(out["email"], "jane.doe@gmail.com")
        self.assertEqual(self._stage(cid).first_name, c.first_name)


class StageTests(PipelineCase):
    def _move(self, cid, stage):
        return hr.update_candidate(cid, hr.CandidateUpdate(stage=stage), user=HR_USER, db=self.db)

    def test_each_stage_has_its_own_moves(self):
        cid = self._cand("applied")
        self.assertEqual(self._move(cid, "screening")["stage"], "screening")
        with self.assertRaises(HTTPException) as e:      # Screening -> schedule, never "move"
            self._move(cid, "interview")
        self.assertIn("Schedule the interview", e.exception.detail)
        with self.assertRaises(HTTPException) as e:     # Hired by hand always says why
            self._move(cid, "hired")
        self.assertIn("why", e.exception.detail)
        self.assertEqual(self._move(cid, "rejected")["stage"], "rejected")
        self.assertEqual(self._move(cid, "applied")["stage"], "applied")     # reopen

    def test_skip_interview_goes_to_decision_only_on_purpose_and_says_who_and_why(self):
        # Neil, Oct 22: "it could be the interview has already happened".
        cid = self._cand("screening")
        with self.assertRaises(HTTPException):          # no flag: still refused
            self._move(cid, "decision")
        out = hr.update_candidate(cid, hr.CandidateUpdate(stage="decision", skip_interview=True,
                                                          stage_note="Met in person last week"),
                                  user=HR_USER, db=self.db)
        self.assertEqual((out["stage"], out["interviewSkippedBy"]), ("decision", HR_USER["email"]))
        moves = [r for r in hr.candidate_history(cid, user=HR_USER, db=self.db) if r["toStage"] == "decision"]
        self.assertEqual(moves[-1]["note"], "Interview skipped - Met in person last week")
        self.assertEqual(moves[-1]["byEmail"], HR_USER["email"])
        with self.assertRaises(HTTPException):          # the flag never opens any other move
            hr.update_candidate(self._cand("interview"), hr.CandidateUpdate(stage="decision", skip_interview=True),
                                user=HR_USER, db=self.db)
        self.assertEqual(self._move(cid, "screening")["interviewSkippedBy"], "")   # back: the interview is owed again
        self.db.query(models.Task).delete()
        self.db.commit()

    def test_scheduling_invites_candidate_and_interviewers_and_moves_to_interview(self):
        cid = self._cand("screening", role_id="role-analyst")
        out = self._schedule(cid, duration_min=60, interviewer_emails=[NEIL])
        self.assertTrue(out["inviteSent"])
        (args, kw), = self.invites
        self.assertEqual(args[3], "jane@gmail.com")
        self.assertEqual([a["email"] for a in kw["extra_attendees"]], [NEIL])
        self.assertEqual(out["interviewerEmails"], [NEIL])
        c = self._stage(cid)
        self.assertEqual((c.stage, c.interview_at), ("interview", "2026-11-02T17:00:00Z"))
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=NEIL).count())
        notes = [h.note for h in self.db.query(models.HrStageEvent).filter_by(candidate_id=cid).all()]
        self.assertTrue(any("with Neil K" in n for n in notes))
        rounds = hi.candidate_interviews(cid, user=HR_USER, db=self.db)
        self.assertEqual(rounds[0]["interviewerNames"], ["Neil K"])

    def test_scheduling_turns_auto_recording_on(self):
        cid = self._cand("screening")
        out = self._schedule(cid)
        self.assertEqual((out["autoRecord"], self.recorded), ("on", ["https://teams/x"]))
        notes = [e.note for e in self.db.query(models.HrStageEvent).filter_by(candidate_id=cid).all()]
        self.assertTrue(any("auto-recording on" in n for n in notes))

    def test_auto_recording_that_cannot_be_turned_on_does_not_stop_the_interview(self):
        self.record_problem = "Graph denied changing the meeting"
        cid = self._cand("screening")
        out = self._schedule(cid)
        self.assertTrue(out["autoRecord"].startswith("failed: Graph denied"))
        self.assertEqual(self._stage(cid).stage, "interview")

    def test_interviewers_must_be_nexus_people(self):
        cid = self._cand("screening")
        with self.assertRaises(HTTPException):
            self._schedule(cid, interviewer_emails=["x@y.com"])

    def test_questionnaire_is_the_roles_then_general(self):
        self.db.add(models.HrInterviewTemplate(id="q-gen", name="General", questions=[{"id": "1", "q": "Why us?"}],
                                               is_general=True))
        self.db.add(models.HrInterviewTemplate(id="q-an", name="Analyst", questions=[{"id": "2", "q": "Build a model"}],
                                               role_ids=["role-analyst"]))
        self.db.commit()
        a = self._cand("screening", role_id="role-analyst")
        b = self._cand("screening", role_id="role-shared")
        ia, ib = self._schedule(a), self._schedule(b, at="2026-11-02T18:00:00Z")
        self.assertEqual((ia["templateName"], ib["templateName"]), ("Analyst", "General"))
        self.assertEqual(ia["answers"][0]["q"], "Build a model")
        none = self._schedule(self._cand("screening"), template_id="none")
        self.assertEqual(none["answers"], [])

    def test_linking_a_role_moves_it_off_the_old_questionnaire_and_one_general(self):
        # Questions carry their section (Oct 14; any section since 12/08/2026): a plain string is competence.
        grouped = hi.create_template(hi.TemplateIn(name="G", questions=[{"q": "Start when?", "group": "availability"}, "Last role?",
                                                                        {"q": "x", "group": "s-own"}]), user=HR_USER, db=self.db)
        self.assertEqual([q["group"] for q in grouped["questions"]], ["availability", "competence", "s-own"])
        q1 = hi.create_template(hi.TemplateIn(name="A", questions=["q"], role_ids=["role-analyst"], is_general=True),
                                user=HR_USER, db=self.db)
        q2 = hi.create_template(hi.TemplateIn(name="B", questions=["q"], role_ids=["role-analyst"], is_general=True),
                                user=HR_USER, db=self.db)
        self.db.expire_all()
        t1 = self.db.query(models.HrInterviewTemplate).filter_by(id=q1["id"]).first()
        t2 = self.db.query(models.HrInterviewTemplate).filter_by(id=q2["id"]).first()
        self.assertEqual((t1.role_ids, bool(t1.is_general)), ([], False))
        self.assertEqual((t2.role_ids, bool(t2.is_general)), (["role-analyst"], True))

    def test_any_number_of_named_sections_and_questions_that_keep_their_ids(self):
        # Neil, 12/08/2026: "as many sections and as many questions as I want".
        body = [{"q": "Tell me about a hard customer", "group": "character"},
                {"q": "Walk me through a move-in", "group": "s-ops", "groupLabel": "Site Operations"},
                {"q": "How do you audit a unit?", "group": "s-ops", "groupLabel": "Site Operations"},
                {"q": "Which software?", "group": "s-tools", "groupLabel": "Tools"}, {"q": "   ", "group": "s-empty"}]
        t = hi.create_template(hi.TemplateIn(name="Site Manager", questions=body), user=HR_USER, db=self.db)
        qs = t["questions"]
        self.assertEqual([(q["group"], q["groupLabel"]) for q in qs], [
            ("character", "Character"), ("s-ops", "Site Operations"), ("s-ops", "Site Operations"), ("s-tools", "Tools")])
        # A save keeps each question's id; a renamed section renames every question in it.
        again = [{**q, "groupLabel": "Operations" if q["group"] == "s-ops" else q["groupLabel"]} for q in qs]
        t2 = hi.update_template(t["id"], hi.TemplateIn(name="Site Manager", questions=again), user=HR_USER, db=self.db)
        self.assertEqual([q["id"] for q in t2["questions"]], [q["id"] for q in qs])
        self.assertEqual({q["groupLabel"] for q in t2["questions"] if q["group"] == "s-ops"}, {"Operations"})
        # An interview copies the section name, so a later rename leaves it alone.
        self.db.query(models.HrInterviewTemplate).filter_by(id=t["id"]).update({"role_ids": ["role-analyst"]})
        self.db.commit()
        iv = self._schedule(self._cand("screening", role_id="role-analyst"))
        self.assertEqual([a["groupLabel"] for a in iv["answers"]], ["Character", "Operations", "Operations", "Tools"])

    def test_sections_and_questions_have_limits_and_older_ones_read_with_names(self):
        with self.assertRaises(HTTPException):
            hi.create_template(hi.TemplateIn(name="Too many", questions=[{"q": f"Q{i}", "group": f"s-{i}"} for i in range(21)]),
                               user=HR_USER, db=self.db)
        with self.assertRaises(HTTPException):
            hi.create_template(hi.TemplateIn(name="Too many", questions=[f"Q{i}" for i in range(101)]), user=HR_USER, db=self.db)
        with self.assertRaises(HTTPException):
            hi.create_template(hi.TemplateIn(name="Bad", questions=[{"q": "x", "group": "<b>"}]), user=HR_USER, db=self.db)
        self.db.add(models.HrInterviewTemplate(id="q-old", name="Old", questions=[{"id": "1", "q": "Why us?", "group": "availability"},
                                                                                {"id": "2", "q": "No group"}]))
        self.db.commit()
        old = next(t for t in hi.list_templates(user=HR_USER, db=self.db) if t["id"] == "q-old")
        self.assertEqual([q["groupLabel"] for q in old["questions"]], ["Availability", "Competence"])

    def test_another_round_from_offer_goes_back_to_interview(self):
        cid = self._cand("offer")
        self._schedule(cid)
        self.assertEqual(self._stage(cid).stage, "interview")

    def test_reschedule_withdraws_the_old_invite_and_cancel_clears_the_date(self):
        cid = self._cand("screening")
        first = self._schedule(cid)
        second = self._schedule(cid, at="2026-11-03T17:00:00Z", replace_interview_id=first["id"])
        self.assertIn(("cancel", "ev1"), self.invites)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrInterview).filter_by(id=first["id"]).first().status, "canceled")
        board = {c["id"]: c for c in hr.list_candidates(user=HR_USER, db=self.db)}
        self.assertEqual(board[cid]["interview"]["at"], "2026-11-03T17:00:00Z")
        self.assertEqual(board[cid]["interview"]["interviewers"], [HR_USER["email"]])
        hi.cancel_interview(second["id"], user=HR_USER, db=self.db)
        self.assertEqual(self._stage(cid).interview_at, "")

    def test_no_email_no_invite(self):
        cid = self._cand("screening")
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"email": ""})   # a candidate from before email was required
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            self._schedule(cid)
        self.assertIn("email", e.exception.detail)


class BoardTests(PipelineCase):
    """The hiring board (Neil, Oct 14): required contact details, the expected
    interview date, moving back, and rejected candidates leaving the board."""

    def test_last_name_email_and_phone_are_required(self):
        for field in ("last_name", "email", "phone"):
            with self.assertRaises(HTTPException) as e:
                self._add(**{field: ""})
            self.assertEqual(e.exception.status_code, 400)

    def test_the_expected_interview_date_is_kept(self):
        c = self._add(expected_interview_on="2030-11-05")
        self.assertEqual(c["expectedInterviewOn"], "2030-11-05")
        with self.assertRaises(HTTPException):
            self._add(expected_interview_on="11/05/2030")

    def test_any_earlier_stage_but_never_out_of_hired(self):
        cid = self._cand("offer")
        out = hr.update_candidate(cid, hr.CandidateUpdate(stage="screening", stage_note="Needs another look"),
                                  user=HR_USER, db=self.db)
        self.assertEqual(out["stage"], "screening")
        cid2 = self._cand("hired")
        with self.assertRaises(HTTPException):
            hr.update_candidate(cid2, hr.CandidateUpdate(stage="offer"), user=HR_USER, db=self.db)

    def test_mark_hired_by_hand_needs_a_reason(self):
        cid = self._cand("offer")
        with self.assertRaises(HTTPException) as e:
            hr.update_candidate(cid, hr.CandidateUpdate(stage="hired"), user=HR_USER, db=self.db)
        self.assertIn("why", e.exception.detail)

    def test_mark_hired_by_hand_from_any_open_stage(self):
        # Neil, 12/15/2026: an offer made outside Nexus - Decision (step 4)
        # straight to Hired (step 6), and every other open stage too.
        for stage in ("applied", "screening", "interview", "decision", "offer"):
            cid = self._cand(stage, email=f"jane.{stage}@gmail.com")
            out = hr.update_candidate(cid, hr.CandidateUpdate(stage="hired", stage_note="Offer signed on paper", worker_type="employee"),
                                      user=HR_USER, db=self.db)
            self.assertEqual(out["stage"], "hired", stage)
            self.assertTrue(out["employeeId"], stage)       # in People as Onboarding
        with self.assertRaises(HTTPException):             # a rejected candidate is reopened first
            hr.update_candidate(self._cand("rejected"), hr.CandidateUpdate(stage="hired", stage_note="x", worker_type="employee"),
                                user=HR_USER, db=self.db)

    def test_hired_by_hand_withdraws_the_interview_still_booked(self):
        cid = self._cand("interview")
        iv = models.HrInterview(id="iv-booked", candidate_id=cid, at="2030-01-05T17:00:00Z", status="scheduled")
        self.db.add(iv)
        self.db.commit()
        hr.update_candidate(cid, hr.CandidateUpdate(stage="hired", stage_note="Hired at the job fair", worker_type="employee"),
                            user=HR_USER, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrInterview).filter_by(id="iv-booked").first().status, "canceled")

    def test_rejected_leave_the_board_by_hand_or_after_90_days_and_reopen_brings_them_back(self):
        cid = self._cand("screening")
        out = hr.update_candidate(cid, hr.CandidateUpdate(stage="rejected"), user=HR_USER, db=self.db)
        self.assertFalse(out["inactive"])
        out = hr.update_candidate(cid, hr.CandidateUpdate(inactive=True), user=HR_USER, db=self.db)
        self.assertTrue(out["inactive"])
        out = hr.update_candidate(cid, hr.CandidateUpdate(stage="applied", stage_note="Reopened"), user=HR_USER, db=self.db)
        self.assertFalse(out["inactive"])
        cid2 = self._cand("screening")
        hr.update_candidate(cid2, hr.CandidateUpdate(stage="rejected"), user=HR_USER, db=self.db)
        self.db.query(models.HrCandidate).filter_by(id=cid2).update({"rejected_at": "2020-01-01T00:00:00"})
        self.db.commit()
        self.assertTrue(next(c for c in hr.list_candidates(user=HR_USER, db=self.db) if c["id"] == cid2)["inactive"])
        with self.assertRaises(HTTPException):
            hr.update_candidate(self._cand("applied"), hr.CandidateUpdate(inactive=True), user=HR_USER, db=self.db)


class NotesTimelineTests(PipelineCase):
    """One notes section (Neil, Oct 14): every note, move and finished
    interview, each with who and when."""

    def test_notes_moves_and_the_add_form_note_are_one_timeline(self):
        c = self._add(notes="Strong resume")
        hr.add_candidate_note(c["id"], hr.CandidateNoteIn(note="Great on the phone screen"), user=HR_USER, db=self.db)
        hr.update_candidate(c["id"], hr.CandidateUpdate(stage="screening", stage_note="Looks good"), user=HR_USER, db=self.db)
        rows = hr.candidate_history(c["id"], user=HR_USER, db=self.db)
        self.assertEqual([r["kind"] for r in rows], ["move", "note", "note", "move"])
        self.assertEqual([r["note"] for r in rows[1:]], ["Strong resume", "Great on the phone screen", "Looks good"])
        self.assertTrue(all(r["byEmail"] == HR_USER["email"] and r["createdAt"] and r["byName"] for r in rows))
        with self.assertRaises(HTTPException):
            hr.add_candidate_note(c["id"], hr.CandidateNoteIn(note="   "), user=HR_USER, db=self.db)

    def test_the_old_notes_box_still_shows(self):
        cid = self._cand("screening")
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"notes": "Written before the timeline"})
        self.db.commit()
        rows = hr.candidate_history(cid, user=HR_USER, db=self.db)
        legacy = [r for r in rows if r.get("legacy")]
        self.assertEqual(legacy[0]["note"], "Written before the timeline")


class ScreeningTaskTests(PipelineCase):
    """Neil, Oct 14: a new candidate -> one "Screen <name>" task for the
    department head and everyone above them, due the business day before the
    interview, following it when it is booked."""

    def _chain(self):
        for eid, email, mgr in (("e-head", "head@greensglobal.com", "boss@greensglobal.com"),
                                ("e-boss", "boss@greensglobal.com", "")):
            self.db.add(models.NexusEmployee(id=eid, work_email=email, first_name=eid[2:].title(), last_name="X",
                                             company=ENT, status="active", manager_email=mgr))
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email="head@greensglobal.com"))
        self.db.commit()

    def tearDown(self):
        self.db.query(models.Task).delete()
        self.db.query(models.TaskAttachment).delete()
        self.db.commit()
        super().tearDown()

    def test_the_head_and_up_get_one_task_due_the_business_day_before(self):
        self._chain()
        c = self._add(role_id="role-analyst", expected_interview_on="2030-11-05")      # a Tuesday
        cand = self.db.query(models.HrCandidate).filter_by(id=c["id"]).one()
        task = self.db.query(models.Task).filter_by(id=cand.screen_task_id).one()
        self.assertEqual(task.assignee_emails, ["head@greensglobal.com", "boss@greensglobal.com"])
        self.assertEqual(task.due_on, "2030-11-04")
        self.assertIn("Screen Jane Doe", task.title)
        bells = {n.recipient for n in self.db.query(models.NexusNotification).filter(
            models.NexusNotification.title.like("Screen %")).all()}
        self.assertEqual(bells, {"head@greensglobal.com", "boss@greensglobal.com"})
        # booking the interview on a Monday moves it to the Friday before
        self._schedule(c["id"], at="2030-11-11T17:00:00Z")
        self.db.expire_all()
        self.assertEqual(self.db.query(models.Task).filter_by(id=cand.screen_task_id).one().due_on, "2030-11-08")
        # rejecting closes it
        hr.update_candidate(c["id"], hr.CandidateUpdate(stage="rejected"), user=HR_USER, db=self.db)
        self.db.expire_all()
        self.assertTrue(self.db.query(models.Task).filter_by(id=cand.screen_task_id).one().completed)

    def test_the_resume_rides_on_the_task_and_comments_become_notes(self):
        import io
        import task_files
        from fastapi import UploadFile
        import hiring_screening
        self._chain()
        c = self._add(role_id="role-analyst")
        cand = self.db.query(models.HrCandidate).filter_by(id=c["id"]).one()
        real = task_files.store_bytes
        task_files.store_bytes = lambda name, raw, ct: f"https://x/storage/v1/object/public/task-files/tasks/{name}"
        try:
            hr.upload_resume(c["id"], UploadFile(filename="jane.pdf", file=io.BytesIO(b"%PDF-1.4 resume")), user=HR_USER, db=self.db)
        finally:
            task_files.store_bytes = real
        att = self.db.query(models.TaskAttachment).filter_by(task_id=cand.screen_task_id).all()
        self.assertEqual([a.name for a in att], ["Resume - jane.pdf"])
        task = self.db.query(models.Task).filter_by(id=cand.screen_task_id).one()
        self.assertIn(att[0].id, task.attachment_ids)
        # a manager's comment lands on the candidate's notes, with who wrote it
        # comments are HTML (a mention is a link) - the note is the text (Oct 16)
        self.assertTrue(hiring_screening.note_from_comment(
            self.db, cand.screen_task_id, "head@greensglobal.com",
            '<p><a target="_blank" href="mailto:hr@greensglobal.com">@Pranshu Pandey</a> Strong resume, call them</p><p></p>'))
        self.db.commit()
        rows = hr.candidate_history(c["id"], user=HR_USER, db=self.db)
        note = [r for r in rows if r["kind"] == "note"][-1]
        self.assertEqual((note["note"], note["byEmail"]), ("@Pranshu Pandey Strong resume, call them", "head@greensglobal.com"))
        self.assertFalse(hiring_screening.note_from_comment(self.db, "not-a-screening-task", "x@y.com", "hi"))

    def test_no_department_head_falls_back_to_the_hr_contact(self):
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": NEIL})
        self.db.commit()
        c = self._add(role_id="role-analyst")
        cand = self.db.query(models.HrCandidate).filter_by(id=c["id"]).one()
        task = self.db.query(models.Task).filter_by(id=cand.screen_task_id).one()
        self.assertEqual(task.assignee_emails, [NEIL])
        self.assertEqual(task.due_on, "")          # no interview date yet


class FollowupBase(PipelineCase):
    """End Interview merges everything (Neil: "when we clicked end, it should
    just take all of this stuff in and merge it all"); the transcript can be
    late, so Nexus keeps trying."""

    def setUp(self):
        super().setUp()
        self.db.add(models.HrInterviewTemplate(id="q-gen", name="General", is_general=True,
                                               questions=[{"id": "q1", "q": "Last role?"}, {"id": "q2", "q": "Why us?"}]))
        self.db.commit()
        self.cid = self._cand("screening")
        self.iv = self._schedule(self.cid, interviewer_emails=[NEIL])
        self.transcript_ready = False
        self.recording_ready = False
        self.claude_calls = []
        self._real_ai = hi.ai_on
        hi.ai_on = lambda: True             # these tests score - AI switched on
        self._real_fetch, self._real_claude = hi._fetch_transcript, hi._claude
        self._real_fetch_rec = hi._fetch_recording

        def fetch(db, iv):
            if not self.transcript_ready:
                raise HTTPException(404, "No transcript yet")
            iv.transcript = "WEBVTT\n\nJane: I ran month-end close. I like your projects."
            hi._save_transcript_file(db, iv)

        def fetch_rec(db, iv):
            if not self.recording_ready:
                raise HTTPException(404, "No recording yet")
            iv.recording_path, iv.recording_size = f"interviews/{iv.id}/recording.mp4", 123456
            hi._attach_to_employee(db, iv)
        hi._fetch_recording = fetch_rec

        def claude(prompt, max_tokens=3000):
            self.claude_calls.append(prompt)
            if "transcribing" in prompt:
                return '[{"qid": "q1", "answer": "AI: month-end close"}, {"qid": "q2", "answer": "AI: likes the projects"}]'
            return '{"scores": [{"qid": "q1", "score": 7, "rationale": "ok"}, {"qid": "q2", "score": 6, "rationale": "ok"}], "total": 68, "summary": "Solid."}'
        hi._fetch_transcript, hi._claude = fetch, claude

    def tearDown(self):
        hi._fetch_transcript, hi._claude = self._real_fetch, self._real_claude
        hi._fetch_recording = self._real_fetch_rec
        hi.ai_on = self._real_ai
        super().tearDown()

    def _rec_step(self):
        iv = self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()
        hi.recording_step(self.db, iv)
        self.db.commit()
        self.db.expire_all()
        return self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()

    def _finish(self, answers):
        return hi.finish_interview(self.iv["id"], hi.FinishIn(answers=answers), user=HR_USER, db=self.db)

    def _step(self):
        iv = self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()
        hi.followup_step(self.db, iv)
        self.db.commit()
        self.db.expire_all()
        return self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()


class FollowupTests(FollowupBase):
    """The follow-up with AI scoring switched on."""

    def test_the_recording_is_pulled_and_lands_on_the_employee_once_hired(self):
        out = self._finish([])
        self.assertEqual(out["recordingStatus"], "waiting")
        iv = self._rec_step()                               # not published yet
        self.assertEqual((iv.recording_status, iv.recording_attempts), ("waiting", 1))
        self.transcript_ready = True
        self._step()                                        # transcript -> file saved
        iv = self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()
        self.assertEqual(iv.transcript_path, f"interviews/{iv.id}/transcript.vtt")
        self.assertIn(iv.transcript_path, self.files)
        self.recording_ready = True
        iv = self._rec_step()
        self.assertEqual((iv.recording_status, iv.recording_path), ("done", f"interviews/{iv.id}/recording.mp4"))
        self.assertTrue(any("recording saved" in n.title.lower() for n in
                            self.db.query(models.NexusNotification).filter_by(recipient=NEIL).all()))
        # Not an employee yet - nothing on a profile. Hire -> both files on their Documents.
        self.assertEqual(self.db.query(models.HrDocument).filter(
            models.HrDocument.storage_path.in_([iv.recording_path, iv.transcript_path])).count(), 0)
        cand = self.db.query(models.HrCandidate).filter_by(id=self.cid).first()
        emp = hr.create_employee_from_candidate(self.db, cand, HR_USER["email"])
        self.db.commit()
        docs = {d.file_name: d.storage_path for d in self.db.query(models.HrDocument).filter_by(employee_id=emp.id).all()}
        self.assertEqual(set(docs.values()), {iv.recording_path, iv.transcript_path})
        self.assertTrue(all(n.startswith("Interview 11/02/2026 - ") for n in docs))
        # Hiring again never duplicates; the profile lists the round with its files.
        hi.attach_interview_files(self.db, cand)
        self.assertEqual(self.db.query(models.HrDocument).filter_by(employee_id=emp.id).count(), 2)
        rows = hi.employee_interviews(emp.id, user=HR_USER, db=self.db)
        self.assertEqual((len(rows), rows[0]["hasRecording"], rows[0]["hasTranscriptFile"]), (1, True, True))

    def test_a_recording_that_arrives_after_the_hire_still_lands_on_the_profile(self):
        cand = self.db.query(models.HrCandidate).filter_by(id=self.cid).first()
        emp = hr.create_employee_from_candidate(self.db, cand, HR_USER["email"])
        self.db.commit()
        self._finish([])
        self.recording_ready = True
        self._rec_step()
        self.assertEqual([d.file_name for d in self.db.query(models.HrDocument).filter_by(employee_id=emp.id).all()],
                         ["Interview 11/02/2026 - Recording.mp4"])

    def test_recording_setup_problem_fails_with_the_reason(self):
        hi._fetch_recording = lambda db, iv: (_ for _ in ()).throw(HTTPException(502, "Graph denied reading the recording"))
        self._finish([])
        iv = self._rec_step()
        self.assertEqual(iv.recording_status, "failed")
        self.assertIn("Graph denied", iv.recording_note)

    def test_end_waits_for_the_transcript_then_fills_only_blanks_and_scores(self):
        typed = [{"qid": "q1", "q": "Last role?", "answer": "Typed: ran the close", "score": None, "rationale": ""},
                 {"qid": "q2", "q": "Why us?", "answer": "", "score": None, "rationale": ""}]
        out = self._finish(typed)
        self.assertEqual((out["status"], out["followupStatus"]), ("completed", "waiting"))
        iv = self._step()                                   # Teams has not published yet
        self.assertEqual(iv.followup_status, "waiting")
        self.assertGreater(iv.followup_next_at, out["createdAt"])
        self.transcript_ready = True
        iv = self._step()
        self.assertEqual((iv.status, iv.followup_status, iv.total_score), ("scored", "done", 68.0))
        answers = {a["qid"]: a["answer"] for a in iv.answers}
        self.assertEqual(answers, {"q1": "Typed: ran the close", "q2": "AI: likes the projects"})
        self.assertTrue(any("Interview Scored" in n.title for n in
                            self.db.query(models.NexusNotification).filter_by(recipient=NEIL).all()))

    def test_a_setup_problem_still_scores_the_typed_answers(self):
        hi._fetch_transcript = lambda db, iv: (_ for _ in ()).throw(HTTPException(502, "Graph denied reading the meeting"))
        self._finish([{"qid": "q1", "q": "Last role?", "answer": "Typed", "score": None, "rationale": ""}])
        iv = self._step()
        self.assertEqual((iv.status, iv.followup_status), ("scored", "done"))
        self.assertIn("Graph denied", iv.followup_note)

    def test_nothing_to_score_fails_with_a_reason_after_the_retries(self):
        self._finish([])
        for _ in range(len(hi.FOLLOWUP_BACKOFF_MIN) + 1):
            iv = self._step()
        self.assertEqual(iv.followup_status, "failed")
        self.assertIn("paste the transcript", iv.followup_note)


class AfterMeetingTests(FollowupTests):
    """Neil, Oct 19: the transcript was "not operational" - it only ever
    started when someone clicked End Interview. Now the clock starts it."""

    def _past(self):
        self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).update(
            {"at": "2026-01-05T15:00:00Z", "join_url": "https://teams/x"})
        self.db.commit()

    def test_a_finished_meeting_is_picked_up_and_the_transcript_completes_it(self):
        self._past()
        self.assertEqual(hi.start_after_meeting(self.db), 1)
        self.db.commit()
        iv = self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).first()
        self.assertEqual((iv.status, iv.followup_status, iv.recording_status), ("scheduled", "waiting", "waiting"))
        self.assertEqual(hi.start_after_meeting(self.db), 0)          # once only
        self.transcript_ready = True
        iv = self._step()
        self.assertIn(iv.status, ("completed", "scored"))
        self.assertEqual(self._stage(self.cid).stage, "decision")

    def test_no_transcript_after_the_meeting_fails_quietly(self):
        self._past()
        hi.start_after_meeting(self.db)
        self.db.commit()
        for _ in range(len(hi.FOLLOWUP_BACKOFF_MIN) + 1):
            iv = self._step()
        self.assertEqual((iv.status, iv.followup_status), ("scheduled", "failed"))
        self.assertIn("End Interview", iv.followup_note)
        self.assertEqual(self._stage(self.cid).stage, "interview")
        self.assertFalse(self.db.query(models.NexusNotification).filter(
            models.NexusNotification.title.like("Interview Not Scored%")).count())

    def test_a_meeting_still_running_is_left_alone(self):
        from datetime import datetime, timedelta, timezone
        soon = (datetime.now(timezone.utc) - timedelta(minutes=20)).isoformat().replace("+00:00", "Z")
        self.db.query(models.HrInterview).filter_by(id=self.iv["id"]).update({"at": soon, "join_url": "https://teams/x"})
        self.db.commit()
        self.assertEqual(hi.start_after_meeting(self.db), 0)          # 45 minutes long - not over yet


class TranscriptRefusalTests(unittest.TestCase):
    """A 403 on the transcripts list used to read as "not published yet" and
    was retried for two hours."""

    def test_a_refusal_is_a_setup_problem(self):
        class R:
            status_code, is_success, text = 403, False, "Forbidden"
        real = (hi._graph_token, hi._graph_meeting_ids, hi.httpx.get)
        hi._graph_token = lambda: "t"
        hi._graph_meeting_ids = lambda h, iv, db=None: ("oid", "mid")
        hi.httpx.get = lambda *a, **k: R()
        try:
            with self.assertRaises(HTTPException) as ctx:
                hi._fetch_transcript(None, models.HrInterview(id="x", join_url="https://teams/x"))
        finally:
            hi._graph_token, hi._graph_meeting_ids, hi.httpx.get = real
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("OnlineMeetingTranscript.Read.All", ctx.exception.detail)


class DecisionTests(PipelineCase):
    """Neil, Oct 19: interview over -> Decision. Everyone who interviewed says
    Yes or No and why (on a task - Pranshu, Oct 20), the department head makes
    the final call, then HR makes the offer."""

    HEAD = "head@greensglobal.com"

    def setUp(self):
        super().setUp()
        self.db.add(models.NexusEmployee(id="e-head", work_email=self.HEAD, first_name="Hedy", last_name="Lead",
                                         company=ENT, status="active"))
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email=self.HEAD))
        self.db.commit()
        self.cid = self._cand("screening", role_id="role-analyst")
        self.iv = self._schedule(self.cid, interviewer_emails=[NEIL])

    def tearDown(self):
        self.db.query(models.Task).delete()
        self.db.commit()
        super().tearDown()

    def _task(self):
        self.db.expire_all()
        return self.db.query(models.Task).filter_by(id=self._stage(self.cid).decision_task_id).first()

    def _end(self):
        hi.finish_interview(self.iv["id"], hi.FinishIn(answers=[]), user=HR_USER, db=self.db)

    def test_end_interview_opens_decision_with_one_task_for_interviewers_and_the_head(self):
        self._end()
        self.assertEqual(self._stage(self.cid).stage, "decision")
        t = self._task()
        self.assertEqual(t.assignee_emails, [NEIL, self.HEAD])
        self.assertIn("Decide on Jane Doe", t.title)
        self.assertTrue(t.due_on)
        bells = {n.recipient for n in self.db.query(models.NexusNotification).filter(
            models.NexusNotification.title.like("Decide on %")).all()}
        self.assertEqual(bells, {NEIL, self.HEAD})

    def test_votes_count_and_the_heads_answer_is_the_final_call(self):
        import hiring_decision as hd
        self._end()
        tid = self._task().id
        self.assertTrue(hd.vote_from_comment(self.db, tid, NEIL, "<p>No - not enough Intacct</p>"))
        self.db.commit()
        self.assertEqual(self._stage(self.cid).decision, "")          # an interviewer does not decide
        self.assertTrue(hd.vote_from_comment(self.db, tid, self.HEAD, "<p>Thanks all.</p>"))   # just a note
        self.assertTrue(hd.vote_from_comment(self.db, tid, self.HEAD, "<p>Yes - I will train them</p>"))
        self.db.commit()
        c = self._stage(self.cid)
        self.assertEqual((c.decision, c.decision_by), ("hire", self.HEAD))
        self.assertTrue(self._task().completed)
        self.assertTrue(self.db.query(models.NexusNotification).filter(
            models.NexusNotification.recipient == HR_USER["email"],
            models.NexusNotification.title == "Final Call On Jane Doe: Hire").count())
        out = hr.candidate_decision(self.cid, user=HR_USER, db=self.db)
        votes = {v["email"]: v["vote"] for v in out["votes"]}
        self.assertEqual(votes, {NEIL: "no", self.HEAD: "yes"})
        self.assertEqual(out["decision"], "hire")
        kinds = [r["kind"] for r in hr.candidate_history(self.cid, user=HR_USER, db=self.db)]
        self.assertEqual(kinds.count("vote"), 2)
        self.assertFalse(hd.vote_from_comment(self.db, "another-task", NEIL, "Yes"))

    def test_another_round_from_decision_goes_back_to_interview_and_closes_the_task(self):
        self._end()
        t = self._task()
        self._schedule(self.cid, at="2026-11-09T17:00:00Z", interviewer_emails=[NEIL])
        self.assertEqual(self._stage(self.cid).stage, "interview")
        self.db.expire_all()
        self.assertTrue(self.db.query(models.Task).filter_by(id=t.id).one().completed)

    def test_decision_comes_between_interview_and_offer(self):
        with self.assertRaises(HTTPException):          # no hand jump from Interview to Offer
            hr.update_candidate(self.cid, hr.CandidateUpdate(stage="offer"), user=HR_USER, db=self.db)
        hr.update_candidate(self.cid, hr.CandidateUpdate(stage="decision"), user=HR_USER, db=self.db)
        self.assertEqual(self._stage(self.cid).stage, "decision")
        self.assertTrue(self._task())
        hr.update_candidate(self.cid, hr.CandidateUpdate(stage="rejected"), user=HR_USER, db=self.db)
        self.assertTrue(self._task().completed)

    def test_the_backup_then_the_global_admins_decide_when_the_head_is_gone(self):
        # Neil, Oct 22 6:52: department head + backup, a Global Admin as the stop gap.
        import hiring_decision as hd
        import hiring_screening as hs
        backup = "backup@greensglobal.com"
        self.db.add(models.NexusEmployee(id="e-bk", work_email=backup, first_name="Bea", last_name="Kup",
                                         company=ENT, status="active"))
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"backup_email": backup})
        self.db.query(models.NexusEmployee).filter_by(id="e-head").update({"status": "offboarded"})
        self.db.commit()
        cand = self._stage(self.cid)
        self.assertEqual((hs.department_head(self.db, cand), hd.decider(self.db, cand)), (backup, backup))
        self.db.query(models.NexusEmployee).filter_by(id="e-bk").update({"status": "offboarded"})
        self.db.add(models.NexusRole(email=NEIL, role="owner"))
        self.db.commit()
        try:
            self.assertEqual(hs.department_head(self.db, cand), "")
            self.assertEqual(hd.decider(self.db, cand), NEIL)          # never nobody
            self.assertEqual(hs.screeners(self.db, cand), [NEIL])      # screening too
        finally:
            self.db.query(models.NexusRole).delete()
            self.db.commit()

    def _no_head_with_hr(self):
        """Ops before 12/08/2026: no department head, so the HR contact got the final call."""
        hr_contact = "hr.contact@greensglobal.com"
        self.db.add(models.NexusEmployee(id="e-hrc", work_email=hr_contact, first_name="Cara", last_name="Hr",
                                         company=ENT, status="active"))
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": hr_contact})
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"lead_email": ""})
        self.db.commit()
        self._end()
        self.assertEqual(self._task().assignee_emails, [NEIL, hr_contact])
        return hr_contact

    def test_a_head_set_after_the_task_opened_takes_the_final_call_on_it(self):
        # Neil, 12/08/2026: Denise's task still asked Charmi after Ops got its head.
        hr_contact = self._no_head_with_hr()
        out = hr.candidate_decision(self.cid, user=HR_USER, db=self.db)
        self.assertEqual((out["noHead"], out["department"], out["companyId"]), (True, "Accounting", ENT))
        hr.update_department(ENT, "d-acct", hr.DepartmentUpdate(lead_email=self.HEAD), user=HR_USER, db=self.db)
        t = self._task()
        self.assertEqual(t.assignee_emails, [NEIL, self.HEAD])         # the old final call comes off
        self.assertIn("Hedy Lead makes the final call", t.description)
        self.assertNotIn(hr_contact, t.assignee_emails)
        bells = lambda: self.db.query(models.NexusNotification).filter(   # noqa: E731
            models.NexusNotification.recipient == self.HEAD,
            models.NexusNotification.title.like("Decide on %")).count()
        self.assertEqual(bells(), 1)
        out = hr.candidate_decision(self.cid, user=HR_USER, db=self.db)
        self.assertEqual((out["decider"], out["noHead"]), (self.HEAD, False))
        hr.update_department(ENT, "d-acct", hr.DepartmentUpdate(backup_email=NEIL), user=HR_USER, db=self.db)
        self.assertEqual(bells(), 1)                                     # the same head: no second bell

    def test_the_morning_pass_catches_a_head_set_any_other_way(self):
        import hiring_decision as hd
        self._no_head_with_hr()
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"lead_email": self.HEAD})
        self.db.commit()
        self.assertEqual(hd.run_daily(), 1)
        self.assertEqual(self._task().assignee_emails, [NEIL, self.HEAD])
        self.assertEqual(hd.run_daily(), 0)                              # idempotent

    def test_a_decided_task_is_left_alone(self):
        import hiring_decision as hd
        self._no_head_with_hr()
        self.db.query(models.HrCandidate).filter_by(id=self.cid).update({"decision": "hire"})
        self.db.query(models.HrDepartment).filter_by(id="d-acct").update({"lead_email": self.HEAD})
        self.db.commit()
        self.assertEqual(hd.run_daily(), 0)

    def test_parse_vote(self):
        from hiring_decision import parse_vote
        for text, want in (("Yes - great", "yes"), ("yes.", "yes"), ("Hire", "yes"), ("\U0001F44D", "yes"),
                           ("No", "no"), ("no, sorry", "no"), ("Reject", "no"), ("\U0001F44E nope", "no"),
                           ("Not sure yet", ""), ("Yesterday they said", ""), ("Nothing to add", ""), ("", "")):
            self.assertEqual(parse_vote(text), want, text)

    def test_hr_contact_screens_with_the_department_head(self):
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": NEIL})
        self.db.commit()
        c = self._add(role_id="role-analyst")
        cand = self.db.query(models.HrCandidate).filter_by(id=c["id"]).one()
        task = self.db.query(models.Task).filter_by(id=cand.screen_task_id).one()
        self.assertEqual(task.assignee_emails, [self.HEAD, NEIL])


class HiringSetupCheckTests(PipelineCase):
    """Neil, 12/08/2026: "built properly, but not yet set up" - one list of
    what hiring needs and does not have, by hiring's own rules."""

    def _kinds(self, scope=None):
        import hiring_readiness
        return [(i["kind"], i["companyId"], i.get("department", ""), tuple(i.get("roles", [])))
                for i in hiring_readiness.check(self.db, scope)]

    def test_lists_a_department_with_no_head_an_offer_letter_and_questionnaires_then_clears(self):
        self._cand("decision", role_id="role-analyst")
        got = self._kinds()
        self.assertIn(("department_head", ENT, "Accounting", ("Senior Analyst",)), got)
        self.assertIn(("offer_letter", ENT, "", ()), got)
        self.assertIn(("questionnaire", ENT, "", ("Senior Analyst",)), got)
        self.assertNotIn("offer_letter", [k for k, c, *_ in got if c == OTHER_ENT])   # not hiring there
        # Set up: a head for Accounting and a General questionnaire.
        self.db.add(models.HrDepartment(id="d-acct", company_id=ENT, name="Accounting", lead_email=NEIL))
        self.db.add(models.HrInterviewTemplate(id="q-gen", name="General", questions=[{"id": "1", "q": "Why us?"}], is_general=True))
        self.db.commit()
        got = self._kinds()
        self.assertFalse([k for k in got if k[0] == "questionnaire" or (k[0] == "department_head" and k[1] == ENT)])
        self.assertIn(("offer_letter", ENT, "", ()), got)

    def test_a_shared_role_counts_only_where_it_is_in_use_and_reach_is_the_callers(self):
        self.assertFalse([k for k in self._kinds() if k[3] == ("IT Support Associate",)])
        self._cand("screening", role_id="role-shared", company=OTHER_ENT)
        self.assertIn(("department_head", OTHER_ENT, "IT", ("IT Support Associate",)), self._kinds())
        self.assertEqual({c for _, c, *_ in self._kinds([OTHER_ENT])}, {OTHER_ENT})
        out = hr.hiring_setup_check(user=HR_USER, db=self.db)
        self.assertTrue(out["items"])

    # 12/08/2026: a role's NDA with a company signature spot needs someone in
    # the packet to sign it - found in Settings, not when a new hire is waiting.
    def test_a_role_document_nobody_signs_for_the_company_is_listed_for_its_place_only(self):
        import hiring_readiness
        for m in (models.DocTemplate, models.DocTemplateVersion, models.HrPacketSetting):
            self.db.query(m).delete()
        block = lambda role: {"type": "signatureBlock", "attrs": {"role": role, "label": role}}      # noqa: E731
        self.db.add(models.DocTemplate(id="t-nda-in", name="NDA - India", category="hr", status="active",
                                       content={"type": "doc", "content": [block("employee"), block("company")]}))
        person = {"key": "employee", "role": "employee", "action": "sign"}
        self.db.add(models.HrPacketSetting(id="p-in", entity_id=ENT, event="hire", engine="documents", name="India Packet",
                                           country="IN", flow=[person]))
        self.db.add(models.HrPacketSetting(id="p-ca", entity_id=ENT, event="hire", engine="documents", name="California Packet",
                                           country="US", region="CA", flow=[person]))
        self.db.query(models.NexusGroup).filter_by(id="role-analyst").update(
            {"hiring_docs": [{"templateId": "t-nda-in", "replaces": "", "country": "IN", "region": ""}]})
        self.db.commit()

        def signers():
            return [(i["document"], i["packet"], i["signer"], tuple(i["roles"]))
                    for i in hiring_readiness.check(self.db, None) if i["kind"] == "document_signer"]
        # Only the India packet gets the India NDA, so only it is missing a signer.
        self.assertEqual(signers(), [("NDA - India", "India Packet", "company", ("Senior Analyst",))])
        self.db.query(models.HrPacketSetting).filter_by(id="p-in").update(
            {"flow": [person, {"key": "company", "role": "signatory", "action": "sign", "once": True}]})
        self.db.commit()
        self.assertEqual(signers(), [])


class HiringFixesTests(PipelineCase):
    """The hiring fixes of 11/14/2026: a rejected or moved-back candidate's
    booked rounds are withdrawn, the same email twice asks first, and the
    bells open the candidate's own card."""

    def _move(self, cid, stage, note=""):
        return hr.update_candidate(cid, hr.CandidateUpdate(stage=stage, stage_note=note), user=HR_USER, db=self.db)

    def _rounds(self, cid):
        self.db.expire_all()
        return [i.status for i in self.db.query(models.HrInterview).filter_by(candidate_id=cid).all()]

    def _notes(self, cid):
        return [e.note for e in self.db.query(models.HrStageEvent).filter_by(candidate_id=cid).all()]

    def test_reject_cancels_the_booked_rounds_and_withdraws_the_invite(self):
        cid = self._cand("screening")
        self._schedule(cid, interviewer_emails=[NEIL])
        out = self._move(cid, "rejected", "Not a fit")
        self.assertEqual(out["stage"], "rejected")
        self.assertEqual(out["interviewAt"], "")
        self.assertEqual(self._rounds(cid), ["canceled"])
        self.assertIn(("cancel", "ev1"), self.invites)
        self.assertTrue(any("Candidate rejected" in n for n in self._notes(cid)))

    def test_moving_back_before_the_interview_cancels_the_booked_rounds(self):
        cid = self._cand("screening")
        self._schedule(cid, interviewer_emails=[NEIL])
        self.assertEqual(self._stage(cid).stage, "interview")
        self._move(cid, "screening")
        self.assertEqual(self._rounds(cid), ["canceled"])
        self.assertTrue(any("Moved back to Screening" in n for n in self._notes(cid)))

    def test_a_completed_round_is_kept_when_rejected(self):
        cid = self._cand("screening")
        iv = self._schedule(cid, interviewer_emails=[NEIL])
        self.db.query(models.HrInterview).filter_by(id=iv["id"]).update({"status": "completed"})
        self.db.commit()
        self._move(cid, "rejected")
        self.assertEqual(self._rounds(cid), ["completed"])
        self.assertNotIn(("cancel", "ev1"), self.invites)

    def test_the_same_email_twice_asks_first_then_adds_on_purpose(self):
        first = self._add(email="Elena@Gmail.com", first_name="Elena", last_name="Vasquez", allow_duplicate=False)
        with self.assertRaises(HTTPException) as ctx:
            self._add(email="elena@gmail.com", first_name="Elena", allow_duplicate=False)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.detail["code"], "duplicate_candidate")
        self.assertEqual(ctx.exception.detail["candidateId"], first["id"])
        self.assertIn("Elena Vasquez is already in Applied", ctx.exception.detail["message"])
        again = self._add(email="elena@gmail.com", first_name="Elena", allow_duplicate=True)
        self.assertNotEqual(again["id"], first["id"])
        # Someone off the board (removed or long rejected) is not a duplicate.
        self.db.query(models.HrCandidate).update({"inactive_at": "2026-01-01T00:00:00+00:00", "stage": "rejected"})
        self.db.commit()
        self._add(email="elena@gmail.com", first_name="Elena", allow_duplicate=False)

    def test_the_board_reads_each_cards_next_step(self):
        cid = self._cand("applied")
        moved = self._move(cid, "screening")
        off = self._cand("offer")
        rows = {r["id"]: r for r in hr.list_candidates(user=HR_USER, db=self.db)}
        self.assertEqual(rows[cid]["stageSince"][:16], moved["updatedAt"][:16])   # entered Screening just now
        self.assertNotIn("offerState", rows[cid])
        self.assertEqual(rows[off]["offerState"], "none")              # no offer letter made yet
        self.db.add(models.HrLifeEvent(id="ev-offer", kind="offer", status="sent", candidate_id=off, entity_id=ENT,
                                       created_at="2026-11-10T00:00:00+00:00"))
        self.db.commit()
        rows = {r["id"]: r for r in hr.list_candidates(user=HR_USER, db=self.db)}
        self.assertEqual(rows[off]["offerState"], "out")
        self.db.query(models.HrLifeEvent).delete()
        self.db.commit()

    def test_a_bell_opens_the_candidates_card(self):
        cid = self._cand("applied")
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"created_by": NEIL})
        self.db.commit()
        self._move(cid, "screening")
        bell = self.db.query(models.NexusNotification).filter_by(recipient=NEIL).first()
        self.assertIn(f'"hr-hiring-{cid}"', bell.action)

    def test_an_interviewer_without_hiring_access_goes_to_their_task(self):
        import json
        cid = self._cand("screening")
        task = models.Task(id="t-decide", code="T-1", title="Decide", assignee_emails=[NEIL], completed=False)
        self.db.add(task)
        self.db.query(models.HrCandidate).filter_by(id=cid).update({"decision_task_id": "t-decide"})
        self.db.commit()
        cand = self._stage(cid)
        self.assertEqual(json.loads(json.dumps(hr.hiring_bell_action(self.db, NEIL, cand))),
                         {"view": "tasks", "sub": "mine", "taskId": "t-decide"})
        self.assertEqual(hr.hiring_bell_action(self.db, "nobody@greensglobal.com", cand),
                         {"view": "hr", "sub": f"hr-hiring-{cid}"})
        self.db.query(models.Task).delete()
        self.db.commit()


class AiOffTests(FollowupBase):
    """AI is off unless Neil or Visesh switch it on (ai_switch): an interview
    is never "not scored" for that - the follow-up keeps the transcript and
    ends quietly."""

    def setUp(self):
        super().setUp()
        hi.ai_on = lambda: False

    def test_the_followup_ends_quietly_with_no_scoring_and_no_bell(self):
        self._finish([{"qid": "q1", "q": "Last role?", "answer": "Typed", "score": None, "rationale": ""}])
        self.transcript_ready = True
        iv = self._step()
        self.assertEqual((iv.status, iv.followup_status), ("completed", "done"))
        self.assertEqual(iv.followup_note, "Transcript saved")
        self.assertEqual(self.claude_calls, [])
        titles = [n.title for n in self.db.query(models.NexusNotification).filter_by(recipient=NEIL).all()]
        self.assertFalse([t for t in titles if "Scored" in t or "Not Scored" in t], titles)

    def test_options_say_ai_is_off_and_final_round_is_refused(self):
        self.assertFalse(hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)["aiEnabled"])
        with self.assertRaises(HTTPException) as ctx:
            hi.invite_final_round(self.iv["id"], hi.FinalRoundIn(at="2026-11-10T17:00:00Z"), user=HR_USER, db=self.db)
        self.assertEqual(ctx.exception.status_code, 409)


class FinalRoundTests(FollowupBase):
    """Final Round goes through Decision like every hire, never straight to
    Offer, and is checked before any Teams invite goes out."""

    def _scored(self):
        self._finish([{"qid": "q1", "q": "Last role?", "answer": "Typed", "score": None, "rationale": ""}])
        self.transcript_ready = True
        iv = self._step()
        self.assertEqual(iv.status, "scored")

    def _final(self):
        return hi.invite_final_round(self.iv["id"], hi.FinalRoundIn(at="2026-11-10T17:00:00Z"), user=HR_USER, db=self.db)

    def test_final_round_moves_to_decision_never_to_offer(self):
        self._scored()
        self.assertTrue(hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)["aiEnabled"])
        self.db.query(models.HrCandidate).filter_by(id=self.cid).update({"stage": "interview"})
        self.db.commit()
        out = self._final()
        self.assertEqual(out["stage"], "decision")
        self.assertEqual(self._stage(self.cid).stage, "decision")
        self.db.query(models.Task).delete()
        self.db.commit()

    def test_final_round_refuses_a_rejected_candidate_before_the_invite(self):
        self._scored()
        self.db.query(models.HrCandidate).filter_by(id=self.cid).update({"stage": "rejected"})
        self.db.commit()
        before = len(self.invites)
        with self.assertRaises(HTTPException) as ctx:
            self._final()
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(len(self.invites), before)

    def test_final_round_needs_a_score_before_the_invite(self):
        before = len(self.invites)
        with self.assertRaises(HTTPException) as ctx:
            self._final()                     # the round was never scored: no round(None), no meeting
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(len(self.invites), before)


class InterviewWhereTests(PipelineCase):
    """12/08/2026: a virtual or in-person interview, said in the candidate's
    invite; and a round booked outside Nexus is only recorded."""

    def test_in_person_sends_the_address_and_no_teams_link(self):
        cid = self._cand()
        out = self._schedule(cid, mode="in_person", location="  12 Main St,\n Austin, TX 78701 ")
        (args, kw), = self.invites
        self.assertEqual((kw["online"], kw["location"]), (False, "12 Main St, Austin, TX 78701"))
        self.assertIn("in-person interview at:\n12 Main St, Austin, TX 78701", args[2])
        self.assertEqual((out["mode"], out["location"]), ("in_person", "12 Main St, Austin, TX 78701"))
        note = self.db.query(models.HrStageEvent).filter_by(candidate_id=cid).all()[-1].note
        self.assertIn("in person at 12 Main St", note)

    def test_virtual_says_teams_and_in_person_needs_an_address(self):
        cid = self._cand()
        out = self._schedule(cid)
        (args, kw), = self.invites
        self.assertTrue(kw["online"])
        self.assertIn("virtual interview on Microsoft Teams", args[2])
        self.assertEqual(out["mode"], "virtual")
        for bad in ({"mode": "in_person", "location": " "}, {"mode": "phone"}):
            with self.assertRaises(HTTPException) as e:
                self._schedule(self._cand(), **bad)
            self.assertEqual(e.exception.status_code, 400)

    def test_already_booked_is_recorded_without_an_invite(self):
        cid = self._cand()
        out = self._schedule(cid, send_invite=False)
        self.assertEqual(self.invites, [])
        self.assertFalse(out["inviteSent"])
        self.assertEqual(self._stage(cid).stage, "interview")
        note = self.db.query(models.HrStageEvent).filter_by(candidate_id=cid).all()[-1].note
        self.assertIn("booked outside Nexus, no invite sent", note)

    def test_the_company_address_and_its_sites_are_offered(self):
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"physical_address": "1 Office Way, Austin, TX"})
        self.db.query(models.HrWorkSite).delete()
        self.db.query(models.HrCompanyWorkSite).delete()
        self.db.add(models.HrWorkSite(id="s1", name="North Yard", address="9 Yard Rd, Austin, TX"))
        self.db.add(models.HrWorkSite(id="s2", name="Not Ours", address="5 Elsewhere"))
        self.db.add(models.HrCompanyWorkSite(id=f"{ENT}:s1", company_id=ENT, site_id="s1"))
        self.db.commit()
        out = hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)
        self.assertEqual(out["addresses"], [{"label": "Pipe Co", "address": "1 Office Way, Austin, TX"},
                                            {"label": "North Yard", "address": "9 Yard Rd, Austin, TX"}])


class ExpectedAnswerTests(PipelineCase):
    """12/08/2026: a question may carry what a good answer covers - optional."""

    def test_a_question_keeps_its_expected_answer_and_the_interview_carries_it(self):
        t = hi.create_template(hi.TemplateIn(name="General", is_general=True, questions=[
            {"q": "Why us?", "group": "character", "guide": "  Knows what we do  "},
            {"q": "Notice period?"}]), user=HR_USER, db=self.db)
        self.assertEqual([q.get("guide") for q in t["questions"]], ["Knows what we do", None])
        out = self._schedule(self._cand())
        self.assertEqual([a["guide"] for a in out["answers"]], ["Knows what we do", ""])



class Dec09Tests(PipelineCase):
    """Neil and Charmi, 12/09/2026."""

    def test_work_locations_are_the_companys_from_the_library_else_the_whole_library(self):
        self.db.query(models.HrWorkSite).delete()
        self.db.query(models.HrCompanyWorkSite).delete()
        for sid, name in (("s1", "Temecula"), ("s2", "Poway"), ("s3", "Rainbow")):
            self.db.add(models.HrWorkSite(id=sid, name=name, address=f"{name} Rd"))
        self.db.add(models.HrCompanyWorkSite(id=f"{ENT}:s1", company_id=ENT, site_id="s1"))
        self.db.add(models.HrCompanyWorkSite(id=f"{ENT}:s2", company_id=ENT, site_id="s2"))
        self.db.commit()
        mine = hr.hiring_options(company_id=ENT, user=HR_USER, db=self.db)["locations"]
        self.assertEqual([l["name"] for l in mine], ["Poway", "Temecula"])
        # A company that picked none is offered the whole library.
        other = hr.hiring_options(company_id=OTHER_ENT, user=HR_USER, db=self.db)["locations"]
        self.assertEqual([l["name"] for l in other], ["Poway", "Rainbow", "Temecula"])

    def test_the_hr_contact_hears_when_a_candidate_moves_to_offer(self):
        contact = "hr.contact@greensglobal.com"
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": contact})
        self.db.commit()
        cid = self._cand("decision")
        hr.update_candidate(cid, hr.CandidateUpdate(stage="offer", stage_note="No letter set up yet"), user=HR_USER, db=self.db)
        bells = [n for n in self.db.query(models.NexusNotification).filter_by(recipient=contact).all()]
        self.assertEqual([n.title for n in bells], ["Moved To Offer - Jane Doe"])
        self.assertIn(f"hr-hiring-{cid}", bells[0].action)
        # Not when HR made the move themselves.
        self.db.query(models.HrEntity).filter_by(id=ENT).update({"hr_contact_email": HR_USER["email"]})
        self.db.commit()
        cid2 = self._cand("decision")
        hr.update_candidate(cid2, hr.CandidateUpdate(stage="offer"), user=HR_USER, db=self.db)
        self.assertFalse(self.db.query(models.NexusNotification).filter_by(recipient=HR_USER["email"]).all())



class SkipToTests(PipelineCase):
    """Skip To (Pranshu, 12/16/2026): HR or HR++ sends a candidate to any open
    stage at once; Mark Hired By Hand is HR's too - never a hiring manager's."""
    MANAGER = {"email": "mo.manager@greensglobal.com", "level": 3, "role": "manager"}

    def _skip(self, cid, stage, user=HR_USER, note=""):
        return hr.update_candidate(cid, hr.CandidateUpdate(stage=stage, stage_note=note, skip_to=True), user=user, db=self.db)

    def test_hr_jumps_forward_and_back_without_the_usual_steps(self):
        cid = self._cand("applied")
        out = self._skip(cid, "interview", note="Met them at the job fair")
        self.assertEqual(out["stage"], "interview")          # no round booked, no "Schedule the interview"
        self.assertTrue(out["canSkip"])
        self.assertEqual(self._skip(cid, "applied")["stage"], "applied")
        out = self._skip(cid, "decision")
        self.assertEqual(out["stage"], "decision")
        self.assertTrue(self._stage(cid).interview_skipped_by)   # past the interview on purpose
        self.assertEqual(self._skip(cid, "screening")["stage"], "screening")
        rejected = self._cand("rejected")
        self.assertEqual(self._skip(rejected, "decision")["stage"], "decision")   # reopened straight to Decision

    def test_offer_and_hired_keep_their_own_doors(self):
        cid = self._cand("applied")
        for stage in ("offer", "hired", "rejected"):
            with self.assertRaises(HTTPException) as e:
                self._skip(cid, stage)
            self.assertEqual(e.exception.status_code, 409)

    def test_only_hr_for_the_company_skips_or_hires_by_hand(self):
        # Someone with People access who is not HR for the company (hr_access.is_hr_for_company).
        cid = self._cand("applied")
        real = hr._may_skip
        hr._may_skip = lambda db, user, company: False
        try:
            with self.assertRaises(HTTPException) as e:
                self._skip(cid, "decision")
            self.assertEqual(e.exception.status_code, 403)
            with self.assertRaises(HTTPException) as e:
                hr.update_candidate(cid, hr.CandidateUpdate(stage="hired", stage_note="Signed on paper", worker_type="employee"),
                                    user=HR_USER, db=self.db)
            self.assertEqual(e.exception.status_code, 403)
            self.assertEqual(hr.update_candidate(cid, hr.CandidateUpdate(stage="screening"), user=HR_USER,
                                                 db=self.db)["stage"], "screening")   # the usual moves stay open
            self.assertFalse(hr.list_candidates(user=HR_USER, db=self.db)[0]["canSkip"])
        finally:
            hr._may_skip = real
        # A manager hiring for their own team is not HR, even with Hiring's reach.
        self.assertFalse(hr._may_skip(self.db, {**self.MANAGER, "hiring_reach": True}, ENT))
        self.assertTrue(hr._may_skip(self.db, HR_USER, ENT))


if __name__ == "__main__":
    unittest.main()
