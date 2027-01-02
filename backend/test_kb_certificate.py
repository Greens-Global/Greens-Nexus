"""Quiz results that teach, the certificate, its Egnyte filing and who may see
someone's training (Neil, 01/01/2027). ONE FILE PER PROCESS."""
import json
import os
import tempfile
import unittest
from contextlib import nullcontext
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import kb_certificate  # noqa: E402
import kb_core  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

TOP, MGR, LRN, OTHER = (f"kbc.{n}@example.com" for n in ("top", "manager", "learner", "other"))
LEVEL = {TOP: 3, MGR: 2, LRN: 1, OTHER: 1}


def _q(i, **kw):
    return {"_id": f"q{i}", "type": "single", "q": f"Question {i}?", "options": ["Right", "Wrong A", "Wrong B"], "answer": [0],
            "explanation": f"Because {i}.", "lessonId": "l1", **kw}


TEXT = {"_id": "l1", "type": "text", "title": "Ladders", "blocks": {"type": "doc", "content": []}}
CHECK = {"_id": "c1", "type": "checkpoint", "title": "Check", "questions": [_q(91), _q(92)]}


class KbCertificateCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)
        db = database.SessionLocal()
        for n, (e, boss) in enumerate(((TOP, ""), (MGR, TOP), (LRN, MGR), (OTHER, ""))):
            name = e.split("@")[0].split(".")[1].title()
            db.add(models.NexusRole(email=e, role={3: "manager", 2: "supervisor", 1: "employee"}[LEVEL[e]], display_name=f"{name} Person"))
            db.add(models.NexusEmployee(id=f"e{n}", first_name=name, last_name="Person", work_email=e, status="active", deleted_at="", manager_email=boss))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.KbQuizAttempt, models.KbCourseProgress, models.KbCertificate, models.KbCourse, models.KbCourseVersion):
            self.db.query(m).delete()
        self.db.commit()
        self._as(LRN)

    def tearDown(self):
        main.app.dependency_overrides.pop(auth.get_current_user, None)
        self.db.close()

    def _as(self, email):
        main.app.dependency_overrides[auth.get_current_user] = lambda: {"email": email, "level": LEVEL[email], "role": "x", "name": email}

    def _course(self, lessons=None, questions=None, **kw):
        quiz = {"passPct": 80, "drawCount": 0, "maxTries": 3, "shuffle": False, "questions": questions or [_q(i) for i in range(5)]}
        c = models.KbCourse(id="crs1", title="Ladder Safety", status="published", major=1, owner_email=TOP, lessons=json.dumps(lessons or [TEXT]), quiz=json.dumps(quiz), draft="", **kw)
        self.db.add(c)
        self.db.add(models.KbCourseVersion(id="cv1", course_id="crs1", major=1, title=c.title, lessons=c.lessons, quiz=c.quiz))
        self.db.commit()
        return c

    def _post(self, url, body=None, code=None):
        r = self.client.post(url, json=body or {})
        if code:
            self.assertEqual(r.status_code, code, r.text)
        return r.json()

    def _take(self, wrong=0):
        self._post("/kb/courses/crs1/lessons/l1/done")
        st = self._post("/kb/courses/crs1/quiz/start", code=201)
        ans = {q["_id"]: [1 if n < wrong else 0] for n, q in enumerate(st["questions"])}
        return st, self._post(f"/kb/quiz/{st['attempt_id']}/submit", {"answers": ans})

    # ── what a result teaches ────────────────────────────────────────────────
    def test_a_pass_shows_what_was_missed_with_the_right_answer(self):
        self._course()
        _st, out = self._take(wrong=1)
        self.assertTrue(out["passed"])
        for rows in (out["review"], self.client.get("/kb/courses/crs1/quiz/review").json()["review"]):   # and again any time later
            miss = [r for r in rows if not r["correct"]]
            self.assertEqual((len(rows), len(miss)), (5, 1))
            self.assertEqual([(o["text"], o["picked"], o["right"]) for o in miss[0]["options"]], [("Right", False, True), ("Wrong A", True, False), ("Wrong B", False, False)])
            self.assertEqual((miss[0]["explanation"], miss[0]["lesson_id"], miss[0]["lesson_title"]), ("Because 0.", "l1", "Ladders"))

    def test_a_fail_shows_the_miss_but_never_the_right_answer(self):
        self._course()
        _st, out = self._take(wrong=3)
        self.assertFalse(out["passed"])
        for blob in (out, self.client.get("/kb/courses/crs1/quiz/review").json()):
            self.assertNotIn('"right"', json.dumps(blob))
            self.assertEqual(sum(1 for r in blob["review"] if not r["correct"]), 3)

    def test_the_score_is_never_rounded_up_to_a_pass(self):
        self._course(questions=[_q(i) for i in range(44)])
        _st, out = self._take(wrong=9)   # 35 of 44 is 79.5%
        self.assertEqual((out["score"], out["passed"]), (79, False))

    # ── an abandoned checkpoint is not the final quiz (Neil's own 01/01/2027 attempt) ──
    def test_an_open_checkpoint_is_never_handed_back_as_the_final(self):
        self._course(lessons=[TEXT, CHECK])
        first = self._post("/kb/courses/crs1/lessons/c1/checkpoint/start", code=201)
        again = self._post("/kb/courses/crs1/lessons/c1/checkpoint/start", code=201)
        self.assertEqual(first["attempt_id"], again["attempt_id"])   # opened twice, one row
        done = self._post(f"/kb/checkpoint/{first['attempt_id']}/submit", {"answers": {q["_id"]: [q["options"].index("Right")] for q in first["questions"]}})
        self.assertEqual((done["correct"], done["total"]), (2, 2))
        self._post("/kb/courses/crs1/lessons/c1/checkpoint/start", code=201)   # looked at again and left
        self._post("/kb/courses/crs1/lessons/l1/done")
        quiz = self.client.get("/kb/courses/crs1").json()["quiz"]
        self.assertEqual((quiz["open_attempt_id"], quiz["last"]), ("", None))
        st = self._post("/kb/courses/crs1/quiz/start", code=201)
        self.assertEqual(len(st["questions"]), 5)
        self.assertTrue(st["attempt_id"].startswith("qa_"))

    def test_a_checkpoint_shows_the_right_answers(self):
        self._course(lessons=[TEXT, CHECK])
        st = self._post("/kb/courses/crs1/lessons/c1/checkpoint/start", code=201)
        out = self._post(f"/kb/checkpoint/{st['attempt_id']}/submit", {"answers": {}})
        self.assertEqual([next(o["text"] for o in r["options"] if o["right"]) for r in out["review"]], ["Right", "Right"])

    def test_a_checkpoint_is_not_graded_as_a_final(self):
        self._course(lessons=[TEXT, CHECK])
        st = self._post("/kb/courses/crs1/lessons/c1/checkpoint/start", code=201)
        self._post(f"/kb/quiz/{st['attempt_id']}/submit", {"answers": {}}, code=404)

    # ── a course published again mid-quiz ────────────────────────────────────
    def test_an_attempt_is_graded_on_the_version_it_was_opened_on(self):
        c = self._course()
        self._post("/kb/courses/crs1/lessons/l1/done")
        st = self._post("/kb/courses/crs1/quiz/start", code=201)
        c.major, c.quiz = 2, json.dumps({"passPct": 80, "questions": [_q(i, options=["Moved", "Right"], answer=[1]) for i in range(2)]})
        self.db.commit()
        self.assertEqual(self._post("/kb/courses/crs1/quiz/start")["attempt_id"], st["attempt_id"])
        out = self._post(f"/kb/quiz/{st['attempt_id']}/submit", {"answers": {q["_id"]: [0] for q in st["questions"]}})
        self.assertEqual((out["score"], out["passed"]), (100, True))

    def test_a_question_that_is_gone_costs_no_try(self):
        c = self._course()
        self._post("/kb/courses/crs1/lessons/l1/done")
        st = self._post("/kb/courses/crs1/quiz/start", code=201)
        c.quiz = json.dumps({"passPct": 80, "questions": [_q(0)]})
        self.db.commit()
        self._post(f"/kb/quiz/{st['attempt_id']}/submit", {"answers": {}}, code=409)
        fresh = self._post("/kb/courses/crs1/quiz/start", code=201)
        self.assertNotEqual(fresh["attempt_id"], st["attempt_id"])
        self.assertEqual(fresh["try_number"], 1)

    # ── the certificate ──────────────────────────────────────────────────────
    def _cert(self, **kw):
        x = models.KbCertificate(id="cert1", serial="CERT-2027-00001", course_id="crs1", course_title="AI Fundamentals - Claude", user_email=LRN,
                                 score=95, **{"user_name": "Learner Person", "issued_at": "2027-01-02T07:33:43+00:00", "expires_at": "", "revoked_at": "", "legacy": False, **kw})
        self.db.add(x)
        self.db.commit()
        return x

    def test_it_is_dated_on_the_persons_own_day(self):
        self._cert()
        self.assertEqual(self.client.get("/kb/certificates/cert1").json()["issued_on"], "2027-01-01")   # 11:33 PM in California

    def test_a_name_of_any_alphabet_and_length_prints(self):
        for name in ("Ana Ñúñez", "Łukasz Żółć", "A" * 90):
            self._cert(user_name=name)
            self.assertTrue(self.client.get("/kb/certificates/cert1/pdf").content.startswith(b"%PDF"))
            self.db.query(models.KbCertificate).delete()
            self.db.commit()

    def test_their_managers_see_it_and_a_coworker_does_not(self):
        self._course()
        self._take(wrong=0)
        for who, code in ((LRN, 200), (MGR, 200), (TOP, 200), (OTHER, 404)):
            self._as(who)
            r = self.client.get("/kb/people/e2/training")
            self.assertEqual(r.status_code, code, who)
            if code == 200:
                self.assertEqual(r.json()["courses"][0]["status"], "Completed")
                cid = r.json()["certificates"][0]["id"]
            self.assertEqual(self.client.get(f"/kb/certificates/{cid}/pdf").status_code, code, who)

    # ── Egnyte ───────────────────────────────────────────────────────────────
    def _file(self, upload=None, production=True):
        import egnyte_wiring
        import timesheet_filing
        from services import egnyte as svc
        sent = []
        with mock.patch.object(timesheet_filing, "_production", lambda: production), mock.patch.object(svc, "configured", lambda: True), \
             mock.patch.object(svc, "patient", lambda s: nullcontext()), mock.patch.object(egnyte_wiring, "provision_person_folder", lambda emp, db: f"/Shared/HR/Employees/{emp.first_name}"), \
             mock.patch.object(egnyte_wiring, "person_subfolder", lambda folder, name: f"{folder}/5. {name}"), \
             mock.patch.object(svc, "upload_file", upload or (lambda path, blob: sent.append((path, blob[:4])))), \
             mock.patch.object(egnyte_wiring, "_tell_hr") as told:
            kb_certificate.process_filing()
        self.db.expire_all()
        return sent, told

    def test_it_is_filed_once_in_the_persons_own_folder(self):
        self._cert()
        sent, _ = self._file()
        self.assertEqual(sent, [("/Shared/HR/Employees/Learner/5. Training and Certificates/AI Fundamentals - Claude - Learner Person - 01-01-2027 - CERT-2027-00001.pdf", b"%PDF")])
        self.assertEqual(self._file()[0], [])

    def test_the_dev_site_files_nothing(self):
        self._cert()
        self.assertEqual(self._file(production=False)[0], [])

    def test_an_old_or_revoked_one_is_not_filed(self):
        self._cert(legacy=True)
        self.assertEqual(self._file()[0], [])
        self.db.query(models.KbCertificate).update({"legacy": False, "revoked_at": "2027-01-02"})
        self.db.commit()
        self.assertEqual(self._file()[0], [])

    def test_a_refusal_is_tried_again_and_hr_is_told_once(self):
        self._cert()

        def no(path, blob):
            raise RuntimeError("Egnyte is busy")
        told = 0
        for _ in range(6):
            _s, t = self._file(upload=no)
            told += t.call_count
            x = self.db.get(models.KbCertificate, "cert1")
            self.assertEqual(x.filing_status, "failed")
            self.assertGreater(x.filing_next_at, kb_core.now())   # not hammered every minute
            x.filing_next_at = ""
            self.db.commit()
        self.assertEqual(told, 1)
        self.assertEqual(len(self._file()[0]), 1)


if __name__ == "__main__":
    unittest.main()
