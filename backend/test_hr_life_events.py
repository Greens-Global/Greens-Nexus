"""HR life events - the hiring packet end to end (Neil/Pranshu call, Oct 8).

Candidate at Offer -> HR sends the company's packet -> HR signs at send ->
the candidate (external, personal email) signs FIRST, HR countersigns after
(Neil, Oct 22 2026: the company never signs before the employee) -> the candidate is hired
by the same function Mark Hired uses -> the sealed packet is filed into the
new employee's Egnyte folder by the filing pass. Plus the ways it must refuse
or recover: no packet set up, wrong stage, the person not signing last, a
second packet, a decline, a void, Egnyte down, and a hook bug that must never
cost the signer their signature.

Runs the REAL Nexus Sign engine (consent, one-time code, sealing) against its
own temporary database; Egnyte, mail and storage are local stand-ins.

Run with: python -m unittest test_hr_life_events -v
"""
import atexit
import os
import tempfile
import unittest
from datetime import datetime, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"


def _remove_tmp_db():
    try:
        os.remove(_tmp_db.name)
    except OSError:
        pass


atexit.register(_remove_tmp_db)
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ["NEXUS_DEV_EMAIL"] = "hana.hr@greensglobal.com"   # the signed-in HR user for the HTTP calls

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import egnyte_wiring  # noqa: E402
import hr_life_events as hle  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import services.egnyte as svc  # noqa: E402
from routers import esign  # noqa: E402
from routers import hr as hr_router  # noqa: E402

import hr_checklists  # noqa: E402

# The task-assigned email goes out from a daemon thread that looks for the task
# for up to five minutes (hr_checklists.email_tasks_after_commit). Nothing in
# this file tests that email, and a thread still looking when the process ends
# reads a database that is already gone: its traceback, written while Python
# shuts down, aborted the interpreter after all 67 tests had passed (the full
# CI run on #1271, 11/29/2026). So no such thread is started here.
hr_checklists.email_tasks_after_commit = lambda *a, **k: None

# The file's dates are fixed (a hire starting 11/02/2026 whose offer expires
# 10/30/2026), so the clock is pinned to the day they were written - a run on
# any later day would otherwise refuse every offer as already expired.
# test_today_is_the_business_day_not_utc checks the real helper.
_REAL_TODAY = hle._today
PINNED_TODAY = "2026-10-23"
hle._today = lambda: PINNED_TODAY


class _PinnedDatetime(datetime):
    """Nexus Sign's own clock (its lazy expiry reads datetime.now in the
    company's zone): the same pinned day, so an envelope that expires
    10/30/2026 is still open to sign."""
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 10, 23, 12, 0, 0, tzinfo=tz)


esign.datetime = _PinnedDatetime

ENTITY = "ent-hle"
HR = "hana.hr@greensglobal.com"
MGR = "max.mgr@greensglobal.com"
CAND_EMAIL = "jane.doe@gmail.com"
HR_USER = {"email": HR, "level": 5, "role": "admin"}

BODY = [
    "{{today}}",
    "Dear {{first_name}}, we offer you {{job_title}} at {{company}} starting {{start_date}} at {{salary}}.",
    "For {{company}}:", "[[sign:company]]",
    "Accepted:", "[[sign:employee]]", "[[date:employee]]",
]


class LifeEventCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        # Empty the database for the next class, and leave the FILE until the
        # process ends: deleting it here, with a background thread still
        # holding it, gave the next class "disk I/O error" now and then (the
        # full CI run on main, 11/29/2026).
        models.Base.metadata.drop_all(bind=database.engine)
        database.engine.dispose()

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self.db = database.SessionLocal()
        for m in (models.HrLifeEvent, models.HrPacketSetting, models.HrSignTemplate, models.HrSignParty,
                  models.HrSignRequest, models.HrSignConsent, models.HrSignDocument, models.HrSignSeal,
                  models.HrSignOtpChallenge, models.HrSignEvent, models.HrCandidate, models.HrStageEvent,
                  models.NexusEmployee, models.HrEntity, models.HrDocument, models.NexusNotification,
                  models.PayrollRate, models.PayrollRateHistory):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENTITY, name="Greens Test Co", legal_name="Greens Test Co, LLC"))
        self.db.query(models.NexusRole).filter(models.NexusRole.email == HR).delete()
        self.db.add(models.NexusRole(email=HR, role="administrator"))
        for email, first in ((HR, "Hana"), (MGR, "Max")):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=email, first_name=first,
                                             last_name="Test", company=ENTITY, status="active"))
        self.db.add(models.HrSignTemplate(id="tpl-offer", name="Offer Packet", kind="offer", entity_id=ENTITY,
                                          body=BODY, status="active",
                                          roles=[{"key": "company", "label": "Company", "order": 1},
                                                 {"key": "employee", "label": "Employee", "order": 2}]))
        self.db.add(models.HrPacketSetting(id="set-hire", entity_id=ENTITY, event="hire", worker_type="any",
                                           template_id="tpl-offer", subject_role="employee",
                                           email_message="Welcome to Greens!"))
        self.db.add(models.HrCandidate(id="cand-1", first_name="Jane", last_name="Doe", email=CAND_EMAIL,
                                       role_title="Analyst", department="Accounting", stage="offer",
                                       company=ENTITY, created_by=HR, created_at="2026-10-01T00:00:00"))
        self.db.commit()
        esign._ensure_document_classes(self.db)
        self.codes, self.uploads, self.folders = {}, [], []
        self.egnyte_down = False

        def upload(path, content, token=None):
            if self.egnyte_down:
                raise svc.EgnyteError("Egnyte is down")
            self.uploads.append((path, len(content)))
            return {}

        self._patched = [(esign.sign_otp, "_send_email", esign.sign_otp._send_email),
                         (esign, "_send_sign_email", esign._send_sign_email),
                         (esign, "_send_sealed_email", esign._send_sealed_email),
                         (esign, "_storage_configured", esign._storage_configured),
                         (egnyte_wiring, "provision_person_folder", egnyte_wiring.provision_person_folder),
                         (egnyte_wiring, "_list_children", egnyte_wiring._list_children),
                         (svc, "configured", svc.configured), (svc, "create_folder", svc.create_folder),
                         (svc, "upload_file", svc.upload_file)]
        esign.sign_otp._send_email = lambda to, code, title, sender: self.codes.__setitem__(to, code) or ""
        self.invited = []
        self.mails = {}         # email -> (subject, html) of a life event's own invite

        def send_sign(party, req, sender, custom=None):
            self.invited.append(party.email)
            if custom:
                self.mails[party.email] = custom
            return True, ""
        esign._send_sign_email = send_sign
        self.sealed = {}       # email -> (subject, html) of a life event's "it's official" email

        def send_sealed(to_name, to_email, *a, **k):
            if k.get("custom"):
                self.sealed[to_email] = k["custom"]
            return True, ""
        esign._send_sealed_email = send_sealed
        esign._storage_configured = lambda: False          # local files only - never the shared buckets
        egnyte_wiring.provision_person_folder = (
            lambda emp, db, **_k: f"/Shared/#Entities/Greens Test Co/Human Resources/Employees/{emp.first_name} {emp.last_name}")
        egnyte_wiring._list_children = lambda parent: []        # an empty person folder
        svc.configured = lambda: True
        svc.create_folder = lambda path, token=None: self.folders.append(path) or {}
        svc.upload_file = upload

    def tearDown(self):
        for obj, name, real in self._patched:
            setattr(obj, name, real)
        auth.SKIP_AUTH = self._skip
        self.db.close()

    # ── helpers ──
    def _inputs(self, **kw):
        base = {"job_title": "Senior Analyst", "start_date": "2026-11-02", "manager_email": MGR,
                "employment_type": "full_time", "offer_expires": "2026-10-30"}
        base.update(kw)
        return base

    def _send(self, **kw):
        pay = kw.pop("pay", {"base": 96000, "payBasis": "salary", "frequency": "annual", "currency": "USD"})
        return hle.send_hire(self.db, HR_USER, "cand-1", self._inputs(**kw), pay, None, excluded_ack=True)

    def _party(self, rid, email):
        self.db.expire_all()
        return (self.db.query(models.HrSignParty)
                .filter(models.HrSignParty.request_id == rid, models.HrSignParty.email == email).first())

    def _sign(self, party):
        c = self.client
        self.assertEqual(c.post(f"/esign/public/{party.token}/consent", json={"agreed": True}).status_code, 200)
        self.assertEqual(c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"}).status_code, 200)
        r = c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        self.assertEqual(r.status_code, 200, r.text)
        r = c.post(f"/esign/public/{party.token}/sign", json={
            "consent": True, "signature_kind": "typed", "signature_data": party.name,
            "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 1, "pages_total": 1})
        self.assertEqual(r.status_code, 200, r.text)

    def _ev(self, eid):
        self.db.expire_all()
        return self.db.query(models.HrLifeEvent).filter_by(id=eid).first()

    def _run_filing_now(self):
        self.db.query(models.HrLifeEvent).update({"filing_next_at": "2000-01-01T00:00:00"})
        self.db.commit()
        return hle.process_due()


class HiringPacketTests(LifeEventCase):
    def test_full_journey_candidate_signs_then_company_then_hired_and_filed(self):
        ev = self._send()
        self.assertEqual(ev.status, "sent")
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertEqual((req.link_kind, req.link_id), ("life_event", ev.id))
        self.assertIn("$96,000.00 per year", " ".join(req.body_snapshot))
        self.assertIn("November 2, 2026", " ".join(req.body_snapshot))
        # The candidate is invited at once and signs first; HR has nothing to sign yet.
        self.assertEqual(self.invited, [CAND_EMAIL])
        self.assertEqual(hle.sender_party_id(self.db, ev, HR), "")
        cand_party = self._party(req.id, CAND_EMAIL)
        self.assertEqual((cand_party.kind, cand_party.ordinal), ("external", 1))

        self._sign(cand_party)
        self.assertEqual(self._ev(ev.id).status, "sent")
        self.assertEqual(hle.sender_party_id(self.db, ev, HR), self._party(req.id, HR).id)   # now HR countersigns
        self._sign(self._party(req.id, HR))
        ev = self._ev(ev.id)
        self.assertEqual(ev.status, "completed")
        cand = self.db.query(models.HrCandidate).filter_by(id="cand-1").first()
        self.assertEqual(cand.stage, "hired")
        emp = self.db.query(models.NexusEmployee).filter_by(id=cand.employee_id).first()
        self.assertEqual((emp.job_title, emp.start_date, emp.manager_email, emp.status, emp.personal_email),
                         ("Senior Analyst", "2026-11-02", MGR, "onboarding", CAND_EMAIL))
        self.assertEqual(emp.compensation["base"], 8000.0)      # annual stored monthly
        self.assertEqual(emp.compensation["effectiveDate"], "2026-11-02")
        self.assertEqual(ev.employee_id, emp.id)
        # The sealed packet is on the new employee's Documents tab.
        self.assertEqual(self.db.query(models.HrDocument).filter_by(employee_id=emp.id).count(), 1)
        # Nothing was filed into HR's own folder at sealing; the filing pass files it.
        self.assertEqual(self.uploads, [])
        self.assertEqual(ev.filing_status, "pending")
        self.assertEqual(self._run_filing_now(), 1)
        ev = self._ev(ev.id)
        self.assertEqual(ev.filing_status, "filed", ev.filing_error)
        path, size = self.uploads[0]
        self.assertTrue(path.startswith("/Shared/#Entities/Greens Test Co/Human Resources/Employees/Jane Doe/1. Employment Documents/"))
        self.assertIn("Hiring Packet - Jane Doe (signed).pdf", path)
        self.assertGreater(size, 0)
        notes = [n.recipient for n in self.db.query(models.NexusNotification).all()]
        self.assertIn(MGR, notes)

    def test_life_event_envelope_never_falls_back_to_the_senders_folder(self):
        ev = self._send()
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertEqual(esign._signed_folder(self.db, req), "")

    def test_must_be_at_offer(self):
        self.db.query(models.HrCandidate).update({"stage": "interview"})
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._send()
        self.assertEqual(e.exception.status, 409)

    def test_no_packet_for_the_company_says_where_to_set_it_up(self):
        self.db.query(models.HrPacketSetting).delete()
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._send()
        self.assertIn("No hiring packet is set up for Greens Test Co", str(e.exception))

    def test_default_packet_covers_a_company_without_its_own(self):
        self.db.query(models.HrPacketSetting).update({"entity_id": ""})
        self.db.query(models.HrSignTemplate).update({"entity_id": ""})
        self.db.commit()
        self.assertEqual(self._send().status, "sent")

    def test_a_packet_the_old_hiring_setup_archived_stays_out_of_use(self):
        # Hiring Setup's Use The Same (retired Oct 24) set archived_at; the row
        # stays in the table but is never resolved, offered or listed again.
        self.db.add(models.HrPacketSetting(id="set-hire-old", entity_id=ENTITY, event="hire", worker_type="employee",
                                           template_id="tpl-offer", subject_role="employee",
                                           archived_at="2026-10-23T18:00:00", archived_by=HR))
        self.db.commit()
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "").id, "set-hire")
        self.assertNotIn("set-hire-old", [r.id for r in hle.packet_choices(self.db, ENTITY, "hire")])
        self.assertIsNotNone(self.db.get(models.HrPacketSetting, "set-hire-old"))

    def test_the_person_signs_first_whatever_the_templates_order(self):
        for roles in ([{"key": "employee", "order": 1}, {"key": "company", "order": 2}],
                      [{"key": "company", "order": 1}, {"key": "employee", "order": 2}]):
            self.db.query(models.HrLifeEvent).delete()
            self.db.query(models.HrSignTemplate).update({"roles": roles})
            self.db.commit()
            s = self.db.query(models.HrPacketSetting).first()
            self.assertEqual(hle.setting_problems(self.db, s), [])
            ev = self._send()
            parties = (self.db.query(models.HrSignParty).filter_by(request_id=ev.sign_request_id)
                       .order_by(models.HrSignParty.ordinal).all())
            self.assertEqual([p.email for p in parties], [CAND_EMAIL, HR])
            self.assertEqual(ev.status, "sent")

    def test_an_offer_field_on_the_pdf_prints_this_offers_pay(self):
        """HR's merged packet PDF has a blank salary line; a Salary offer field
        placed on it once prints each offer's pay at send (Pranshu, Oct 8)."""
        from routers import esign as es
        box = {"id": "a1", "type": "merge", "merge": "salary", "page": 0, "x": 0.3, "y": 0.4, "w": 0.3, "h": 0.03}
        att = [{"name": "Hiring Packet.pdf", "path": "esign/templates/x.pdf", "pages": 2,
                "fields": [box, {"id": "a2", "type": "sign", "role": "employee", "page": 1, "x": 0.1, "y": 0.8, "w": 0.3, "h": 0.05}]}]
        cleaned = es._clean_attachments([dict(a, fields=[dict(f) for f in a["fields"]]) for a in att])
        self.assertEqual((cleaned[0]["fields"][0]["role"], cleaned[0]["fields"][0]["required"]), ("", False))
        with self.assertRaises(Exception):      # a one-off PDF send has nothing to print in it
            es._clean_fields([dict(box)])
        with self.assertRaises(Exception):
            es._clean_attachments([{"path": "p", "fields": [dict(box, merge="bogus")]}])
        self.db.query(models.HrSignTemplate).update({"body": [p.replace(" at {{salary}}", "") for p in BODY], "attachments": cleaned})
        self.db.commit()
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(), None, None)
        out = hle.preview_out(plan)
        self.assertEqual((out["payInLetter"], out["unresolved"]), (True, ["salary"]))      # no pay typed yet
        ev = self._send(salary_text="$40 per hour")
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertEqual(req.documents[0]["fields"][0]["value"], "$40 per hour")
        # The sealed page carries the value, with no party owning the box.
        from pypdf import PdfReader
        from reportlab.pdfgen import canvas
        import io
        buf = io.BytesIO(); c = canvas.Canvas(buf, pagesize=(612, 792)); c.showPage(); c.showPage(); c.save()
        parties = self.db.query(models.HrSignParty).filter_by(request_id=req.id).all()
        stamped = es._stamp_pdf(buf.getvalue(), req.documents[0]["fields"], parties)
        self.assertIn("$40 per hour", PdfReader(io.BytesIO(stamped)).pages[0].extract_text())

    def test_a_role_gets_its_own_packet_and_the_rest_get_the_every_role_one(self):
        """A company hiring for IT and Accounting sends each role its own
        packet; roles without one fall back to the every-role packet, then
        to the default every company shares (Pranshu, Oct 8)."""
        self.db.add(models.NexusGroup(id="jr-it", name="IT Associate", department="IT", is_job_role=1,
                                      tier="employee", company_id=ENTITY))
        self.db.commit()
        # One save builds the packet whole: documents + signers -> a template, roles + note -> the row.
        r = self.client.put("/hr/packets/whole", json={
            "entity_id": ENTITY, "event": "hire", "name": "Hiring Packet - IT", "role_ids": ["jr-it"],
            "signers": [{"key": "company", "label": "Company"}, {"key": "employee", "label": "Employee"}],
            "attachments": [], "body": BODY, "email_message": "Welcome to IT!", "egnyte_subfolder": "IT Hiring"})
        self.assertEqual(r.status_code, 200, r.text)
        it = r.json()
        self.assertEqual((it["templateName"], it["roleNames"], it["signers"], it["subjectRole"], it["egnyteSubfolder"]),
                         ("Hiring Packet - IT", ["IT Associate"], ["Company", "Employee"], "employee", "IT Hiring"))
        # The role is now taken - a second packet for it is refused by name.
        r = self.client.put("/hr/packets/whole", json={
            "entity_id": ENTITY, "event": "hire", "name": "Another IT packet", "role_ids": ["jr-it"],
            "signers": [{"key": "employee", "label": "Employee"}], "body": BODY})
        self.assertEqual(r.status_code, 400)
        self.assertIn("IT Associate already has a packet (Hiring Packet - IT)", r.json()["detail"])
        # Resolution: the IT role gets the IT packet; the analyst role gets the every-role one.
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "jr-it").id, it["id"])
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "jr-an").id, "set-hire")
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "").id, "set-hire")
        # Neil, Oct 22 - "the role gets filled into the hiring packet, not the
        # packet into the role": a role packet made for EVERY company no longer
        # beats this company's own packet; it is used where the company has none.
        self.db.add(models.NexusGroup(id="jr-pm", name="Project Manager", department="", is_job_role=1, tier="employee", company_id=""))
        self.db.commit()
        r = self.client.put("/hr/packets/whole", json={
            "entity_id": "", "event": "hire", "name": "Hiring Packet - Project Managers", "role_ids": ["jr-pm"],
            "signers": [{"key": "employee", "label": "Employee"}], "body": BODY})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "jr-pm").id, "set-hire")
        self.assertEqual(hle.resolve_setting(self.db, "another-company", "hire", "employee", "jr-pm").id, r.json()["id"])
        # Editing the IT packet keeps its row and template; the email carries its note.
        r = self.client.put("/hr/packets/whole", json={
            "id": it["id"], "entity_id": ENTITY, "event": "hire", "name": "Hiring Packet - IT v2", "role_ids": ["jr-it"],
            "signers": [{"key": "company", "label": "Company"}, {"key": "employee", "label": "Employee"}],
            "attachments": [], "body": BODY, "email_message": "Welcome to IT!"})
        self.assertEqual((r.json()["id"], r.json()["templateId"], r.json()["templateName"]), (it["id"], it["templateId"], "Hiring Packet - IT v2"))
        self.assertEqual(self.db.query(models.HrSignTemplate).filter_by(name="Hiring Packet - IT v2").count(), 1)
        # The card and the send form show the match, and HR may pick another.
        r = self.client.get("/hr/candidates/cand-1/hiring-packet/options?role_id=jr-it")
        self.assertEqual(r.status_code, 200, r.text)
        ids = [o["id"] for o in r.json()["options"]]
        self.assertEqual((r.json()["pickedId"], r.json()["picked"]["why"], ids[:2], len(ids)),
                         (it["id"], "for IT Associate", [it["id"], "set-hire"], 3))   # + the shared Project Manager packet
        self.assertEqual(self.client.get("/hr/candidates/cand-1/hiring-packet/options").json()["pickedId"], "set-hire")
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(role_id="jr-it", job_title="", packet_id="set-hire"), None, None)
        self.assertEqual(plan["setting"].id, "set-hire")
        with self.assertRaises(hle.PacketError):
            hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(packet_id="demo-packet-from-elsewhere"), None, None)
        ev = self._send(role_id="jr-it", job_title="")
        self.assertEqual(ev.setting_id, it["id"])
        self.assertIn("Welcome to IT!", self.mails[CAND_EMAIL][1])
        # Removing the packet archives its template; the IT role falls back to the every-role packet.
        self.client.post(f"/hr/life-events/{ev.id}/void")
        self.assertEqual(self.client.delete(f"/hr/packets/{it['id']}").status_code, 200)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.HrSignTemplate).filter_by(id=it["templateId"]).first().status, "archived")
        self.assertEqual(hle.resolve_setting(self.db, ENTITY, "hire", "employee", "jr-it").id, "set-hire")

    def test_the_preview_says_when_the_letter_never_shows_pay(self):
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(salary_text="$40 per hour"), None, None)
        self.assertTrue(hle.preview_out(plan)["payInLetter"])
        self.db.query(models.HrSignTemplate).update({"body": [p.replace(" at {{salary}}", "") for p in BODY]})
        self.db.commit()
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(salary_text="$40 per hour"), None, None)
        out = hle.preview_out(plan)
        self.assertEqual((out["payInLetter"], out["salaryText"], out["unresolved"]), (False, "$40 per hour", []))

    def test_one_packet_at_a_time(self):
        self._send()
        with self.assertRaises(hle.PacketError) as e:
            self._send()
        self.assertEqual(e.exception.status, 409)

    def test_missing_merge_field_is_named_before_sending(self):
        self.db.query(models.HrSignTemplate).update({"body": BODY + ["Bonus: {{signing_bonus}}"]})
        self.db.commit()
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(), None, None)
        self.assertEqual(plan["unresolved"], ["salary", "signing_bonus"])   # no pay given either
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(salary_text="$40 per hour"), None, None)
        self.assertEqual(plan["unresolved"], ["signing_bonus"])
        with self.assertRaises(hle.PacketError) as e:
            self._send()
        self.assertIn("signing_bonus", str(e.exception))
        ok = self._send(merge={"signing_bonus": "$2,000"})
        self.assertEqual(ok.status, "sent")

    def test_supervisor_must_be_in_nexus_people(self):
        with self.assertRaises(hle.PacketError):
            self._send(manager_email="stranger@example.com")

    def test_bad_pay_is_refused(self):
        with self.assertRaises(hle.PacketError):
            self._send(pay={"base": -5, "payBasis": "salary", "frequency": "annual"})

    def test_decline_returns_it_to_hr_and_the_candidate_stays_at_offer(self):
        ev = self._send()
        p = self._party(ev.sign_request_id, CAND_EMAIL)
        self.client.post(f"/esign/public/{p.token}/consent", json={"agreed": True})
        r = self.client.post(f"/esign/public/{p.token}/decline", json={"reason": "Start date too soon"})
        self.assertEqual(r.status_code, 200, r.text)
        ev = self._ev(ev.id)
        self.assertEqual((ev.status, ev.decline_reason), ("declined", "Start date too soon"))
        self.assertEqual(self.db.query(models.HrCandidate).filter_by(id="cand-1").first().stage, "offer")
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=HR).count())
        # A new packet can go out after a decline.
        self.assertEqual(self._send().status, "sent")

    def test_void(self):
        ev = self._send()
        esign.void_request(ev.sign_request_id, user=HR_USER, db=self.db)
        self.assertEqual(self._ev(ev.id).status, "voided")

    def test_egnyte_down_retries_then_tells_hr(self):
        ev = self._send()
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        self._sign(self._party(ev.sign_request_id, HR))
        self.egnyte_down = True
        self._run_filing_now()
        ev = self._ev(ev.id)
        self.assertEqual((ev.filing_status, ev.filing_attempts), ("pending", 1))
        self.assertGreater(ev.filing_next_at, datetime.now(timezone.utc).isoformat())
        for _ in range(len(hle.FILING_BACKOFF_MIN)):
            self._run_filing_now()
        ev = self._ev(ev.id)
        self.assertEqual(ev.filing_status, "failed")
        self.assertTrue(any("Not Filed in Egnyte" in n.title for n in
                            self.db.query(models.NexusNotification).filter_by(recipient=HR).all()))
        # HR retries once Egnyte is back.
        self.egnyte_down = False
        ev.filing_attempts = 0
        hle.run_filing(self.db, ev)
        self.assertEqual(self._ev(ev.id).filing_status, "filed")

    def test_a_busy_egnyte_is_never_given_up_on(self):
        ev = self._send()
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        self._sign(self._party(ev.sign_request_id, HR))
        real = egnyte_wiring.provision_person_folder
        def over(*_a, **_k):
            raise svc.EgnyteError("Developer Over Rate", 429)
        egnyte_wiring.provision_person_folder = over
        try:
            ev = self._ev(ev.id)
            for _ in range(len(hle.FILING_BACKOFF_MIN) + 2):
                hle.run_filing(self.db, ev)
        finally:
            egnyte_wiring.provision_person_folder = real
        self.assertEqual((ev.filing_status, ev.filing_error), ("pending", hle.EGNYTE_BUSY))
        self.assertTrue(ev.filing_next_at)

    def test_file_manually_when_the_wired_folder_cannot_be_made(self):
        # Oct 15 2026: the entity's HR folders are missing, so automatic filing
        # fails; HR names a folder that exists and the packet is filed there.
        real_prov, real_match = egnyte_wiring.provision_person_folder, egnyte_wiring._match_path
        def no_parent(emp, db, **_k):
            raise ValueError("The parent folder for this person (/Shared/#Entities/X/Human Resources/Employees) "
                             "does not exist in Egnyte yet - create the entity's HR folders there first.")
        egnyte_wiring.provision_person_folder = no_parent
        egnyte_wiring._match_path = lambda path: "/Shared/HR Manual/Dana Diaz" if "hr manual" in path.lower() else None
        real_exists, busy = egnyte_wiring._exists, {"on": False, "calls": 0}
        def exists(path):
            if busy["on"]:
                busy["calls"] += 1
                raise svc.EgnyteError("Developer Over Rate", 429)
            return False
        egnyte_wiring._exists = exists
        try:
            ev = self._send()
            self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
            self._sign(self._party(ev.sign_request_id, HR))
            self._run_filing_now()
            ev = self._ev(ev.id)
            self.assertEqual(ev.filing_status, "pending")
            self.assertIn("does not exist in Egnyte yet", ev.filing_error)
            with self.assertRaises(hle.PacketError) as cm:          # a folder that is not there
                hle.file_by_hand(self.db, ev, "/Shared/Typo", HR)
            self.assertIn("There is no folder", str(cm.exception))
            with self.assertRaises(hle.PacketError):                 # no folder at all
                hle.file_by_hand(self.db, ev, "  ", HR)
            busy["on"] = True                    # a busy Egnyte is never "there is no folder" (12/23/2026)
            with self.assertRaises(hle.PacketError) as cm:
                hle.file_by_hand(self.db, self._ev(ev.id), "/shared/hr manual/dana diaz", HR)
            self.assertIn("Egnyte is busy", str(cm.exception))
            self.assertNotIn("There is no folder", str(cm.exception))
            busy["on"] = False
            hle.file_by_hand(self.db, self._ev(ev.id), "/shared/hr manual/dana diaz", HR)
            ev = self._ev(ev.id)
            self.assertEqual(ev.filing_status, "filed")
            self.assertTrue(ev.filing_path.startswith("/Shared/HR Manual/Dana Diaz/"))
            self.assertTrue(any(f.get("code") == hle.FILED_BY_HAND for f in ev.flags))
            self.assertTrue(any(path.startswith("/Shared/HR Manual/Dana Diaz/") for path, _ in self.uploads))
            with self.assertRaises(hle.PacketError):                 # nothing left to file
                hle.file_by_hand(self.db, ev, "/shared/hr manual/dana diaz", HR)
        finally:
            egnyte_wiring.provision_person_folder, egnyte_wiring._match_path = real_prov, real_match
            egnyte_wiring._exists = real_exists

    def test_a_hook_bug_never_costs_the_signer_their_signature(self):
        ev = self._send()
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        real = hle._APPLY["hire"]
        hle._APPLY["hire"] = lambda *a: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            self._sign(self._party(ev.sign_request_id, HR))
        finally:
            hle._APPLY["hire"] = real
        self.db.expire_all()
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertEqual(req.status, "completed")
        ev = self._ev(ev.id)
        self.assertEqual(ev.status, "sent")                   # the hook's writes rolled back alone
        # ...but not quietly: flagged on the event, HR told with priority, and Retry works.
        self.assertEqual(ev.flags[0]["code"], hle.APPLY_FAILED)
        self.assertIn("RuntimeError: boom", ev.apply_note)
        bells = [n for n in self.db.query(models.NexusNotification).filter_by(recipient=HR).all()
                 if n.title.startswith("Needs Attention")]
        self.assertEqual(bells[0].priority, 1)
        r = self.client.post(f"/hr/life-events/{ev.id}/retry-apply")
        self.assertEqual(r.status_code, 200, r.text)
        ev = self._ev(ev.id)
        self.assertEqual((ev.status, ev.flags), ("completed", []))
        cand = self.db.query(models.HrCandidate).filter_by(id="cand-1").first()
        self.assertEqual(cand.stage, "hired")
        self.assertTrue(self.db.query(models.HrDocument).filter_by(employee_id=cand.employee_id).first())
        self.assertEqual(self.client.post(f"/hr/life-events/{ev.id}/retry-apply").status_code, 409)

    def test_a_candidate_with_a_packet_out_cannot_be_rejected_or_pulled_back(self):
        ev = self._send()
        r = self.client.patch("/hr/candidates/cand-1", json={"stage": "rejected"})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("void it first", r.json()["detail"])
        r = self.client.post("/hr/candidates/cand-1/interviews", json={"at": "2099-01-01T10:00:00Z"})
        self.assertEqual(r.status_code, 409, r.text)
        esign.void_request(ev.sign_request_id, user=HR_USER, db=self.db)
        self.assertEqual(self.client.patch("/hr/candidates/cand-1", json={"stage": "rejected"}).status_code, 200)

    def test_correcting_the_candidate_email_moves_the_packet(self):
        ev = self._send()
        old_token = self._party(ev.sign_request_id, CAND_EMAIL).token
        self.assertEqual(self.invited.count(CAND_EMAIL), 1)
        r = self.client.patch("/hr/candidates/cand-1", json={"email": "Jane.Right@gmail.com"})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        new = self._party(ev.sign_request_id, "jane.right@gmail.com")
        self.assertIsNotNone(new)
        self.assertNotEqual(new.token, old_token)                # the old link is dead
        self.assertEqual(self._ev(ev.id).subject_email, "jane.right@gmail.com")
        self.assertIn("jane.right@gmail.com", self.mails)        # re-invited, with the welcome email
        self.assertEqual(self.client.get(f"/esign/public/{old_token}").status_code, 404)

    def test_an_expired_envelope_moves_the_event_and_tells_hr(self):
        ev = self._send()
        self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).update({"expires_on": "2000-01-01"})
        self.db.commit()
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        esign._check_expiry(self.db, req)
        self.assertEqual(self._ev(ev.id).status, "expired")
        self.assertTrue(any("Expired" in n.title for n in
                            self.db.query(models.NexusNotification).filter_by(recipient=HR).all()))
        self.assertEqual(self._send().status, "sent")  # a new one can go out

    def test_the_offer_expires_on_the_day_hr_gives(self):
        for bad, msg in (("", "date the offer expires"), ("2020-01-01", "today or later"), ("2026-12-01", "on or before the start")):
            with self.assertRaises(hle.PacketError) as e:
                self._send(offer_expires=bad)
            self.assertIn(msg, str(e.exception))
        ev = self._send()
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertEqual(req.expires_on, "2026-10-30")
        self.assertIn("Please sign by Friday, October 30, 2026", self.mails[CAND_EMAIL][1])
        # The day passes: the link is dead on open, the packet reads Expired, HR is told.
        self.db.query(models.HrSignRequest).filter_by(id=req.id).update({"expires_on": "2000-01-01"})
        self.db.commit()
        token = self._party(ev.sign_request_id, CAND_EMAIL).token
        r = self.client.get(f"/esign/public/{token}")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self._ev(ev.id).status, "expired")
        self.assertEqual(self.client.post(f"/esign/public/{token}/consent", json={"agreed": True}).status_code, 409)

    def test_a_former_employee_is_rehired_on_their_old_record(self):
        self.db.add(models.NexusEmployee(id="id-old", employee_code="GG-042", work_email="jane.doe@greensglobal.com",
                                         personal_email=CAND_EMAIL, first_name="Jane", last_name="Doe", company=ENTITY,
                                         status="offboarded", job_title="Analyst"))
        self.db.commit()
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", self._inputs(), None, None)
        self.assertEqual(hle.preview_out(plan)["rehire"]["employeeCode"], "GG-042")
        ev = self._send()
        self.assertIn("rehire of GG-042", self.db.query(models.HrStageEvent).filter_by(candidate_id="cand-1")
                      .order_by(models.HrStageEvent.created_at.desc()).first().note)
        self.assertIn("Welcome back", self.mails[CAND_EMAIL][0])
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        self._sign(self._party(ev.sign_request_id, HR))
        self.db.expire_all()
        rows = self.db.query(models.NexusEmployee).filter_by(personal_email=CAND_EMAIL).all()
        self.assertEqual([(r.id, r.status, r.job_title, r.employee_code) for r in rows],
                         [("id-old", "onboarding", "Senior Analyst", "GG-042")])
        self.assertEqual(rows[0].status_log[0]["reason"], "Rehired")
        self.assertEqual(self.db.query(models.HrCandidate).filter_by(id="cand-1").first().employee_id, "id-old")
        self.assertIn("rehired", self._ev(ev.id).apply_note)

    def test_someone_still_active_cannot_be_hired_again(self):
        self.db.add(models.NexusEmployee(id="id-cur", employee_code="GG-043", personal_email=CAND_EMAIL,
                                         first_name="Jane", last_name="Doe", company=ENTITY, status="active"))
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._send()
        self.assertIn("already in People as active", str(e.exception))
        r = self.client.patch("/hr/candidates/cand-1", json={"stage": "hired", "stage_note": "Signed on paper", "worker_type": "employee"})     # Mark Hired By Hand
        self.assertEqual(r.status_code, 409, r.text)

    def test_old_pay_is_only_shown_to_pay_holders(self):
        ev = self._send()
        ev.inputs = dict(ev.inputs) | {"old_pay": {"base": 1}}
        self.db.commit()
        self.assertNotIn("old_pay", hle.ser_event(self.db, ev, show_pay=False)["inputs"])
        self.assertIn("old_pay", hle.ser_event(self.db, ev, show_pay=True)["inputs"])


PROMO_BODY = [
    "Dear {{first_name}}, your role changes from {{old_title}} to {{new_title}} effective {{effective_date}}.",
    "Your new responsibilities: {{responsibilities}}. New pay: {{salary}}.",
    "[[sign:employee]]", "Approved by {{manager}}:", "[[sign:manager]]",
]
ERIN = "erin.emp@greensglobal.com"
HR_ONLY = {"email": HR, "level": 2, "role": "employee"}    # a People editor who is not an IT/Global Admin
ADMIN_U = {"email": "ada.admin@greensglobal.com", "level": 4, "role": "administrator"}


class PromotionTests(LifeEventCase):
    """Neil: the letter goes to the employee, then the manager, then it is
    filed; HR enters the new pay and a date that can be in the past."""

    def setUp(self):
        super().setUp()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusRole, models.TimeApproval,
                  models.HrRoleChangeRequest, models.AuditLog, models.HrLifeEvent):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id="ent-x", name="Elsewhere"))
        self.db.query(models.HrEntity).filter_by(id=ENTITY).update({"hr_contact_email": HR})
        self.db.add(models.NexusEmployee(id="id-erin", work_email=ERIN, first_name="Erin", last_name="Lee",
                                         company=ENTITY, status="active", manager_email=MGR, job_title="IT Dev Associate I"))
        self.db.add(models.NexusGroup(id="jr-1", name="IT Dev Associate I", department="IT", is_job_role=1,
                                      tier="employee", company_id=ENTITY))
        self.db.add(models.NexusGroup(id="jr-2", name="IT Dev Associate II", department="IT", is_job_role=1,
                                      tier="employee", company_id=ENTITY))
        self.db.add(models.NexusGroup(id="jr-admin", name="IT Administrator", department="IT", is_job_role=1,
                                      tier="administrator", company_id=ENTITY))
        self.db.add(models.NexusGroupMember(group_id="jr-1", email=ERIN))
        # The Administrator works for Erin's company (Neil, 11/02/2026: an
        # Administrator is walled to their companies, the switch on or off).
        for i, em in enumerate((ADMIN_U["email"], "ian.it@greensglobal.com")):
            if not self.db.query(models.NexusEmployee).filter_by(work_email=em).first():
                self.db.add(models.NexusEmployee(id=f"id-adm-{i}", work_email=em, first_name="Ada",
                                                 last_name="Admin", company=ENTITY, status="active"))
        self.db.add(models.HrSignTemplate(id="tpl-promo", name="Promotion Letter", kind="custom", entity_id=ENTITY,
                                          body=PROMO_BODY, status="active",
                                          roles=[{"key": "employee", "label": "Employee", "order": 1},
                                                 {"key": "manager", "label": "Manager", "order": 2}]))
        self.db.add(models.HrPacketSetting(id="set-promo", entity_id=ENTITY, event="promotion", worker_type="any",
                                           template_id="tpl-promo", subject_role="employee"))
        # Erin already signed the timesheet for 09/06 - 09/19.
        self.db.add(models.TimeApproval(id="ta-1", employee_email=ERIN, period_start="2026-09-06",
                                        period_end="2026-09-19", kind="employee_sign", approved_by=ERIN,
                                        approved_at="2026-09-20T00:00:00", revoked=0, worked_min=4800))
        self.db.commit()

    def _promote(self, user=HR_ONLY, **kw):
        inputs = {"change_type": "promotion", "role_id": "jr-2", "effective_date": "2026-09-01",
                  "responsibilities": "Own the release pipeline", "reason": "Exceeded targets"}
        inputs.update(kw.pop("inputs", {}))
        pay = kw.pop("pay", {"base": 40, "payBasis": "hourly", "currency": "USD"})
        return hle.send_promotion(self.db, user, "id-erin", inputs, pay, None, excluded_ack=True)

    def test_employee_then_manager_sign_then_role_pay_and_flags_apply(self):
        plan = hle.plan_promotion(self.db, HR_ONLY, "id-erin",
                                  {"role_id": "jr-2", "effective_date": "2026-09-01", "reason": "Exceeded targets"},
                                  {"base": 40, "payBasis": "hourly"}, None)
        self.assertEqual([p.email for p in plan["parties"]], [ERIN, MGR])
        self.assertEqual(plan["flags"][0]["label"], "09/06/2026 - 09/19/2026")      # previewed before sending
        ev = self._promote()
        self.assertEqual(ev.status, "sent")                                         # employee is first - no HR signature
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self.assertIn("from IT Dev Associate I to IT Dev Associate II", " ".join(req.body_snapshot))
        self.assertIn("$40.00 per hour", " ".join(req.body_snapshot))
        self._sign(self._party(req.id, ERIN))
        self.assertEqual(self._ev(ev.id).status, "sent")
        self._sign(self._party(req.id, MGR))
        ev = self._ev(ev.id)
        self.assertEqual(ev.status, "completed")
        member = self.db.query(models.NexusGroupMember).filter_by(email=ERIN).all()
        self.assertEqual([m.group_id for m in member], ["jr-2"])                     # one job role: the new one
        emp = self.db.query(models.NexusEmployee).filter_by(id="id-erin").first()
        self.assertEqual(emp.job_title, "IT Dev Associate II")
        self.assertEqual((emp.compensation["base"], emp.compensation["effectiveDate"]), (40.0, "2026-09-01"))
        hist = self.db.query(models.PayrollRateHistory).filter_by(employee_email=ERIN).all()
        self.assertEqual([h.effective_date for h in hist], ["2026-09-01"])
        self.assertEqual(ev.flags[0]["periods"][0]["start"], "2026-09-06")           # signed period flagged
        bells = {(n.recipient, n.title) for n in self.db.query(models.NexusNotification).all()}
        self.assertIn((HR, "Review Signed Time Sheets - Erin Lee"), bells)
        self.assertIn((ERIN, "Your Promotion Is Official"), bells)
        self.assertIn((MGR, "Promotion Signed - Erin Lee"), bells)
        # Filed in Erin's folder under Promotion Documents
        self._run_filing_now()
        self.assertIn("/1. Employment Documents/", self.uploads[0][0])   # one of the six (12/09/2026)

    def test_a_promotion_template_with_only_the_person_is_refused(self):
        """Countersigned (Pranshu, Oct 23 2026): a one-signer promotion letter
        is a setup problem, so it is never sent unsigned by the company."""
        s = self.db.query(models.HrPacketSetting).filter_by(id="set-promo").first()
        self.assertEqual(hle.setting_problems(self.db, s), [])
        self.db.query(models.HrSignTemplate).filter_by(id="tpl-promo").update(
            {"roles": [{"key": "employee", "label": "Employee", "order": 1}]})
        self.db.commit()
        self.assertTrue(any("countersigned" in x for x in hle.setting_problems(self.db, s)))
        with self.assertRaises(hle.PacketError) as e:
            self._promote()
        self.assertIn("countersigned", str(e.exception))

    def test_hr_cannot_hand_out_an_administrator_role(self):
        with self.assertRaises(hle.PacketError) as e:
            self._promote(inputs={"role_id": "jr-admin"})
        self.assertEqual(e.exception.status, 403)

    def test_a_manager_is_needed_when_the_letter_has_a_manager_signature(self):
        self.db.query(models.NexusEmployee).filter_by(id="id-erin").update({"manager_email": ""})
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._promote()
        self.assertIn("manager", str(e.exception))

    # "There should not just be changing role up and changing role down without
    # some sort of a log of like why" (Neil, Oct 22) - no letter without it.
    def test_the_reason_is_required(self):
        with self.assertRaises(hle.PacketError) as e:
            self._promote(inputs={"reason": "  "})
        self.assertIn("Add the reason", str(e.exception))
        self.assertEqual(self.db.query(models.HrLifeEvent).filter_by(kind="promotion").count(), 0)

    def test_nothing_changing_is_refused(self):
        with self.assertRaises(hle.PacketError):
            self._promote(inputs={"role_id": "jr-1", "job_title": "IT Dev Associate I"}, pay=None)

    def test_no_promotion_letter_set_up(self):
        self.db.query(models.HrPacketSetting).filter_by(event="promotion").delete()
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._promote()
        self.assertIn("No promotion letter", str(e.exception))

    def test_role_change_without_pay_flags_nothing(self):
        ev = self._promote(inputs={"change_type": "role_change", "salary_text": "unchanged"}, pay=None)
        self.assertEqual(ev.flags, [])

    # "Same role, change in pay" (Neil, 12/15/2026): someone going half time.
    def _on_pay(self, base=40):
        self.db.query(models.NexusEmployee).filter_by(id="id-erin").update(
            {"compensation": {"base": base, "payBasis": "hourly", "currency": "USD", "effectiveDate": "2026-01-01"}})
        self.db.commit()

    def test_pay_change_keeps_the_role_and_says_a_cut_plainly(self):
        self._on_pay(40)
        inputs = {"change_type": "pay_change", "role_id": "jr-2", "effective_date": "2026-09-01",
                  "reason": "Half time from September"}
        half = {"base": 20, "payBasis": "hourly", "currency": "USD"}
        plan = hle.plan_promotion(self.db, HR_ONLY, "id-erin", inputs, half, None)
        self.assertEqual(plan["title"], "Pay Change Letter - Erin Lee")
        self.assertEqual((plan["details"]["role_id"], plan["details"]["job_title"]), ("jr-1", "IT Dev Associate I"))
        self.assertEqual(plan["merge"]["change_line"], "Your role as IT Dev Associate I stays the same.")
        self.assertEqual(plan["merge"]["pay_change_line"],
                         "Your pay changes from $40.00 per hour to $20.00 per hour.")
        ev = self._promote(inputs=inputs, pay=half)
        req = self.db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        self._sign(self._party(req.id, ERIN))
        self._sign(self._party(req.id, MGR))
        ev = self._ev(ev.id)
        self.assertEqual(ev.status, "completed")
        self.assertEqual([m.group_id for m in self.db.query(models.NexusGroupMember).filter_by(email=ERIN)], ["jr-1"])
        emp = self.db.query(models.NexusEmployee).filter_by(id="id-erin").first()
        self.assertEqual((emp.job_title, emp.compensation["base"]), ("IT Dev Associate I", 20.0))
        self.assertEqual(emp.compensation["history"][0]["base"], 40)          # the old pay is kept
        self.assertEqual(ev.apply_note, "Pay Change: new pay from 09/01/2026")
        bells = {(n.recipient, n.title) for n in self.db.query(models.NexusNotification).all()}
        self.assertIn((ERIN, "Your Pay Change Is Official"), bells)
        self.assertIn((MGR, "Pay Change Signed - Erin Lee"), bells)

    def test_pay_change_needs_a_new_pay(self):
        self._on_pay(40)
        base = {"change_type": "pay_change", "effective_date": "2026-09-01", "reason": "Half time"}
        with self.assertRaises(hle.PacketError) as e:
            self._promote(inputs=base, pay=None)
        self.assertIn("Enter the new pay", str(e.exception))
        with self.assertRaises(hle.PacketError) as e:
            self._promote(inputs=base, pay={"base": 40, "payBasis": "hourly", "currency": "USD"})
        self.assertIn("their pay now", str(e.exception))
        self.assertEqual(self.db.query(models.HrLifeEvent).filter_by(kind="promotion").count(), 0)

    # Change Role without a promotion (Neil, Oct 22): HR editors (not
    # team-limited), IT Admins and Global Admins change it directly, with a
    # required reason; managers cannot; no approval request any more.
    def _hr_editor(self, email=HR):
        import cache
        if not self.db.query(models.NexusGroup).filter_by(id="g-hr-edit").first():
            self.db.add(models.NexusGroup(id="g-hr-edit", name="People Editors", is_job_role=0,
                                          allowed_modules="hr:editor"))
        self.db.add(models.NexusGroupMember(group_id="g-hr-edit", email=email))
        self.db.commit()
        cache.module_grants.invalidate()

    def _as_http(self, role):
        self.db.add(models.NexusRole(email=HR, role=role))                        # the signed-in HTTP user
        self.db.commit()
        auth.invalidate_role_cache(HR)

    def _pending(self, requested_by=None, reason="Moving to the platform team"):
        """A request asked for before Oct 22 - still in the database."""
        req = models.HrRoleChangeRequest(
            id="rq-old", employee_id="id-erin", employee_email=ERIN, employee_name="Erin Lee", company=ENTITY,
            from_role_id="jr-1", from_title="IT Dev Associate I", to_role_id="jr-2", to_role_name="IT Dev Associate II",
            reason=reason, status="pending", approvers=[{"email": MGR, "name": "Max", "as": "manager"},
                                                         {"email": HR, "name": "Hana", "as": "hr"}],
            requested_by=requested_by or ADMIN_U["email"], requested_by_name="Ada", created_at="2026-10-20T00:00:00")
        self.db.add(req)
        self.db.commit()
        return req

    def _role_of_erin(self):
        return [m.group_id for m in self.db.query(models.NexusGroupMember).filter_by(email=ERIN).all()]

    def _erin(self):
        return self.db.query(models.NexusEmployee).filter_by(id="id-erin").first()

    def test_hr_changes_the_role_directly_with_a_required_reason(self):
        import role_change as rc
        self._hr_editor()
        with self.assertRaises(rc.RoleChangeError) as e:
            rc.change_now(self.db, HR_ONLY, self._erin(), "jr-2", "  ")
        self.assertEqual(e.exception.status, 400)
        self.assertEqual(self._role_of_erin(), ["jr-1"])
        jr, _ = rc.change_now(self.db, HR_ONLY, self._erin(), "jr-2", "Team move")
        self.db.commit()
        self.assertEqual((jr.id, self._role_of_erin()), ("jr-2", ["jr-2"]))       # no approval needed
        emp = self._erin()
        self.assertEqual((emp.job_title, emp.department), ("IT Dev Associate II", "IT"))
        bells = {(n.recipient, n.title): n.body for n in self.db.query(models.NexusNotification).filter_by(ref_id="id-erin")}
        self.assertEqual(set(bells), {(ERIN, "Your Role Changed"), (MGR, "Role Changed - Erin Lee")})
        self.assertIn("Reason: Team move", bells[(MGR, "Role Changed - Erin Lee")])
        row = rc.role_history(self.db, emp)[0]
        self.assertEqual((row["kind"], row["reason"], row["raisedBy"], row["to"]),
                         ("direct", "Team move", HR, "IT Dev Associate II"))
        with self.assertRaises(rc.RoleChangeError):
            rc.change_now(self.db, HR_ONLY, emp, "jr-2", "again")                  # already their role
        with self.assertRaises(rc.RoleChangeError) as e:
            rc.change_now(self.db, HR_ONLY, emp, "jr-admin", "Promote to IT")      # HR cannot hand out admin
        self.assertEqual(e.exception.status, 403)

    def test_managers_and_people_without_the_grant_cannot_change_a_role(self):
        import role_change as rc
        self._hr_editor(MGR)                                                       # even with a People editor grant
        for who in ({"email": MGR, "level": 3, "role": "manager"},                # team-limited Manager tier
                    {"email": "sam@greensglobal.com", "level": 2, "role": "supervisor"}):   # no People grant
            with self.assertRaises(rc.RoleChangeError) as e:
                rc.change_now(self.db, who, self._erin(), "jr-2", "Team move")
            self.assertEqual(e.exception.status, 403)
        jr, _ = rc.change_now(self.db, ADMIN_U, self._erin(), "jr-2", "IT moved her")   # IT Admin, no grant needed
        self.assertEqual(jr.id, "jr-2")

    def test_people_change_overtakes_a_waiting_request(self):
        import role_change as rc
        self._hr_editor()
        req = self._pending()
        rc.change_now(self.db, HR_ONLY, self._erin(), "jr-2", "Team move")
        self.db.commit()
        req = self.db.query(models.HrRoleChangeRequest).get(req.id)
        self.assertEqual(req.status, "canceled")                                    # the request is moot

    def test_new_requests_are_gone_over_http(self):
        self._as_http("administrator")
        r = self.client.post("/hr/role-change-requests", json={"employee_id": "id-erin", "role_id": "jr-2", "reason": "x"})
        self.assertEqual(r.status_code, 410)
        self.assertIn("no longer need approval", r.json()["detail"])

    def test_a_pending_request_can_still_be_approved_or_declined(self):
        import role_change as rc
        self._hr_editor()
        req = self._pending()
        with self.assertRaises(rc.RoleChangeError) as e:                            # the manager named on it: no longer
            rc.decide(self.db, {"email": MGR, "level": 2, "role": "employee"}, req.id, True)
        self.assertEqual(e.exception.status, 403)
        rc.decide(self.db, HR_ONLY, req.id, True)
        self.db.commit()
        self.assertEqual(self._role_of_erin(), ["jr-2"])
        self.assertEqual(self.db.query(models.HrRoleChangeRequest).get(req.id).status, "approved")
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(ref_id=req.id, priority=1,
                                                                           actioned=False).count(), 0)
        hist = rc.role_history(self.db, self._erin())
        self.assertEqual([(h["kind"], h["statusLabel"], h["reason"]) for h in hist],
                         [("request", "Approved", "Moving to the platform team")])
        self.db.query(models.HrRoleChangeRequest).delete()
        self.db.commit()
        req = self._pending()
        _, emails = rc.decide(self.db, ADMIN_U | {"email": "ian.it@greensglobal.com"}, req.id, False, "Not yet")
        self.db.commit()
        self.assertEqual(self.db.query(models.HrRoleChangeRequest).get(req.id).decision_note, "Not yet")
        self.assertEqual([e[0] for e in emails], [ADMIN_U["email"]])               # the person who asked hears
        with self.assertRaises(rc.RoleChangeError) as e:                            # decided once
            rc.decide(self.db, HR_ONLY, req.id, True)
        self.assertEqual(e.exception.status, 409)

    def test_pending_requests_over_http_and_cancel(self):
        self._as_http("administrator")
        req = self._pending()
        listed = self.client.get("/hr/role-change-requests?employee_id=id-erin").json()
        self.assertEqual([(x["id"], x["canDecide"], x["canCancel"]) for x in listed], [(req.id, True, True)])
        r = self.client.post(f"/hr/role-change-requests/{req.id}/cancel")
        self.assertEqual(r.json()["status"], "canceled")

    def test_direct_change_over_http_needs_a_reason_and_takes_an_email(self):
        self._as_http("administrator")
        r = self.client.post("/hr/employees/id-erin/role", json={"role_id": "jr-2"})
        self.assertEqual(r.status_code, 400, r.text)
        r = self.client.post(f"/hr/employees/{ERIN}/role", json={"role_id": "jr-2", "reason": "Covers month-end"})
        self.assertEqual((r.status_code, r.json().get("roleName")), (200, "IT Dev Associate II"), r.text)
        log = self.client.get("/hr/role-history?employee_id=id-erin").json()
        self.assertEqual([(x["kind"], x["statusLabel"], x["reason"]) for x in log],
                         [("direct", "Changed Directly", "Covers month-end")])

    # The manager tier (auth.team_people_gate) reads but never changes.
    def test_manager_tier_reads_but_cannot_change_over_http(self):
        self._as_http("manager")
        req = self._pending()                                                      # hana is named on it as HR
        r = self.client.get(f"/hr/role-change-requests/{req.id}")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(r.json()["canDecide"])
        for path in ("/hr/employees/id-erin/role", f"/hr/role-change-requests/{req.id}/approve",
                     f"/hr/role-change-requests/{req.id}/decline", f"/hr/role-change-requests/{req.id}/cancel"):
            self.assertEqual(self.client.post(path, json={"role_id": "jr-2", "reason": "x"}).status_code, 403, path)
        self.assertEqual(self._role_of_erin(), ["jr-1"])

    def test_a_people_editor_cannot_change_their_own_role_directly(self):
        import role_change as rc
        self._hr_editor()
        hana = self.db.query(models.NexusEmployee).filter_by(id="id-Hana").first()
        with self.assertRaises(rc.RoleChangeError) as e:
            rc.change_now(self.db, HR_ONLY, hana, "jr-2", "Me")
        self.assertEqual(e.exception.status, 403)
        self.assertEqual(self.db.query(models.NexusGroupMember).filter_by(email=HR, group_id="jr-2").count(), 0)

    def test_role_history_logs_requests_direct_changes_and_promotions(self):
        import role_change as rc
        self._hr_editor()
        req = self._pending(reason="Covers month-end")
        rc.decide(self.db, ADMIN_U | {"email": "ian.it@greensglobal.com"}, req.id, True)
        self.db.commit()
        emp = self._erin()
        rc.change_now(self.db, HR_ONLY, emp, "jr-1", "Back to the old team")
        self.db.commit()
        self.db.add(models.HrLifeEvent(id="ev-p", kind="promotion", status="completed", employee_id="id-erin",
                                       inputs={"change_type": "promotion", "old_title": "IT Dev Associate I",
                                               "job_title": "Lead", "reason": "Great year"},
                                       created_by=HR, created_at="2099-01-01T00:00:00", completed_at="2099-01-02T00:00:00"))
        self.db.commit()
        rows = rc.role_history(self.db, emp)
        self.assertEqual([(r["kind"], r["statusLabel"], r["from"], r["to"]) for r in rows], [
            ("promotion", "Promotion", "IT Dev Associate I", "Lead"),
            ("direct", "Changed Directly", "IT Dev Associate II", "IT Dev Associate I"),
            ("request", "Approved", "IT Dev Associate I", "IT Dev Associate II"),
        ])
        self.assertEqual((rows[1]["reason"], rows[1]["raisedBy"]), ("Back to the old team", HR))
        self.assertEqual((rows[2]["reason"], rows[2]["raisedBy"], rows[2]["decidedBy"]),
                         ("Covers month-end", ADMIN_U["email"], "ian.it@greensglobal.com"))

    def test_direct_assign_swaps_a_role_only_for_role_changers_with_a_reason(self):
        from fastapi import HTTPException
        from routers.jobroles import AssignBody, assign_job_role
        with self.assertRaises(HTTPException) as e:                                 # an IT Admin, but no reason
            assign_job_role("jr-2", AssignBody(email=ERIN), ADMIN_U, self.db)
        self.assertEqual(e.exception.status_code, 400)
        out = assign_job_role("jr-2", AssignBody(email=ERIN, reason="Team move"), ADMIN_U, self.db)
        self.assertEqual((out["job_role"], self._role_of_erin()), ("IT Dev Associate II", ["jr-2"]))
        audit = self.db.query(models.AuditLog).filter_by(action="Changed role", resource_id="id-erin").one()
        self.assertIn("Team move", audit.details)
        with self.assertRaises(HTTPException) as e:                                 # not HR, IT or a Global Admin
            assign_job_role("jr-1", AssignBody(email=ERIN, reason="x"),
                            {"email": MGR, "level": 3, "role": "manager"}, self.db)
        self.assertIn(e.exception.status_code, (401, 403))

    def test_an_hr_editor_swaps_a_role_from_the_assign_dialog_with_a_reason(self):
        import role_change as rc
        from routers.jobroles import AssignBody, assign_job_role
        self._hr_editor()                                                          # People editor, below IT Admin
        out = assign_job_role("jr-2", AssignBody(email=ERIN, reason="Moving to the platform team"), HR_ONLY, self.db)
        self.assertEqual((out["job_role"], self._role_of_erin()), ("IT Dev Associate II", ["jr-2"]))
        row = rc.role_history(self.db, self._erin())[0]
        self.assertEqual((row["kind"], row["reason"], row["raisedBy"]), ("direct", "Moving to the platform team", HR))


SEP_BODY = ["{{full_name}}: your last day is {{last_day}} ({{separation_type}}).",
            "For the company:", "[[sign:company]]", "Acknowledged:", "[[sign:employee]]"]


class OffboardTests(LifeEventCase):
    """Neil: an Offboard option per employee, the company's package through
    Nexus Sign; immediate -> personal email, still active -> company email.
    Pranshu: a future last day switches them to Left on that day."""

    def setUp(self):
        super().setUp()
        self.db.add(models.NexusEmployee(id="id-erin", work_email=ERIN, personal_email="erin@gmail.com",
                                         first_name="Erin", last_name="Lee", company=ENTITY, status="active",
                                         manager_email=MGR, job_title="Analyst"))
        self.db.add(models.HrSignTemplate(id="tpl-sep", name="Separation Package", kind="custom", entity_id=ENTITY,
                                          body=SEP_BODY, status="active",
                                          roles=[{"key": "company", "label": "Company", "order": 1},
                                                 {"key": "employee", "label": "Employee", "order": 2}]))
        self.db.add(models.HrPacketSetting(id="set-sep", entity_id=ENTITY, event="separation", worker_type="any",
                                           template_id="tpl-sep", subject_role="employee"))
        self.db.commit()

    def _off(self, last_day, **kw):
        inputs = {"last_day": last_day, "exit_type": "resignation", "reason": "Moving cities",
                  "offboarding": {"mailboxAction": "remove"}}
        inputs.update(kw)
        return hle.send_separation(self.db, HR_USER, "id-erin", inputs, None, excluded_ack=True)

    def _emp(self):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter_by(id="id-erin").first()

    def test_immediate_goes_to_the_personal_email_and_applies_now(self):
        ev, _result = self._off(hle._today())
        self.assertEqual(ev.subject_email, "erin@gmail.com")
        self.assertEqual(self._emp().status, "offboarded")
        ev = self._ev(ev.id)
        self.assertEqual(ev.apply_status, "applied")
        self.assertIn("Marked Left", ev.apply_note)
        party = self._party(ev.sign_request_id, "erin@gmail.com")
        self.assertEqual(party.kind, "external")              # no login needed - their account is closed
        self._sign(party)
        self._sign(self._party(ev.sign_request_id, HR))
        ev = self._ev(ev.id)
        self.assertEqual((ev.status, ev.apply_status), ("completed", "applied"))
        self._run_filing_now()
        self.assertIn("/1. Employment Documents/", self.uploads[0][0])   # one of the six (12/09/2026)

    def test_future_last_day_goes_to_work_email_and_applies_the_morning_after(self):
        ev, _r = self._off("2099-01-31")
        self.assertEqual(ev.subject_email, ERIN)
        self.assertEqual(self._party(ev.sign_request_id, ERIN).kind, "internal")
        self.assertEqual(self._emp().status, "active")
        self.assertEqual(hle.apply_due_separations(), 0)       # not yet
        # They work their last day with everything intact.
        self.db.query(models.HrLifeEvent).filter_by(id=ev.id).update({"effective_date": hle._today()})
        self.db.commit()
        self.assertEqual(hle.apply_due_separations(), 0)
        self.db.query(models.HrLifeEvent).filter_by(id=ev.id).update({"effective_date": "2026-01-01"})
        self.db.commit()
        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertEqual(self._emp().status, "offboarded")
        ev = self._ev(ev.id)
        self.assertEqual(ev.apply_status, "applied")
        self.assertTrue(any("Is Now Left" in n.title for n in self.db.query(models.NexusNotification).all()))
        # The package was still unsigned at the work email when the account
        # closed: it now goes to the personal email, as an external signer.
        self.assertIn("re-sent to erin@gmail.com", ev.apply_note)
        self.assertEqual(ev.subject_email, "erin@gmail.com")
        party = self._party(ev.sign_request_id, "erin@gmail.com")
        self.assertEqual(party.kind, "external")
        self.assertIn("erin@gmail.com", self.mails)             # invited on the new link
        self._sign(party)
        self._sign(self._party(ev.sign_request_id, HR))
        self.assertEqual(self._ev(ev.id).status, "completed")

    def test_the_morning_after_without_a_personal_email_tells_hr(self):
        self.db.query(models.NexusEmployee).filter_by(id="id-erin").update({"personal_email": ""})
        self.db.commit()
        ev, _r = self._off("2099-01-31")
        self.db.query(models.HrLifeEvent).filter_by(id=ev.id).update({"effective_date": "2026-01-01"})
        self.db.commit()
        self.assertEqual(hle.apply_due_separations(), 1)
        ev = self._ev(ev.id)
        self.assertIn("no personal email", ev.apply_note)
        self.assertTrue(any(n.title.startswith("Separation Package Stuck") and n.priority == 1
                            for n in self.db.query(models.NexusNotification).filter_by(recipient=HR).all()))

    def test_today_is_the_business_day_not_utc(self):
        from zoneinfo import ZoneInfo
        self.assertEqual(_REAL_TODAY(), datetime.now(ZoneInfo(hle.BUSINESS_TZ)).strftime("%Y-%m-%d"))

    def test_a_declined_package_can_be_replaced_without_canceling(self):
        ev, _r = self._off("2099-01-31")
        self._sign(self._party(ev.sign_request_id, ERIN))
        esign.void_request(ev.sign_request_id, user=HR_USER, db=self.db)      # paperwork dead, offboarding stands
        ev = self._ev(ev.id)
        self.assertEqual((ev.status, ev.apply_status), ("voided", "scheduled"))
        self.assertTrue(any("still scheduled" in n.body for n in
                            self.db.query(models.NexusNotification).filter_by(recipient=HR).all()))
        ev2, _r = self._off("2099-02-28")                      # a fresh package replaces it
        self.assertEqual(self._ev(ev.id).apply_status, "canceled")
        self.assertIn("Replaced", self._ev(ev.id).apply_note)
        self.assertEqual(self._ev(ev2.id).apply_status, "scheduled")
        with self.assertRaises(hle.PacketError):               # but a live one still blocks
            self._off("2099-03-31")

    def test_cancel_stops_a_scheduled_offboarding(self):
        ev, _r = self._off("2099-01-31")
        hle.cancel_separation(self.db, self._ev(ev.id), HR)
        ev = self._ev(ev.id)
        self.assertEqual((ev.apply_status, ev.status), ("canceled", "voided"))
        self.db.query(models.HrLifeEvent).filter_by(id=ev.id).update({"effective_date": "2026-01-01"})
        self.db.commit()
        self.assertEqual(hle.apply_due_separations(), 0)
        self.assertEqual(self._emp().status, "active")

    def test_offboard_without_documents(self):
        self.assertTrue(hle.separation_package_ready(self.db, self._emp()))
        self.db.query(models.HrPacketSetting).filter_by(event="separation").delete()
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._off(hle._today())
        self.assertIn("No separation package", str(e.exception))
        self.assertIn("Settings > Hiring & Onboarding > Hiring Documents", str(e.exception))
        # the Offboard sheet asks this first, so it never ticks a package that is not there
        self.assertFalse(hle.separation_package_ready(self.db, self._emp()))
        ev, _r = self._off(hle._today(), send_package=False)
        self.assertEqual((ev.sign_request_id, self._emp().status), ("", "offboarded"))

    def test_immediate_needs_a_personal_email(self):
        self.db.query(models.NexusEmployee).filter_by(id="id-erin").update({"personal_email": ""})
        self.db.commit()
        with self.assertRaises(hle.PacketError) as e:
            self._off(hle._today())
        self.assertIn("personal email", str(e.exception))

    def test_one_scheduled_offboarding_at_a_time(self):
        self._off("2099-01-31")
        with self.assertRaises(hle.PacketError):
            self._off("2099-02-28")

    def test_a_signed_package_is_never_replaced_and_change_last_day_keeps_it(self):
        # Neil, 11/14/2026: a signed (or open, or no-paperwork) scheduled exit
        # was silently canceled and a second package sent. Now: 409, and the
        # date moves with Change Last Day - the package untouched.
        for m in (models.HrChecklist, models.HrChecklistItem, models.ExitStatement):
            self.db.query(m).delete()
        self.db.commit()
        ev, _r = self._off("2099-01-31")
        rid = ev.sign_request_id
        self._sign(self._party(rid, ERIN))
        self._sign(self._party(rid, HR))
        self.assertEqual(self._ev(ev.id).status, "completed")
        with self.assertRaises(hle.PacketError) as e:
            self._off("2099-02-28")
        self.assertEqual(e.exception.status, 409)
        self.assertIn("Change Last Day", str(e.exception))
        self.assertEqual(self._ev(ev.id).apply_status, "scheduled")
        invited = len(self.invited)
        hle.change_last_day(self.db, self._ev(ev.id), "2099-02-28", HR)
        ev = self._ev(ev.id)
        self.assertEqual((ev.effective_date, ev.status, ev.sign_request_id, ev.apply_status),
                         ("2099-02-28", "completed", rid, "scheduled"))
        self.assertEqual(self.db.query(models.HrSignRequest).filter_by(id=rid).one().status, "completed")
        self.assertEqual(len(self.invited), invited)                 # nothing sent again
        self.assertEqual(self.db.query(models.HrLifeEvent).filter_by(kind="separation").count(), 1)
        cl = self.db.query(models.HrChecklist).filter_by(employee_id="id-erin", kind="offboarding").one()
        self.assertEqual(cl.anchor_date, "2099-02-28")

    def test_send_separation_package_to_someone_already_left(self):
        for m in (models.HrChecklist, models.HrChecklistItem, models.ExitStatement):
            self.db.query(m).delete()
        self.db.commit()
        ev, _r = self._off(hle._today(), send_package=False)           # left with no paperwork
        self.assertEqual(self._emp().status, "offboarded")
        with self.assertRaises(hle.PacketError):                       # plan_separation still refuses a Left person
            self._off(hle._today())
        pk = hle.send_separation_package(self.db, HR_USER, "id-erin", {}, None, excluded_ack=True)
        pk = self._ev(pk.id)
        self.assertEqual((pk.apply_status, pk.subject_email, pk.status), ("", "erin@gmail.com", "sent"))
        self.assertEqual(self._emp().status, "offboarded")
        self.assertEqual(self._ev(ev.id).apply_status, "applied")       # the exit itself is untouched
        erin = self._party(pk.sign_request_id, "erin@gmail.com")
        company = self._party(pk.sign_request_id, HR)
        self.assertEqual(erin.kind, "external")
        self.assertLess(erin.ordinal, company.ordinal)                 # they sign first, the company after
        with self.assertRaises(hle.PacketError) as e:                  # one out already
            hle.send_separation_package(self.db, HR_USER, "id-erin", {}, None, excluded_ack=True)
        self.assertEqual(e.exception.status, 409)
        esign.void_request(pk.sign_request_id, user=HR_USER, db=self.db)   # voided: it may go again
        hle.send_separation_package(self.db, HR_USER, "id-erin", {}, None, excluded_ack=True)


class EmailAndRoleTests(LifeEventCase):
    """Pranshu, Oct 8: the job title is one of the company's roles, "Other"
    adds a role (flagged for access); each life event has its own email with
    the link to sign."""

    def setUp(self):
        super().setUp()
        for m in (models.NexusGroup, models.NexusGroupMember, models.NexusRole):
            self.db.query(m).delete()
        self.db.add(models.NexusGroup(id="jr-an", name="Senior Analyst", department="Accounting", is_job_role=1,
                                      tier="employee", company_id=ENTITY))
        self.db.add(models.NexusRole(email="admin@greensglobal.com", role="owner"))
        self.db.commit()

    def test_the_new_hire_gets_a_welcome_email_with_the_link(self):
        ev = self._send(role_id="jr-an", job_title="")
        subject, html = self.mails[CAND_EMAIL]
        self.assertEqual(subject, "Welcome to Greens Test Co, LLC, Jane! Your offer is ready to sign 🎉")
        self.assertIn("Welcome to the team, Jane!", html)
        self.assertIn("Your offer at a glance", html)
        for fact in ("Senior Analyst", "Accounting", "Monday, November 2, 2026", "Max Test", "Full-Time",
                     "$96,000 per year"):
            self.assertIn(fact, html)
        self.assertIn("Welcome to Greens!", html)                  # the packet's welcome note
        token = self._party(ev.sign_request_id, CAND_EMAIL).token
        self.assertIn(f"/sign/{token}", html)                       # click and sign
        self.assertIn("Review &amp; Sign Your Offer", html)
        self.assertIn("What happens next", html)
        self.assertNotIn("Already signed", html)                    # never arrives pre-signed (Neil, Oct 22 2026)
        self.assertIn("This link is unique to you", html)                          # external: it is a link
        self.assertNotIn(HR, self.mails)                            # HR signing for the company: Nexus Sign's own email
        # Everyone signed -> "it's official", signed PDF attached by Nexus Sign
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        self._sign(self._party(ev.sign_request_id, HR))
        subject, html = self.sealed[CAND_EMAIL]
        # The hire packet's completion is the welcome with the new hire's
        # points of contact (Pranshu, 11/04/2026 - hr_life_email._welcome).
        self.assertEqual(subject, "Welcome to the team, Jane! Here is who is here for you 🎉")
        self.assertIn("You're all set, Jane!", html)
        self.assertNotIn(HR, self.sealed)

    def test_role_sets_title_and_department(self):
        plan = hle.plan_hire(self.db, HR_USER, "cand-1", {"role_id": "jr-an", "start_date": "2026-11-02", "offer_expires": "2026-10-30"},
                             {"base": 1, "payBasis": "hourly"}, None)
        self.assertEqual((plan["details"]["job_title"], plan["details"]["department"]), ("Senior Analyst", "Accounting"))

    def test_other_adds_a_company_role_with_no_access_and_tells_the_admins(self):
        plan = hle.plan_hire(self.db, HR_USER, "cand-1",
                             {"new_role_name": "Leasing Coordinator", "department": "Operations", "start_date": "2026-11-02",
                              "offer_expires": "2026-10-30"},
                             {"base": 1, "payBasis": "hourly"}, None)
        self.assertEqual(hle.preview_out(plan)["newRole"], "Leasing Coordinator")
        self.assertEqual(self.db.query(models.NexusGroup).filter_by(name="Leasing Coordinator").count(), 0)  # not at preview
        ev = self._send(new_role_name="Leasing Coordinator", department="Operations", job_title="")
        role = self.db.query(models.NexusGroup).filter_by(name="Leasing Coordinator").first()
        self.assertEqual((role.company_id, role.allowed_modules, role.department), (ENTITY, "", "Operations"))
        self.assertEqual(ev.inputs["role_id"], role.id)
        bells = {(n.recipient, n.title) for n in self.db.query(models.NexusNotification).all()}
        self.assertIn(("admin@greensglobal.com", "New Role Needs Access - Leasing Coordinator"), bells)

    def test_other_with_an_existing_name_reuses_the_role(self):
        ev = self._send(new_role_name="senior analyst", job_title="")
        self.assertEqual(ev.inputs["role_id"], "jr-an")
        self.assertEqual(self.db.query(models.NexusGroup).count(), 1)

    def test_the_role_lands_when_the_work_email_does(self):
        ev = self._send(role_id="jr-an", job_title="")
        self._sign(self._party(ev.sign_request_id, CAND_EMAIL))
        self._sign(self._party(ev.sign_request_id, HR))
        emp = self.db.query(models.NexusEmployee).filter_by(id=self._ev(ev.id).employee_id).first()
        emp.work_email = "jane.doe@greensglobal.com"
        hr_router.adopt_pending_pay(self.db, emp, HR)
        self.db.commit()
        self.assertEqual([m.group_id for m in self.db.query(models.NexusGroupMember)
                          .filter_by(email="jane.doe@greensglobal.com").all()], ["jr-an"])

    def test_promotion_email_says_what_the_pay_went_up_by(self):
        import hr_life_email
        # Same unit: the increase in that unit. Different units: no made-up figure.
        monthly = {"base": 7000, "payBasis": "salary", "frequency": "monthly", "currency": "USD"}
        change = hr_life_email.pay_change(monthly, {**monthly, "base": 8000})
        self.assertEqual((change["delta"], change["unit"]), (1000.0, "per month"))
        hourly = hr_life_email.pay_change({"base": 30, "payBasis": "hourly"}, {"base": 32.5, "payBasis": "hourly"})
        self.assertEqual((hourly["delta"], hourly["unit"]), (2.5, "per hour"))
        mixed = hr_life_email.pay_change(monthly, {"base": 96000, "payBasis": "salary", "frequency": "annual"})
        self.assertEqual((mixed["delta"], mixed["previous"]), (None, "$7,000 per month"))
        subject, html = hr_life_email.preview(self.db, HR_USER, "promotion", ENTITY, "Letter", "", [])
        self.assertTrue(subject.startswith("Congratulations, Jane! You've been promoted to Senior Analyst II"))
        for fact in ("Your new base pay", "$8,000 per month", "$7,000 per month", "Up $1,000 per month",
                     "Senior Analyst", "November 1, 2026", "month-end close"):
            self.assertIn(fact, html)
        for gone in ("%", "per year", "a year"):
            self.assertNotIn(gone, html.split("Your new base pay")[1].split("</table>")[0])

    def test_previews_render_for_every_event_and_stage(self):
        import hr_life_email
        for event in hle.EVENTS:
            subject, html = hr_life_email.preview(self.db, HR_USER, event, ENTITY, "Packet", "A note", ["NDA.pdf"])
            self.assertTrue(subject and "NDA.pdf" in html and "A note" in html, event)
            subject, html = hr_life_email.preview(self.db, HR_USER, event, ENTITY, "Packet", "", [], stage="completed")
            self.assertTrue(subject and "Warm regards" in html, event)
        self.assertNotIn("🎉", hr_life_email.preview(self.db, HR_USER, "separation", ENTITY, "P", "", [])[1])
        subject, _html = hr_life_email.preview(self.db, HR_USER, "promotion", ENTITY, "Letter", "", [], role="manager")
        self.assertTrue(subject.startswith("Approval needed"))


class SharedHireAndPayTests(LifeEventCase):
    def test_mark_hired_still_builds_the_employee(self):
        out = hr_router.update_candidate("cand-1", hr_router.CandidateUpdate(stage="hired", stage_note="Signed on paper", worker_type="employee"),
                                         user=HR_USER, db=self.db)
        emp = self.db.query(models.NexusEmployee).filter_by(id=out["employeeId"]).first()
        self.assertEqual((emp.job_title, emp.status, emp.employment_type), ("Analyst", "onboarding", "full_time"))

    def test_offer_pay_becomes_the_timecard_rate_when_the_work_email_lands(self):
        emp = models.NexusEmployee(id="id-new", first_name="Jane", last_name="Doe", company=ENTITY,
                                   status="onboarding",
                                   compensation=hle.compensation_from_pay(
                                       {"base": 30, "payBasis": "hourly", "currency": "USD"}, "2026-11-02"))
        self.db.add(emp)
        self.db.commit()
        emp.work_email = "jane.doe@greensglobal.com"
        hr_router.adopt_pending_pay(self.db, emp, HR)
        self.db.commit()
        rate = self.db.query(models.PayrollRate).filter_by(employee_email="jane.doe@greensglobal.com").first()
        self.assertEqual((rate.pay_type, rate.hourly_rate), ("hourly", 30.0))
        hist = self.db.query(models.PayrollRateHistory).filter_by(employee_email="jane.doe@greensglobal.com").all()
        self.assertEqual([h.effective_date for h in hist], ["2026-11-02"])

    def test_pay_text(self):
        self.assertEqual(hle.pay_text({"base": 32.5, "payBasis": "hourly", "currency": "USD"}), "$32.50 per hour")
        self.assertEqual(hle.pay_text({"base": 600000, "payBasis": "salary", "frequency": "annual",
                                       "currency": "INR"}), "₹600,000.00 per year")
        # Any currency (Pranshu, Oct 13): the code where a symbol would mislead.
        self.assertEqual(hle.pay_text({"base": 5000, "payBasis": "salary", "frequency": "monthly",
                                       "currency": "CAD"}), "CAD 5,000.00 per month")
        self.assertEqual(hle.clean_pay({"base": 10, "payBasis": "hourly", "currency": "eur"})["currency"], "EUR")
        with self.assertRaises(ValueError):
            hle.clean_pay({"base": 10, "payBasis": "hourly", "currency": "dollars"})


if __name__ == "__main__":
    unittest.main()
