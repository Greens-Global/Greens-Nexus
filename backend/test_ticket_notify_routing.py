"""
Who gets the ticket emails: the IT Admin desk (Aug 2026).

The email channel used to route triage to the ticket's department lead, with the
backup pulled in when the lead was not punched in, and a single configured
"Ticket Administrator" as a patch for departments with no lead at all. That is
not how a service desk works - a ticket is filed against the department it is
ABOUT, which is rarely the one that resolves it, so requests landed with people
who could neither action them nor knew to pass them on.

Triage is now the administrator/owner pool, irrespective of department, matching
the in-app bell in routers/tickets.py. The two channels agreeing is the point:
before this, the bell told IT to assign a ticket while the email told a
department lead the same thing, and neither knew about the other.

Throwaway sqlite. No network - _recipients_for is pure resolution, the sending
happens elsewhere.

Run with: python -m unittest test_ticket_notify_routing -v
"""
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import atexit

import database
import models
import ticket_notify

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
OWNER = "neil@greensglobal.com"
ASSIGNEE = "agent@greensglobal.com"
LEAD = "lead@greensglobal.com"
FALLBACK = "ticketdesk@greensglobal.com"
AGENT = "desk.agent@greensglobal.com"   # on the desk, holds no admin role


def _ago(**kw) -> str:
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


class RecipientTests(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.NexusEmployee, models.TicketDepartment, models.TaskTicket,
                  models.NexusRole, models.TaskActivity, models.HrDepartment):
            self.db.query(m).delete()
        self.db.commit()
        # A department that still has a lead configured - nothing should route
        # to them any more.
        self.dept = models.TicketDepartment(id=str(uuid.uuid4()), company_id="co", name="IT",
                                        lead_email="", backup_email="")
        # The head is the department's own (one head everywhere, Oct 15 2026).
        self.live = models.HrDepartment(id=self.dept.id, company_id="co", name="IT", lead_email=LEAD)
        self.db.add_all([self.dept, self.live])
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.add(models.NexusRole(email=OWNER, role="owner"))
        self.db.commit()
        self.cfg = {"ticketAdminEmail": FALLBACK}

    def _ticket(self, **kw):
        kw.setdefault("type", "bug")
        kw.setdefault("requester_email", REQUESTER)
        kw.setdefault("approval_status", "none")
        t = models.TaskTicket(
            id=str(uuid.uuid4()), code="TKT-1", subject="S", hr_department_id=self.dept.id,
            status="new", created_at="", modified_at="", **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def _to(self, t, event, cfg=None):
        return dict(ticket_notify._recipients_for(self.db, t, event, cfg or self.cfg))

    # ── the desk owns triage ─────────────────────────────────────────────
    def test_a_new_ticket_emails_every_it_admin(self):
        got = self._to(self._ticket(), "created")
        self.assertEqual(got.get(ADMIN), "it_admin")
        self.assertEqual(got.get(OWNER), "it_admin")

    def test_owners_count_as_it_admins(self):
        self.assertIn(OWNER, self._to(self._ticket(), "created"))

    def test_the_department_lead_is_never_emailed(self):
        for event in ("created", "assigned", "resolved", "reopened"):
            self.assertNotIn(LEAD, self._to(self._ticket(assignee_email=ASSIGNEE), event), event)

    # ── escalate is the one exception: it pages the department it's ABOUT ────
    def test_escalation_goes_to_the_department_head(self):
        got = self._to(self._ticket(assignee_email=ASSIGNEE), "escalated")
        self.assertEqual(got.get(LEAD), "dept_head")
        self.assertNotIn(ADMIN, got)   # the desk isn't paged when a head is on file

    def test_escalation_includes_the_backup_head_too(self):
        self.dept.backup_email = "backup@greensglobal.com"
        self.db.commit()
        got = self._to(self._ticket(), "escalated")
        self.assertEqual(got.get("backup@greensglobal.com"), "dept_head")

    def test_escalation_with_no_head_falls_back_to_the_desk(self):
        self.live.lead_email = ""
        self.db.commit()
        got = self._to(self._ticket(), "escalated")
        self.assertEqual(got.get(ADMIN), "it_admin")

    def test_the_requester_still_gets_their_receipt(self):
        self.assertEqual(self._to(self._ticket(), "created").get(REQUESTER), "requester")

    def test_the_assignee_still_gets_their_copy(self):
        got = self._to(self._ticket(assignee_email=ASSIGNEE), "assigned")
        self.assertEqual(got.get(ASSIGNEE), "assignee")

    def test_updates_still_go_to_the_end_user_only(self):
        """Unchanged by this - an update email is the requester's status report,
        not a queue notification."""
        self.assertEqual(list(self._to(self._ticket(), "updated")), [REQUESTER])

    # ── the approval gate ────────────────────────────────────────────────
    def test_a_parked_request_does_not_ask_anyone_to_assign_it(self):
        t = self._ticket(type="access_request", approval_status="pending")
        self.assertEqual(list(self._to(t, "created")), [REQUESTER])

    def test_once_approved_the_admins_are_asked(self):
        t = self._ticket(type="access_request", approval_status="approved")
        self.assertIn(ADMIN, self._to(t, "created"))

    def test_approval_required_goes_only_to_the_named_approver(self):
        t = self._ticket(type="access_request", approval_status="pending",
                         approver_email=OWNER)
        self.assertEqual(self._to(t, "approval_required"), {OWNER: "approver"})

    # ── nobody home ──────────────────────────────────────────────────────
    def test_with_no_admins_it_falls_back_to_the_configured_desk(self):
        self.db.query(models.NexusRole).delete()
        self.db.commit()
        self.assertEqual(self._to(self._ticket(), "created").get(FALLBACK), "it_admin")

    def test_the_gap_is_logged_either_way(self):
        self.db.query(models.NexusRole).delete()
        self.db.commit()
        self._to(self._ticket(), "created", cfg={"ticketAdminEmail": ""})
        self.db.commit()   # sessions are autoflush=False - the log row is not visible until then
        kinds = [a.type for a in self.db.query(models.TaskActivity).all()]
        self.assertIn("notify_gap", kinds)

    def test_an_offboarded_admin_is_not_emailed(self):
        self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name="X", work_email=ADMIN,
                                         company="co", status="offboarded"))
        self.db.commit()
        got = self._to(self._ticket(), "created")
        self.assertNotIn(ADMIN, got)
        self.assertIn(OWNER, got)   # the rest of the desk still hears about it

    def test_an_admin_who_raised_the_ticket_is_labelled_requester_not_twice(self):
        """First role wins - they must never receive two copies of one event."""
        got = self._to(self._ticket(requester_email=ADMIN), "created")
        self.assertEqual(got[ADMIN], "requester")


class ConfiguredDeskTests(unittest.TestCase):
    """The desk is chosen in Ticket -> Manage, not derived (Aug 2026).

    Falling back to "every administrator" tied running the service desk to
    holding app-wide admin - so letting somebody triage tickets meant handing
    them the whole application. The roster is now a setting; administrators
    remain the fallback for a workspace that has not configured one, so tickets
    are never routed to nobody.
    """

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.NexusEmployee, models.TaskTicket, models.NexusRole,
                  models.NexusSetting, models.TaskActivity):
            self.db.query(m).delete()
        self.db.commit()
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.commit()

    def _set_desk(self, emails):
        ticket_notify.save_settings(self.db, {"agentEmails": emails}, "someone@greensglobal.com")

    def test_an_unconfigured_desk_falls_back_to_the_administrators(self):
        """Never nobody - a workspace that has not set this up still routes."""
        self.assertEqual(ticket_notify.ticket_agents(self.db), [ADMIN])

    def test_a_configured_desk_replaces_the_administrators(self):
        """The point of the setting: an agent needs no admin rights, and an
        admin who does not work tickets stops being paged about them."""
        self._set_desk([AGENT])
        self.assertEqual(ticket_notify.ticket_agents(self.db), [AGENT])

    def test_the_roster_is_normalized(self):
        self._set_desk(["  MiXeD@Greensglobal.Com  ", "mixed@greensglobal.com", ""])
        self.assertEqual(ticket_notify.ticket_agents(self.db), ["mixed@greensglobal.com"])

    def test_new_tickets_email_the_configured_desk(self):
        self._set_desk([AGENT])
        t = models.TaskTicket(id=str(uuid.uuid4()), code="TKT-2", subject="S", type="bug",
                              requester_email=REQUESTER, status="new", approval_status="none",
                              created_at="", modified_at="")
        self.db.add(t)
        self.db.commit()
        # The real cfg, as notify_ticket_event passes it - a bare dict would not
        # carry the saved roster.
        cfg = ticket_notify.get_settings(self.db)
        got = dict(ticket_notify._recipients_for(self.db, t, "created", cfg))
        self.assertEqual(got.get(AGENT), "it_admin")
        self.assertNotIn(ADMIN, got)   # not on the desk, so not paged

    def test_an_offboarded_agent_is_not_emailed(self):
        self._set_desk([AGENT, OWNER])
        self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name="X", work_email=AGENT,
                                         company="co", status="offboarded"))
        self.db.commit()
        got = ticket_notify._agent_recipients(self.db, ticket_notify.get_settings(self.db))
        self.assertEqual(got, [OWNER])

    def test_the_roster_itself_still_lists_them(self):
        """_agent_recipients filters for SENDING. Membership is a separate
        question - an offboarded agent is off the desk by being offboarded, not
        by being scrubbed from a list somebody has to remember to edit."""
        self._set_desk([AGENT])
        self.assertIn(AGENT, ticket_notify.ticket_agents(self.db))


class MultiCompanyDeskTests(unittest.TestCase):
    """Company-scoped rosters (Aug 2026): a ticket's own company_id picks its
    desk from agentEmailsByCompany first, falling through to the flat
    agentEmails list and then administrators - same fallback chain as before,
    just with a company-specific rung added on top."""

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.NexusEmployee, models.TaskTicket, models.NexusRole,
                  models.NexusSetting, models.TaskActivity):
            self.db.query(m).delete()
        self.db.commit()
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.commit()
        self.co_a, self.co_b = "company-a", "company-b"

    def _ticket(self, company_id, **kw):
        kw.setdefault("requester_email", REQUESTER)
        kw.setdefault("approval_status", "none")
        t = models.TaskTicket(id=str(uuid.uuid4()), code="TKT-3", subject="S", type="bug",
                              status="new", company_id=company_id, created_at="", modified_at="", **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def test_a_companys_own_roster_is_used_for_its_tickets(self):
        ticket_notify.save_settings(self.db, {"agentEmailsByCompany": {self.co_a: [AGENT]}}, "x")
        cfg = ticket_notify.get_settings(self.db)
        self.assertEqual(ticket_notify.ticket_agents(self.db, cfg, company_id=self.co_a), [AGENT])

    def test_a_different_companys_ticket_is_not_routed_to_it(self):
        """The whole point: Company A's roster must not page Company B."""
        ticket_notify.save_settings(self.db, {"agentEmailsByCompany": {self.co_a: [AGENT]}}, "x")
        cfg = ticket_notify.get_settings(self.db)
        got = dict(ticket_notify._recipients_for(self.db, self._ticket(self.co_b), "created", cfg))
        self.assertNotIn(AGENT, got)
        self.assertIn(ADMIN, got)   # co_b has no roster of its own -> falls back to administrators

    def test_a_company_with_no_roster_falls_back_to_the_flat_list(self):
        ticket_notify.save_settings(
            self.db, {"agentEmails": [FALLBACK], "agentEmailsByCompany": {self.co_a: [AGENT]}}, "x")
        cfg = ticket_notify.get_settings(self.db)
        self.assertEqual(ticket_notify.ticket_agents(self.db, cfg, company_id=self.co_b), [FALLBACK])

    def test_no_company_id_behaves_exactly_like_before(self):
        """Every existing caller that never passes company_id must see the
        old, single flat-list behaviour untouched."""
        ticket_notify.save_settings(
            self.db, {"agentEmails": [FALLBACK], "agentEmailsByCompany": {self.co_a: [AGENT]}}, "x")
        cfg = ticket_notify.get_settings(self.db)
        self.assertEqual(ticket_notify.ticket_agents(self.db, cfg), [FALLBACK])

    def test_all_agents_is_the_union_across_every_company(self):
        ticket_notify.save_settings(
            self.db, {"agentEmails": [FALLBACK],
                      "agentEmailsByCompany": {self.co_a: [AGENT], self.co_b: [OWNER]}}, "x")
        cfg = ticket_notify.get_settings(self.db)
        self.assertEqual(set(ticket_notify.all_agents(self.db, cfg)), {FALLBACK, AGENT, OWNER})

    def test_on_desk_recognizes_a_company_only_agent(self):
        """An agent staffed on ONE company's desk, and nowhere else, must still
        register as "on the desk" for queue-visibility purposes."""
        import routers.tickets as tickets_router
        ticket_notify.save_settings(self.db, {"agentEmailsByCompany": {self.co_a: [AGENT]}}, "x")
        self.assertTrue(tickets_router._on_desk(self.db, {"email": AGENT}))
        self.assertFalse(tickets_router._on_desk(self.db, {"email": "nobody@greensglobal.com"}))


class DeliveryTests(unittest.TestCase):
    """Who is copied, what happens when a send fails, and what one bad row
    may not do to the rest (Tickets review, 12/31/2026)."""
    OPS = "ops@greensglobal.com"

    def setUp(self):
        import cache
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.NexusEmployee, models.TaskTicket, models.NexusRole, models.TaskActivity, models.HrEntity,
                  models.TicketEmailLog, models.NexusNotification, models.NexusSetting, models.TaskComment):
            self.db.query(m).execution_options(include_deleted=True, include_confidential=True).delete()
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.add(models.NexusRole(email=OWNER, role="owner"))
        self.db.commit()
        cache.settings_config.invalidate()
        self.addCleanup(cache.settings_config.invalidate)
        ticket_notify.save_settings(self.db, {"defaultCc": [self.OPS]}, "test")
        self.sent, self.down = [], False
        p = patch("graph_mail.send_mail", side_effect=self._send)
        p.start()
        self.addCleanup(p.stop)

    def _send(self, **kw):
        if self.down:
            raise ticket_notify.graph_mail.GraphMailError("Graph is down")
        self.sent.append(kw)
        return {}

    def _ticket(self, **kw):
        base = dict(id=str(uuid.uuid4()), code="000318", subject="Gate keypad", status="open", type="other",
                    priority="medium", requester_email=REQUESTER, approval_status="none", created_at=_ago(days=1),
                    modified_at=_ago(days=1))
        base.update(kw)
        t = models.TaskTicket(**base)
        self.db.add(t)
        self.db.commit()
        return t

    def _rows(self):
        self.db.expire_all()
        return self.db.query(models.TicketEmailLog).all()

    def _status(self, t):
        self.db.expire_all()
        return self.db.get(models.TaskTicket, t.id).status

    # ── Default CC ───────────────────────────────────────────────────────
    def test_default_cc_gets_one_copy_of_an_event_on_a_desk_email(self):
        ticket_notify.notify_ticket_event(self._ticket().id, "created", REQUESTER)
        self.assertEqual(len(self.sent), 3)
        copied = [m["to"] for m in self.sent if self.OPS in (m["cc"] or [])]
        self.assertEqual(copied, [[ADMIN]])

    def test_default_cc_is_never_on_an_ask_hr_ticket(self):
        ticket_notify.notify_ticket_event(self._ticket(confidential_desk="hr").id, "created", REQUESTER)
        self.assertTrue(self.sent)
        self.assertEqual([m["cc"] for m in self.sent if m["cc"]], [])

    def test_default_cc_skips_a_leaver_and_someone_with_their_own_copy(self):
        self.db.add(models.NexusEmployee(id="x", first_name="O", work_email=self.OPS, status="offboarded"))
        self.db.commit()
        ticket_notify.save_settings(self.db, {"defaultCc": [self.OPS, OWNER]}, "test")
        ticket_notify.notify_ticket_event(self._ticket().id, "created", REQUESTER)
        self.assertEqual([m["cc"] for m in self.sent if m["cc"]], [])

    # ── Who may be mailed ────────────────────────────────────────────────
    def test_removed_people_are_not_mailed_and_a_rehire_is(self):
        E = models.NexusEmployee
        self.db.add(E(id="gone", first_name="G", work_email="gone@greensglobal.com", status="active",
                      deleted_at=_ago(days=2)))
        self.db.add(E(id="a-old", first_name="R", work_email="back@greensglobal.com", status="offboarded"))
        self.db.add(E(id="b-new", first_name="R", work_email="Back@greensglobal.com", status="active"))
        self.db.commit()
        self.assertFalse(ticket_notify._is_sendable(self.db, "gone@greensglobal.com"))
        self.assertTrue(ticket_notify._is_sendable(self.db, "back@greensglobal.com"))
        self.assertTrue(ticket_notify._is_sendable(self.db, "unknown@greensglobal.com"))

    # ── Approval decisions ───────────────────────────────────────────────
    def test_a_decision_is_mailed_to_the_requester_only(self):
        t = self._ticket(approval_status="rejected", approval_note="No budget until March", status="closed",
                         approver_email=ADMIN)
        ticket_notify.notify_ticket_event(t.id, "rejected", ADMIN)
        self.assertEqual([m["to"] for m in self.sent], [[REQUESTER]])
        self.assertIn("No budget until March", self.sent[0]["html"])
        self.assertIn("Your Request Was Rejected", self.sent[0]["html"])
        self.sent.clear()
        ticket_notify.notify_ticket_event(t.id, "approved", ADMIN)
        self.assertIn("Your Request Was Approved", self.sent[0]["html"])
        self.sent.clear()
        ticket_notify.notify_ticket_event(t.id, "approved", REQUESTER)   # their own decision
        ticket_notify.save_settings(self.db, {"enabledEvents": {"approved": False}}, "test")
        ticket_notify.notify_ticket_event(t.id, "approved", ADMIN)       # switched off
        self.assertEqual(self.sent, [])

    # ── Failed sends ─────────────────────────────────────────────────────
    def test_retries_back_off_and_the_last_failure_tells_a_supervisor(self):
        self.down = True
        t = self._ticket()
        ticket_notify.notify_ticket_event(t.id, "updated", ADMIN, latest_comment="<p>Hi</p>")
        row = self._rows()[0]
        self.assertEqual((row.status, row.attempts), ("failed", 1))
        ticket_notify._retry_failed_once(self.db)
        self.assertEqual(self._rows()[0].attempts, 1)            # five minutes have not passed
        for n, wait in enumerate(ticket_notify._RETRY_WAIT_MIN, start=1):
            self.assertEqual(self.db.query(models.NexusNotification).count(), 0)
            row = self._rows()[0]
            row.updated_at = _ago(minutes=wait + 1)
            self.db.commit()
            ticket_notify._retry_failed_once(self.db)
            self.assertEqual(self._rows()[0].attempts, n + 1)
        self.assertEqual(self._rows()[0].html, "")
        bells = self.db.query(models.NexusNotification).all()
        self.assertEqual({b.recipient for b in bells}, {ADMIN, OWNER})
        self.assertIn(REQUESTER, bells[0].body)
        ticket_notify._retry_failed_once(self.db)                # given up: never again
        self.assertEqual((self._rows()[0].attempts, self.sent), (ticket_notify.MAX_ATTEMPTS, []))

    def test_one_bad_row_or_step_never_stops_the_rest(self):
        t = self._ticket(status="resolved", resolved_at=_ago(days=30))
        for key in ("bad", "good"):
            self.db.add(models.TicketEmailLog(id=key, ticket_id=t.id, event_type="resolved", idempotency_key=key,
                                              recipient=f"{key}@greensglobal.com", recipient_role="requester",
                                              status="failed", attempts=1, created_at=_ago(days=1),
                                              updated_at=_ago(days=1), html="" if key == "bad" else "<p>x</p>"))
        self.db.commit()
        with patch.object(ticket_notify, "_rebuild_row", side_effect=ValueError("bad row")):
            ticket_notify._ticket_scan_once()
        self.assertEqual({r.id: r.status for r in self._rows()}, {"bad": "failed", "good": "sent"})
        self.assertEqual(self._status(t), "closed")
        with patch.object(ticket_notify, "_retry_failed_once", side_effect=ValueError("x")), \
                patch.object(ticket_notify, "_auto_close_once", side_effect=ValueError("x")), \
                patch("ticket_sla.scan_breaches") as breaches:
            ticket_notify._ticket_scan_once()
        breaches.assert_called_once()

    # ── Auto-close ───────────────────────────────────────────────────────
    def _say(self, t, who, when):
        self.db.add(models.TaskComment(id=str(uuid.uuid4()), task_id=t.id, author_email=who, body="<p>x</p>",
                                       internal=False, created_at=when))
        self.db.commit()

    def test_a_reply_after_it_was_resolved_holds_the_auto_close(self):
        t = self._ticket(status="resolved", resolved_at=_ago(days=30))
        self._say(t, REQUESTER, _ago(days=20))                   # "it is still broken"
        ticket_notify._auto_close_once(self.db)
        self.assertEqual(self._status(t), "resolved")
        self._say(t, ADMIN, _ago(days=2))                        # answered: the days count from here
        ticket_notify._auto_close_once(self.db)
        self.assertEqual(self._status(t), "resolved")
        plain = self._ticket(code="000319", status="resolved", resolved_at=_ago(days=30))
        self._say(plain, REQUESTER, _ago(days=40))               # written before it was resolved
        ticket_notify._auto_close_once(self.db)
        self.assertEqual((self._status(plain), self._status(t)), ("closed", "resolved"))


if __name__ == "__main__":
    unittest.main()
