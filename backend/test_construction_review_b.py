"""Construction, the 12/27/2026 code review (Neil approved it): money, change
orders, closeout, subs and the module's bells. One test a finding, each red
without its fix, plus the permit expiration notices Neil asked for that day.

  1  a rewritten bell comes back from the Closed list and rings the phone
  2  a passed inspection is never due again on the property
  3  a declined or voided change order is not a dead end
  4  a send that fails puts the change order back
  5  a budget line voided and entered again is not drawn twice
  6  a lock reads the row as it is now
  7  the jobsite's clock on everything printed; hours in words
  8  no contract value: a signed change is not the budget
  9  two sign-off presses, one envelope
  10 a sub's papers: each manager's own jobs, in the morning, settled on save
  11 a closed commitment counts what was billed on it
  12 a finish moved by a change order is a target move with its reason
  13 nothing queries on the event loop in the subs routes
  14 the dashboard's money reads do not grow with the jobs
  15 a day that is not on the calendar is refused, and never stops the rest

Run: python -m pytest test_construction_review_b.py -q
"""
import inspect
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import httpx                      # noqa: E402
from sqlalchemy import event      # noqa: E402

import construction_changes as cc  # noqa: E402
import construction_closeout as cx  # noqa: E402
import construction_draws as draws  # noqa: E402
import construction_field as cf   # noqa: E402
import construction_health        # noqa: E402
import construction_money as money  # noqa: E402
import construction_notify as cn  # noqa: E402
import construction_pdf           # noqa: E402
import database                   # noqa: E402
import leaver_asks                # noqa: E402
import models                     # noqa: E402
import push                       # noqa: E402
import vendor_compliance as vc    # noqa: E402
from construction_jobs_testkit import A, ADMIN, CREW, CREW2, MGR_A, MGR_A2, MGR_B, JobsBase, iso  # noqa: E402
from routers import construction_money as rm  # noqa: E402
from routers import construction_subs, esign  # noqa: E402

PIC = "data:image/png;base64,iVBORw0KGgo="
N = models.NexusNotification
CO = models.ConstructionChangeOrder
FT = models.ConstructionFieldTicket
JOB = models.ConstructionProject


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionCommitment, models.VendorCompliance, models.ExpenseReimbursement,
                  models.ConstructionBudgetLine, models.ConstructionDraw, models.ConstructionOutsideLink,
                  models.NexusPushOutbox):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()
        self._p = [mock.patch.object(esign, "_storage_put", return_value=esign._StorageResult(True)),
                   mock.patch.object(esign, "_notify_party", return_value=None)]
        for p in self._p:
            p.start()

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def co(self, **kw):
        """A draft change order made from a signed field ticket."""
        self.as_(CREW)
        self.client.post("/construction/projects/pa/field-tickets", json={
            "id": "ft-phone-0001", "description": "Moved the gas line", "customer_name": "Dana Owens",
            "customer_email": "dana@owner.com", "signature_url": PIC, "signed_name": "Dana Owens"})
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/change-orders", json={
            "field_ticket_id": "ft-phone-0001", "amount": 4200, "schedule_impact_days": 2, "reason": "unforeseen", **kw})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def act(self, cid, what, **body):
        return self.client.post(f"/construction/change-orders/{cid}/{what}", json=body)

    def bells(self, kind, **by):
        self.db.expire_all()
        return self.db.query(N).filter_by(type=f"construction_{kind}", **by).order_by(N.recipient, N.ref_id).all()

    def set_job(self, **kw):
        p = self.fresh(JOB, "pa")
        for k, v in kw.items():
            setattr(p, k, v)
        self.db.commit()


class Bells(Base):
    def ring(self, body, **kw):
        cn.bell(self.db, kind="log_missing", family=("log_missing",), recipient=CREW, ref_id="log-missing:pa",
                title="Daily Log Missing", body=body, **kw)
        self.db.commit()

    def test_1_a_rewritten_bell_comes_back_and_rings_the_phone(self):
        self.ring("day 1")
        self.as_(CREW)
        nid = self.client.get("/notifications").json()[0]["id"]
        self.client.delete(f"/notifications/{nid}")
        self.assertTrue(self.client.get("/notifications").json()[0]["closed"])
        # Pushed only when the person's Push Settings allow it (Neil,
        # 12/31/2026: priority bells only by default) - quiet by default...
        with mock.patch.object(push, "queue_push") as q:
            self.ring("day 2")
        q.assert_not_called()
        got = self.client.get("/notifications").json()
        self.assertEqual([(x["body"], x["closed"], x["read"]) for x in got], [("day 2", False, False)])
        # ...and when they turned the type on, the rewritten bell rings the phone.
        with mock.patch.object(push, "wants_push", return_value=True), mock.patch.object(push, "queue_push") as q:
            self.ring("day 3")
        self.assertEqual((q.call_args.args[1], q.call_args.args[3]), ([CREW], "day 3"))

    def test_1_your_own_decision_changes_the_words_and_nothing_else(self):
        self.ring("day 1")
        self.as_(CREW)
        self.client.delete(f"/notifications/{self.client.get('/notifications').json()[0]['id']}")
        with mock.patch.object(push, "queue_push") as q:
            self.ring("you did it", done=True, quiet=True)
        self.assertEqual([(x["body"], x["closed"], x["actioned"]) for x in self.client.get("/notifications").json()],
                         [("you did it", True, True)])
        q.assert_not_called()


class Inspections(Base):
    def add(self, **kw):
        self.as_(CREW)
        return self.client.post("/construction/projects/pa/closeout/records",
                                json={"kind": "inspection", "title": "Footing", "due_on": "2026-12-10", **kw}).json()

    def patch(self, rec, **kw):
        r = self.client.patch(f"/construction/closeout/records/{rec['id']}", json=kw)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_2_a_passed_inspection_is_never_due_again(self):
        import equipment_reminders as er
        self.db.add(models.PropertyAsset(id="austin", name="Greens Austin", updated_at="r1",
                                         payload={"id": "austin", "name": "Greens Austin", "kind": "property"}))
        self.set_job(property_id="austin")
        rec = self.add()

        def due():
            return self.fresh(models.PropertyRecord, f"cx-{rec['id']}").payload["nextDue"]
        self.assertEqual(due(), "2026-12-10")
        self.patch(rec, result="failed", date_on="2026-12-10")
        self.assertEqual(due(), "")                         # no re-inspection scheduled yet
        self.patch(rec, due_on="2026-12-15")
        self.assertEqual(due(), "2026-12-15")               # the re-inspection
        self.patch(rec, result="passed", date_on="2026-12-15")
        self.assertEqual(due(), "")
        with mock.patch.object(er, "_today", return_value=datetime(2026, 12, 20).date()), \
                mock.patch.object(er, "asset_manager_email", return_value=MGR_A2):
            self.assertEqual(er.run_asset_alerts(self.db), 0)

    def test_10_an_inspections_bells_settle_with_its_result(self):
        rec = self.add(due_on="2026-12-10")
        self.patch(rec, result="failed", date_on="2026-12-10")
        self.assertEqual([b.actioned for b in self.bells("inspection_failed")], [False])
        self.patch(rec, result="passed", date_on="2026-12-15")
        b, = self.bells("inspection_failed")
        self.assertEqual((b.actioned, b.closed_by), (True, MGR_A))


class ChangeOrders(Base):
    def ticket(self):
        return self.fresh(FT, "ft-phone-0001").status

    def test_3_declined_goes_back_to_draft_and_out_again(self):
        cid = self.co()
        self.act(cid, "send")
        first = self.db.query(models.HrSignRequest).one()
        first.status = "declined"
        esign._link_hook("declined", self.db, first, None, "Too high")
        self.db.commit()
        self.assertEqual((self.fresh(CO, cid).status, self.ticket()), ("declined", "signed"))     # the ticket is free
        self.as_(CREW)
        self.assertEqual(self.act(cid, "redraft").status_code, 403)
        self.as_(MGR_A)
        r = self.act(cid, "redraft")
        self.assertEqual((r.status_code, r.json()["status"], self.ticket()), (200, "draft", "priced"))
        self.assertEqual(self.act(cid, "redraft").status_code, 409)
        self.assertEqual(self.client.patch(f"/construction/change-orders/{cid}", json={"amount": 3900}).status_code, 200)
        self.assertEqual(self.act(cid, "send").json()["status"], "sent")
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrSignRequest).filter_by(status="pending").count(), 1)

    def test_3_a_declined_one_can_be_voided_or_its_ticket_priced_again(self):
        cid = self.co()
        self.act(cid, "send")
        esign._link_hook("declined", self.db, self.db.query(models.HrSignRequest).one(), None, "")
        self.db.commit()
        r = self.client.post("/construction/projects/pa/change-orders", json={"field_ticket_id": "ft-phone-0001", "amount": 1})
        self.assertEqual((r.status_code, r.json()["number"]), (201, "CO-002"))
        r = self.act(cid, "redraft")
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (409, "Its field ticket is on change order CO-002 now. Void that one first."))
        self.assertEqual((self.act(cid, "void").json()["status"], self.ticket()), ("void", "priced"))   # CO-002 keeps it

    def test_3_voided_in_nexus_sign_frees_the_ticket(self):
        cid = self.co()
        self.act(cid, "send")
        esign._link_hook("voided", self.db, self.db.query(models.HrSignRequest).one(), MGR_A)
        self.db.commit()
        self.assertEqual((self.fresh(CO, cid).status, self.ticket()), ("void", "signed"))

    def test_3_a_ticket_stuck_before_the_fix_reads_and_prices_as_signed(self):
        cid = self.co()
        self.fresh(CO, cid).status = "void"                 # the ticket still says priced
        self.db.commit()
        got = self.client.get("/construction/projects/pa/changes").json()["fieldTickets"][0]
        self.assertEqual((got["status"], got["changeOrderId"]), ("signed", ""))
        self.assertEqual(self.client.post("/construction/projects/pa/change-orders",
                                          json={"field_ticket_id": "ft-phone-0001", "amount": 1}).status_code, 201)

    def test_3_an_approver_who_leaves(self):
        self.set_job(manager_emails=[MGR_A, MGR_A2])
        cid = self.co(approver_email=MGR_A2)
        self.act(cid, "send")
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=MGR_A2).one()
        # The backup may approve: it is theirs now, notice and all.
        out = leaver_asks.hand_on(self.db, emp, ADMIN, "hr@x.com")
        self.db.commit()
        self.assertEqual((out["changeOrders"], self.fresh(CO, cid).approver_email), (1, ADMIN))
        self.assertEqual([(b.recipient, b.actioned) for b in self.bells("change_order")], [(ADMIN, False), (MGR_A2, True)])
        # The next backup may not (crew): back to Draft, and its writer is told.
        boss = self.db.query(models.NexusEmployee).filter_by(work_email=ADMIN).one()
        leaver_asks.hand_on(self.db, boss, CREW, "hr@x.com")
        self.db.commit()
        self.assertEqual(self.fresh(CO, cid).status, "draft")
        self.assertIn("Change Order Needs an Approver", [b.title for b in self.bells("change_order", recipient=MGR_A)])

    def test_4_a_send_that_fails_puts_it_back(self):
        cid = self.co()
        with mock.patch.object(esign, "_storage_put", side_effect=httpx.ConnectTimeout("x")):
            r = self.act(cid, "send")
        self.assertEqual((r.status_code, self.fresh(CO, cid).status), (502, "draft"))
        self.assertEqual(self.act(cid, "send").json()["status"], "sent")

    def test_4_the_approver_is_told_only_once_it_went(self):
        self.set_job(manager_emails=[MGR_A, MGR_A2])
        cid = self.co(approver_email=MGR_A2)
        self.act(cid, "send")
        self.as_(MGR_A2)
        with mock.patch.object(esign, "_storage_put", side_effect=httpx.ConnectTimeout("x")):
            self.assertEqual(self.act(cid, "approve").status_code, 502)
        c = self.fresh(CO, cid)
        self.assertEqual((c.status, c.approved_at), ("awaiting_approval", ""))
        b, = self.bells("change_order", recipient=MGR_A2)
        self.assertEqual((b.title, b.actioned), ("Change Order to Approve", False))
        self.assertEqual(self.act(cid, "approve").json()["status"], "sent")

    def test_4_a_failure_after_the_envelope_is_out_never_sends_two(self):
        cid = self.co()
        real = esign._create_request

        def boom(*a, **k):
            real(*a, **k)
            raise RuntimeError("the answer was lost")
        with mock.patch.object(esign, "_create_request", boom):
            r = self.act(cid, "send")
        self.assertEqual((r.status_code, r.json()["status"]), (200, "sent"))
        self.assertEqual(self.fresh(CO, cid).esign_request_id, self.db.query(models.HrSignRequest).one().id)

    def test_4_one_a_server_left_sending_is_a_draft_again(self):
        cid = self.co()
        c = self.fresh(CO, cid)
        c.status, c.modified_at = "sending", (datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat()
        self.db.commit()
        self.assertEqual(self.client.get("/construction/projects/pa/changes").json()["changeOrders"][0]["status"], "draft")
        self.assertEqual(self.act(cid, "send").json()["status"], "sent")

    def test_8_a_job_with_no_contract_value_keeps_none(self):
        cid = self.co()
        self.act(cid, "send")
        esign._link_hook("completed", self.db, self.db.query(models.HrSignRequest).one())
        self.db.commit()
        p = self.fresh(JOB, "pa")
        ch = money.job_changes(self.db, "pa")
        self.assertEqual((p.contract_value or 0, ch[0]["applied"], self.fresh(CO, cid).status), (0, False, "signed"))
        b = money.budget_of(p, ch)                       # 12/29/2026: the budget reads the changes themselves
        self.assertEqual(b["amount"], 0.0)
        self.assertFalse(money.worked_out(actual=80000, budget=b["amount"], committed=0, pending=0)["overBudget"])
        # A contract typed later takes the change on top.
        self.set_job(contract_value=100000)
        self.assertEqual(money.budget_of(self.fresh(JOB, "pa"), ch)["amount"], 104200.0)

    def test_12_a_finish_moved_by_a_change_order_has_its_reason(self):
        self.set_job(target_finish_on="2026-12-01", contract_value=100)
        cid = self.co()
        self.act(cid, "send")
        req = self.db.query(models.HrSignRequest).one()
        esign._link_hook("completed", self.db, req)
        esign._link_hook("completed", self.db, req)
        self.db.commit()
        moves = construction_health.target_moves(self.db, self.fresh(JOB, "pa"))
        self.assertEqual([(m["from"], m["to"], m["reason"]) for m in moves],
                         [("2026-12-01", "2026-12-03", "CO-001: Moved the gas line")])

    def test_signing_never_shows_the_crew_each_others_hours(self):
        self.as_(MGR_A)
        self.client.post("/construction/projects/pa/field-tickets", json={
            "id": "ft-mgr-00001", "description": "x", "labor": [{"email": CREW, "name": "Crew One", "hours": 9}],
            "signature_url": PIC, "signed_name": "Dana"})
        self.as_(CREW2)
        r = self.client.post("/construction/field-tickets/ft-mgr-00001/sign", json={"signature_url": PIC})
        self.assertEqual(r.json()["labor"], [{"email": "", "name": "Crew", "hours": 9.0}])


class Signoff(Base):
    BODY = {"signer_name": "Dana Owens", "signer_email": "dana@owner.com"}

    def send(self):
        return self.client.post("/construction/projects/pa/closeout/signoff", json=self.BODY)

    def test_9_a_second_press_while_the_first_is_sending_makes_no_envelope(self):
        self.as_(MGR_A)
        real, second = cx.build_signoff_pdf, []

        def slow(db, job):
            if not second:
                second.append(None)
                second[0] = self.send()                       # pressed again meanwhile
            return real(db, job)
        with mock.patch.object(cx, "build_signoff_pdf", slow):
            r = self.send()
        self.assertEqual((r.status_code, second[0].status_code), (200, 409))
        self.assertEqual(self.db.query(models.HrSignRequest).count(), 1)

    def test_9_a_failed_send_gives_the_press_back(self):
        self.as_(MGR_A)
        with mock.patch.object(esign, "_storage_put", side_effect=httpx.ConnectTimeout("x")):
            self.assertEqual(self.send().status_code, 502)
        self.assertNotIn("signoff", self.fresh(JOB, "pa").closeout)
        self.assertEqual(self.send().json()["signoff"]["status"], "sent")


    def test_9_one_a_server_left_sending(self):
        self.as_(MGR_A)
        old = (datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat()
        stuck = {"signoff": {"status": "sending", "claim": "x", "claimedAt": old, "was": ""}}
        self.set_job(closeout=stuck)
        self.assertIsNone(self.client.get("/construction/projects/pa/closeout").json()["closeout"]["signoff"])
        self.assertEqual(self.send().status_code, 200)                 # nothing got out: it can be sent
        self.set_job(closeout=stuck)
        r = self.send()                                                # it did get out: that one stands
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "The sign-off was already sent."))
        so = self.fresh(JOB, "pa").closeout["signoff"]
        self.assertEqual((so["status"], so["signerEmail"]), ("sent", "dana@owner.com"))
        self.assertEqual(self.db.query(models.HrSignRequest).count(), 1)


class Draws(Base):
    def test_5_a_line_entered_again_is_not_drawn_twice(self):
        def line(i, code, amount):
            return NS(id=i, cost_code=code, label=code, amount=amount)
        one = NS(number=1, status="funded", through_on="", lines=[
            {"lineId": "old", "code": "03-300", "label": "Concrete", "amount": 60000},
            {"lineId": "gone", "code": "09-900", "label": "Paint", "amount": 500},
            {"lineId": "site", "code": "02-100", "label": "Sitework", "amount": 10000}])
        lines = [line("site", "02-100", 50000), line("new", "03-300", 120000)]
        actual = {"rows": [{"code": "03-300", "amount": 65000}, {"code": "02-100", "amount": 10000}]}
        got = draws.propose(lines, actual, draws.previously_drawn([one], lines=lines))
        self.assertEqual([x["amount"] for x in got], [0.0, 5000.0])
        two = NS(number=2, status="draft", through_on="", lines=got)
        v = draws.view(two, lines, [one, two], actual)
        self.assertEqual((v["totals"]["previous"], v["totals"]["toDate"]), (70500.0, 75500.0))
        self.assertEqual([(r["label"], r["previous"]) for r in v["rows"] if r.get("gone")], [("Paint", 500.0)])


class Locks(Base):
    def test_6_two_waivers_at_once_both_stay(self):
        self.db.add(models.ConstructionCommitment(id="c1", project_id="pa", number="SC-001", vendor_id="V", amount=10,
                                                  original_amount=10, status="active", waivers=[]))
        self.db.commit()

        def request():
            db = database.SessionLocal()
            self.addCleanup(db.close)
            c = db.get(models.ConstructionCommitment, "c1")
            self.assertEqual(c.waivers, [])
            return {"db": db, "p": db.get(JOB, "pa"), "user": {"email": MGR_A}, "today": "2026-12-20", "c": c}
        first, second = request(), request()              # both read the row before either saves
        for ctx, day in ((first, "2026-10-31"), (second, "2026-11-30")):
            rm._add_waiver(ctx, rm.WaiverIn(kind="conditional_progress", through_on=day))
        self.assertEqual([w["throughOn"] for w in self.fresh(models.ConstructionCommitment, "c1").waivers],
                         ["2026-10-31", "2026-11-30"])

    def test_6_every_lock_rereads_the_row(self):
        import routers.construction_budget as rb
        import routers.construction_draws as rd
        import routers.construction_handover as rh
        for fn in (rm._locked, rb._patch, rd._locked, rh._co, rh.close_out):
            self.assertIn("populate_existing()", inspect.getsource(fn), fn.__name__)


class Clock(Base):
    EVENING = "2026-06-05T01:00:00.000Z"        # 06/04/2026 6:00 PM in California

    def test_7_print_says_the_jobsites_time(self):
        p = self.db.get(JOB, "pa")
        tz = construction_pdf._zone(p)
        self.assertEqual(construction_pdf._fmt_date(self.EVENING, "%m/%d/%Y at %I:%M %p", tz), "06/04/2026 at 06:00 pm")
        self.assertEqual(construction_pdf._fmt_date("2026-06-04", tz=tz), "06/04/2026")         # a plain day stays
        self.assertEqual(cc.local_us(self.db, p, self.EVENING), "06/04/2026")

    def test_7_the_photo_log_and_the_papers_use_it(self):
        p = self.db.get(JOB, "pa")
        seen = []
        real = construction_pdf._fmt_date

        def spy(value, *a, **k):
            seen.append((value, real(value, *a, **k)))
            return seen[-1][1]
        m = models.ConstructionMedia(id="m1", project_id="pa", kind="photo", url=(
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
            taken_at=self.EVENING, uploaded_at=self.EVENING, uploaded_by=CREW)
        with mock.patch.object(construction_pdf, "_fmt_date", spy):
            construction_pdf.build_photo_report(p, [m], [])
        self.assertEqual({out for v, out in seen if v == self.EVENING}, {"06/04/2026 at 06:00 pm"})

    def test_7_the_certificate_and_the_outside_link_carry_the_jobs_day(self):
        p = self.db.get(JOB, "pa")
        import construction_company
        lines = []
        from reportlab.pdfgen import canvas
        real = canvas.Canvas.drawString
        with mock.patch.object(construction_company, "local_today", return_value=datetime(2026, 12, 27).date()), \
                mock.patch.object(cx, "now", return_value="2026-12-28T01:00:00+00:00"), \
                mock.patch.object(canvas.Canvas, "drawString", lambda s, x, y, t, *a, **k: (lines.append(t), real(s, x, y, t, *a, **k))[1]):
            cx.build_signoff_pdf(self.db, p)
        self.assertIn("Date: 12/27/2026", lines)
        self.db.add(models.ConstructionRfi(id="r1", project_id="pa", number="RFI-1", subject="Beam", status="open", deleted_at="",
                                           created_at=iso()))
        self.db.commit()
        self.as_(MGR_A)
        with mock.patch.object(cn, "_send", return_value="") as sent:
            r = self.client.post("/construction/projects/pa/outside-links",
                                 json={"kind": "rfi", "ref_id": "r1", "name": "Ar", "email": "ar@x.com", "days": 14})
        self.assertIn(cc.local_us(self.db, self.fresh(JOB, "pa"), r.json()["expiresAt"]), sent.call_args.kwargs["html"])

    def test_hours_read_as_hours_and_minutes(self):
        import construction_report as cr
        self.assertEqual((cf.hours_words(31.5), cf.hours_words(0)), ("31h 30m", "0h 00m"))
        self.assertEqual(dict(cr.SECTIONS)["rfis_and_submittals"], "RFIs and Submittals")
        self.db.add(models.ConstructionDailyLog(id="lg1", project_id="pa", log_date="2026-11-03", status="approved", author_email=CREW,
                                                hours_worked=31.5, crew_size=4, notes_raw="Framed", deleted_at="", created_at=iso(),
                                                delays=[{"cause": "weather", "hours": 2.5, "note": ""}]))
        self.db.commit()
        r = cr.generate(self.db, self.db.get(JOB, "pa"), "2026-11-02", MGR_A, use_ai=False)
        self.assertIn("31h 30m worked", r.executive_summary)
        self.assertIn("Weather delays: 2h 30m", r.sections["weather_and_delays"]["text"])
        self.db.rollback()


class Money(Base):
    @staticmethod
    def c(i, amount, status, code="A", vendor="V"):
        return models.ConstructionCommitment(id=i, number=i, vendor_id=vendor, vendor_name=vendor, amount=amount, original_amount=amount,
                                             retainage_pct=0, status=status, cost_code=code, waivers=[], created_at="")

    def test_11_a_closed_commitment_owes_nothing_more(self):
        billed = {"V": {"amount": 80000, "accounts": []}}
        rows = [self.c("1", 100000, "closed"), self.c("2", 20000, "active", "B")]
        v = money.commitments_view(rows, billed)
        self.assertEqual((v["open"], v["total"]), (20000.0, 100000.0))
        self.assertEqual(money.committed_by_code(rows, billed), {"A": 80000.0, "B": 20000.0})
        # Billed past the closed one: the rest is the live one's.
        v = money.commitments_view(rows, {"V": {"amount": 110000, "accounts": []}})
        self.assertEqual(v["open"], 10000.0)
        # The books not read: nothing is guessed.
        self.assertEqual((money.commitments_view(rows, None)["open"], money.committed_by_code(rows)["A"]), (20000.0, 100000.0))

    def count(self, fn):
        n = [0]

        def one(*_a):
            n[0] += 1
        event.listen(database.engine, "before_cursor_execute", one)
        try:
            fn()
        finally:
            event.remove(database.engine, "before_cursor_execute", one)
        return n[0]

    def test_14_the_flags_read_does_not_grow_with_the_jobs(self):
        def add(a, b):
            for i in range(a, b):
                self.db.add(self.job(f"j{i}", f"J{i}", A, managers=[MGR_A], contract_value=1000, intacct_project_id="P", intacct_entity="1"))
            self.db.commit()

        def read():
            db = database.SessionLocal()
            try:
                return len(rm._flag_context({"email": ADMIN, "level": 5}, db)["jobs"])
            finally:
                db.close()
        add(0, 2)
        few = self.count(read)
        add(2, 20)
        self.assertEqual((read(), self.count(read)), (20, few))

    def test_14_claims_ask_once_a_company_who_is_hr(self):
        for i in range(12):
            self.db.add(models.ExpenseReimbursement(id=f"r{i}", job_id="pa", status="approver_approved", item="x", amount=5,
                                                    employee_email=CREW if i % 2 else CREW2, approver_email=MGR_A2, created_at=iso()))
        self.db.commit()
        import timesheet_review
        with mock.patch.object(timesheet_review, "is_hr", return_value=False) as ask:
            got = money.tagged_spend(self.db, "pa", viewer=MGR_A)["reimbursements"]
        self.assertEqual((ask.call_count, {r["requestedBy"] for r in got}), (1, {""}))
        self.assertNotIn("", {r["requestedBy"] for r in money.tagged_spend(self.db, "pa", viewer=MGR_A2)["reimbursements"]})


class Subs(Base):
    NOON = datetime(2026, 12, 20, 20, 0, tzinfo=timezone.utc)

    def setUp(self):
        super().setUp()
        self.db.add(self.job("pa2", "Second Job", A, managers=[MGR_A2]))
        for j in ("pa", "pa2", "pb"):
            self.db.add(models.ConstructionJobLink(id=f"l-{j}", project_id=j, kind="sub", ref_id="V1", created_at=iso(), ended_at="", note=""))
        self.db.add(models.VendorCompliance(vendor_id="V1", vendor_name="Acme", coi_expires_on="2026-12-27", updated_at=iso()))
        self.db.commit()

    def test_10_each_manager_reads_their_own_jobs_in_the_morning(self):
        self.assertEqual(vc.expiry_tick(self.db, datetime(2026, 12, 20, 8, 5, tzinfo=timezone.utc)), 0)       # 12:05 AM
        self.assertEqual(vc.expiry_tick(self.db, self.NOON), 1)
        got = {b.recipient: b for b in self.bells("sub_papers")}
        self.assertEqual({em: json.loads(b.action)["sub"] for em, b in got.items()},
                         {MGR_A: "project:pa:subs", MGR_A2: "project:pa2:subs", MGR_B: "project:pb:subs"})
        self.assertIn("On: Job B.", got[MGR_B].body)
        self.assertNotIn("Job A", got[MGR_B].body)
        self.assertEqual(got[MGR_B].company, "co-b")

    def test_10_a_renewal_settles_them(self):
        vc.expiry_tick(self.db, self.NOON)
        self.as_(MGR_A2)
        r = self.client.put("/construction/vendors/V1/compliance", json={"notes": "asked them"})
        self.assertEqual({b.actioned for b in self.bells("sub_papers")}, {False})
        r = self.client.put("/construction/vendors/V1/compliance", json={"coi_expires_on": "2027-12-27"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual({(b.actioned, b.closed_by == b.recipient) for b in self.bells("sub_papers")}, {(True, True)})

    def test_13_nothing_queries_on_the_event_loop(self):
        for fn in (construction_subs.search_vendors, construction_subs.add_sub, construction_subs.save_compliance):
            self.assertTrue(inspect.iscoroutinefunction(fn))
            src = inspect.getsource(fn)
            for bad in ("db.", "_project(", "_may_review(", "_may_keep(", "_subs_out("):
                self.assertNotIn(bad, src, fn.__name__)

    def test_15_a_day_off_the_calendar_is_refused_and_stops_nobody_else(self):
        self.as_(MGR_A)
        for bad in ("2026-13-45", "2026-02-30", "2026-1-1"):
            self.assertEqual(self.client.put("/construction/vendors/V1/compliance", json={"coi_expires_on": bad}).status_code, 422, bad)
        self.assertEqual(self.client.post("/construction/projects/pa/closeout/records",
                                          json={"kind": "permit", "title": "x", "end_on": "2026-13-45"}).status_code, 422)
        # One already saved: the sub reads as having no paper, the others still ring.
        self.db.add(models.VendorCompliance(vendor_id="V0", vendor_name="Bad", coi_expires_on="2026-13-45", updated_at=iso()))
        self.db.add(models.ConstructionJobLink(id="l0", project_id="pa", kind="sub", ref_id="V0", created_at=iso(), ended_at="", note=""))
        self.db.commit()
        self.assertEqual(vc.expiry_tick(self.db, self.NOON), 1)
        states = {s["vendorId"]: s["compliance"]["state"] for s in self.client.get("/construction/projects/pa/subs").json()["subs"]}
        self.assertEqual(states["V0"], "missing")


class Permits(Base):
    """Neil, 12/27/2026: a bell 30 and 7 days before a job's permits expire, and the day they do."""

    def setUp(self):
        super().setUp()
        self.set_job(name="GS Temecula Renovation")
        self.ids = [self.permit(f"B25-{i}", "2027-02-02") for i in range(1, 7)]

    def permit(self, number, end_on, project="pa", **kw):
        rid = f"p-{project}-{number}"
        self.db.add(models.ConstructionCloseoutRecord(id=rid, project_id=project, kind="permit", number=number, end_on=end_on, title="Fire",
                                                      result=kw.get("result", ""), written={}, created_at=iso(), modified_at=iso(), deleted_at=""))
        self.db.commit()
        return rid

    @staticmethod
    def at(day, hour=9):
        from zoneinfo import ZoneInfo
        y, m, d = (int(x) for x in day.split("-"))
        return datetime(y, m, d, hour, tzinfo=ZoneInfo("America/Los_Angeles"))

    def tick(self, day, hour=9):
        n = cf.permit_tick(self.db, self.at(day, hour))
        return n, [(b.recipient, b.title, b.body) for b in self.bells("permit_expiring") if not b.actioned]

    def test_one_bell_names_the_day_and_how_many(self):
        self.assertEqual(self.tick("2027-01-02"), (0, []))                     # 31 days
        self.assertEqual(self.tick("2027-01-03", hour=6), (0, []))             # before the jobsite's morning
        n, got = self.tick("2027-01-03")
        self.assertEqual((n, got), (1, [(MGR_A, "Permits Expiring", "6 permits expire 02/02/2027 on GS Temecula Renovation: "
                                         "B25-1, B25-2, B25-3 and 3 more. Renew them, or mark them finaled.")]))
        b, = self.bells("permit_expiring")
        act = json.loads(b.action)
        self.assertEqual((act["view"], act["sub"], b.ref_id), ("ops", "project:pa:permits", "permits:pa:2027-02-02"))
        self.assertEqual(self.tick("2027-01-03", hour=15)[0], 0)               # once a step
        self.assertEqual(self.tick("2027-01-10")[0], 0)
        self.assertEqual(self.tick("2027-01-26")[0], 1)                        # 7 days
        n, got = self.tick("2027-02-02")
        self.assertEqual((n, got[0][1], len(self.bells("permit_expiring"))), (1, "Permits Expire Today", 1))
        self.assertEqual(self.tick("2027-02-03")[0], 0)

    def test_what_never_rings(self):
        for rid in self.ids:
            self.db.get(models.ConstructionCloseoutRecord, rid).deleted_at = iso()
        self.permit("OLD", "2026-12-01")                                       # lapsed long before
        self.permit("DONE", "2027-01-10", result="passed")
        self.permit("BAD", "2027-13-01")
        self.db.add(self.job("shut", "Shut", A, managers=[MGR_A], archived=True))
        self.db.add(self.job("over", "Over", A, managers=[MGR_A], status="complete"))
        self.permit("X", "2027-01-10", project="shut")
        self.permit("Y", "2027-01-10", project="over")
        self.assertEqual(self.tick("2027-01-03"), (0, []))
        self.permit("JUST", "2026-12-30")                                      # lapsed days ago: the managers still need to know
        n, got = self.tick("2027-01-03")
        self.assertEqual((n, got[0][1], got[0][2][:40]), (1, "Permit Expired", "1 permit expired 12/30/2026 on GS Temecu"))

    def test_it_settles_as_they_are_renewed_finaled_or_removed(self):
        self.tick("2027-01-03")
        self.as_(CREW)
        url = "/construction/closeout/records/"
        self.client.patch(url + self.ids[0], json={"end_on": "2028-02-02"})
        self.client.patch(url + self.ids[1], json={"result": "passed", "date_on": "2027-01-04"})
        for rid in self.ids[2:5]:
            self.client.delete(url + rid)
        b, = self.bells("permit_expiring")
        self.assertFalse(b.actioned)
        self.assertTrue(b.body.startswith("1 permit expires 02/02/2027 on GS Temecula Renovation: B25-6."), b.body)
        self.client.patch(url + self.ids[5], json={"end_on": "2028-02-02"})
        b, = self.bells("permit_expiring")
        self.assertEqual((b.actioned, b.closed_by), (True, MGR_A))

    def test_the_reconciler_settles_only_once_nobody_owes_it(self):
        import bell_reconcile
        self.tick("2027-01-03")
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self.bells("permit_expiring")[0].actioned)            # still runs out that day
        for rid in self.ids:                                                    # renewed behind the screens
            self.db.get(models.ConstructionCloseoutRecord, rid).end_on = "2028-02-02"
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self.bells("permit_expiring")[0].actioned)


if __name__ == "__main__":
    import unittest
    unittest.main()
