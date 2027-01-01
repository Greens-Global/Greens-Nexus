"""People review, 12/29/2026 - Workday's own reads (routers/myhr.py).

Pins:
  * the hover card (/myhr/person) never names someone with no work address
    yet (they are in no picker), an exact address is looked up by itself and
    still wins over a longer one that contains it, and the card reads only
    the fields it shows - never the whole People record;
  * opening my own sealed document that carries a sensitive field writes
    `viewed_final` beside `downloaded`, as the Nexus Sign routes do;
  * My Documents reads my envelopes in one statement, same list, same order;
  * a file Egnyte refuses is answered with Egnyte's own status in plain
    words - never a bare 500, never a 401 - and a file name with a dash, a
    curly quote or another alphabet downloads;
  * Act As (Neil, 12/29/2026): pay, a person's own documents, Ask HR (what
    they asked, and asking in their name) and a change to their profile
    answer 403 while acting as them and work as ever for the person; their profile is still read, without the private block; the
    Employee Handbook stays readable; their paperwork's signing link is not
    handed over.

    python -m pytest test_people_review_reads_myhr.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import myhr  # noqa: E402
from services import egnyte as svc  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, ADA, BEN, ABEN, GUEST = f"super{D}", f"ada{D}", f"ben{D}", f"aben{D}", "gus@partner.com"
A = "co-a"


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusRole, models.NexusGroup, models.NexusGroupMember, models.HrEntity,
                  models.NexusSetting, models.HrSignRequest, models.HrSignParty, models.HrSignEvent,
                  models.HrLetterRequest, models.HrDocument, models.HrLifeEvent, models.ActAsSession):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=A, name="Co A", country="US"))
        # aben first: a longer address that contains ben's, met first by a scan.
        for eid, em, first in (("e-aben", ABEN, "Abe"), ("e-ada", ADA, "Ada"), ("e-ben", BEN, "Ben")):
            db.add(models.NexusEmployee(id=eid, first_name=first, last_name="T", work_email=em, company=A,
                                        status="active", job_title="Analyst", deleted_at="",
                                        compensation={"base": 5200}))
        db.add(models.NexusEmployee(id="e-new", first_name="Newt", last_name="Hire", work_email="", company=A,
                                    status="onboarding", personal_email="newt@example.com", deleted_at=""))
        db.add(models.NexusEmployee(id="e-gus", first_name="Gus", last_name="Guest", work_email=GUEST, company=A,
                                    status="active", identity_type="guest", deleted_at=""))
        db.add(models.NexusRole(email=SUPER, role="owner", display_name="Sue"))
        db.commit()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()
        self.as_(ADA)

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def statements(self):
        seen = []

        def note(conn, cursor, statement, parameters, context, executemany):
            seen.append(statement)
        event.listen(database.engine, "before_cursor_execute", note)
        self.addCleanup(lambda: event.contains(database.engine, "before_cursor_execute", note)
                        and event.remove(database.engine, "before_cursor_execute", note))
        return seen


class HoverCard(Base):
    def card(self, q):
        return self.client.get("/myhr/person", params={"q": q})

    @staticmethod
    def card_reads(seen):
        """The card's own reads of People: a few columns, never the record."""
        return [s for s in seen if "nexus_employees.photo_url" in s and "nexus_employees.compensation" not in s]

    def test_someone_with_no_work_address_is_not_named(self):
        self.assertEqual(self.card("newt").status_code, 404)
        self.assertEqual(self.card("Newt Hire").status_code, 404)
        self.assertEqual(self.card("ada").json()["workEmail"], ADA)

    def test_an_exact_address_wins_and_is_one_small_read(self):
        seen = self.statements()
        r = self.card(BEN.upper())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["workEmail"], BEN)             # not aben@, which contains it
        self.assertEqual(set(r.json()), {"name", "jobTitle", "department", "photoUrl", "workEmail", "location",
                                         "status", "tier"})
        self.assertEqual(len(self.card_reads(seen)), 1, seen)
        self.assertIn("lower(nexus_employees.work_email) =", self.card_reads(seen)[0])

    def test_a_name_and_a_piece_of_an_address_match_as_before(self):
        self.assertEqual(self.card("ben t").json()["workEmail"], BEN)        # the whole name
        self.assertEqual(self.card("ada@").json()["workEmail"], ADA)         # a piece of an address
        self.assertEqual(self.card("en t").json()["workEmail"], BEN)         # a piece of a name
        self.assertEqual(self.card("zed@nowhere.com").status_code, 404)
        seen = self.statements()
        self.card("ada t")
        self.assertEqual(len(self.card_reads(seen)), 1, seen)                # a name never asks by address first

    def test_a_guest_is_found_by_their_exact_address_only(self):
        self.assertEqual(self.card(GUEST).json()["workEmail"], GUEST)
        self.assertEqual(self.card("partner.com").status_code, 404)
        self.assertEqual(self.card("gus@").status_code, 404)
        self.assertEqual(self.card("gus guest").status_code, 404)
        self.as_(SUPER)
        self.assertEqual(self.card("gus guest").json()["workEmail"], GUEST)


class MyDocuments(Base):
    def envelope(self, rid, title, completed_at="2026-12-01T10:00:00+00:00", status="completed", fields=None,
                 path=None, party_status="signed", parties=1):
        self.db.add(models.HrSignRequest(id=rid, title=title, status=status, created_by=SUPER,
                                         completed_at=completed_at, fields=fields or [],
                                         final_pdf_path=f"final/{rid}.pdf" if path is None else path))
        for n in range(parties):
            self.db.add(models.HrSignParty(id=f"{rid}-p{n}", request_id=rid, email=ADA, name="Ada T",
                                           status=party_status))
        self.db.commit()

    def test_one_read_for_every_envelope_and_the_same_list(self):
        self.envelope("r1", "Offer Letter", "2026-12-01T10:00:00+00:00")
        self.envelope("r2", "Handbook", "2026-12-03T10:00:00+00:00", party_status="viewed", parties=2)
        self.envelope("r3", "Still Out", status="pending", path="")
        self.envelope("r4", "No File", path="")
        self.envelope("r5", "NDA", "2026-12-02T10:00:00+00:00")
        seen = self.statements()
        r = self.client.get("/myhr/documents")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), [
            {"requestId": "r2", "title": "Handbook", "from": SUPER, "completedAt": "2026-12-03T10:00:00+00:00", "signedByMe": False},
            {"requestId": "r5", "title": "NDA", "from": SUPER, "completedAt": "2026-12-02T10:00:00+00:00", "signedByMe": True},
            {"requestId": "r1", "title": "Offer Letter", "from": SUPER, "completedAt": "2026-12-01T10:00:00+00:00", "signedByMe": True},
        ])
        reads = [s for s in seen if "FROM hr_sign_requests" in s]
        self.assertEqual(len(reads), 1, reads)
        self.assertNotIn("body_snapshot", reads[0])

    def test_many_envelopes_are_read_in_a_few_statements(self):
        for n in range(650):
            self.db.add(models.HrSignRequest(id=f"m{n:03d}", title=f"Doc {n}", status="completed", created_by=SUPER,
                                             completed_at=f"2026-11-{1 + n % 28:02d}T00:00:00+00:00",
                                             final_pdf_path=f"final/m{n}.pdf"))
            self.db.add(models.HrSignParty(id=f"m{n:03d}-p", request_id=f"m{n:03d}", email=ADA, status="signed"))
        self.db.commit()
        seen = self.statements()
        rows = self.client.get("/myhr/documents").json()
        self.assertEqual(len(rows), 650)
        self.assertEqual(len([s for s in seen if "FROM hr_sign_requests" in s]), 3)

    def test_nothing_of_mine_is_an_empty_list(self):
        self.assertEqual(self.client.get("/myhr/documents").json(), [])

    def events(self, rid):
        self.db.expire_all()
        return [(e.type, e.party_id, e.detail) for e in self.db.query(models.HrSignEvent)
                .filter(models.HrSignEvent.request_id == rid).all()]

    def download(self, rid):
        ok = mock.Mock(is_success=True)
        ok.json.return_value = {"signedURL": "/object/sign/hr-docs/x?token=t"}
        with mock.patch.object(myhr.httpx, "post", return_value=ok), \
             mock.patch.object(myhr, "_storage_headers", return_value={}):
            return self.client.get(f"/myhr/documents/{rid}/download")

    def test_opening_a_sealed_form_with_a_sensitive_field_is_a_viewed_final(self):
        self.envelope("w4", "Form W-4", fields=[{"id": "ssn", "type": "text", "sensitive": True, "format": "ssn"}])
        self.envelope("nda", "NDA", fields=[{"id": "name", "type": "text"}])
        self.assertEqual(self.download("w4").status_code, 200)
        self.assertEqual(self.download("nda").status_code, 200)
        w4 = self.events("w4")
        self.assertEqual([t for t, _, _ in w4], ["downloaded", "viewed_final"])
        self.assertEqual(w4[1][1], "w4-p0")
        self.assertIn(ADA, w4[1][2])
        self.assertEqual([t for t, _, _ in self.events("nda")], ["downloaded"])

    def test_somebody_elses_document_writes_nothing(self):
        self.envelope("w4", "Form W-4", fields=[{"id": "ssn", "type": "text", "sensitive": True}])
        self.as_(BEN)
        self.assertEqual(self.download("w4").status_code, 403)
        self.assertEqual(self.events("w4"), [])


class EgnyteFile(Base):
    def get(self, path="/Shared/HR/Ada T/offer.pdf", read=None, inline=False):
        import employee_handbook
        with mock.patch.object(svc, "configured", return_value=True), \
             mock.patch.object(employee_handbook, "may_read", return_value=True), \
             mock.patch.object(svc, "read_file", side_effect=read or (lambda p: b"%PDF-1.7 file")):
            return self.client.get("/myhr/egnyte-documents/file", params={"path": path, "inline": inline})

    def refusal(self, exc):
        def read(path):
            raise exc
        r = self.get(read=read)
        return r.status_code, r.json()["detail"]

    def test_egnytes_own_answer_reaches_the_person_in_plain_words(self):
        self.assertEqual(self.refusal(svc.EgnyteError("Could not fetch file from Egnyte: {raw}", 404)),
                         (404, "That file is no longer in Egnyte - reload to see what is there now."))
        self.assertEqual(self.refusal(svc.EgnyteError("slow down", 429)),
                         (429, "Egnyte is busy just now - try again in a minute."))
        self.assertEqual(self.refusal(svc.EgnyteError("no", 403))[0], 403)
        code, words = self.refusal(svc.EgnyteError("upstream body", 502))
        self.assertEqual(code, 424)             # a 502's words never reach the screen
        self.assertNotIn("upstream body", words)

    def test_egnyte_turning_our_key_away_is_never_a_401(self):
        code, words = self.refusal(svc.EgnyteError("Could not fetch file from Egnyte: invalid token", 401))
        self.assertEqual(code, 424)
        self.assertNotIn("token", words.lower())

    def test_a_slow_or_unreachable_egnyte_says_so(self):
        self.assertEqual(self.refusal(httpx.ReadTimeout("slow"))[0], 504)
        self.assertEqual(self.refusal(httpx.ConnectError("down"))[0], 424)

    def test_a_file_name_outside_latin_1_downloads(self):
        r = self.get("/Shared/HR/Ada T/Offer \u2013 \u201cFinal\u201d Se\u00f1or.pdf")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.content, b"%PDF-1.7 file")
        cd = r.headers["content-disposition"]
        self.assertTrue(cd.startswith('attachment; filename="Offer  Final Seor.pdf"; filename*=UTF-8\'\''), cd)
        self.assertTrue(cd.endswith("Offer%20%E2%80%93%20%E2%80%9CFinal%E2%80%9D%20Se%C3%B1or.pdf"), cd)
        r = self.get("/Shared/HR/Ada T/\u0434\u043e\u043a\u0443\u043c\u0435\u043d\u0442.pdf", inline=True)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.headers["content-disposition"].startswith('inline; filename="download.pdf"; filename*='))
        self.assertEqual(r.headers["content-type"], "application/pdf")

    def test_a_plain_name_reads_as_it_did(self):
        r = self.get()
        self.assertTrue(r.headers["content-disposition"].startswith('attachment; filename="offer.pdf"'))
        self.assertEqual(r.headers["x-content-type-options"], "nosniff")


class ActingAsSomeone(Base):
    """SUPER acting as Ada. `me` is Ada herself, `acting` the same request
    sent by SUPER while acting as her."""

    def setUp(self):
        super().setUp()
        d = self.db
        ada = d.get(models.NexusEmployee, "e-ada")
        ada.personal_email = "ada.home@example.com"
        ada.phone = "(760) 555-0100"
        ada.time_zone, ada.work_start, ada.work_end = "America/Los_Angeles", "08:00", "17:00"
        ada.personal = {"dob": "1990-01-01", "gender": "F", "currentAddress": {"line1": "1 Home St"},
                        "permanentAddress": {"line1": "2 Old Rd"}, "nationalId": "enc:x", "nationalIdLast": "6789",
                        "emergency": {"name": "Al T", "relationship": "Brother", "phone": "555-0199"}}
        ada.other_phones = [{"kind": "Work Mobile", "number": "+1 (555) 010-0142", "hrOnly": False},
                            {"kind": "Home", "number": "+1 (555) 010-0143", "hrOnly": True}]
        d.add(models.HrDocument(id="stub1", employee_id="e-ada", kind="paystub", file_name="Dec.pdf",
                                storage_path="e-ada/dec.pdf", created_at="2026-12-15T00:00:00+00:00"))
        d.add(models.HrSignRequest(id="r1", title="Offer Letter", status="completed", created_by=SUPER,
                                   completed_at="2026-12-01T10:00:00+00:00", final_pdf_path="final/r1.pdf"))
        d.add(models.HrSignParty(id="r1-p", request_id="r1", email=ADA, name="Ada T", status="signed"))
        d.commit()
        self.as_(SUPER)
        r = self.client.post("/act-as/start", json={"target_email": ADA})
        self.assertEqual(r.status_code, 200, r.text)
        self.sid = {"X-Act-As-Session": r.json()["session_id"]}

    def both(self, method, path, **kw):
        """(Ada's own answer, the answer while SUPER acts as her)."""
        import employee_handbook
        ok = mock.Mock(is_success=True)
        ok.json.return_value = {"signedURL": "/object/sign/hr-docs/x?token=t"}
        with mock.patch.object(myhr.httpx, "post", return_value=ok), \
             mock.patch.object(myhr, "_storage_headers", return_value={}), \
             mock.patch.object(svc, "configured", return_value=True), \
             mock.patch.object(svc, "read_file", return_value=b"%PDF-1.7 file"), \
             mock.patch.object(employee_handbook, "may_read", side_effect=lambda db, emp, path: "/Handbook/" in path), \
             mock.patch("egnyte_wiring.resolve_person_folder", return_value={"folder": "/Shared/HR/Ada T"}), \
             mock.patch("egnyte_wiring.list_person_document_groups", return_value={"rootFiles": [], "folders": []}), \
             mock.patch("egnyte_docs_cache.get", return_value=None), mock.patch("egnyte_docs_cache.put"):
            self.as_(ADA)
            mine = self.client.request(method, path, **kw)
            self.as_(SUPER)
            acting = self.client.request(method, path, headers=self.sid, **kw)
        return mine, acting

    def test_pay_their_documents_and_their_profile_are_not_opened_through_act_as(self):
        import cache
        cache.myhr_egnyte_docs.invalidate()
        refused = (
            ("GET", "/myhr/paystubs", {}, "Pay"),
            ("GET", "/myhr/paystubs/stub1/download", {}, "Pay"),
            ("GET", "/myhr/documents", {}, "My Documents"),
            ("GET", "/myhr/documents/r1/download", {}, "My Documents"),
            ("GET", "/myhr/egnyte-documents", {}, "My Documents"),
            ("GET", "/myhr/egnyte-documents/file", {"params": {"path": "/Shared/HR/Ada T/offer.pdf"}}, "My Documents"),
            ("PUT", "/myhr/profile", {"json": {"work_start": "09:00", "work_end": "18:00"}}, "Changing their profile"),
            ("GET", "/myhr/requests", {}, "Ask HR"),
            ("POST", "/myhr/requests/attachment", {"files": {"file": ("note.txt", b"hello", "text/plain")}}, "Ask HR"),
        )
        for method, path, kw, what in refused:
            mine, acting = self.both(method, path, **kw)
            self.assertEqual(mine.status_code, 200, f"{method} {path}: {mine.text}")
            self.assertEqual((acting.status_code, acting.json()["detail"]),
                             (403, f"{what} is not available while acting as someone."), f"{method} {path}")
        self.db.expire_all()
        ada = self.db.get(models.NexusEmployee, "e-ada")
        self.assertEqual((ada.work_start, ada.work_end), ("09:00", "18:00"))        # Ada's own save, once
        self.assertEqual([e.type for e in self.db.query(models.HrSignEvent).all()], ["downloaded"])   # hers alone

    def test_nothing_is_asked_of_hr_in_their_name(self):
        import hr_tickets
        filed = []

        def file_ask_hr(db, user, kind, message, background_tasks, **kw):
            filed.append((user["email"], bool(user.get("acting_as")), message))
            raise RuntimeError("stop here")       # the filing itself is test_ask_hr_tickets.py's
        self.as_(SUPER)
        with mock.patch.object(hr_tickets, "file_ask_hr", file_ask_hr):
            acting = self.client.post("/myhr/requests", json={"type": "question", "message": "My pay looks wrong"},
                                      headers=self.sid)
            self.assertEqual((acting.status_code, acting.json()["detail"]),
                             (403, "Ask HR is not available while acting as someone."))
            self.assertEqual(filed, [])
            self.as_(ADA)
            with self.assertRaises(RuntimeError):                                # her own request reaches the filing
                self.client.post("/myhr/requests", json={"type": "question", "message": "My pay looks wrong"})
        self.assertEqual(filed, [(ADA, False, "My pay looks wrong")])

    def test_their_profile_is_read_without_the_private_block(self):
        mine, acting = self.both("GET", "/myhr/profile")
        me, seen = mine.json(), acting.json()
        self.assertEqual(set(seen), set(me))                                     # every key the screens read
        self.assertEqual(me["personalEmail"], "ada.home@example.com")
        self.assertEqual(me["personal"]["emergency"]["name"], "Al T")
        self.assertEqual(len(me["otherPhones"]), 2)
        self.assertEqual((seen["personalEmail"], seen["personal"]), ("", {}))
        self.assertEqual(seen["otherPhones"], [{"kind": "Work Mobile", "number": "+1 (555) 010-0142"}])
        for kept in ("firstName", "lastName", "workEmail", "jobTitle", "department", "phone", "photoUrl", "startDate",
                     "timeZone", "workStart", "workEnd", "detectedTimeZone", "handbookUrl", "handbookFolder"):
            self.assertEqual(seen[kept], me[kept], kept)
        self.assertEqual((seen["timeZone"], seen["workStart"]), ("America/Los_Angeles", "08:00"))
        for private in ("1990-01-01", "Home St", "Old Rd", "Al T", "6789", "ada.home", "0143"):
            self.assertNotIn(private, acting.text, private)

    def test_a_photo_change_answers_with_the_same_blanks(self):
        with mock.patch("avatar_files.forget"):
            _, acting = self.both("DELETE", "/myhr/profile/photo")
        self.assertEqual(acting.status_code, 200, acting.text)
        self.assertEqual((acting.json()["personal"], acting.json()["personalEmail"]), ({}, ""))

    def test_the_employee_handbook_stays_readable(self):
        mine, acting = self.both("GET", "/myhr/egnyte-documents/file", params={"path": "/Shared/Handbook/2026.pdf"})
        self.assertEqual((mine.status_code, acting.status_code), (200, 200), acting.text)
        self.assertEqual(acting.content, b"%PDF-1.7 file")
        _, acting = self.both("GET", "/myhr/handbook")
        self.assertEqual(acting.status_code, 200, acting.text)

    def test_their_paperwork_notice_shows_but_the_signing_link_is_not_handed_over(self):
        import hr_packet_docs
        import hr_paperwork
        self.db.add(models.HrLifeEvent(id="ev1", kind="hire", status="sent", employee_id="e-ada", subject_email=ADA))
        self.db.commit()
        with mock.patch.object(hr_paperwork, "state", return_value={"status": "sent", "eventId": "ev1", "onThem": True}), \
             mock.patch.object(hr_packet_docs, "subject_sign_link", return_value="https://nexus.example/sign/tok"):
            mine, acting = self.both("GET", "/myhr/paperwork")
        self.assertEqual(mine.json(), {"pending": True, "status": "sent", "onMe": True, "link": "https://nexus.example/sign/tok"})
        self.assertEqual(acting.json(), {"pending": True, "status": "sent", "onMe": True, "link": ""})

    def test_what_is_not_pay_or_a_private_paper_still_works(self):
        for path in ("/myhr/assets", "/myhr/signature", "/myhr/directory", f"/myhr/person?q={BEN}"):
            _, acting = self.both("GET", path)
            self.assertEqual(acting.status_code, 200, f"{path}: {acting.text}")


if __name__ == "__main__":
    unittest.main()
