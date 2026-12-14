"""
HR papers' action notices are settled once their record moves on (Neil,
12/10/2026, bell_settle / bell_reconcile; bell_checks/hr_papers.py) - never by
age:

  - a checklist reminder once its person owns no step due by tomorrow (ticked,
    handed on, moved later, the checklist done or canceled); one owed again
    comes back;
  - "Right-to-Work Expiry", "Document Expiring", "Certification Expiring" once
    renewed (a later date, a certification replaced under its name), the
    document deleted or the person left.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_bell_hr_papers.py -q
"""
import json
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import atexit  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import bell_reconcile  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import hr_checklists as hc  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import reminders  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

N = models.NexusNotification
HR = "hr.papers.test@greensglobal.com"            # hr:editor
BOSS = "boss.papers.test@greensglobal.com"
MARCUS = "marcus.papers.test@greensglobal.com"
CO = "co-papers"
TODAY = datetime.now(timezone.utc).date()
IN_14 = (TODAY + timedelta(days=14)).isoformat()
NEXT_YEAR = (TODAY + timedelta(days=400)).isoformat()


def _day(n):
    return (TODAY + timedelta(days=n)).isoformat()


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except OSError:
        pass


class _Base(unittest.TestCase):
    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self.db = database.SessionLocal()
        db = self.db
        for m in (N, models.HrDocument, models.NexusGroupMember, models.NexusGroup, models.HrEntity,
                  models.NexusSetting, models.HrChecklist, models.HrChecklistItem):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Papers Co", country="US"))
        db.add(models.NexusEmployee(id="e-marcus", work_email=MARCUS, first_name="Marcus", last_name="Reyes",
                                    company=CO, status="active", manager_email=BOSS))
        db.add(models.NexusGroup(id="g-hr", name="People", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-hr", email=HR))
        db.commit()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        os.environ["NEXUS_DEV_EMAIL"] = HR
        self.client = TestClient(main.app)
        p = mock.patch("routers.hr._storage_headers", return_value={})   # no storage here: the calls are faked
        p.start()
        self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _doc(self, id, kind="certificate", title="", expires="", created="2026-01-01T00:00:00", name="card.pdf"):
        self.db.add(models.HrDocument(id=id, employee_id="e-marcus", kind=kind, title=title, file_name=name,
                                      storage_path=f"e-marcus/{id}", expires_on=expires, created_at=created))
        self.db.commit()

    def _bells(self, ref=None, ntype=None):
        self.db.expire_all()
        q = self.db.query(N)
        if ref is not None:
            q = q.filter(N.ref_id == ref)
        if ntype is not None:
            q = q.filter(N.type == ntype)
        return {n.recipient: n for n in q.all()}

    def _open(self, ref, ntype=None):
        return sorted(r for r, n in self._bells(ref, ntype).items() if not n.actioned)

    def _bell(self, to, ntype, ref, body, *, action=None, created=None):
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title="Document Expiring", body=body, ref_id=ref,
              item_name="", requested_by="", action=json.dumps(action) if action else "", actioned=False,
              read_by="", company="", created_at=created or datetime.now(timezone.utc).isoformat(), priority=0)
        self.db.add(n)
        self.db.commit()
        return n.id


class CertificationTests(_Base):
    def test_a_renewed_card_settles_the_replaced_ones_bells(self):
        self._doc("old", title="Forklift Operator", expires=IN_14)
        reminders.run_daily_scan()
        self.assertEqual(self._open("old"), sorted([MARCUS, BOSS, HR]))
        self.assertIn('"expires": "%s"' % IN_14, self._bells("old")[MARCUS].action)   # the date it asks about
        files = {"file": ("card.pdf", b"%PDF-1.4", "application/pdf")}
        with mock.patch("routers.hr.httpx.post", return_value=SimpleNamespace(is_success=True)):
            r = self.client.post("/hr/employees/e-marcus/documents", files=files,
                                 data={"kind": "certificate", "title": "forklift operator", "expires_on": NEXT_YEAR})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("old"), [])
        b = self._bells("old")[MARCUS]
        self.assertEqual((b.actioned, b.priority, b.closed_by), (True, 0, MARCUS))

    def test_redating_later_settles_and_earlier_does_not(self):
        self._doc("c1", title="CPR", expires=IN_14)
        reminders.run_daily_scan()
        r = self.client.patch("/hr/documents/c1", json={"expires_on": _day(10)})   # a typo fixed: still due
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("c1"), sorted([MARCUS, BOSS, HR]))
        r = self.client.patch("/hr/documents/c1", json={"expires_on": NEXT_YEAR})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("c1"), [])

    def test_deleting_a_document_settles_its_bells(self):
        self._doc("id1", kind="id", expires=IN_14, name="license.jpg")
        self._doc("id2", kind="id", expires=IN_14, name="passport.jpg")
        reminders.run_daily_scan()
        with mock.patch("routers.hr.httpx.request", return_value=SimpleNamespace(is_success=True, status_code=200)):
            r = self.client.delete("/hr/documents/id1")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("id1"), [])
        self.assertEqual(self.db.query(N).filter(N.ref_id == "id1").count(), 1)   # kept, never deleted
        self.assertEqual(self._open("id2"), [HR])


class RightToWorkTests(_Base):
    def test_a_renewed_right_to_work_date_settles_its_bell(self):
        self.db.query(models.NexusEmployee).filter_by(id="e-marcus").update({"compliance": {"expiryDate": IN_14}})
        self.db.commit()
        reminders.run_daily_scan()
        self.assertEqual(self._open("e-marcus", "hr_expiry"), [HR])
        r = self.client.patch("/hr/employees/e-marcus", json={"compliance": {"expiryDate": IN_14, "note": "x"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("e-marcus", "hr_expiry"), [HR])        # same date: still owed
        r = self.client.patch("/hr/employees/e-marcus", json={"compliance": {"expiryDate": NEXT_YEAR}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("e-marcus", "hr_expiry"), [])


class PaperCheckTests(_Base):
    def test_the_check_settles_a_leaver_a_bulk_renewal_and_leaves_the_rest(self):
        self.db.query(models.NexusEmployee).filter_by(id="e-marcus").update({"compliance": {"expiryDate": IN_14}})
        self.db.add(models.NexusEmployee(id="e-ivy", work_email="ivy.papers.test@greensglobal.com",
                                         first_name="Ivy", last_name="Ng", company=CO, status="active",
                                         compliance={"expiryDate": IN_14}))
        self.db.commit()
        self._doc("c1", title="CPR", expires=IN_14)
        self._doc("c2", title="OSHA 10", expires=IN_14)
        reminders.run_daily_scan()
        self.assertEqual(self._open("c2"), sorted([MARCUS, BOSS, HR]))
        # Ivy leaves; c1 is re-dated by a bulk write no route saw.
        self.db.query(models.NexusEmployee).filter_by(id="e-ivy").update({"status": "offboarded"})
        self.db.query(models.HrDocument).filter_by(id="c1").update({"expires_on": NEXT_YEAR})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("hr_papers"), 4)                  # Ivy's one + c1's three
        self.assertEqual(self._open("e-ivy", "hr_expiry"), [])
        self.assertEqual(self._open("c1"), [])
        self.assertEqual(self._open("c2"), sorted([MARCUS, BOSS, HR]))
        self.assertEqual(self._open("e-marcus", "hr_expiry"), [HR])

    def test_an_older_bell_is_read_by_its_words_and_one_that_names_no_date_is_left(self):
        self._doc("d1", kind="id", expires=IN_14, name="license.jpg")
        y = (TODAY - timedelta(days=1)).isoformat()
        us = f"{IN_14[5:7]}/{IN_14[8:10]}/{IN_14[:4]}"
        dated = self._bell(HR, "hr_doc_expiry", "d1", f'Marcus Reyes\'s document "license.jpg" expires in 14 days ({us}).')
        past = self._bell(HR, "hr_doc_expiry", "d1", "Your CPR certification expires today. Send HR the renewed card.",
                          created=f"{(TODAY - timedelta(days=30)).isoformat()}T13:00:00+00:00")
        nodate = self._bell(BOSS, "hr_doc_expiry", "d1", "Something about a document.")
        noref = self._bell(HR, "hr_doc_expiry", "", "No record.")
        self.db.query(models.NexusEmployee).filter_by(id="e-marcus").update(
            {"compliance": {"expiryDate": IN_14}})
        rtw = self._bell(HR, "hr_expiry", "e-marcus", "Marcus Reyes's right-to-work document expired 3d ago.",
                         created=f"{y}T13:00:00+00:00")
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.db.expire_all()
        self.assertFalse(self.db.get(N, dated).actioned)            # the same date: still owed
        self.assertTrue(self.db.get(N, past).actioned)               # asked about 30 days ago; the date moved later
        self.assertFalse(self.db.get(N, nodate).actioned)           # cannot tell: left alone
        self.assertFalse(self.db.get(N, noref).actioned)
        self.assertTrue(self.db.get(N, rtw).actioned)                # 4 days ago then, IN_14 now: renewed


class ChecklistTests(_Base):
    def setUp(self):
        super().setUp()
        self.cl = models.HrChecklist(id="cl1", employee_id="e-marcus", kind="onboarding", company=CO,
                                     status="open", created_at="2026-12-01T00:00:00+00:00")
        self.db.add(self.cl)
        for iid, owner, due in (("it1", BOSS, _day(0)), ("it2", HR, _day(-1)), ("it3", BOSS, _day(30))):
            self.db.add(models.HrChecklistItem(id=iid, checklist_id="cl1", key=iid, title=f"Step {iid}",
                                               owner_email=owner, owner_emails=owner, owner_manual=True,
                                               due_date=due, status="open", sort_order=int(iid[-1])))
        self.db.commit()
        self._remind()

    def _remind(self):
        emp = self.db.query(models.NexusEmployee).filter_by(id="e-marcus").one()
        cl = self.db.query(models.HrChecklist).filter_by(id="cl1").one()
        n = hc.remind(self.db, cl, emp, [HR])
        self.db.commit()
        return n

    def _patch(self, iid, body):
        r = self.client.patch(f"/hr/checklists/items/{iid}", json=body)
        self.assertEqual(r.status_code, 200, r.text)

    def test_ticking_the_last_due_step_settles_that_owners_reminder_only(self):
        self.assertEqual(self._open("cl1", "hr_checklist"), sorted([BOSS, HR]))
        self._patch("it1", {"status": "done"})
        self.assertEqual(self._open("cl1", "hr_checklist"), [HR])    # Boss's only later step is not due yet
        b = self._bells("cl1", "hr_checklist")[BOSS]
        self.assertEqual((b.actioned, b.priority, b.closed_by), (True, 0, BOSS))

    def test_a_settled_reminder_owed_again_comes_back(self):
        self._patch("it1", {"status": "done"})
        self._patch("it3", {"due_date": _day(0)})                      # HR moves Boss's other step to today
        self.assertEqual(self._open("cl1", "hr_checklist"), [HR])     # nothing rings by itself here
        self.assertEqual(self._remind(), 2)
        b = self._bells("cl1", "hr_checklist")[BOSS]
        self.assertEqual((b.actioned, b.closed_by), (False, ""))
        self.assertIn("Step it3", b.body)

    def test_one_the_person_closed_themselves_stays_closed_when_rewritten(self):
        self.db.query(N).filter(N.recipient == HR, N.ref_id == "cl1").update({"closed_by": HR})
        self.db.commit()
        self.db.add(models.HrChecklistItem(id="it4", checklist_id="cl1", key="it4", title="Step it4",
                                           owner_email=HR, owner_emails=HR, owner_manual=True, due_date=_day(0),
                                           status="open", sort_order=4))
        self.db.commit()
        self._remind()                                                 # HR's reminder words change
        b = self._bells("cl1", "hr_checklist")[HR]
        self.assertEqual((b.actioned, b.closed_by), (False, HR))

    def test_canceling_settles_every_reminder(self):
        r = self.client.post("/hr/checklists/cl1/cancel")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._open("cl1", "hr_checklist"), [])

    def test_the_check_settles_a_step_ticked_without_the_route(self):
        self.db.query(models.HrChecklistItem).filter_by(id="it2").update({"status": "done"})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("hr_checklist"), 1)
        self.assertEqual(self._open("cl1", "hr_checklist"), [BOSS])
        # A checklist that is gone settles; a bell without a ref is left.
        nid = self._bell(HR, "hr_checklist", "", "Old reminder")
        gone = self._bell(BOSS, "hr_checklist", "no-such-checklist", "Old reminder")
        bell_reconcile.reconcile(self.db)
        self.db.expire_all()
        self.assertFalse(self.db.get(N, nid).actioned)
        self.assertTrue(self.db.get(N, gone).actioned)


if __name__ == "__main__":
    unittest.main()
