"""Tickets read and written outside routers/tickets.py (the 01/01/2027 review).

  * Act As never opens Ask HR: not as the requester, not as the HR contact
    being acted as, a Super Administrator included - over HTTP;
  * a shared HR contact works another company's request with the walls on;
  * a maintenance record's invoice is the desk's file, still on the record;
  * a person's Asset Management limits hold on a unit card, a lead property's
    parcels and the map spots;
  * the Daily Briefing never tells a requester about an internal note, nor an
    approver about a ticket already closed;
  * a batch line and a recurring service stand on their unit;
  * Suggest Property Links and a property's list do not read once a ticket;
  * a dismissal is merged, and a linked suggestion answers with the link only;
  * a long Ask HR message is refused, never cut.

Throwaway sqlite file, no network. Run on its own:
python -m pytest test_ticket_privacy_outside_desk.py
"""
import json
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.pop("SUPABASE_URL", None)

from fastapi import BackgroundTasks, FastAPI, HTTPException, Response  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import daily_briefing  # noqa: E402
import database  # noqa: E402
import hr_tickets  # noqa: E402
import maintenance_services as MS  # noqa: E402
import models  # noqa: E402
import ticket_confidential as TC  # noqa: E402
import ticket_files  # noqa: E402
import ticket_map_spot  # noqa: E402
import ticket_property_link as L  # noqa: E402
from routers import action_counts, ask_hr, my_work, notifications, task_config, unit_map  # noqa: E402
from routers import property_tickets as P  # noqa: E402
from routers import ticket_property as TP  # noqa: E402
from routers import ticket_walkthroughs as W  # noqa: E402
from routers import tickets as T  # noqa: E402
from routers.task_util import now_iso  # noqa: E402

JANE, BOSS, HR = "jane@greensglobal.com", "boss@greensglobal.com", "hr@greensglobal.com"
DESK, KIM, ADM = "desk@greensglobal.com", "kim@greensglobal.com", "adm@greensglobal.com"
LIM, LINKER = "lim@greensglobal.com", "linker@greensglobal.com"
FAC = "F1"


def user(email, level=1, role="employee", **kw):
    return {"email": email, "level": level, "role": role, **kw}


class OutsideTheDesk(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls.statements = [0]
        event.listen(database.engine, "before_cursor_execute",
                     lambda *a, **k: cls.statements.__setitem__(0, cls.statements[0] + 1))

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except OSError:
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for t in reversed(models.Base.metadata.sorted_tables):
            self.db.execute(t.delete())
        add = self.db.add
        add(models.HrEntity(id="c1", name="Greens", hr_contact_email=HR))
        add(models.HrEntity(id="c2", name="Greens India", hr_contact_email=HR))      # one HR person for both
        for email, co, boss in ((JANE, "c1", BOSS), (HR, "c1", BOSS), (BOSS, "c1", ""), (DESK, "c1", ""), (KIM, "c2", ""),
                                (ADM, "c1", ""), (LIM, "c1", ""), (LINKER, "c1", "")):
            e = models.NexusEmployee(id=email, first_name=email.split("@")[0].title(), last_name="X", work_email=email,
                                     company=co, status="active", identity_type="internal")
            e.manager_email = boss
            add(e)
        add(models.NexusRole(email=BOSS, role="manager"))
        add(models.NexusRole(email=ADM, role="administrator"))
        for gid, mods, who in (("g-desk", "tickets:full,property-asset:editor", DESK),
                               ("g-lim", "operations:viewer,property-asset:viewer", LIM),
                               ("g-link", "property-asset:editor", LINKER)):
            add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
            add(models.NexusGroupMember(group_id=gid, email=who))
        # Explicit desk access: an Asset Management grant is not a desk seat.
        add(models.NexusSetting(key="ticket_desk_access", value=json.dumps({"mode": "explicit"})))
        add(models.HrDepartment(id="d-fac", company_id="c1", name="Construction"))
        add(models.PropertyAsset(id="pal", name="Palisades Self Storage", payload={
            "kind": "property", "address": "26382 Palisades Dr", "city": "Dana Point"}))
        add(models.PropertyAsset(id="pal-2", name="Palisades Parcel 2", parent_id="pal", payload={"kind": "property"}))
        add(models.PropertyAsset(id="lead", name="Lead Lot", payload={"kind": "property"}))
        add(models.PropertyAsset(id="lead-2", name="Lead Lot Parcel", parent_id="lead", payload={"kind": "property"}))
        add(models.CubbyFacility(facility_id=FAC, name="Palisades Self Storage", data={}, enabled=True))
        for n in ("A101", "B7"):
            add(models.CubbyUnit(id=f"{FAC}:{n}", facility_id=FAC, unit_id=n, unit_name=n, status="RENTED"))
        self.db.commit()
        self._forget()
        self._site_models = L._site_models
        L._site_models = lambda: []

    def tearDown(self):
        L._site_models = self._site_models
        self.db.close()
        self._forget()

    # ── helpers ──
    def _forget(self):
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()
        auth._ext_cache.clear()

    def _walls_on(self):
        self.db.add(models.NexusSetting(key="company_walls", value="on"))
        self.db.commit()
        self._forget()

    def _ask(self, who=JANE, msg="My manager is harassing me"):
        return hr_tickets.file_ask_hr(self.db, user(who), "question", msg, BackgroundTasks())

    def _ticket(self, tid, **kw):
        row = dict(id=tid, code=tid[-6:], subject=f"Leak {tid}", status="open", priority="medium", requester_email=JANE,
                   company_id="c1", created_at=now_iso(), modified_at=now_iso(), approval_status="none")
        t = models.TaskTicket(**{**row, **kw})
        self.db.add(t)
        self.db.commit()
        return t

    def _count(self, fn):
        self.db.expire_all()
        self.statements[0] = 0
        out = fn()
        return self.statements[0], out

    def _act_as(self, target):
        """A client signed in as the manager and acting as `target`."""
        app = FastAPI()
        for r in (T.router, ask_hr.router, my_work.router, act_as.router, action_counts.router,
                  notifications.router, task_config.router):
            app.include_router(r)
        skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        dev, os.environ["NEXUS_DEV_EMAIL"] = os.environ.get("NEXUS_DEV_EMAIL"), BOSS

        def undo():
            auth.SKIP_AUTH = skip
            if dev is None:
                os.environ.pop("NEXUS_DEV_EMAIL", None)
            else:
                os.environ["NEXUS_DEV_EMAIL"] = dev
        self.addCleanup(undo)
        c = TestClient(app)
        r = c.post("/act-as/start", json={"target_email": target})
        self.assertEqual(r.status_code, 200, r.text)
        c.headers["X-Act-As-Session"] = r.json()["session_id"]
        return c

    # ── Act As ──
    def test_a_manager_acting_as_their_report_never_sees_what_they_asked_hr(self):
        t = self._ask()
        plain = self._ticket("plain")
        row = TC.include(self.db.query(models.TaskTicket)).filter_by(id=t["id"]).one()
        row.status = "waiting_user"
        self.db.commit()
        c = self._act_as(JANE)
        self.assertEqual([x["id"] for x in c.get("/task-tickets?mine=true").json()], [plain.id])
        self.assertEqual([x["id"] for x in c.get("/task-tickets").json()], [plain.id])
        self.assertEqual(c.get("/task-tickets/search?q=harass&header=true").json()["tickets"], [])
        self.assertEqual(c.get(f"/task-tickets/{t['id']}/comments").status_code, 404)
        self.assertEqual(c.post(f"/task-tickets/{t['id']}/comments", json={"body": "Never mind"}).status_code, 404)
        self.assertEqual(c.patch(f"/task-tickets/{t['id']}", json={"status": "resolved"}).status_code, 404)
        r = c.get("/me/work")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn(t["id"], r.text)
        self.assertEqual(action_counts._my_tickets(self.db, JANE), 1)
        self.assertEqual(action_counts._my_tickets(self.db, JANE, True), 0)

    def test_a_manager_acting_as_the_hr_contact_never_sees_the_hr_desk(self):
        t = self._ask()
        c = self._act_as(HR)
        self.assertFalse(c.get("/ask-hr/access").json()["hrDesk"])
        for path in ("/ask-hr/desk", "/ask-hr/earlier"):
            r = c.get(path)
            self.assertEqual(r.status_code, 403, path)
            self.assertIn("acting as someone", r.json()["detail"])
        self.assertEqual(c.post("/ask-hr/migrate").status_code, 403)
        self.assertEqual(c.get(f"/task-tickets/{t['id']}/comments").status_code, 404)
        # Nor the bells about it, in either list.
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=HR, ref_id=t["id"]).count())
        r = c.get("/notifications")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn(t["id"], r.text)
        # The Tasks module's own list, past its grant gate.
        listed = lambda **k: str(task_config.list_notifications(user=user(HR, 1, **k), db=self.db))  # noqa: E731
        self.assertIn(t["id"], listed())
        self.assertNotIn(t["id"], listed(acting_as=True))

    def test_a_super_administrator_acting_is_refused_too_and_reads_it_as_themselves(self):
        t = TC.include(self.db.query(models.TaskTicket)).filter_by(id=self._ask()["id"]).one()
        sup = user("sup@greensglobal.com", 5, "owner")
        self.assertTrue(TC.may_read(self.db, sup, t))
        for email in (JANE, HR, "other.admin@greensglobal.com"):
            acting = user(email, 4, acting_as=True, real_email=sup["email"], real_level=5)
            self.assertFalse(TC.may_read(self.db, acting, t))
            self.assertFalse(TC.may_work(self.db, acting, t))
            self.assertFalse(TC.is_hr_for(self.db, acting, "c1"))
            self.assertEqual(TC.hr_companies(self.db, acting), set())
            self.assertEqual(hr_tickets.desk_tickets(self.db, acting), [])
        self.assertTrue(TC.may_read(self.db, user(JANE), t))

    # ── the HR desk ──
    def test_a_shared_hr_contact_works_another_companys_request_with_the_walls_on(self):
        self._walls_on()
        t = self._ask(KIM, "A pay question")
        self.assertEqual(t["assigneeId"], HR)
        [row] = ask_hr.ask_hr_desk(user=user(HR), db=self.db)
        self.assertEqual((row["id"], row["requesterName"], row["hrCanWork"]), (t["id"], "Kim X", True))
        self.assertIn(t["id"], [r["id"] for r in my_work._my_open_tickets(self.db, user(HR), HR)])
        self.assertEqual(T.list_ticket_comments(t["id"], user=user(HR), db=self.db), [])
        # Not a door for anyone else: an administrator of c1 is not HR for c2.
        self.assertEqual(hr_tickets.desk_tickets(self.db, user(ADM, 4, "administrator")), [])

    def test_the_hr_desk_reads_its_names_once(self):
        def fill(n):
            for i in range(n):
                e = f"p{n}{i}@greensglobal.com"
                self.db.add(models.NexusEmployee(id=e, first_name="P", last_name=str(i), work_email=e, company="c1", status="active"))
                self.db.add(models.TaskTicket(id=f"h{n}-{i}", code=f"{n}{i}", subject="q", status="open", requester_email=e,
                                              company_id="c1", confidential_desk="hr", created_at=now_iso()))
            self.db.commit()
        fill(3)
        few, _ = self._count(lambda: ask_hr.ask_hr_desk(user=user(HR), db=self.db))
        fill(20)
        many, rows = self._count(lambda: ask_hr.ask_hr_desk(user=user(HR), db=self.db))
        self.assertEqual(len(rows), 23)
        self.assertLessEqual(many, few)

    def test_a_long_message_is_refused_never_cut(self):
        long = "x" * (hr_tickets.MESSAGE_MAX - 8) + " THE END"
        t = self._ask(msg=long)
        row = TC.include(self.db.query(models.TaskTicket)).filter_by(id=t["id"]).one()
        self.assertIn("THE END", row.description)
        with self.assertRaises(HTTPException) as cm:
            self._ask(msg=long + "!")
        self.assertEqual(cm.exception.status_code, 400)
        self.assertIn("20,000", cm.exception.detail)

    # ── files ──
    def test_the_invoice_is_the_desks_file_and_stays_on_the_record(self):
        self._ticket("t-done", status="resolved", resolution="done", resolved_at=now_iso(), property_asset_id="pal",
                     property_name="Palisades", assignee_email=DESK)
        url = "https://x.example.com/storage/v1/object/public/ticket-evidence/inv.pdf"
        P.add_maintenance_record("pal", "t-done", P.MaintenanceRecordBody(
            vendor="Acme", cost="4300", doc_url=url, doc_name="Acme invoice.pdf"), user=user(DESK), db=self.db)
        [a] = self.db.query(models.TaskAttachment).filter_by(task_id="t-done").all()
        self.assertTrue(a.internal)
        self.assertEqual(T.list_ticket_attachments("t-done", user=user(JANE), db=self.db), [])
        [rec] = P.property_tickets("pal", user=user(DESK), db=self.db)["records"]
        self.assertEqual((rec["docUrl"], rec["docName"]), (url, "Acme invoice.pdf"))

    def test_desk_side_knows_a_file_that_says_so_and_one_an_internal_note_shows(self):
        t = self._ticket("t-files")
        self.db.add(models.TaskComment(id="c1", task_id=t.id, author_email=DESK, internal=True, created_at=now_iso(),
                                       body='<p><img src="https://x.example.com/note.png"></p>'))
        for fid, url, internal in (("a", "https://x.example.com/plain.png", False), ("b", "https://x.example.com/note.png", False),
                                   ("c", "https://x.example.com/said.png", True)):
            self.db.add(models.TaskAttachment(id=fid, task_id=t.id, name=fid, kind="image", url=url, added_by=JANE,
                                              added_at=now_iso(), internal=internal))
        self.db.commit()
        test = ticket_files.desk_side(self.db, t)
        rows = self.db.query(models.TaskAttachment).filter_by(task_id=t.id).order_by(models.TaskAttachment.id).all()
        self.assertEqual([test(ticket_files.of(a)) for a in rows], [False, True, True])
        self.assertFalse(test({"url": "", "by": JANE, "at": ""}))
        self.assertEqual(ticket_map_spot._photos(self.db, [t.id])[t.id]["photo"], "https://x.example.com/plain.png")

    # ── Asset Management limits ──
    def test_a_persons_property_limits_hold_on_units_parcels_and_map_spots(self):
        self._ticket("t-unit", property_asset_id="pal", property_unit="A101")
        self._ticket("t-lead", property_asset_id="lead")
        self._ticket("t-parcel", property_asset_id="lead-2")
        who = user(LIM, 2, "supervisor")
        seen = lambda: [x["id"] for x in unit_map.unit_tickets(self.db, FAC, "A101", who)["open"]]  # noqa: E731
        listed = lambda: {x["id"] for x in P.property_tickets("lead", user=who, db=self.db)["open"]}  # noqa: E731
        self.assertEqual((seen(), listed()), (["t-unit"], {"t-lead", "t-parcel"}))       # no limits: everything
        self.db.add(models.NexusAccessScope(id="s1", email=LIM, module_id="property-asset", scope_type="property",
                                            scope_id="lead"))
        self.db.commit()
        self.assertEqual((seen(), listed()), ([], {"t-lead"}))
        import place_view
        import property_links
        lead = self.db.get(models.PropertyAsset, "lead")
        self.assertEqual(place_view.tickets(self.db, who, lead)["open"], 1)
        allowed = property_links.asset_scope(self.db, who)
        t = self.db.get(models.TaskTicket, "t-unit")
        self.assertFalse(ticket_map_spot._visible(self.db, t, who, None, allowed))
        self.assertTrue(ticket_map_spot._visible(self.db, t, who, None, None))

    # ── the briefing ──
    def test_the_briefing_speaks_only_of_what_the_requester_can_see(self):
        t = self._ticket("t-brief", assignee_email=DESK, status="in_progress")
        rows = lambda: daily_briefing._ticket_needs_to_know_rows(self.db, JANE, "2020-01-01")  # noqa: E731
        T._record_ticket_comment(self.db, t, user(DESK), "<p>They are clueless</p>", True)
        self.db.commit()
        self.assertEqual(rows(), [])
        T._record_ticket_comment(self.db, t, user(JANE), "<p>Any news?</p>", False)
        self.db.commit()
        self.assertEqual(rows(), [])                                   # their own words are not news to them
        T._record_ticket_comment(self.db, t, user(DESK), "<p>On our way</p>", False)
        self.db.commit()
        self.assertEqual(len(rows()), 1)

    def test_the_briefing_asks_no_approval_on_a_closed_ticket(self):
        self._ticket("t-ask", approval_status="pending", approver_email=BOSS)
        self._ticket("t-closed", approval_status="pending", approver_email=BOSS, status="closed")
        rows = [r["action_id"] for r in daily_briefing._ticket_action_rows(self.db, BOSS) if r.get("action_kind")]
        self.assertEqual(rows, ["t-ask"])

    # ── the unit ──
    def test_a_batch_line_and_a_recurring_service_stand_on_their_unit(self):
        lines = [W.WalkLine(subject=s, application="Painting", location=loc)
                 for s, loc in (("Door", "a101"), ("Hall", "common area"), ("Gate", "Behind the office"))]
        out = W.create_walkthrough(W.WalkthroughBody(batch_id=str(uuid.uuid4()), property_asset_id="pal",
                                                     hr_department_id="d-fac", lines=lines),
                                   BackgroundTasks(), Response(), user=user(DESK), db=self.db)
        rows = [self.db.get(models.TaskTicket, t["id"]) for t in out["tickets"]]
        self.assertEqual([t.property_unit for t in rows], ["A101", "Common Area", ""])
        self.assertEqual(rows[2].type_fields, {"svc_unit": "Behind the office"})
        self.assertEqual([x["subject"] for x in unit_map.unit_tickets(self.db, FAC, "A101", user(DESK))["open"]], ["Door"])
        self.assertEqual(MS.template_from(rows[0])["property_unit"], "A101")
        # A service set before its template kept the unit reads the original's.
        old = {k: v for k, v in MS.template_from(rows[0]).items() if k != "property_unit"}
        svc = models.PropertyMaintenanceService(id="svc", property_asset_id="pal", parent_ticket_id=rows[0].id, template=old,
                                                next_due="2026-01-05", recurrence_unit="year", recurrence_every=1, active=1)
        self.db.add(svc)
        self.db.flush()
        child = MS.open_child(self.db, svc, "", automatic=True)
        self.assertEqual((child.property_unit, child.property_asset_id), ("A101", "pal"))

    # ── statements ──
    def test_lists_do_not_read_once_a_ticket(self):
        for i in range(3):
            self._ticket(f"s-{i}", property_asset_id="lead")
            self._ticket(f"u-{i}", hr_department_id="d-fac", subject="Leak at 26382")
        desk, boss = user(DESK), user(BOSS, 3, "manager")
        few_p, _ = self._count(lambda: P.property_tickets("lead", user=dict(desk), db=self.db))
        few_s, _ = self._count(lambda: TP.link_suggestions(user=dict(boss), db=self.db))
        for i in range(3, 25):
            self._ticket(f"s-{i}", property_asset_id="lead")
            self._ticket(f"u-{i}", hr_department_id="d-fac", subject="Leak at 26382")
        many_p, out = self._count(lambda: P.property_tickets("lead", user=dict(desk), db=self.db))
        many_s, got = self._count(lambda: TP.link_suggestions(user=dict(boss), db=self.db))
        self.assertEqual((len(out["open"]), len(got["items"])), (25, 25))
        self.assertLessEqual(many_p, few_p)
        self.assertLessEqual(many_s, few_s)

    # ── Suggest Property Links ──
    def test_a_dismissal_is_merged_with_what_is_stored_and_names_a_real_ticket(self):
        self._ticket("u-1", hr_department_id="d-fac", subject="Leak at 26382")
        self.db.add(models.NexusSetting(key=TP.DISMISSED_KEY, value=json.dumps(["was-there"])))   # the old plain list
        self.db.commit()
        boss = user(BOSS, 3, "manager")
        with self.assertRaises(HTTPException) as cm:
            TP.dismiss_link("nope", user=boss, db=self.db)
        self.assertEqual(cm.exception.status_code, 404)
        TP.dismiss_link("u-1", user=boss, db=self.db)
        self.assertEqual(TP._dismissed(self.db), {"was-there", "u-1"})
        self._ticket("u-2", hr_department_id="d-fac", subject="Leak at 26382")
        TP.dismiss_link("u-2", user=boss, db=self.db)
        self.assertEqual(TP._dismissed(self.db), {"was-there", "u-1", "u-2"})

    def test_a_linked_suggestion_answers_with_the_link_only(self):
        self._ticket("u-3", hr_department_id="d-fac", subject="Leak at 26382", description="Private words")
        out = TP.apply_link("u-3", TP.LinkBody(property_asset_id="pal", property_unit="b7"), BackgroundTasks(),
                            user=user(LINKER), db=self.db)
        self.assertEqual(out, {"id": "u-3", "propertyAssetId": "pal", "propertyName": "Palisades Self Storage",
                               "propertyUnit": "B7"})

    # ── the Tickets wall ──
    def test_an_administrator_finds_another_companys_ticket_where_the_desk_shows_it(self):
        self._walls_on()
        self._ticket("t-c2", company_id="c2", assignee_email=ADM, status="in_progress")
        self.db.add(models.TicketSavedReply(id="sr", company_id="c2", owner_email="", title="Reset", body="b"))
        self.db.commit()
        adm = user(ADM, 4, "administrator")
        self.assertIn("t-c2", [r["id"] for r in my_work._my_open_tickets(self.db, dict(adm), ADM)])
        self.assertEqual(my_work.ticket_focus_counts(self.db, dict(adm), ADM)["mine"], 1)
        from routers import ticket_saved_replies as SR
        self.assertEqual([r["id"] for r in SR.list_saved_replies("c2", user=dict(adm), db=self.db)], ["sr"])
        # A manager stays behind the wall.
        self.assertEqual(my_work.ticket_focus_counts(self.db, user(ADM, 3, "manager"), ADM)["mine"], 0)


if __name__ == "__main__":
    unittest.main()
