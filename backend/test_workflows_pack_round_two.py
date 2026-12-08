"""The integration pass (Neil, 12/05/2026): the four things Workflows could not
hear - a document signed, a course completed, a purchase request decided and a
reimbursement decided - and three it could not do: post an announcement,
assign an item, ask for a form. Each action runs the module's OWN function as
the workflow's owner, so that module's gates decide; a retried step never
does it twice.

- Each is ONE emit at the module's own choke point, in that transaction, and
  writes exactly one outbox row with the registered fields.
- A row is seen only by the people the module itself shows it to.
- A signed Time Sheet and a performance review are never a "Document Is
  Signed" row for anyone.

Run alone (one file per process): python -m pytest test_workflows_pack_round_two.py
"""
import os
import tempfile
import unittest
import uuid

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import atexit  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import workflows  # noqa: E402
from workflows import catalog  # noqa: E402
from workflows.context import RunContext  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


CO, CO_B = "wfr2-co-a", "wfr2-co-b"
REP = "wfr2.rep@greensglobal.com"          # employee, reports to MGR
MGR = "wfr2.mgr@greensglobal.com"          # manager
HR = "wfr2.hr@greensglobal.com"            # the company's HR contact
OTHER = "wfr2.other@greensglobal.com"      # an employee in another company
ADMIN = "wfr2.admin@greensglobal.com"

U_REP = {"email": REP, "level": 1, "role": "employee"}
U_MGR = {"email": MGR, "level": 3, "role": "manager"}
U_HR = {"email": HR, "level": 1, "role": "employee"}
U_OTHER = {"email": OTHER, "level": 1, "role": "employee"}
U_ADMIN = {"email": ADMIN, "level": 4, "role": "administrator"}


class RoundTwoEvents(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        catalog.load_packs()

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.WorkflowEvent, models.ExpenseReimbursement, models.Requisition, models.ApprovalHistory,
                  models.NexusNotification, models.NexusEmployee, models.HrEntity, models.NexusRole,
                  models.KbCourse, models.KbCourseProgress, models.KbCertificate, models.HrSignRequest,
                  models.HrSignParty):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Greens A", hr_contact_email=HR))
        self.db.add(models.HrEntity(id=CO_B, name="Greens B"))
        for em, mgr, co in ((REP, MGR, CO), (MGR, "", CO), (HR, MGR, CO), (OTHER, "", CO_B), (ADMIN, "", CO)):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", work_email=em, first_name=em.split(".")[1].split("@")[0].title(),
                                             last_name="Test", manager_email=mgr, company=co, status="active"))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.add(models.NexusRole(email=ADMIN, role="administrator", assigned_by="test"))
        self.db.commit()
        auth.invalidate_role_cache()
        cache.module_grants.invalidate()

    def _events(self, key):
        self.db.expire_all()
        return (self.db.query(models.WorkflowEvent).filter(models.WorkflowEvent.key == key)
                .order_by(models.WorkflowEvent.at.asc()).all())

    # ── the catalog ────────────────────────────────────────────────────────
    def test_the_four_events_are_in_the_catalog_under_their_modules(self):
        want = {"envelope.signed": ("envelope", "documents"), "course.completed": ("course_completion", "kb"),
                "purchase_request.decided": ("purchase_request", "items"),
                "reimbursement.decided": ("reimbursement", "hr")}
        for key, (ent, module) in want.items():
            ev = catalog.EVENTS[key]
            self.assertEqual((ev.entity, ev.module), (ent, module), key)
            payload = catalog.sample_payload(ev)
            for f in payload["subject"]:
                self.assertIsNotNone(catalog.ENTITIES[ent].field(f), f"{key}: {f}")

    def test_who_may_build_on_each(self):
        ev = catalog.EVENTS
        # An employee builds on none of them; a manager on purchases, reimbursements and courses.
        for key in ("envelope.signed", "course.completed", "purchase_request.decided", "reimbursement.decided"):
            self.assertFalse(catalog.may_use_event(self.db, U_REP, ev[key]), key)
            self.assertTrue(catalog.may_use_event(self.db, U_ADMIN, ev[key]), key)
        for key in ("course.completed", "purchase_request.decided", "reimbursement.decided"):
            self.assertTrue(catalog.may_use_event(self.db, U_MGR, ev[key]), key)
        # Nexus Sign is HR's (or a Files Editor's) - a manager's tier alone does not open it.
        self.assertFalse(catalog.may_use_event(self.db, U_MGR, ev["envelope.signed"]))

    # ── a reimbursement ────────────────────────────────────────────────────
    def test_every_reimbursement_decision_is_one_event(self):
        from routers import reimbursements as rb
        r = rb.create(rb.ClaimIn(item="Monitor", amount=249.99, category="equipment", purchase_date="2026-10-17",
                                 vendor="Best Buy", details="Second screen", receipts=[]), user=U_REP, db=self.db)
        self.assertEqual(self._events("reimbursement.decided"), [])
        rb.decide(r["id"], rb.DecisionIn(action="approve"), user=U_MGR, db=self.db)
        rb.decide(r["id"], rb.DecisionIn(action="send_back", note="Receipt please"), user=U_HR, db=self.db)
        got = self._events("reimbursement.decided")
        self.assertEqual([(e.payload["changes"]["status"]["from"], e.payload["changes"]["status"]["to"],
                           e.payload["extra"]["step"], e.payload["extra"]["decision"]) for e in got],
                         [("submitted", "approver_approved", "approver", "approve"),
                          ("approver_approved", "sent_back", "hr", "send_back")])
        first = got[0]
        self.assertEqual((first.entity, first.subject_id, first.company_id, first.actor), ("reimbursement", r["id"], CO, MGR))
        self.assertEqual(first.payload["subject"]["employee"], REP)
        self.assertEqual(first.payload["subject"]["amount"], 249.99)
        self.assertEqual(got[1].payload["extra"]["note"], "Receipt please")
        # Seen by the claim's own people only.
        ent, row = catalog.ENTITIES["reimbursement"], self.db.get(models.ExpenseReimbursement, r["id"])
        self.assertEqual([ent.can_see(self.db, u, row) for u in (U_REP, U_MGR, U_HR, U_OTHER)], [True, True, True, False])

    # ── a purchase request ─────────────────────────────────────────────────
    def _requisition(self, rid):
        self.db.add(models.Requisition(id=rid, employee_name="Rep Test", employee_email=REP, company_id=CO,
                                       employee_dept="Operations", item="Label Printer", quantity=1, reason="Broken",
                                       status="pending_manager", submitted_by_email=REP,
                                       created_at="2026-12-01T16:00:00+00:00", updated_at="2026-12-01T16:00:00+00:00"))
        self.db.commit()

    def test_a_purchase_request_approved_or_rejected_is_one_event_each(self):
        from routers import requisitions as rq
        self._requisition("wfr2-pr1")
        self._requisition("wfr2-pr2")
        rq.approve_requisition("wfr2-pr1", rq.RequisitionApprove(manager_name="Mgr Test", allocator_email=HR,
                                                                 allocator_name="Hr Test"), user=U_MGR, db=self.db)
        rq.reject_requisition("wfr2-pr2", rq.RequisitionReject(manager_name="Mgr Test", rejection_reason="Not this year"),
                              user=U_MGR, db=self.db)
        got = {e.subject_id: e for e in self._events("purchase_request.decided")}
        self.assertEqual(set(got), {"wfr2-pr1", "wfr2-pr2"})
        a, b = got["wfr2-pr1"], got["wfr2-pr2"]
        self.assertEqual((a.payload["changes"]["status"]["to"], a.payload["extra"]["decision"], a.actor),
                         ("manager_approved", "approve", MGR))
        self.assertEqual(a.payload["subject"]["allocator_email"], HR)
        self.assertEqual((b.payload["changes"]["status"]["to"], b.payload["extra"]["note"]), ("rejected", "Not this year"))
        self.assertEqual(a.company_id, CO)
        # The requester, the picked buyer and a manager see it; a stranger does not.
        ent, row = catalog.ENTITIES["purchase_request"], self.db.get(models.Requisition, "wfr2-pr1")
        self.assertEqual([ent.can_see(self.db, u, row) for u in (U_REP, U_HR, U_MGR, U_OTHER)], [True, True, True, False])

    # ── a course ───────────────────────────────────────────────────────────
    def test_a_finished_course_is_one_event(self):
        import kb_core
        from routers import kb_training
        c = models.KbCourse(id="wfr2-course", title="Site Safety", course_code="LRN-900", status="published",
                            created_at=kb_core.now(), updated_at=kb_core.now())
        prog = models.KbCourseProgress(id="wfr2-prog", course_id=c.id, user_email=REP, lessons_done="[]", quiz_score=92,
                                       passed=True, started_at=kb_core.now(), completed_at="")
        self.db.add_all([c, prog])
        self.db.flush()
        kb_training._finish(self.db, c, prog, REP, with_score=True)
        self.db.commit()
        got = self._events("course.completed")
        self.assertEqual(len(got), 1)
        e = got[0]
        self.assertEqual((e.entity, e.subject_id, e.actor, e.company_id), ("course_completion", "wfr2-prog", REP, CO))
        self.assertEqual({k: e.payload["subject"][k] for k in ("course", "course_code", "person", "score", "passed")},
                         {"course": "Site Safety", "course_code": "LRN-900", "person": REP, "score": 92, "passed": True})
        self.assertTrue(e.payload["subject"]["completed_at"])
        ent, row = catalog.ENTITIES["course_completion"], self.db.get(models.KbCourseProgress, "wfr2-prog")
        self.assertEqual([ent.can_see(self.db, u, row) for u in (U_REP, U_MGR, U_OTHER)], [True, True, False])

    # ── a signed document ──────────────────────────────────────────────────
    def _envelope(self, rid, kind=""):
        self.db.add(models.HrSignRequest(id=rid, title="Hiring Packet - Rep Test", source="pdf", employee_id=f"emp-{REP}",
                                         entity_id=CO, status="completed", created_by=HR, link_kind=kind,
                                         created_at="2026-12-01T16:00:00+00:00", completed_at="2026-12-02T18:20:00+00:00"))
        for i, em in enumerate((REP, HR), start=1):
            self.db.add(models.HrSignParty(id=str(uuid.uuid4()), request_id=rid, email=em, name=em, ordinal=i,
                                           status="signed"))
        self.db.commit()
        return self.db.get(models.HrSignRequest, rid)

    def test_a_signed_document_names_its_people_and_nothing_else(self):
        req = self._envelope("wfr2-env")
        workflows.emit(self.db, "envelope.signed", subject=req, actor="", changes={"status": ("pending", "completed")})
        self.db.commit()
        e = self._events("envelope.signed")[0]
        self.assertEqual((e.entity, e.subject_id, e.company_id), ("envelope", "wfr2-env", CO))
        self.assertEqual(e.payload["subject"], {
            "title": "Hiring Packet - Rep Test", "kind": "", "status": "completed", "sender": HR, "subject": REP,
            "signers": [REP, HR], "created_at": "2026-12-01T16:00:00+00:00", "completed_at": "2026-12-02T18:20:00+00:00"})
        ent = catalog.ENTITIES["envelope"]
        # The sender and an administrator (an HR reader); never the signer's manager or a stranger.
        self.assertEqual([ent.can_see(self.db, u, req) for u in (U_HR, U_ADMIN, U_MGR, U_OTHER)],
                         [True, True, False, False])

    def test_a_time_sheet_or_a_review_is_nobodys_signed_document(self):
        ent = catalog.ENTITIES["envelope"]
        for i, kind in enumerate(("timesheet", "perf_review", "corrective_action")):
            req = self._envelope(f"wfr2-quiet-{i}", kind)
            self.assertEqual([ent.can_see(self.db, u, req) for u in (U_HR, U_ADMIN)], [False, False], kind)

    def test_the_one_place_an_envelope_completes_emits_and_leaves_the_quiet_kinds_out(self):
        import inspect
        from routers import esign
        src = inspect.getsource(esign._finalize)
        self.assertEqual(src.count('workflows.emit(db, "envelope.signed"'), 1)
        self.assertIn('not in ("timesheet", "perf_review", "corrective_action")', src)


class RoundTwoActions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        catalog.load_packs()

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.Announcement, models.AnnouncementRead, models.Item, models.ItemAssignment, models.ItemCheckout,
                  models.DocTemplate, models.NexusNotification, models.NexusEmployee, models.HrEntity,
                  models.NexusRole, models.HrDepartment):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Greens A", hr_contact_email=HR))
        self.db.add(models.HrEntity(id=CO_B, name="Greens B"))
        for em, mgr, co in ((REP, MGR, CO), (MGR, "", CO), (HR, MGR, CO), (OTHER, "", CO_B), (ADMIN, "", CO)):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", work_email=em, first_name=em.split(".")[1].split("@")[0].title(),
                                             last_name="Test", manager_email=mgr, company=co, status="active",
                                             department="Operations"))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.add(models.NexusRole(email=ADMIN, role="administrator", assigned_by="test"))
        self.db.commit()
        auth.invalidate_role_cache()
        cache.module_grants.invalidate()
        cache.people_directory.invalidate()

    def _ctx(self, user):
        rep = self.db.get(models.NexusEmployee, f"emp-{REP}")
        wf = models.Workflow(id="wf-r2", name="New Hire", owner_email=(user or {}).get("email", ""), company_id=CO)
        return RunContext(db=self.db, workflow=wf, definition={"v": 1, "settings": {}},
                          entity=catalog.ENTITIES["employee"], subject=rep,
                          payload={"subject": {}, "changes": {}, "extra": {}, "actor": MGR},
                          actor=MGR, run_as=user, company_id=CO)

    def _bells(self, email):
        self.db.expire_all()
        return (self.db.query(models.NexusNotification).filter(models.NexusNotification.recipient == email)
                .order_by(models.NexusNotification.created_at).all())

    # ── Post An Announcement ───────────────────────────────────────────────
    def test_only_an_administrator_posts_and_a_retry_never_posts_twice(self):
        act = catalog.ACTIONS["announcement.post"]
        params = {"title": "Welcome {{ subject.name }}", "body": "Say hello on the floor.", "requires_ack": True}
        self.assertIn("Only an Administrator", act.allowed(self._ctx(U_MGR), params))
        with self.assertRaises(PermissionError):
            act.run(self._ctx(U_MGR), params)
        self.assertEqual(act.allowed(self._ctx(None), params), "Posting an announcement needs a person's identity")
        ctx = self._ctx(U_ADMIN)
        self.assertEqual(act.plan(ctx, params),
                         'Would post the announcement "Welcome Rep Test" to everyone, asking each person to acknowledge it')
        out = act.run(ctx, params)
        again = act.run(ctx, params)                 # the same step, retried
        rows = self.db.query(models.Announcement).all()
        self.assertEqual(len(rows), 1)
        a = rows[0]
        self.assertEqual((a.title, a.audience, a.author_email, bool(a.requires_ack)), ("Welcome Rep Test", "company", ADMIN, True))
        self.assertEqual(out["announcement_id"], a.id)
        self.assertEqual(again["affected"][0]["id"], a.id)
        self.assertEqual(out["line"], 'Posted the announcement "Welcome Rep Test" to everyone')

    def test_a_department_post_needs_its_department(self):
        act = catalog.ACTIONS["announcement.post"]
        self.assertEqual(act.allowed(self._ctx(U_ADMIN), {"title": "T", "body": "B", "audience": "department"}),
                         "Pick the department the announcement is for")
        self.db.add(models.HrDepartment(id="wfr2-dep", company_id=CO, name="Operations"))
        self.db.commit()
        act.run(self._ctx(U_ADMIN), {"title": "Ops Note", "body": "B", "audience": "department", "department": "wfr2-dep"})
        a = self.db.query(models.Announcement).one()
        self.assertEqual((a.audience, a.department), ("department", "Operations"))

    # ── Assign An Item ─────────────────────────────────────────────────────
    def _item(self, iid="wfr2-item", ownership="permanent"):
        self.db.add(models.Item(id=iid, name="MacBook Pro 14", ownership_type=ownership, company_id=CO))
        self.db.commit()

    def test_an_item_is_assigned_through_item_managements_own_gates(self):
        from workflows.packs import items as pack
        act = catalog.ACTIONS["item.assign"]
        self._item()
        params = {"item": "wfr2-item", "to": [{"kind": "self"}]}
        self.assertEqual([o["value"] for o in pack._free_items(self.db)], ["wfr2-item"])
        self.assertIn("manager or hold the Item Management editor grant", act.allowed(self._ctx(U_REP), params))
        with self.assertRaises(PermissionError):
            act.run(self._ctx(U_REP), params)
        ctx = self._ctx(U_MGR)
        self.assertEqual(act.plan(ctx, params), "Would assign MacBook Pro 14 to Rep Test")
        out = act.run(ctx, params)
        act.run(ctx, params)                         # the same step, retried
        rows = self.db.query(models.ItemAssignment).all()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0].assignee_email, rows[0].status, rows[0].assigned_by_email),
                         (REP, "pending_acceptance", MGR))
        self.assertEqual(out["assignment_id"], rows[0].id)
        self.assertEqual([n.title for n in self._bells(REP)], ["Item assigned to you: MacBook Pro 14"])
        # It is held now: off the list, and another step is told why in the module's own words.
        self.assertEqual(pack._free_items(self.db), [])
        with self.assertRaises(RuntimeError) as cm:
            act.run(self._ctx(U_MGR), params)
        self.assertIn("already has a live assignment", str(cm.exception))

    def test_a_temporary_item_is_refused_in_item_managements_words(self):
        self._item("wfr2-tool", ownership="transient")
        with self.assertRaises(RuntimeError) as cm:
            catalog.ACTIONS["item.assign"].run(self._ctx(U_MGR), {"item": "wfr2-tool", "to": [{"kind": "self"}]})
        self.assertIn("temporary item", str(cm.exception))
        self.assertEqual(self.db.query(models.ItemAssignment).count(), 0)

    # ── Ask For A Form ─────────────────────────────────────────────────────
    def test_a_form_is_asked_only_of_the_people_who_may_fill_it(self):
        act = catalog.ACTIONS["form.ask"]
        self.db.add(models.DocTemplate(id="wfr2-form", name="Vehicle Check", doc_type="form", status="active",
                                       audience="company", created_by=ADMIN))
        self.db.add(models.DocTemplate(id="wfr2-draft", name="Draft Form", doc_type="form", status="draft",
                                       audience="company", created_by=ADMIN))
        self.db.commit()
        from workflows.packs import documents as pack
        self.assertEqual(pack._live_forms(self.db), [{"value": "wfr2-form", "label": "Vehicle Check"}])
        to = [{"kind": "self"}, {"kind": "person", "value": OTHER}]
        self.assertIn("manager or hold the Documents grant", act.allowed(self._ctx(U_REP), {"form": "wfr2-form"}))
        self.assertEqual(act.allowed(self._ctx(U_MGR), {"form": "wfr2-draft"}), "Pick a live form")
        ctx = self._ctx(U_MGR)
        out = act.run(ctx, {"form": "wfr2-form", "to": to, "note": "Before your first drive."})
        act.run(ctx, {"form": "wfr2-form", "to": to})        # the same step, retried
        self.assertEqual(out["sent"], [REP])
        self.assertIn("1 left out", out["line"])
        bells = self._bells(REP)
        self.assertEqual([(n.title, n.body) for n in bells], [("Form To Fill: Vehicle Check", "Before your first drive.")])
        import json
        self.assertEqual(json.loads(bells[0].action), {"view": "timeclock", "sub": "form:wfr2-form", "label": "Fill It"})
        self.assertEqual(self._bells(OTHER), [])


if __name__ == "__main__":
    unittest.main()
