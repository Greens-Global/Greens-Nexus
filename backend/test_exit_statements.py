"""Exits In Progress and the final settlement statement (Neil, Oct 27 2026)
- exit_statement.py + routers/exit_statements.py.

  * the list holds people with a separation in progress (or marked Left)
    until nothing is left to do, inside the People scope
  * the statement adds up the final Time Sheet, leave per bucket, approved
    reimbursements not paid, the salary advance to recover, items held and
    the offboarding checklist
  * leave is use it or lose it - "Not Paid Out (Company Policy)" - except
    California VACATION, paid out at the hourly rate and flagged "Required By
    California Law"; California sick is not paid out
  * money only for hr_comp / owners, the PDF too; it is optional, one press,
    and out of date once a figure changes; kept as a comp-gated HR document
  * an offboarding finishes by itself when nothing is left (`standing`)

    python -m unittest test_exit_statements
"""
import unittest
from datetime import date, timedelta

from fastapi import HTTPException

from test_timesheet_review import ReviewCase, EMP, MGR, HR, ENTITY, _tmp_db  # noqa: F401  (sets DATABASE_URL first)

import auth  # noqa: E402
import exit_statement as xs  # noqa: E402
import leave_balances  # noqa: E402
import models  # noqa: E402
from routers import exit_statements as api, hr as hr_router  # noqa: E402

OWNER = {"email": "owner.exit@greensglobal.com", "level": 5}       # sees pay
ADMIN = {"email": "admin.exit@greensglobal.com", "level": 4}       # People in their company, no pay grant
MANAGER = {"email": MGR, "level": 3}                               # team view of People


class ExitCase(ReviewCase):
    def setUp(self):
        super().setUp()
        for m in (models.ExitStatement, models.HrLifeEvent, models.ExpenseReimbursement, models.SalaryAdvance,
                  models.SalaryAdvanceInstallment, models.HrChecklist, models.HrChecklistItem, models.Item,
                  models.HrDocument, models.LeaveLedgerEntry, models.NexusSetting, models.NexusNotification,
                  models.ItemCheckout):
            self.db.query(m).delete()
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=EMP).one()
        emp.country, emp.employment_type, emp.job_title = "US", "full_time", "Site Lead"
        emp.start_date = (date.today() - timedelta(days=800)).isoformat()
        self.emp_id = emp.id
        # An Administrator is company-walled (Neil, 11/02/2026): place them in the leaver's company.
        self.db.add(models.NexusEmployee(id="id-admin-exit", work_email=ADMIN["email"], first_name="Ada",
                                         last_name="Exit", company=ENTITY, status="active"))
        self.db.add(models.PayrollRate(employee_email=EMP, hourly_rate=20.0, overtime_rule="ca", pay_type="hourly",
                                       currency="USD"))
        self.last_day = self.end
        self.db.add(models.HrLifeEvent(id="sep-1", kind="separation", status="completed", entity_id=ENTITY,
                                       employee_id=emp.id, subject_name="Erin Test", subject_email=EMP,
                                       inputs={"last_day": self.last_day, "exit_type": "resignation"},
                                       effective_date=self.last_day, apply_status="scheduled",
                                       created_by=HR, created_at="2026-10-01T00:00:00"))
        self.db.commit()
        cut = (date.today() - timedelta(days=10)).isoformat()
        leave_balances.set_cutover(self.db, cut, HR)
        self.db.commit()
        leave_balances.set_opening(self.db, EMP, 16.0, 8.0, HR)
        self.db.add(models.ExpenseReimbursement(id="rb-1", employee_email=EMP, employee_name="Erin Test",
                                                company=ENTITY, item="Monitor", amount=75.0, currency="USD",
                                                status="hr_approved", approver_email=MGR, history=[],
                                                created_at="2026-10-02T00:00:00"))
        self.db.add(models.ExpenseReimbursement(id="rb-2", employee_email=EMP, employee_name="Erin Test",
                                                company=ENTITY, item="Paid already", amount=40.0, currency="USD",
                                                status="paid", approver_email=MGR, history=[],
                                                created_at="2026-10-02T00:00:00"))
        self.db.add(models.SalaryAdvance(id="adv-1", employee_email=EMP, employee_name="Erin Test", company=ENTITY,
                                         amount=100.0, currency="USD", installments=1, status="paid_out",
                                         paid_on="2026-10-01", history=[], created_at="2026-10-01T00:00:00"))
        self.db.add(models.SalaryAdvanceInstallment(id="inst-1", advance_id="adv-1", employee_email=EMP, seq=1,
                                                    amount=100.0, currency="USD", date="2099-01-01",
                                                    status="scheduled"))
        self.db.add(models.HrChecklist(id="cl-1", employee_id=emp.id, kind="offboarding", company=ENTITY,
                                       status="open", created_at="2026-10-01T00:00:00"))
        self.db.add(models.HrChecklistItem(id="ci-1", checklist_id="cl-1", title="Collect laptop", status="done"))
        self.db.add(models.HrChecklistItem(id="ci-2", checklist_id="cl-1", title="Final pay", status="open",
                                           due_date="2000-01-01"))
        self.db.add(models.HrChecklistItem(id="ci-3", checklist_id="cl-1", title="Not needed", status="na"))
        self.db.add(models.Item(id="it-1", name="Laptop", serial_number="SN-9", assigned_to_email=EMP,
                                status="permanently_assigned"))
        self.db.commit()
        auth.invalidate_role_cache()

    def _st(self, who=OWNER):
        self.db.expire_all()
        return api.get_statement(self.emp_id, user=who, db=self.db)

    def _left(self, day=None):
        """Their last day passed and Nexus marked them Left."""
        day = day or date.today().isoformat()
        self.db.query(models.HrLifeEvent).filter_by(id="sep-1").update({"apply_status": "applied", "effective_date": day})
        self.db.query(models.NexusEmployee).filter_by(id=self.emp_id).update({"status": "offboarded"})
        self.db.commit()

    def _items_back(self):
        self.db.query(models.Item).filter_by(id="it-1").update({"assigned_to_email": ""})
        self.db.query(models.ItemAssignment).filter_by(assignee_email=EMP).delete()
        self.db.commit()

    def _row_of(self, eid="", who=OWNER):
        self.db.expire_all()
        return next((r for r in api.list_exits(include_closed=True, user=who, db=self.db)["exits"]
                     if r["employeeId"] == (eid or self.emp_id)), None)

    def _status(self, code, fn, *a, **k):
        with self.assertRaises(HTTPException) as e:
            fn(*a, **k)
        self.assertEqual(e.exception.status_code, code, e.exception.detail)
        return e.exception.detail


class ListTests(ExitCase):
    def test_leavers_are_listed_until_nothing_is_left(self):
        rows = api.list_exits(user=OWNER, db=self.db)["exits"]
        self.assertEqual([(r["email"], r["stage"], r["lastDay"], r["exitTypeLabel"]) for r in rows],
                         [(EMP, "Leaving", self.last_day, "Voluntary Resignation")])
        # Marked Left on People with no separation event: listed too, under who still works here.
        mgr = self.db.query(models.NexusEmployee).filter_by(work_email=MGR).one()
        mgr.status = "offboarded"
        mgr.status_log = [{"from": "active", "to": "offboarded", "effectiveDate": date.today().isoformat()}]
        self.db.commit()
        rows = api.list_exits(user=OWNER, db=self.db)["exits"]
        self.assertEqual([(r["email"], r["hasChecklist"]) for r in rows], [(EMP, True), (MGR, False)])
        # Somebody who still works here is never finished by hand.
        self.assertIn("still work here", self._status(409, api.close, self.emp_id, api.NoteIn(note="Handled by payroll"),
                                                      user=OWNER, db=self.db))
        # Every step done and the laptop back: finished by itself, nobody closes anything.
        self._left()
        self.db.query(models.HrChecklistItem).filter_by(id="ci-2").update({"status": "done"})
        self.db.add(models.ItemAssignment(id="as-1", item_id="it-1", item_name="Laptop", assignee_email=EMP,
                                          assignee_name="Erin Test", assigned_by_email=HR, status="active"))
        self.db.commit()
        row = self._row_of()
        self.assertEqual((row["finished"], [f["label"] for f in row["facts"]]), (False, ["1 item to return"]))
        self._items_back()
        self.assertEqual([r["email"] for r in api.list_exits(user=OWNER, db=self.db)["exits"]], [MGR])
        row = self._row_of()
        self.assertEqual((row["finished"], row["finishedByHand"], row["canReopen"], row["how"]),
                         (True, False, False, "All 2 steps done"))

    def test_a_manager_sees_only_their_own_reports_and_no_money(self):
        # Neil, 11/14/2026: the tracker row and the checklist of their own
        # direct reports - never pay, the settlement or the package's contents.
        out = api.list_exits(user=MANAGER, db=self.db)
        self.assertTrue(out["managerView"])
        self.assertFalse(out["canSeeMoney"])
        self.assertEqual([r["email"] for r in out["exits"]], [EMP])
        row = out["exits"][0]
        self.assertNotIn("statementStatus", row)
        one = api.get_statement(self.emp_id, user=MANAGER, db=self.db)
        self.assertIsNone(one["statement"])
        self.assertIsNone(one["review"])
        self.assertEqual((one["checklist"]["done"], one["checklist"]["total"]), (1, 2))
        # The steps, never HR's hint or note on one.
        self.assertEqual([x["title"] for x in one["checklist"]["steps"]], ["Collect laptop", "Final pay", "Not needed"])
        self.assertFalse({"hint", "note", "details"} & set(one["checklist"]["steps"][0]))
        # Someone else's report: not theirs to see, checked per person.
        other = {"email": "other.mgr@greensglobal.com", "level": 3}
        self._status(403, api.list_exits, user=other, db=self.db)
        self._status(404, api.get_statement, self.emp_id, user=other, db=self.db)
        # They are the backup manager: they see them too.
        self.db.query(models.NexusEmployee).filter_by(work_email=EMP).update(
            {"backup_manager_email": "other.mgr@greensglobal.com"})
        self.db.commit()
        self.assertEqual([r["email"] for r in api.list_exits(user=other, db=self.db)["exits"]], [EMP])
        # And they never act on an exit.
        self._status(403, api.close, self.emp_id, api.NoteIn(note="Handled by payroll"), user=MANAGER, db=self.db)


class StandingTests(ExitCase):
    """exit_statement.standing - THE rule for whether anything is still owed (Neil, 12/28/2026)."""

    def test_what_is_left_and_who_has_it(self):
        self.db.query(models.HrChecklistItem).filter_by(id="ci-2").update({"owner_email": MGR})
        self.db.commit()
        row = self._row_of()
        self.assertEqual(row["steps"], {"total": 2, "done": 1, "left": 1, "late": 1, "later": 0})
        self.assertEqual((row["next"], row["waitingOn"][0]["email"], row["waitingOn"][0]["steps"]), ("Final pay", MGR, 1))
        self.assertNotIn("chips", row)

    def test_a_follow_up_months_later_does_not_hold_it_open(self):
        self._left()
        self._items_back()
        self.db.query(models.HrChecklistItem).filter_by(id="ci-2").update(
            {"due_date": (date.today() + timedelta(days=90)).isoformat()})
        self.db.commit()
        # Only a date moved (or a list started late) is still owed ...
        self.assertEqual((self._row_of()["steps"]["left"], self._row_of()["finished"]), (1, False))
        # ... a step set up for 90 days on is not.
        self.db.query(models.HrChecklistItem).filter_by(id="ci-2").update({"anchor": "X", "offset": 90})
        self.db.commit()
        row = self._row_of()
        self.assertEqual((row["steps"]["left"], row["steps"]["later"], row["finished"]), (0, 1, True))
        steps = {x["id"]: x["later"] for x in self._st()["checklist"]["steps"]}
        self.assertEqual(steps, {"ci-1": False, "ci-2": True, "ci-3": False})

    def test_people_with_no_manager_hold_it_open_once_they_left(self):
        self.db.add(models.NexusEmployee(id="id-rep-x", work_email="rep.x@greensglobal.com", first_name="Rex",
                                         last_name="Port", company=ENTITY, status="active", manager_email=EMP))
        self.db.commit()
        self.assertNotIn("reports", [f["key"] for f in self._row_of()["facts"]])       # they move on the last day
        self._left()
        self.assertIn("1 person needs a manager", [f["label"] for f in self._row_of()["facts"]])

    def test_no_checklist_stays_a_month_then_finishes_and_a_canceled_one_at_once(self):
        self._items_back()
        self.db.query(models.HrChecklist).delete()
        self._left((date.today() - timedelta(days=5)).isoformat())
        row = self._row_of()
        self.assertEqual((row["finished"], row["hasChecklist"]), (False, False))
        self._left((date.today() - timedelta(days=45)).isoformat())
        row = self._row_of()
        self.assertEqual((row["finished"], row["how"]), (True, "No checklist was run"))
        self.db.add(models.HrChecklist(id="cl-x", employee_id=self.emp_id, kind="offboarding", company=ENTITY,
                                       status="cancelled", created_at="2026-10-01T00:00:00"))
        self._left((date.today() - timedelta(days=5)).isoformat())
        self.assertEqual(self._row_of()["how"], "Its checklist was canceled")

    def test_someone_who_came_back_is_not_leaving(self):
        self._left()
        self.db.query(models.NexusEmployee).filter_by(id=self.emp_id).update({"status": "active"})
        self.db.commit()
        self.assertIsNone(self._row_of())

    def test_the_mailbox_is_one_job(self):
        ev = self.db.query(models.HrLifeEvent).filter_by(id="sep-1").one()
        ev.inputs = {**ev.inputs, "offboarding": {"mailboxAction": "share", "delegateTo": [MGR]}}
        self.db.add(models.HrChecklistItem(id="ci-mbx", checklist_id="cl-1", key=xs.MAILBOX_STEP, title="Mailbox shared",
                                           status="open", due_date="2099-01-01"))
        self.db.commit()
        self.assertTrue(self._row_of()["mailboxPending"])
        # Done on the offboarding: the step is ticked with it, and unticked with it.
        api.mailbox_handover(self.emp_id, api.HandoverIn(done=True), user=OWNER, db=self.db)
        step = self.db.query(models.HrChecklistItem).filter_by(id="ci-mbx").one()
        self.assertEqual((step.status, step.done_by, self._row_of()["mailboxPending"]), ("done", OWNER["email"], False))
        api.mailbox_handover(self.emp_id, api.HandoverIn(done=False), user=OWNER, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrChecklistItem).filter_by(id="ci-mbx").one().status, "open")
        # Ticked by IT in Tasks: no longer pending here - but never HR's word that a license may go.
        self.db.query(models.HrChecklistItem).filter_by(id="ci-mbx").update({"status": "done"})
        self.db.commit()
        mbx = self._st()["statement"]["mailboxHandover"]
        self.assertEqual((mbx["pending"], mbx["done"], mbx["confirmed"]), (False, True, False))


class TrackerTests(ExitCase):
    def test_the_list_is_a_few_queries_whoever_is_leaving(self):
        # One query per kind, never one per person (release review).
        from sqlalchemy import event
        for i in range(6):
            eid = f"id-many-{i}"
            self.db.add(models.NexusEmployee(id=eid, work_email=f"many{i}@greensglobal.com", first_name="Many",
                                             last_name=str(i), company=ENTITY, status="active"))
            self.db.add(models.HrLifeEvent(id=f"sep-many-{i}", kind="separation", status="completed", entity_id=ENTITY,
                                           employee_id=eid, subject_name=f"Many {i}", inputs={"last_day": self.last_day,
                                                                                               "exit_type": "resignation"},
                                           effective_date=self.last_day, apply_status="scheduled", created_by=HR,
                                           created_at="2026-10-01T00:00:00"))
        self.db.commit()
        seen = []
        hook = lambda *a, **k: seen.append(1)  # noqa: E731
        engine = self.db.get_bind()
        event.listen(engine, "before_cursor_execute", hook)
        try:
            rows = xs.exits_in_progress(self.db, None)
        finally:
            event.remove(engine, "before_cursor_execute", hook)
        self.assertEqual(len(rows), 7)
        self.assertLess(len(seen), 16, f"{len(seen)} queries for 7 leavers")


class StatementTests(ExitCase):
    def test_it_adds_up(self):
        out = self._st()
        st = out["statement"]
        self.assertTrue(out["canSeeMoney"])
        self.assertEqual((st["lastDay"], st["stage"], st["companyName"]), (self.last_day, "Leaving", "Greens Test Co"))
        ts = st["timesheet"]
        self.assertEqual((ts["periodStart"], ts["periodEnd"], ts["finalized"], ts["statusLabel"]),
                         (self.start, self.end, False, "Not Submitted"))
        self.assertEqual((ts["link"]["sub"], ts["link"]["timecard"]), ("hr-time", EMP))
        self.assertEqual(st["finalPay"]["grossPay"], 140.0)                       # 7 h at $20
        self.assertEqual([(r["item"], r["amount"]) for r in st["reimbursements"]["owed"]], [("Monitor", 75.0)])
        self.assertEqual([a["balance"] for a in st["advances"]["toRecover"]], [100.0])
        self.assertEqual([(x["name"], x["serial"]) for x in st["items"]["held"]], [("Laptop", "SN-9")])
        cl = st["checklist"]
        self.assertEqual((cl["done"], cl["total"], cl["overdue"]), (1, 2, 1))
        self.assertEqual(st["summary"], {"owedToEmployee": {"USD": 395.0}, "toRecover": {"USD": 100.0}})

    def test_an_advance_taken_by_the_open_final_card_is_not_recovered_twice(self):
        # Release review, Oct 27 2026: a Rs 10,000 single-installment advance
        # due in the final (not finalized) period comes out of the final pay -
        # the statement must not also list it to recover.
        rate = self.db.query(models.PayrollRate).filter_by(employee_email=EMP).one()
        rate.currency, rate.hourly_rate = "INR", 2000.0
        adv = self.db.query(models.SalaryAdvance).filter_by(id="adv-1").one()
        adv.amount, adv.currency = 10000.0, "INR"
        inst = self.db.query(models.SalaryAdvanceInstallment).filter_by(id="inst-1").one()
        inst.amount, inst.currency, inst.date = 10000.0, "INR", self.start
        self.db.commit()
        st = self._st()["statement"]
        self.assertFalse(st["timesheet"]["finalized"])
        self.assertEqual((st["finalPay"]["grossPay"], st["finalPay"]["advanceRepayment"], st["finalPay"]["netPay"]),
                         (14000.0, 10000.0, 4000.0))
        a = st["advances"]["toRecover"][0]
        self.assertEqual((a["balance"], a["inFinalPay"], a["repaid"]), (0.0, 10000.0, 10000.0))
        self.assertEqual(st["summary"]["toRecover"], {})
        # Pay covers only part of it: the rest is still to recover, once.
        rate.hourly_rate = 1000.0                                   # 7 h = Rs 7,000
        self.db.commit()
        st = self._st()["statement"]
        self.assertEqual(st["finalPay"]["netPay"], 0.0)
        self.assertEqual(st["advances"]["toRecover"][0]["balance"], 3000.0)
        self.assertEqual(st["summary"]["toRecover"], {"INR": 3000.0})

    def test_california_vacation_is_paid_out_sick_is_not(self):
        lv = self._st()["statement"]["leave"]
        self.assertEqual(lv["state"], "CA")
        by = {b["bucket"]: b for b in lv["buckets"]}
        self.assertEqual((by["vacation"]["hours"], by["vacation"]["days"], by["vacation"]["payout"]),
                         (16.0, 2.0, "Required By California Law"))
        self.assertEqual(by["sick"]["payout"], xs.NOT_PAID)
        self.assertEqual([(p["label"], p["flag"], p["hours"], p["rate"], p["amount"]) for p in lv["payouts"]],
                         [("Vacation Payout", "Required By California Law", 16.0, 20.0, 320.0)])

    def test_everyone_else_is_use_it_or_lose_it(self):
        rate = self.db.query(models.PayrollRate).filter_by(employee_email=EMP).one()
        rate.overtime_rule = "federal"
        self.db.commit()
        lv = self._st()["statement"]["leave"]
        self.assertEqual(lv["payouts"], [])
        self.assertEqual({b["payout"] for b in lv["buckets"]}, {xs.NOT_PAID})
        # Another state on the list would be paid out (the constant is the switch).
        ent = self.db.query(models.HrEntity).filter_by(id=ENTITY).one()
        ent.region = "MT"
        self.db.commit()
        xs.PAYOUT_REQUIRED_STATES["MT"] = "Required By Montana Law"
        try:
            self.assertEqual(self._st()["statement"]["leave"]["payouts"][0]["flag"], "Required By Montana Law")
        finally:
            xs.PAYOUT_REQUIRED_STATES.pop("MT", None)

    def test_money_only_for_the_pay_grant(self):
        out = self._st(ADMIN)
        st = out["statement"]
        self.assertFalse(out["canSeeMoney"])
        self.assertIsNone(st["finalPay"])
        self.assertNotIn("amount", st["reimbursements"]["owed"][0])
        self.assertNotIn("balance", st["advances"]["toRecover"][0])
        self.assertNotIn("amount", st["leave"]["payouts"][0])
        self.assertEqual(st["leave"]["payouts"][0]["flag"], "Required By California Law")   # the rule still shows
        self.assertEqual(st["summary"], {"owedToEmployee": {}, "toRecover": {}})
        self._status(403, api.generate, self.emp_id, user=ADMIN, db=self.db)


class FinalPayTests(ExitCase):
    def test_save_as_pdf_is_one_press_and_only_the_figures_on_the_screen(self):
        out = api.generate(self.emp_id, api.FiguresIn(figures=self._st()["figures"]), user=OWNER, db=self.db)
        self.assertEqual((out["review"]["status"], out["review"]["reviewStale"], out["review"]["reviewedBy"]),
                         ("filed", False, OWNER["email"]))
        doc = self.db.query(models.HrDocument).filter_by(id=out["documentId"]).one()
        self.assertEqual(doc.kind, "settlement")
        self.assertTrue(doc.file_name.endswith("Final Settlement Statement.pdf"))
        # Kept with the person's HR documents - and hidden without the pay grant.
        self.assertEqual([d["kind"] for d in hr_router.list_documents(self.emp_id, user=OWNER, db=self.db)], ["settlement"])
        self.assertEqual(hr_router.list_documents(self.emp_id, user=ADMIN, db=self.db), [])
        self._status(403, hr_router.document_url, doc.id, user=ADMIN, db=self.db)
        self._status(403, api.generate, self.emp_id, user=ADMIN, db=self.db)
        self.assertEqual(self._st(ADMIN)["figures"], "")
        # A figure changes: the PDF is out of date, and what was on the screen is not saved unseen.
        seen = self._st()["figures"]
        self.db.add(models.ExpenseReimbursement(id="rb-3", employee_email=EMP, employee_name="Erin Test",
                                                company=ENTITY, item="Parking", amount=12.0, currency="USD",
                                                status="hr_approved", approver_email=MGR, history=[],
                                                created_at="2026-10-03T00:00:00"))
        self.db.commit()
        self.assertTrue(self._st()["review"]["reviewStale"])
        self.assertIn("figures changed", self._status(409, api.generate, self.emp_id, api.FiguresIn(figures=seen),
                                                      user=OWNER, db=self.db))
        api.generate(self.emp_id, api.FiguresIn(figures=self._st()["figures"]), user=OWNER, db=self.db)
        # A checklist tick is not a payroll figure: it never makes the PDF stale.
        self.db.query(models.HrChecklistItem).filter_by(id="ci-2").update({"status": "done"})
        self.db.commit()
        self.assertFalse(self._st()["review"]["reviewStale"])

    def test_finish_now_and_reopen(self):
        self._left()
        note = api.NoteIn(note="Handled by payroll")
        own = {"email": EMP, "level": 5}
        self._status(403, api.close, self.emp_id, note, user=ADMIN, db=self.db)
        self._status(403, api.close, self.emp_id, note, user=own, db=self.db)
        self._status(409, api.reopen, self.emp_id, api.NoteIn(), user=OWNER, db=self.db)      # not finished by hand
        self._status(400, api.close, self.emp_id, api.NoteIn(), user=OWNER, db=self.db)        # still open: say why
        self.assertEqual(api.close(self.emp_id, note, user=OWNER, db=self.db)["status"], "closed")
        self.assertEqual(api.list_exits(user=OWNER, db=self.db)["exits"], [])
        self.assertEqual(self.db.query(models.HrChecklist).filter_by(id="cl-1").one().status, "cancelled")
        row = self._row_of()
        self.assertEqual((row["finishedByHand"], row["canReopen"], row["how"]), (True, True, "Finished by hand"))
        self._status(409, api.close, self.emp_id, note, user=OWNER, db=self.db)
        self._status(403, api.reopen, self.emp_id, api.NoteIn(), user=ADMIN, db=self.db)
        self._status(403, api.reopen, self.emp_id, api.NoteIn(), user=own, db=self.db)
        api.reopen(self.emp_id, api.NoteIn(note="One more payout"), user=OWNER, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrChecklist).filter_by(id="cl-1").one().status, "open")
        row = self._row_of()
        self.assertEqual((row["finished"], row["steps"]["left"], row["steps"]["done"]), (False, 1, 1))

    def test_generating_again_keeps_one_document_and_filed_waits_for_egnyte(self):
        from services import egnyte as svc
        real = (svc.configured, xs.file_to_egnyte)
        svc.configured = lambda: True
        xs.file_to_egnyte = lambda db, row, emp, blob, name: (False, "EgnyteError: down")
        try:
            out = api.generate(self.emp_id, user=OWNER, db=self.db)
            self.assertEqual((out["review"]["status"], out["review"]["statusLabel"], out["review"]["egnyteFailed"]),
                             ("reviewed", "Filed in Nexus - Egnyte Copy Failed", True))
            self._status(502, api.retry_egnyte, self.emp_id, user=OWNER, db=self.db)
            xs.file_to_egnyte = lambda db, row, emp, blob, name: (setattr(row, "egnyte_path", "/E/x.pdf"),
                                                                  (True, "/E/x.pdf"))[1]
            r = api.retry_egnyte(self.emp_id, user=OWNER, db=self.db)
            self.assertEqual((r["status"], r["egnyteFailed"]), ("filed", False))
            again = api.generate(self.emp_id, user=OWNER, db=self.db)
        finally:
            svc.configured, xs.file_to_egnyte = real
        self.assertEqual(again["documentId"], out["documentId"])
        self.assertEqual(self.db.query(models.HrDocument).filter_by(kind="settlement").count(), 1)
        name = again["fileName"]
        self.assertRegex(name, r"^\d{2}-\d{2}-\d{4} - ")                            # MM-DD-YYYY, never ISO

    def test_an_item_change_never_makes_a_review_stale(self):
        api.generate(self.emp_id, user=OWNER, db=self.db)
        self.db.query(models.Item).filter_by(id="it-1").update({"assigned_to_email": ""})
        self.db.commit()
        self.assertFalse(self._st()["review"]["reviewStale"])

    def test_the_pdf_renders(self):
        st = self._st()["statement"]
        pdf = xs.render_pdf(self.db, st, "Owner Test", "2026-10-27T10:00:00")
        self.assertTrue(pdf.startswith(b"%PDF"))
        body = xs.content(st, "Owner Test", "2026-10-27T10:00:00", False)["body"]["content"]
        text = " ".join(t.get("text", "") for n in body for t in _texts(n))
        self.assertIn("Required By California Law", text)
        self.assertIn("Not Paid Out (Company Policy)", text)
        self.assertIn("Salary Advance To Recover", text)
        self.assertNotIn("Leave Payout - pending policy", text)


def _texts(n):
    if n.get("type") == "text":
        yield n
    for c in n.get("content") or []:
        yield from _texts(c)


if __name__ == "__main__":
    unittest.main()
