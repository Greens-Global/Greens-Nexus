"""People review, 12/29/2026 - the Contact Directory (routers/directory.py).

Pins:
  * a manager, a department head or a backup who is NOT in the roster the
    caller gets (someone who left, a guest, another company behind the wall)
    is neither named nor addressed - and is still not a "No manager on
    record" / "Department without a lead" gap, because one is on record;
  * someone who clocked in before their midnight and is still on the clock
    reads On Shift after it (16 hours); a clock-out from an earlier day does
    not carry over, and neither does a clock-in older than that;
  * the punches are read as ONE row a person, the latest, a few columns -
    with the same answer as before.

    python -m pytest test_people_review_reads_directory.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
ADMIN = "ada.admin" + D
BOSS = "bo.boss" + D
STAFF = "sam.staff" + D
NIGHT = "nia.night" + D
GONE = "gail.gone" + D
GUEST = "guest@partner.example"
FAR = "fay.far" + D          # in the other company
CO, CO2 = "co-dir-review", "co-dir-other"
LA = ZoneInfo("America/Los_Angeles")
TODAY = datetime.now(LA).date().isoformat()
YESTERDAY = (datetime.now(LA).date() - timedelta(days=1)).isoformat()
LA_OFFSET = -int(datetime.now(LA).utcoffset().total_seconds() // 60)


def ago(**kw) -> str:
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusRole, models.HrEntity, models.HrDepartment, models.TimePunch,
                  models.TimeOffRequest, models.HrLeaveRequest, models.HrCompanyHoliday, models.ScheduledShift,
                  models.NexusGroup, models.NexusGroupMember, models.NexusSetting):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO, name="Dir Review Co"))
        db.add(models.HrEntity(id=CO2, name="Dir Other Co"))
        db.add(models.HrDepartment(id="d-acct", company_id=CO, name="Accounting", lead_email=BOSS, backup_email=GUEST))
        db.add(models.HrDepartment(id="d-it", company_id=CO, name="IT", lead_email=GONE))
        db.add(models.HrDepartment(id="d-ops", company_id=CO, name="Operations"))
        people = [
            ("e-admin", ADMIN, "", "IT", "active", "internal", CO),
            ("e-boss", BOSS, GONE, "Accounting", "active", "internal", CO),       # reports to someone who left
            ("e-staff", STAFF, BOSS, "Accounting", "active", "internal", CO),
            ("e-night", NIGHT, GUEST, "Accounting", "active", "internal", CO),    # reports to a guest
            ("e-gone", GONE, "", "Accounting", "offboarded", "internal", CO),
            ("e-guest", GUEST, "", "", "active", "guest", CO),
            ("e-far", FAR, "", "Accounting", "active", "internal", CO2),
        ]
        for eid, em, mgr, dept, status, ident, co in people:
            db.add(models.NexusEmployee(
                id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T", work_email=em,
                manager_email=mgr, department=dept, company=co, status=status, identity_type=ident,
                job_title="Analyst", phone="(760) 555-0100", country="US", state="CA", deleted_at=""))
        db.add(models.NexusRole(email=ADMIN, role="owner", display_name="Ada"))
        db.commit()
        cache.contact_directory.invalidate()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def get(self, who=STAFF):
        os.environ["NEXUS_DEV_EMAIL"] = who
        r = self.client.get("/directory")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def people(self, who=STAFF):
        return {p["email"]: p for p in self.get(who)["people"]}

    def punch(self, pid, email, kind, at, local_date, **kw):
        self.db.add(models.TimePunch(id=pid, employee_email=email, kind=kind, at=at, local_date=local_date,
                                     tz_offset_min=LA_OFFSET, created_at=at, **kw))
        self.db.commit()


class NobodyOutsideTheRoster(Base):
    def test_a_manager_outside_the_roster_is_not_named_or_addressed(self):
        by = self.people(STAFF)
        self.assertEqual((by[STAFF]["managerEmail"], by[STAFF]["managerName"]), (BOSS, "Bo T"))
        for em in (BOSS, NIGHT):            # their managers left, or are a guest
            self.assertEqual((by[em]["managerEmail"], by[em]["managerName"]), ("", ""), em)
            self.assertNotIn("_mgr", by[em])

    def test_a_head_or_backup_outside_the_roster_is_not_addressed(self):
        body = self.get(STAFF)
        depts = {d["name"]: d for d in body["departments"]}
        self.assertEqual((depts["Accounting"]["leadEmail"], depts["Accounting"]["backupEmail"]), (BOSS, ""))
        self.assertEqual(depts["IT"]["leadEmail"], "")
        self.assertNotIn("_noLead", body)
        for hidden in (GONE, GUEST):
            self.assertNotIn(hidden, str(body))

    def test_the_gaps_still_go_by_what_is_on_record(self):
        gaps = self.get(ADMIN)["gaps"]
        self.assertEqual(gaps["manager"], sorted([ADMIN, FAR]))     # Bo and Nia HAVE a manager on record
        self.assertEqual(gaps["departmentLead"], ["Operations"])   # IT has a head on record

    def test_behind_the_wall_the_other_companys_manager_is_blank(self):
        db = self.db
        db.query(models.NexusEmployee).filter(models.NexusEmployee.id == "e-staff").update({"manager_email": FAR})
        db.add(models.NexusSetting(key="company_walls", value="on"))
        db.commit()
        cache.settings_config.invalidate()
        cache.contact_directory.invalidate()
        by = self.people(STAFF)
        self.assertNotIn(FAR, by)
        self.assertEqual((by[STAFF]["managerEmail"], by[STAFF]["managerName"]), ("", ""))
        seen = self.people(ADMIN)                                     # a Super Administrator sees both
        self.assertEqual((seen[STAFF]["managerEmail"], seen[STAFF]["managerName"]), (FAR, "Fay T"))


class StillOnTheClock(Base):
    def state(self, email=NIGHT):
        return self.people(STAFF)[email]["availability"]

    def test_clocked_in_before_midnight_is_still_on_shift(self):
        self.punch("n1", NIGHT, "in", ago(hours=5), YESTERDAY)
        av = self.state()
        self.assertEqual((av["state"], av["label"]), ("in", "On Shift"))
        self.assertTrue(av["detail"].startswith("since "))

    def test_a_break_carries_over_too(self):
        self.punch("n1", NIGHT, "in", ago(hours=5), YESTERDAY)
        self.punch("n2", NIGHT, "break_start", ago(minutes=20), YESTERDAY)
        self.assertEqual(self.state()["state"], "break")
        self.punch("n3", NIGHT, "break_end", ago(minutes=5), YESTERDAY)
        self.assertEqual(self.state()["state"], "in")

    def test_a_clock_in_older_than_sixteen_hours_does_not(self):
        self.punch("n1", NIGHT, "in", ago(hours=17), YESTERDAY)
        self.assertEqual(self.state(), {"state": "out", "label": "Off Shift", "detail": ""})

    def test_a_clock_out_from_an_earlier_day_is_as_before(self):
        self.punch("n1", NIGHT, "in", ago(hours=6), YESTERDAY)
        self.punch("n2", NIGHT, "out", ago(hours=2), YESTERDAY)
        self.assertEqual(self.state(), {"state": "out", "label": "Off Shift", "detail": ""})

    def test_todays_punches_read_as_they_always_did(self):
        self.punch("n1", NIGHT, "in", ago(hours=3), TODAY)
        self.assertEqual(self.state()["state"], "in")
        self.punch("n2", NIGHT, "out", ago(minutes=1), TODAY)
        av = self.state()
        self.assertEqual(av["state"], "out")
        self.assertTrue(av["detail"].startswith("clocked out at "))

    def test_a_holiday_does_not_hide_someone_still_working(self):
        self.punch("n1", NIGHT, "in", ago(hours=5), YESTERDAY)
        self.db.add(models.HrCompanyHoliday(id="h1", company_id=CO, date=TODAY, name="Founders Day"))
        self.db.commit()
        self.assertEqual(self.state()["state"], "in")
        self.assertEqual(self.state(BOSS)["state"], "holiday")


class TheLatestPunchOnly(Base):
    def test_the_latest_live_punch_of_the_month_is_the_one_used(self):
        self.punch("a1", STAFF, "in", ago(hours=6), TODAY)
        self.punch("a2", STAFF, "break_start", ago(hours=3), TODAY)
        self.punch("a3", STAFF, "out", ago(minutes=30), TODAY, voided=1)         # taken back
        self.punch("b1", BOSS.upper(), "in", ago(hours=4), TODAY)                # stored in capitals
        self.punch("b2", BOSS, "out", ago(hours=1), TODAY)
        self.punch("c1", NIGHT, "in", ago(days=40), "2026-01-01")                # too old to count
        by = self.people(STAFF)
        self.assertEqual(by[STAFF]["availability"]["state"], "break")
        self.assertEqual(by[BOSS]["availability"]["state"], "out")
        self.assertIsNone(by[NIGHT]["availability"])
        self.assertIsNone(by[ADMIN]["availability"])

    def test_one_statement_a_few_columns(self):
        for i in range(6):
            self.punch(f"s{i}", STAFF, "in" if i % 2 == 0 else "out", ago(hours=12 - i), TODAY, note="x", user_agent="y")
        self.get(STAFF)                       # the roster is cached now
        seen = []

        def note(conn, cursor, statement, parameters, context, executemany):
            seen.append(statement)
        event.listen(database.engine, "before_cursor_execute", note)
        try:
            by = self.people(STAFF)
        finally:
            event.remove(database.engine, "before_cursor_execute", note)
        punches = [s for s in seen if "time_punches" in s]
        self.assertEqual(len(punches), 1, punches)
        self.assertIn("row_number", punches[0].lower())
        for heavy in ("user_agent", "note", "lat", "ip"):
            self.assertNotIn(f"time_punches.{heavy}", punches[0])
        self.assertEqual(by[STAFF]["availability"]["state"], "out")      # s5, the last


if __name__ == "__main__":
    unittest.main()
