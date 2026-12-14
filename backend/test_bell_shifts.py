"""Shift request asks settle once the request moves on (Neil, 12/10/2026,
CLAUDE.md "A notice that asks someone to act is settled once its record
moves on"): the deciders' "Shift Request to Approve" and the teammate's
"Shift Swap Request" / "Shift Offer Request" are settled on decide, the
teammate's answer, cancel, another request filling the shift and a publish
that changed it - and by the half-hourly check (bell_checks/shifts.py). The
next step's ask, rung in the same save, stays live. Nothing is deleted.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_bell_shifts.py -q
"""
import json
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import atexit  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
from bell_checks import shifts as shift_checks  # noqa: E402
from routers import shift_requests as sr  # noqa: E402

N = models.NexusNotification
ADMIN = "bsh.admin@greensglobal.com"
A = "bsh.a@greensglobal.com"
B = "bsh.b@greensglobal.com"
GROUP = "group-bsh"
_today = datetime.now(timezone.utc).date()
DAY = (_today + timedelta(days=10)).isoformat()
DAY2 = (_today + timedelta(days=11)).isoformat()


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._wipe()
        db = database.SessionLocal()
        try:
            for em in (ADMIN, A, B):
                db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1].upper(), last_name="X",
                                            work_email=em, status="active", deleted_at=""))
            db.add(models.NexusRole(email=ADMIN, role="owner", assigned_by="test"))
            db.add(models.ShiftGroup(id=GROUP, name="Store"))
            db.add(models.ShiftGroupMember(id="sgm-bsh-a", group_id=GROUP, employee_email=A))
            db.add(models.ShiftGroupMember(id="sgm-bsh-b", group_id=GROUP, employee_email=B))
            db.add(models.NexusSetting(key="shift_requests_config",
                                       value=json.dumps({"openShifts": True, "swaps": True, "offers": True})))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def _wipe(self):
        db = database.SessionLocal()
        try:
            for m in (N, models.NexusRole, models.NexusEmployee, models.ShiftGroup, models.ShiftGroupMember,
                      models.ScheduledShift, models.ShiftRequest, models.NexusSetting):
                db.query(m).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    # ── helpers ──

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _shift(self, email, day=DAY, slots=0, start="09:00"):
        db = database.SessionLocal()
        try:
            sid = f"ss-{email or 'open'}-{day}-{start}"
            db.add(models.ScheduledShift(id=sid, employee_email=email, work_date=day, start_hhmm=start,
                                         end_hhmm="17:00", published=1, open_slots=slots, group_id=GROUP,
                                         created_by="bsh-test", created_at="2026-12-01T00:00:00"))
            db.commit()
            return sid
        finally:
            db.close()

    def _ask(self, who, **body):
        self._as(who)
        r = self.client.post("/timeclock/shift-requests", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _post(self, who, path, body=None):
        self._as(who)
        r = self.client.post(f"/timeclock/shift-requests/{path}", json=body or {})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _notices(self, email, title):
        db = database.SessionLocal()
        try:
            return [(n.id, n.ref_id, bool(n.actioned), int(n.priority or 0), n.closed_by or "")
                    for n in db.query(N).filter(N.recipient == email, N.title == title).all()]
        finally:
            db.close()

    def assertOpen(self, email, title, ref=None):
        rows = self._notices(email, title)
        self.assertTrue(rows, f"no {title!r} for {email}")
        for _id, r, actioned, _p, _c in rows:
            if ref is None or r == sr.REF_PREFIX + ref:
                self.assertFalse(actioned, f"{title!r} for {email} should still be live")

    def assertSettled(self, email, title, ref=None):
        rows = [x for x in self._notices(email, title) if ref is None or x[1] == sr.REF_PREFIX + ref]
        self.assertTrue(rows, f"no {title!r} for {email} - a settled notice is never deleted")
        for _id, _r, actioned, priority, closed in rows:
            self.assertTrue(actioned, f"{title!r} for {email} should be settled")
            self.assertEqual(priority, 0)
            self.assertIn(email, closed.split(","))


class TheModuleSettlesItsAsks(Base):
    def test_every_ask_carries_its_request(self):
        rid = self._ask(A, kind="open", shift_id=self._shift("", slots=1))
        sid = self._ask(A, kind="swap", shift_id=self._shift(A), target_email=B,
                        target_shift_id=self._shift(B, day=DAY2))
        self.assertEqual([x[1] for x in self._notices(ADMIN, sr.APPROVE_ASK)], [sr.REF_PREFIX + rid])
        self.assertEqual([x[1] for x in self._notices(B, "Shift Swap Request")], [sr.REF_PREFIX + sid])

    def test_approving_settles_the_approve_ask_and_not_the_news(self):
        rid = self._ask(A, kind="open", shift_id=self._shift("", slots=1))
        self.assertOpen(ADMIN, sr.APPROVE_ASK, rid)
        self._post(ADMIN, f"{rid}/decide", {"approve": True})
        self.assertSettled(ADMIN, sr.APPROVE_ASK, rid)
        self.assertOpen(A, "Shift Request Approved", rid)     # news - left alone

    def test_declining_settles_the_approve_ask(self):
        rid = self._ask(A, kind="open", shift_id=self._shift("", slots=1))
        self._post(ADMIN, f"{rid}/decide", {"approve": False, "note": "No"})
        self.assertSettled(ADMIN, sr.APPROVE_ASK, rid)

    def test_canceling_settles_the_approve_ask(self):
        rid = self._ask(A, kind="open", shift_id=self._shift("", slots=1))
        self._post(A, f"{rid}/cancel")
        self.assertSettled(ADMIN, sr.APPROVE_ASK, rid)

    def test_accepting_settles_the_teammates_ask_and_keeps_the_next_step(self):
        rid = self._ask(A, kind="swap", shift_id=self._shift(A), target_email=B,
                        target_shift_id=self._shift(B, day=DAY2))
        self.assertOpen(B, "Shift Swap Request", rid)
        self._post(B, f"{rid}/respond", {"accept": True})
        self.assertSettled(B, "Shift Swap Request", rid)
        # The deciders' ask rung in the same save is the next step - live.
        self.assertOpen(ADMIN, sr.APPROVE_ASK, rid)
        self._post(A, f"{rid}/cancel")
        self.assertSettled(ADMIN, sr.APPROVE_ASK, rid)

    def test_declining_an_offer_settles_the_teammates_ask(self):
        rid = self._ask(A, kind="offer", shift_id=self._shift(A), target_email=B)
        self.assertOpen(B, "Shift Offer Request", rid)
        self._post(B, f"{rid}/respond", {"accept": False})
        self.assertSettled(B, "Shift Offer Request", rid)
        self.assertEqual(self._notices(ADMIN, sr.APPROVE_ASK), [])

    def test_canceling_before_the_teammate_answers_settles_their_ask(self):
        rid = self._ask(A, kind="offer", shift_id=self._shift(A), target_email=B)
        self._post(A, f"{rid}/cancel")
        self.assertSettled(B, "Shift Offer Request", rid)

    def test_another_request_filling_the_shift_settles_the_others_ask(self):
        open_id = self._shift("", slots=1)
        ra = self._ask(A, kind="open", shift_id=open_id)
        rb = self._ask(B, kind="open", shift_id=open_id)
        self._post(ADMIN, f"{ra}/decide", {"approve": True})
        self.assertSettled(ADMIN, sr.APPROVE_ASK, rb)
        self.assertOpen(B, "Shift Request Declined", rb)      # news - left alone

    def test_a_publish_that_changed_the_shift_settles_both_asks(self):
        x = self._shift(A)
        offer = self._ask(A, kind="offer", shift_id=x, target_email=B)
        open_id = self._shift("", slots=1, start="12:00")
        claim = self._ask(B, kind="open", shift_id=open_id)
        db = database.SessionLocal()
        try:   # what publish_schedule and a weather call run
            self.assertEqual(sr.cancel_requests_for_shifts(db, [x, open_id], ADMIN), 2)
            db.commit()
        finally:
            db.close()
        self.assertSettled(B, "Shift Offer Request", offer)
        self.assertSettled(ADMIN, sr.APPROVE_ASK, claim)
        self.assertOpen(A, "Shift Request Canceled", offer)   # news - left alone


class TheHalfHourlyCheck(Base):
    def _request(self, status, *, kind="swap", target=B, day=None):
        db = database.SessionLocal()
        try:
            rid = str(uuid.uuid4())
            db.add(models.ShiftRequest(id=rid, kind=kind, status=status, requester_email=A, shift_id="s1",
                                       target_email=target, target_shift_id="", shift_date=day or DAY,
                                       shift_start="09:00", shift_end="17:00", note="", created_at="2026-12-01"))
            db.commit()
            return rid
        finally:
            db.close()

    def _bell(self, to, title, ref):
        db = database.SessionLocal()
        try:
            n = N(id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=title, body="", ref_id=ref,
                  item_name="", requested_by=A, action="", actioned=False, read_by="", company="",
                  created_at="2026-12-01T10:00:00+00:00", priority=0)
            db.add(n)
            db.commit()
            return n.id
        finally:
            db.close()

    def _owed(self, nid):
        db = database.SessionLocal()
        try:
            return shift_checks._shift_request(db, db.get(N, nid), {})
        finally:
            db.close()

    def _reconcile(self):
        db = database.SessionLocal()
        try:
            return bell_reconcile.reconcile(db)
        finally:
            db.close()

    def _is_open(self, nid):
        db = database.SessionLocal()
        try:
            n = db.get(N, nid)
            self.assertIsNotNone(n, "a settled notice is never deleted")
            return not n.actioned
        finally:
            db.close()

    def test_the_answers(self):
        waiting_mgr = self._request("pending_manager")
        waiting_peer = self._request("pending_peer")
        approved = self._request("approved")
        cases = {
            self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + waiting_mgr): True,
            self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + approved): False,
            self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + waiting_peer): False,      # not the deciders' step yet
            self._bell(B, "Shift Swap Request", sr.REF_PREFIX + waiting_peer): True,
            self._bell(B, "Shift Swap Request", sr.REF_PREFIX + waiting_mgr): False,     # the teammate answered
            self._bell(ADMIN, "Shift Swap Request", sr.REF_PREFIX + waiting_peer): None,  # not the one it waits on
            self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + "no-such-request"): False,  # the request is gone
        }
        for nid, want in cases.items():
            self.assertIs(self._owed(nid), want)

    def test_a_shift_that_has_passed_owes_nothing(self):
        # Neil, 12/11/2026: the shift is gone, so the request has moved on -
        # the approvals badge leaves it out by the same rule.
        past = self._request("pending_manager", day="2020-01-06")
        peer = self._request("pending_peer", day="2020-01-06")
        self.assertIs(self._owed(self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + past)), False)
        self.assertIs(self._owed(self._bell(B, "Shift Swap Request", sr.REF_PREFIX + peer)), False)

    def test_the_pass_settles_only_a_plain_no(self):
        live = self._request("pending_manager")
        done = self._request("cancelled")
        peer = self._request("pending_peer")
        keep = self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + live)
        settle = self._bell(ADMIN, sr.APPROVE_ASK, sr.REF_PREFIX + done)
        unsure = self._bell(ADMIN, "Shift Swap Request", sr.REF_PREFIX + peer)
        news = self._bell(A, "Shift Request Canceled", sr.REF_PREFIX + done)
        old = self._bell(ADMIN, sr.APPROVE_ASK, "")                                  # before ref_id: left
        out = self._reconcile()
        self.assertEqual(out.get("shift_request"), 1, out)
        self.assertIn("shift_request", [c.name for c in bell_reconcile.CHECKS])
        self.assertTrue(self._is_open(keep))
        self.assertFalse(self._is_open(settle))
        self.assertTrue(self._is_open(unsure))
        self.assertTrue(self._is_open(news))
        self.assertTrue(self._is_open(old))
        # Registered once however many passes run.
        self._reconcile()
        self.assertEqual([c.name for c in bell_reconcile.CHECKS].count("shift_request"), 1)


if __name__ == "__main__":
    unittest.main()
