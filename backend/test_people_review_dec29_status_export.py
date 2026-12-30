"""People review (12/29/2026) - the mailbox export, pinned.

- An export that stopped at the message cap, or that Microsoft would not hand
  some messages to, is "exported, incomplete": the license is KEPT and the
  offboarding says why - never released as if the mailbox were safely out.
- An export a restart cut off is said as failed on the next look (30 minutes
  without a sign of life), its license kept; one still moving is left alone.
- A second press while an export is on its way gets that export back.
- The download hands over every message: a People EDITOR, never someone above
  the caller's tier or an Administrator, never through Act As. How an export
  is going stays readable by a viewer.
- Only production reads a real mailbox out.

Graph and storage are replaced by recorders - nothing leaves the machine.
Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_status_export.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import exit_statement  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CO = "co-export"
SUPER, ADMIN, EDITOR, VIEWER, LEAVER = (f"super{D}", f"admin{D}", f"eddie.editor{D}", f"vera.viewer{D}",
                                        f"lee.leaver{D}")
ACTING = "A mailbox export is not available while acting as someone."
ABOVE = "Only a Super Administrator exports the mailbox of someone above your tier or of an Administrator."


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


def _ago(minutes):
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()


class Base(unittest.TestCase):
    writes = True      # may this site write to (and read mailboxes from) Microsoft 365

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.HrEntity, models.ActAsSession, models.HrMailboxExport, models.HrLifeEvent):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO, name="Export Co", hr_contact_email=SUPER))
        for eid, em, gid, status in (("e-super", SUPER, "", "active"), ("e-admin", ADMIN, "m365-admin", "inactive"),
                                     ("e-ed", EDITOR, "", "active"), ("e-view", VIEWER, "", "active"),
                                     ("e-leaver", LEAVER, "m365-leaver", "inactive")):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=CO, status=status, m365_id=gid, deleted_at="",
                                        identity_type="internal"))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=ADMIN, role="administrator"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroup(id="g-view", name="People Viewers", allowed_modules="hr:viewer"))
        db.add(models.NexusGroupMember(group_id="g-ed", email=EDITOR))
        db.add(models.NexusGroupMember(group_id="g-view", email=VIEWER))
        now = datetime.now(timezone.utc)
        db.add(models.ActAsSession(id="act-1", real_email=SUPER, target_email=EDITOR,
                                   started_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                   expires_at=(now + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")))
        db.commit()
        db.close()
        self._clear()
        self.acting = {"X-Act-As-Session": "act-1"}
        self.as_(SUPER)
        self.calls, self.flags, self.records = [], [], []
        self._patches = []
        self.patch(hr, "_entra_writes_enabled", lambda: self.writes)
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(hr, "_storage_headers", lambda: {})
        self.patch(hr, "_graph_remove_all_licenses",
                   lambda t, uid: (self.calls.append(("licenses", uid)), "1 released")[1])
        self.patch(hr, "_run_mailbox_export", lambda *a, **k: self.calls.append(("export", a, k)))
        self.patch(exit_statement, "flag", lambda db, emp, code, message, event=None: self.flags.append((code, message)))
        self.patch(exit_statement, "flag_for_email", lambda db, email, code, message: self.flags.append((code, message)))
        self.patch(exit_statement, "record_for_email",
                   lambda db, email, by, action, note="": self.records.append((action, note)))

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self._clear()

    def _clear(self):
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        act_as._session_cache.clear()

    def patch(self, obj, name, value):
        p = mock.patch.object(obj, name, value)
        p.start()
        self._patches.append(p)

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _db(self):
        return database.SessionLocal()

    def _job(self, jid="job-1", eid="e-leaver", status="done", updated=None, path="exports/x.zip"):
        db = self._db()
        at = updated or _ago(0)
        db.add(models.HrMailboxExport(id=jid, employee_id=eid, requested_by=SUPER, status=status, created_at=at,
                                      updated_at=at, storage_path=path if status == "done" else ""))
        db.commit()
        db.close()
        return jid

    def _jobs(self, eid="e-leaver"):
        db = self._db()
        try:
            return {j.id: (j.status, j.message or "") for j in
                    db.query(models.HrMailboxExport).filter_by(employee_id=eid).all()}
        finally:
            db.close()

    def _audits(self):
        db = self._db()
        try:
            return [(a.user_email, a.action, a.resource_id) for a in db.query(models.AuditLog).all()
                    if "mailbox export" in (a.action or "")]
        finally:
            db.close()


# 1 ── an export with messages missing keeps the license ──────────────────────
class _Resp:
    def __init__(self, status=200, text="", content=b"", data=None):
        self.status_code, self.text, self.content, self._data = status, text, content, data or {}
        self.is_success = 200 <= status < 300
        self.headers = {}

    def json(self):
        return self._data


class AnExportTellsTheTruth(Base):
    def _graph(self, ids, unreadable=()):
        """A mailbox of `ids`; Microsoft hands over all but `unreadable`."""
        def get(url, headers=None, timeout=None):
            if url.endswith("/messages/$count"):
                return _Resp(text=str(len(ids)))
            if url.endswith("/$value"):
                mid = url.split("/messages/")[1].split("/")[0]
                return _Resp(404, text="gone") if mid in unreadable else _Resp(content=b"From: a@b.test\r\n\r\nhello")
            return _Resp(data={"value": [{"id": i, "subject": f"Message {i}", "receivedDateTime": "2026-12-01T10:00:00Z",
                                         "from": {"emailAddress": {"name": "A Sender"}}} for i in ids]})
        self.patch(hr.httpx, "get", get)
        self.patch(hr.httpx, "post", lambda *a, **k: (self.calls.append(("upload",)), _Resp())[1])

    def _export(self):
        self._job(status="pending")
        self.patch(hr, "_run_mailbox_export", self._real_run)
        return hr._export_mailbox("job-1", "m365-leaver")

    _real_run = staticmethod(hr._run_mailbox_export)

    def test_a_whole_mailbox_is_finished_with_nothing_to_say(self):
        self._graph(["m1", "m2", "m3"])
        self.assertEqual(self._export(), (True, ""))
        self.assertEqual(self._jobs()["job-1"], ("done", "3 messages exported"))

    def test_one_that_stopped_at_the_cap_says_so(self):
        self._graph(["m1", "m2", "m3"])
        self.patch(hr, "_EXPORT_MSG_CAP", 2)
        self.assertEqual(self._export(), (True, "Mailbox export stopped at the 2-message limit"))
        self.assertEqual(self._jobs()["job-1"][0], "done")                  # the file is there

    def test_messages_microsoft_would_not_hand_over_are_counted(self):
        self._graph(["m1", "m2", "m3"], unreadable=("m2",))
        self.assertEqual(self._export(), (True, "1 message could not be read"))
        self._graph(["m1", "m2", "m3", "m4"], unreadable=("m2", "m3"))
        self.patch(hr, "_EXPORT_MSG_CAP", 1)
        db = self._db()
        db.query(models.HrMailboxExport).delete()
        db.commit()
        db.close()
        self.assertEqual(self._export(), (True, "Mailbox export stopped at the 1-message limit"))

    def test_an_incomplete_export_keeps_the_license_and_flags_the_offboarding(self):
        self._job()
        for why in ("Mailbox export stopped at the 20,000-message limit", "3 messages could not be read"):
            self.flags.clear()
            hr._after_export("job-1", "m365-leaver", True, why)
            self.assertEqual(self.flags, [("mailbox_export_failed", f"{why} - license kept")])
        self.assertEqual(self.calls, [])                                    # the license was never released
        self.assertEqual(self.records, [])

    def test_the_whole_run_keeps_it_too(self):
        self._job()
        self.patch(hr, "_export_mailbox", lambda job_id, m365_id: (True, "2 messages could not be read"))
        self._real_run("job-1", "m365-leaver", release_license=True)
        self.assertEqual(self.flags, [("mailbox_export_failed", "2 messages could not be read - license kept")])
        self.assertEqual(self.calls, [])

    def test_a_complete_export_still_releases_and_a_failed_one_still_keeps(self):
        self._job()
        hr._after_export("job-1", "m365-leaver", True)
        self.assertEqual(self.calls, [("licenses", "m365-leaver")])
        self.assertEqual(self.records, [("license_released", "Mailbox exported, then the license was released (1 released)")])
        self.assertEqual(self.flags, [])
        hr._after_export("job-1", "m365-leaver", False, "Graph error")
        self.assertEqual(self.flags, [("mailbox_export_failed", "Mailbox export failed - license kept (Graph error)")])
        self.assertEqual(len(self.calls), 1)


# 2 ── an export a restart cut off ────────────────────────────────────────────
class AnExportThatDied(Base):
    FAILED = ("error", "The export was interrupted - start it again")
    FLAG = ("mailbox_export_failed", "Mailbox export failed - license kept (The export was interrupted - start it again)")

    def test_it_is_said_as_failed_on_the_next_look(self):
        self._job(status="running", updated=_ago(31))
        r = self.client.get("/hr/mailbox-exports/job-1")
        self.assertEqual((r.json()["status"], r.json()["message"]), self.FAILED)
        self.assertEqual(self._jobs()["job-1"], self.FAILED)
        self.assertEqual(self.flags, [self.FLAG])
        self.assertEqual(self.calls, [])                                    # the license is kept
        self.client.get("/hr/mailbox-exports/job-1")                        # once
        self.assertEqual(self.flags, [self.FLAG])

    def test_the_persons_latest_export_reads_the_same(self):
        self._job(status="pending", updated=_ago(45))
        r = self.client.get("/hr/employees/e-leaver/mailbox-export")
        self.assertEqual((r.json()["status"], r.json()["message"]), self.FAILED)
        self.assertEqual(self.client.get("/hr/employees/e-admin/mailbox-export").json(), None)   # none at all

    def test_one_still_moving_and_one_that_finished_are_left_alone(self):
        self._job("job-run", status="running", updated=_ago(29))
        self._job("job-done", status="done", updated=_ago(600))
        for jid, status in (("job-run", "running"), ("job-done", "done")):
            self.assertEqual(self.client.get(f"/hr/mailbox-exports/{jid}").json()["status"], status)
        self.assertEqual(self.flags, [])

    def test_a_pass_over_every_live_job(self):
        self._job("job-old", status="running", updated=_ago(90))
        self._job("job-old2", eid="e-admin", status="pending", updated=_ago(31))
        self._job("job-new", status="running", updated=_ago(1))
        db = self._db()
        try:
            self.assertEqual(hr.fail_stale_mailbox_exports(db), 2)
            self.assertEqual(hr.fail_stale_mailbox_exports(db), 0)
        finally:
            db.close()
        self.assertEqual(self._jobs(), {"job-old": self.FAILED, "job-new": ("running", "")})
        self.assertEqual(self._jobs("e-admin"), {"job-old2": self.FAILED})


# 3 ── a double press ─────────────────────────────────────────────────────────
class ADoublePress(Base):
    def _start(self, eid="e-leaver", **kw):
        return self.client.post(f"/hr/employees/{eid}/mailbox-export", **kw)

    def test_a_second_press_gets_the_export_already_on_its_way(self):
        first = self._start()
        self.assertEqual(first.status_code, 200, first.text)
        second = self._start()
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(second.json()["id"], first.json()["id"])
        self.assertEqual(len(self._jobs()), 1)
        self.assertEqual(len([a for a in self._audits() if a[1] == "Started a mailbox export"]), 1)

    def test_one_that_died_never_blocks_a_new_start(self):
        self._job("job-dead", status="running", updated=_ago(40))
        r = self._start()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotEqual(r.json()["id"], "job-dead")
        jobs = self._jobs()
        self.assertEqual(jobs.pop("job-dead"), AnExportThatDied.FAILED)
        self.assertEqual(list(jobs.values()), [("pending", "")])

    def test_a_finished_export_does_not_stop_the_next(self):
        self._job("job-done")
        self.assertNotEqual(self._start().json()["id"], "job-done")
        self.assertEqual(len(self._jobs()), 2)


# 4 ── who may start and download ─────────────────────────────────────────────
class WhoOpensAMailbox(Base):
    def setUp(self):
        super().setUp()
        self._job("job-leaver")
        self._job("job-admin", eid="e-admin")
        self.patch(hr.httpx, "post", lambda *a, **k: _Resp(data={"signedURL": "/object/sign/hr-docs/x.zip?token=t"}))

    def _url(self, jid="job-leaver", **kw):
        return self.client.get(f"/hr/mailbox-exports/{jid}/url", **kw)

    def test_a_viewer_reads_how_it_is_going_but_never_downloads(self):
        self.as_(VIEWER)
        self.assertEqual(self.client.get("/hr/mailbox-exports/job-leaver").status_code, 200)
        self.assertEqual(self.client.get("/hr/employees/e-leaver/mailbox-export").status_code, 200)
        self.assertEqual(self._url().status_code, 403)
        self.assertEqual(self._audits(), [])

    def test_an_editor_downloads_staff_but_never_an_administrators(self):
        self.as_(EDITOR)
        r = self._url()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["url"].endswith("/object/sign/hr-docs/x.zip?token=t"))
        self.assertEqual(self._audits(), [(EDITOR, "Downloaded a mailbox export", "e-leaver")])
        r = self._url("job-admin")
        self.assertEqual((r.status_code, r.json()["detail"]), (403, ABOVE))
        self.assertEqual(len(self._audits()), 1)
        self.as_(SUPER)                                                     # a Super Administrator opens either
        self.assertEqual(self._url("job-admin").status_code, 200)

    def test_never_through_act_as(self):
        for r in (self._url(headers=self.acting), self.client.post("/hr/employees/e-leaver/mailbox-export", headers=self.acting),
                  self.client.post("/hr/employees/e-leaver/status", headers=self.acting,
                                   json={"status": "inactive", "offboarding": {"exportRequested": True}})):
            self.assertEqual((r.status_code, r.json()["detail"]), (403, ACTING))
        self.assertEqual(len(self._jobs()), 1)                              # none was started
        self.assertEqual(self._audits(), [])

    def test_a_signing_failure_answers_424_with_its_words(self):
        self.patch(hr.httpx, "post", lambda *a, **k: _Resp(500, text="bucket gone"))
        r = self._url()
        self.assertEqual((r.status_code, r.json()["detail"]), (424, "Could not sign URL: bucket gone"))

    def test_the_file_of_someone_removed_from_nexus_is_a_super_administrators(self):
        self.assertEqual(self.client.delete("/hr/employees/e-leaver").status_code, 200)
        self.assertEqual(self._url().status_code, 200)
        self.patch(auth, "hr_scope", lambda user, db: None)                 # even an editor nothing walls in
        self.patch(hr, "hr_scope", lambda user, db: None)
        self.as_(EDITOR)
        self.assertEqual(self._url().status_code, 404)


class OnlyProductionReadsAMailbox(Base):
    writes = False

    def test_the_export_button_starts_nothing_from_this_site(self):
        r = self.client.post("/hr/employees/e-leaver/mailbox-export")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(r.json()["detail"], "A mailbox is exported from the production site only - "
                                             "this site does not read real mailboxes.")
        self.assertEqual(self._jobs(), {})
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
