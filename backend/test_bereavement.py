"""California protected leave: Bereavement and Reproductive Loss (Neil,
12/03/2026) - bereavement.py and its wiring in routers/timeclock.py,
timeoff_recommend.py and approvals_inbox.py.

Pins: California employees only; filed even with self-service requests off;
always confidential; a protected request is acknowledged - a manager can
never decline it, Second Approval By HR is skipped, a manager cannot cancel
it once acknowledged; a request the law does not cover is decided as usual
but only HR declines it, with a note; 30 days employed, a covered relative,
3 months from the loss, 5 days per loss, 20 days of Reproductive Loss in 12
months; HR may ask for proof of a death within 30 days (never of a
reproductive loss) and records only what it saw; the Vacation or Sick hours
the person chose are what the request draws.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_bereavement.py -q
"""
import os
import tempfile
import unittest
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import bereavement as bv  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

EMP = "bv.emp@greensglobal.com"      # California employee, reports to MGR, company CO
NEW = "bv.new@greensglobal.com"      # California employee who started 10 days before the leave
TX = "bv.tx@greensglobal.com"        # Texas employee, reports to MGR
MGR = "bv.mgr@greensglobal.com"      # manager (level 3)
HRC = "bv.hrc@greensglobal.com"      # CO's HR contact
ADM = "bv.adm@greensglobal.com"      # owner
OTHER = "bv.other@greensglobal.com"  # a teammate
CO = "co-bv"

# Fixed days in the past (the clock is 12/2026 or later): a Monday loss and
# Tuesday - Thursday off = 3 days.
LOSS = "2026-11-02"
D0, D1 = "2026-11-03", "2026-11-05"


class BereavementTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        db = database.SessionLocal()
        for m in (models.TimeOffRequest, models.NexusNotification, models.NexusSetting, models.NexusRole,
                  models.HrEntity):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="BV Co", hr_contact_email=HRC))
        for em, mgr, state, start in ((EMP, MGR, "CA", "2024-01-01"), (NEW, MGR, "CA", "2026-10-24"),
                                      (TX, MGR, "TX", "2024-01-01"), (MGR, ADM, "CA", "2024-01-01"),
                                      (HRC, ADM, "CA", "2024-01-01"), (ADM, "", "CA", "2024-01-01"),
                                      (OTHER, MGR, "CA", "2024-01-01")):
            db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1].split("@")[0].title(),
                                        last_name="Test", work_email=em, manager_email=mgr, company=CO,
                                        status="active", deleted_at="", start_date=start, state=state,
                                        employment_type="full_time", country="US"))
        db.add(models.NexusRole(email=MGR, role="manager"))
        db.add(models.NexusRole(email=ADM, role="owner"))
        db.commit()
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

    # ── helpers ──
    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _file(self, who=EMP, type_="Bereavement", rel="parent", loss=LOSS, d0=D0, d1=D1, pay="", ok=True, **extra):
        self._as(who)
        r = self.client.post("/timeclock/timeoff", json={
            "type": type_, "start_date": d0, "end_date": d1, "note": "My father's funeral",
            "relationship": rel, "loss_date": loss, "pay_with": pay, **extra})
        if ok:
            self.assertEqual(r.status_code, 200, r.text)
            return r.json()
        return r

    def _decide(self, who, rid, status="approved", note=""):
        self._as(who)
        return self.client.patch(f"/timeclock/timeoff/{rid}", json={"status": status, "note": note})

    def _row(self, rid):
        db = database.SessionLocal()
        try:
            return db.get(models.TimeOffRequest, rid)
        finally:
            db.close()

    def _set(self, key, value):
        import json
        db = database.SessionLocal()
        db.merge(models.NexusSetting(key=key, value=json.dumps(value)))
        db.commit()
        db.close()

    # ── who has it ──
    def test_form_offers_it_to_california_employees_only(self):
        self._as(EMP)
        body = self.client.get("/timeclock/timeoff/types").json()
        self.assertEqual([k["key"] for k in body["protectedKinds"]], ["Bereavement", "Reproductive Loss"])
        self.assertIn("parent_in_law", [r["key"] for r in body["relationships"]])
        self._as(TX)
        body = self.client.get("/timeclock/timeoff/types").json()
        self.assertEqual(body["protectedKinds"], [])

    def test_texas_employee_gets_no_protected_leave(self):
        r = self._file(who=TX, ok=False)
        self.assertEqual(r.status_code, 400)       # not one of their reasons

    # ── a protected request ──
    def test_protected_request_is_confidential_and_acknowledged(self):
        t = self._file()
        self.assertEqual(t["type"], "Bereavement")
        self.assertTrue(t["confidential"])
        self.assertTrue(t["protected"])
        self.assertEqual(t["relationshipLabel"], "Parent")
        self.assertEqual(t["lossDate"], LOSS)
        r = self._decide(MGR, t["id"], "rejected", note="We are short staffed")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("can't be declined", r.json()["detail"])
        r = self._decide(MGR, t["id"], "approved")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(t["id"]).status, "approved")

    def test_manager_bell_says_acknowledge_never_the_relative(self):
        t = self._file()
        db = database.SessionLocal()
        try:
            bells = [n for n in db.query(models.NexusNotification).filter(
                models.NexusNotification.recipient == MGR).all() if n.ref_id == t["id"]]
        finally:
            db.close()
        self.assertTrue(bells)
        self.assertIn("can't be declined", bells[0].body)
        self.assertNotIn("Parent", bells[0].body)
        self.assertNotIn("funeral", bells[0].body)

    def test_filed_even_with_self_service_requests_off(self):
        self._set("shift_requests_config", {"timeOffRequests": False})
        self._as(EMP)
        self.assertFalse(self.client.get("/timeclock/timeoff/types").json()["requestsOn"])
        r = self.client.post("/timeclock/timeoff", json={"type": "personal", "start_date": D0, "end_date": D0})
        self.assertEqual(r.status_code, 403)
        self._file()

    def test_second_approval_by_hr_is_skipped(self):
        self._as(ADM)
        r = self.client.put(f"/timeclock/timeoff/approval-settings?company={CO}", json={"secondHr": True})
        self.assertEqual(r.status_code, 200, r.text)
        t = self._file()
        self.assertEqual(self._decide(MGR, t["id"]).status_code, 200)
        row = self._row(t["id"])
        self.assertEqual((row.status, row.approval_stage), ("approved", ""))

    def test_manager_cannot_cancel_acknowledged_leave(self):
        today = date.today()
        t = self._file(loss=today.isoformat(), d0=(today + timedelta(days=1)).isoformat(),
                       d1=(today + timedelta(days=2)).isoformat())
        self.assertEqual(self._decide(MGR, t["id"]).status_code, 200)
        self._as(MGR)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/manager-cancel", json={"reason": "Need you"})
        self.assertEqual(r.status_code, 403, r.text)

    def test_teammate_never_sees_the_relative(self):
        t = self._file()
        self._decide(MGR, t["id"])
        self._as(OTHER)
        db = database.SessionLocal()
        try:
            from routers.timeclock import _TimeoffPrivacy, _ser_timeoff
            out = _ser_timeoff(db.get(models.TimeOffRequest, t["id"]), priv=_TimeoffPrivacy(db, OTHER))
        finally:
            db.close()
        self.assertEqual(out["relationship"], "")
        self.assertEqual(out["lossDate"], "")
        self.assertEqual(out["note"], "")

    def test_approvals_row_offers_acknowledge_only(self):
        t = self._file()
        import approvals_inbox
        from routers.timeclock import _TimeoffPrivacy, _ser_timeoff
        db = database.SessionLocal()
        try:
            priv = _TimeoffPrivacy(db, MGR, {"email": MGR, "level": 3})
            ser = _ser_timeoff(db.get(models.TimeOffRequest, t["id"]), priv=priv)
        finally:
            db.close()
        self.assertFalse(ser["canRefuse"])
        rows = [approvals_inbox._time_off_row("time_off", ser)]
        labels = [a["label"] for a in rows[0]["actions"]]
        self.assertEqual(labels, ["Acknowledge"])
        self.assertEqual(rows[0]["hint"]["text"], "Protected Leave")

    # ── not protected ──
    def test_relative_the_law_does_not_name(self):
        t = self._file(rel="other")
        self.assertFalse(t["protected"])
        self.assertTrue(any("The law names" in w for w in t["protectedWhy"]))
        r = self._decide(MGR, t["id"], "rejected", note="No")
        self.assertEqual(r.status_code, 403)          # only HR declines
        self._as(HRC)                                 # HR's door: the HR contact need not be a manager
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/hr-decision", json={"status": "rejected", "note": ""})
        self.assertEqual(r.status_code, 400, r.text)  # HR says why
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/hr-decision",
                             json={"status": "rejected", "note": "A cousin - please use Personal."})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(t["id"]).status, "rejected")

    def test_hr_may_correct_a_protected_request_with_a_note(self):
        t = self._file()
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/hr-decision",
                             json={"status": "rejected", "note": "Filed twice - the other request stands."})
        self.assertEqual(r.status_code, 200, r.text)

    def test_ordinary_requests_keep_the_hr_route_closed(self):
        self._as(EMP)
        r = self.client.post("/timeclock/timeoff", json={"type": "personal", "start_date": D0, "end_date": D0})
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{r.json()['id']}/hr-decision", json={"status": "rejected", "note": "x"})
        self.assertEqual(r.status_code, 409)

    def test_not_protected_can_still_be_approved(self):
        t = self._file(rel="other")
        self.assertEqual(self._decide(MGR, t["id"]).status_code, 200)

    def test_under_thirty_days_employed(self):
        t = self._file(who=NEW)
        self.assertFalse(t["protected"])
        self.assertTrue(any("30 days" in w for w in t["protectedWhy"]))

    def test_after_three_months(self):
        t = self._file(loss="2026-08-03", d0="2026-11-03", d1="2026-11-04")
        self.assertFalse(t["protected"])
        self.assertTrue(any("three months" in w for w in t["protectedWhy"]))

    def test_five_days_per_loss(self):
        a = self._file()                                            # 3 days
        self.assertTrue(a["protected"])
        b = self._file(d0="2026-11-09", d1="2026-11-10")            # 2 more = 5
        self.assertTrue(b["protected"])
        c = self._file(d0="2026-11-11", d1="2026-11-11")            # a sixth
        self.assertFalse(c["protected"])
        self.assertTrue(any("6 of 5" in w for w in c["protectedWhy"]))
        # Another loss starts its own five.
        d = self._file(rel="grandparent", loss="2026-11-10", d0="2026-11-12", d1="2026-11-12")
        self.assertTrue(d["protected"])

    # ── form mistakes ──
    def test_form_mistakes_are_400(self):
        for kw in ({"loss": ""}, {"loss": "2099-01-01"}, {"rel": ""}, {"pay": "bonus"},
                   {"loss": "2026-11-04"}):          # leave starts before the loss
            r = self._file(ok=False, **kw)
            self.assertEqual(r.status_code, 400, (kw, r.text))

    # ── Reproductive Loss ──
    def test_reproductive_loss_needs_no_relative_and_caps_at_twenty(self):
        t = self._file(type_="Reproductive Loss", rel="")
        self.assertTrue(t["protected"])
        self.assertEqual(t["relationship"], "")
        db = database.SessionLocal()
        try:
            # Four earlier events this year, five days each = 20.
            for i, (s, e) in enumerate((("2026-06-01", "2026-06-05"), ("2026-07-06", "2026-07-10"),
                                        ("2026-08-03", "2026-08-07"), ("2026-09-07", "2026-09-11"))):
                db.add(models.TimeOffRequest(id=f"rl-{i}", employee_email=EMP, type="Reproductive Loss",
                                             leave_kind=bv.REPRODUCTIVE_LOSS, loss_date=s, start_date=s,
                                             end_date=e, status="approved", protected=1))
            db.commit()
        finally:
            db.close()
        t2 = self._file(type_="Reproductive Loss", rel="", loss="2026-11-16", d0="2026-11-17", d1="2026-11-17")
        self.assertFalse(t2["protected"])
        self.assertTrue(any("of 20 days" in w for w in t2["protectedWhy"]))

    def test_no_proof_for_reproductive_loss(self):
        t = self._file(type_="Reproductive Loss", rel="")
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/proof-request")
        self.assertEqual(r.status_code, 400)

    # ── proof ──
    def test_hr_may_ask_for_proof_once_and_record_what_it_saw(self):
        today = date.today()
        t = self._file(loss=(today - timedelta(days=3)).isoformat(), d0=(today - timedelta(days=2)).isoformat(),
                       d1=(today - timedelta(days=1)).isoformat())
        self._as(MGR)
        self.assertEqual(self.client.post(f"/timeclock/timeoff/{t['id']}/proof-request").status_code, 403)
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/proof-request")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["proof"]["askedAt"])
        self.assertTrue(r.json()["canMarkProof"])
        self.assertEqual(self.client.post(f"/timeclock/timeoff/{t['id']}/proof-request").status_code, 409)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/proof-seen", json={"kind": "A selfie"})
        self.assertEqual(r.status_code, 400)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/proof-seen", json={"kind": "Published Obituary"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["proof"]["kind"], "Published Obituary")
        db = database.SessionLocal()
        try:
            bell = (db.query(models.NexusNotification)
                    .filter(models.NexusNotification.recipient == EMP,
                            models.NexusNotification.title == "Proof for Your Bereavement Leave").first())
        finally:
            db.close()
        self.assertIsNotNone(bell)
        self.assertIn("Nexus doesn't keep the document", bell.body)

    def test_proof_window_is_thirty_days_from_the_first_day_off(self):
        t = self._file(loss="2026-10-01", d0="2026-10-02", d1="2026-10-02")    # over 30 days ago
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{t['id']}/proof-request")
        self.assertEqual(r.status_code, 409, r.text)

    # ── pay ──
    def test_pay_with_is_the_employees_choice(self):
        t = self._file(pay="vacation")
        self.assertEqual(t["payWith"], "vacation")
        row = self._row(t["id"])
        self.assertEqual(bv.draw_type(row), "vacation")
        row.pay_with = ""
        self.assertEqual(bv.draw_type(row), "Bereavement")      # unpaid: no US bucket by that name

    # ── the arithmetic ──
    def test_a_serious_health_condition_is_decided_by_either_and_hr_hears_a_decline(self):
        """Neil, 12/29/2026: the manager and HR may both decline it, and HR gets
        a very clear notice when a manager did. It is the employee's own mark."""
        t = self._file(type_="personal", family_medical=True)
        self.assertEqual((t["leaveKind"], t["confidential"], t["type"]), ("family_medical", True, "personal"))
        import approvals_inbox
        from routers.timeclock import _TimeoffPrivacy, _ser_timeoff
        db = database.SessionLocal()
        for who, may in ((MGR, True), (HRC, True)):
            ser = _ser_timeoff(db.get(models.TimeOffRequest, t["id"]), priv=_TimeoffPrivacy(db, who, {"email": who, "level": 3}))
            keys = [a["key"] for a in approvals_inbox._time_off_row("time_off", ser)["actions"]]
            self.assertEqual(("approve" in keys, "reject" in keys), (True, may), who)
        db.close()
        r = self._decide(MGR, t["id"], "rejected", "too busy")
        self.assertEqual(r.status_code, 200, r.text)
        db = database.SessionLocal()
        told = [(n.recipient, n.priority) for n in db.query(models.NexusNotification).all() if "Manager Declined" in n.title]
        db.close()
        self.assertEqual(told, [(HRC, 1)])
        ok = self._file(type_="personal", d0="2026-11-12", d1="2026-11-12", family_medical=True)
        self.assertEqual(self._decide(MGR, ok["id"], "rejected").status_code, 400)      # says why, always
        self.assertEqual(self.client.post(f"/timeclock/timeoff/{ok['id']}/hr-decision",
                                          json={"status": "rejected", "note": "x"}).status_code, 403)   # never around the notice
        self.assertEqual(self._decide(MGR, ok["id"]).status_code, 200)
        again = self._file(type_="personal", d0="2026-11-10", d1="2026-11-10", family_medical=True)
        self._as(HRC)
        r = self.client.post(f"/timeclock/timeoff/{again['id']}/hr-decision", json={"status": "rejected", "note": "Not covered"})
        self.assertEqual(r.status_code, 200, r.text)
        # The bell never says it is medical, and a teammate sees nothing of it.
        db = database.SessionLocal()
        rows = db.query(models.NexusNotification).all()
        bells = [n.body or "" for n in rows if n.recipient != HRC]
        self.assertEqual(sum("Manager Declined" in n.title for n in rows), 1)      # HR's own decline rings nothing more
        db.close()
        self.assertFalse([b for b in bells if "health" in b.lower() or "medical" in b.lower()])
        self._as(OTHER)
        self.assertNotIn("family_medical", self.client.get("/timeclock/timeoff/calendar?month=2026-11").text)

    def test_taking_back_approved_medical_time_tells_hr_too(self):
        d = (date.today() + timedelta(days=20)).isoformat()
        t = self._file(type_="personal", d0=d, d1=d, family_medical=True)
        self.assertEqual(self._decide(MGR, t["id"]).status_code, 200)
        url = f"/timeclock/timeoff/{t['id']}/manager-cancel"
        self.assertEqual(self.client.post(url, json={}).status_code, 400)
        r = self.client.post(url, json={"reason": "Short staffed"})
        self.assertEqual(r.status_code, 200, r.text)
        db = database.SessionLocal()
        told = [(n.recipient, n.priority) for n in db.query(models.NexusNotification).all() if "Medical Leave" in n.title]
        # Someone who may not read it is given no sign that a mark is there.
        from routers.timeclock import _TimeoffPrivacy, _ser_timeoff
        ser = _ser_timeoff(db.get(models.TimeOffRequest, t["id"]), priv=_TimeoffPrivacy(db, OTHER, {"email": OTHER, "level": 3}))
        bells = [n.body or "" for n in db.query(models.NexusNotification).all() if "Medical Leave" not in n.title]
        db.close()
        self.assertEqual(told, [(HRC, 1)])
        self.assertFalse({"leaveKind", "canRefuse", "canAskProof", "canMarkProof", "viewerIsHr"} & set(ser), ser)
        self.assertFalse([b for b in bells if "protected" in b.lower()])

    def test_the_mark_is_for_california_employees(self):
        self.assertNotIn("leaveKind", self._file(who=TX, type_="personal", family_medical=True))

    def test_add_months_and_day_count(self):
        self.assertEqual(bv.add_months(date(2026, 11, 30), 3), date(2027, 2, 28))
        self.assertEqual(bv.add_months(date(2026, 10, 15), 3), date(2027, 1, 15))
        self.assertEqual(bv.request_days("2026-11-06", "2026-11-09"), 2.0)     # Fri - Mon
        self.assertEqual(bv.request_days("2026-11-07", "2026-11-08"), 2.0)     # a weekend only
        self.assertEqual(bv.request_days("2026-11-03", "2026-11-03", "09:00", "13:00"), 0.5)
        self.assertEqual(bv.kind_of("bereavement"), bv.BEREAVEMENT)
        self.assertEqual(bv.kind_of("Reproductive  Loss"), bv.REPRODUCTIVE_LOSS)
        self.assertEqual(bv.kind_of("Funeral"), "")


if __name__ == "__main__":
    unittest.main()
