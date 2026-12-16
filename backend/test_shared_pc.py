"""Shared-PC agent capture: the pairing handshake + binding lifecycle (Aug 26).

A shared computer is one enrolled AgentDevice. Whoever clocks in on it binds
themselves to the PC via the localhost pairing handshake (nonce -> agent claims
with its device token -> clock-in sets active_email). The agent then captures
THAT person; a second person is blocked until the first clocks out; clock-out
frees the PC; coverage (_agent_active_for) and the admin pairing-status view
follow the bound user, never the enroll owner.

    python -m unittest test_shared_pc
"""
import os
import unittest
from unittest import mock
from datetime import datetime, timezone

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models
from routers.timeclock import _agent_active_for, _hash_token

models.Base.metadata.create_all(bind=database.engine)

OWNER = "sharedpc.owner@greensglobal.com"     # enroll-time owner of the PC
A = "sharedpc.alice@greensglobal.com"
B = "sharedpc.bob@greensglobal.com"
ADMIN = "sharedpc.admin@greensglobal.com"
DEV_ID = "dev-sharedpc"
DEV_TOKEN = "raw-shared-pc-token-123"
DEV2_ID = "dev-sharedpc-2"                    # a second store PC
DEV2_TOKEN = "raw-shared-pc-token-456"
WINDOWS_UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0"}
GROUP = "grp-sharedpc"


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


class SharedPcTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            for em, fn in ((OWNER, "Olive"), (A, "Alice"), (B, "Bob"), (ADMIN, "Admin")):
                db.add(models.NexusEmployee(id=f"emp-{em}", first_name=fn, last_name="SharedPc",
                                            work_email=em, status="active", deleted_at=""))
            # the shared PC: one enrolled device, owned by OWNER, agent online now
            db.add(models.AgentDevice(id=DEV_ID, employee_email=OWNER, token_hash=_hash_token(DEV_TOKEN),
                                      device_name="FRONT-DESK-01", revoked=0, last_seen_at=_now(),
                                      active_email="", active_session_id="", created_at=_now()))
            # admin can read the devices view
            db.add(models.NexusGroup(id=GROUP, name="SharedPc Admin", allowed_modules="employee-tracking:full"))
            db.add(models.NexusGroupMember(group_id=GROUP, email=ADMIN))
            # Front-desk staff are message-exempt: these tests are about the
            # shared PC, not the Beginning/End-of-day gate (server-side, Oct 16).
            db.add(models.NexusGroup(id=GROUP + "-field", name="Front Desk", allowed_modules="", bod_exempt=1))
            for em in (OWNER, A, B):
                db.add(models.NexusGroupMember(group_id=GROUP + "-field", email=em))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

    def tearDown(self):
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            (db.query(models.NexusEmployee).execution_options(include_deleted=True)
               .filter(models.NexusEmployee.work_email.like("sharedpc.%")).delete(synchronize_session=False))
            db.query(models.AgentDevice).filter(models.AgentDevice.id.in_([DEV_ID, DEV2_ID])).delete(synchronize_session=False)
            db.query(models.AgentPairing).filter(models.AgentPairing.employee_email.like("sharedpc.%")).delete(synchronize_session=False)
            db.query(models.TimePunch).filter(models.TimePunch.employee_email.like("sharedpc.%")).delete(synchronize_session=False)
            db.query(models.TimeScreenshot).filter(models.TimeScreenshot.employee_email.like("sharedpc.%")).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_([GROUP, GROUP + "-field"])).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_([GROUP, GROUP + "-field"])).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _device(self):
        db = database.SessionLocal()
        try:
            return db.query(models.AgentDevice).filter(models.AgentDevice.id == DEV_ID).first()
        finally:
            db.close()

    def _pair_and_clock_in(self, email):
        """Full handshake: mint a nonce as `email`, have the local agent claim it
        with its device token, then clock in with the nonce (binds active_email)."""
        self._as(email)
        nonce = self.client.post("/timeclock/agent/pair-challenge").json()["nonce"]
        r = self.client.post("/timeclock/agent/pair", json={"nonce": nonce},
                             headers={"X-Agent-Token": DEV_TOKEN})
        self.assertEqual(r.status_code, 200, r.text)
        return self.client.post("/timeclock/punch", json={"kind": "in", "pair_nonce": nonce})

    def _auto_out_count(self, email):
        db = database.SessionLocal()
        try:
            return (db.query(models.TimePunch)
                    .filter(models.TimePunch.employee_email == email,
                            models.TimePunch.kind == "out", models.TimePunch.source == "auto_eod")
                    .count())
        finally:
            db.close()

    def test_clean_handoff_via_clockout(self):
        # Alice pairs + clocks in -> bound to her, not the enroll owner.
        self.assertEqual(self._pair_and_clock_in(A).status_code, 200)
        self.assertEqual(self._device().active_email, A)
        self.assertTrue(_agent_active_for(database.SessionLocal(), A))
        self.assertFalse(_agent_active_for(database.SessionLocal(), OWNER))
        # Alice clocks out -> the PC is freed; Bob then binds it cleanly.
        self._as(A)
        self.assertEqual(self.client.post("/timeclock/punch", json={"kind": "out"}).status_code, 200)
        self.assertEqual(self._device().active_email, "")
        self.assertEqual(self._pair_and_clock_in(B).status_code, 200)
        self.assertEqual(self._device().active_email, B)

    def test_takeover_when_previous_forgot_to_clock_out(self):
        # Alice clocks in on the shared PC, then walks away / logs out WITHOUT
        # clocking out (still bound, still on an open shift).
        self.assertEqual(self._pair_and_clock_in(A).status_code, 200)
        self.assertEqual(self._device().active_email, A)
        self.assertEqual(self._auto_out_count(A), 0)

        # Bob sits down and clocks in on the SAME PC. He is NOT blocked - he takes
        # the PC over, and Alice's forgotten shift is closed with a pay-safe
        # flagged auto clock-out.
        r = self._pair_and_clock_in(B)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._device().active_email, B)          # Bob now bound
        self.assertEqual(self._auto_out_count(A), 1)              # Alice auto-clocked-out
        self.assertTrue(_agent_active_for(database.SessionLocal(), B))
        self.assertFalse(_agent_active_for(database.SessionLocal(), A))

    def test_pairing_status_bound_vs_owner_fallback(self):
        # Alice bound -> the admin devices view shows this PC as "bound" to Alice.
        self._pair_and_clock_in(A)
        self._as(ADMIN)
        dev = next(d for d in self.client.get("/timeclock/agent/devices").json()["devices"] if d["id"] == DEV_ID)
        self.assertEqual(dev["pairingStatus"], "bound")
        self.assertEqual(dev["activeEmail"], A)

        # Alice clocks out; the OWNER clocks in WITHOUT pairing (no local agent
        # reachable) -> the agent falls back to capturing the owner, and the view
        # flags it as owner_fallback so an admin can see pairing isn't binding.
        self._as(A)
        self.client.post("/timeclock/punch", json={"kind": "out"})
        self._as(OWNER)
        self.assertEqual(self.client.post("/timeclock/punch", json={"kind": "in"}).status_code, 200)
        self.assertEqual(self._device().active_email, "")   # never bound
        self._as(ADMIN)
        dev = next(d for d in self.client.get("/timeclock/agent/devices").json()["devices"] if d["id"] == DEV_ID)
        self.assertEqual(dev["pairingStatus"], "owner_fallback")

    # ── Shared computers: Used By (12/11/2026) ──────────────────────────────

    def _add_second_pc(self, owner=""):
        db = database.SessionLocal()
        try:
            db.add(models.AgentDevice(id=DEV2_ID, employee_email=owner, token_hash=_hash_token(DEV2_TOKEN),
                                      device_name="FRONT-DESK-02", revoked=0, last_seen_at=_now(),
                                      active_email="", active_session_id="", created_at=_now()))
            db.commit()
        finally:
            db.close()

    def _punch(self, email, kind, token=None):
        """A punch as `email`; with `token`, paired with that PC's agent first."""
        self._as(email)
        body = {"kind": kind}
        if token:
            nonce = self.client.post("/timeclock/agent/pair-challenge").json()["nonce"]
            r = self.client.post("/timeclock/agent/pair", json={"nonce": nonce},
                                 headers={"X-Agent-Token": token})
            self.assertEqual(r.status_code, 200, r.text)
            body["pair_nonce"] = nonce
        r = self.client.post("/timeclock/punch", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["punch"]

    def _back_dated(self, email, minutes):
        """Move every punch of `email` `minutes` earlier, so the next punch is not
        caught by the 60-second double-tap guard and keeps its order."""
        from datetime import timedelta
        db = database.SessionLocal()
        try:
            for p in db.query(models.TimePunch).filter(models.TimePunch.employee_email == email).all():
                t = datetime.fromisoformat(p.at[:19]) - timedelta(minutes=minutes)
                p.at = t.strftime("%Y-%m-%dT%H:%M:%S")
            db.commit()
        finally:
            db.close()

    def _used_by(self, device_id=DEV_ID):
        self._as(ADMIN)
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        r = self.client.get(f"/timeclock/agent/devices/{device_id}/usage", params={"date": day})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["sessions"]

    def test_used_by_a_break_back_at_the_same_pc_is_one_session(self):
        self._punch(A, "in", DEV_TOKEN)
        self._back_dated(A, 30)
        self._punch(A, "break_start")
        self._back_dated(A, 10)
        self._punch(A, "break_end", DEV_TOKEN)          # back at the same PC
        self.assertEqual(self._device().active_email, A)
        self._back_dated(A, 10)
        self._punch(A, "out")
        rows = self._used_by()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]["email"], A)
        self.assertTrue(rows[0]["end"])
        self.assertFalse(rows[0]["autoClosed"])
        self.assertGreaterEqual(rows[0]["minutes"], 49)

    def test_used_by_a_break_ending_at_another_pc_moves_the_person(self):
        self._add_second_pc()
        self._punch(A, "in", DEV_TOKEN)
        self._back_dated(A, 30)
        self._punch(A, "break_start")
        self._back_dated(A, 10)
        self._punch(A, "break_end", DEV2_TOKEN)         # came back at the other PC
        self.assertEqual(self._device().active_email, "")
        db = database.SessionLocal()
        try:
            dev2 = db.query(models.AgentDevice).filter(models.AgentDevice.id == DEV2_ID).first()
            first_in = (db.query(models.TimePunch).filter(models.TimePunch.employee_email == A,
                                                          models.TimePunch.kind == "in").first())
            self.assertEqual(dev2.active_email, A)
            self.assertEqual(dev2.active_session_id, first_in.id)   # still the same clock session
            self.assertEqual(first_in.device_id, DEV_ID)
        finally:
            db.close()
        first = self._used_by(DEV_ID)
        self.assertEqual([r["email"] for r in first], [A])
        self.assertLess(first[0]["end"], _now())           # ended at the break
        second = self._used_by(DEV2_ID)
        self.assertEqual([(r["email"], r["end"]) for r in second], [(A, "")])   # still on it

    def test_used_by_lists_each_person_and_a_takeover(self):
        self._punch(A, "in", DEV_TOKEN)
        self._back_dated(A, 60)
        self._punch(B, "in", DEV_TOKEN)                 # Bob takes the PC over
        rows = self._used_by()
        self.assertEqual([r["email"] for r in rows], [A, B])
        self.assertTrue(rows[0]["autoClosed"])           # Alice closed automatically
        self.assertEqual(rows[1]["end"], "")

    def test_used_by_leaves_out_people_exempt_from_monitoring(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == B).update(
                {"monitoring_exempt": 1}, synchronize_session=False)
            db.commit()
        finally:
            db.close()
        self._punch(B, "in", DEV_TOKEN)
        self.assertEqual(self._used_by(), [])

    def test_shared_flag_and_the_didnt_pair_line(self):
        self._add_second_pc()                            # no owner = shared
        r = self.client.post("/timeclock/agent/checkin", json={}, headers={"X-Agent-Token": DEV2_TOKEN})
        self.assertEqual(r.status_code, 200, r.text)
        self._as(ADMIN)
        devs = {d["id"]: d for d in self.client.get("/timeclock/agent/devices").json()["devices"]}
        self.assertFalse(devs[DEV_ID]["shared"])
        self.assertTrue(devs[DEV2_ID]["shared"])
        self.assertFalse(devs[DEV2_ID]["unpairedNearby"])
        # Bob clocks in from a Windows browser on the same network, unpaired.
        self._as(B)
        r = self.client.post("/timeclock/punch", json={"kind": "in"}, headers=WINDOWS_UA)
        self.assertEqual(r.status_code, 200, r.text)
        self._as(ADMIN)
        devs = {d["id"]: d for d in self.client.get("/timeclock/agent/devices").json()["devices"]}
        self.assertTrue(devs[DEV2_ID]["unpairedNearby"])
        self.assertFalse(devs[DEV_ID]["unpairedNearby"])   # has an owner: not a shared PC

    def test_screenshots_list_shared_computers_by_name_and_who_was_on_them(self):
        self._add_second_pc()                            # no owner = shared
        day = "2026-12-15"
        db = database.SessionLocal()
        try:
            for i, (em, dev) in enumerate(((A, DEV2_ID), (B, DEV2_ID), (A, DEV2_ID), (A, DEV_ID))):
                db.add(models.TimeScreenshot(id=f"shot-sharedpc-{i}", employee_email=em, at=f"{day}T1{i}:00:00",
                                             local_date=day, storage_path=f"p{i}.jpg", device_id=dev))
            db.commit()
        finally:
            db.close()
        self._as(ADMIN)
        r = self.client.get("/timeclock/screenshots", params={"date": day}).json()
        # Only the shared PC is listed, by its computer name; the owned PC is not.
        self.assertEqual([(c["name"], c["people"], c["count"]) for c in r["computers"]
                          if c["id"] in (DEV_ID, DEV2_ID)], [("FRONT-DESK-02", 2, 3)])
        with mock.patch("routers.timeclock._sign_shot_rows", return_value={}):
            shots = self.client.get("/timeclock/screenshots", params={"date": day, "device": DEV2_ID}).json()["shots"]
            self.assertEqual(sorted(s["who"] for s in shots), ["Alice SharedPc", "Alice SharedPc", "Bob SharedPc"])
            self.assertEqual(self.client.get("/timeclock/screenshots",
                                             params={"date": day, "device": DEV_ID}).status_code, 404)

    def test_usage_refuses_a_bad_date(self):
        self._as(ADMIN)
        r = self.client.get(f"/timeclock/agent/devices/{DEV_ID}/usage", params={"date": "12/11/2026"})
        self.assertEqual(r.status_code, 400)


if __name__ == "__main__":
    unittest.main()
