"""Due-date accountability (Neil, Sep 24) - task_due.py.

Worth pinning: what counts as an extension (only a LATER date replacing an
AGREED one - never the first date, an earlier date, a cleared date, or a
target the assignee never confirmed), that every write path logs the move, the
requester/assignee negotiation, the manager bell on the 3rd extension, and the
per-person record.

Run with: python -m unittest test_task_due_extensions -v
"""
import os
import tempfile
import unittest
from datetime import date

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException

import database
import models
import task_due
from routers.task_util import gen_id
from routers.tasks import (create_task, update_task, bulk_update, confirm_due, propose_due, respond_due,
                           TaskCreate, TaskUpdate, BulkUpdate, DueProposal, DueAnswer)


def _assert_isolated():
    # Same guard as test_task_start_date: these setUp() deletes must never land
    # in a developer's real database.
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(f"{__name__} deletes rows and is pointed at {actual!r}. "
                           f"Run it on its own: python -m unittest {__name__}")


_assert_isolated()

BOSS = {"email": "boss@greensglobal.com", "level": 1}
SAGAR = {"email": "sagar@greensglobal.com", "level": 1}
MANAGER = {"email": "neil@greensglobal.com", "level": 3}


class DueCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except FileNotFoundError:
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskActivity, models.TaskNotification,
                  models.NexusNotification, models.NexusEmployee):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id=gen_id(), work_email=SAGAR["email"], first_name="Sagar",
                                         manager_email=MANAGER["email"]))
        # A reassignment target is a directory person too (Oct 21 2026).
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="other@greensglobal.com", first_name="Other"))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _create(self, user=BOSS, **fields):
        fields.setdefault("title", "Finish Nexus Sign")
        fields.setdefault("assignee_emails", [SAGAR["email"]])
        d = create_task(TaskCreate(**fields), BackgroundTasks(), user=user, db=self.db)
        return self.db.get(models.Task, d["id"])

    def _patch(self, t, user=SAGAR, **fields):
        update_task(t.id, TaskUpdate(**fields), BackgroundTasks(), user=user, db=self.db)
        self.db.refresh(t)
        return t


class ExtensionCountTests(DueCase):
    def test_target_set_for_someone_else_is_pending(self):
        t = self._create(due_on="2026-09-25")
        self.assertEqual(t.due_agreement, "pending")
        self.assertEqual(len(t.due_history), 1)
        self.assertEqual(t.due_extension_count, 0)

    def test_own_date_is_agreed(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self.assertEqual(t.due_agreement, "accepted")

    def test_pushing_an_agreed_date_later_counts(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, due_on="2026-09-29")
        self._patch(t, due_on="2026-10-02")
        self.assertEqual(t.due_extension_count, 2)
        self.assertEqual([h["extension"] for h in t.due_history], [False, True, True])
        self.assertEqual(t.due_history[-1]["by"], SAGAR["email"])

    def test_earlier_first_or_cleared_dates_do_not_count(self):
        t = self._create(user=SAGAR)
        self._patch(t, due_on="2026-09-25")       # first date
        self._patch(t, due_on="2026-09-23")       # earlier
        self._patch(t, due_on="")                 # cleared
        # Set again, no later than the date it was cleared from. (Set LATER, it
        # is an extension of that date - Oct 21 2026; this used to read
        # 2026-10-01 and pass, which was the clear-then-push loophole. See
        # test_clearing_then_setting_a_later_date_still_counts.)
        self._patch(t, due_on="2026-09-20")
        self.assertEqual(t.due_extension_count, 0)
        self.assertEqual(len(t.due_history), 4)

    def test_clearing_then_setting_a_later_date_still_counts(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, due_on="")
        self._patch(t, due_on="2026-10-01")
        self.assertEqual(t.due_extension_count, 1)
        self.assertEqual([h["extension"] for h in t.due_history], [False, False, True])

    def test_unchanged_date_logs_nothing(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, due_on="2026-09-25", title="Renamed")
        self.assertEqual(len(t.due_history), 1)

    def test_renegotiating_an_unconfirmed_target_is_not_an_extension(self):
        t = self._create(due_on="2026-09-25")     # pending for Sagar
        self._patch(t, user=BOSS, due_on="2026-09-30")
        self.assertEqual(t.due_extension_count, 0)
        self.assertEqual(t.due_agreement, "pending")

    def test_requester_moving_an_agreed_date_counts_and_needs_reconfirming(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, user=BOSS, due_on="2026-09-30")
        self.assertEqual(t.due_extension_count, 1)
        self.assertEqual(t.due_agreement, "pending")

    def test_move_is_on_the_activity_timeline(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, due_on="2026-09-29")
        acts = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "due_changed").all()
        self.assertEqual(len(acts), 1)
        self.assertIn("09/25/2026 to 09/29/2026", acts[0].detail)
        self.assertIn(acts[0].id, t.activity_ids)

    def test_bulk_edits_are_counted_too(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        bulk_update(BulkUpdate(ids=[t.id], patch={"due_on": "2026-09-28"}), user=SAGAR, db=self.db)
        self.db.refresh(t)
        self.assertEqual(t.due_extension_count, 1)
        self.assertEqual(t.due_history[-1]["source"], "bulk")

    def test_requester_is_belled_when_the_date_moves(self):
        t = self._create(user=BOSS, due_on="2026-09-25")
        self.db.query(models.TaskNotification).delete()
        self.db.commit()
        self._patch(t, due_on="2026-09-29")
        n = self.db.query(models.TaskNotification).filter(
            models.TaskNotification.for_email == BOSS["email"]).all()
        self.assertEqual([x.kind for x in n], ["task_due_changed"])

    def test_manager_is_asked_on_the_third_extension(self):
        # Oct 13 2026: the 3rd extension is no longer just a heads-up - it waits
        # for the manager's approval (ExtensionApprovalTests).
        t = self._create(user=SAGAR, due_on="2026-09-20")
        for d in ("2026-09-21", "2026-09-22"):
            self._patch(t, due_on=d)
        mgr = lambda: self.db.query(models.TaskNotification).filter(  # noqa: E731
            models.TaskNotification.for_email == MANAGER["email"]).all()
        self.assertEqual(mgr(), [])
        self._patch(t, due_on="2026-09-23")
        self.assertEqual([n.kind for n in mgr()], ["task_due_extension_requested"])
        self.assertEqual((t.due_on, t.due_agreement), ("2026-09-22", task_due.REQUESTED))


class NegotiationTests(DueCase):
    def test_assignee_confirms(self):
        t = self._create(due_on="2026-09-25")
        confirm_due(t.id, user=SAGAR, db=self.db)
        self.db.refresh(t)
        self.assertEqual(t.due_agreement, "accepted")

    def test_only_the_assignee_can_confirm(self):
        t = self._create(due_on="2026-09-25")
        with self.assertRaises(HTTPException) as e:
            confirm_due(t.id, user=BOSS, db=self.db)
        self.assertEqual(e.exception.status_code, 403)

    def test_accepted_proposal_moves_the_date_without_counting(self):
        t = self._create(due_on="2026-09-25")
        propose_due(DueProposal(due_on="2026-10-02", note="Blocked on legal"), t.id, user=SAGAR, db=self.db)
        self.db.refresh(t)
        self.assertEqual(t.due_agreement, "proposed")
        respond_due(DueAnswer(accept=True), t.id, user=BOSS, db=self.db)
        self.db.refresh(t)
        self.assertEqual((t.due_on, t.due_agreement, t.due_extension_count), ("2026-10-02", "accepted", 0))
        self.assertEqual(t.due_history[-1]["source"], "proposal")

    def test_declined_proposal_keeps_the_date_pending(self):
        t = self._create(due_on="2026-09-25")
        propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
        respond_due(DueAnswer(accept=False, note="Friday please"), t.id, user=BOSS, db=self.db)
        self.db.refresh(t)
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal), ("2026-09-25", "pending", None))

    def _leaves(self, email):
        self.db.add(models.NexusEmployee(id=gen_id(), work_email=email, first_name="Gone", status="offboarded"))
        self.db.commit()

    def _asks(self, user):
        import approvals_inbox
        from unittest import mock
        with mock.patch("approvals_inbox._tasks_family", lambda u, db: dict(u)):
            return approvals_inbox._task_date_asks(self.db, user, {})

    def _belled(self, kind):
        return sorted(n.for_email for n in self.db.query(models.TaskNotification)
                      .filter(models.TaskNotification.kind == kind).all())

    def test_a_requester_who_left_is_never_the_one_asked(self):
        # Offboarding moves the work, not who asked for it: the question went
        # to the leaver alone and stayed "proposed" for good.
        lead = {"email": "lead@greensglobal.com", "level": 1}
        self._leaves(BOSS["email"])
        owned = self._create(due_on="2026-09-25", owner_email=lead["email"], title="Has an owner")
        plain = self._create(due_on="2026-09-25", title="Has none")
        for t, who in ((owned, lead), (plain, {**MANAGER, "level": 2})):
            propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
            rows = self._asks(who)
            self.assertEqual([r["title"] for r in rows], [f"New Due Date - {t.title}"])
            respond_due(DueAnswer(accept=True), t.id, user=who, db=self.db)
            self.db.refresh(t)
            self.assertEqual((t.due_on, t.due_agreement), ("2026-10-02", "accepted"))
        self.assertEqual(self._belled("task_due_proposed"), sorted([lead["email"], MANAGER["email"]]))

    def test_an_extension_skips_whoever_left(self):
        lead = "lead@greensglobal.com"
        t = self._create(due_on="2026-09-25", owner_email=lead)
        self.assertEqual(task_due.approvers_of(self.db, t), [BOSS["email"], MANAGER["email"]])
        self._leaves(BOSS["email"])
        self.assertEqual(task_due.approvers_of(self.db, t), [lead, MANAGER["email"]])
        self._leaves(MANAGER["email"])
        self.assertEqual(task_due.approvers_of(self.db, t), [lead])
        # A rehire's new row counts them in again.
        self.db.add(models.NexusEmployee(id=gen_id(), work_email=BOSS["email"], first_name="Back", status="active"))
        self.db.commit()
        self.assertEqual(task_due.approvers_of(self.db, t), [BOSS["email"]])

    def test_a_held_extension_moves_on_when_its_approvers_left(self):
        lead = {"email": "lead@greensglobal.com", "level": 1}
        t = self._create(due_on="2026-09-25", owner_email=lead["email"])
        t.due_agreement = task_due.REQUESTED
        t.due_proposal = {"dueOn": "2026-12-01", "by": SAGAR["email"], "kind": "extension", "number": 3,
                          "approvers": [BOSS["email"]], "at": "2026-09-20T08:00:00+00:00"}
        self.db.commit()
        self.assertEqual(self._asks(lead), [])      # the boss still works here
        self._leaves(BOSS["email"])
        self.assertEqual(len(self._asks(lead)), 1)

    def test_requester_can_suggest_a_third_date(self):
        t = self._create(due_on="2026-09-25")
        propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
        respond_due(DueAnswer(counter_on="2026-09-29", note="Tuesday works"), t.id, user=BOSS, db=self.db)
        self.db.refresh(t)
        # The new target goes back to the assignee - and it is not an extension.
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal, t.due_extension_count),
                         ("2026-09-29", "pending", None, 0))
        self.assertEqual(t.due_history[-1]["source"], "counter")
        confirm_due(t.id, user=SAGAR, db=self.db)

    def test_a_counter_must_be_a_new_date(self):
        t = self._create(due_on="2026-09-25")
        propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
        with self.assertRaises(HTTPException) as e:
            respond_due(DueAnswer(counter_on="2026-10-02"), t.id, user=BOSS, db=self.db)
        self.assertEqual(e.exception.status_code, 422)

    def test_a_bystander_cannot_answer(self):
        t = self._create(due_on="2026-09-25")
        propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
        with self.assertRaises(HTTPException) as e:
            respond_due(DueAnswer(accept=True), t.id, user={"email": "x@greensglobal.com", "level": 1}, db=self.db)
        self.assertEqual(e.exception.status_code, 403)
        respond_due(DueAnswer(accept=True), t.id, user=MANAGER, db=self.db)   # a manager can

    def test_agreed_dates_cannot_be_proposed_around(self):
        # Proposing is for an unconfirmed target; once agreed, moving it counts.
        t = self._create(user=SAGAR, due_on="2026-09-25")
        with self.assertRaises(HTTPException) as e:
            propose_due(DueProposal(due_on="2026-10-02"), t.id, user=SAGAR, db=self.db)
        self.assertEqual(e.exception.status_code, 409)

    def test_reassigning_asks_the_new_holder(self):
        t = self._create(user=SAGAR, due_on="2026-09-25")
        self._patch(t, user=BOSS, assignee_emails=["other@greensglobal.com"])
        self.assertEqual(t.due_agreement, "pending")


class ExtensionApprovalTests(DueCase):
    """Oct 13 2026: the 3rd+ extension, or one landing more than a calendar
    month after the first agreed date, waits for the requester or an
    assignee's manager. The task keeps its date until one of them says yes."""

    def _agreed(self, due="2026-11-15"):
        # Boss asks, Sagar confirms - the example everyone used.
        t = self._create(due_on=due)
        confirm_due(t.id, user=SAGAR, db=self.db)
        self.db.refresh(t)
        return t

    def _bells(self, email, kind="task_due_extension_requested"):
        return self.db.query(models.TaskNotification).filter(
            models.TaskNotification.for_email == email, models.TaskNotification.kind == kind).count()

    def test_first_two_small_extensions_just_happen(self):
        t = self._agreed()
        self._patch(t, due_on="2026-11-20")
        self._patch(t, due_on="2026-11-25")
        self.assertEqual((t.due_on, t.due_agreement, t.due_extension_count), ("2026-11-25", "accepted", 2))

    def test_third_extension_waits_and_asks_requester_and_manager(self):
        t = self._agreed()
        self._patch(t, due_on="2026-11-20")
        self._patch(t, due_on="2026-11-25")
        self._patch(t, due_on="2026-12-02")
        self.assertEqual((t.due_on, t.due_agreement, t.due_extension_count), ("2026-11-25", task_due.REQUESTED, 2))
        self.assertEqual(t.due_proposal["dueOn"], "2026-12-02")
        self.assertEqual(t.due_proposal["number"], 3)
        self.assertEqual(sorted(t.due_proposal["approvers"]), sorted([BOSS["email"], MANAGER["email"]]))
        self.assertEqual((self._bells(BOSS["email"]), self._bells(MANAGER["email"])), (1, 1))

    def test_approval_moves_the_date_and_counts(self):
        t = self._agreed()
        for d in ("2026-11-20", "2026-11-25", "2026-12-02"):
            self._patch(t, due_on=d)
        respond_due(DueAnswer(accept=True), t.id, user=BOSS, db=self.db)
        self.db.refresh(t)
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal, t.due_extension_count),
                         ("2026-12-02", "accepted", None, 3))
        self.assertEqual(t.due_history[-1]["source"], "approved")
        # The 4th needs approval again - every one from the 3rd on.
        self._patch(t, due_on="2026-12-04")
        self.assertEqual((t.due_on, t.due_agreement), ("2026-12-02", task_due.REQUESTED))

    def test_decline_keeps_the_last_date(self):
        t = self._agreed()
        for d in ("2026-11-20", "2026-11-25", "2026-12-02"):
            self._patch(t, due_on=d)
        respond_due(DueAnswer(accept=False, note="Needed before month end"), t.id, user=MANAGER, db=self.db)
        self.db.refresh(t)
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal, t.due_extension_count),
                         ("2026-11-25", "accepted", None, 2))
        self.assertEqual(self._bells(SAGAR["email"], "task_due_answered"), 1)

    def test_more_than_a_month_past_the_first_agreed_date_waits(self):
        t = self._agreed("2026-11-20")
        self._patch(t, due_on="2026-12-20")              # exactly a month: fine
        self.assertEqual((t.due_on, t.due_extension_count), ("2026-12-20", 1))
        self._patch(t, due_on="2026-12-21")              # past 12/20, only the 2nd
        self.assertEqual((t.due_on, t.due_agreement), ("2026-12-20", task_due.REQUESTED))
        self.assertTrue(t.due_proposal["overMonth"])
        self.assertEqual(t.due_proposal["baseline"], "2026-11-20")

    def test_the_month_counts_from_the_first_agreed_date_not_the_first_target(self):
        # Boss set 11/15, Sagar proposed 11/20 and Boss accepted: 11/20 is the
        # first agreed date, so 12/20 is still inside the month.
        t = self._create(due_on="2026-11-15")
        propose_due(DueProposal(due_on="2026-11-20"), t.id, user=SAGAR, db=self.db)
        respond_due(DueAnswer(accept=True), t.id, user=BOSS, db=self.db)
        self.db.refresh(t)
        self._patch(t, due_on="2026-12-20")
        self.assertEqual((t.due_on, t.due_agreement, t.due_extension_count), ("2026-12-20", "accepted", 1))

    def test_an_approver_moving_it_is_not_asked(self):
        t = self._agreed()
        for d in ("2026-11-20", "2026-11-25"):
            self._patch(t, due_on=d)
        self._patch(t, user=BOSS, due_on="2026-12-30")
        self.assertEqual((t.due_on, t.due_extension_count), ("2026-12-30", 3))
        self.assertNotEqual(t.due_agreement, task_due.REQUESTED)

    def test_nobody_to_ask_means_no_approval(self):
        # Self-assigned, and no manager on file.
        self.db.query(models.NexusEmployee).delete()
        self.db.commit()
        t = self._create(user=SAGAR, due_on="2026-11-01")
        for d in ("2026-11-02", "2026-11-03", "2026-11-04", "2027-03-01"):
            self._patch(t, due_on=d)
        self.assertEqual((t.due_on, t.due_extension_count), ("2027-03-01", 4))

    def test_self_created_task_asks_only_the_manager(self):
        t = self._create(user=SAGAR, due_on="2026-11-01")
        self._patch(t, due_on="2026-12-15")
        self.assertEqual(t.due_proposal["approvers"], [MANAGER["email"]])

    def test_a_new_ask_replaces_the_waiting_one(self):
        t = self._agreed()
        self._patch(t, due_on="2027-01-10")
        self._patch(t, due_on="2027-01-20")
        self.assertEqual((t.due_on, t.due_proposal["dueOn"]), ("2026-11-15", "2027-01-20"))
        # Moving it inside the limits instead simply happens and drops the ask.
        self._patch(t, due_on="2026-11-18")
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal), ("2026-11-18", "accepted", None))

    def test_the_assignee_cannot_approve_and_a_bystander_cannot_either(self):
        t = self._agreed()
        self._patch(t, due_on="2027-01-10")
        for who in (SAGAR, {"email": "x@greensglobal.com", "level": 1}):
            with self.assertRaises(HTTPException) as e:
                respond_due(DueAnswer(accept=True), t.id, user=who, db=self.db)
            self.assertEqual(e.exception.status_code, 403)

    def test_withdraw(self):
        from routers.tasks import withdraw_due
        t = self._agreed()
        self._patch(t, due_on="2027-01-10")
        withdraw_due(t.id, user=SAGAR, db=self.db)
        self.db.refresh(t)
        self.assertEqual((t.due_on, t.due_agreement, t.due_proposal), ("2026-11-15", "accepted", None))

    def test_bulk_holds_it_too_with_one_bell_per_approver(self):
        a, b = self._agreed(), self._agreed()
        bulk_update(BulkUpdate(ids=[a.id, b.id], patch={"due_on": "2027-02-01"}), user=SAGAR, db=self.db)
        for t in (a, b):
            self.db.refresh(t)
            self.assertEqual((t.due_on, t.due_agreement), ("2026-11-15", task_due.REQUESTED))
        self.assertEqual(self._bells(MANAGER["email"]), 1)

    def test_add_month_stays_in_short_months(self):
        self.assertEqual(task_due.add_month("2026-01-31"), "2026-02-28")
        self.assertEqual(task_due.add_month("2026-12-15"), "2027-01-15")


class PersonRecordTests(unittest.TestCase):
    def _t(self, **kw):
        base = dict(id=gen_id(), title="x", assignee_emails=["p@x.com"], completed=False, completed_at="",
                    due_on="", due_extension_count=0, due_history=[], due_agreement="")
        base.update(kw)
        return models.Task(**base)

    def test_record(self):
        today = date(2026, 9, 24)
        tasks = [
            self._t(completed=True, completed_at="2026-09-10T10:00:00", due_on="2026-09-12"),   # on time
            self._t(completed=True, completed_at="2026-09-15T10:00:00", due_on="2026-09-12"),   # late
            self._t(due_on="2026-09-20", due_extension_count=3,
                    due_history=[{"extension": True, "by": "p@x.com"}] * 3),                     # stale + overdue
            self._t(completed=True, completed_at="2026-01-01T00:00:00", due_on="2025-12-01"),   # outside window
            self._t(assignee_emails=["someone@x.com"], due_on="2026-09-01"),                    # not theirs
        ]
        r = task_due.person_record(tasks, "p@x.com", today=today)
        self.assertEqual((r["completedWithDueDate"], r["completedLate"], r["onTimePct"]), (2, 1, 50))
        self.assertEqual((r["openOverdue"], r["totalExtensions"], r["selfExtensions"]), (1, 3, 3))
        self.assertEqual(r["flags"], ["1 open task extended 3+ times"])


class PrivateTaskApproverTests(DueCase):
    """Neil, 01/01/2027: an approver who cannot open a private task may answer
    that one date question, without opening the task."""
    SUP = {"email": "sup@greensglobal.com", "level": 2}
    NOSY = {"email": "nosy@greensglobal.com", "level": 2}

    def setUp(self):
        super().setUp()
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=SAGAR["email"]).first()
        emp.manager_email = self.SUP["email"]
        for who in (self.SUP, self.NOSY):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=who["email"], first_name="S", status="active"))
        self.db.commit()
        self.t = self._create(user=SAGAR, title="Private plan", due_on="2026-09-20", access_level="restricted",
                              description="secret")
        for d in ("2026-09-21", "2026-09-22", "2026-09-23"):
            self._patch(self.t, due_on=d, start_on="2026-09-20")
        self.assertEqual(self.t.due_agreement, task_due.REQUESTED)

    def test_the_named_approver_answers_and_is_shown_nothing_else(self):
        out = respond_due(DueAnswer(accept=True), self.t.id, user=self.SUP, db=self.db)
        self.assertEqual(out, {"id": self.t.id, "title": "Private plan", "dueOn": "2026-09-23", "answered": True})
        self.db.refresh(self.t)
        self.assertEqual((self.t.due_on, self.t.due_agreement), ("2026-09-23", "accepted"))
        with self.assertRaises(HTTPException) as e:       # once: nothing is left to answer
            respond_due(DueAnswer(accept=False), self.t.id, user=self.SUP, db=self.db)
        self.assertEqual(e.exception.status_code, 404)

    def test_a_no_keeps_the_date(self):
        respond_due(DueAnswer(accept=False, note="Please keep it"), self.t.id, user=self.SUP, db=self.db)
        self.db.refresh(self.t)
        self.assertEqual((self.t.due_on, self.t.due_agreement), ("2026-09-22", "accepted"))

    def test_nobody_else_and_nothing_else(self):
        from routers.tasks import withdraw_due, list_comments
        for call in (lambda: respond_due(DueAnswer(accept=True), self.t.id, user=self.NOSY, db=self.db),
                     lambda: withdraw_due(self.t.id, user=self.SUP, db=self.db),
                     lambda: list_comments(self.t.id, user=self.SUP, db=self.db),
                     lambda: update_task(self.t.id, TaskUpdate(title="x"), BackgroundTasks(), user=self.SUP, db=self.db)):
            with self.assertRaises(HTTPException) as e:
                call()
            self.assertEqual(e.exception.status_code, 404)
            self.db.rollback()
        self.db.refresh(self.t)
        self.assertEqual(self.t.due_on, "2026-09-22")

    def test_their_bell_opens_approvals_and_says_only_the_dates(self):
        n = self.db.query(models.NexusNotification).filter_by(recipient=self.SUP["email"]).one()
        self.assertEqual(n.body, "Private plan - 09/22/2026 \u2192 09/23/2026")
        import json
        self.assertEqual(json.loads(n.action), {"view": "approvals", "label": "Review"})

    def test_a_decider_who_cannot_open_it_may_suggest_a_date(self):
        self.t.due_agreement = "proposed"
        self.t.created_by = self.t.owner_email = "gone@greensglobal.com"
        self.t.due_proposal = {"dueOn": "2026-09-30", "by": SAGAR["email"], "at": "2026-09-20T00:00:00+00:00",
                               "approvers": [self.SUP["email"]]}
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="gone@greensglobal.com", first_name="G", status="offboarded"))
        self.db.commit()
        out = respond_due(DueAnswer(counter_on="2026-09-25"), self.t.id, user=self.SUP, db=self.db)
        self.assertEqual(out["dueOn"], "2026-09-25")


class TwoAtOnceTests(DueCase):
    """01/01/2027, the Tasks review: two people acting on one date at once.
    SQLite has no row locks, so the other save lands while this one is asking
    for the lock - what Postgres does to the one that waits."""
    def meanwhile(self, act):
        from unittest import mock
        from routers import tasks as T
        real, once = T._lock_task_rows, [1]

        def lock(db, ids, **kw):
            if once:
                once.pop()
                other = database.SessionLocal()
                try:
                    act(other)
                finally:
                    other.close()
            return real(db, ids, **kw)
        return mock.patch.object(T, "_lock_task_rows", lock)

    def held(self):
        t = self._create(user=BOSS, due_on="2026-09-20")
        t.due_agreement, t.due_extension_count = "accepted", 2
        self.db.commit()
        return self._patch(t, due_on="2026-09-23")

    def test_one_answer_wins(self):
        t = self.held()
        self.assertEqual(t.due_agreement, task_due.REQUESTED)
        with self.meanwhile(lambda db: respond_due(DueAnswer(accept=True), t.id, user=BOSS, db=db)):
            with self.assertRaises(HTTPException) as e:
                respond_due(DueAnswer(accept=False), t.id, user=MANAGER, db=self.db)
        self.assertEqual(e.exception.status_code, 409)
        self.db.rollback()
        titles = [n.title for n in self.db.query(models.TaskNotification).filter_by(kind="task_due_answered").all()]
        self.assertEqual(titles, ["Extension Approved"])

    def test_a_withdrawn_ask_is_not_approved_and_a_date_is_answered_once(self):
        from routers.tasks import withdraw_due
        t = self.held()
        with self.meanwhile(lambda db: withdraw_due(t.id, user=SAGAR, db=db)):
            with self.assertRaises(HTTPException) as e:
                respond_due(DueAnswer(accept=True), t.id, user=MANAGER, db=self.db)
        self.assertEqual(e.exception.status_code, 409)
        p = self._create(due_on="2026-09-25")
        with self.meanwhile(lambda db: confirm_due(p.id, user=SAGAR, db=db)):
            with self.assertRaises(HTTPException) as e:
                propose_due(DueProposal(due_on="2026-10-02"), p.id, user=SAGAR, db=self.db)
        self.assertEqual(e.exception.status_code, 409)

    def test_two_moves_keep_both_lines(self):
        t = self._create(user=SAGAR, due_on="2026-09-20")
        move = lambda db: update_task(t.id, TaskUpdate(due_on="2026-09-22"), BackgroundTasks(), user=MANAGER, db=db)  # noqa: E731
        with self.meanwhile(move):
            self._patch(t, due_on="2026-09-24")
        self.assertEqual([(h["from"], h["to"]) for h in t.due_history],
                         [("", "2026-09-20"), ("2026-09-20", "2026-09-22"), ("2026-09-22", "2026-09-24")])


if __name__ == "__main__":
    unittest.main()
