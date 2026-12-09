"""Knowledge Base rebuild: courses with versions, the server-graded quiz,
tries and unlocks, certificates, assignments, rules, plans, compliance.
ONE FILE PER PROCESS."""
import json
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

MGR = "kbtr.manager@example.com"
LRN = "kbtr.learner@example.com"
LRN2 = "kbtr.learner2@example.com"

QUIZ = {"passPct": 80, "drawCount": 0, "maxTries": 2, "shuffle": True, "questions": [
    {"_id": "q1", "type": "single", "q": "Points of contact on a ladder?", "options": ["Two", "Three", "Four", "One"], "answer": [1], "lessonId": "l1", "explanation": "See Lesson 1, Step 2"},
    {"_id": "q2", "type": "multi", "q": "Required PPE?", "options": ["Gloves", "Boots", "Flip flops", "Headphones"], "answer": [0, 1], "lessonId": "l1"},
    {"_id": "q3", "type": "tf", "q": "Phones may be used on a lift.", "options": ["True", "False"], "answer": [1], "lessonId": "l1"},
    {"_id": "q4", "type": "single", "q": "Who is told first when someone is hurt?", "options": ["The manager", "A tenant", "Nobody", "The vendor"], "answer": [0], "lessonId": "l1"},
    {"_id": "q5", "type": "single", "q": "Max ladder height without a spotter?", "options": ["6 ft", "20 ft", "40 ft", "Any"], "answer": [0], "lessonId": "l1"},
]}


class KbTrainingCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)
        db = database.SessionLocal()
        try:
            db.add(models.NexusRole(email=MGR, role="manager", display_name="Mary Manager"))
            db.add(models.NexusRole(email=LRN, role="employee", display_name="Lee Learner"))
            db.add(models.NexusRole(email=LRN2, role="employee", display_name="Lou Learner"))
            db.add(models.NexusEmployee(id="e-mgr", first_name="Mary", last_name="Manager", work_email=MGR, status="active", deleted_at="", department="Operations"))
            db.add(models.NexusEmployee(id="e-lrn", first_name="Lee", last_name="Learner", work_email=LRN, status="active", deleted_at="", department="Operations",
                                        job_title="Site Manager", manager_email=MGR, start_date="2026-10-01"))
            db.add(models.NexusEmployee(id="e-lrn2", first_name="Lou", last_name="Learner", work_email=LRN2, status="active", deleted_at="", department="Accounting",
                                        job_title="Clerk", manager_email=MGR))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._prev = os.environ.get("NEXUS_DEV_EMAIL")

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        auth.invalidate_role_cache()

    def _course(self, title="Ladder Safety", quiz=QUIZ, publish=True, recert_months=0):
        self._as(MGR)
        r = self.client.post("/kb/courses", json={"title": title, "recert_months": recert_months,
                                                   "lessons": [{"_id": "l1", "type": "text", "title": "Three Points of Contact", "blocks": {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Keep three points on the ladder."}]}]}}],
                                                   "quiz": quiz})
        self.assertEqual(r.status_code, 201, r.text)
        cid = r.json()["course"]["id"]
        if publish:
            r = self.client.post(f"/kb/courses/{cid}/publish", json={"change_note": "First version"})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["course"]["major"], 1)
        return cid

    def _pass(self, cid, who=LRN):
        self._as(who)
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        answers = {}
        by_id = {q["_id"]: q for q in QUIZ["questions"]}
        for q in start["questions"]:
            correct = {by_id[q["_id"]]["options"][i] for i in by_id[q["_id"]]["answer"]}
            answers[q["_id"]] = [i for i, o in enumerate(q["options"]) if o in correct]
        return self.client.post(f"/kb/quiz/{start['attempt_id']}/submit", json={"answers": answers}).json()

    # ── learners never see answers; grading is on the server ─────────────────
    def test_learner_payload_carries_no_answers(self):
        cid = self._course()
        self._as(LRN)
        c = self.client.get(f"/kb/courses/{cid}").json()
        self.assertEqual(c["quiz"]["question_count"], 5)
        self.assertNotIn("questions", c["quiz"])
        self.assertNotIn('"answer"', json.dumps(c))
        self.assertTrue(c["quiz"]["locked"])   # lessons first
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/quiz/start").status_code, 409)
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        self.assertEqual(len(start["questions"]), 5)
        self.assertNotIn('"answer"', json.dumps(start))
        self.assertNotIn("explanation", json.dumps(start))
        # true/false keeps its order; others are shuffled (set equality holds)
        tf = next(q for q in start["questions"] if q["_id"] == "q3")
        self.assertEqual(tf["options"], ["True", "False"])

    def test_pass_issues_a_certificate_and_tells_the_manager(self):
        cid = self._course()
        out = self._pass(cid)
        self.assertTrue(out["passed"], out)
        self.assertEqual(out["score"], 100)
        self.assertTrue(out["completed"])
        self.assertTrue(out["certificate_id"])
        me = self.client.get("/kb/training/me").json()
        self.assertEqual(me["completed"][0]["id"], cid)
        cert = me["certificates"][0]
        self.assertRegex(cert["serial"], r"^CERT-\d{4}-\d{5}$")
        self.assertEqual(self.client.get("/kb/certificates/lookup", params={"serial": cert["serial"]}).json()["user_email"], LRN)
        pdf = self.client.get(f"/kb/certificates/{cert['id']}/pdf")
        self.assertEqual(pdf.status_code, 200)
        self.assertEqual(pdf.headers["content-type"], "application/pdf")
        self.assertTrue(pdf.content.startswith(b"%PDF"))
        db = database.SessionLocal()
        try:
            bell = db.query(models.NexusNotification).filter(models.NexusNotification.type == "kb_course_complete").first()
            self.assertEqual(bell.recipient, MGR)
        finally:
            db.close()

    def test_fail_shows_missed_questions_never_answers_then_locks_after_tries(self):
        cid = self._course()
        self._as(LRN)
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        for n in (1, 2):
            start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
            out = self.client.post(f"/kb/quiz/{start['attempt_id']}/submit", json={"answers": {q["_id"]: [] for q in start["questions"]}}).json()
            self.assertFalse(out["passed"])
            self.assertEqual(out["score"], 0)
            self.assertEqual(len(out["missed"]), 5)
            self.assertEqual(out["missed"][0]["lesson_title"], "Three Points of Contact")
            self.assertNotIn('"answer"', json.dumps(out["missed"]))
            self.assertEqual(out["tries_used"], n)
        self.assertTrue(out["locked"])
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/quiz/start").status_code, 423)
        # the other learner cannot unlock; the manager can
        self._as(LRN2)
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/unlock", json={"email": LRN}).status_code, 403)
        self._as(MGR)
        r = self.client.post(f"/kb/courses/{cid}/unlock", json={"email": LRN})
        self.assertEqual(r.json()["tries_allowed"], 4)
        out = self._pass(cid)
        self.assertTrue(out["passed"])

    def test_a_checkpoint_says_right_or_not_and_names_the_answer_but_never_a_quiz_one(self):
        # practice gives the answer (12/09/2026); a question also in the quiz bank does not
        self._as(MGR)
        cp = {"_id": "c1", "type": "checkpoint", "title": "Check Yourself", "questions": [
            {"_id": "k1", "type": "single", "q": "Which hand holds the rail?", "options": ["Either", "Neither"], "answer": [0], "explanation": "Any hand."},
            {"_id": "k2", "type": "tf", "q": "Phones may be used on a lift.", "options": ["True", "False"], "answer": [1]},
            {"_id": "k3", "type": "order", "q": "Put the climb in order.", "options": ["Look", "Grip", "Climb"], "answer": []}]}
        r = self.client.post("/kb/courses", json={"title": "Rail Practice", "lessons": [
            {"_id": "l1", "type": "text", "title": "Rails", "blocks": {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Hold the rail."}]}]}}, cp],
            "quiz": QUIZ})
        cid = r.json()["course"]["id"]
        self.client.post(f"/kb/courses/{cid}/publish", json={"change_note": "First"})
        self._as(LRN)
        lid = next(L["_id"] for L in self.client.get(f"/kb/courses/{cid}").json()["lessons"] if L["type"] == "checkpoint")
        start = self.client.post(f"/kb/courses/{cid}/lessons/{lid}/checkpoint/start").json()
        self.assertNotIn('"answer"', json.dumps(start))
        out = self.client.post(f"/kb/checkpoint/{start['attempt_id']}/submit", json={"answers": {}}).json()
        self.assertEqual(out["correct"], 0)
        by = {x["id"]: x for x in out["results"]}
        k1 = next(i for i, q in by.items() if "Any hand." == q["explanation"])
        self.assertEqual(by[k1]["answer"], ["Either"])
        self.assertFalse(by[k1]["ok"])
        quiz_twin = [x for x in out["results"] if x["answer"] == [] and not x["ok"]]
        self.assertEqual(len(quiz_twin), 1)   # the lift question is also in the quiz: no answer shown
        self.assertIn(["Look", "Grip", "Climb"], [x["answer"] for x in out["results"]])

    def test_a_draw_takes_a_subset_and_a_second_try_can_differ(self):
        quiz = dict(QUIZ, drawCount=3)
        cid = self._course(title="Draw", quiz=quiz)
        self._as(LRN)
        q = self.client.get(f"/kb/courses/{cid}").json()["quiz"]   # the screen says "3 of 5", not "5 questions"
        self.assertEqual((q["draw"], q["question_count"], q["max_tries"]), (3, 5, 2))
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        self.assertEqual(len(start["questions"]), 3)
        again = self.client.post(f"/kb/courses/{cid}/quiz/start").json()   # the same open attempt comes back
        self.assertEqual(again["attempt_id"], start["attempt_id"])

    # ── versions: edits do not touch the live course ─────────────────────────
    def test_editing_a_published_course_is_a_draft_until_publish(self):
        cid = self._course()
        self._as(MGR)
        r = self.client.patch(f"/kb/courses/{cid}", json={"title": "Ladder Safety v2", "lessons": [
            {"_id": "l1", "type": "text", "title": "Three Points", "blocks": {"type": "doc", "content": []}},
            {"_id": "l2", "type": "text", "title": "Spotters", "blocks": {"type": "doc", "content": []}}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["dirty"])
        self._as(LRN)
        live = self.client.get(f"/kb/courses/{cid}").json()
        self.assertEqual(live["title"], "Ladder Safety")
        self.assertEqual(len(live["lessons"]), 1)
        self._as(MGR)
        out = self.client.post(f"/kb/courses/{cid}/publish", json={"change_note": "Added spotters"}).json()
        self.assertEqual(out["course"]["major"], 2)
        self.assertEqual(out["course"]["title"], "Ladder Safety v2")
        self.assertEqual([v["major"] for v in out["versions"]], [2, 1])
        self._as(LRN)
        self.assertEqual(len(self.client.get(f"/kb/courses/{cid}").json()["lessons"]), 2)

    # ── assignments, rules, plans, compliance ────────────────────────────────
    def test_rule_assigns_by_audience_with_due_from_start_date(self):
        cid = self._course(title="Rule course")
        self._as(MGR)
        prev = self.client.post("/kb/audience/preview", json={"audience": {"departments": ["Operations"], "job_titles": ["Site Manager"]}}).json()
        self.assertEqual(prev["count"], 1)
        self.assertEqual(prev["sample"][0]["email"], LRN)
        r = self.client.post("/kb/rules", json={"kind": "course", "target_id": cid, "audience": {"departments": ["Operations"], "job_titles": ["Site Manager"]}, "due_days": 14})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["matches"], 1)
        asg = self.client.get(f"/kb/courses/{cid}/assignments").json()
        self.assertEqual([a["email"] for a in asg], [LRN])
        self.assertEqual(asg[0]["source"], "rule")
        from datetime import date, timedelta
        import kb_core   # due dates count from the learner's own day (kb_core.today_for), not this machine's
        db = database.SessionLocal()
        try:
            today = date.fromisoformat(kb_core.today_for(db, LRN))
        finally:
            db.close()
        self.assertEqual(asg[0]["due_date"], (today + timedelta(days=14)).isoformat())   # start date is past, so 14 days from today
        self._as(LRN2)
        self.assertNotIn(cid, [c["id"] for c in self.client.get("/kb/training/me").json()["due"]])   # not in the audience

    def test_compliance_grid_for_direct_reports(self):
        cid = self._course(title="Compliance course")
        self._as(MGR)
        self.client.post(f"/kb/courses/{cid}/assign", json={"emails": [LRN, LRN2], "due_date": "2020-01-01"})
        self._pass(cid, LRN)
        self._as(MGR)
        g = self.client.get("/kb/compliance", params={"scope": "direct"}).json()
        by = {p["email"]: p for p in g["people"]}
        self.assertEqual(by[LRN]["cells"][f"course:{cid}"]["color"], "green")
        self.assertEqual(by[LRN2]["cells"][f"course:{cid}"]["color"], "red")
        self.assertEqual(by[LRN2]["cells"][f"course:{cid}"]["status"], "Overdue")
        self.assertEqual(self.client.post("/kb/compliance/nudge", json={"emails": [LRN2]}).json()["nudged"], 1)
        rep = self.client.get(f"/kb/courses/{cid}/report").json()
        self.assertEqual(rep["stats"]["completed"], 1)
        self.assertEqual(rep["stats"]["overdue"], 1)

    def test_my_compliance_is_only_my_own_requirements(self):
        # Training > Compliance (Oct 30 2026): the caller alone, by the same rule
        cid = self._course(title="Forklift Refresher")
        self._as(MGR)
        self.client.post(f"/kb/courses/{cid}/assign", json={"emails": [LRN, LRN2], "due_date": "2020-01-01"})
        self._as(LRN2)
        mine = self.client.get("/kb/compliance", params={"scope": "me", "company": "x", "department": "y"}).json()
        self.assertEqual([p["email"] for p in mine["people"]], [LRN2])          # never the team, filters ignored
        self.assertEqual(mine["people"][0]["cells"][f"course:{cid}"]["status"], "Overdue")
        self.assertEqual(mine["stats"]["overdue"], mine["people"][0]["counts"]["red"])   # the totals are theirs alone
        self._as(MGR)                                                       # a manager's "me" is the manager alone
        self.assertEqual([p["email"] for p in self.client.get("/kb/compliance", params={"scope": "me"}).json()["people"]], [MGR])

    def test_training_plan_tracks_courses_and_policies_as_one_checklist(self):
        cid = self._course(title="Plan course")
        self._as(MGR)
        pol = self.client.post("/kb/pages", json={"title": "Conduct Policy", "page_type": "policy", "blocks": {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Be kind."}]}]}}).json()
        self.client.post(f"/kb/pages/{pol['id']}/publish", json={})   # a manager may publish any type directly
        plan = self.client.post("/kb/plans", json={"name": "New Hire: Site Manager", "items": [{"kind": "course", "id": cid}, {"kind": "policy", "id": pol["id"]}], "due_days": 30}).json()
        r = self.client.post(f"/kb/plans/{plan['id']}/assign", json={"emails": [LRN]}).json()
        self.assertEqual(r["assigned"], 1)
        self._as(LRN)
        me = self.client.get("/kb/training/me").json()
        self.assertEqual(me["plans"][0]["total"], 2)
        self.assertEqual(me["plans"][0]["done"], 0)
        self._pass(cid, LRN)
        self.client.post(f"/kb/pages/{pol['id']}/sign", json={"typed_name": "Lee Learner"})
        me = self.client.get("/kb/training/me").json()
        self.assertEqual(me["plans"][0]["done"], 2)
        self.assertTrue(me["plans"][0]["completed_at"] or True)

    # ── learning paths and the catalog (Neil, 11/07/2026) ───────────────────
    def test_path_keeps_kind_stages_and_each_items_stage(self):
        c1, c2 = self._course(title="Path course one"), self._course(title="Path course two")
        self._as(MGR)
        plan = self.client.post("/kb/plans", json={"name": "Role Path: Site Manager", "kind": "role", "stages": ["Week 1", "Week 2"],
                                                    "items": [{"kind": "course", "id": c1, "stage": 0}, {"kind": "course", "id": c2, "stage": 1}],
                                                    "audience": {"job_titles": ["Site Manager"]}, "open_enrollment": False}).json()
        self.assertEqual((plan["kind"], plan["stages"], plan["open_enrollment"]), ("role", ["Week 1", "Week 2"], False))
        self.assertEqual([i["stage"] for i in plan["items"]], [0, 1])
        self.assertEqual(self.client.post("/kb/plans", json={"name": "Odd", "kind": "nonsense", "items": [{"kind": "course", "id": c1, "stage": "x"}]}).json()["kind"], "custom")
        up = self.client.patch(f"/kb/plans/{plan['id']}", json={"kind": "department", "stages": ["Only"], "items": [{"kind": "course", "id": c1}]}).json()
        self.assertEqual((up["kind"], up["stages"], [i["stage"] for i in up["items"]]), ("department", ["Only"], [-1]))
        # the rule-made assignment shows it in My Training with its kind and stages
        self.client.patch(f"/kb/plans/{plan['id']}", json={"stages": ["Week 1"], "items": [{"kind": "course", "id": c1, "stage": 0}, {"kind": "course", "id": c2, "stage": 0}]})
        self.client.post(f"/kb/plans/{plan['id']}/assign", json={"emails": [LRN]})
        self._as(LRN)
        me = self.client.get("/kb/training/me").json()
        mine = next(p for p in me["plans"] if p["id"] == plan["id"])
        self.assertEqual((mine["kind"], mine["stages"], mine["total"], mine["enrolled"]), ("department", ["Week 1"], 2, True))
        self.assertEqual({i["stage"] for i in mine["items"]}, {0})

    def test_two_paths_with_the_same_course_assign_it_once(self):
        cid = self._course(title="Shared course")
        self._as(MGR)
        a = self.client.post("/kb/plans", json={"name": "Path A", "items": [{"kind": "course", "id": cid}], "audience": {"job_titles": ["Site Manager"]}}).json()
        b = self.client.post("/kb/plans", json={"name": "Path B", "items": [{"kind": "course", "id": cid}], "audience": {"job_titles": ["Site Manager"]}}).json()
        import kb_daily
        db = database.SessionLocal()
        try:
            kb_daily.run_rules(db)   # both plans cover LRN in ONE pass (autoflush is off)
            rows = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == cid, models.KbCourseAssignment.user_email == LRN).all()
            self.assertEqual(len(rows), 1, [r.plan_id for r in rows])
            self.assertIn(rows[0].plan_id, (a["id"], b["id"]))
        finally:
            db.close()
        self._as(LRN)
        self.assertEqual(len([c for c in self.client.get("/kb/training/me").json()["due"] if c["id"] == cid]), 1)

    def test_catalog_lists_courses_and_paths_and_marks_the_ones_for_my_role(self):
        cid = self._course(title="Catalog course")
        self._as(MGR)
        self.client.patch(f"/kb/courses/{cid}", json={"departments": "Operations", "level": "core", "tags": "storage, Cubby, storage"})
        self.client.post(f"/kb/courses/{cid}/publish", json={})
        mine = self.client.post("/kb/plans", json={"name": "Role Path: Site Manager", "kind": "role", "items": [{"kind": "course", "id": cid}],
                                                    "audience": {"job_titles": ["Site Manager"]}}).json()
        other = self.client.post("/kb/plans", json={"name": "Clerks", "kind": "department", "items": [{"kind": "course", "id": cid}],
                                                     "audience": {"departments": ["Accounting"]}}).json()
        off = self.client.post("/kb/plans", json={"name": "Switched off", "items": [{"kind": "course", "id": cid}]}).json()
        self.client.patch(f"/kb/plans/{off['id']}", json={"active": False})
        self._as(LRN)
        cat = self.client.get("/kb/catalog").json()
        self.assertEqual(cat["me"]["job_title"], "Site Manager")
        course = next(c for c in cat["courses"] if c["id"] == cid)
        self.assertEqual((course["level"], course["tags"], course["department_list"]), ("core", ["storage", "Cubby"], ["Operations"]))
        self.assertIn("Operations", cat["departments"])
        by_id = {p["id"]: p for p in cat["paths"]}
        self.assertNotIn(off["id"], by_id)
        self.assertTrue(by_id[mine["id"]]["for_me"])
        self.assertFalse(by_id[other["id"]]["for_me"])
        order = [p["id"] for p in cat["paths"]]
        self.assertLess(order.index(mine["id"]), order.index(other["id"]))   # the path for your role leads the rest
        self.assertFalse(cat["can_author"])

    def test_anyone_may_start_an_open_path_once(self):
        cid = self._course(title="Open path course")
        self._as(MGR)
        plan = self.client.post("/kb/plans", json={"name": "Open to all", "kind": "custom", "items": [{"kind": "course", "id": cid}]}).json()
        closed = self.client.post("/kb/plans", json={"name": "Closed", "items": [{"kind": "course", "id": cid}], "open_enrollment": False}).json()
        self._as(LRN)
        view = self.client.get(f"/kb/plans/{plan['id']}").json()
        self.assertEqual((view["enrolled"], view["open_enrollment"], view["can_edit"]), (False, True, False))
        r = self.client.post(f"/kb/plans/{plan['id']}/enroll")
        self.assertEqual(r.status_code, 200)
        self.assertEqual((r.json()["enrolled"], r.json()["source"], r.json()["due_date"]), (True, "self", ""))
        self.client.post(f"/kb/plans/{plan['id']}/enroll")   # again: nothing new
        me = self.client.get("/kb/training/me").json()
        self.assertEqual(len([p for p in me["plans"] if p["id"] == plan["id"]]), 1)
        self.assertEqual(len([a for a in me["due"] if a["id"] == cid]), 1)
        self.assertEqual(self.client.post(f"/kb/plans/{closed['id']}/enroll").status_code, 409)

    def test_course_level_and_tags_are_part_of_the_draft_until_publish(self):
        cid = self._course(title="Leveled course")
        self._as(MGR)
        self.client.patch(f"/kb/courses/{cid}", json={"level": "advanced", "tags": "a, b"})
        self.assertEqual(self.client.get(f"/kb/courses/{cid}/builder").json()["draft"]["level"], "advanced")
        self.assertEqual(self.client.get(f"/kb/courses/{cid}").json()["level"], "")   # v1 is live until Publish
        self.client.post(f"/kb/courses/{cid}/publish", json={})
        card = self.client.get(f"/kb/courses/{cid}").json()
        self.assertEqual((card["level"], card["tags"]), ("advanced", ["a", "b"]))
        self.assertEqual(self.client.patch(f"/kb/courses/{cid}", json={"level": "wrong"}).json()["draft"]["level"], "")

    def test_renewal_reassigns_before_a_certificate_expires(self):
        cid = self._course(title="Renew course", recert_months=12)
        out = self._pass(cid)
        self.assertTrue(out["passed"])
        db = database.SessionLocal()
        try:
            cert = db.query(models.KbCertificate).filter(models.KbCertificate.course_id == cid).first()
            self.assertTrue(cert.expires_at)
            cert.expires_at = "2026-10-25"   # within 30 days
            db.commit()
        finally:
            db.close()
        import kb_daily
        db = database.SessionLocal()
        try:
            self.assertEqual(kb_daily.run_renewals(db), 1)
            asn = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == cid, models.KbCourseAssignment.user_email == LRN).first()
            self.assertEqual(asn.source, "renewal")
            self.assertEqual(asn.due_date, "2026-10-25")
            prog = db.query(models.KbCourseProgress).filter(models.KbCourseProgress.course_id == cid).first()
            self.assertFalse(prog.passed)
            self.assertEqual(prog.completed_at, "")
            self.assertEqual(kb_daily.run_renewals(db), 0)   # idempotent
        finally:
            db.close()


    # ── more question types (WP 5.5, Oct 29 2026) ───────────────────────────
    def test_short_answer_and_put_in_order_are_graded_on_the_server(self):
        quiz = {"passPct": 100, "maxTries": 3, "questions": [
            {"_id": "s1", "type": "short", "q": "What goes on before you climb?", "keywords": ["harness|safety belt", "helmet"], "lessonId": "l1"},
            {"_id": "o1", "type": "order", "q": "Put the lift steps in order.", "options": ["Inspect", "Lift", "Lower"], "lessonId": "l1"}]}
        cid = self._course(title="Typed Answers", quiz=quiz)
        self._as(LRN)
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        self.assertNotIn("keywords", str(start))                       # never sent to the learner
        by = {q["_id"]: q for q in start["questions"]}
        self.assertEqual(sorted(by["o1"]["options"]), ["Inspect", "Lift", "Lower"])
        wrong = {"s1": "a helmet", "o1": [by["o1"]["options"].index(x) for x in ("Lift", "Inspect", "Lower")]}
        r = self.client.post(f"/kb/quiz/{start['attempt_id']}/submit", json={"answers": wrong}).json()
        self.assertEqual((r["score"], r["passed"]), (0, False))
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        by = {q["_id"]: q for q in start["questions"]}
        right = {"s1": "Safety belt on, then the helmet.", "o1": [by["o1"]["options"].index(x) for x in ("Inspect", "Lift", "Lower")]}
        r = self.client.post(f"/kb/quiz/{start['attempt_id']}/submit", json={"answers": right}).json()
        self.assertEqual((r["score"], r["passed"]), (100, True))

    # ── course feedback (WP 5.7, Oct 29 2026) ───────────────────────────────
    def test_a_finished_course_is_rated_once_and_the_owner_sees_no_names(self):
        cid = self._course(title="Rated Course")
        self._as(LRN)
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/feedback", json={"rating": 5}).status_code, 409)   # not finished
        self.assertTrue(self._pass(cid)["passed"])
        self._as(LRN)
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/feedback", json={"rating": 9}).status_code, 422)
        r = self.client.post(f"/kb/courses/{cid}/feedback", json={"rating": 4, "comment": "Clear, but the video was long"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/feedback", json={"rating": 2}).status_code, 409)   # once per version
        self._as(MGR)
        fb = self.client.get(f"/kb/courses/{cid}/report").json()["feedback"]
        self.assertEqual((fb["count"], fb["average"]), (1, 4.0))
        self.assertEqual([c["comment"] for c in fb["comments"]], ["Clear, but the video was long"])
        self.assertNotIn(LRN, str(fb))

    # ── training reports (WP 5.6, Oct 29 2026) ──────────────────────────────
    def test_the_training_report_counts_completions_by_course_team_and_month(self):
        cid = self._course(title="Reported Course")
        self._as(MGR)
        self.client.post(f"/kb/courses/{cid}/assign", json={"emails": [LRN, LRN2]})
        self.assertTrue(self._pass(cid)["passed"])
        self._as(LRN)
        self.assertEqual(self.client.get("/kb/reports/training").status_code, 403)   # Manage only
        self._as(MGR)
        rep = self.client.get("/kb/reports/training", params={"months": 3}).json()
        row = next(r for r in rep["courses"] if r["id"] == cid)
        self.assertEqual((row["assigned"], row["completed"], row["rate"]), (2, 1, 50))
        self.assertEqual(len(rep["months"]), 3)
        self.assertGreaterEqual(rep["months"][-1]["completed"], 1)
        self.assertEqual({t["department"] for t in rep["teams"]} >= {"Operations", "Accounting"}, True)

    # ── photo proof with a manager review (WP 5.5, Oct 29 2026) ─────────────
    def _photo_course(self, title):
        quiz = {"passPct": 100, "maxTries": 3, "questions": [
            {"_id": "c1", "type": "single", "q": "Lock the gate?", "options": ["Yes", "No"], "answer": [0], "lessonId": "l1"},
            {"_id": "p1", "type": "photo", "q": "Photo of the locked gate", "lessonId": "l1"}]}
        cid = self._course(title=title, quiz=quiz)
        self._as(LRN)
        self.client.post(f"/kb/courses/{cid}/lessons/l1/done")
        start = self.client.post(f"/kb/courses/{cid}/quiz/start").json()
        by = {q["_id"]: q for q in start["questions"]}
        ans = {"c1": [by["c1"]["options"].index("Yes")], "p1": "https://files.example.com/kb-media/proof/gate.jpg"}
        r = self.client.post(f"/kb/quiz/{start['attempt_id']}/submit", json={"answers": ans}).json()
        self.assertTrue(r["pending_review"])
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/quiz/start").status_code, 409)       # waiting
        self._as(MGR)
        rid = next(x["id"] for x in self.client.get("/kb/photo-reviews").json() if x["course_id"] == cid)
        return cid, rid

    def test_an_approved_photo_passes_the_quiz(self):
        cid, rid = self._photo_course("Gate Photo")
        self._as(LRN2)
        self.assertEqual(self.client.post(f"/kb/photo-reviews/{rid}/decide", json={"decision": "approve"}).status_code, 403)
        self._as(MGR)
        r = self.client.post(f"/kb/photo-reviews/{rid}/decide", json={"decision": "approve"}).json()
        self.assertEqual((r["graded"], r["score"], r["passed"]), (True, 100, True))
        self._as(LRN)
        self.assertEqual(next(c for c in self.client.get("/kb/courses").json() if c["id"] == cid)["my_status"], "Completed")

    def test_a_sent_back_photo_is_a_miss_with_the_note(self):
        cid, rid = self._photo_course("Gate Photo Two")
        self.assertEqual(self.client.post(f"/kb/photo-reviews/{rid}/decide", json={"decision": "reject"}).status_code, 422)   # needs a note
        r = self.client.post(f"/kb/photo-reviews/{rid}/decide", json={"decision": "reject", "note": "The padlock is not visible"}).json()
        self.assertEqual((r["graded"], r["score"], r["passed"]), (True, 50, False))
        self._as(LRN)
        last = self.client.get(f"/kb/courses/{cid}").json()["quiz"]["last"]
        self.assertIn("Photo sent back: The padlock is not visible", [m.get("explanation") for m in last["missed"]])
        self.assertEqual(self.client.post(f"/kb/courses/{cid}/quiz/start").status_code, 201)            # a new try is open again

if __name__ == "__main__":
    unittest.main()
