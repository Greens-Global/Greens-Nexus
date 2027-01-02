"""What the 01/01/2027 review of Training, the Knowledge Base and policies
found (Neil: "do a full code review here"). ONE FILE PER PROCESS."""
import json
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import kb_core  # noqa: E402
import kb_daily  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

SUP, MGR, AUT, LRN = (f"kbr.{n}@example.com" for n in ("super", "manager", "author", "learner"))
LEVEL = {SUP: 5, MGR: 3, AUT: 1, LRN: 1}
QUIZ = {"passPct": 80, "maxTries": 2, "questions": [{"_id": "q1", "type": "single", "q": "Which?", "options": ["Right", "Wrong"], "answer": [0], "explanation": "So."}]}
LESSONS = [{"_id": "l1", "type": "text", "title": "One", "blocks": {"type": "doc", "content": []}}]


def _blocks(text):
    return {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]}


class KbReviewCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)
        db = database.SessionLocal()
        for e, role in ((SUP, "owner"), (MGR, "manager"), (AUT, "employee"), (LRN, "employee")):
            n = e.split("@")[0].split(".")[1]
            db.add(models.NexusRole(email=e, role=role, display_name=f"{n.title()} Person"))
            db.add(models.NexusEmployee(id=f"e-{n}", first_name=n.title(), last_name="Person", work_email=e, status="active", deleted_at="", start_date="2026-01-05",
                                        department="IT" if e == AUT else "Operations", manager_email=MGR if e == LRN else ""))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.KbQuizAttempt, models.KbCourseProgress, models.KbCertificate, models.KbCourse, models.KbCourseAssignment, models.KbTrainingPlan, models.KbPlanAssignment,
                  models.KbAssignmentRule, models.KbDocument, models.KbRevision, models.KbPageVersion, models.KbSignature, models.KbEvent, models.KbCollection,
                  models.KbSession, models.KbSessionAttendee, models.NexusNotification):
            self.db.query(m).delete()
        self.db.commit()

    def tearDown(self):
        main.app.dependency_overrides.pop(auth.get_current_user, None)
        self.db.close()

    def _as(self, email, **kw):
        main.app.dependency_overrides[auth.get_current_user] = lambda: {"email": email, "level": LEVEL[email], "role": "x", "name": email, **kw}

    def _post(self, who, url, body=None, code=None):
        self._as(who)
        r = self.client.post(url, json=body or {})
        if code:
            self.assertEqual(r.status_code, code, r.text)
        return r.json()

    def _get(self, who, url):
        self._as(who)
        r = self.client.get(url)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _course(self, cid="crs1", **kw):
        c = models.KbCourse(**{"id": cid, "title": cid.title(), "status": "published", "major": 1, "owner_email": SUP, "lessons": json.dumps(LESSONS), "quiz": json.dumps(QUIZ), "draft": "", **kw})
        self.db.add(c)
        self.db.commit()
        return c

    def _take(self, right=True, cid="crs1"):
        self._post(LRN, f"/kb/courses/{cid}/lessons/l1/done")
        st = self._post(LRN, f"/kb/courses/{cid}/quiz/start", code=201)
        q = st["questions"][0]
        return self._post(LRN, f"/kb/quiz/{st['attempt_id']}/submit", {"answers": {"q1": [q["options"].index("Right" if right else "Wrong")]}}, code=200)

    def _page(self, by=SUP, **kw):
        """A published policy."""
        d = self._post(by, "/kb/pages", {"title": "Site Hours", "page_type": "policy", "blocks": _blocks("Open at nine.")}, code=201)
        self._post(MGR, f"/kb/pages/{d['id']}/publish", code=200)
        if kw:
            self._as(SUP)
            r = self.client.patch(f"/kb/pages/{d['id']}", json=kw)
            self.assertEqual(r.status_code, 200, r.text)
        return d["id"]

    def _revise(self, pid, who, text="Open at ten.", **submit):
        r = self._post(who, f"/kb/pages/{pid}/revisions", code=201)
        self._as(who)
        self.assertEqual(self.client.patch(f"/kb/revisions/{r['id']}", json={"blocks": _blocks(text)}).status_code, 200)
        return self._post(who, f"/kb/revisions/{r['id']}/submit", submit)

    # ── approving your own revision (Neil: "I couldn't accept my own revision") ──
    def test_a_super_administrator_approves_their_own_revision(self):
        pid = self._page()
        r = self._revise(pid, SUP)
        self.assertEqual((r["status"], r["can_review"], r["mine"]), ("in_review", True, True))
        self._as(SUP, acting_as=MGR)
        self.assertEqual(self.client.post(f"/kb/revisions/{r['id']}/review", json={"decision": "approve"}).status_code, 403)   # never under Act As
        self.assertEqual(self._post(SUP, f"/kb/revisions/{r['id']}/review", {"decision": "approve", "rev": r["updated_at"]}, code=200)["status"], "merged")

    def test_a_manager_still_needs_someone_else(self):
        pid = self._page()
        r = self._revise(pid, MGR, reviewer_email=SUP)
        self._post(MGR, f"/kb/revisions/{r['id']}/review", {"decision": "approve"}, code=403)

    def test_a_super_administrator_corrects_a_revision_in_review(self):
        pid = self._page()
        r = self._revise(pid, MGR, reviewer_email=SUP)
        self._as(SUP)
        for text in ("Open at ten. Fairfield has no office.", "Open at ten. Fairfield has no office now."):
            self.assertEqual(self.client.patch(f"/kb/revisions/{r['id']}", json={"blocks": _blocks(text)}).status_code, 200)
        self.assertEqual(self.db.query(models.KbEvent).filter(models.KbEvent.kind == "revision_corrected").count(), 1)   # once, not once an autosave
        self._as(MGR)
        self.assertEqual(self.client.patch(f"/kb/revisions/{r['id']}", json={"blocks": _blocks("x")}).status_code, 409)

    def test_nobody_approves_words_that_changed_since_they_read_them(self):
        pid = self._page()
        r = self._revise(pid, MGR, reviewer_email=SUP)
        self._as(SUP)
        self.client.patch(f"/kb/revisions/{r['id']}", json={"blocks": _blocks("Half a sent")})
        self._post(SUP, f"/kb/revisions/{r['id']}/review", {"decision": "approve", "rev": r["updated_at"]}, code=409)

    def test_a_revision_in_review_can_be_taken_back(self):
        pid = self._page()
        r = self._revise(pid, MGR, reviewer_email=SUP)
        self._post(LRN, f"/kb/revisions/{r['id']}/withdraw", code=403)
        self.assertEqual(self._post(MGR, f"/kb/revisions/{r['id']}/withdraw", code=200)["status"], "draft")

    def test_a_review_is_never_sent_to_the_person_who_wrote_it(self):
        pid = self._page()
        r = self._post(MGR, f"/kb/pages/{pid}/revisions", code=201)
        self._post(MGR, f"/kb/revisions/{r['id']}/submit", {"reviewer_email": MGR}, code=422)

    def test_whoever_sends_a_revision_is_its_author(self):
        pid = self._page()
        r = self._post(SUP, f"/kb/pages/{pid}/revisions", code=201)
        out = self._post(MGR, f"/kb/revisions/{r['id']}/submit", {"reviewer_email": SUP}, code=200)
        self.assertEqual(out["author_email"], MGR)
        self._post(MGR, f"/kb/revisions/{r['id']}/review", {"decision": "approve"}, code=403)

    # ── policies ─────────────────────────────────────────────────────────────
    def test_a_signature_is_for_the_version_that_was_read(self):
        pid = self._page(require_ack=True)
        self._post(LRN, f"/kb/pages/{pid}/sign", {"typed_name": "Learner Person"}, code=422)
        self._post(LRN, f"/kb/pages/{pid}/sign", {"typed_name": "Learner Person", "version": "0.9"}, code=409)
        self._post(LRN, f"/kb/pages/{pid}/sign", {"typed_name": "Learner Person", "version": "1.0"}, code=200)

    def test_whoever_must_sign_can_open_the_page(self):
        pid = self._page(require_ack=True, readers={"departments": ["IT"]})   # everyone signs, IT reads
        self.assertTrue(self._get(LRN, f"/kb/pages/{pid}")["id"])

    def test_the_signing_window_survives_the_next_edit(self):
        pid = self._page(require_ack=True, audience={"everyone": True, "due_days": 30})
        self.assertEqual(self._get(SUP, f"/kb/pages/{pid}")["audience"]["due_days"], 30)

    def test_turning_signing_on_does_not_make_everyone_overdue(self):
        pid = self._page(require_ack=False)
        self.db.query(models.KbDocument).update({"published_at": "2026-03-01T00:00:00+00:00"})
        self.db.query(models.KbPageVersion).update({"published_at": "2026-03-01T00:00:00+00:00"})
        self.db.commit()
        self._as(SUP)
        self.client.patch(f"/kb/pages/{pid}", json={"require_ack": True})
        st = kb_core.signoff_state(self.db, self.db.get(models.KbDocument, pid), LRN)
        self.assertEqual((st["due"], st["overdue_days"]), (kb_core.add_days(kb_core.today(), 14), 0))

    def test_a_small_fix_does_not_restart_the_clock(self):
        pid = self._page(require_ack=True)
        for m in (models.KbDocument, models.KbPageVersion):
            self.db.query(m).update({"published_at": "2026-10-01T00:00:00+00:00"})
        self.db.query(models.KbDocument).update({"audience": ""})
        self.db.commit()
        r = self._revise(pid, SUP)
        self._post(SUP, f"/kb/revisions/{r['id']}/review", {"decision": "approve"}, code=200)
        self.db.expire_all()
        d = self.db.get(models.KbDocument, pid)
        self.assertEqual((d.version, kb_core.signature_due(self.db, d, None)), ("1.1", "2026-10-15"))

    def test_a_signing_bell_goes_when_signing_is_turned_off(self):
        import bell_reconcile
        pid = self._page(require_ack=True)
        row = models.NexusNotification(id="n1", type="kb_sign_required", recipient=LRN, ref_id=pid)
        ask = next(c for c in bell_reconcile.CHECKS if c.name == "kb_sign")
        self.assertTrue(ask.owed(self.db, row, {}))
        self._as(SUP)
        self.client.patch(f"/kb/pages/{pid}", json={"require_ack": False})
        self.db.expire_all()
        self.assertIs(ask.owed(self.db, row, {}), False)

    def test_archiving_voids_what_was_out_for_signature(self):
        import kb_policy_sign
        pid = self._page(require_ack=True)
        with mock.patch.object(kb_policy_sign, "void_open") as void:
            self._post(SUP, f"/kb/pages/{pid}/archive", code=200)
        self.assertEqual(void.call_count, 1)

    def test_who_declined_and_why_is_not_for_every_reader(self):
        pid = self._page(require_ack=True)
        kb_core.event(self.db, kind="sign_declined", actor=AUT, doc_id=pid, note="a private reason")
        self.db.commit()
        self.assertNotIn("private reason", json.dumps(self._get(LRN, f"/kb/activity?doc_id={pid}")))
        self.assertIn("private reason", json.dumps(self._get(MGR, f"/kb/activity?doc_id={pid}")))

    def test_a_page_is_found_by_its_code_and_it_is_not_IT(self):
        import kb_filer
        import kb_search
        pid = self._page()
        d = self.db.get(models.KbDocument, pid)
        d.doc_code = "OPS-005"
        for q in ("OPS-005", "ops005"):
            self.assertEqual([r["id"] for r in kb_search.search(self.db, [d], q)["results"]], [pid])
        self.assertEqual(kb_filer.departments_for("Gates", "Lock the gate. Check it twice.", ["IT", "Operations"], "Operations")[0], ["Operations"])
        self.assertEqual(kb_filer.departments_for("Gates", "Call IT when it sticks.", ["IT", "Operations"])[0], ["IT"])

    # ── renewals ─────────────────────────────────────────────────────────────
    def _age(self, days):
        """The completion, its try and its certificate happened `days` ago."""
        at = kb_core.add_days(kb_core.today(), -days) + "T12:00:00+00:00"
        self.db.query(models.KbCourseProgress).update({"completed_at": at})
        self.db.query(models.KbQuizAttempt).update({"created_at": at})
        self.db.query(models.KbCertificate).update({"issued_at": at})
        self.db.commit()

    def test_last_years_tries_do_not_lock_this_years_renewal(self):
        self._course(recert_months=12)
        self._take(right=False)
        self._take()
        self._age(350)
        self.assertEqual(kb_daily.run_renewals(self.db), 1)
        self.assertTrue(self._take()["passed"])

    def test_a_renewal_period_added_later_lets_people_retake_it(self):
        c = self._course()
        self._take()
        self._age(700)
        c.recert_months = 12
        self.db.commit()
        self.assertEqual(kb_daily.run_renewals(self.db), 1)
        asn = self.db.query(models.KbCourseAssignment).one()
        self.assertGreater(asn.due_date, kb_core.today())   # a month to do it, not a year overdue

    # ── paths, rules and due dates ───────────────────────────────────────────
    def _path(self, *items, **kw):
        p = models.KbTrainingPlan(**{"id": "pl1", "name": "Path", "items": json.dumps([{"kind": k, "id": i} for k, i in items]), "due_days": 30, "audience": "", "active": True,
                                     "created_by": SUP, "open_enrollment": True, "kind": "role", **kw})
        self.db.add(p)
        self.db.commit()
        return p

    def test_an_archived_course_never_holds_a_path_open(self):
        self._course()
        self._course("crs2")
        self._path(("course", "crs1"), ("course", "crs2"))
        self._post(MGR, "/kb/plans/pl1/assign", {"emails": [LRN]})
        self._post(MGR, "/kb/courses/crs2/archive", code=200)
        self._take()
        mine = self._get(LRN, "/kb/training/me")["plans"][0]
        self.assertEqual((mine["done"], mine["total"], bool(mine["completed_at"])), (1, 1, True))

    def test_a_path_due_by_one_date_is_due_then_for_someone_added_by_name(self):
        self._course()
        day = kb_core.add_days(kb_core.today(), 9)
        self._path(("course", "crs1"), due_date=day)
        self._post(MGR, "/kb/plans/pl1/assign", {"emails": [LRN]})
        self.assertEqual(self.db.query(models.KbCourseAssignment).one().due_date, day)

    def test_a_path_they_started_themselves_gets_its_date_when_it_is_required(self):
        self._course()
        self._path(("course", "crs1"))
        self._post(LRN, "/kb/plans/pl1/enroll")
        self.assertEqual(self.db.query(models.KbCourseAssignment).one().due_date, "")
        self._post(MGR, "/kb/plans/pl1/assign", {"emails": [LRN]})
        self.db.expire_all()
        self.assertTrue(self.db.query(models.KbCourseAssignment).one().due_date)

    def test_a_policy_on_a_path_is_asked_from_the_day_they_joined_it(self):
        pid = self._page(require_ack=True, audience={"departments": ["Nobody"]})
        for m in (models.KbDocument, models.KbPageVersion):
            self.db.query(m).update({"published_at": "2026-01-01T00:00:00+00:00"})
        self.db.query(models.KbDocument).update({"audience": json.dumps({"departments": ["Nobody"]})})
        self.db.commit()
        self._path(("policy", pid))
        self._post(LRN, "/kb/plans/pl1/enroll")
        self.db.expire_all()
        st = kb_core.signoff_state(self.db, self.db.get(models.KbDocument, pid), LRN)
        self.assertEqual((st["required"], st["overdue_days"]), (True, 0))

    def test_an_assignment_taken_off_stays_off(self):
        self._course()
        self.db.add(models.KbAssignmentRule(id="r1", kind="course", target_id="crs1", audience=json.dumps({"people": [LRN]}), due_days=5, active=True, created_by=SUP, created_at="2026-12-01T00:00:00+00:00"))
        self.db.commit()
        kb_daily.run_rules(self.db)
        asn = self.db.query(models.KbCourseAssignment).one()
        self._as(SUP)
        self.assertEqual(self.client.delete(f"/kb/assignments/{asn.id}").status_code, 200)
        kb_daily.run_rules(self.db)
        self.assertEqual(self.db.query(models.KbCourseAssignment).count(), 0)

    # ── what managers see and can do ─────────────────────────────────────────
    def test_a_course_finished_early_is_green(self):
        self._course()
        self._post(SUP, "/kb/courses/crs1/assign", {"emails": [LRN], "due_date": kb_core.add_days(kb_core.today(), 5)}, code=200)
        self._take()
        self.assertEqual(self._get(MGR, "/kb/compliance")["people"][0]["cells"]["course:crs1"]["color"], "green")

    def test_out_of_tries_rings_the_manager_who_can_unlock_it(self):
        self._course()
        self._take(right=False)
        self._take(right=False)
        bell = self.db.query(models.NexusNotification).filter(models.NexusNotification.type == "kb_quiz_locked").one()
        self.assertEqual(bell.recipient, MGR)
        self.assertTrue(self._get(MGR, "/kb/compliance")["people"][0]["cells"]["course:crs1"]["locked"])
        self._post(MGR, "/kb/courses/crs1/unlock", {"email": LRN}, code=200)
        self.db.expire_all()
        self.assertTrue(self.db.get(models.NexusNotification, bell.id).actioned)
        self.assertTrue(self._take()["passed"])

    def test_compliance_costs_the_same_for_more_people(self):
        for i in range(4):
            self._course(f"crs{i}")
            self._post(SUP, f"/kb/courses/crs{i}/assign", {"emails": [LRN]}, code=200)
        n = []

        def count(*_a):
            n.append(1)
        event.listen(database.engine, "before_cursor_execute", count)
        try:
            self._get(MGR, "/kb/compliance")
        finally:
            event.remove(database.engine, "before_cursor_execute", count)
        self.assertLess(len(n), 30)

    def test_a_trainer_with_no_grant_takes_attendance(self):
        self._course(delivery="in_person", quiz="{}")
        s = self._post(SUP, "/kb/courses/crs1/sessions", {"starts_at": "2027-06-01T09:00", "trainer_email": AUT, "emails": [LRN]}, code=201)
        self.assertEqual(len(self._get(AUT, "/kb/courses/crs1/sessions")["sessions"]), 1)
        self.assertTrue(self._get(AUT, "/kb/courses/crs1")["trains"])
        self._post(LRN, f"/kb/sessions/{s['id']}/attendance", {"email": LRN, "status": "attended"}, code=403)
        self._post(AUT, f"/kb/sessions/{s['id']}/attendance", {"email": LRN, "status": "attended"}, code=200)
        self.assertEqual(self.db.query(models.KbCertificate).count(), 1)

    # ── the course builder ───────────────────────────────────────────────────
    def test_a_half_written_question_is_kept_until_publish(self):
        self._course(status="draft", major=0)
        half = [{"_id": "a", "type": "single", "q": "", "options": ["", ""], "answer": []}, {"_id": "b", "type": "single", "q": "No answer marked?", "options": ["A", "B"], "answer": []}]
        self._as(SUP)
        r = self.client.patch("/kb/courses/crs1", json={"lessons": LESSONS, "quiz": {**QUIZ, "questions": QUIZ["questions"] + half}, "teaches": "Tickets"})
        self.assertEqual((len(r.json()["draft"]["quiz"]["questions"]), r.json()["draft"]["teaches"]), (3, "Tickets"))
        self._post(SUP, "/kb/courses/crs1/publish", code=200)
        self.db.expire_all()
        self.assertEqual(len(json.loads(self.db.get(models.KbCourse, "crs1").quiz)["questions"]), 1)   # nobody is marked wrong on a question with no answer


if __name__ == "__main__":
    unittest.main()
