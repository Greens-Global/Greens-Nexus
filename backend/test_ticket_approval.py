"""
Ticket approval workflow: the IT Admin desk routes it (Aug 2026).

Intake used to ask the requester to name their own approver ("Approver",
"Manager Approval"). That is not a control - it lets someone route their own
access request to whoever will say yes, and it is the first thing an auditor
pulls on. The server then tried to *derive* one from the org chart, which only
moved the guess: a ticket filed against the wrong department resolved to
somebody with no idea what it was.

The flow now, end to end:

    submit  →  parked pending, no approver, visible to every IT Admin
            →  an IT Admin sends it to whoever should sign it off
            →  that person approves (or rejects, which closes it)
            →  an IT Admin assigns it to anyone
            →  the regular ticket lifecycle

"IT Admin" is the administrator/owner pool - deliberately irrespective of
department, so one desk sees everything that comes in. Two things are enforced
rather than assumed: only an IT Admin may route a ticket for approval, and
nothing may be assigned while it is still awaiting one.

Throwaway sqlite. No network.

Run with: python -m unittest test_ticket_approval -v
"""
import os
import tempfile
import unittest
import uuid

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import atexit

from fastapi import BackgroundTasks, HTTPException

import database
import models
import ticket_taxonomy
from routers import tickets

models.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


REQUESTER = "sagar.shoundik@greensglobal.com"
ADMIN = "itadmin@greensglobal.com"
OTHER_ADMIN = "itadmin2@greensglobal.com"
APPROVER = "neil@greensglobal.com"
AGENT = "agent@greensglobal.com"
LEAD = "lead@greensglobal.com"


class _Case(unittest.TestCase):
    """Shared fixture. Holds no tests of its own - a subclass that inherited
    them would silently re-run the whole suite under a different name."""

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        # NexusSetting included deliberately: the desk roster lives there, and a
        # class that configures one would otherwise leave it set for every test
        # that runs after it.
        for m in (models.NexusEmployee, models.TicketDepartment, models.TaskTicket,
                  models.NexusRole, models.TaskNotification, models.TaskActivity,
                  models.NexusSetting):
            self.db.query(m).delete()
        self.db.commit()
        self.dept = models.TicketDepartment(id=str(uuid.uuid4()), company_id="co", name="IT",
                                        lead_email=LEAD, backup_email="")
        self.db.add(self.dept)
        for email in (ADMIN, OTHER_ADMIN):
            self.db.add(models.NexusRole(email=email, role="administrator"))
        self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name="Sagar",
                                         work_email=REQUESTER, manager_email=APPROVER,
                                         company="co", status="active"))
        # The approver and the agent are people on the Nexus People list - an
        # approver must be (request_approval), and so must an intake assignee
        # (create_ticket, Oct 18 2026 review). The IT Admins are in the same
        # company as the tickets: an Administrator is company-walled (Neil,
        # 11/02/2026).
        for email, first in ((APPROVER, "Neil"), (AGENT, "Agent"), (ADMIN, "Admin"), (OTHER_ADMIN, "Other")):
            self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name=first, work_email=email,
                                             company="co", status="active"))
        self.db.commit()

    # ── helpers ──────────────────────────────────────────────────────────
    def _user(self, email, level=1):
        return {"email": email, "level": level}

    def _create(self, type_="access_request", actor=REQUESTER, level=1, **kw):
        body = tickets.TicketBody(subject="S", type=type_, hr_department_id=self.dept.id, **kw)
        return tickets.create_ticket(body, BackgroundTasks(), user=self._user(actor, level), db=self.db)

    def _row(self, ticket_id):
        return self.db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id).first()

    def _bells(self, email):
        return [n for n in self.db.query(models.TaskNotification).all()
                if (n.for_email or "").lower() == email]


class IntakeGateTests(_Case):
    """What happens the moment a ticket is filed."""

    def test_spending_access_and_change_are_gated(self):
        """The default switch set - exactly the three types that were hardcoded
        before approval became an admin switch per type."""
        self.assertEqual(set(ticket_taxonomy.DEFAULT_APPROVAL_TYPES),
                         {"service_request", "change_request", "access_request"})

    def test_a_gated_ticket_parks_with_nobody_named(self):
        """Blank, not a guess. The desk that reads the request picks who it
        needs to go to; the server has no way to know."""
        t = self._create("access_request")
        self.assertEqual(t["approvalStatus"], "pending")
        self.assertIsNone(t["approverId"])   # _nz: empty is serialised as null

    def test_a_bug_report_needs_no_approval(self):
        """Reporting a bug commits nothing - gating it would only put a step
        between a user and help."""
        self.assertEqual(self._create("bug")["approvalStatus"], "none")

    def test_the_client_cannot_pre_approve_its_own_ticket(self):
        t = self._create("service_request")
        self.assertEqual(t["approvalStatus"], "pending")

    def test_a_gated_ticket_cannot_be_born_assigned(self):
        with self.assertRaises(HTTPException) as e:
            self._create("access_request", actor=ADMIN, level=4, assignee_email=AGENT)
        self.assertEqual(e.exception.status_code, 409)

    def test_an_ungated_ticket_may_still_be_raised_pre_assigned(self):
        self.assertEqual(self._create("bug", actor=ADMIN, level=4, assignee_email=AGENT)["assigneeId"], AGENT)


class RoutingTests(_Case):
    """Where a new ticket lands: the IT Admin pool, irrespective of department."""

    def test_every_it_admin_hears_about_a_new_ticket(self):
        self._create("bug")
        for admin in (ADMIN, OTHER_ADMIN):
            self.assertTrue(self._bells(admin), f"{admin} was not notified")

    def test_the_department_lead_is_no_longer_the_route(self):
        """A ticket filed against the wrong department used to sit with a lead
        who could not act on it and did not know to pass it on."""
        self._create("bug")
        self.assertEqual(self._bells(LEAD), [])

    def test_a_gated_ticket_asks_for_routing_not_assignment(self):
        """Telling the queue to "assign" something nobody may touch yet trains
        people to ignore the queue."""
        self._create("access_request")
        self.assertEqual([n.title for n in self._bells(ADMIN)], ["Ticket Needs Approval Routing"])

    def test_an_admin_raising_their_own_ticket_is_not_told_about_it(self):
        self._create("bug", actor=ADMIN)
        self.assertEqual(self._bells(ADMIN), [])
        self.assertTrue(self._bells(OTHER_ADMIN))

    def test_a_pre_assigned_ticket_goes_to_the_assignee_instead(self):
        self._create("bug", actor=OTHER_ADMIN, level=4, assignee_email=AGENT)
        self.assertTrue(self._bells(AGENT))
        self.assertEqual(self._bells(ADMIN), [])


class RequestApprovalTests(_Case):
    """The IT Admin sends a parked request to whoever signs it off."""

    def _send(self, ticket_id, actor=ADMIN, approver=APPROVER, level=4, note=""):
        body = tickets.ApprovalRequestBody(approver_email=approver, note=note)
        return tickets.request_approval(ticket_id, body, BackgroundTasks(),
                                        user=self._user(actor, level), db=self.db)

    def test_an_admin_names_the_approver(self):
        t = self._create("access_request")
        self.assertEqual(self._send(t["id"])["approverId"], APPROVER)

    def test_the_approver_is_told(self):
        t = self._create("access_request")
        self._send(t["id"])
        self.assertEqual([n.title for n in self._bells(APPROVER)], ["A Ticket Needs Your Approval"])

    def test_the_requester_cannot_route_their_own_request(self):
        """The whole point of the control. Anyone who can pick their own
        approver can pick one who says yes."""
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], actor=REQUESTER, level=1)
        self.assertEqual(e.exception.status_code, 403)

    def test_a_manager_who_is_not_an_it_admin_cannot_route_it_either(self):
        """Level is not the test - membership of the IT Admin pool is."""
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], actor=LEAD, level=3)
        self.assertEqual(e.exception.status_code, 403)

    def test_it_cannot_be_sent_to_the_person_who_raised_it(self):
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], approver=REQUESTER)
        self.assertEqual(e.exception.status_code, 422)

    def test_an_approver_is_required(self):
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], approver="  ")
        self.assertEqual(e.exception.status_code, 422)

    def test_an_ungated_ticket_has_nothing_to_route(self):
        t = self._create("bug")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"])
        self.assertEqual(e.exception.status_code, 409)

    def test_it_can_be_re_routed_while_still_pending(self):
        """An approver on leave must not deadlock the request."""
        t = self._create("access_request")
        self._send(t["id"])
        self.assertEqual(self._send(t["id"], approver=OTHER_ADMIN)["approverId"], OTHER_ADMIN)

    def test_a_decided_ticket_cannot_be_re_routed(self):
        t = self._create("access_request")
        self._send(t["id"])
        self._decide(t["id"], "approve")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], approver=OTHER_ADMIN)
        self.assertEqual(e.exception.status_code, 409)

    def _decide(self, ticket_id, decision, actor=APPROVER, note="ok", level=1):
        body = tickets.ApprovalBody(decision=decision, note=note)
        return tickets.decide_approval(ticket_id, body, BackgroundTasks(),
                                       user=self._user(actor, level), db=self.db)


class DecisionTests(_Case):
    """Approve releases the ticket for assignment; reject closes it."""

    def _route(self, ticket_id, approver=APPROVER):
        tickets.request_approval(ticket_id, tickets.ApprovalRequestBody(approver_email=approver),
                                 BackgroundTasks(), user=self._user(ADMIN, 4), db=self.db)

    def _decide(self, ticket_id, decision, actor=APPROVER, note="ok", level=1):
        body = tickets.ApprovalBody(decision=decision, note=note)
        return tickets.decide_approval(ticket_id, body, BackgroundTasks(),
                                       user=self._user(actor, level), db=self.db)

    def _assign(self, ticket_id, actor=ADMIN, level=4, to=AGENT):
        body = tickets.TicketUpdate(assignee_email=to)
        return tickets.update_ticket(ticket_id, body, BackgroundTasks(),
                                     user=self._user(actor, level), db=self.db)

    def test_nothing_is_assignable_while_it_waits(self):
        t = self._create("access_request")
        self._route(t["id"])
        with self.assertRaises(HTTPException) as e:
            self._assign(t["id"])
        self.assertEqual(e.exception.status_code, 409)

    def test_approval_releases_it_for_assignment(self):
        t = self._create("access_request")
        self._route(t["id"])
        self._decide(t["id"], "approve")
        self.assertEqual(self._assign(t["id"])["assigneeId"], AGENT)

    def test_the_admins_are_told_it_is_ready_to_assign(self):
        t = self._create("access_request")
        self._route(t["id"])
        self.db.query(models.TaskNotification).delete()
        self.db.commit()
        self._decide(t["id"], "approve")
        self.assertEqual([n.title for n in self._bells(ADMIN)], ["New Ticket to Assign"])

    def test_only_the_named_approver_decides(self):
        t = self._create("access_request")
        self._route(t["id"])
        with self.assertRaises(HTTPException) as e:
            self._decide(t["id"], "approve", actor=AGENT)
        self.assertEqual(e.exception.status_code, 403)

    def test_an_admin_can_decide_so_an_absent_approver_cannot_deadlock_it(self):
        t = self._create("access_request")
        self._route(t["id"])
        self.assertEqual(self._decide(t["id"], "approve", actor=ADMIN, level=4)["approvalStatus"],
                         "approved")

    def test_rejection_closes_the_ticket(self):
        t = self._create("access_request")
        self._route(t["id"])
        out = self._decide(t["id"], "reject", note="not needed")
        self.assertEqual((out["approvalStatus"], out["status"]), ("rejected", "closed"))

    def test_a_rejected_ticket_stays_unassignable(self):
        t = self._create("access_request")
        self._route(t["id"])
        self._decide(t["id"], "reject", note="no")
        # Not the approval gate any more - it is closed, and _ticket_edit_scope
        # governs. What matters is that nobody is handed work that was refused.
        self.assertEqual(self._row(t["id"]).assignee_email or "", "")


class DeskMembershipTests(_Case):
    """Who may run the desk, once it is a configured roster (Aug 2026).

    Before this you had to be an administrator - i.e. hold the whole
    application - to route a ticket for approval. The roster decouples the two.
    """

    def _set_desk(self, emails):
        import ticket_notify
        ticket_notify.save_settings(self.db, {"agentEmails": emails}, ADMIN)

    def _send(self, ticket_id, actor, level=1, approver=APPROVER):
        return tickets.request_approval(ticket_id, tickets.ApprovalRequestBody(approver_email=approver),
                                        BackgroundTasks(), user=self._user(actor, level), db=self.db)

    def test_a_configured_agent_needs_no_admin_rights(self):
        """The whole point: triaging tickets should not require handing someone
        administrator over the entire app."""
        self._set_desk([AGENT])
        t = self._create("access_request")
        self.assertEqual(self._send(t["id"], actor=AGENT, level=1)["approverId"], APPROVER)

    def test_someone_off_the_desk_still_cannot(self):
        self._set_desk([AGENT])
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], actor=LEAD, level=1)
        self.assertEqual(e.exception.status_code, 403)

    def test_an_administrator_is_never_locked_out(self):
        """They edit the roster. A desk configured with a typo, or staffed by
        somebody who has since left, must not lock the ticket system away from
        the only people who can fix it."""
        self._set_desk([AGENT])
        t = self._create("access_request")
        self.assertEqual(self._send(t["id"], actor=ADMIN, level=4)["approverId"], APPROVER)

    def test_the_requester_is_still_refused(self):
        self._set_desk([AGENT])
        t = self._create("access_request")
        with self.assertRaises(HTTPException) as e:
            self._send(t["id"], actor=REQUESTER, level=1)
        self.assertEqual(e.exception.status_code, 403)

    def test_new_tickets_are_announced_to_the_configured_desk(self):
        self._set_desk([AGENT])
        self._create("bug")
        self.assertTrue(self._bells(AGENT), "the configured agent was not notified")
        self.assertEqual(self._bells(ADMIN), [], "an admin off the desk was still paged")

    def test_my_access_separates_membership_from_permission(self):
        """Two different questions. Conflating them put the desk queues back in
        front of every administrator the moment a roster was configured - the
        opposite of what configuring one is for, and contradicting their own
        bell, which had correctly gone quiet."""
        self._set_desk([AGENT])
        agent = tickets.my_ticket_access(user=self._user(AGENT), db=self.db)
        self.assertEqual((agent["onDesk"], agent["canAct"]), (True, True))

        outsider = tickets.my_ticket_access(user=self._user(LEAD), db=self.db)
        self.assertEqual((outsider["onDesk"], outsider["canAct"]), (False, False))

        # The case that prompted this: an admin who was not picked.
        admin = tickets.my_ticket_access(user=self._user(ADMIN, 4), db=self.db)
        self.assertFalse(admin["onDesk"], "an off-desk admin was shown the desk queues")
        self.assertTrue(admin["canAct"], "an admin could not step in to fix a stalled ticket")

    def test_an_unconfigured_desk_still_puts_admins_on_it(self):
        """With no roster the administrators ARE the desk, so the queues are
        theirs - hiding them would leave a fresh workspace with no queue at all."""
        got = tickets.my_ticket_access(user=self._user(ADMIN, 4), db=self.db)
        self.assertEqual((got["onDesk"], got["canAct"]), (True, True))

    def test_an_off_desk_admin_gets_no_bell_and_no_queue(self):
        """The two must agree - the bell going quiet while the queue still says
        "assign these" is what made this visible in the first place."""
        self._set_desk([AGENT])
        self._create("bug")
        self.assertEqual(self._bells(ADMIN), [])
        self.assertFalse(tickets.my_ticket_access(user=self._user(ADMIN, 4), db=self.db)["onDesk"])


class GateBypassTests(_Case):
    """Ways round the approval gate, found by QA (Aug 2026).

    The gate is decided by the ticket's TYPE at intake, and both holes came from
    the same oversight: nothing re-decided it when the ticket changed underneath.
    """

    def _patch(self, ticket_id, actor=ADMIN, level=4, **kw):
        return tickets.update_ticket(ticket_id, tickets.TicketUpdate(**kw), BackgroundTasks(),
                                     user=self._user(actor, level), db=self.db)

    def _route_and_reject(self, ticket_id):
        tickets.request_approval(ticket_id, tickets.ApprovalRequestBody(approver_email=APPROVER),
                                 BackgroundTasks(), user=self._user(ADMIN, 4), db=self.db)
        tickets.decide_approval(ticket_id, tickets.ApprovalBody(decision="reject", note="no"),
                                BackgroundTasks(), user=self._user(APPROVER), db=self.db)

    # ── re-typing ────────────────────────────────────────────────────────
    def test_re_typing_into_a_gated_type_engages_the_gate(self):
        """Raise it as a Bug Report, switch it to an Access Request. It used to
        keep approval_status "none" - reading as an access request everywhere
        while never having been approved by anybody."""
        t = self._create("bug")
        self.assertEqual(t["approvalStatus"], "none")
        self.assertEqual(self._patch(t["id"], type="access_request")["approvalStatus"], "pending")

    def test_re_typing_takes_the_ticket_off_whoever_was_holding_it(self):
        """They were handed work on a ticket that had not been through approval."""
        t = self._create("bug")
        self._patch(t["id"], assignee_email=AGENT)
        out = self._patch(t["id"], type="service_request")
        self.assertEqual(out["approvalStatus"], "pending")
        self.assertIsNone(out["assigneeId"])
        self.assertIsNone(out["assignedById"])

    def test_re_typing_out_of_a_gated_type_lifts_an_undecided_gate(self):
        """Otherwise a mis-typed ticket sits "awaiting approval" forever with
        nothing left to approve."""
        t = self._create("access_request")
        self.assertEqual(self._patch(t["id"], type="bug")["approvalStatus"], "none")

    def test_a_decision_already_made_survives_re_typing(self):
        """The decision is history - re-typing must not erase that it happened."""
        t = self._create("access_request")
        tickets.request_approval(t["id"], tickets.ApprovalRequestBody(approver_email=APPROVER),
                                 BackgroundTasks(), user=self._user(ADMIN, 4), db=self.db)
        tickets.decide_approval(t["id"], tickets.ApprovalBody(decision="approve", note=""),
                                BackgroundTasks(), user=self._user(APPROVER), db=self.db)
        self.assertEqual(self._patch(t["id"], type="bug")["approvalStatus"], "approved")

    def test_the_admins_are_told_when_a_ticket_is_re_gated(self):
        t = self._create("bug")
        self.db.query(models.TaskNotification).delete()
        self.db.commit()
        self._patch(t["id"], type="access_request")
        self.assertEqual([n.title for n in self._bells(OTHER_ADMIN)], ["Ticket Needs Approval Routing"])

    # ── reopening a refusal ──────────────────────────────────────────────
    def test_reopening_a_rejected_request_sends_it_back_for_approval(self):
        """Reopening is a request to reconsider - it is not the reconsideration.
        It used to resume as though it had been approved."""
        t = self._create("access_request")
        self._route_and_reject(t["id"])
        out = self._patch(t["id"], status="reopened")
        self.assertEqual(out["approvalStatus"], "pending")
        self.assertIsNone(out["approverId"])

    def test_a_rejected_request_cannot_be_assigned_once_reopened(self):
        t = self._create("access_request")
        self._route_and_reject(t["id"])
        self._patch(t["id"], status="reopened")
        with self.assertRaises(HTTPException) as e:
            self._patch(t["id"], assignee_email=AGENT)
        self.assertEqual(e.exception.status_code, 409)

    def test_a_rejected_request_cannot_be_assigned_while_still_closed(self):
        t = self._create("access_request")
        self._route_and_reject(t["id"])
        with self.assertRaises(HTTPException) as e:
            self._patch(t["id"], assignee_email=AGENT)
        self.assertEqual(e.exception.status_code, 409)

    def test_reopening_an_ordinary_resolved_ticket_is_untouched(self):
        """The reset is scoped to refusals - a normal reopen must not suddenly
        demand an approval the ticket never needed."""
        t = self._create("bug")
        self._patch(t["id"], assignee_email=AGENT)
        self._patch(t["id"], status="resolved", resolution_note="fixed it")
        self.assertEqual(self._patch(t["id"], status="reopened")["approvalStatus"], "none")


class ApprovalSwitchTests(_Case):
    """Approval per ticket type is an admin switch (Sep 2026) - the
    `requiresApproval` flag in the ticket taxonomy config. The switch decides
    the gate for NEW tickets only; the decision is stored on the ticket, so
    flipping it never moves a ticket that already exists."""

    ALL_TYPES = ("bug", "incident", "service_request", "feature_request", "task",
                 "question", "change_request", "access_request", "request", "other")

    def _switch(self, **flags):
        ticket_taxonomy.save_config(
            self.db, {"types": {k: {"requiresApproval": v} for k, v in flags.items()}}, ADMIN)

    def _patch(self, ticket_id, actor=ADMIN, level=4, **kw):
        return tickets.update_ticket(ticket_id, tickets.TicketUpdate(**kw), BackgroundTasks(),
                                     user=self._user(actor, level), db=self.db)

    # ── defaults ─────────────────────────────────────────────────────────
    def test_default_parity_with_the_old_hardcoded_set(self):
        """Nothing saved: exactly the old three are gated, everything else is not."""
        for type_ in self.ALL_TYPES:
            expected = "pending" if type_ in ("service_request", "change_request", "access_request") else "none"
            self.assertEqual(self._create(type_)["approvalStatus"], expected, type_)

    def test_the_config_reports_the_defaults_explicitly(self):
        types = ticket_taxonomy.get_config(self.db)["types"]
        for key in ("service_request", "change_request", "access_request"):
            self.assertIs(types[key]["requiresApproval"], True)
        self.assertNotIn("requiresApproval", types.get("bug", {}))

    def test_an_unrelated_save_keeps_the_default_gates(self):
        """Editing a gated type's label (entry sent without the flag) must not
        silently drop its gate."""
        ticket_taxonomy.save_config(self.db, {"types": {"access_request": {"label": "Access"}}}, ADMIN)
        self.assertEqual(self._create("access_request")["approvalStatus"], "pending")

    def test_a_type_with_no_default_is_ungated_until_switched_on(self):
        """Any other type key - including one only an admin has configured -
        defaults to off."""
        ticket_taxonomy.save_config(self.db, {"types": {"question": {"label": "Ask Us"}}}, ADMIN)
        self.assertFalse(ticket_taxonomy.requires_approval(self.db, "question"))
        self.assertFalse(ticket_taxonomy.requires_approval(self.db, "custom_type"))
        self.assertEqual(self._create("question")["approvalStatus"], "none")

    # ── switching ────────────────────────────────────────────────────────
    def test_turning_approval_on_routes_new_tickets_to_approval(self):
        self._switch(bug=True)
        t = self._create("bug")
        self.assertEqual(t["approvalStatus"], "pending")
        self.assertIsNone(t["approverId"])
        # Same routing as the old hardcoded types: the IT Admins are told to route it.
        self.assertEqual([n.title for n in self._bells(ADMIN)], ["Ticket Needs Approval Routing"])
        # ...and nobody can be handed it yet.
        with self.assertRaises(HTTPException) as e:
            self._patch(t["id"], assignee_email=AGENT)
        self.assertEqual(e.exception.status_code, 409)

    def test_turning_approval_off_skips_approval(self):
        self._switch(access_request=False)
        t = self._create("access_request")
        self.assertEqual(t["approvalStatus"], "none")
        # Straight to the regular queue - it can be born assigned, like any ungated ticket.
        self.assertEqual(self._create("access_request", actor=ADMIN, level=4,
                                      assignee_email=AGENT)["assigneeId"], AGENT)

    def test_re_typing_reads_the_current_switch(self):
        """Re-typing is a fresh decision, so it follows the switch as it is now."""
        self._switch(bug=True)
        t = self._create("incident")
        self.assertEqual(self._patch(t["id"], type="bug")["approvalStatus"], "pending")

    # ── existing tickets are untouched ───────────────────────────────────
    def test_an_existing_pending_ticket_is_unaffected_by_turning_the_switch_off(self):
        t = self._create("access_request")
        self._switch(access_request=False)
        # Still pending, still unassignable, and still routable/decidable.
        self.assertEqual(self._row(t["id"]).approval_status, "pending")
        with self.assertRaises(HTTPException) as e:
            self._patch(t["id"], assignee_email=AGENT)
        self.assertEqual(e.exception.status_code, 409)
        # An unrelated edit does not re-decide the gate either.
        self.assertEqual(self._patch(t["id"], priority="high")["approvalStatus"], "pending")
        tickets.request_approval(t["id"], tickets.ApprovalRequestBody(approver_email=APPROVER),
                                 BackgroundTasks(), user=self._user(ADMIN, 4), db=self.db)
        out = tickets.decide_approval(t["id"], tickets.ApprovalBody(decision="approve", note=""),
                                      BackgroundTasks(), user=self._user(APPROVER), db=self.db)
        self.assertEqual(out["approvalStatus"], "approved")

    def test_an_existing_ungated_ticket_is_unaffected_by_turning_the_switch_on(self):
        t = self._create("bug")
        self._patch(t["id"], assignee_email=AGENT)
        self._switch(bug=True)
        out = self._patch(t["id"], priority="high")
        self.assertEqual(out["approvalStatus"], "none")
        self.assertEqual(out["assigneeId"], AGENT)

    def test_an_approved_ticket_is_unaffected_by_the_switch(self):
        t = self._create("service_request")
        tickets.request_approval(t["id"], tickets.ApprovalRequestBody(approver_email=APPROVER),
                                 BackgroundTasks(), user=self._user(ADMIN, 4), db=self.db)
        tickets.decide_approval(t["id"], tickets.ApprovalBody(decision="approve", note=""),
                                BackgroundTasks(), user=self._user(APPROVER), db=self.db)
        self._switch(service_request=False)
        self.assertEqual(self._patch(t["id"], priority="low")["approvalStatus"], "approved")
        self._switch(service_request=True)
        self.assertEqual(self._patch(t["id"], priority="high")["approvalStatus"], "approved")

    # ── validation ───────────────────────────────────────────────────────
    def test_a_non_boolean_switch_is_refused(self):
        for bad in ("yes", 1, None, "true"):
            with self.assertRaises(HTTPException) as e:
                tickets.put_ticket_taxonomy_settings(
                    {"types": {"bug": {"requiresApproval": bad}}}, user=self._user(ADMIN, 4), db=self.db)
            self.assertEqual(e.exception.status_code, 400, bad)
        self.assertEqual(self._create("bug")["approvalStatus"], "none")   # nothing was saved

    def test_a_malformed_types_patch_is_refused(self):
        for bad in ({"types": []}, {"types": {"bug": "on"}}, {"types": {"Bad Key!": {}}}):
            with self.assertRaises(HTTPException) as e:
                tickets.put_ticket_taxonomy_settings(bad, user=self._user(ADMIN, 4), db=self.db)
            self.assertEqual(e.exception.status_code, 400, bad)


class AssignedByTests(_Case):
    """Who handed the ticket over - stamped by the server, never sent."""

    def _assign(self, ticket_id, actor=ADMIN, to=AGENT):
        if to and not tickets.active_person(self.db, to):   # an assignee is on the People list
            self.db.add(models.NexusEmployee(id="e-" + to, first_name="A", last_name="B", work_email=to, status="active", deleted_at=""))
            self.db.commit()
        body = tickets.TicketUpdate(assignee_email=to)
        return tickets.update_ticket(ticket_id, body, BackgroundTasks(),
                                     user=self._user(actor, 4), db=self.db)

    def test_it_records_the_admin_who_assigned_it(self):
        t = self._create("bug")
        self.assertEqual(self._assign(t["id"])["assignedById"], ADMIN)

    def test_it_is_blank_until_somebody_assigns_it(self):
        self.assertIsNone(self._create("bug")["assignedById"])

    def test_reassignment_re_stamps_it(self):
        t = self._create("bug")
        self._assign(t["id"])
        self.assertEqual(self._assign(t["id"], actor=OTHER_ADMIN, to=LEAD)["assignedById"],
                         OTHER_ADMIN)

    def test_unassigning_clears_it(self):
        """Otherwise it credits someone with an assignment that no longer exists."""
        t = self._create("bug")
        self._assign(t["id"])
        self.assertIsNone(self._assign(t["id"], to="")["assignedById"])

    def test_the_activity_log_says_who(self):
        t = self._create("bug")
        self._assign(t["id"])
        details = [a.detail for a in self.db.query(models.TaskActivity).all()
                   if a.type == "assigned"]
        self.assertEqual(details, [f"assigned to {AGENT} by {ADMIN}"])


if __name__ == "__main__":
    unittest.main()
