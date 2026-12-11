"""
Forms' action notices are settled once their record moves on (Neil,
12/10/2026, bell_settle / bell_reconcile; bell_checks/forms.py):

  - "Form To Fill: <form>" (Workflows' Ask For A Form) once the person files
    an entry of that form - at submit, and by the half-hourly check for an
    entry the route never saw, a form archived or no longer theirs;
  - the submitter's "<form> Needs Follow-Up" once the entry is reviewed,
    closed or withdrawn - the next state's bell is rewritten in place and
    never settled by it.

Run alone (one file per process): python -m pytest test_bell_forms.py -q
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
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["SUPABASE_URL"] = "https://example.supabase.co"

import atexit  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
import notify_rollup  # noqa: E402
from routers import forms  # noqa: E402

N = models.NexusNotification
CO = "bf-co"
ADMIN = "bf.admin@greensglobal.com"
MGR = "bf.mgr@greensglobal.com"
REP = "bf.rep@greensglobal.com"
STR = "bf.str@greensglobal.com"
FIELDS = [{"token": "odometer", "label": "Odometer", "type": "number", "required": True}]


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


def _ago(**kw) -> str:
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.DocFormEntry, models.DocTemplateVersion, models.DocTemplate, models.NexusEmployee,
                  models.NexusRole, models.HrEntity):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.HrEntity(id=CO, name="Greens BF"))
        for em in (ADMIN, MGR, REP, STR):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1].split("@")[0].title(),
                                             last_name="Forms", work_email=em, status="active", deleted_at="",
                                             company=CO, department="Operations",
                                             manager_email=MGR if em == REP else ""))
        self.db.add(models.NexusRole(email=ADMIN, role="administrator", assigned_by="test"))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.commit()
        self._flush()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self._flush()

    def _flush(self):
        auth.invalidate_role_cache()
        cache.settings_config.invalidate()
        cache.people_directory.invalidate()

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        auth.invalidate_role_cache()

    def _template(self, name="Vehicle Check"):
        self._as(ADMIN)
        r = self.client.post("/documents/templates", json={
            "name": name, "docType": "form", "category": "vehicle", "status": "active", "fieldDefs": FIELDS,
            "audience": "company"})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _submit(self, tid, who):
        self._as(who)
        r = self.client.post(f"/forms/{tid}/entries", json={"entryKey": str(uuid.uuid4()),
                                                            "answers": {"odometer": 10}, "source": "web"})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _ask(self, who, tid, name="Vehicle Check", wf="wf1", subject="run", at=None):
        key = f"wf-form:{wf}:{tid}:{subject}"
        notify_rollup.upsert_rollup(self.db, recipient=who, key=key, title=f"Form To Fill: {name}",
                                    line=f"Please fill {name}.", action={"view": "timeclock", "sub": f"form:{tid}"},
                                    requested_by=MGR, replace=True)
        self.db.commit()
        n = self.db.query(N).filter(N.ref_id == key, N.recipient == who).one()
        n.created_at = at or _ago(hours=1)
        self.db.commit()
        return n.id

    def row(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return n

    def is_open(self, nid):
        return not self.row(nid).actioned


class AskTests(Base):
    def test_filing_the_form_settles_the_ask_and_nothing_else(self):
        tid, other = self._template(), self._template("Yard Walk")
        mine = self._ask(REP, tid)
        mine2 = self._ask(REP, tid, wf="wf2", subject="job:7")
        theirs = self._ask(STR, tid)
        another_form = self._ask(REP, other, name="Yard Walk")
        self._submit(tid, REP)
        for nid in (mine, mine2):
            n = self.row(nid)
            self.assertEqual((n.actioned, n.priority, n.closed_by), (True, 0, REP))
            self.assertEqual((n.title, n.body), ("Form To Fill: Vehicle Check", "You filled Vehicle Check."))
        self.assertTrue(self.is_open(theirs))
        self.assertTrue(self.is_open(another_form))

    def test_check_settles_an_entry_the_route_never_saw_and_an_archived_form(self):
        tid, other, third = self._template(), self._template("Yard Walk"), self._template("Gate Check")
        filed = self._ask(REP, tid)
        before = self._ask(STR, tid)
        archived = self._ask(REP, other, name="Yard Walk")
        live = self._ask(REP, third, name="Gate Check")
        # An entry written without the route (an import): REP's after the ask, STR's before it.
        for who, at in ((REP, _ago(minutes=5)), (STR, _ago(hours=3))):
            self.db.add(models.DocFormEntry(id=str(uuid.uuid4()), template_id=tid, template_version=1,
                                            title="Vehicle Check", entry_key=str(uuid.uuid4()), answers={},
                                            company=CO, submitted_by=who, submitted_at=at, source="web",
                                            status="submitted", deleted_at=""))
        self.db.query(models.DocTemplate).filter(models.DocTemplate.id == other).update({"status": "archived"})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("form_ask"), 2)
        self.assertFalse(self.is_open(filed))
        self.assertFalse(self.is_open(archived))
        self.assertTrue(self.is_open(before))       # filed before it was asked: still asked
        self.assertTrue(self.is_open(live))

    def test_a_ref_that_names_no_form_is_left(self):
        nid = self._ask(REP, "")
        self.db.query(N).filter(N.id == nid).update({"ref_id": "wf-form:broken"})
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(nid))


class FollowUpTests(Base):
    def _review(self, eid, status):
        self._as(MGR)
        r = self.client.post(f"/forms/entries/{eid}/review", json={"status": status, "note": "Check tire 2"})
        self.assertEqual(r.status_code, 200, r.text)

    def _bell(self, eid):
        self.db.expire_all()
        return self.db.query(N).filter(N.ref_id == f"form-entry:{eid}", N.recipient == REP).one()

    def test_the_next_state_rewrites_the_ask_in_place_and_is_never_settled_by_it(self):
        tid = self._template()
        e = self._submit(tid, REP)
        self._review(e["id"], "follow_up")
        b = self._bell(e["id"])
        self.assertEqual((b.title, b.priority, b.actioned), ("Vehicle Check Needs Follow-Up", 1, False))
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self._bell(e["id"]).actioned)            # still needs the follow-up
        self._review(e["id"], "reviewed")
        b = self._bell(e["id"])
        self.assertEqual((b.title, b.priority, b.actioned), ("Vehicle Check Reviewed", 0, False))
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self._bell(e["id"]).actioned)            # news is not the check's business

    def test_check_settles_an_entry_moved_on_or_withdrawn_without_the_route(self):
        tid = self._template()
        moved, withdrawn, live = (self._submit(tid, REP) for _ in range(3))
        for e in (moved, withdrawn, live):
            self._review(e["id"], "follow_up")
        self.db.query(models.DocFormEntry).filter(models.DocFormEntry.id == moved["id"]).update({"status": "closed"})
        self.db.query(models.DocFormEntry).filter(models.DocFormEntry.id == withdrawn["id"]).update(
            {"deleted_at": _ago(minutes=1)})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("form_follow_up"), 2)
        self.assertTrue(self._bell(moved["id"]).actioned)
        self.assertTrue(self._bell(withdrawn["id"]).actioned)
        self.assertEqual(self._bell(moved["id"]).closed_by, REP)
        self.assertFalse(self._bell(live["id"]).actioned)

    def test_an_old_follow_up_without_a_ref_is_left(self):
        n = N(id=str(uuid.uuid4()), type=forms.NOTICE_TYPE, recipient=REP, title="Vehicle Check Needs Follow-Up",
              body="", ref_id="", item_name="", requested_by=MGR, action=json.dumps({}), actioned=False, read_by="",
              company="", created_at=_ago(days=2), priority=1)
        self.db.add(n)
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.is_open(n.id))


if __name__ == "__main__":
    unittest.main()
