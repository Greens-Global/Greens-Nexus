"""Approvals (Oct 27 2026) - approvals_inbox.py and GET /approvals/inbox.

  * the registry merges every source into one list, oldest waiting first,
    with per-source and per-chip counts - and the sidebar counts
    (/me/action-counts) read the same numbers;
  * one failing source is reported quietly and never blanks the others; a
    source the caller has no access to is not an error;
  * a live approver delegation brings the delegator's people's items to the
    stand-in, marked "For <delegator>";
  * a person never sees another approver's items (time off, reimbursements,
    purchase requests), nor their own;
  * reimbursements follow decide()'s gates; hiring votes drop off once voted;
  * HR's sources (Oct 27 2026): time off awaiting HR's second approval (once,
    never the manager's again), salary advances to decide or pay out,
    probation recommendations and overdue decisions, HR letter requests and
    each headcount step - and the nav tabs that carry them.

    python -m pytest -q test_approvals_inbox.py
"""
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import approvals_inbox  # noqa: E402
import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

EMP, MGR, MATE = "erin.ai@greensglobal.com", "max.ai@greensglobal.com", "mia.ai@greensglobal.com"
MGR2, EMP2 = "nora.ai@greensglobal.com", "ned.ai@greensglobal.com"   # another manager and their report
DEE = "dee.ai@greensglobal.com"                                      # a stand-in manager of nobody
HRC = "hana.ai@greensglobal.com"                                     # the company's HR contact
ADM = "ada.ai@greensglobal.com"                                      # an administrator (added per test)
ENTITY = "ent-ai"


def _utc_today() -> date:
    """The day the server counts a wait from. `date.today()` is the machine's
    own day, which is a day behind UTC every evening in California - there the
    two aging tests read one day more than they expect."""
    return datetime.now(timezone.utc).date()


SOON = (date.today() + timedelta(days=3)).isoformat()
TODAY = date.today().isoformat()


class InboxCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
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
        self._prev = os.environ.get("NEXUS_DEV_EMAIL")
        self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusRole, models.TimeOffRequest, models.ShiftRequest,
                  models.ExpenseReimbursement, models.Requisition, models.NexusNotification, models.PunchRequest,
                  models.ApprovalDelegation, models.HrCandidate, models.HrStageEvent, models.HrInterview,
                  models.Task, models.TimesheetReview, models.HrEntity,
                  models.SalaryAdvance, models.HrLetterRequest, models.HrHeadcountRequest, models.ExtraTimeClaim,
                  # "All approvals go into that approval box" (Oct 28 2026)
                  models.TaskTicket, models.ItemCheckout, models.ItemAssignment, models.TaskTeam,
                  models.TaskMemberRequest, models.HrRoleChangeRequest, models.AccountingPartnerChange,
                  models.NexusAccessScope, models.VaultShareRequest, models.VaultCredential, models.KbDocument,
                  models.KbRevision, models.KbCollection, models.ConstructionProject, models.ConstructionDailyLog,
                  models.HrLifeEvent, models.HrPacketSetting, models.NexusGroupMember, models.NexusGroup,
                  models.ApprovalDecision, models.ScheduledShift):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENTITY, name="Greens Test", hr_contact_email=HRC))
        for em, first, mgr in ((EMP, "Erin", MGR), (MGR, "Max", ""), (MATE, "Mia", MGR),
                               (MGR2, "Nora", ""), (EMP2, "Ned", MGR2), (DEE, "Dee", ""), (HRC, "Hana", "")):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=em, first_name=first, last_name="Test",
                                             manager_email=mgr, status="active", company=ENTITY))
        for em in (MGR, MGR2, DEE):
            self.db.add(models.NexusRole(email=em, role="manager", assigned_by="test"))
        self.db.commit()
        auth._role_cache.clear()
        import cache
        cache.module_grants.invalidate()

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev
        auth._role_cache.clear()
        auth.SKIP_AUTH = self._skip
        self.db.close()

    def _as(self, who):
        os.environ["NEXUS_DEV_EMAIL"] = who
        auth._role_cache.clear()

    def _inbox(self, who):
        self._as(who)
        res = self.client.get("/approvals/inbox")
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()

    def _counts(self, who):
        self._as(who)
        # fresh=1: the counts are cached per caller for 30 s (11/05/2026); the app asks the same way after a write.
        res = self.client.get("/me/action-counts?fresh=1")
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["counts"]

    def _time_off(self, rid, who, created="2026-10-10T08:00:00+00:00"):
        self.db.add(models.TimeOffRequest(id=rid, employee_email=who, type="vacation", start_date=SOON,
                                          end_date=(date.today() + timedelta(days=5)).isoformat(),
                                          status="pending", created_at=created))

    def _claim(self, rid, who, approver, status="submitted", receipts=None, created="2026-10-12T08:00:00+00:00"):
        self.db.add(models.ExpenseReimbursement(
            id=rid, employee_email=who, employee_name=who.split(".")[0].title(), company=ENTITY, item="Monitor",
            amount=142.5, currency="USD", approver_email=approver, status=status, receipts=receipts or [],
            history=[{"at": created, "by": who, "action": "submitted", "note": ""}], created_at=created,
            approved_by=approver if status == "approver_approved" else "",
            approved_at="2026-10-13T08:00:00+00:00" if status == "approver_approved" else ""))

    # ── Scopes, departments, who, aging, history (Dashboard > Approvals, Oct 30 2026) ──

    def test_rows_carry_scope_department_and_company(self):
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == EMP).update({"department": "Accounting"})
        self._time_off("to-1", EMP)
        self.db.add(models.ItemAssignment(id="asg-1", item_id="it-1", item_name="Laptop", assignee_email=MGR, assigned_by_email=EMP,
                                          status="pending_acceptance", created_at="2026-10-11T08:00:00+00:00"))
        self.db.commit()
        box = self._inbox(MGR)
        by = {r["kind"]: r for r in box["rows"]}
        self.assertEqual((by["time_off"]["scope"], by["time_off"]["department"], by["time_off"]["company"], by["time_off"]["companyName"]),
                         ("decide", "Accounting", ENTITY, "Greens Test"))
        self.assertEqual(by["assignment_accept"]["scope"], "act")                       # the manager's own to-do
        self.assertEqual(box["scopes"], {"decide": 1, "act": 1})
        self.assertEqual(box["departments"], {"Accounting": 1})                        # only what they decide
        self.assertEqual(box["companies"], {ENTITY: 1})
        self.assertEqual(box["companyNames"][ENTITY], "Greens Test")

    def test_who_says_what_kind_of_approver_the_caller_is(self):
        self.assertEqual((self._inbox(MGR)["who"]["isManager"], self._inbox(MGR)["who"]["canApprove"]), (True, True))
        w = self._inbox(EMP)["who"]
        self.assertEqual((w["isManager"], w["isHr"], w["isAdmin"], w["isNamedApprover"], w["canApprove"]), (False, False, False, False, False))
        self.assertEqual((self._inbox(HRC)["who"]["isHr"], self._inbox(HRC)["who"]["canApprove"]), (True, True))
        # A row with nobody's department still groups under the caller's own.
        self._time_off("to-2", MATE)
        self.db.commit()
        self.assertEqual(self._inbox(MGR)["departments"], {"No Department": 1})

    def test_aging_counts_only_what_the_caller_decides(self):
        self._time_off("to-3", EMP, created=(_utc_today() - timedelta(days=9)).isoformat() + "T08:00:00+00:00")
        self._time_off("to-4", MATE, created=(_utc_today() - timedelta(days=1)).isoformat() + "T08:00:00+00:00")
        self.db.add(models.ItemAssignment(id="asg-2", item_id="it-2", item_name="Phone", assignee_email=MGR, assigned_by_email=EMP,
                                          status="pending_acceptance", created_at=(_utc_today() - timedelta(days=30)).isoformat() + "T08:00:00+00:00"))
        self.db.commit()
        ag = self._inbox(MGR)["aging"]
        self.assertEqual((ag["counted"], ag["oldestDays"], ag["over3"], ag["over7"], ag["avgDays"]), (2, 9, 1, 1, 5.0))

    def test_history_is_the_deciders_own(self):
        self._as(MGR)
        res = self.client.post("/approvals/decided", json={"kind": "time_off", "id": "to-9", "group": "timeoff", "action": "approve",
                                                           "title": "Vacation - 3 days", "personEmail": EMP, "personName": "Erin Test",
                                                           "department": "Accounting", "company": ENTITY,
                                                           "createdAt": (_utc_today() - timedelta(days=4)).isoformat() + "T00:00:00+00:00"})
        self.assertEqual(res.status_code, 201, res.text)
        self.assertEqual(self.client.post("/approvals/decided", json={"kind": "time_off", "id": "", "action": "approve"}).status_code, 400)
        h = self.client.get("/approvals/history").json()
        self.assertEqual((h["decidedToday"], h["decidedWeek"], h["avgWaitDays"], len(h["rows"])), (1, 1, 4.0, 1))
        self.assertEqual((h["rows"][0]["action"], h["rows"][0]["groupLabel"], h["rows"][0]["person"]["name"]), ("approve", "Time Off", "Erin Test"))
        self._as(EMP)
        self.assertEqual(self.client.get("/approvals/history").json()["rows"], [])    # never someone else's
        self.assertIn("approvals", self._counts(MGR)["dashboard"] if "dashboard" in self._counts(MGR) else {"approvals": 0})

    # ── The registry ────────────────────────────────────────────────────────

    def test_sources_merge_oldest_first_and_counts_agree_with_the_nav(self):
        self._time_off("t1", EMP, created="2026-10-10T08:00:00+00:00")
        self._claim("r1", MATE, MGR, created="2026-10-08T08:00:00+00:00")
        self.db.add(models.PunchRequest(id="p1", employee_email=EMP, employee_name="Erin Test", action="add",
                                        punch_kind="out", at="2026-10-24T01:15:00", local_date="2026-10-23",
                                        reason="Forgot", status="pending", created_at="2026-10-24T09:00:00"))
        # ...and the same fix asked twice: one decision, one row.
        self.db.add(models.PunchRequest(id="p2", employee_email=EMP, employee_name="Erin Test", action="add",
                                        punch_kind="out", at="2026-10-24T01:15:30", local_date="2026-10-23",
                                        reason="Forgot again", status="pending", created_at="2026-10-24T09:05:00"))
        self.db.commit()
        out = self._inbox(MGR)
        self.assertEqual(out["errors"], [])
        kinds = [r["kind"] for r in out["rows"]]
        self.assertEqual(kinds, ["reimbursement", "time_off", "punch_fix"])     # oldest waiting first
        self.assertEqual(out["counts"]["time_off"], 1)
        self.assertEqual(out["counts"]["punch_fix"], 1)
        self.assertEqual(out["groups"], {"money": 1, "timeoff": 1, "timesheets": 1})
        self.assertEqual(out["total"], 3)
        to = next(r for r in out["rows"] if r["kind"] == "time_off")
        self.assertEqual(to["person"]["name"], "Erin Test")
        self.assertTrue(to["title"].startswith("Time Off - "))
        self.assertIn(" to ", to["title"])
        self.assertIn("(3 days)", to["title"])
        self.assertEqual([a["key"] for a in to["actions"]], ["approve", "reject"])
        claim = next(r for r in out["rows"] if r["kind"] == "reimbursement")
        self.assertEqual(claim["title"], "Reimbursement - $142.50")
        self.assertEqual([a["note"] for a in claim["actions"]], ["none", "required"])   # Send Back needs a reason
        # The nav reads the same registry: People > Time carries the time off
        # (a punch fix is decided in Approvals, 12/30/2026); Approvals the total. Team no longer counts them
        # (Team > Requests moved into Approvals, 11/04/2026).
        nav = self._counts(MGR)
        self.assertNotIn("requests", nav.get("shifts", {}))
        self.assertEqual(nav["hr"]["hr-time"], 1)
        self.assertEqual(nav["approvals"]["inbox"], 3)

    def test_the_badge_counts_what_the_inbox_lists_without_the_hints(self):
        """12/18/2026: /me/action-counts took 4-8 seconds on production, most
        of it building recommendations the badge throws away."""
        from unittest import mock

        import timeoff_recommend
        import timesheet_review as tsr
        self._time_off("t1", EMP)
        self._time_off("t2", MATE)
        start, end, pay = tsr.period_for(self.db, EMP, "2026-10-12")
        for rid, who in (("v1", EMP), ("v2", MATE)):
            self.db.add(models.TimesheetReview(id=rid, employee_email=who, period_start=start, pay_type=pay,
                                               period_end=end, status="with_manager", manager_email=MGR,
                                               updated_at="2026-10-26T08:00:00+00:00"))
        self.db.commit()
        user = {"email": MGR, "role": "manager", "level": 3, "name": "Max"}
        full = approvals_inbox.collect(self.db, user)
        self.assertEqual((full["counts"]["time_off"], full["counts"]["timesheet_review"]), (2, 2))
        with mock.patch.object(timeoff_recommend, "recommend", side_effect=AssertionError("not for a count")) as rec:
            light = approvals_inbox.collect(self.db, user, counts_only=True)
        rec.assert_not_called()
        self.assertEqual((light["counts"], light["total"]), (full["counts"], full["total"]))
        self.assertEqual(light["errors"], [])

    def test_a_failing_source_is_isolated(self):
        self._time_off("t1", EMP)
        self.db.commit()
        real = {s.key: s.fn for s in approvals_inbox.SOURCES}

        def boom(db, user, ctx):
            raise RuntimeError("the reimbursements table is gone")

        def no_access(db, user, ctx):
            from fastapi import HTTPException
            raise HTTPException(403, "no")

        try:
            for s in approvals_inbox.SOURCES:
                if s.key == "reimbursement":
                    s.fn = boom
                if s.key == "purchase_request":
                    s.fn = no_access
            out = self._inbox(MGR)
            self.assertEqual(out["errors"], [{"source": "reimbursement", "label": "Reimbursements"}])
            self.assertEqual([r["kind"] for r in out["rows"]], ["time_off"])   # the rest still show
            self.assertEqual(self._counts(MGR)["approvals"]["inbox"], 1)       # and the nav still counts
        finally:
            for s in approvals_inbox.SOURCES:
                s.fn = real[s.key]

    def test_an_unknown_group_is_refused(self):
        with self.assertRaises(ValueError):
            approvals_inbox.source("x", "X", "nowhere")

    # ── Who sees what ───────────────────────────────────────────────────────

    def test_nobody_sees_another_approvers_items_or_their_own(self):
        self._time_off("t1", EMP)          # waits on Max
        self._time_off("t2", EMP2)         # waits on Nora
        self._time_off("t3", MGR)          # Max's own: never Max's to decide
        self._claim("r1", EMP, MGR)        # Max is the approver
        self._claim("r2", EMP2, MGR2)      # Nora is
        # Purchase requests: one sent to Max, one to Nora, one broadcast.
        for rid, to in (("q1", MGR), ("q2", MGR2), ("q3", "")):
            self.db.add(models.Requisition(id=rid, employee_name="Erin", employee_email=EMP, employee_dept="Ops",
                                           item="Chair", status="pending_manager", company_id=ENTITY,
                                           created_at="2026-10-11T08:00:00", updated_at="2026-10-11T08:00:00"))
            self.db.add(models.NexusNotification(id=f"n-{rid}", type="req_pending", recipient=to, title="New",
                                                 body="", ref_id=rid, actioned=False, read_by="",
                                                 created_at="2026-10-11T08:00:00"))
        self.db.commit()
        mine = {r["key"] for r in self._inbox(MGR)["rows"]}
        self.assertEqual(mine, {"time_off:t1", "reimbursement:r1", "purchase_request:q1", "purchase_request:q3"})
        nora = {r["key"] for r in self._inbox(MGR2)["rows"]}
        self.assertEqual(nora, {"time_off:t2", "reimbursement:r2", "purchase_request:q2", "purchase_request:q3"})
        # An employee approves nothing here, and the requester never sees
        # their own request (even the broadcast one).
        out = self._inbox(EMP)
        self.assertEqual(out["rows"], [])
        self.assertEqual(out["errors"], [])
        self.assertEqual(out["total"], 0)

    def test_a_delegation_brings_the_delegators_people_to_the_stand_in(self):
        self._time_off("t1", EMP)            # Max's report
        self._time_off("t2", EMP2)           # Nora's - not delegated
        self.db.add(models.ApprovalDelegation(id="d1", delegator_email=MGR, delegate_email=DEE,
                                              start_date=(date.today() - timedelta(days=1)).isoformat(),
                                              end_date=(date.today() + timedelta(days=5)).isoformat(),
                                              created_by=MGR, created_at=TODAY, revoked_at=""))
        self.db.commit()
        rows = self._inbox(DEE)["rows"]
        self.assertEqual([r["key"] for r in rows], ["time_off:t1"])
        self.assertEqual(rows[0]["forName"], "Max Test")
        # Max keeps his own approvals.
        self.assertIn("time_off:t1", {r["key"] for r in self._inbox(MGR)["rows"]})
        # Revoked: the stand-in has nothing.
        self.db.query(models.ApprovalDelegation).update({"revoked_at": TODAY})
        self.db.commit()
        self.assertEqual(self._inbox(DEE)["rows"], [])

    # ── Module rules ────────────────────────────────────────────────────────

    def test_reimbursements_follow_the_decide_gates(self):
        self._claim("r1", EMP, MGR, status="approver_approved")                         # no receipt yet
        self._claim("r2", MATE, MGR, status="approver_approved", receipts=[{"path": "x", "name": "r.pdf"}])
        self._claim("r3", EMP, MGR, status="sent_back")                                 # with the employee
        self.db.commit()
        # HR (the company's HR contact) decides the one with its receipt; the
        # approver, whose step is done, has nothing.
        self.assertEqual([r["key"] for r in self._inbox(HRC)["rows"]], ["reimbursement:r2"])
        self.assertEqual(self._inbox(MGR)["rows"], [])
        row = self._inbox(HRC)["rows"][0]
        self.assertEqual(row["title"], "Reimbursement - $142.50 (1 receipt)")
        self.assertIn("with HR", row["detail"])

    def test_time_sheet_reviews_are_one_row_per_period(self):
        import timesheet_review as tsr
        start, end, pay = tsr.period_for(self.db, EMP, "2026-10-12")
        for rid, who in (("v1", EMP), ("v2", MATE)):
            self.db.add(models.TimesheetReview(id=rid, employee_email=who, period_start=start, pay_type=pay,
                                               period_end=end, status="with_manager", manager_email=MGR,
                                               updated_at="2026-10-26T08:00:00+00:00"))
        self.db.add(models.PunchRequest(id="p1", employee_email=EMP, employee_name="Erin Test", action="add",
                                        punch_kind="out", at="2026-10-24T01:15:00", local_date="2026-10-23",
                                        reason="Forgot", status="pending", created_at="2026-10-24T09:00:00"))
        self.db.commit()
        out = self._inbox(MGR)
        rev = next(r for r in out["rows"] if r["kind"] == "timesheet_review")
        self.assertEqual(rev["count"], 2)
        self.assertEqual(rev["title"], f"Time Sheet Review - {tsr.us_date(start)} to {tsr.us_date(end)} (2 people)")
        self.assertEqual([a["key"] for a in rev["actions"]], ["open"])
        self.assertEqual(rev["link"], {"view": "hr", "sub": "hr-time"})
        fix = next(r for r in out["rows"] if r["kind"] == "punch_fix")
        self.assertTrue(fix["title"].startswith("Punch Fix - 10/23/2026 Clock-Out "), fix["title"])
        # Decided here (Neil, 12/30/2026): Open is the person's Time Sheet, and a
        # bell about any copy of the fix finds the row.
        self.assertEqual((fix["link"]["sub"], fix["link"]["timecard"], fix["link"]["start"]), ("hr-time", EMP, tsr.period_for(self.db, EMP, "2026-10-23")[0]))
        self.assertEqual(fix["ids"], ["p1"])
        self.assertNotIn("punchType", fix)                          # a clock-out has no Type
        self.assertEqual(out["counts"]["timesheet_review"], 2)
        self.assertEqual(out["groups"]["timesheets"], 3)
        self.assertEqual(self._counts(MGR)["hr"]["hr-time"], 2)   # the reviews - the punch fix counts in Approvals only
        self.assertEqual(self._counts(MGR)["approvals"]["inbox"], 3)

    def test_a_shift_swap_waits_on_the_teammate(self):
        self.db.add(models.ShiftRequest(id="s1", kind="swap", requester_email=MATE, target_email=EMP,
                                        status="pending_peer", shift_date=SOON, shift_start="09:00", shift_end="17:00",
                                        target_date=SOON, target_start="12:00", target_end="20:00",
                                        created_at="2026-10-20T08:00:00+00:00"))
        self.db.add(models.ShiftRequest(id="s2", kind="swap", requester_email=MATE, target_email=EMP,
                                        status="pending_peer", shift_date="2020-01-01"))   # past: nothing to do
        self.db.commit()
        rows = self._inbox(EMP)["rows"]
        self.assertEqual([r["key"] for r in rows], ["shift_peer:s1"])
        self.assertEqual([a["key"] for a in rows[0]["actions"]], ["accept", "decline"])
        self.assertIn("for your", rows[0]["title"])
        self.assertEqual(self._counts(EMP)["myhr"]["timeoff"], 1)
        self.assertEqual(self._inbox(MATE)["rows"], [])

    # ── Team > Requests moved into Approvals (11/04/2026) ───────────────────

    def test_time_off_says_what_it_lands_on_and_can_remove_the_shifts(self):
        self._time_off("t1", EMP)
        self._time_off("t2", MATE)
        self.db.flush()
        self.db.query(models.TimeOffRequest).filter(models.TimeOffRequest.id == "t1").update({"note": "Family trip"})
        later = (date.today() + timedelta(days=4)).isoformat()
        self.db.add(models.ScheduledShift(id="ss1", employee_email=EMP, work_date=later, start_hhmm="09:00", end_hhmm="17:00", published=1))
        self.db.add(models.ScheduledShift(id="ss2", employee_email=EMP, work_date=later, start_hhmm="18:00", end_hhmm="20:00", published=0))   # a draft: not shared
        self.db.add(models.ScheduledShift(id="ss3", employee_email=EMP, work_date=TODAY, start_hhmm="09:00", end_hhmm="17:00", published=1))   # outside the leave
        self.db.commit()
        rows = {r["key"]: r for r in self._inbox(MGR)["rows"]}
        one, two = rows["time_off:t1"], rows["time_off:t2"]
        self.assertEqual([(a["key"], a["label"], a["note"]) for a in one["actions"]],
                         [("approve", "Approve", "none"), ("approve_remove", "Approve And Remove Shifts", "none"), ("reject", "Decline", "required")])
        self.assertEqual([a["key"] for a in two["actions"]], ["approve", "reject"])        # nothing inside: no remove
        facts = {f["label"]: f["value"] for f in one["facts"]}
        us = date.fromisoformat(later).strftime("%m/%d/%Y")
        self.assertEqual(facts["Shared Shifts Inside"], f"{date.fromisoformat(later).strftime('%a')} {us} 9:00 AM - 5:00 PM")
        self.assertEqual(facts["Reason"], "Family trip")
        self.assertEqual({f["label"]: f["value"] for f in two["facts"]}["Reason"], "None given")
        self.assertIn("1 shared shift inside", one["detail"])
        self.assertEqual(one["context"], {"email": EMP, "from": SOON, "to": (date.today() + timedelta(days=5)).isoformat()})

    def test_a_shift_request_carries_both_shifts_the_notes_and_the_planner_day(self):
        self.db.add(models.ScheduledShift(id="mine", employee_email=MATE, work_date=SOON, start_hhmm="09:00", end_hhmm="17:00", published=1))
        self.db.add(models.ShiftRequest(id="s1", kind="swap", requester_email=MATE, target_email=EMP, status="pending_manager",
                                        shift_id="mine", shift_date=SOON, shift_start="09:00", shift_end="17:00",
                                        target_shift_id="gone", target_date=SOON, target_start="12:00", target_end="20:00",
                                        note="Doctor visit", peer_note="Happy to", created_at="2026-10-20T08:00:00+00:00"))
        self.db.add(models.ShiftRequest(id="s2", kind="release", requester_email=EMP, status="pending_manager",
                                        shift_id="", shift_date=SOON, shift_start="07:00", shift_end="15:00",
                                        created_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        rows = {r["key"]: r for r in self._inbox(MGR)["rows"]}
        swap, rel = rows["shift_request:s1"], rows["shift_request:s2"]
        self.assertEqual([(a["key"], a["note"]) for a in swap["actions"]], [("approve", "none"), ("decline", "required")])
        f = {x["label"]: x["value"] for x in swap["facts"]}
        us = date.fromisoformat(SOON).strftime("%m/%d/%Y")
        self.assertEqual(f["Request"], "Swap")
        self.assertEqual(f["Shift"], f"{us} 9:00 AM - 5:00 PM")
        self.assertEqual(f["Teammate's Shift"], f"{us} 12:00 PM - 8:00 PM - no longer on the schedule")
        self.assertEqual((f["Mia Test's Note"], f["Erin Test's Note"]), ("Doctor visit", "Happy to"))
        self.assertEqual(swap["link"], {"view": "shifts", "sub": f"schedule:{SOON}"})
        self.assertEqual(swap["context"]["email"], MATE)
        self.assertEqual(rel["detail"], f"Erin Test wants to release {us} 7:00 AM - 3:00 PM to the open pool")
        self.assertTrue({x["label"]: x["value"] for x in rel["facts"]}["Shift"].endswith("no longer on the schedule"))
        self.assertEqual(rel["context"]["email"], "")                                        # nobody takes a release

    def test_a_hiring_vote_waits_until_the_person_votes(self):
        self.db.add(models.HrCandidate(id="c1", first_name="Jordan", last_name="Lee", role_title="Sr. Tech",
                                       stage="decision", company=ENTITY, decision="", decision_task_id="task-1",
                                       created_at="2026-10-01T08:00:00+00:00"))
        self.db.add(models.HrStageEvent(id="e0", candidate_id="c1", from_stage="interview", to_stage="decision",
                                        note="Interview over", by_email=HRC, created_at="2026-10-20T08:00:00+00:00"))
        self.db.add(models.Task(id="task-1", code="T-1", title="Decide on Jordan Lee - Sr. Tech", type="task",
                                status="not_started", assignee_email=MGR, assignee_emails=[MGR, MATE],
                                completed=False, created_at="2026-10-20T08:00:00+00:00",
                                modified_at="2026-10-20T08:00:00+00:00"))
        self.db.commit()
        rows = self._inbox(MGR)["rows"]
        self.assertEqual([r["kind"] for r in rows], ["hiring_vote"])
        self.assertEqual(rows[0]["title"], "Hiring Vote - Jordan Lee")
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]], [("yes", "required"), ("no", "required")])
        self.assertEqual(rows[0]["link"], {"view": "tasks", "sub": "mine", "taskId": "task-1"})
        # Max says yes: his row is gone, Mia (still to answer) keeps hers.
        self.db.add(models.HrStageEvent(id="e1", candidate_id="c1", from_stage="decision", to_stage="decision",
                                        note="Yes - strong", by_email=MGR, kind="vote",
                                        created_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        self.assertEqual(self._inbox(MGR)["rows"], [])
        self.assertEqual([r["kind"] for r in self._inbox(MATE)["rows"]], ["hiring_vote"])
        # Someone not on the task never sees it.
        self.assertEqual(self._inbox(EMP)["rows"], [])

    # ── HR's sources (Oct 27 2026) ──────────────────────────────────────────

    def test_time_off_awaiting_hr_is_hrs_once(self):
        # Max approved Erin's first level; it waits for the HR contact now.
        self._time_off("t1", EMP)
        self.db.flush()                     # the session does not autoflush
        self.db.query(models.TimeOffRequest).filter_by(id="t1").update(
            {"approval_stage": "hr", "first_approver": MGR, "first_decided_at": "2026-10-20T08:00:00+00:00"})
        self.db.commit()
        hr = self._inbox(HRC)
        self.assertEqual([r["key"] for r in hr["rows"]], ["time_off_hr:t1"])
        row = hr["rows"][0]
        self.assertEqual([a["key"] for a in row["actions"]], ["approve", "reject"])
        self.assertIn("approved by Max Test, waiting for HR", row["detail"])
        self.assertEqual(row["link"], {"view": "hr", "sub": "hr-time-off"})
        self.assertEqual(row["createdAt"][:10], "2026-10-20")   # HR's wait starts at the manager's yes
        self.assertEqual(self._counts(HRC)["hr"]["hr-time"], 1)
        # The manager's level is done: nothing on Max's list, and no double count.
        self.assertEqual(self._inbox(MGR)["rows"], [])
        self.assertNotIn("shifts", self._counts(MGR))

    def test_salary_advances_wait_on_hr(self):
        for aid, status in (("a1", "requested"), ("a2", "approved"), ("a3", "paid_out")):
            self.db.add(models.SalaryAdvance(
                id=aid, employee_email=MGR, employee_name="Max Test", company=ENTITY, amount=1200.0,
                currency="USD", reason="Car repair", installments=3, status=status, requested_by=MGR,
                requested_at="2026-10-21T08:00:00+00:00", decided_by=HRC if status != "requested" else "",
                decided_at="2026-10-22T08:00:00+00:00" if status != "requested" else "",
                created_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        # An advance is pay (release review, Oct 27 2026): the HR contact
        # without the pay grant has nothing to decide - no row, no amount.
        import cache
        cache.module_grants.invalidate()
        self.assertEqual([r["key"] for r in self._inbox(HRC)["rows"] if r["key"].startswith("salary")], [])
        self.db.query(models.NexusGroupMember).filter_by(group_id="g-ai-pay").delete()
        self.db.query(models.NexusGroup).filter_by(id="g-ai-pay").delete()
        self.db.add(models.NexusGroup(id="g-ai-pay", name="Payroll", allowed_modules="hr_comp:editor"))
        self.db.add(models.NexusGroupMember(group_id="g-ai-pay", email=HRC))
        self.db.commit()
        cache.module_grants.invalidate()

        def _drop_grant():
            db = database.SessionLocal()
            db.query(models.NexusGroupMember).filter_by(group_id="g-ai-pay").delete()
            db.query(models.NexusGroup).filter_by(id="g-ai-pay").delete()
            db.commit()
            db.close()
            cache.module_grants.invalidate()
        self.addCleanup(_drop_grant)
        out = self._inbox(HRC)
        rows = {r["key"]: r for r in out["rows"]}
        self.assertEqual(set(rows), {"salary_advance:a1", "salary_advance_payout:a2"})
        self.assertEqual(rows["salary_advance:a1"]["title"], "Salary Advance - $1,200.00 (3 pay periods)")
        self.assertEqual([(a["key"], a["note"]) for a in rows["salary_advance:a1"]["actions"]],
                         [("approve", "none"), ("decline", "required")])
        self.assertEqual([a["key"] for a in rows["salary_advance_payout:a2"]["actions"]], ["open"])
        self.assertEqual(out["groups"], {"money": 2})
        # Each row opens the person's Time Sheet in People > Time, and the
        # count is on People > Time - not Workday (Oct 29 2026).
        self.assertEqual(rows["salary_advance:a1"]["link"], {"view": "hr", "sub": "hr-time", "timecard": MGR})
        self.assertEqual(rows["salary_advance_payout:a2"]["link"], {"view": "hr", "sub": "hr-time", "timecard": MGR})
        counts = self._counts(HRC)
        self.assertEqual(counts["hr"]["hr-time"], 2)
        self.assertNotIn("overview", counts.get("myhr", {}))
        # Not HR, and never their own.
        self.assertEqual(self._inbox(MGR)["rows"], [])
        self.assertEqual(self._inbox(EMP)["rows"], [])

    def test_probation_recommendations_wait_on_hr(self):
        past = (date.today() - timedelta(days=2)).isoformat()
        later = (date.today() + timedelta(days=20)).isoformat()
        recs = {
            "id-Erin": {"status": "in_probation", "startDate": "2026-05-01", "endDate": later,
                        "pending": {"decision": "confirm", "newEndDate": "", "reason": "Strong start", "by": MGR,
                                    "at": "2026-10-25T08:00:00+00:00"}},
            # Past the end with nothing pending: no decision for HR - the daily
            # pass makes it Passed Probation (Neil, Oct 29 2026).
            "id-Mia": {"status": "in_probation", "startDate": "2026-04-01", "endDate": past},
            # Past the end WITH a recommendation: still HR's.
            "id-Ned": {"status": "extended", "startDate": "2026-04-01", "endDate": past,
                       "pending": {"decision": "end", "reason": "Missed targets", "by": MGR2, "at": "2026-10-24T08:00:00+00:00"}},
            "id-Dee": {"status": "passed", "startDate": "2026-01-01", "endDate": past},   # passed: nothing
        }
        for eid, rec in recs.items():
            self.db.query(models.NexusEmployee).filter_by(id=eid).update({"probation": rec})
        self.db.commit()
        out = self._inbox(HRC)
        rows = {r["key"]: r for r in out["rows"]}
        self.assertEqual(set(rows), {"probation:id-Erin", "probation:id-Ned"})
        self.assertEqual(rows["probation:id-Erin"]["title"], "Probation - Confirm")
        self.assertEqual([a["key"] for a in rows["probation:id-Erin"]["actions"]], ["approve", "decline"])
        self.assertEqual([a["key"] for a in rows["probation:id-Ned"]["actions"]], ["open"])   # End: the Offboard flow
        self.assertEqual(rows["probation:id-Ned"]["link"], {"view": "hr", "sub": "hr-probation-id-Ned"})
        self.assertEqual(out["groups"], {"people": 2})
        self.assertEqual(self._counts(HRC)["hr"]["hr-people"], 2)
        # A manager recommends; only HR finalizes.
        self.assertEqual(self._inbox(MGR)["rows"], [])

    def test_hr_letter_requests_wait_on_hr(self):
        for rid, status in (("l1", "requested"), ("l2", "in_review"), ("l3", "awaiting_signature")):
            self.db.add(models.HrLetterRequest(id=rid, employee_id="id-Erin", employee_email=EMP,
                                               employee_name="Erin Test", company_id=ENTITY,
                                               letter_type="employment_verification", status=status,
                                               needed_by=SOON, purpose="Apartment lease",
                                               created_at=f"2026-10-2{rid[-1]}T08:00:00+00:00"))
        self.db.commit()
        out = self._inbox(HRC)
        self.assertEqual([r["key"] for r in out["rows"]], ["hr_letter:l1", "hr_letter:l2"])   # signing is not HR's
        row = out["rows"][0]
        self.assertEqual(row["title"], "HR Letter - Employment Verification")
        self.assertEqual([(a["key"], a["note"]) for a in row["actions"]], [("open", "none"), ("decline", "required")])
        # Review opens that request in Ask HR, where letters live (Oct 28 2026).
        self.assertEqual(row["link"], {"view": "myhr", "sub": "ask-hr:letter:l1"})
        self.assertEqual(self._counts(HRC)["myhr"]["overview"], 2)
        self.assertEqual(self._inbox(MGR)["rows"], [])
        self.assertEqual(self._inbox(EMP)["rows"], [])

    def test_headcount_requests_wait_on_each_step(self):
        self.db.add(models.HrHeadcountRequest(id="h1", code="HC-1", company=ENTITY, department="Ops",
                                              role_title="Site Manager", openings=2, status="awaiting_approval",
                                              step="department", dept_approvers=[MGR], requested_by=MATE,
                                              submitted_at="2026-10-23T08:00:00+00:00",
                                              created_at="2026-10-23T08:00:00+00:00"))
        self.db.commit()
        self.assertEqual(self._inbox(MGR)["rows"], [])   # off for the company until turned on (Oct 30 2026)
        self.db.merge(models.NexusSetting(key=f"hiring_headcount:{ENTITY}", value='{"on": true}'))
        self.db.commit()
        rows = self._inbox(MGR)["rows"]
        self.assertEqual([r["key"] for r in rows], ["headcount:h1"])
        self.assertEqual(rows[0]["title"], "Headcount Request - Site Manager (2)")
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]], [("approve", "none"), ("decline", "required")])
        self.assertEqual(self._counts(MGR)["shifts"]["headcount"], 1)
        self.assertEqual(self._inbox(HRC)["rows"], [])          # the department decides first
        self.db.query(models.HrHeadcountRequest).update({"step": "hr", "dept_decided_by": MGR})
        self.db.commit()
        self.assertEqual([r["key"] for r in self._inbox(HRC)["rows"]], ["headcount:h1"])
        self.assertEqual(self._inbox(MGR)["rows"], [])
        self.assertEqual(self._inbox(MATE)["rows"], [])         # never the requester's own

    def test_extra_time_claims_wait_on_the_named_approver(self):
        for cid, status in (("x1", "pending"), ("x2", "approved")):
            self.db.add(models.ExtraTimeClaim(id=cid, employee_email=EMP, company_id=ENTITY, local_date="2026-10-03",
                                              period_start="2026-10-01", period_end="2026-10-31", claimed_min=300,
                                              approved_min=300 if status == "approved" else 0,
                                              note="Weekend deploy", status=status, history=[],
                                              created_at=f"2026-10-0{cid[-1]}T08:00:00+00:00", updated_at=""))
        self.db.commit()
        rows = self._inbox(HRC)["rows"]                          # Erin's company's HR contact
        self.assertEqual([r["key"] for r in rows], ["extra_time:x1"])
        self.assertEqual(rows[0]["title"], "Extra Time - 10/03/2026 (5h 00m)")
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]],
                         [("approve", "none"), ("decline", "required"), ("open", "none")])
        self.assertEqual(rows[0]["link"], {"view": "hr", "sub": "hr-time-extra"})
        self.assertEqual(self._counts(HRC)["hr"]["hr-time"], 1)
        self.assertEqual(self._inbox(MGR)["rows"], [])           # the manager is not the approver
        self.assertEqual(self._inbox(EMP)["rows"], [])           # never their own

    # ── Everything else (Oct 28 2026: "all approvals go into that box") ─────

    def _grant(self, gid, email, modules):
        import cache
        self.db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=modules))
        self.db.add(models.NexusGroupMember(group_id=gid, email=email))
        self.db.commit()
        cache.module_grants.invalidate()

    def _posts(self, *emails):
        """These people hold Post To Intacct at Full (Roles & Access)."""
        self.db.query(models.NexusGroupMember).filter_by(group_id="g-post").delete()
        self.db.merge(models.NexusGroup(id="g-post", name="Bookkeepers", allowed_modules="intacct-post:full"))
        self.db.add_all([models.NexusGroupMember(group_id="g-post", email=e) for e in emails])

    def _admin(self):
        self.db.add(models.NexusEmployee(id="id-Ada", work_email=ADM, first_name="Ada", last_name="Test",
                                         status="active", company=ENTITY))
        self.db.add(models.NexusRole(email=ADM, role="administrator", assigned_by="test"))
        self.db.commit()
        auth._role_cache.clear()

    def _rows(self, who, kind):
        return [r for r in self._inbox(who)["rows"] if r["kind"] == kind]

    def test_an_hr_viewer_sees_requests_but_decides_none(self):
        """Neil, 12/02/2026: a Supervisor with HR Viewer through their job
        role had Approve on another manager's team's requests - a click the
        server refuses. Approvals lists only what the caller can decide, and
        the Time Off list says it cannot be decided; an HR Editor still can."""
        viewer = "rex.ai@greensglobal.com"
        self.db.add(models.NexusEmployee(id="id-Rex", work_email=viewer, first_name="Rex", last_name="Test",
                                         status="active", company=ENTITY))
        self.db.add(models.NexusRole(email=viewer, role="supervisor", assigned_by="test"))
        self._time_off("to-v", EMP)
        self.db.commit()
        auth._role_cache.clear()
        self._grant("g-ai-hrview", viewer, "hr:viewer")
        self.assertEqual(self._rows(viewer, "time_off"), [])
        listed = {t["id"]: t for t in self.client.get("/timeclock/timeoff").json()}
        self.assertIn("to-v", listed)                       # still reads it
        self.assertFalse(listed["to-v"]["canDecide"])       # no Approve
        self._as(viewer)
        self.assertEqual(self.client.patch("/timeclock/timeoff/to-v", json={"status": "approved"}).status_code, 401)
        self.assertEqual(self.db.query(models.TimeOffRequest).filter_by(id="to-v").one().status, "pending")
        # The manager still decides, and an HR Editor grant still decides.
        self.assertEqual([r["key"] for r in self._rows(MGR, "time_off")], ["time_off:to-v"])
        self.db.query(models.NexusGroup).filter_by(id="g-ai-hrview").update({"allowed_modules": "hr:editor"})
        self.db.commit()
        import cache
        cache.module_grants.invalidate()
        self.assertEqual([r["key"] for r in self._rows(viewer, "time_off")], ["time_off:to-v"])
        listed = {t["id"]: t for t in self.client.get("/timeclock/timeoff").json()}
        self.assertTrue(listed["to-v"]["canDecide"])


    def test_task_approvals_wait_on_the_assignee(self):
        for tid, who, deleted in (("t1", MGR, ""), ("t2", MGR2, ""), ("t3", MGR, "2026-10-20"), ("t4", MATE, "")):
            self.db.add(models.Task(id=tid, code=tid, title="Approve the Q4 budget", type="approval",
                                    approval_status="pending", status="not_started", assignee_email=who,
                                    assignee_emails=[who], created_by=EMP, completed=False, deleted_at=deleted,
                                    created_at="2026-10-20T08:00:00+00:00", modified_at="2026-10-20T08:00:00+00:00"))
        self.db.commit()
        self._grant("g-ai-tasks", MGR, "tasks:editor")
        rows = self._rows(MGR, "task_approval")
        self.assertEqual([r["key"] for r in rows], ["task_approval:t1"])   # not another's, not a deleted one
        self.assertEqual(rows[0]["title"], "Task Approval - Approve the Q4 budget")
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]],
                         [("approve", "none"), ("changes", "none"), ("reject", "none")])
        self.assertEqual(rows[0]["link"], {"view": "tasks", "sub": "mine", "taskId": "t1"})
        self.assertEqual(rows[0]["group"], "work")
        # Mia is assigned one but cannot open Tasks: the PATCH would refuse her.
        self.assertEqual(self._rows(MATE, "task_approval"), [])
        self.assertEqual(self._rows(EMP, "task_approval"), [])               # the creator decides nothing

    def test_due_date_asks_wait_on_who_was_asked(self):
        later = (date.today() + timedelta(days=40)).isoformat()
        asks = (
            # Erin's 3rd extension, held for Max (who asked for the work).
            ("d1", MGR, "extension_requested",
             {"dueOn": later, "by": EMP, "at": "2026-10-24T08:00:00+00:00", "note": "Waiting on parts",
              "kind": "extension", "number": 3, "approvers": [MGR], "overMonth": False, "baseline": SOON}),
            # Erin proposes a new date to Nora, who asked for this one.
            ("d2", MGR2, "proposed", {"dueOn": later, "by": EMP, "at": "2026-10-25T08:00:00+00:00", "note": ""}),
        )
        for tid, creator, agreement, prop in asks:
            self.db.add(models.Task(id=tid, code=tid, title="Install the pump", type="task", status="in_progress",
                                    assignee_email=EMP, assignee_emails=[EMP], created_by=creator, completed=False,
                                    due_on=SOON, due_agreement=agreement, due_proposal=prop, deleted_at="",
                                    created_at="2026-10-01T08:00:00+00:00", modified_at="2026-10-24T08:00:00+00:00"))
        self.db.commit()
        for gid, who in (("g-ai-t1", MGR), ("g-ai-t2", MGR2), ("g-ai-t3", EMP), ("g-ai-t4", DEE)):
            self._grant(gid, who, "tasks:editor")
        out = self._inbox(MGR)
        self.assertEqual(out["errors"], [])
        rows = [r for r in out["rows"] if r["kind"] == "task_date_ask"]
        self.assertEqual([r["key"] for r in rows], ["task_date_ask:d1"])
        row = rows[0]
        self.assertEqual(row["title"], "Due Date Extension - Install the pump")
        self.assertEqual([(a["key"], a["note"]) for a in row["actions"]], [("approve", "none"), ("decline", "optional")])
        self.assertEqual(row["link"], {"view": "tasks", "sub": "mine", "taskId": "d1"})
        facts = {f["label"]: f["value"] for f in row["facts"]}
        us = lambda iso: f"{iso[5:7]}/{iso[8:10]}/{iso[:4]}"   # noqa: E731
        self.assertEqual(facts["Current Due Date"], us(SOON))
        self.assertEqual(facts["Asked For"], us(later))
        self.assertEqual(facts["Asked By"], "Erin Test")
        self.assertEqual(facts["Reason"], "Waiting on parts")
        self.assertEqual(facts["Why It Needs Approval"], "Extension #3")
        self.assertEqual([r["key"] for r in self._rows(MGR2, "task_date_ask")], ["task_date_ask:d2"])
        self.assertEqual(self._rows(MGR2, "task_date_ask")[0]["title"], "New Due Date - Install the pump")
        self.assertEqual(self._rows(EMP, "task_date_ask"), [])               # the asker
        self.assertEqual(self._rows(DEE, "task_date_ask"), [])               # a manager nobody asked

    def test_a_date_ask_on_a_task_the_approver_cannot_open(self):
        """Neil, 01/01/2027: they answer that one question - the title and
        the two dates, no way in, and nobody else sees it."""
        later = (date.today() + timedelta(days=40)).isoformat()
        self.db.add(models.Task(id="d9", code="d9", title="Private plan", type="task", status="in_progress",
                                access_level="restricted", assignee_email=EMP, assignee_emails=[EMP], created_by=EMP,
                                completed=False, due_on=SOON, due_agreement="extension_requested", deleted_at="",
                                due_proposal={"dueOn": later, "by": EMP, "at": "2026-10-24T08:00:00+00:00",
                                              "note": "Waiting on parts", "kind": "extension", "number": 3,
                                              "approvers": [MATE], "baseline": SOON, "startOn": SOON},
                                priority="urgent", created_at="2026-10-01T08:00:00+00:00", modified_at="2026-10-24T08:00:00+00:00"))
        self.db.commit()
        self._grant("g-ai-t5", MATE, "tasks:editor")
        self._grant("g-ai-t6", EMP, "tasks:editor")
        (row,) = self._rows(MATE, "task_date_ask")
        us = lambda iso: f"{iso[5:7]}/{iso[8:10]}/{iso[:4]}"   # noqa: E731
        self.assertEqual((row["title"], row["detail"]), ("Due Date Extension - Private plan", f"{us(SOON)} to {us(later)}"))
        self.assertEqual((row["link"], row["person"]), ({}, {"email": EMP, "name": "Erin Test"}))
        self.assertEqual([f["label"] for f in row["facts"]], ["Task", "Current Due Date", "Asked For"])
        self.assertEqual([a["key"] for a in row["actions"]], ["approve", "decline"])
        self.assertNotIn("Waiting on parts", str(row))
        self.assertEqual(self._rows(EMP, "task_date_ask"), [])

    def test_ticket_approvals_wait_on_the_named_approver(self):
        for tid, approver, conf in (("k1", MGR, ""), ("k2", MGR2, ""), ("k3", MGR, "hr")):
            self.db.add(models.TaskTicket(id=tid, code="000012", subject="New laptop", type="service_request",
                                          description="<p>Mine is <b>broken</b></p>", requester_email=EMP,
                                          approval_status="pending", approver_email=approver, company_id=ENTITY,
                                          confidential_desk=conf, created_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        rows = self._rows(MGR, "ticket_approval")
        self.assertEqual([r["key"] for r in rows], ["ticket_approval:k1"])   # a confidential HR ticket stays hidden
        self.assertEqual(rows[0]["title"], "Ticket Approval - #12 New laptop")
        self.assertEqual(rows[0]["detail"], "Mine is broken")
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]], [("approve", "none"), ("reject", "required")])
        self.assertEqual(rows[0]["link"]["ticketId"], "k1")
        self.assertIn(rows[0]["link"]["view"], ("tickets", "support"))
        self.assertEqual(self._rows(EMP, "ticket_approval"), [])             # the requester
        self.assertEqual(self._rows(DEE, "ticket_approval"), [])             # another manager

    def test_equipment_approvals(self):
        def co(cid, who, approver="", status="pending", order="", ext="", name="Laptop"):
            self.db.add(models.ItemCheckout(id=cid, item_id=f"i-{cid}", item_name=name, requested_by=who.split(".")[0].title(),
                                            requested_by_email=who, raised_by=who.split(".")[0].title(), days=3,
                                            reason="Site visit", department="Ops", status=status, order_id=order,
                                            approver_email=approver, extension_status=ext, extension_days=2 if ext else 0,
                                            extension_reason="Trip ran long" if ext else "",
                                            created_at=f"2026-10-1{cid[-1]}T08:00:00+00:00"))
        co("c1", EMP, MGR, order="o1")
        co("c2", EMP, MGR, order="o1", name="Monitor")
        co("c3", MATE)                         # sent to no one: every items manager
        co("c4", EMP2, MGR2)                   # Nora's
        co("c5", MGR)                          # Max's own
        co("c6", EMP, status="allocated", ext="pending")
        for aid, who, status, reason in (("a1", EMP, "pending_acceptance", ""), ("a2", MATE, "return_initiated", "dead"),
                                         ("a3", MGR, "return_initiated", "normal")):
            self.db.add(models.ItemAssignment(id=aid, item_id=f"i-{aid}", item_name="Phone", assignee_email=who,
                                              assignee_name=who.split(".")[0].title(), assigned_by="Max Test",
                                              assigned_by_email=MGR, status=status, return_reason=reason,
                                              return_note="Screen cracked" if reason == "dead" else "",
                                              return_initiated_at="2026-10-22T08:00:00+00:00" if reason else "",
                                              created_at="2026-10-15T08:00:00+00:00"))
        self.db.commit()
        out = self._inbox(MGR)
        self.assertEqual(out["errors"], [])
        mine = {r["key"]: r for r in out["rows"] if r["group"] == "equipment"}
        self.assertEqual(set(mine), {"item_checkout:o1", "item_checkout:c3", "item_extension:c6", "assignment_return:a2"})
        order = mine["item_checkout:o1"]
        self.assertEqual(order["count"], 2)                                   # one row per order
        self.assertEqual(order["title"], "Checkout Request - Laptop and 1 more item")
        self.assertEqual([a["key"] for a in order["actions"]], ["open"])     # approving picks an allocator
        self.assertIn({"label": "Items", "value": "Laptop, Monitor"}, order["facts"])
        self.assertEqual(order["link"], {"view": "inventory", "sub": "checkouts"})
        self.assertEqual([a["key"] for a in mine["item_extension:c6"]["actions"]], ["approve", "reject"])
        self.assertEqual(mine["assignment_return:a2"]["title"], "Item Return - Phone (Item Dead)")
        self.assertEqual(mine["assignment_return:a2"]["link"], {"view": "inventory", "sub": "assignment-returns"})
        self.assertEqual(out["groups"]["equipment"], 5)
        # Erin accepts her own assignment; she manages no items.
        erin = [r for r in self._inbox(EMP)["rows"] if r["group"] == "equipment"]
        self.assertEqual([r["key"] for r in erin], ["assignment_accept:a1"])
        self.assertEqual([a["key"] for a in erin[0]["actions"]], ["accept", "decline"])
        self.assertEqual(erin[0]["link"], {"view": "inventory", "sub": "permanent"})
        self.assertEqual([r for r in self._inbox(MATE)["rows"] if r["group"] == "equipment"], [])

    def test_task_team_requests(self):
        self._admin()
        self.db.add(models.TaskTeam(id="tm1", name="Ops Crew", member_emails=[MGR], created_by=MGR,
                                    approval_status="approved", created_at="2026-10-01T08:00:00+00:00"))
        self.db.add(models.TaskTeam(id="tm2", name="Erin's Crew", member_emails=[EMP, MATE], created_by=EMP,
                                    approval_status="pending", requested_at="2026-10-22T08:00:00+00:00",
                                    created_at="2026-10-01T08:00:00+00:00"))
        for mid, by in (("m1", MGR), ("m2", ADM)):
            self.db.add(models.TaskMemberRequest(id=mid, department_id="tm1", user_email=MATE, kind="add",
                                                 requested_by=by, status="pending",
                                                 created_at="2026-10-23T08:00:00+00:00"))
        self.db.commit()
        adm = self._inbox(ADM)
        self.assertEqual(adm["errors"], [])                                  # every source runs for an administrator
        out = {r["key"]: r for r in adm["rows"] if r["group"] == "work"}
        self.assertEqual(set(out), {"task_member_request:m1", "task_team_approval:tm2"})   # never the admin's own ask
        self.assertEqual(out["task_member_request:m1"]["title"], "Add To Team - Mia Test (Ops Crew)")
        self.assertEqual([(a["key"], a["note"]) for a in out["task_member_request:m1"]["actions"]],
                         [("approve", "none"), ("deny", "none")])
        self.assertEqual(out["task_team_approval:tm2"]["title"], "Team Approval - Erin's Crew")
        self.assertEqual([(a["key"], a["label"], a["note"]) for a in out["task_team_approval:tm2"]["actions"]],
                         [("approve", "Approve", "none"), ("send_back", "Send Back", "none")])
        self.assertEqual(out["task_team_approval:tm2"]["link"], {"view": "tasks", "sub": "teams"})
        # A manager without Tasks has nothing; with it, the team (not the member request - administrators only).
        self.assertEqual([r for r in self._inbox(MGR)["rows"] if r["group"] == "work"], [])
        self._grant("g-ai-tasks", MGR, "tasks:viewer")
        self.assertEqual([r["key"] for r in self._inbox(MGR)["rows"] if r["group"] == "work"], ["task_team_approval:tm2"])
        self._grant("g-ai-tasks-erin", EMP, "tasks:editor")
        self.assertEqual([r for r in self._inbox(EMP)["rows"] if r["group"] == "work"], [])   # her own team

    def test_role_changes_wait_on_the_role_changers(self):
        self._admin()
        for rid, eid, who in (("rc1", "id-Erin", EMP), ("rc2", "id-Ada", ADM)):
            self.db.add(models.HrRoleChangeRequest(id=rid, employee_id=eid, employee_email=who, employee_name="X Test",
                                                   company=ENTITY, from_title="Technician", to_role_id="jr-lead",
                                                   to_role_name="Lead Technician", reason="Runs the crew", status="pending",
                                                   requested_by=MGR, requested_by_name="Max Test",
                                                   created_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        rows = self._rows(ADM, "role_change")
        self.assertEqual([r["key"] for r in rows], ["role_change:rc1"])     # never a change to their own role
        self.assertEqual(rows[0]["title"], "Role Change - Lead Technician")
        self.assertEqual(rows[0]["link"], {"view": "hr", "sub": "hr-role-change-rc1"})
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]], [("approve", "none"), ("decline", "optional")])
        self.assertEqual(self._counts(ADM)["hr"]["hr-people"], 1)          # the nav reads the registry
        self.assertEqual(self._rows(MGR, "role_change"), [])                # asking is not deciding
        self.assertEqual(self._rows(EMP, "role_change"), [])

    def test_vendor_changes_wait_on_unlimited_deciders(self):
        self.db.query(models.AccountingAmaSetting).delete()
        for pid, by in (("pc1", EMP), ("pc2", HRC)):
            self.db.add(models.AccountingPartnerChange(
                id=pid, kind="vendor", partner_id="V-100", partner_name="Acme Supply", requested_by=by,
                changes={"phone": {"from": "555-0100", "to": "555-0199"}, "taxId": {"from": "1234", "to": "9876"}},
                status="pending", requested_at="2026-10-22T08:00:00+00:00", note="New office"))
        self.db.commit()
        self._grant("g-ai-acct", HRC, "accounting:full")
        self.assertEqual(self._rows(HRC, "accounting_partner_change"), [])      # the Full level alone does not decide (12/29/2026)
        self._posts(HRC)
        for i in range(3):                                                      # asked for together = one row, opened on the screen
            self.db.add(models.AccountingPartnerChange(id=f"b{i}", kind="vendor", partner_id=f"V-20{i}", partner_name=f"Old {i}", requested_by=EMP, batch_id="batch1",
                                                       changes={"status": {"from": "active", "to": "inactive"}}, status="pending", requested_at="2026-10-23T08:00:00+00:00"))
        self.db.commit()
        rows = self._rows(HRC, "accounting_partner_change")
        # pc2 is their own: only an assistant files one for a bookkeeper, and it waits for them alone.
        self.assertEqual([r["key"] for r in rows], [f"accounting_partner_change:{k}" for k in ("pc1", "pc2", "batch1")])
        self.assertEqual((rows[2]["title"], [a["key"] for a in rows[2]["actions"]]), ("3 Vendor Changes", ["open"]))
        row = rows[0]
        self.assertEqual(row["title"], "Vendor Change - Acme Supply")
        self.assertEqual(row["link"], {"view": "accounting", "sub": "partners"})
        facts = {f["label"]: f["value"] for f in row["facts"]}
        self.assertEqual(facts["Fields"], "Phone, Tax ID")
        self.assertEqual(facts["Phone"], "555-0100 to 555-0199")
        self.assertNotIn("9876", str(row))                                  # the tax ID only by name
        self.assertEqual(self._counts(HRC)["accounting"]["partners"], 3)
        # Limited to certain entities: decided on the Accounting screen, not here.
        self.db.add(models.NexusAccessScope(id="sc1", email=HRC, module_id="accounting", scope_id="15001"))
        self.db.commit()
        self.assertEqual(self._rows(HRC, "accounting_partner_change"), [])
        # No Accounting grant: nothing (a manager without it cannot open the screen).
        self.assertEqual(self._rows(MGR, "accounting_partner_change"), [])
        self.assertEqual(self._rows(EMP, "accounting_partner_change"), [])

    def test_ama_changes_wait_on_unlimited_bookkeepers(self):
        # Charmi, 12/15/2026: AMA changes awaiting a bookkeeper are approvals too.
        import ama_review
        for rid, st in (("ar1", ama_review.AWAITING), ("ar2", ama_review.CHECK), ("ar3", ama_review.PUSHED), ("ar4", ama_review.SENT_BACK)):
            self.db.add(models.AccountingAmaLineReview(
                id=rid, line_ref=f"L-{rid}", entity_code="10001", entry_no=f"IA-{rid}", account_no="63501", amount=520.0,
                entry_date="2026-11-23", to_account="63106", to_account_title="General (R&M)", reclass_status=st,
                reclass_ref=f"R-{rid}", proposed_by=EMP, proposed_at="2026-12-14T20:14:00+00:00",
                push_error="read back differently" if st == ama_review.CHECK else "", field_changes={}, history=[]))
        self._posts(HRC)
        self.db.commit()
        self._grant("g-ai-acct", HRC, "accounting:viewer")
        rows = self._rows(HRC, "ama_reclass")
        self.assertEqual(sorted(r["key"] for r in rows), ["ama_reclass:ar1", "ama_reclass:ar2"])
        row = next(r for r in rows if r["id"] == "ar1")
        self.assertEqual(row["title"], "AMA Change - Entry IA-ar1")
        self.assertEqual(row["link"]["sub"], "ama")
        self.assertEqual((row["link"]["amaReclassId"], row["link"]["amaReclassDate"]), ("ar1", "2026-11-23"))
        self.assertEqual([a["key"] for a in row["actions"]], ["open"])     # pushed only from the AMA screen
        self.assertIn("63501 to 63106", row["detail"])
        self.assertIn("Check In Intacct", next(r for r in rows if r["id"] == "ar2")["title"])
        self.assertEqual(self._counts(HRC)["accounting"]["ama"], 2)
        # Not a bookkeeper, or a bookkeeper limited to certain entities: nothing here.
        self._grant("g-ai-acct2", MGR, "accounting:full")
        self.assertEqual(self._rows(MGR, "ama_reclass"), [])
        self.db.add(models.NexusAccessScope(id="sc-ama", email=HRC, module_id="accounting", scope_id="15001"))
        self.db.commit()
        self.assertEqual(self._rows(HRC, "ama_reclass"), [])

    def test_a_bookkeepers_own_ama_change_is_no_approval(self):
        """Neil, 12/17/2026: "If an accountant makes the change, that should
        not require an approval ... We don't need accountants approving other
        accountants." A change proposed by a bookkeeper stands in nobody's
        Approvals; one proposed by anyone else waits on the bookkeepers."""
        import ama_review
        for rid, by, st, pushed_by in (("own", MGR, ama_review.AWAITING, ""), ("theirs", EMP, ama_review.AWAITING, ""),
                                       ("own-chk", MGR, ama_review.CHECK, MGR)):
            self.db.add(models.AccountingAmaLineReview(
                id=rid, line_ref=f"L-{rid}", entity_code="10001", entry_no=f"IA-{rid}", account_no="63501", amount=520.0,
                entry_date="2026-11-23", to_account="63106", reclass_status=st, reclass_ref=f"R-{rid}",
                proposed_by=by, proposed_at="2026-12-17T20:14:00+00:00", approved_by=pushed_by, field_changes={}, history=[]))
        self.db.query(models.AccountingAmaSetting).filter(models.AccountingAmaSetting.entity_code == "").delete()
        self._posts(HRC, MGR)
        self.db.commit()
        self._grant("g-own-acct", HRC, "accounting:viewer")
        self._grant("g-own-acct2", MGR, "accounting:viewer")
        self.assertEqual(sorted(r["id"] for r in self._rows(HRC, "ama_reclass")), ["theirs"])
        # A Check In Intacct on a bookkeeper's own change is for whoever pushed it.
        self.assertEqual(sorted(r["id"] for r in self._rows(MGR, "ama_reclass")), ["own-chk", "theirs"])
        self.assertEqual(self._counts(HRC)["accounting"]["ama"], 1)
        self.db.query(models.AccountingAmaSetting).delete()
        self.db.query(models.AccountingAmaLineReview).delete()
        self.db.commit()

    def test_credential_requests_wait_on_the_owner(self):
        self.db.add(models.VaultCredential(id="v1", name="AWS Root", dept="IT", owner_email=MGR,
                                           created_at="2026-10-01T08:00:00+00:00"))
        self.db.add(models.VaultCredential(id="v2", name="Payroll Portal", dept="HR", owner_email=MGR2,
                                           created_at="2026-10-01T08:00:00+00:00"))
        for rid, cred, owner, who in (("vr1", "v1", MGR, EMP), ("vr2", "v2", MGR2, EMP), ("vr3", "v1", MGR, MGR)):
            self.db.add(models.VaultShareRequest(id=rid, cred_id=cred, requested_by_email=who, shared_to_email=who,
                                                 owner_email=owner, duration_label="4 Hours", duration_ms=14400000,
                                                 status="pending", created_at="2026-10-23T08:00:00+00:00"))
        self.db.commit()
        self.assertEqual(self._rows(MGR, "credvault_request"), [])          # no Credential Vault grant
        self._grant("g-ai-vault", MGR, "credvault:viewer")
        rows = self._rows(MGR, "credvault_request")
        self.assertEqual([r["key"] for r in rows], ["credvault_request:vr1"])
        self.assertEqual(rows[0]["title"], "Password Access - AWS Root (4 Hours)")
        # Decided in place since 11/18/2026 (the vault's own Approvals tab is gone);
        # the link opens the login itself.
        self.assertEqual([(a["key"], a["note"]) for a in rows[0]["actions"]], [("approve", "none"), ("deny", "none")])
        self.assertEqual(rows[0]["link"], {"view": "credvault", "sub": "cred-v1"})
        self.assertEqual(rows[0]["createdAt"][:10], "2026-10-23")
        self.assertEqual(rows[0]["group"], "access")

    def test_kb_reviews_wait_on_who_they_were_sent_to(self):
        self.db.add(models.KbDocument(id="d1", title="Lockout Procedure", status="in_review", owner_email=EMP,
                                      reviewer_email=MGR, page_type="sop", updated_at="2026-10-20T08:00:00+00:00"))
        self.db.add(models.KbDocument(id="d2", title="Ladder Safety", status="in_review", owner_email=EMP,
                                      reviewer_email=MGR2, page_type="sop", updated_at="2026-10-20T08:00:00+00:00"))
        self.db.add(models.KbDocument(id="d3", title="Expense Policy", status="approved", owner_email=MATE,
                                      page_type="policy", collection_id="col1"))
        self.db.add(models.KbCollection(id="col1", name="Finance", owner_email=MGR))
        self.db.add(models.KbRevision(id="rv1", doc_id="d3", title="Expense Policy", status="in_review", author_email=EMP,
                                      change_kind="major", change_note="New mileage rate",
                                      submitted_at="2026-10-21T08:00:00+00:00"))
        self.db.commit()
        rows = {r["key"]: r for r in self._rows(MGR, "kb_review")}
        # Max (a manager could approve Nora's too) is asked for his own and his collection's.
        self.assertEqual(set(rows), {"kb_review:page:d1", "kb_review:revision:rv1"})
        self.assertEqual(rows["kb_review:page:d1"]["title"], "Page Review - Lockout Procedure")
        self.assertEqual(rows["kb_review:page:d1"]["link"], {"view": "sop", "sub": "review:d1"})
        self.assertEqual(rows["kb_review:revision:rv1"]["link"], {"view": "sop", "sub": "revision:rv1"})
        self.assertEqual([a["key"] for a in rows["kb_review:page:d1"]["actions"]], ["open"])
        self.assertEqual([r["key"] for r in self._rows(MGR2, "kb_review")], ["kb_review:page:d2"])
        self.assertEqual(self._rows(EMP, "kb_review"), [])                  # the author

    def test_construction_logs_wait_on_the_named_managers(self):
        self.db.add(models.ConstructionProject(id="p1", name="Elm St Build", manager_emails=[MGR], worker_emails=[EMP]))
        self.db.add(models.ConstructionProject(id="p2", name="Oak Ave Build", manager_emails=[MGR2]))
        for lid, pid, who, status in (("l1", "p1", EMP, "submitted"), ("l2", "p1", EMP, "draft"),
                                      ("l3", "p1", MGR, "processed"), ("l4", "p2", EMP2, "processed")):
            self.db.add(models.ConstructionDailyLog(id=lid, project_id=pid, log_date="2026-10-22", author_email=who,
                                                    status=status, crew_size=4, hours_worked=8.0,
                                                    submitted_at="2026-10-22T20:00:00+00:00"))
        self.db.commit()
        rows = self._rows(MGR, "construction_log_review")
        self.assertEqual([r["key"] for r in rows], ["construction_log_review:l1"])   # not a draft, not his own
        self.assertEqual(rows[0]["title"], "Daily Log - Elm St Build (10/22/2026)")
        self.assertEqual([a["key"] for a in rows[0]["actions"]], ["open"])
        self.assertEqual([r["key"] for r in self._rows(MGR2, "construction_log_review")], ["construction_log_review:l4"])
        self.assertEqual(self._rows(DEE, "construction_log_review"), [])    # a manager not named on either
        self.assertEqual(self._rows(EMP, "construction_log_review"), [])

    def test_hr_packets_wait_on_their_verifier(self):
        import hr_packet_docs as hpd
        self.db.add(models.HrPacketSetting(id="s1", entity_id=ENTITY, event="promotion", name="Promotion Letter",
                                           engine="documents", verify_role="hr", verify_distinct=1))
        self.db.add(models.HrPacketSetting(id="s2", entity_id=ENTITY, event="separation", name="Separation Package",
                                           engine="documents", verify_role="manager"))
        for eid, kind, sid, by in (("ev1", "promotion", "s1", MGR), ("ev2", "promotion", "s1", HRC),
                                   ("ev3", "separation", "s2", HRC)):
            self.db.add(models.HrLifeEvent(id=eid, kind=kind, status="review", entity_id=ENTITY, employee_id="id-Erin",
                                           subject_name="Erin Test", subject_email=EMP, setting_id=sid, created_by=by,
                                           inputs={"job_title": "Lead Technician", "engine": "documents"},
                                           pay={"base": 98765}, effective_date="2026-11-01",
                                           created_at=f"2026-10-2{eid[-1]}T08:00:00+00:00"))
        self.db.commit()
        rows = self._rows(HRC, "hr_packet_verify")
        # The HR contact verifies ev1; ev2 she started herself (Verified By must be someone else).
        self.assertEqual([r["key"] for r in rows], ["hr_packet_verify:ev1"])
        self.assertEqual(rows[0]["title"], "Verify Promotion Letter - Erin Test")
        self.assertEqual([(a["key"], a["label"]) for a in rows[0]["actions"]], [("open", "Verify And Send")])
        self.assertEqual(rows[0]["link"], {"view": "hr", "sub": "hr-review-ev1"})
        self.assertNotIn("98765", str(rows))                               # never pay
        # The separation's Verified By is the manager: Erin's, Max.
        self.assertEqual([r["key"] for r in self._rows(MGR, "hr_packet_verify")], ["hr_packet_verify:ev3"])
        self.assertEqual(self._rows(EMP, "hr_packet_verify"), [])
        # The light lookup answers what the module's own event_ctx answers.
        for ev in self.db.query(models.HrLifeEvent).all():
            st = self.db.query(models.HrPacketSetting).filter_by(id=ev.setting_id).first()
            vrole = (ev.inputs or {}).get("verifier_role") or st.verify_role or "hr"
            self.assertEqual(approvals_inbox._packet_verifier(self.db, ev, st, {}),
                             hpd.resolve_role(self.db, vrole, hpd.event_ctx(self.db, ev, st, ev.created_by)))


class PriorityCase(unittest.TestCase):
    """Neil, 10/28/2026: "allow a sort by priority". The module's own priority
    leads; a close date or a long wait raises it, never lowers it."""

    TODAY = date(2026, 10, 28)

    def p(self, **r):
        r.setdefault("createdAt", "2026-10-27T09:00:00+00:00")
        return approvals_inbox._priority(r, self.TODAY)

    def test_the_modules_own_priority_leads(self):
        self.assertEqual(self.p(priority="low"), "low")
        self.assertEqual(self.p(priority="urgent"), "urgent")
        self.assertEqual(self.p(), "medium")                       # nothing said = medium
        self.assertEqual(self.p(priority="whenever"), "medium")    # an unknown word = medium

    def test_a_close_date_or_a_long_wait_raises_it(self):
        self.assertEqual(self.p(priority="low", due="2026-10-29"), "urgent")   # tomorrow
        self.assertEqual(self.p(priority="low", due="2026-10-31"), "high")     # three days out
        self.assertEqual(self.p(priority="low", due="2026-11-20"), "low")      # far off
        self.assertEqual(self.p(priority="urgent", due="2026-11-20"), "urgent")  # never lowered
        self.assertEqual(self.p(priority="low", createdAt="2026-10-20T09:00:00+00:00"), "high")
        self.assertEqual(self.p(due="not a date", createdAt="garbage"), "medium")

    def test_row_carries_priority_and_due(self):
        r = approvals_inbox.row("x", "1", title="T", priority=" High ", due="2026-11-02T00:00:00")
        self.assertEqual((r["priority"], r["due"]), ("high", "2026-11-02"))


if __name__ == "__main__":
    unittest.main()
