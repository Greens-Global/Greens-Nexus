"""
Knowledge Base asks settle once their record moves on (Neil, 12/10/2026,
bell_checks/kb.py): a review, changes asked for, a reader's report, a page
request, a course flagged for review, a photo answer and the owners' digest -
settled on each route that moves them and by the half-hourly check, never the
next step's notice, never an old notice the check cannot place, never deleted.

ONE FILE PER PROCESS.  python -m pytest test_bell_kb.py -q
"""
import json
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import bell_reconcile  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import kb_core  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from bell_checks import kb as kb_bells  # noqa: E402

N = models.NexusNotification
MGR = "kbb.manager@example.com"      # manager role: author + manage
REV = "kbb.reviewer@example.com"     # manager role: the named reviewer
AUT = "kbb.author@example.com"       # employee with the sop:editor grant
EMP = "kbb.reader@example.com"       # employee, reads only
OWN = "kbb.owner@example.com"        # employee who owns a collection
EVE = "kbb.second@example.com"       # a second reader


def _blocks(step_titles=("Open the gate", "Check the lock")):
    import kb_blocks
    return kb_blocks.doc([kb_blocks.heading("Purpose"), kb_blocks.paragraph("Hand a unit to a tenant."),
                          kb_blocks.heading("Steps"), kb_blocks.steps([kb_blocks.step(t) for t in step_titles])])


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)
        db = database.SessionLocal()
        try:
            for e, role, first in ((MGR, "manager", "Mary"), (REV, "manager", "Rita"), (AUT, "employee", "Al"),
                                   (EMP, "employee", "Eve"), (OWN, "employee", "Omar"), (EVE, "employee", "Evan")):
                db.add(models.NexusRole(email=e, role=role, display_name=f"{first} Test"))
                db.add(models.NexusEmployee(id=f"e-{e}", first_name=first, last_name="Test", work_email=e, status="active", deleted_at="",
                                            department="Operations", job_title="Site Manager", manager_email=MGR if e != MGR else ""))
            db.add(models.NexusGroup(id="g-kb-auth", name="KB Authors", allowed_modules="sop:editor"))
            db.add(models.NexusGroupMember(group_id="g-kb-auth", email=AUT))
            db.add(models.NexusGroupMember(group_id="g-kb-auth", email=OWN))
            db.add(models.KbCollection(id="col-ops", name="Operations", department="Operations", owner_email=OWN, owner_name="Omar Test",
                                       review_every_months=12, reading_order="[]", active=True))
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
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev

    # ── helpers ──────────────────────────────────────────────────────────────
    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        auth.invalidate_role_cache()

    def _create(self, who=AUT, **kw):
        self._as(who)
        body = {"title": f"Move-In {uuid.uuid4().hex[:6]}", "page_type": "sop", "collection_id": "col-ops", "blocks": _blocks(),
                "reviewer_email": REV}
        body.update(kw)
        r = self.client.post("/kb/pages", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def _post(self, who, path, body=None, code=200):
        self._as(who)
        r = self.client.post(path, json=body or {})
        self.assertEqual(r.status_code, code, r.text)
        return r.json()

    def _published(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        self._post(REV, f"/kb/pages/{pid}/review", {"decision": "approve"})
        return pid

    def bells(self, ref, *, ntype=None, to=None, title=None):
        self.db.expire_all()
        q = self.db.query(N).filter(N.ref_id == ref)
        if ntype:
            q = q.filter(N.type == ntype)
        if to:
            q = q.filter(N.recipient == to)
        if title:
            q = q.filter(N.title.like(f"{title}%"))
        return q.order_by(N.created_at).all()

    def one(self, ref, **kw):
        rows = self.bells(ref, **kw)
        self.assertEqual(len(rows), 1, [(r.recipient, r.title, r.actioned) for r in rows])
        return rows[0]

    def assertSettled(self, n):
        self.assertTrue(n.actioned, n.title)
        self.assertEqual(n.priority or 0, 0)
        self.assertIn(n.recipient, (n.closed_by or "").split(","))

    def assertLive(self, n):
        self.assertFalse(n.actioned, n.title)

    def bell(self, to, title, ref, *, ntype, body="", action=None):
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title=title, body=body, ref_id=ref, item_name="",
              requested_by="", action=json.dumps(action) if action else "", actioned=False, read_by="",
              company="", created_at="2026-12-10T10:00:00+00:00", priority=0)
        self.db.add(n)
        self.db.commit()
        return n

    def owed(self, fn, n):
        self.db.expire_all()
        return fn(self.db, self.db.get(N, n.id), {})


class PageReviewTests(Case):
    def test_approve_settles_the_review_ask_and_the_news_stays(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        ask = self.one(pid, ntype="kb_review_request", to=REV)
        self.assertLive(ask)
        self.assertIs(self.owed(kb_bells.review_owed, ask), True)
        self._post(REV, f"/kb/pages/{pid}/review", {"decision": "approve"})
        self.assertSettled(self.one(pid, ntype="kb_review_request", to=REV))
        self.assertLive(self.one(pid, ntype="kb_approved", to=AUT))

    def test_changes_asked_then_sent_back_in(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        self._post(REV, f"/kb/pages/{pid}/review", {"decision": "request_changes", "note": "Add the photo step"})
        self.assertSettled(self.one(pid, ntype="kb_review_request", to=REV))
        changes = self.one(pid, ntype="kb_changes_requested", to=AUT)
        self.assertLive(changes)                    # the next step's ask, rung in the same save
        self.assertIs(self.owed(kb_bells.changes_owed, changes), True)
        self._post(AUT, f"/kb/pages/{pid}/submit")
        self.assertSettled(self.one(pid, ntype="kb_changes_requested", to=AUT))
        asks = self.bells(pid, ntype="kb_review_request", to=REV)
        self.assertEqual([bool(a.actioned) for a in asks], [True, False])   # the new round's ask is live

    def test_a_refused_decision_settles_nothing(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        self._post(REV, f"/kb/pages/{pid}/review", {"decision": "request_changes"}, code=422)
        self.assertLive(self.one(pid, ntype="kb_review_request", to=REV))

    def test_withdraw_settles_the_review_ask(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        self._post(AUT, f"/kb/pages/{pid}/withdraw")
        self.assertSettled(self.one(pid, ntype="kb_review_request", to=REV))

    def test_archive_settles_review_and_reports(self):
        pid = self._published()
        self._post(EMP, f"/kb/pages/{pid}/flag", {"text": "Step 2 is out of date"}, code=201)
        flag = self.one(pid, ntype="kb_flag", to=AUT)
        self.assertLive(flag)
        self._post(MGR, f"/kb/pages/{pid}/archive")
        self.assertSettled(self.one(pid, ntype="kb_flag", to=AUT))

    def test_the_check_follows_who_it_was_sent_to(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        ask = self.one(pid, ntype="kb_review_request", to=REV)
        d = self.db.get(models.KbDocument, pid)
        d.reviewer_email = MGR                      # sent to someone else
        self.db.commit()
        self.assertIs(self.owed(kb_bells.review_owed, ask), False)

    def test_a_bulk_status_change_is_caught_by_the_pass(self):
        pid = self._create()
        self._post(AUT, f"/kb/pages/{pid}/submit")
        other = self._create()
        self._post(AUT, f"/kb/pages/{other}/submit")
        self.db.query(models.KbDocument).filter(models.KbDocument.id == pid).update({"status": "draft"})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertGreaterEqual(out.get("kb_review", 0), 1)
        self.assertSettled(self.one(pid, ntype="kb_review_request", to=REV))
        self.assertLive(self.one(other, ntype="kb_review_request", to=REV))


class RevisionTests(Case):
    def _revision(self, pid):
        self._as(AUT)
        rev = self.client.post(f"/kb/pages/{pid}/revisions").json()
        self.client.patch(f"/kb/revisions/{rev['id']}", json={"blocks": _blocks(("Inspect", "Paint")), "change_kind": "major",
                                                            "change_note": "New process"})
        self._post(AUT, f"/kb/revisions/{rev['id']}/submit")
        return rev["id"]

    def test_review_changes_resubmit_approve(self):
        pid = self._published()
        rid = self._revision(pid)
        ask = self.one(pid, ntype="kb_review_request", title="A Revision Is Waiting")
        self.assertEqual(json.loads(ask.action)["sub"], f"revision:{rid}")
        self.assertIs(self.owed(kb_bells.review_owed, ask), True)
        self._post(REV, f"/kb/revisions/{rid}/review", {"decision": "request_changes", "note": "Say which paint"})
        self.assertSettled(self.one(pid, ntype="kb_review_request", title="A Revision Is Waiting"))
        changes = self.one(pid, ntype="kb_changes_requested", to=AUT)
        self.assertLive(changes)
        self.assertIs(self.owed(kb_bells.changes_owed, changes), True)
        self._post(AUT, f"/kb/revisions/{rid}/submit")
        self.assertSettled(self.one(pid, ntype="kb_changes_requested", to=AUT))
        self._post(REV, f"/kb/revisions/{rid}/review", {"decision": "approve"})
        for a in self.bells(pid, ntype="kb_review_request"):
            self.assertSettled(a)
        self.assertLive(self.one(pid, ntype="kb_approved", to=AUT, title="Your Revision"))

    def test_discard_settles_the_revision_asks(self):
        pid = self._published()
        rid = self._revision(pid)
        self._post(AUT, f"/kb/revisions/{rid}/discard")
        self.assertSettled(self.one(pid, ntype="kb_review_request", title="A Revision Is Waiting"))


class FlagTests(Case):
    def test_the_ask_stays_until_the_last_report_is_resolved(self):
        pid = self._published()
        self._post(EMP, f"/kb/pages/{pid}/flag", {"text": "Step 2 is out of date"}, code=201)
        self._post(EVE, f"/kb/pages/{pid}/flag", {"text": "The photo is wrong"}, code=201)
        ask = self.one(pid, ntype="kb_flag", to=AUT)      # one a day for the page
        flags = self.db.query(models.KbFlag).filter(models.KbFlag.doc_id == pid).all()
        self._post(AUT, f"/kb/flags/{flags[0].id}/resolve", {"resolution": "Fixed"})
        self.assertLive(self.one(pid, ntype="kb_flag", to=AUT))
        self.assertIs(self.owed(kb_bells.flag_owed, ask), True)
        self._post(AUT, f"/kb/flags/{flags[1].id}/resolve", {"resolution": "Fixed too"})
        self.assertSettled(self.one(pid, ntype="kb_flag", to=AUT))
        self.assertIs(self.owed(kb_bells.flag_owed, ask), False)
        self.assertLive(self.one(pid, ntype="kb_flag_resolved", to=EMP))

    def test_a_new_report_the_same_day_rings_again_after_settling(self):
        pid = self._published()
        self._post(EMP, f"/kb/pages/{pid}/flag", {"text": "Step 2 is out of date"}, code=201)
        f = self.db.query(models.KbFlag).filter(models.KbFlag.doc_id == pid).one()
        self._post(AUT, f"/kb/flags/{f.id}/resolve", {"resolution": "Fixed"})
        self._post(EVE, f"/kb/pages/{pid}/flag", {"text": "Now step 3"}, code=201)
        rows = self.bells(pid, ntype="kb_flag", to=AUT)
        self.assertEqual([bool(r.actioned) for r in rows], [True, False])

    def test_still_owed_dedupes_as_before(self):
        pid = self._published()
        self._post(EMP, f"/kb/pages/{pid}/flag", {"text": "One"}, code=201)
        self._post(EVE, f"/kb/pages/{pid}/flag", {"text": "Two"}, code=201)
        self.assertEqual(len(self.bells(pid, ntype="kb_flag", to=AUT)), 1)


class RequestTests(Case):
    def _request(self):
        self._post(EMP, "/kb/requests", {"query": f"Gate code {uuid.uuid4().hex[:6]}", "collection_id": "col-ops"}, code=201)
        return self.db.query(models.KbPageRequest).order_by(models.KbPageRequest.created_at.desc()).first().id

    def test_assign_reassign_close(self):
        rid = self._request()
        first = self.one(rid, to=OWN)
        self.assertEqual(first.title, "Someone Needs a Page")
        self.assertIs(self.owed(kb_bells.request_owed, first), True)
        self._post(MGR, f"/kb/requests/{rid}/assign", {"email": AUT})
        self.assertSettled(self.one(rid, to=OWN))         # handed to a writer
        mine = self.one(rid, to=AUT)
        self.assertLive(mine)
        self._post(MGR, f"/kb/requests/{rid}/assign", {"email": OWN})
        self.assertSettled(self.one(rid, to=AUT))         # handed on again
        theirs = self.one(rid, to=OWN, title="A Page Request For You")
        self.assertLive(theirs)
        self._post(MGR, f"/kb/requests/{rid}/close", {"resolution": "We will not write this"})
        for n in self.bells(rid, ntype="kb_page_request"):
            self.assertSettled(n)
        self.assertLive(self.one(rid, ntype="kb_request_done", to=EMP))

    def test_the_writer_keeps_their_first_ask_when_it_is_handed_to_them(self):
        rid = self._request()
        self._post(OWN, f"/kb/requests/{rid}/assign", {"email": OWN})   # no new bell to yourself
        self.assertLive(self.one(rid, to=OWN))


class CourseTests(Case):
    def _course(self, **kw):
        c = models.KbCourse(id=kb_core.new_id("crs"), course_code="", title="Gate Basics", description="", status="published",
                            owner_email=MGR, review_flag=json.dumps({"changes": [{"id": "x"}]}), created_at=kb_core.now(),
                            updated_at=kb_core.now(), **kw)
        self.db.add(c)
        self.db.commit()
        return c.id

    def test_mark_reviewed_settles_the_course_ask(self):
        cid = self._course()
        n = self.bell(MGR, "Course May Need a Review", cid, ntype="kb_review_request")
        self.assertIs(self.owed(kb_bells.review_owed, n), True)
        self._post(MGR, f"/kb/courses/{cid}/reviewed")
        self.assertSettled(self.one(cid))

    def test_the_check_reads_the_flag(self):
        cid = self._course()
        n = self.bell(MGR, "Course May Need a Review", cid, ntype="kb_review_request")
        self.db.get(models.KbCourse, cid).review_flag = ""
        self.db.commit()
        self.assertIs(self.owed(kb_bells.review_owed, n), False)

    def test_photo_reviews(self):
        cid = self._course()
        photos = [models.KbPhotoReview(id=kb_core.new_id("phr"), attempt_id="att", course_id=cid, question_id=f"q{i}",
                                       user_email=EMP, photo_url="https://x/p.png", status="pending", created_at=kb_core.now())
                  for i in (1, 2)]
        self.db.add_all(photos)
        self.db.commit()
        n = self.bell(MGR, "Photo to Review", cid, ntype="kb_photo_review")
        self.assertIs(self.owed(kb_bells.photo_owed, n), True)
        photos[0].status = "approved"
        self.db.commit()
        self.assertEqual(kb_bells.photos_judged(self.db, cid), 0)   # one still waits
        self.db.commit()
        self.assertLive(self.one(cid, ntype="kb_photo_review"))
        photos[1].status = "approved"
        self.db.flush()
        self.assertEqual(kb_bells.photos_judged(self.db, cid), 1)
        self.db.commit()
        self.assertSettled(self.one(cid, ntype="kb_photo_review"))


class DigestTests(Case):
    def test_owed_while_an_owner_has_something_open(self):
        n = self.bell(OWN, "Pages That Need You", "health", ntype="kb_owner_digest", body="Gate - a reader reported: x")
        self.assertIs(self.owed(kb_bells.digest_owed, n), False)
        d = models.KbDocument(id=kb_core.new_id("kb"), doc_code="", title="Gate", status="approved", owner_email=OWN,
                              created_at=kb_core.now(), updated_at=kb_core.now(), verified_at=kb_core.today())
        self.db.add(d)
        self.db.add(models.KbFlag(id=kb_core.new_id("flg"), doc_id=d.id, version="", user_email=EMP, user_name="Eve",
                                  text="x", status="open", created_at=kb_core.now()))
        self.db.commit()
        self.assertIs(self.owed(kb_bells.digest_owed, n), True)

    def test_searches_alone_cannot_be_told(self):
        n = self.bell(MGR, "Pages That Need You", "health", ntype="kb_owner_digest",
                      body="Searched 4 times with no good answer: \"gate\"")
        self.assertIsNone(self.owed(kb_bells.digest_owed, n))


class OldNoticeTests(Case):
    def test_a_notice_with_no_record_is_left(self):
        for fn, ntype, title in ((kb_bells.review_owed, "kb_review_request", "A Page Is Waiting for Your Review"),
                                 (kb_bells.review_owed, "kb_review_request", "A Revision Is Waiting for Your Review"),
                                 (kb_bells.changes_owed, "kb_changes_requested", "Changes Requested on Your Page"),
                                 (kb_bells.flag_owed, "kb_flag", "A Reader Reported a Problem"),
                                 (kb_bells.request_owed, "kb_page_request", "Someone Needs a Page"),
                                 (kb_bells.photo_owed, "kb_photo_review", "Photo to Review")):
            n = self.bell(OWN, title, "", ntype=ntype)
            self.assertIsNone(self.owed(fn, n), title)
        bell_reconcile.reconcile(self.db)
        for n in self.db.query(N).filter(N.ref_id == "").all():
            self.assertLive(n)

    def test_a_record_that_is_gone_owes_nothing(self):
        n = self.bell(REV, "A Page Is Waiting for Your Review", "kb_gone", ntype="kb_review_request")
        self.assertIs(self.owed(kb_bells.review_owed, n), False)

    def test_policy_asks_are_not_ours(self):
        pid = self._published()
        n = self.bell(EMP, "Please Sign a Policy", pid, ntype="kb_sign_required")
        self._post(MGR, f"/kb/pages/{pid}/archive")
        self.db.expire_all()
        self.assertLive(self.db.get(N, n.id))      # kb_sign (bell_reconcile) decides those


if __name__ == "__main__":
    unittest.main()
