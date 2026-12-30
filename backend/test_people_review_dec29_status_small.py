"""People review (12/29/2026) - the small ones in People, pinned.

- Your own Time Clock exemptions are someone else's to set (Neil,
  12/29/2026) - unless nobody else could; a change to anyone's is audited
  with the old and the new value. Work mode and locations are as before.
- A person added again is let in at the next request: Add Person drops what
  the sign-in check remembered about the address.
- "Synced with Microsoft 365" shows the later of the person's own time and
  the last completed pass, read once per request, only for a linked person
  who has not left.
- The two logo uploads answer 424 with their words, never a 502.
- The two-way sync's push leaves out who the pull named as not a person, and
  Push to Entra refuses an account that is not a person's.
- Work Logs opens on the PERSON's local day, not the UTC day.

Graph and storage are replaced by recorders - nothing leaves the machine.
Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_status_small.py -q
"""
import json
import os
import tempfile
import time
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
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
import item_due  # noqa: E402
import m365_profile_sync  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CO = "co-small"
SUPER, ADMIN, BEN, INDIA, ROOM = f"super{D}", f"admin{D}", f"ben{D}", f"isha.india{D}", f"frontdesk{D}"
PASS_AT, OWN_OLD, OWN_NEW = "2026-12-29T18:00:00+00:00", "2026-12-20T09:00:00+00:00", "2026-12-29T19:30:00+00:00"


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
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.HrEntity, models.NexusSetting, models.M365SyncRun, models.TimeBod, models.HrRemovedIdentity):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO, name="Small Co", country="US", hr_contact_email=SUPER))
        for i, (eid, em, gid, tz) in enumerate((("e-super", SUPER, "", ""), ("e-admin", ADMIN, "", ""),
                                                ("e-ben", BEN, "G-ben", "America/Los_Angeles"),
                                                ("e-india", INDIA, "G-india", "Asia/Kolkata"),
                                                ("e-room", ROOM, "G-room", ""))):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=CO, employee_code=f"GG-{i:03d}", status="active",
                                        identity_type="internal", deleted_at="", m365_id=gid, time_zone=tz))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=ADMIN, role="administrator"))
        db.commit()
        db.close()
        self._clear()
        os.environ["NEXUS_DEV_EMAIL"] = SUPER
        self._patches = []
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(hr, "_entra_writes_enabled", lambda: True)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self._clear()

    def _clear(self):
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        auth._ext_cache.clear()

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


# B3 ── your own Time Clock exemptions ────────────────────────────────────────
class OwnExemptions(Base):
    def _put(self, eid, **body):
        return self.client.put(f"/hr/employees/{eid}/geofence", json=body)

    def _audits(self):
        db = self._db()
        try:
            return [(a.user_email, a.resource_id, json.loads(a.details)) for a in
                    db.query(models.AuditLog).filter_by(action="Changed Time Clock exemptions").all()]
        finally:
            db.close()

    def test_nobody_exempts_themselves(self):
        for field in ("monitoring_exempt", "bod_exempt", "time_tracking_exempt"):
            r = self._put("e-super", **{field: True})
            self.assertEqual(r.status_code, 403, r.text)
            self.assertEqual(r.json()["detail"],
                             "You can't change your own Time Clock exemptions - ask another administrator.")
            self.assertFalse(getattr(self._emp("e-super"), field))
        self.assertEqual(self._audits(), [])
        # Nor takes one off: an exemption someone else gave is theirs to remove.
        self._set("e-super", bod_exempt=1)
        self.assertEqual(self._put("e-super", bod_exempt=False).status_code, 403)

    def test_a_switch_sent_as_it_stands_and_the_work_mode_still_save(self):
        self.assertEqual(self._put("e-super", monitoring_exempt=False).status_code, 200)
        r = self._put("e-super", mode="remote", bod_exempt=False)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["mode"], "remote")
        self.assertEqual(self._audits(), [])                                # nothing about an exemption changed

    def test_the_only_person_who_could_set_it_may(self):
        db = self._db()
        db.query(models.NexusRole).filter_by(email=ADMIN).delete()
        db.commit()
        db.close()
        auth._role_cache.clear()
        r = self._put("e-super", monitoring_exempt=True)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["exemptions"]["monitoring"]["own"])

    def test_someone_elses_is_set_and_audited_old_to_new(self):
        r = self._put("e-ben", monitoring_exempt=True, bod_exempt=False)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._audits(), [(SUPER, "e-ben", {"employee": BEN,
                                                            "changes": {"monitoring_exempt": [False, True]}})])
        self.assertEqual(self._put("e-ben", monitoring_exempt=False, time_tracking_exempt=True).status_code, 200)
        self.assertEqual(self._audits()[1][2]["changes"], {"monitoring_exempt": [True, False],
                                                           "time_tracking_exempt": [False, True]})
        # An Administrator's own record is refused the same way.
        os.environ["NEXUS_DEV_EMAIL"] = ADMIN
        self.assertEqual(self._put("e-admin", time_tracking_exempt=True).status_code, 403)
        self.assertEqual(self._put("e-ben", time_tracking_exempt=False).status_code, 200)


# I(a) ── a person added again gets in at once ────────────────────────────────
class AddedAgain(Base):
    def test_add_person_drops_what_the_sign_in_check_remembered(self):
        back = f"rita.back{D}"
        auth._ext_cache[back] = ({"left": True}, time.time())
        auth._ext_cache[BEN] = ({"left": False}, time.time())
        r = self.client.post("/hr/employees", json={"first_name": "Rita", "work_email": back.upper(), "company": CO})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn(back, auth._ext_cache)
        self.assertIn(BEN, auth._ext_cache)                                 # nobody else's
        self.assertEqual(self.client.post("/hr/employees", json={"first_name": "No Address", "company": CO}).status_code, 200)


# I(b) ── "Synced with Microsoft 365" ─────────────────────────────────────────
class SyncedWithMicrosoft(Base):
    def _pass(self, at=PASS_AT):
        db = self._db()
        db.merge(models.NexusSetting(key=m365_profile_sync.LAST_PASS_KEY, value=at))
        db.commit()
        db.close()

    def _listed(self):
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)
        return {p["id"]: p["m365Sync"] for p in r.json()}

    def test_the_later_of_their_own_time_and_the_last_pass(self):
        self._set("e-ben", m365_sync={"at": OWN_OLD, "error": ""})
        self._set("e-india", m365_sync={"at": OWN_NEW, "error": "Graph 403"})
        self._pass()
        got = self._listed()
        self.assertEqual(got["e-ben"], {"at": PASS_AT, "error": ""})             # the pass looked since
        self.assertEqual(got["e-india"], {"at": OWN_NEW, "error": "Graph 403"})  # their own is later
        self.assertEqual(got["e-room"], {"at": PASS_AT, "error": ""})            # linked, never moved: the pass
        self.assertEqual(got["e-super"].get("at") or "", "")                     # not linked: the pass skips them

    def test_someone_who_left_and_a_time_before_the_first_pass_stay_as_they_were(self):
        self._set("e-ben", m365_sync={"at": OWN_OLD, "error": ""}, status="offboarded")
        self._set("e-india", m365_sync={"at": OWN_OLD, "error": ""})
        self.assertEqual(self._listed()["e-india"], {"at": OWN_OLD, "error": ""})    # no pass yet
        self._pass()
        self.assertEqual(self._listed()["e-ben"], {"at": OWN_OLD, "error": ""})      # the pass leaves leavers out

    def test_one_person_reads_the_pass_once_a_request_and_none_without_a_session(self):
        self._set("e-ben", m365_sync={"at": OWN_OLD, "error": ""})
        self._pass()
        reads = []
        real = m365_profile_sync.last_pass_at
        self.patch(m365_profile_sync, "last_pass_at", lambda db: (reads.append(1), real(db))[1])
        db = self._db()
        try:
            ben = db.query(models.NexusEmployee).filter_by(id="e-ben").one()
            india = db.query(models.NexusEmployee).filter_by(id="e-india").one()
            self.assertEqual(hr._serialize(ben, db=db)["m365Sync"]["at"], PASS_AT)
            self.assertEqual(hr._serialize(india, db=db)["m365Sync"]["at"], PASS_AT)
            self.assertEqual(len(reads), 1)
            self.assertEqual(hr._serialize(ben)["m365Sync"], {"at": OWN_OLD, "error": ""})   # no session: as before
            self.assertEqual(len(reads), 1)
        finally:
            db.close()
        # The saved profile answers with it too.
        r = self.client.patch("/hr/employees/e-ben", json={"notes": "x"})
        self.assertEqual(r.json()["m365Sync"]["at"], PASS_AT)


# I(c) ── the logo uploads ────────────────────────────────────────────────────
class LogoUploads(Base):
    def test_a_storage_refusal_answers_424_with_its_words(self):
        self.patch(hr, "_storage_headers", lambda: {})
        self.patch(hr.httpx, "post", lambda *a, **k: SimpleNamespace(is_success=False, text="bucket full"))
        png = {"file": ("logo.png", b"\x89PNG", "image/png")}
        for path in (f"/hr/entities/{CO}/logo", "/hr/signature-sender-overrides/logo"):
            r = self.client.post(path, files=png)
            self.assertEqual((r.status_code, r.json()["detail"]), (424, "Storage upload failed: bucket full"), path)


# I(d) ── never a profile onto a mailbox ──────────────────────────────────────
class NotAPersonsAccount(Base):
    def setUp(self):
        super().setUp()
        self.pushed = []
        self.patch(hr, "_graph_writeback",
                   lambda token, emp, db=None, left_out=None: (self.pushed.append(emp.id), ["jobTitle"])[1])
        self.patch(hr, "_graph_set_manager", lambda token, emp: None)
        self.patch(hr.time, "sleep", lambda s: None)
        self.patch(m365_profile_sync, "sync_all", lambda: None)
        self.merged = []
        self.patch(m365_profile_sync, "sync_one", lambda db, token, emp, g, writes: (self.merged.append(emp.id), {})[1])

    def test_the_two_way_push_leaves_out_who_the_pull_named(self):
        self.patch(hr, "_pull_from_m365", lambda db, actor: {
            "created": 0, "notPeople": [{"id": "e-room", "name": "Frontdesk T", "workEmail": ROOM, "why": "no name"}]})
        db = self._db()
        db.add(models.M365SyncRun(id="run-1", started_by=SUPER, started_at=datetime.now(timezone.utc).isoformat()))
        db.commit()
        db.close()
        hr._two_way_sync_task("run-1", SUPER)
        self.assertEqual(sorted(self.pushed), ["e-ben", "e-india"])          # never the room
        db = self._db()
        run = db.query(models.M365SyncRun).filter_by(id="run-1").one()
        self.assertEqual((run.phase, run.total, run.pushed_ok), ("done", 2, 2))
        db.close()

    def test_push_to_entra_refuses_a_mailbox_or_a_room(self):
        self.patch(m365_profile_sync, "fetch_user", lambda token, gid: {
            "id": gid, "displayName": "Front Desk", "givenName": None, "surname": None})
        r = self.client.post("/hr/employees/e-room/push-to-entra")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(r.json()["detail"], hr.NOT_A_PERSONS_ACCOUNT)
        self.assertEqual((self.pushed, self.merged), ([], []))               # nothing was sent or merged

    def test_push_to_entra_still_sends_a_persons(self):
        self.patch(m365_profile_sync, "fetch_user", lambda token, gid: {
            "id": gid, "displayName": "Ben T", "givenName": "Ben", "surname": "T"})
        self.assertEqual(self.client.post("/hr/employees/e-ben/push-to-entra").status_code, 200)
        # An answer without the name fields cannot tell, and is a person's.
        self.patch(m365_profile_sync, "fetch_user", lambda token, gid: {"id": gid})
        self.assertEqual(self.client.post("/hr/employees/e-india/push-to-entra").status_code, 200)
        self.assertEqual((self.pushed, self.merged), (["e-ben", "e-india"], ["e-ben", "e-india"]))


# I(e) ── Work Logs opens on their own day ────────────────────────────────────
class WorkLogsOnTheirDay(Base):
    def setUp(self):
        super().setUp()
        # 8:00 PM UTC on 12/29: 1:30 AM on 12/30 in India, noon on 12/29 in California.
        real = item_due.local_today
        self.patch(item_due, "local_today",
                   lambda tz="", now=None: real(tz, datetime(2026, 12, 29, 20, 0, tzinfo=timezone.utc)))
        db = self._db()
        db.add(models.TimeBod(id="b-1", employee_email=INDIA, kind="bod", local_date="2026-12-30",
                              message="Starting the day", created_at="2026-12-29T19:45:00+00:00"))
        db.commit()
        db.close()

    def _range(self, eid, **params):
        r = self.client.get(f"/hr/employees/{eid}/bod", params=params)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["start"], r.json()["end"], [x["id"] for x in r.json()["logs"]]

    def test_the_default_range_ends_on_the_persons_own_today(self):
        self.assertEqual(self._range("e-india"), ("2026-12-24", "2026-12-30", ["b-1"]))   # this morning's post is there
        self.assertEqual(self._range("e-ben")[:2], ("2026-12-23", "2026-12-29"))
        # No zone of their own, no shift, no team zone: Pacific.
        self.assertEqual(self._range("e-admin")[:2], ("2026-12-23", "2026-12-29"))

    def test_a_range_that_is_given_is_used_as_given(self):
        self.assertEqual(self._range("e-india", start="2026-12-01", end="2026-12-05"), ("2026-12-01", "2026-12-05", []))
        self.assertEqual(self._range("e-india", start="2026-12-28")[:2], ("2026-12-28", "2026-12-30"))


if __name__ == "__main__":
    unittest.main()
