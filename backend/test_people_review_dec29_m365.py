"""People review (12/29/2026) - the Microsoft 365 buttons in People, pinned.

- Push to Entra and the two-way sync merge what changed in Microsoft 365
  before they push, as the nightly push does; a merge that fails never stops
  the push. The two-way push leaves out people who left, and a manager
  Microsoft 365 did not take is a failure, not a clean push.
- A two-way sync that dies says so: a pull that broke the session, the
  sign-in for the push, and a run still "running" 30 minutes after it began.
- Provision refuses an address another person in People holds, keeps the
  account it made whatever a later step does, and always returns the run.
- Sync Photos copies only new and changed photos, never over a photo
  uploaded in Nexus, never for someone who left, and the replaced file goes.
- A Microsoft failure answers 424 with its words, never a 502.

Graph and storage are replaced by recorders - nothing leaves the machine.
Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_m365.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import avatar_files  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import department_teams  # noqa: E402
import hr_checklists  # noqa: E402
import hr_setup_send  # noqa: E402
import m365_link  # noqa: E402
import m365_profile_sync  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensstorage.com"
CO = "co-m365"
HR = "hr.owner" + D
DENISE, ELI, LEFT, MGR = "denise" + D, "eli" + D, "lena.left" + D, "max.mgr" + D


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        os.environ["NEXUS_DEV_EMAIL"] = HR
        db = database.SessionLocal()
        for m in (models.HrProvisionStep, models.HrProvisionRun, models.HrRemovedIdentity, models.AuditLog,
                  models.NexusRole, models.HrEntity, models.M365SyncRun):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="M365 Co", hr_contact_email=HR))
        db.add(models.NexusRole(email=HR, role="owner"))
        for eid, em, gid, status, mgr in (("e-denise", DENISE, "G-1", "active", MGR), ("e-eli", ELI, "G-2", "active", ""),
                                          ("e-left", LEFT, "G-3", "offboarded", ""), ("e-mgr", MGR, "", "active", "")):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, personal_email=f"{eid}@home.test", company=CO, status=status,
                                        m365_id=gid, manager_email=mgr, identity_type="internal", deleted_at=""))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self._patches = []
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(hr, "_entra_writes_enabled", lambda: True)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def patch(self, obj, name, value):
        p = mock.patch.object(obj, name, value)
        p.start()
        self._patches.append(p)

    def _db(self):
        return database.SessionLocal()

    def _set(self, eid, **kw):
        db = self._db()
        db.query(models.NexusEmployee).filter_by(id=eid).update(kw)
        db.commit()
        db.close()

    def _emp(self, eid):
        db = self._db()
        try:
            return db.query(models.NexusEmployee).filter_by(id=eid).one()
        finally:
            db.close()

    def _run(self, **kw):
        db = self._db()
        db.add(models.M365SyncRun(id="run-1", started_by=HR,
                                  started_at=kw.pop("started_at", datetime.now(timezone.utc).isoformat()), **kw))
        db.commit()
        db.close()
        return "run-1"

    def _read_run(self):
        db = self._db()
        try:
            return db.query(models.M365SyncRun).filter_by(id="run-1").one()
        finally:
            db.close()


# 7 ── merge before push ───────────────────────────────────────────────────────
class MergeBeforePush(Base):
    def setUp(self):
        super().setUp()
        self.order = []
        self.patch(hr, "_graph_writeback",
                   lambda token, emp, db=None, left_out=None: (self.order.append(f"push:{emp.id}"), ["jobTitle"])[1])
        self.patch(hr, "_graph_set_manager", lambda token, emp: None)
        self.patch(hr.time, "sleep", lambda s: None)

    def test_push_to_entra_takes_microsofts_changes_in_first(self):
        self.patch(m365_profile_sync, "fetch_user", lambda token, gid: {"id": gid})
        self.patch(m365_profile_sync, "sync_one",
                   lambda db, token, emp, g, writes: (self.order.append(f"merge:{emp.id}:{writes}"), {})[1])
        r = self.client.post("/hr/employees/e-eli/push-to-entra")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.order, ["merge:e-eli:True", "push:e-eli"])
        self.assertEqual(r.json()["written"], ["jobTitle"])

    def test_push_to_entra_still_pushes_when_the_merge_fails(self):
        def boom(token, gid):
            raise RuntimeError("Graph 503")
        self.patch(m365_profile_sync, "fetch_user", boom)
        r = self.client.post("/hr/employees/e-eli/push-to-entra")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.order, ["push:e-eli"])

    def _pulls(self):
        self.patch(hr, "_pull_from_m365", lambda db, actor: {"created": 0, "linked": 0, "updated": 0})

    def test_the_two_way_sync_merges_first_and_leaves_out_people_who_left(self):
        self._pulls()
        self.patch(m365_profile_sync, "sync_all", lambda: self.order.append("merge"))
        hr._two_way_sync_task(self._run(), HR)
        self.assertEqual(self.order[0], "merge")
        self.assertEqual(sorted(self.order[1:]), ["push:e-denise", "push:e-eli"])     # never e-left
        run = self._read_run()
        self.assertEqual((run.phase, run.total, run.done, run.pushed_ok, run.push_failed), ("done", 2, 2, 2, 0))

    def test_the_two_way_sync_still_pushes_when_the_merge_fails(self):
        self._pulls()

        def boom():
            raise RuntimeError("Graph 503")
        self.patch(m365_profile_sync, "sync_all", boom)
        hr._two_way_sync_task(self._run(), HR)
        self.assertEqual(sorted(self.order), ["push:e-denise", "push:e-eli"])
        self.assertEqual(self._read_run().phase, "done")

    def test_a_manager_microsoft_did_not_take_is_a_failure_not_a_clean_push(self):
        self._pulls()
        self.patch(m365_profile_sync, "sync_all", lambda: None)
        # Denise has a manager Microsoft 365 would not set; Eli has none (None = nothing to set).
        self.patch(hr, "_graph_set_manager", lambda token, emp: False if emp.id == "e-denise" else None)
        hr._two_way_sync_task(self._run(), HR)
        run = self._read_run()
        self.assertEqual((run.phase, run.pushed_ok, run.push_failed), ("done", 1, 1))
        errors = json.loads(run.errors)
        self.assertEqual([e["email"] for e in errors], [DENISE])
        self.assertIn(f"their manager ({MGR}) could not be set in Microsoft 365", errors[0]["error"])


# 8 ── a run that dies says so ─────────────────────────────────────────────────
class RunThatDies(Base):
    def test_a_pull_that_broke_the_session_is_still_recorded_as_failed(self):
        def boom(db, actor):
            db.add(models.M365SyncRun(id="run-1"))       # the same key again: the flush fails and
            db.flush()                                   # leaves the session needing a rollback
        self.patch(hr, "_pull_from_m365", boom)
        hr._two_way_sync_task(self._run(), HR)
        run = self._read_run()
        self.assertEqual(run.phase, "failed")
        self.assertEqual(json.loads(run.errors)[0]["email"], "(pull phase)")
        self.assertTrue(run.finished_at)

    def test_a_run_stopped_by_the_sign_in_for_the_push_is_recorded_as_failed(self):
        self.patch(hr, "_pull_from_m365", lambda db, actor: {"created": 0})
        self.patch(m365_profile_sync, "sync_all", lambda: None)

        def boom():
            raise RuntimeError("secret expired")
        self.patch(hr, "_graph_token", boom)
        with self.assertRaises(RuntimeError):
            hr._two_way_sync_task(self._run(), HR)
        run = self._read_run()
        self.assertEqual(run.phase, "failed")
        self.assertEqual(json.loads(run.errors), [{"email": "(push phase)", "error": "secret expired"}])

    def test_a_run_still_running_after_30_minutes_reads_as_failed(self):
        old = (datetime.now(timezone.utc) - timedelta(minutes=31)).isoformat()
        self._run(phase="push", total=180, done=40, started_at=old,
                  errors=json.dumps([{"email": ELI, "error": "Graph 429"}]))
        r = self.client.get("/hr/employees/sync-m365-two-way/status")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(out["phase"], "failed")
        self.assertEqual(out["errors"][0]["error"], "The sync stopped before it finished - start it again")
        self.assertEqual(out["errors"][1]["email"], ELI)             # what it had recorded is kept
        self.assertEqual(self._read_run().phase, "push")             # read only: the row is not rewritten

    def test_a_run_that_is_really_running_reads_as_running(self):
        recent = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        self._run(phase="push", total=180, done=40, started_at=recent)
        out = self.client.get("/hr/employees/sync-m365-two-way/status").json()
        self.assertEqual((out["phase"], out["errors"]), ("push", []))


# 9 ── Provision keeps what it made ────────────────────────────────────────────
class Provision(Base):
    def setUp(self):
        super().setUp()
        self._set("e-eli", m365_id="")
        self.asked = []
        self.patch(m365_link, "lookup", lambda token, addr: (self.asked.append(addr), [])[1])
        self.patch(m365_profile_sync, "sync_photos", lambda *a, **k: 0)
        made = SimpleNamespace(is_success=True, json=lambda: {"id": "NEW-1"}, text="")
        self.patch(hr.httpx, "post", mock.Mock(return_value=made))

    def _runs(self):
        db = self._db()
        try:
            return db.query(models.HrProvisionRun).all()
        finally:
            db.close()

    def _steps(self, out):
        return {s["step"]: s["status"] for s in out["steps"]}

    def test_an_address_another_person_holds_is_refused_before_anything_is_made(self):
        r = self.client.post("/hr/employees/e-eli/provision", json={"work_email": DENISE.upper()})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(r.json()["detail"], f"{DENISE} is already the work email of another person in People")
        self.assertEqual((self.asked, self._runs(), hr.httpx.post.call_count), ([], [], 0))
        self.assertEqual(self._emp("e-eli").m365_id or "", "")

    def test_the_account_is_kept_when_a_step_right_after_it_fails(self):
        def boom(db, emp, by):
            raise RuntimeError("pay table locked")
        self.patch(hr, "adopt_pending_pay", boom)
        r = self.client.post("/hr/employees/e-eli/provision", json={"work_email": ELI})
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(self._steps(out)["m365_user"], "ok")
        self.assertTrue(out["tempPassword"])
        self.assertEqual((self._emp("e-eli").m365_id, self._emp("e-eli").work_email), ("NEW-1", ELI))

    def test_a_team_lookup_or_checklist_that_fails_still_returns_the_run_and_the_password(self):
        def boom(*a, **k):
            raise RuntimeError("boom")
        self.patch(department_teams, "team_name_for", boom)
        self.patch(hr_checklists, "refresh_person", boom)
        r = self.client.post("/hr/employees/e-eli/provision", json={"work_email": ELI})
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(self._steps(out)["m365_team"], "failed")
        self.assertEqual(self._steps(out)["m365_user"], "ok")
        self.assertTrue(out["tempPassword"])
        self.assertEqual(self._emp("e-eli").m365_id, "NEW-1")
        run = self._runs()[0]
        self.assertEqual(run.id, out["runId"])
        self.assertTrue(run.finished_at)                 # the run was kept before the checklist was asked
        self.assertNotEqual(run.status, "running")


# 10 ── Sync Photos ────────────────────────────────────────────────────────────
class SyncPhotos(Base):
    def test_only_new_and_changed_photos_are_copied(self):
        url = "https://x.supabase.co/storage/v1/object/public/avatars/"
        # Denise: a Nexus upload after the last copy - kept. Eli: none yet. Max: a changed Microsoft photo.
        # Nia: has a Microsoft photo that cannot be copied. Otto: no Microsoft photo. Lena left.
        self._set("e-denise", photo_url=url + "e-denise/nexus.jpg", m365_sync={"photo": "t-denise"})
        self._set("e-mgr", m365_id="G-4", photo_url=url + "e-mgr/old.jpg", m365_sync={"photo": "t-old"})
        self._set("e-left", photo_url="")
        db = self._db()
        for eid, gid in (("e-nia", "G-5"), ("e-otto", "G-6")):
            db.add(models.NexusEmployee(id=eid, first_name=eid[2:].title(), last_name="T", work_email=f"{eid}{D}",
                                        company=CO, status="active", m365_id=gid, deleted_at=""))
        db.commit()
        db.close()
        asked, copied, forgotten = [], [], []

        def tags(token, pairs):
            asked.append(sorted(e.id for e, _ in pairs))
            return {"G-1": "t-denise", "G-2": "t-eli", "G-3": "t-left", "G-4": "t-new", "G-5": "t-nia"}

        def pull(emp, token, m365_id=""):
            if emp.id == "e-nia":
                return "failed"
            copied.append(emp.id)
            emp.photo_url = f"{url}{emp.id}/copied.jpg"
            return "updated"
        self.patch(m365_profile_sync, "_photo_tags", tags)
        self.patch(hr, "pull_entra_photo", pull)
        self.patch(avatar_files, "forget", lambda db, old, emp_id: forgotten.append((emp_id, old)))
        r = self.client.post("/hr/employees/sync-photos")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"updated": 2, "noPhoto": 1, "failed": ["Nia T"], "checked": 5})
        self.assertEqual(sorted(copied), ["e-eli", "e-mgr"])
        self.assertNotIn("e-left", asked[0])                                          # nobody who left
        self.assertEqual(self._emp("e-denise").photo_url, url + "e-denise/nexus.jpg")  # the Nexus upload stays
        self.assertEqual(forgotten, [("e-mgr", url + "e-mgr/old.jpg")])                # the replaced file goes
        self.assertEqual(self._emp("e-mgr").m365_sync["photo"], "t-new")
        self.assertEqual(self._emp("e-left").photo_url or "", "")

    def test_a_second_press_copies_nothing(self):
        self._set("e-denise", photo_url="https://x/avatars/e-denise/a.jpg", m365_sync={"photo": "t-1"})
        self._set("e-eli", photo_url="https://x/avatars/e-eli/a.jpg", m365_sync={"photo": "t-2"})
        self.patch(m365_profile_sync, "_photo_tags", lambda token, pairs: {"G-1": "t-1", "G-2": "t-2"})
        self.patch(hr, "pull_entra_photo", mock.Mock(side_effect=AssertionError("nothing to copy")))
        r = self.client.post("/hr/employees/sync-photos")
        self.assertEqual(r.json(), {"updated": 0, "noPhoto": 0, "failed": [], "checked": 2})

    def test_microsoft_not_answering_is_said(self):
        def boom(token, pairs):
            raise RuntimeError("Graph 503: busy")
        self.patch(m365_profile_sync, "_photo_tags", boom)
        r = self.client.post("/hr/employees/sync-photos")
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn("Microsoft 365 did not answer", r.json()["detail"])


# 11 ── Microsoft failures say why ─────────────────────────────────────────────
class FailuresSayWhy(Base):
    def _boom(self, *a, **k):
        raise RuntimeError("Graph 503: busy")

    def _is_424(self, r, words):
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn(words, r.json()["detail"])

    def test_the_contact_sync(self):
        self.patch(m365_profile_sync, "sync_person", self._boom)
        self._is_424(self.client.post("/hr/employees/e-eli/m365-sync"), "Microsoft 365 did not answer: Graph 503")

    def test_the_license_list(self):
        self.patch(hr.httpx, "get", lambda *a, **k: SimpleNamespace(is_success=False, text="denied"))
        self._is_424(self.client.get("/hr/provision/skus"), "Graph error: denied")

    def test_provision_looking_the_address_up(self):
        self._set("e-eli", m365_id="")
        self.patch(m365_link, "lookup", self._boom)
        self._is_424(self.client.post("/hr/employees/e-eli/provision", json={"work_email": ELI}),
                     "Microsoft 365 did not answer - nothing was created.")

    def test_what_microsoft_holds_and_link(self):
        self._set("e-eli", m365_id="")
        self.patch(m365_link, "account", self._boom)
        self.patch(m365_link, "link", self._boom)
        self._is_424(self.client.get("/hr/employees/e-eli/m365-account"), "Microsoft 365 did not answer.")
        self._is_424(self.client.post("/hr/employees/e-eli/link-m365", json={}),
                     "Microsoft 365 did not answer - nothing was linked.")

    def test_a_photo_upload_storage_refused(self):
        self.patch(hr, "_storage_headers", lambda: {})
        self.patch(hr.httpx, "post", lambda *a, **k: SimpleNamespace(is_success=False, text="bucket full"))
        r = self.client.post("/hr/employees/e-eli/photo", files={"file": ("a.png", b"\x89PNG", "image/png")})
        self._is_424(r, "Storage upload failed: bucket full")

    def test_the_account_email(self):
        self.patch(hr_setup_send, "send_account", lambda db, emp, by: (False, "mailbox not found"))
        self._is_424(self.client.post("/hr/employees/e-eli/welcome-email"), "Send failed: mailbox not found")


if __name__ == "__main__":
    unittest.main()
