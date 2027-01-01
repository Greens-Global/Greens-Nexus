"""The Settings review's pay, leave, shift and analytics fixes (01/01/2027).

    python -m pytest test_pay_settings_fixes.py
"""
import json
import unittest
from datetime import date, timedelta
from unittest import mock

import levels_testkit as kit

kit.bind_db()

from fastapi.testclient import TestClient  # noqa: E402
import auth  # noqa: E402
import ca_review  # noqa: E402
import ca_vacation as cav  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import pay_premiums  # noqa: E402
import payroll_codes  # noqa: E402
import payroll_readiness  # noqa: E402
import weather_watch  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUP, ADM, MGR, LVP, IND, LOOSE = (n + D for n in ("sup", "adm", "mgr", "lvp", "ind", "loose"))
SETTINGS = "/timeclock/shift-requests/settings"
LA, KOL = "America/Los_Angeles", "Asia/Kolkata"


def _later(n: int) -> str:
    return (date.today() + timedelta(days=n)).isoformat()


class _Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self.db = database.SessionLocal()
        kit.reset(self.db, models.NexusSetting, models.ScheduledShift, models.ShiftGroup, models.ShiftGroupMember,
                  models.Shift, models.AppRating, models.AppRatingCompany, models.TimeApproval, models.AuditLog)
        self.db.add(models.HrEntity(id="co-in", name="India Co", country="IN"))
        kit.person(self.db, SUP, role="owner")
        kit.person(self.db, ADM, role="administrator", company="co-in")
        kit.person(self.db, MGR, role="manager")
        kit.person(self.db, LVP)
        kit.person(self.db, IND, company="co-in")
        kit.person(self.db, LOOSE, company="")
        kit.grant(self.db, MGR, "employee-tracking:full")
        self.db.commit()
        kit.refresh()
        kit.as_(SUP)

    def tearDown(self):
        self.db.close()

    def walls(self):
        return mock.patch.object(auth, "_company_walls_on", lambda db: True)


class NewShiftsRunOnTheCompanysZone(_Base):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.client.put(f"{SETTINGS}?company=co-in",
                                         json={"timeZone": KOL, "weekStart": "sunday"}).status_code, 200)

    def _place(self, **body):
        r = self.client.post("/timeclock/schedule", json={"work_date": _later(5), "start_hhmm": "09:00",
                                                          "end_hhmm": "17:00", **body})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_a_persons_shift_takes_their_companys_zone(self):
        self.assertEqual(self._place(employee_email=IND)["timeZone"], KOL)
        self.assertEqual(self._place(employee_email=LVP)["timeZone"], LA)
        self.assertEqual(self._place(employee_email=LOOSE)["timeZone"], LA)

    def test_a_shift_type_still_decides_first(self):
        self.db.add(models.Shift(id="t1", name="Day", start_hhmm="08:00", end_hhmm="16:00", timezone="America/New_York"))
        self.db.commit()
        self.assertEqual(self._place(employee_email=IND, shift_id="t1")["timeZone"], "America/New_York")

    def test_an_open_shift_takes_its_teams_company(self):
        for gid, co in (("g-in", "co-in"), ("g-all", "")):
            self.db.add(models.ShiftGroup(id=gid, name=gid, company_id=co, open_shifts=1))
        self.db.commit()
        self.assertEqual(self._place(employee_email="", group_id="g-in", open_slots=1)["timeZone"], KOL)
        self.assertEqual(self._place(employee_email="", group_id="g-all", open_slots=1)["timeZone"], LA)

    def test_bulk_and_import_stamp_each_person(self):
        r = self.client.post("/timeclock/schedule/bulk", json={
            "emails": [IND, LVP], "start_date": _later(7), "end_date": _later(7), "start_hhmm": "09:00", "end_hhmm": "17:00"})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/timeclock/schedule/import", json={"rows": [
            {"row": i, "email": em, "date": _later(8), "start": "09:00", "end": "17:00"} for i, em in enumerate((IND, LVP))]})
        self.assertEqual(r.json().get("created"), 2, r.text)
        got = {(r.employee_email, r.timezone) for r in self.db.query(models.ScheduledShift).all()}
        self.assertEqual(got, {(IND, KOL), (LVP, LA)})

    def test_the_planner_of_one_company_uses_its_week_and_zone(self):
        def read():
            got = self.client.get(f"/timeclock/schedule?start={_later(0)}&end={_later(6)}").json()
            return got["weekStart"], got["timeZone"]
        self.assertEqual(read(), ("monday", LA))            # two companies on the grid: the organization's
        for e in self.db.query(models.NexusEmployee).filter(models.NexusEmployee.company == "co-lv").all():
            e.company = "co-in"
        self.db.commit()
        kit.refresh()
        self.assertEqual(read(), ("sunday", KOL))


class AppRatingsAndThePolicy(_Base):
    def _rate(self, **body):
        return self.client.put("/timeclock/ratings", json={"key": "slack", "rating": "unproductive", **body}).status_code

    def test_the_organizations_rating_needs_every_company(self):
        self.assertEqual(self._rate(), 200)
        kit.as_(ADM)
        self.assertEqual(self._rate(), 200)                 # walls off: an Administrator reaches every company
        with self.walls():
            self.assertEqual(self._rate(rating="productive"), 403)
            self.assertEqual(self._rate(company_id="co-in"), 200)
            self.assertEqual(self._rate(company_id="co-lv"), 404)
        kit.as_(MGR)
        self.assertEqual(self._rate(rating="productive"), 403)
        self.assertEqual(self._rate(company_id="co-lv"), 200)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.AppRating, "slack").rating, "unproductive")

    def test_a_manager_with_the_full_grant_opens_their_own_companys_policy_only(self):
        kit.as_(MGR)
        self.assertEqual([c["id"] for c in self.client.get("/timeclock/monitoring/companies").json()], ["co-lv"])
        self.assertEqual(self.client.get("/timeclock/monitoring/policy/co-lv").status_code, 200)
        self.assertEqual(self.client.put("/timeclock/monitoring/policy/co-lv", json={"interval_minutes": 7}).status_code, 200)
        self.assertEqual(self.client.get("/timeclock/monitoring/policy/co-in").status_code, 404)

    def test_a_manager_with_a_lower_grant_gains_nothing(self):
        kit.person(self.db, "low" + D, role="manager")
        kit.grant(self.db, "low" + D, "employee-tracking:viewer")
        self.db.commit()
        kit.refresh()
        kit.as_("low" + D)
        self.assertEqual(self.client.get("/timeclock/ratings?company_id=co-lv").status_code, 404)


class TwoCompaniesSavedAtOnce(_Base):
    """The second company's save lands between the first one's read and write."""

    def _between(self, module, first, second):
        """Run `second` in its own session the moment `first` has read the row without a lock."""
        other = database.SessionLocal()
        real = module._stored if hasattr(module, "_stored") else None
        names = [n for n in ("_stored", "_qb_names", "_qb_create_times", "_blank_jobs", "_flag_map") if hasattr(module, n)]
        fired = []

        def wrap(fn):
            def inner(db, *a):
                out = fn(db, *a)
                if db is self.db and not fired:
                    fired.append(1)
                    db.rollback()
                    second(other)
                return out
            return inner
        self.assertTrue(real)
        with mock.patch.multiple(module, **{n: wrap(getattr(module, n)) for n in names}):
            first(self.db)
        if not fired:                # the save no longer reads ahead of its lock
            second(other)
        other.close()
        self.db.expire_all()

    def test_shift_differentials(self):
        on = {"enabled": True}
        self._between(pay_premiums, lambda db: pay_premiums.save(db, "co-lv", on, SUP),
                      lambda db: pay_premiums.save(db, "co-in", on, SUP))
        self.assertEqual([pay_premiums.config(self.db, c)["enabled"] for c in ("co-lv", "co-in")], [True, True])

    def test_export_codes(self):
        for save, read, a, b in (
                (payroll_codes.save_codes, payroll_codes.custom_codes, {"sick": "Sick A"}, {"sick": "Sick B"}),
                (payroll_codes.save_qb_company_name, payroll_codes.qb_company_override, "A Inc", "B Inc"),
                (payroll_codes.save_qb_create_time, payroll_codes.qb_create_time_override, "11", "22"),
                (payroll_codes.save_blank_job, payroll_codes.blank_job, True, True),
                (payroll_codes.save_timer_header, payroll_codes.timer_header, True, True)):
            self._between(payroll_codes, lambda db: save(db, "co-lv", a, SUP), lambda db: save(db, "co-in", b, SUP))
            self.assertEqual((read(self.db, "co-lv"), read(self.db, "co-in")), (a, b), save.__name__)
            save(self.db, "co-lv", type(a)(), SUP)          # cleared: the other company keeps its own
            self.assertEqual((read(self.db, "co-lv"), read(self.db, "co-in")), (type(a)(), b), save.__name__)

    def test_weather_and_readiness_merge_what_is_stored_now(self):
        weather_watch.save_config(self.db, {"companies": {"co-lv": True}, "majorChance": 80}, SUP)
        weather_watch.save_config(self.db, {"companies": {"co-in": True}}, SUP)
        cfg = weather_watch.get_config(self.db)
        self.assertEqual((cfg["companies"], cfg["majorChance"]), ({"co-lv": True, "co-in": True}, 80))
        with self.assertRaises(ValueError):
            weather_watch.save_config(self.db, {"headsUpChance": 90}, SUP)
        payroll_readiness.save_settings(self.db, "", {"variancePct": 30}, SUP)
        payroll_readiness.save_settings(self.db, "co-in", {"otJumpHours": 9}, SUP)
        payroll_readiness.save_settings(self.db, "co-in", {"varianceHours": 5}, SUP)
        got = payroll_readiness.get_settings(self.db, "co-in")
        self.assertEqual((got["variancePct"], got["otJumpHours"], got["varianceHours"]), (30, 9, 5))
        payroll_readiness.save_settings(self.db, "co-in", {}, SUP, reset=True)
        self.assertFalse(payroll_readiness.has_override(self.db, "co-in"))


class RecalculateStaysInReach(_Base):
    def test_only_the_callers_people(self):
        self.client.put("/leave-balances/cutover", json={"date": "2026-01-01"})
        for i, em in enumerate((LVP, IND)):
            self.db.add(models.TimeApproval(id=f"fin-{i}", employee_email=em, period_start="2026-12-13",
                                            period_end="2026-12-26", kind="final", revoked=0))
        self.db.commit()
        with mock.patch("leave_balances.record_period") as wrote:
            kit.as_(ADM)
            with self.walls():
                self.assertEqual(self.client.post("/leave-balances/recalculate").json()["periods"], 1)
            self.assertEqual([c.args[1] for c in wrote.call_args_list], [IND])
            kit.as_(SUP)
            self.assertEqual(self.client.post("/leave-balances/recalculate").json()["periods"], 2)


class CaliforniaVacationNotInForce(_Base):
    URL = "/leave-balances/ca-vacation"

    def _save(self, day):
        return self.client.put(self.URL, json={**cav.TEMPLATE, "effectiveDate": day})

    def test_a_policy_ahead_is_withdrawn_and_audited(self):
        wrong, right = _later(20), _later(50)
        self.assertEqual((self._save(wrong).status_code, self._save(right).status_code), (200, 200))
        self.assertEqual(self.client.get(self.URL).json()["ahead"], [wrong, right])
        before = self.db.query(models.AuditLog).count()
        r = self.client.delete(f"{self.URL}/{wrong}")
        self.assertEqual([p["effectiveDate"] for p in r.json()["policies"]], [right], r.text)
        self.db.expire_all()
        self.assertGreater(self.db.query(models.AuditLog).count(), before)
        self.assertEqual(self.client.delete(f"{self.URL}/{wrong}").status_code, 400)       # already gone
        self.client.delete(f"{self.URL}/{right}")
        self.assertEqual(self.client.get(self.URL).json()["policies"], [])                 # off again

    def test_one_in_force_stays_and_only_a_super_administrator_withdraws(self):
        today, ahead = date.today().isoformat(), _later(30)
        self.db.add(models.NexusSetting(key=cav.KEY, value=json.dumps(
            [{**cav.TEMPLATE, "effectiveDate": d} for d in (_later(-30), today, ahead)])))
        self.db.commit()
        for day in (_later(-30), today):
            self.assertEqual(self.client.delete(f"{self.URL}/{day}").status_code, 400)
        kit.as_(ADM)
        self.assertEqual(self.client.delete(f"{self.URL}/{ahead}").status_code, 403)
        kit.as_(SUP)
        self.assertEqual([p["effectiveDate"] for p in self.client.get(self.URL).json()["policies"]], [_later(-30), today, ahead])


def _day(iso: str, rate: float, worked: int = 480) -> dict:
    return {"date": iso, "rate": rate, "regMin": worked}


class MinimumWageByDate(_Base):
    URL = "/ca-review/settings"

    def _flags(self, days, start):
        cfg = ca_review.get_settings(self.db)
        return ca_review.min_wage_flags(days, lambda d: ca_review.wage_on(cfg, d), start)

    def _put(self, **body):
        r = self.client.put(self.URL, json=body)
        self.db.expire_all()
        return r

    def test_the_days_before_keep_their_amount(self):
        self.db.add(models.NexusSetting(key=ca_review.SETTINGS_KEY, value=json.dumps({"minWage": 16.9})))   # as production has it
        self.db.commit()
        old = [_day("2026-12-15", 17.0), _day("2026-12-16", 16.0)]
        before = self._flags(old, "2026-12-13")
        self.assertEqual(before[0]["fingerprint"], ca_review.fingerprint({"r": [16.0], "m": 16.9}))   # what HR resolved
        self.assertEqual(self._put(minWage=17.5, startsOn="2027-01-01").status_code, 200)
        self.assertEqual(self._flags(old, "2026-12-13"), before)             # same key, same fingerprint: stays resolved
        self.assertEqual(len(self._flags([_day("2027-01-02", 17.0)], "2026-12-27")), 1)

    def test_a_period_with_both_amounts_has_a_flag_for_each(self):
        low_before = [_day("2026-12-30", 16.0)]
        before = self._flags(low_before, "2026-12-27")
        self._put(minWage=17.5, startsOn="2027-01-01")
        both = self._flags(low_before + [_day("2027-01-02", 16.0)], "2026-12-27")
        self.assertEqual(both[0], before[0])
        self.assertEqual((both[1]["date"], both[1]["owed"]), ("2027-01-02", 12.0))
        self.assertEqual(len({f["key"] for f in both}), 2)

    def test_an_older_screen_sends_no_date_and_it_starts_today(self):
        today = ca_review._today_ca()
        got = self._put(minWage=18).json()
        self.assertEqual(got["minWages"], [{"from": "", "minWage": 16.9}, {"from": today, "minWage": 18.0}])
        self.assertEqual(got["minWage"], 18.0)
        self.assertEqual(self._put(minWage=18).json()["minWages"], got["minWages"])       # saved again: nothing new

    def test_a_future_amount_waits_and_a_wrong_date_is_removed(self):
        day = _later(40)
        got = self._put(minWage=19, startsOn=day).json()
        self.assertEqual(got["minWage"], 16.9)
        self.assertEqual(self._put(minWage=19, startsOn="soon").status_code, 422)
        kit.as_(ADM)
        self.assertEqual(self.client.delete(f"{self.URL}/min-wage/{day}").status_code, 403)
        kit.as_(SUP)
        self.assertEqual(self.client.delete(f"{self.URL}/min-wage/{day}").json()["minWages"], [{"from": "", "minWage": 16.9}])
        self.assertEqual(self.client.delete(f"{self.URL}/min-wage/{day}").status_code, 404)

    def test_split_shift_premium_uses_the_days_amount(self):
        cfg = {"minWage": 16.9, "minWages": [{"from": "", "minWage": 16.9}, {"from": "2027-01-01", "minWage": 20.0}]}
        self.assertEqual([ca_review.wage_on(cfg, d) for d in ("2026-12-31", "2027-01-01")], [16.9, 20.0])


if __name__ == "__main__":
    unittest.main()
