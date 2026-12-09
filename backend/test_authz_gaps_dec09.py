"""Authorization gaps closed 12/09/2026.

- A job role hands over its grants: a role carrying a Super-only grant
  (pfs) or flagged to see every company is a Super Administrator's to
  assign, nobody assigns their own role, and a People editor below
  Administrator gives only grants they hold.
- A bell posted through the API: the sender is the signed-in caller, the
  recipient is inside the sender's companies, the action stays in Nexus.
- A Knowledge Base page lists only the tasks the reader could open.
- Walls: ticket components (shared desk-wide), requisition returns and
  history, department dashboard views, a feature request's ticket thread.
- A leaver's tokens end at Offboard, and a Build Token of someone who left
  is refused.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_authz_gaps_dec09.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

COA, COB = "ent-dec09-a", "ent-dec09-b"
SUPER = "super.dec09@greensglobal.com"
ADMIN = "admin.dec09@greensglobal.com"
HRED = "hred.dec09@greensglobal.com"       # People editor, Employee tier
MGR = "mgr.dec09@greensglobal.com"         # Manager, company A, Ops
AEMP = "aemp.dec09@greensglobal.com"       # company A, Ops, reports to MGR
AEMP2 = "aemp2.dec09@greensglobal.com"     # company A
BEMP = "bemp.dec09@greensglobal.com"       # company B, Finance
LEAVER = "leaver.dec09@greensglobal.com"

R_PLAIN = "jr-dec09-plain"
R_PLAIN2 = "jr-dec09-plain2"
R_PFS = "jr-dec09-pfs"
R_FLAG = "jr-dec09-flag"
R_ACCT = "jr-dec09-acct"
R_HR = "jr-dec09-hr"
HR_GRANT = "grp-dec09-hr"


def _u(email, role, level, **extra):
    return {"email": email, "role": role, "level": level, **extra}


class AuthzGaps(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        db = database.SessionLocal()
        try:
            for m in (models.NexusGroupMember, models.NexusGroup, models.NexusRole, models.HrEntity,
                      models.NexusSetting, models.NexusNotification, models.Task, models.KbTaskLink,
                      models.TaskTicketComponent, models.Requisition, models.ApprovalHistory,
                      models.DashboardView, models.ChangelogFeedback, models.DevNoteToken,
                      models.NexusMcpToken, models.AgentDevice, models.ActAsSession, models.ServerSession):
                db.query(m).delete(synchronize_session=False)
            db.query(models.TaskTicket).execution_options(include_confidential=True).delete(synchronize_session=False)
            db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
            db.add(models.HrEntity(id=COA, name="Alpha Co"))
            db.add(models.HrEntity(id=COB, name="Beta Co"))
            for i, (em, co, dept, mgr) in enumerate(((SUPER, COA, "IT", ""), (ADMIN, COA, "IT", ""),
                                                     (HRED, COA, "HR", ""), (MGR, COA, "Ops", ""),
                                                     (AEMP, COA, "Ops", MGR), (AEMP2, COA, "Ops", ""),
                                                     (BEMP, COB, "Finance", ""), (LEAVER, COA, "Ops", ""))):
                db.add(models.NexusEmployee(id=f"e-dec09-{i}", first_name=em.split(".")[0].title(), last_name="Test",
                                            work_email=em, status="active", deleted_at="", company=co,
                                            department=dept, manager_email=mgr))
            for em, role in ((SUPER, "owner"), (ADMIN, "administrator"), (MGR, "manager")):
                db.add(models.NexusRole(email=em, role=role))
            for rid, mods, flag in ((R_PLAIN, "", 0), (R_PLAIN2, "", 0), (R_PFS, "pfs:viewer", 0),
                                    (R_FLAG, "", 1), (R_ACCT, "accounting:full", 0), (R_HR, "hr:editor", 0)):
                db.add(models.NexusGroup(id=rid, name=rid, is_job_role=1, tier="employee", company_id=COA,
                                         allowed_modules=mods, is_global_admin=flag))
            db.add(models.NexusGroup(id=HR_GRANT, name="People editors", allowed_modules="hr:editor"))
            db.add(models.NexusGroupMember(group_id=HR_GRANT, email=HRED))
            db.add(models.NexusSetting(key="company_walls", value="on"))
            db.commit()
        finally:
            db.close()
        self._flush()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        self._flush()

    def _flush(self):
        cache.settings_config.invalidate()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()
        auth.invalidate_external_cache()

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        self._flush()

    # ── 1. job roles ─────────────────────────────────────────────────────────
    def test_admin_cannot_assign_a_role_with_a_super_only_grant(self):
        self._as(ADMIN)
        r = self.client.post(f"/jobroles/{R_PFS}/assign", json={"email": AEMP})
        self.assertEqual(r.status_code, 403, r.text)
        self._as(SUPER)
        r = self.client.post(f"/jobroles/{R_PFS}/assign", json={"email": AEMP})
        self.assertEqual(r.status_code, 200, r.text)

    def test_admin_cannot_assign_a_role_that_sees_every_company(self):
        self._as(ADMIN)
        r = self.client.post(f"/jobroles/{R_FLAG}/assign", json={"email": AEMP})
        self.assertEqual(r.status_code, 403, r.text)

    def test_nobody_assigns_their_own_role(self):
        for who in (ADMIN, SUPER):
            self._as(who)
            r = self.client.post(f"/jobroles/{R_PLAIN}/assign", json={"email": who})
            self.assertEqual(r.status_code, 403, f"{who}: {r.text}")
        self._as(ADMIN)
        r = self.client.post(f"/jobroles/{R_PLAIN}/assign", json={"email": AEMP})
        self.assertEqual(r.status_code, 200, r.text)

    def test_people_editor_gives_only_grants_they_hold(self):
        from routers import jobroles
        db = database.SessionLocal()
        try:
            me = _u(HRED, "employee", 1)
            acct = db.get(models.NexusGroup, R_ACCT)
            with self.assertRaises(HTTPException) as ctx:
                jobroles.check_can_assign(db, me, acct, AEMP, hr_path=True)
            self.assertEqual(ctx.exception.status_code, 403)
            pfs = db.get(models.NexusGroup, R_PFS)
            with self.assertRaises(HTTPException):
                jobroles.check_can_assign(db, me, pfs, AEMP, hr_path=True)
            # A grant they hold, at their level, and a role with no grants: fine.
            jobroles.check_can_assign(db, me, db.get(models.NexusGroup, R_HR), AEMP, hr_path=True)
            jobroles.check_can_assign(db, me, db.get(models.NexusGroup, R_PLAIN), AEMP, hr_path=True)
            with self.assertRaises(HTTPException):     # their own role, never
                jobroles.check_can_assign(db, me, db.get(models.NexusGroup, R_PLAIN), HRED, hr_path=True)
        finally:
            db.close()

    def test_role_change_swap_runs_the_same_guard(self):
        """The swap path (role_change.change_now) for a person who already
        holds a role refuses the accounting role for a People editor."""
        self._as(SUPER)
        self.assertEqual(self.client.post(f"/jobroles/{R_PLAIN}/assign", json={"email": AEMP}).status_code, 200)
        self._as(HRED)
        r = self.client.post(f"/jobroles/{R_ACCT}/assign", json={"email": AEMP, "reason": "Moved"})
        self.assertEqual(r.status_code, 403, r.text)
        r = self.client.post(f"/jobroles/{R_PLAIN2}/assign", json={"email": AEMP, "reason": "Moved"})
        self.assertEqual(r.status_code, 200, r.text)

    # ── 2. notifications ─────────────────────────────────────────────────────
    def _bell(self, user, **kw):
        from routers import notifications as n
        body = n.NotificationIn(**{"id": "x", "type": "info", "title": "Hi", "body": "There", **kw})
        db = database.SessionLocal()
        try:
            out = n.create_notification(body, user, db)
            return db.get(models.NexusNotification, out["id"])
        finally:
            db.close()

    def test_bell_sender_is_the_caller(self):
        row = self._bell(_u(MGR, "manager", 3), recipient=AEMP, requested_by=SUPER)
        self.assertEqual(row.requested_by, MGR)

    def test_bell_stays_inside_the_company_wall(self):
        with self.assertRaises(HTTPException) as ctx:
            self._bell(_u(MGR, "manager", 3), recipient=BEMP)
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(self._bell(_u(SUPER, "owner", 5), recipient=BEMP).recipient, BEMP)

    def test_bell_action_links_only_inside_nexus(self):
        from routers.notifications import _clean_action
        mgr = _u(MGR, "manager", 3)
        with self.assertRaises(HTTPException) as ctx:
            self._bell(mgr, recipient=AEMP, action={"url": "https://evil.example"})
        self.assertEqual(ctx.exception.status_code, 400)
        for bad in ({"view": " JavaScript:alert(1)"}, {"href": "//evil.example/x"},
                    {"label": "Open", "path": "evil"}, {"x": [{"y": "data:text/html,hi"}]}, ["view"]):
            with self.assertRaises(HTTPException, msg=str(bad)):
                _clean_action(bad)
        row = self._bell(mgr, recipient=AEMP, action={"view": "tasks", "sub": "task:1", "label": "Open Task",
                                                      "url": "/tasks"})
        self.assertIn('"view": "tasks"', row.action)

    # ── 3. a page's tasks ────────────────────────────────────────────────────
    def test_page_tasks_lists_only_tasks_the_reader_could_open(self):
        import kb_access
        from routers import kb
        db = database.SessionLocal()
        saved = kb_access.get_page
        try:
            for tid, co, access, assignee in (("t-dec09-a", COA, "org", ""), ("t-dec09-b", COB, "org", ""),
                                              ("t-dec09-priv", COA, "private", ""),
                                              ("t-dec09-mine", COA, "private", AEMP)):
                # Its own project: an assignee sees the whole project their task is in.
                db.add(models.Task(id=tid, title=tid, company_id=co, access_level=access, project_id=f"p-{tid}",
                                   assignee_email=assignee, created_by=SUPER, owner_email=SUPER, deleted_at=""))
                db.add(models.KbTaskLink(id=f"l-{tid}", doc_id="doc-dec09", task_id=tid, created_at="2026-12-09"))
            db.commit()
            kb_access.get_page = lambda _db, _id, _u: type("D", (), {"id": "doc-dec09"})()
            got = {t["task_id"] for t in kb.page_tasks("doc-dec09", _u(AEMP, "employee", 1), db)["tasks"]}
            self.assertEqual(got, {"t-dec09-a", "t-dec09-mine"})
            got = {t["task_id"] for t in kb.page_tasks("doc-dec09", _u(MGR, "manager", 3), db)["tasks"]}
            self.assertEqual(got, {"t-dec09-a", "t-dec09-priv", "t-dec09-mine"})
        finally:
            kb_access.get_page = saved
            db.close()

    # ── 4. walls ─────────────────────────────────────────────────────────────
    def test_walled_manager_cannot_delete_a_shared_component(self):
        from routers import tickets
        db = database.SessionLocal()
        try:
            db.add(models.TaskTicketComponent(id="c-dec09", name="Network"))
            db.commit()
            with self.assertRaises(HTTPException) as ctx:
                tickets.delete_ticket_component("c-dec09", _u(MGR, "manager", 3), db)
            self.assertEqual(ctx.exception.status_code, 403)
            tickets.delete_ticket_component("c-dec09", _u(ADMIN, "administrator", 4), db)
            self.assertIsNone(db.get(models.TaskTicketComponent, "c-dec09"))
        finally:
            db.close()

    def _req(self, db, rid, email, co, status="asset_allocated"):
        db.add(models.Requisition(id=rid, employee_name="X", employee_email=email, employee_dept="Ops",
                                  item="Laptop", status=status, company_id=co, created_at="2026-12-09",
                                  updated_at="2026-12-09"))
        db.add(models.ApprovalHistory(requisition_id=rid, action="Submitted", action_by="X", action_role="Employee",
                                      created_at="2026-12-09"))
        db.commit()

    def test_requisition_return_and_history_follow_the_list_rule(self):
        from routers import requisitions as rq
        db = database.SessionLocal()
        try:
            self._req(db, "rq-dec09-b", BEMP, COB)
            self._req(db, "rq-dec09-a", AEMP2, COA)
            body = rq.RequisitionReturn(initiated_by="Someone")
            sup = _u(AEMP, "supervisor", 2)
            for rid in ("rq-dec09-b", "rq-dec09-a"):      # a supervisor, not theirs
                with self.assertRaises(HTTPException):
                    rq.initiate_return(rid, body, sup, db)
            with self.assertRaises(HTTPException):          # a manager across the wall
                rq.initiate_return("rq-dec09-b", body, _u(MGR, "manager", 3), db)
            with self.assertRaises(HTTPException):
                rq.get_approval_history("rq-dec09-b", _u(MGR, "manager", 3), db)
            self.assertEqual(len(rq.get_approval_history("rq-dec09-a", _u(MGR, "manager", 3), db)), 1)
            self.assertEqual(len(rq.get_approval_history("rq-dec09-a", _u(AEMP2, "employee", 1), db)), 1)
            out = rq.initiate_return("rq-dec09-a", body, _u(AEMP2, "employee", 1), db)
            self.assertEqual(out.status, "return_initiated")
        finally:
            db.close()

    def test_every_requisition_route_keeps_the_company_wall(self):
        from routers import requisitions as rq
        db = database.SessionLocal()
        try:
            self._req(db, "rq-dec09-b", BEMP, COB)
            mgr = _u(MGR, "manager", 3)
            for route in (rq.approve_requisition, rq.reject_requisition, rq.mark_ordered, rq.fulfill_requisition,
                          rq.allocate_asset, rq.confirm_return, rq.mark_lost, rq.initiate_return):
                with self.assertRaises(HTTPException, msg=route.__name__) as ctx:
                    route("rq-dec09-b", None, mgr, db)
                self.assertEqual(ctx.exception.status_code, 404, route.__name__)
            self.assertEqual(rq._walled(db, _u(SUPER, "owner", 5), "rq-dec09-b").id, "rq-dec09-b")
        finally:
            db.close()

    def test_offer_role_pick_follows_the_job_role_rules(self):
        import hr_life_events as hle
        db = database.SessionLocal()
        try:
            for who, role_id in ((_u(HRED, "employee", 1), R_ACCT), (_u(HRED, "employee", 1), R_PFS),
                                 (_u(ADMIN, "administrator", 4), R_PFS), (_u(ADMIN, "administrator", 4), R_FLAG)):
                with self.assertRaises(hle.PacketError, msg=f"{who['email']} {role_id}"):
                    hle.check_role_pick(db, who, role_id)
            hle.check_role_pick(db, _u(HRED, "employee", 1), R_HR)
            hle.check_role_pick(db, _u(ADMIN, "administrator", 4), R_ACCT)
            hle.check_role_pick(db, _u(SUPER, "owner", 5), R_PFS)
        finally:
            db.close()

    def test_hired_role_is_rechecked_against_whoever_picked_it(self):
        db = database.SessionLocal()
        try:
            def held(email):
                return {m.group_id for m in db.query(models.NexusGroupMember)
                        .filter(models.NexusGroupMember.email == email).all()}
            ev = lambda by, rid: type("Ev", (), {"created_by": by, "inputs": {"role_id": rid}})()  # noqa: E731
            for i, (by, rid, applied) in enumerate(((ADMIN, R_PFS, False), (SUPER, R_PFS, True),
                                                    ("", R_PFS, False), ("", R_FLAG, False),
                                                    ("", R_ACCT, True), (HRED, R_ACCT, False))):
                email = f"hire{i}.dec09@greensglobal.com"
                emp = models.NexusEmployee(id=f"e-hire-{i}", first_name="New", last_name="Hire", work_email=email,
                                           status="active", deleted_at="", company=COA)
                db.add(emp)
                db.flush()
                hr.adopt_pending_role(db, emp, "someone", ev(by, rid))
                db.flush()
                self.assertEqual(rid in held(email), applied, f"{by or 'nobody'} -> {rid}")
            db.rollback()
        finally:
            db.close()

    def test_department_view_only_into_a_department_in_reach(self):
        from routers import dashboards as dash
        db = database.SessionLocal()
        try:
            mgr = _u(MGR, "manager", 3)
            with self.assertRaises(HTTPException) as ctx:
                dash.create_view(dash.ViewIn(scope="department", department="Finance"), mgr, db)
            self.assertEqual(ctx.exception.status_code, 403)
            self.assertEqual(dash.create_view(dash.ViewIn(scope="department", department="Ops"), mgr, db)["department"], "Ops")
            self.assertEqual(dash.create_view(dash.ViewIn(scope="department", department="Finance"),
                                              _u(ADMIN, "administrator", 4), db)["department"], "Finance")
        finally:
            db.close()

    def test_feature_request_thread_follows_the_ticket_read_rule(self):
        from routers import changelog_lifecycle as cl
        db = database.SessionLocal()
        try:
            db.add(models.TaskTicket(id="tk-dec09", subject="Please add X", status="new", requester_email=BEMP,
                                     created_by_email=BEMP, company_id=COB))
            db.add(models.ChangelogFeedback(id="fr-dec09", entry_id="", email=BEMP, kind="request", ticket_id="tk-dec09"))
            db.commit()
            with self.assertRaises(HTTPException) as ctx:
                cl._request_ticket(db, "fr-dec09", _u(MGR, "manager", 3))
            self.assertIn(ctx.exception.status_code, (403, 404))
            r, t = cl._request_ticket(db, "fr-dec09", _u(BEMP, "employee", 1))     # their own
            self.assertEqual(t.id, "tk-dec09")
        finally:
            db.close()

    # ── 5. a leaver's tokens ─────────────────────────────────────────────────
    def test_offboard_ends_every_token_and_act_as_they_started(self):
        from routers import dev_notes
        raw = dev_notes.TOKEN_PREFIX + "dec09leaver"
        db = database.SessionLocal()
        try:
            db.add(models.DevNoteToken(id="bt-dec09", email=LEAVER, token_hash=dev_notes._hash(raw),
                                       created_at="2026-12-01", expires_at="2099-01-01T00:00:00+00:00", revoked_at=""))
            db.add(models.NexusMcpToken(id="mcp-dec09", email=LEAVER, token_hash="h-dec09",
                                        expires_at="2099-01-01", revoked_at=""))
            db.add(models.AgentDevice(id="ag-dec09", employee_email=LEAVER, token_hash="ah-dec09", revoked=0))
            db.add(models.AgentDevice(id="ag-dec09-shared", employee_email=AEMP, token_hash="ah2", revoked=0,
                                      active_email=LEAVER))
            db.add(models.ActAsSession(id="aa-dec09", real_email=LEAVER, target_email=AEMP,
                                       expires_at="2099-01-01", ended_at=""))
            db.add(models.ActAsSession(id="aa-dec09-on", real_email=MGR, target_email=LEAVER,
                                       expires_at="2099-01-01", ended_at=""))
            db.commit()
        finally:
            db.close()
        saved = (hr._graph_token, hr._graph_set_signin, hr._graph_revoke_sessions, hr._graph_remove_all_licenses)
        hr._graph_token = lambda: "tok"
        hr._graph_set_signin = hr._graph_revoke_sessions = lambda *a: None
        hr._graph_remove_all_licenses = lambda *a: "0"
        db = database.SessionLocal()
        try:
            row = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == LEAVER).first()
            out = hr.apply_status_change(db, row, hr.StatusChangeIn(
                status="offboarded", reason="Resigned", effectiveDate="2026-12-09"), HR_GRANT)
        finally:
            hr._graph_token, hr._graph_set_signin, hr._graph_revoke_sessions, hr._graph_remove_all_licenses = saved
            db.close()
        self.assertEqual(out["m365"]["nexusTokens"],
                         {"buildTokens": 1, "mcpTokens": 1, "agentDevices": 1, "actAsSessions": 1})
        db = database.SessionLocal()
        try:
            self.assertTrue(db.get(models.DevNoteToken, "bt-dec09").revoked_at)
            self.assertTrue(db.get(models.NexusMcpToken, "mcp-dec09").revoked_at)
            self.assertEqual(db.get(models.AgentDevice, "ag-dec09").revoked, 1)
            shared = db.get(models.AgentDevice, "ag-dec09-shared")
            self.assertEqual((shared.revoked, shared.active_email), (0, ""))
            self.assertTrue(db.get(models.ActAsSession, "aa-dec09").ended_at)
            self.assertFalse(db.get(models.ActAsSession, "aa-dec09-on").ended_at)   # the actor's to end
            # A Build Token row left live (say, made before this release) is refused too.
            db.query(models.DevNoteToken).filter(models.DevNoteToken.id == "bt-dec09").update({"revoked_at": ""})
            db.commit()
            auth.invalidate_external_cache()
            with self.assertRaises(HTTPException) as ctx:
                dev_notes._resolve_token("Bearer " + raw, db)
            self.assertEqual(ctx.exception.status_code, 403)
            self.assertIn("no longer works here", ctx.exception.detail)
        finally:
            db.close()

    def test_build_token_of_someone_still_here_is_not_refused_as_a_leaver(self):
        import leaver_tokens
        self.assertFalse(leaver_tokens.has_left(AEMP))
        self.assertFalse(leaver_tokens.has_left("nobody.dec09@greensglobal.com"))


if __name__ == "__main__":
    unittest.main()
