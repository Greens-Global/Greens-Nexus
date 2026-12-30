"""California vacation, Part 2 (ca_vacation_flow.py): request limits, the
work-needs answer, waivers, notices and the monthly report.

Binds its own throwaway SQLite (test_ca_vacation's). Run ONE file per process.
"""
import os
import unittest
import uuid
from datetime import date, timedelta
from unittest.mock import patch

import test_ca_vacation as base
from test_ca_vacation import BOSS, E, P1, d, lb, models

import approvals_inbox
import ca_vacation_flow as flow
import graph_mail

MGR = "cav.mgr@greensglobal.com"
HR = "cav.hr@greensglobal.com"


class Flow(base.Base):
    effective = P1.isoformat()

    def setUp(self):
        super().setUp()
        db = self.db
        for m in (models.VacationNotice, models.NexusNotification, models.HrEntity):
            db.query(m).delete(synchronize_session=False)
        db.add(models.HrEntity(id="co1", name="Test Co", country="US", hr_contact_email=HR))
        for i, (em, name) in enumerate(((MGR, "Mona"), (HR, "Harper"))):
            db.add(models.NexusEmployee(id=f"emp-{i}", first_name=name, work_email=em, status="active", deleted_at="", company="co1"))
        db.commit()
        self.today = d(1)
        for target in (patch.object(lb, "_today", lambda *_a, **_k: self.today),):
            target.start()
            self.addCleanup(target.stop)

    def staff(self, level="B", opening=0.0, **kw):
        self.person(level, opening=opening, company="co1", manager_email=MGR, **kw)

    def ask(self, first, last, who=E, **kw):
        os.environ["NEXUS_DEV_EMAIL"] = who
        try:
            return self.client.post("/timeclock/timeoff", json={"type": "Vacation", "start_date": first.isoformat(),
                                                                "end_date": last.isoformat(), **kw})
        finally:
            os.environ["NEXUS_DEV_EMAIL"] = BOSS

    def bells(self, who, title=""):
        self.db.expire_all()
        return [n for n in self.db.query(models.NexusNotification).filter_by(recipient=who).all() if title in n.title]

    def decline(self, rid, **kw):
        return self.client.patch(f"/timeclock/timeoff/{rid}", json={"status": "rejected", "note": "busy", **kw})


class RequestLimits(Flow):
    def test_more_than_the_hours_on_those_days_is_refused(self):
        self.staff(opening=16)
        monday = d(1, 8)
        no = self.ask(monday, monday + timedelta(days=4))
        self.assertEqual(no.status_code, 400, no.text)
        self.assertIn("vacation hours are free", no.json()["detail"])
        self.assertEqual(self.ask(monday, monday + timedelta(days=1)).status_code, 200)

    def test_hours_earned_by_then_count_and_booked_ones_do_not(self):
        """B earns about 3.08 h a period: 16 h now is over 40 h eight periods on."""
        self.staff(opening=16)
        week = d(10, 1)
        self.assertEqual(self.ask(week, week + timedelta(days=4)).status_code, 200)
        again = self.ask(d(8, 1), d(8, 2))            # would spend what that week holds
        self.assertEqual(again.status_code, 400, again.text)

    def test_unpaid_and_people_outside_the_policy_are_not_limited(self):
        self.staff(opening=0)
        r = self.ask(d(1, 8), d(1, 9), type="Off"); self.assertEqual(r.status_code, 200, r.text)
        self.emp.state = "TX"
        self.db.commit()
        r = self.ask(d(2, 8), d(2, 9)); self.assertEqual(r.status_code, 200, r.text)

    def test_nothing_is_limited_before_the_policy_starts(self):
        self.staff(opening=0)
        self.today = date(2027, 1, 20)
        self.assertEqual(self.ask(d(1, 8), d(1, 9)).status_code, 200)

    def test_approving_checks_again(self):
        self.staff(opening=16)
        got = self.ask(d(1, 8), d(1, 9))
        lb.add_entry(self.db, E, "vacation", -12, "adjust", d(1).isoformat(), "fix", BOSS)
        self.db.commit()
        r = self.client.patch(f"/timeclock/timeoff/{got.json()['id']}", json={"status": "approved"})
        self.assertEqual(r.status_code, 400, r.text)


class Waivers(Flow):
    def declined(self, opening=120, work_needs=True):
        self.staff(opening=opening)
        got = self.ask(d(1, 8), d(1, 9))
        self.assertEqual(got.status_code, 200, got.text)
        return got.json()["id"], self.decline(got.json()["id"], work_needs=work_needs)

    def test_a_decline_must_say_whether_it_was_for_work_needs(self):
        self.staff(opening=120)
        rid = self.ask(d(1, 8), d(1, 9)).json()["id"]
        self.assertEqual(self.decline(rid).status_code, 400)
        self.assertEqual(self.decline(rid, work_needs=False).status_code, 200)
        self.assertEqual(self.db.query(models.VacationWaiver).count(), 0)

    def test_the_inbox_offers_both_answers(self):
        self.staff(opening=120)
        self.ask(d(1, 8), d(1, 9))
        rows = approvals_inbox.collect(self.db, {"email": BOSS, "role": "owner", "level": 5})["rows"]
        self.assertEqual([a["key"] for r in rows if r["kind"] == "time_off" for a in r["actions"]], ["approve", "reject_work", "reject_other"])

    def test_work_needs_at_the_warning_gives_hr_a_task_and_below_it_does_not(self):
        rid, r = self.declined(opening=120)
        self.assertEqual(r.status_code, 200, r.text)
        w = self.db.query(models.VacationWaiver).one()
        self.assertEqual((w.status, w.request_id, w.denied_on), ("open", rid, d(1).isoformat()))
        self.assertEqual(len(self.bells(HR, flow.TASK_TITLE)), 1)
        self.assertEqual([r["id"] for r in approvals_inbox.collect(self.db, {"email": HR, "role": "employee"})["rows"]
                          if r["kind"] == "vacation_waiver"], [w.id])
        # An open task alone never lifts the cap.
        self.work()
        self.sync()
        self.assertAlmostEqual(self.balance(), 120, 6)

    def test_below_the_warning_no_task(self):
        _rid, r = self.declined(opening=60)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.db.query(models.VacationWaiver).count(), 0)

    def test_hr_starts_it_late_and_the_period_is_recalculated(self):
        self.declined()
        for n in (0, 1):
            self.work(n)
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 120, 6)
        self.today = d(2)
        w = self.db.query(models.VacationWaiver).one()
        no = self.client.post(f"/leave-balances/ca-vacation/waivers/{w.id}", json={"action": "start", "reason": " "})
        self.assertEqual(no.status_code, 400)
        ok = self.client.post(f"/leave-balances/ca-vacation/waivers/{w.id}", json={"action": "start", "reason": "short staffed"})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.db.expire_all()
        self.assertAlmostEqual(self.balance(), 120 + 80 * 80 / 2080, 6)      # only the period it was declined in
        self.assertTrue(all(n.actioned for n in self.bells(HR, flow.TASK_TITLE)))
        logged = self.db.query(models.LeaveLedgerEntry).filter_by(kind="waiver").one()
        self.assertEqual((logged.sealed, logged.created_by), (1, BOSS))

    def test_ending_keeps_the_hours_and_sends_the_cap_notice(self):
        self.declined()
        w = self.db.query(models.VacationWaiver).one()
        self.client.post(f"/leave-balances/ca-vacation/waivers/{w.id}", json={"action": "start", "reason": "short staffed"})
        self.work(0)
        self.work(1)
        self.today = d(2)
        self.sync(1)
        self.assertEqual(self.bells(E, "Limit Reached"), [])                 # none while it is active
        body = {"action": "end", "reason": "offered", "ends_on": d(1, 13).isoformat()}
        self.assertEqual(self.client.post(f"/leave-balances/ca-vacation/waivers/{w.id}", json=body).status_code, 400)
        body.update(offered_from="2027-04-05", offered_to="2027-04-09")
        r = self.client.post(f"/leave-balances/ca-vacation/waivers/{w.id}", json=body)
        self.assertEqual((r.status_code, r.json().get("offeredDates")), (200, "04/05/2027 - 04/09/2027"), r.text)
        self.db.expire_all()
        self.assertAlmostEqual(self.balance(), 120 + 80 * 80 / 2080, 6)
        self.assertEqual(len(self.bells(E, "Limit Reached")), 1)

    def test_only_hr_and_never_in_the_first_year(self):
        self.staff("first")
        body = {"email": E, "starts_on": d(1).isoformat(), "reason": "x"}
        self.assertEqual(self.client.post("/leave-balances/ca-vacation/waivers", json=body).status_code, 400)
        os.environ["NEXUS_DEV_EMAIL"] = MGR
        self.assertEqual(self.client.post("/leave-balances/ca-vacation/waivers", json=body).status_code, 403)

    def test_hr_is_reminded_once_when_payroll_closes(self):
        self.declined()
        for day in (d(1, 5), d(1, 13), d(2)):
            flow.daily(self.db, day)
            self.db.commit()
        self.assertEqual(len(self.bells(HR, flow.DUE_TITLE)), 1)


class Notices(Flow):
    def test_21_one_warning_across_the_line(self):
        self.staff("A", opening=49)
        for n in range(3):
            self.work(n)
            self.today = d(n + 1)
            self.sync(n)
            self.sync(n)
        got = self.bells(E, "Close to Its Limit")
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0].body, "You have 50.54 vacation hours. Please schedule time off. You stop earning at 60.")
        self.assertEqual(len(self.bells(MGR, "Close to Its Limit")), 1)
        self.assertEqual(self.bells(HR), [])
        self.assertEqual(self.db.query(models.VacationNotice).one().language, "English")

    def test_the_cap_then_earning_again_then_the_cap_again(self):
        self.staff(opening=119)
        self.work(0)
        self.sync(0)
        self.assertEqual(self.bells(E, "Limit Reached")[0].body, "You have reached your 120-hour limit and stopped earning "
                         "vacation. You keep all your hours. Use some to start earning again.")
        self.assertEqual((len(self.bells(MGR, "Limit Reached")), len(self.bells(HR, "Limit Reached"))), (1, 1))
        self.assertEqual(self.bells(E, "Close to Its Limit"), [])            # both lines at once: one notice
        self.work(1, vacation=8)
        self.today = d(2)
        self.sync(1)
        self.assertEqual(self.bells(E, "Earning Vacation Again")[0].body, "You are earning vacation again. Your balance is 114.77 hours.")
        self.assertEqual(self.bells(MGR, "Earning Vacation Again"), [])
        for n in (2, 3):
            self.work(n)
            self.today = d(n + 1)
            self.sync(n)
        self.assertEqual(len(self.bells(E, "Limit Reached")), 2)

    def test_first_year_hears_nothing(self):
        self.staff("first", opening=200)
        self.work()
        self.sync()
        self.assertEqual(self.bells(E), [])

    def test_emails_go_once_and_a_failure_is_tried_again(self):
        self.staff("A", opening=52)
        self.work()
        self.sync()
        sent = []

        def send(**k):
            if k["to"] == [MGR] and len(sent) < 2:
                sent.append("x")
                raise graph_mail.GraphMailError("down")
            sent.append(k["to"][0])
        with patch.object(graph_mail, "send_mail", send):
            for _ in range(4):
                flow.send_emails()
        self.assertEqual(sorted(x for x in sent if x != "x"), sorted([E, MGR]))
        self.db.expire_all()
        self.assertEqual(self.db.query(models.VacationNotice).one().email_status, "sent")


class Report(Flow):
    def test_who_is_on_it(self):
        self.staff(opening=110)
        got = self.client.get("/leave-balances/ca-vacation/report").json()
        self.assertEqual([(p["name"], p["left"]) for p in got["people"]], [("Alex Test", 10.0)])
        rid = self.ask(d(1, 8), d(1, 9)).json()["id"]
        self.assertEqual(self.client.get("/leave-balances/ca-vacation/report").json()["people"], [])   # booked
        row = self.db.get(models.TimeOffRequest, rid)
        with patch("routers.timeclock._now_iso", lambda: f"{d(1).isoformat()}T10:00:00"):
            self.assertEqual(self.decline(rid, work_needs=True).status_code, 200)
        self.db.refresh(row)
        got = self.client.get("/leave-balances/ca-vacation/report").json()
        self.assertEqual([(x["from"], x["workNeeds"]) for x in got["denied"]], [(d(1, 8).isoformat(), True)])
        self.assertEqual([w["status"] for w in got["waivers"]], ["open"])
        self.assertIn("1 person is at or above", got["summary"])

    def test_hr_gets_it_once_a_month(self):
        self.staff(opening=110)
        for day in (d(1), d(1, 1), date(2027, 3, 1), date(2027, 3, 2)):
            flow.daily(self.db, day)
            self.db.commit()
        self.assertEqual(len(self.bells(HR, "California Vacation Report")), 2)


class FinalPay(Flow):
    def leave(self, last, kind="termination", notice="", recorded=""):
        self.db.add(models.HrLifeEvent(id=str(uuid.uuid4()), kind="separation", status="completed", employee_id=self.emp.id,
                                       effective_date=last.isoformat(), apply_status="scheduled", created_at=recorded or last.isoformat(),
                                       inputs={"exit_type": kind, "last_day": last.isoformat(), "notice_on": notice}))
        self.db.commit()

    def test_when_it_is_due(self):
        for kind, notice, recorded, want in (
                ("termination", "", "2027-03-01", "2027-03-10"), ("end_of_contract", "", "2027-03-01", "2027-03-10"),
                ("resignation", "2027-03-07", "2027-03-09", "2027-03-10"), ("resignation", "2027-03-08", "2027-03-01", "2027-03-13"),
                ("resignation", "", "2027-03-01", "2027-03-10"), ("resignation", "", "2027-03-10", "2027-03-13"),
                ("retirement", "2027-02-01", "2027-03-01", "2027-03-10"), ("resignation_no_notice", "", "2027-03-15", "2027-03-15")):
            self.assertEqual(flow.final_due(kind, "2027-03-10", notice, recorded), want, (kind, notice, recorded))

    def test_26_the_statement_pays_unrounded_hours(self):
        import exit_statement
        self.staff(opening=115)
        self.work(days=5)
        last = d(0, 5)
        self.leave(last)
        self.today = d(1)
        self.sync()
        line = exit_statement._leave(self.db, self.emp, E, last.isoformat(), True)["payouts"][0]
        print("  26  statement: expected 3496.15, actual", line["amount"])
        self.assertEqual((line["amount"], line["hours"], line["dueOn"], line["estimate"]), (3496.15, 116.54, last.isoformat(), False))

    def test_payroll_is_told_once_and_again_when_the_day_moves(self):
        self.staff(opening=40)
        self.leave(d(1, 5))
        for day in (d(1, 5), d(1, 5), d(1, 6)):
            flow.alert_payroll(self.db, self.emp, day.isoformat())
            self.db.commit()
        got = self.bells(HR, flow.FINAL_TITLE)
        self.assertEqual(sorted(bool(n.actioned) for n in got), [False, True])
        self.assertEqual(len(self.bells("charmi@greensglobal.com", flow.FINAL_TITLE)), 2)
        self.assertEqual(self.bells(E), [])

    def test_recording_the_payout_empties_the_balance(self):
        self.staff(opening=115)
        self.leave(d(0, 5))
        self.today = d(0, 5)
        flow.alert_payroll(self.db, self.emp, d(0, 5).isoformat())
        self.db.commit()
        r = self.client.post(f"/leave-balances/ca-vacation/payout/{E}")
        self.assertEqual(r.status_code, 400, r.text)             # the last Time Sheet is not finalized
        self.work(days=5)
        self.today = d(1)
        self.sync()
        r = self.client.post(f"/leave-balances/ca-vacation/payout/{E}")
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        self.assertAlmostEqual(self.balance(), 0, 6)
        self.sync()
        self.assertAlmostEqual(self.balance(), 0, 6)
        self.assertTrue(all(n.actioned for n in self.bells(HR, flow.FINAL_TITLE)))
        self.assertEqual(self.client.post(f"/leave-balances/ca-vacation/payout/{E}").status_code, 400)


class Card(Flow):
    def card(self):
        os.environ["NEXUS_DEV_EMAIL"] = E
        try:
            return self.client.get("/leave-balances/me").json()["ca"]
        finally:
            os.environ["NEXUS_DEV_EMAIL"] = BOSS

    def test_what_the_person_sees(self):
        self.staff(opening=104.5)
        self.assertEqual(self.card(), {"annual": 80, "cap": 120.0, "left": 15.5, "near": True, "waiver": False})

    def test_first_year_shows_the_date(self):
        self.staff("first")
        self.assertEqual(self.card(), {"annual": 0, "startsOn": lb._anniversary(lb._start(self.emp), 1).isoformat()})


# The base file's own classes must not run a second time from here.
del base

if __name__ == "__main__":
    unittest.main()
