"""The Employee Handbook in the Knowledge Base (kb_handbook.py, 12/31/2026).
Its own rules: who reads, edits, approves and signs it, the two ways to save
it, and the one bell and email per person. Made-up wording only.

ONE FILE PER PROCESS:  python -m pytest test_kb_handbook.py -q"""
import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import approvals_inbox  # noqa: E402
import auth  # noqa: E402
import bell_reconcile  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import employee_handbook  # noqa: E402
import graph_mail  # noqa: E402
import kb_access  # noqa: E402
import kb_blocks  # noqa: E402
import kb_core  # noqa: E402
import kb_daily  # noqa: E402
import kb_handbook as hb  # noqa: E402
import kb_migrate  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import kb_training  # noqa: E402

CO = "ent-hb"
SUPER, SUPER2 = "sue.hb@greensglobal.com", "sam.hb@greensglobal.com"
HR = "hana.hb@greensglobal.com"            # an HR editor, not in California
MGR = "mo.hb@greensglobal.com"             # a manager in Texas
CAL, CAL2 = "ann.hb@greensglobal.com", "ben.hb@greensglobal.com"
CONTRACTOR = "con.hb@greensglobal.com"
P = f"/kb/pages/{hb.PAGE_ID}"


def words(text="Rest breaks are ten minutes."):
    return {"type": "doc", "content": [kb_blocks.heading("Hours", 1), kb_blocks.heading("Rest Breaks", 2), kb_blocks.paragraph(text)]}


class Handbook(unittest.TestCase):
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
        kb_core._zones.clear()
        db = self.db = database.SessionLocal()
        for m in (models.KbCollection, models.KbSignature, models.KbEvent, models.KbPageVersion, models.KbRevision, models.KbReminderLog, models.KbDocument,
                  models.NexusEmployee, models.NexusRole, models.HrEntity, models.NexusNotification):
            db.query(m).delete()
        db.add(models.HrEntity(id=CO, name="Handbook Co", country="US"))
        for email, first, role, state, kind in (
                (SUPER, "Sue", "owner", "CA", "full_time"), (SUPER2, "Sam", "owner", "TX", "full_time"), (HR, "Hana", "employee", "TX", "full_time"),
                (MGR, "Mo", "manager", "TX", "full_time"), (CAL, "Ann", "employee", "CA", "full_time"), (CAL2, "Ben", "employee", "CA", "part_time"),
                (CONTRACTOR, "Con", "employee", "CA", "contractor")):
            db.add(models.NexusEmployee(id=f"hb-{first}", work_email=email, first_name=first, last_name="Test", company=CO, country="US",
                                        state=state, employment_type=kind, identity_type="internal", status="active"))
            db.add(models.NexusRole(email=email, role=role))
        db.commit()
        self.mail = []
        for p in (mock.patch.object(graph_mail, "send_mail", side_effect=lambda **k: self.mail.append(k) or {}),
                  mock.patch.object(graph_mail, "DEFAULT_FROM_EMAIL", "nexus@example.com"),
                  mock.patch("routers.hr_handbook._can_edit", side_effect=lambda _db, u: u["email"].lower() == HR)):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev

    # ── helpers ──────────────────────────────────────────────────────────────
    def call(self, who, method, path, want=200, **body):
        os.environ["NEXUS_DEV_EMAIL"] = who
        auth.invalidate_role_cache()
        cache.module_grants.invalidate()
        r = self.client.request(method, path, **({"json": body} if method != "GET" else {}))
        self.assertEqual(r.status_code, want, r.text)
        return r.json() if "json" in r.headers.get("content-type", "") else r.text

    def load(self):
        self.call(HR, "POST", "/kb/handbook", 201, title="Employee Handbook", blocks=words())

    def send(self, kind, text, who=HR):
        rev = self.call(who, "POST", f"{P}/revisions", 201)
        self.call(who, "PATCH", f"/kb/revisions/{rev['id']}", blocks=words(text))
        return self.call(who, "POST", f"/kb/revisions/{rev['id']}/submit", change_kind=kind, change_note="New break times")["id"]

    def live(self, kind="major", text="Rest breaks are ten minutes."):
        rid = self.send(kind, text)
        return self.call(SUPER, "POST", f"/kb/revisions/{rid}/review", decision="approve")

    def bells(self, title, open_only=True):
        self.db.expire_all()
        rows = self.db.query(models.NexusNotification).filter(models.NexusNotification.title == title).all()
        return sorted(r.recipient for r in rows if not (open_only and r.actioned))

    # ── who ──────────────────────────────────────────────────────────────────
    def test_only_hr_loads_it_and_nobody_reads_the_draft(self):
        for who in (CAL, MGR, CONTRACTOR):
            self.call(who, "POST", "/kb/handbook", 403, blocks=words())
        self.load()
        for who in (CAL, MGR, CONTRACTOR):
            self.call(who, "GET", P, 404)
            out = self.call(who, "GET", "/kb/handbook")
            self.assertEqual((out["exists"], out["available"]), (False, False))
        self.assertTrue(self.call(HR, "GET", "/kb/handbook")["exists"])
        self.call(HR, "GET", P)

    def test_a_california_employee_with_a_guest_login_reads_it(self):
        def guest(key, **kw):
            email = f"{key}@outside.example.com"
            self.db.add(models.NexusEmployee(**{"id": f"hb-{key}", "work_email": email, "first_name": key, "last_name": "Test", "company": CO,
                                                "country": "US", "state": "CA", "employment_type": "full_time", "identity_type": "guest",
                                                "status": "active", **kw}))
            self.db.commit()
            return email
        yes = guest("gina")
        no = [guest("carl", employment_type="contractor"), guest("tess", state="TX"), guest("nora", state=""), guest("eve", identity_type="external"),
              guest("lee", status="offboarded")]
        self.load()
        self.live()
        self.assertIn(yes, hb.signers(self.db))
        self.assertFalse(hb.signers(self.db) & set(no))
        auth.invalidate_external_cache()
        self.addCleanup(auth.invalidate_external_cache)
        with mock.patch.object(auth, "_grants_for", return_value={"myhr": 2, "sop": 1}):
            self.assertTrue(self.call(yes, "GET", "/kb/handbook")["available"])
            self.call(yes, "GET", P)
            for who in no[:4]:
                self.assertFalse(self.call(who, "GET", "/kb/handbook")["available"], who)
                self.call(who, "GET", P, 404)
        # the leave rule that reads the handbook's old test is not widened
        self.assertFalse(employee_handbook.applies(self.db, self.db.get(models.NexusEmployee, "hb-gina")))

    def test_california_employees_read_it_and_a_manager_elsewhere_does_not(self):
        self.load()
        self.live()
        for who in (CAL, CAL2, HR, SUPER, SUPER2):
            self.call(who, "GET", P)
        for who in (MGR, CONTRACTOR):
            self.call(who, "GET", P, 404)
            self.call(who, "GET", f"/kb/print/{hb.PAGE_ID}", 404)
            self.assertNotIn(hb.PAGE_ID, [p["id"] for p in self.call(who, "GET", "/kb/pages")])
            self.assertNotIn(hb.PAGE_ID, str(self.call(who, "GET", "/kb/search?q=rest+breaks")))
        self.assertIn(hb.PAGE_ID, str(self.call(CAL, "GET", "/kb/search?q=rest+breaks")))
        self.assertEqual(hb.signers(self.db), {CAL, CAL2, SUPER})
        self.assertEqual({e for e in (SUPER, SUPER2, HR, MGR, CAL, CAL2, CONTRACTOR) if hb.must_sign(self.db, e)}, hb.signers(self.db))

    def test_a_manager_cannot_change_it_by_any_route(self):
        self.load()
        self.live()
        for path in ("archive", "publish", "submit", "revisions", "nudge"):
            self.call(MGR, "POST", f"{P}/{path}", 404)
        self.call(MGR, "PATCH", P, 404, title="Mine")
        for path in ("archive", "publish", "submit", "restore"):   # its editors have one way too
            self.call(SUPER, "POST", f"{P}/{path}", 409)
        self.call(SUPER, "PATCH", P, 409, audience={"everyone": True})

    # ── the two saves ────────────────────────────────────────────────────────
    def test_save_changes_the_words_and_asks_nobody(self):
        self.load()
        out = self.live("minor")
        self.assertEqual(out["page"]["version"], "1.0")
        self.assertFalse(self.call(CAL, "GET", P)["signoff"]["required"])
        self.call(CAL, "POST", f"{P}/sign", 409, typed_name="Ann Test", version="1.0")
        self.assertEqual((self.mail, self.bells("Please Sign the Employee Handbook")), ([], []))

    def test_save_and_get_acknowledged_asks_each_california_employee_once(self):
        self.load()
        rid = self.send("major", "New words.")
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), [])   # nothing goes out before approval
        self.assertEqual(self.bells("A Revision Is Waiting for Your Review"), sorted([SUPER, SUPER2]))
        self.call(SUPER, "POST", f"/kb/revisions/{rid}/review", decision="approve")
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), sorted([CAL, CAL2, SUPER]))   # the approver signs too
        self.assertEqual(sorted(m["to"][0] for m in self.mail), sorted([CAL, CAL2, SUPER]))
        self.assertIn(f"/sop/page:{hb.PAGE_ID}", self.mail[0]["html"])
        row = self.db.query(models.NexusNotification).filter(models.NexusNotification.recipient == CAL).one()
        self.assertEqual(row.priority, 1)   # the yellow bar
        self.assertEqual(self.bells("A Revision Is Waiting for Your Review"), [])
        hb.ask(self.db)   # the daily pass
        self.assertEqual(len(self.mail), 3)

    def test_a_failed_email_and_a_new_hire_are_caught_the_next_day(self):
        self.load()
        with mock.patch.object(graph_mail, "send_mail", side_effect=graph_mail.GraphMailError("down")):
            self.live()
        self.assertEqual(self.mail, [])
        self.db.add(models.NexusEmployee(id="hb-new", work_email="new.hb@greensglobal.com", first_name="New", last_name="Test", company=CO,
                                         country="US", state="CA", employment_type="full_time", identity_type="internal", status="active"))
        self.db.commit()
        hb.ask(self.db)
        self.assertEqual(len(self.mail), 4)
        self.assertEqual(len(self.bells("Please Sign the Employee Handbook")), 4)   # no second bell for the first three

    def test_a_small_save_keeps_signatures_and_a_new_ask_replaces_them(self):
        self.load()
        self.live()
        self.call(CAL, "POST", f"{P}/sign", typed_name="Ann Test", version="1.0")
        due = self.call(CAL2, "GET", P)["signoff"]["due"]
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), sorted([CAL2, SUPER]))
        self.live("minor", "A typo fixed.")
        self.assertTrue(self.call(CAL, "GET", P)["signoff"]["signed"])
        self.assertEqual(self.call(CAL2, "GET", P)["signoff"]["due"], due)
        self.assertEqual(len(self.mail), 3)
        self.live("major", "A new rule.")
        self.assertFalse(self.call(CAL, "GET", P)["signoff"]["signed"])
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), sorted([CAL, CAL2, SUPER]))   # one open bell each
        self.assertEqual(len(self.mail), 6)

    # ── approval ─────────────────────────────────────────────────────────────
    def test_only_a_super_administrator_approves(self):
        self.load()
        rid = self.send("major", "New words.")
        self.call(HR, "POST", f"/kb/revisions/{rid}/review", 403, decision="approve")
        self.call(MGR, "GET", f"/kb/revisions/{rid}", 404)
        self.call(SUPER2, "POST", f"/kb/revisions/{rid}/review", decision="request_changes", note="Reword it")

    def test_a_super_administrator_approves_their_own_change(self):
        self.load()
        rid = self.send("major", "Sue's words.", who=SUPER)
        self.assertEqual(self.bells("A Revision Is Waiting for Your Review"), [SUPER2])   # Sue is on the review screen already
        self.assertTrue(self.call(SUPER, "GET", f"/kb/revisions/{rid}")["can_review"])
        self.assertEqual([self.call(who, "GET", "/kb/handbook").get("revision_id") for who in (SUPER, HR)], [rid, ""])
        acting = {"email": SUPER2, "role": "owner", "level": 5, "acting_as": True, "real_email": SUPER, "real_level": 5}
        with mock.patch.dict(main.app.dependency_overrides, {auth.get_current_user: lambda: acting}):
            self.assertEqual(self.client.post(f"/kb/revisions/{rid}/review", json={"decision": "approve"}).status_code, 403)   # never in another's name
        self.call(SUPER, "POST", f"/kb/revisions/{rid}/review", decision="approve")
        self.assertIn("Sue's words.", str(self.call(CAL, "GET", P)["blocks"]))
        self.assertEqual(self.bells("A Revision Is Waiting for Your Review"), [])
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), sorted([CAL, CAL2, SUPER]))

    def test_it_sits_in_the_hr_collection_and_on_the_library_home(self):
        self.load()   # HR has no collection yet
        self.db.add(models.KbCollection(id="col-hr", name="People (HR)", department="People (HR)", active=True))
        self.db.commit()
        self.assertTrue(self.call(HR, "GET", "/kb/home")["handbook"]["exists"])
        self.assertEqual({k: v for k, v in self.call(CAL, "GET", "/kb/home")["handbook"].items() if k in ("exists", "available", "can_edit")},
                         {"exists": False, "available": False, "can_edit": False})
        self.live()
        self.assertEqual([p["id"] for p in self.call(CAL, "GET", "/kb/collections/col-hr")["pages"]], [hb.PAGE_ID])
        self.assertTrue(self.call(CAL, "GET", "/kb/home")["handbook"]["available"])
        other = self.call(MGR, "GET", "/kb/home")   # a manager in Texas
        self.assertFalse(other["handbook"]["available"] or other["handbook"]["exists"])
        self.assertEqual(self.call(MGR, "GET", "/kb/collections/col-hr")["pages"], [])

    def test_nothing_around_the_page_gives_it_away(self):
        self.load()
        self.live(text="Secret wording.")
        # Act As a California employee opens nothing the real person may not read
        acting = {"email": CAL, "role": "employee", "level": 1, "acting_as": True, "real_email": MGR, "real_level": 3}
        with mock.patch.dict(main.app.dependency_overrides, {auth.get_current_user: lambda: acting}):
            self.assertEqual(self.client.get(P).status_code, 404)
        # a reader's report goes to who keeps the handbook, not to every manager
        self.call(CAL, "POST", f"{P}/flag", 201, text="Secret wording is out of date")
        self.assertEqual(self.bells("A Reader Reported a Problem"), [HR])
        self.assertEqual({k for k, v in kb_daily.owner_asks(self.db).items() if "Employee Handbook" in " ".join(v)}, {HR})
        # the change log says it changed, never what it says
        rows = self.db.query(models.AuditChange).filter(models.AuditChange.table_name.like("kb_%")).all()
        self.assertTrue(rows)
        self.assertEqual({r.table_name for r in rows if "Secret wording" in r.changes} - {"kb_flags", "kb_events"}, set())   # those two hold the reader's own report
        # a learning path cannot carry it, and compliance names it to its readers only
        self.assertEqual(kb_training._plan_items_in([{"kind": "policy", "id": hb.PAGE_ID}]), [])
        cols = {who: [c["id"] for c in self.call(who, "GET", "/kb/compliance?scope=company")["columns"]] for who in (MGR, SUPER)}
        self.assertNotIn(hb.PAGE_ID, cols[MGR])
        self.assertIn(hb.PAGE_ID, cols[SUPER])

    def test_the_old_page_migration_never_touches_it(self):
        self.load()
        self.live()
        self.db.query(models.KbDocument).update({"migrated_at": ""})
        self.db.commit()
        self.assertEqual(kb_migrate._docs_plan(self.db, {}, {}, False), [])
        self.assertEqual(kb_migrate._docs_apply(self.db, {}, {}, SUPER), [])

    def test_the_bar_goes_when_someone_no_longer_has_to_sign(self):
        self.load()
        self.live()
        self.assertEqual(self.bells("Please Sign the Employee Handbook"), [CAL, CAL2, SUPER])
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == CAL2).update({"state": "TX"})
        self.db.commit()
        rows = self.db.query(models.NexusNotification).filter(models.NexusNotification.type == hb.SIGN_BELL).all()
        owed = {r.recipient for r in rows if bell_reconcile._kb_sign(self.db, r, {})}
        self.assertEqual(owed, {CAL, SUPER})

    def test_it_waits_in_every_super_administrators_approvals(self):
        self.load()
        self.send("major", "New words.")
        for who, level, n in ((SUPER, 5, 1), (SUPER2, 5, 1), (HR, 1, 0), (MGR, 3, 0)):
            rows = approvals_inbox._kb_reviews(self.db, {"email": who, "level": level, "role": "x"}, {})
            self.assertEqual(len(rows), n, who)

    # ── signing ──────────────────────────────────────────────────────────────
    def test_the_date_is_the_signers_own_day(self):
        self.load()
        self.live()
        # 02:30 UTC on 01/05 is still 01/04 in California and already 01/05 in India
        at = datetime(2027, 1, 5, 2, 30, tzinfo=timezone.utc)
        with mock.patch.object(kb_core, "datetime", wraps=datetime) as clock:
            clock.now.side_effect = lambda tz=None: at.astimezone(tz) if tz else at
            one = self.call(CAL, "POST", f"{P}/sign", typed_name="Ann Test", version="1.0", time_zone="America/Los_Angeles")
            two = self.call(CAL2, "POST", f"{P}/sign", typed_name="Ben Test", version="1.0", time_zone="Asia/Kolkata")
        self.assertEqual((one["signed_on"], two["signed_on"]), ("2027-01-04", "2027-01-05"))
        rows = {s["email"]: s for s in self.call(HR, "GET", f"{P}/signatures")["signed"]}
        self.assertEqual((rows[CAL]["signed_on"], rows[CAL]["time_zone"]), ("2027-01-04", "America/Los_Angeles"))
        sig = self.db.query(models.KbSignature).filter(models.KbSignature.user_email == CAL).one()
        self.assertIn("ten minutes", sig.content_text)

    def test_a_bad_zone_falls_back_and_an_old_signature_still_has_a_day(self):
        self.load()
        self.live()
        out = self.call(CAL, "POST", f"{P}/sign", typed_name="Ann Test", version="1.0", time_zone="../../etc/passwd")
        self.assertRegex(out["signed_on"], r"^\d{4}-\d\d-\d\d$")
        old = models.KbSignature(id="old", signed_at="2026-06-01T03:00:00+00:00")
        self.assertEqual(kb_core.signed_day(self.db, old, CAL), "2026-05-31")

    def test_who_may_sign_and_what(self):
        self.load()
        self.live()
        self.call(HR, "POST", f"{P}/sign", 403, typed_name="Hana Test")
        self.call(CAL, "POST", f"{P}/sign", 422, typed_name="Someone Else", version="1.0")
        self.call(CAL, "POST", f"{P}/sign", 422, typed_name="Ann Test")   # which version was read is not optional
        self.call(CAL, "POST", f"{P}/sign", 409, typed_name="Ann Test", version="0.9")
        self.call(CAL, "GET", f"{P}/signatures", 403)
        with mock.patch.dict(main.app.dependency_overrides, {auth.get_current_user: lambda: {
                "email": CAL, "role": "employee", "level": 1, "acting_as": True, "real_email": SUPER}}):
            self.assertEqual(self.client.post(f"{P}/sign", json={"typed_name": "Ann Test"}).status_code, 403)
        out = self.call(HR, "GET", f"{P}/signatures")
        self.assertEqual((out["audience_count"], out["signed_count"], out["audience_text"]), (3, 0, "California employees"))

    def test_only_hr_principals_and_super_administrators_print_it(self):
        self.load()
        self.live()
        path = f"/kb/print/{hb.PAGE_ID}"
        self.call(CAL, "GET", path, 403)
        self.assertFalse(self.call(CAL, "GET", P)["can_print"])
        self.call(HR, "GET", path, 403)                      # may edit by an Administrator's tier, holds no People grant
        with mock.patch("auth._module_level", side_effect=lambda e, m, _db: 2 if (e, m) == (HR, "hr") else 0):
            self.call(HR, "GET", path)
            self.call(CAL, "GET", path, 403)
        self.call(SUPER2, "GET", path)
        ann = self.db.get(models.NexusEmployee, "hb-Ann")
        ann.job_title = "Principal"
        self.db.commit()
        self.assertTrue(self.call(CAL, "GET", P)["can_print"])
        self.call(CAL, "GET", path)
        with mock.patch.dict(main.app.dependency_overrides, {auth.get_current_user: lambda: {
                "email": SUPER, "role": "owner", "level": 5, "acting_as": True, "real_email": CAL2, "real_level": 1}}):
            self.assertEqual(self.client.get(path).status_code, 403)

    # ── history ──────────────────────────────────────────────────────────────
    def test_every_version_is_kept_with_what_it_changed_and_why(self):
        self.load()
        self.live()
        self.live("minor", "Rest breaks are fifteen minutes.")
        rev = self.call(HR, "POST", f"{P}/revisions", 201)
        self.call(HR, "PATCH", f"/kb/revisions/{rev['id']}", blocks=words("Rest breaks are twenty minutes."))
        self.call(HR, "POST", f"/kb/revisions/{rev['id']}/submit", 422, change_kind="minor")   # it has to say what changed
        self.call(HR, "POST", f"/kb/revisions/{rev['id']}/submit", change_kind="minor", change_note="Longer")
        self.assertEqual(self.call(SUPER, "GET", f"/kb/revisions/{rev['id']}")["changes"][0]["policy"], "Rest Breaks")
        new, first = self.call(CAL, "GET", "/kb/handbook/history")   # employees read it too, and never the change still waiting
        self.assertEqual((first["version"], first["first"], first["changes"]), ("1.0", True, []))
        self.assertEqual((new["version"], new["change_note"], new["author_name"], new["approved_by_name"]), ("1.1", "New break times", "Hana Test", "Sue Test"))
        self.assertEqual(new["changes"], [{"section": "Hours", "policy": "Rest Breaks", "kind": "changed", "was": "", "text": [
            [["", "Rest breaks are "], ["-", "ten "], ["+", "fifteen "], ["", "minutes."]]]}])
        self.call(MGR, "GET", "/kb/handbook/history", 404)

    # ── content ──────────────────────────────────────────────────────────────
    def test_a_long_handbook_is_kept_whole_and_prints_with_its_headings(self):
        long = {"type": "doc", "content": [kb_blocks.heading(f"Policy {i}", 2) if i % 2 else kb_blocks.paragraph("word " * 200) for i in range(400)]
                + [kb_blocks.paragraph("The very last line <b>.")]}
        self.call(HR, "POST", "/kb/handbook", 201, blocks=long)
        self.db.expire_all()
        d = self.db.get(models.KbDocument, hb.PAGE_ID)
        self.assertTrue(d.content_text.rstrip().endswith("The very last line <b>."))
        page = self.call(SUPER, "GET", f"/kb/print/{hb.PAGE_ID}")
        self.assertNotIn("<img", page)                       # no company's logo
        self.assertIn('<div class="sub">California</div>', page)
        self.assertIn("<h3>Policy 1</h3>", page)
        self.assertIn("The very last line &lt;b&gt;.", page)

    def test_the_document_editors_formatting_is_kept_and_nothing_else(self):
        def txt(s, *marks):
            return {"type": "text", "text": s, "marks": list(marks)}
        red = {"type": "textStyle", "attrs": {"color": "#c00000", "fontSize": "14pt", "fontFamily": "Georgia"}}
        bad = {"type": "textStyle", "attrs": {"color": "red;background:url(//x)", "fontSize": "9em", "fontFamily": "a}b", "onclick": "x"}}
        struck = {"type": "deletion", "attrs": {"author": HR}}
        pic = "https://files.example/p.png"
        doc = {"type": "doc", "content": [
            {"type": "heading", "attrs": {"level": 1, "textAlign": "center", "indent": 0}, "content": [txt("Hours")]},
            {"type": "paragraph", "attrs": {"textAlign": None, "indent": 2, "lineHeight": "1.8", "border": "1px solid red;x:y"}, "content": [
                txt("Red", red), txt(" plain", bad), txt(" gone", struck), txt("2", {"type": "superscript"}), {"type": "tab"},
                {"type": "mergeField", "attrs": {"token": "first_name"}}, {"type": "image", "attrs": {"src": pic, "width": 200, "x": 9}},
                {"type": "docTextbox", "content": [{"type": "paragraph", "content": [txt("Boxed")]}]}]},
            {"type": "pageBreak"}, {"type": "callout", "content": [kb_blocks.paragraph("Note this")]},
            {"type": "table", "content": [{"type": "tableRow", "content": [
                {"type": "tableCell", "attrs": {"colspan": 1, "rowspan": 1, "backgroundColor": "#eef"}, "content": [kb_blocks.paragraph("Cell")]}]}]}]}
        self.load()
        rev = self.call(HR, "POST", f"{P}/revisions", 201)
        out = self.call(HR, "PATCH", f"/kb/revisions/{rev['id']}", blocks=doc, rev=rev["updated_at"])["blocks"]["content"]
        self.assertEqual(out[0]["attrs"], {"level": 1, "textAlign": "center"})
        self.assertEqual(out[1]["attrs"], {"lineHeight": "1.8", "indent": 2})
        self.assertEqual([n.get("text") for n in out[1]["content"]], ["Red", " plain", "2", "\t", "{{first_name}}", None, "Boxed"])
        self.assertEqual(out[1]["content"][0]["marks"], [red])
        self.assertNotIn("marks", out[1]["content"][1])
        self.assertEqual(out[1]["content"][5]["attrs"], {"src": pic, "alt": "", "width": 200})
        self.assertEqual(out[2], kb_blocks.paragraph("Note this"))   # the Document Builder has no callout
        self.assertEqual(out[3]["content"][0]["content"][0]["attrs"]["backgroundColor"], "#eef")
        html = kb_blocks.to_html({"type": "doc", "content": out})
        self.assertIn('<span style="color:#c00000;font-family:Georgia;font-size:14pt">Red</span>', html)
        self.assertIn('<p style="line-height:1.8;margin-left:48px">', html)
        # an ordinary page keeps to its own look
        plain = kb_blocks.sanitize(doc)["content"][1]
        self.assertNotIn("attrs", plain)
        self.assertNotIn("textStyle", str(plain))

    def test_words_stay_readable_and_a_picture_in_a_heading_is_shown(self):
        faint = {"type": "textStyle", "attrs": {"color": "transparent", "fontSize": "1pt"}}
        pic = {"type": "image", "attrs": {"src": "https://files.example/p.png", "alt": ""}}
        out = kb_blocks.sanitize({"type": "doc", "content": [
            {"type": "paragraph", "content": [{"type": "text", "text": "Fine print", "marks": [faint]}]},
            {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "Badges"}, pic]},
            {"type": "heading", "attrs": {"level": 1}, "content": [pic]}]}, styled=True)["content"]
        below = {"type": "paragraph", "content": [pic]}
        self.assertEqual(out, [kb_blocks.paragraph("Fine print"), kb_blocks.heading("Badges", 2), below, below])

    def test_hr_adds_a_picture_with_no_knowledge_base_grant(self):
        with mock.patch("kb_media.upload_data_url", return_value="https://files.example/p.png"):
            self.call(HR, "POST", "/kb/media", 201, data="data:image/png;base64,AA==")
            self.call(CAL, "POST", "/kb/media", 403, data="data:image/png;base64,AA==")

    def test_it_loads_again_only_until_it_is_published(self):
        self.load()
        self.load()
        rev = self.call(HR, "POST", f"{P}/revisions", 201)
        self.call(HR, "POST", "/kb/handbook", 409, blocks=words())
        self.call(HR, "POST", f"/kb/revisions/{rev['id']}/discard")
        self.live()
        self.call(HR, "POST", "/kb/handbook", 409, blocks=words())

    def test_an_ordinary_page_keeps_its_rules(self):
        self.db.add(models.KbDocument(id="kb_plain", title="Plain", page_type="how_to", status="draft", owner_email=HR, blocks=kb_blocks.dumps(words())))
        self.db.commit()
        user = {"email": MGR, "level": 3}
        d = self.db.get(models.KbDocument, "kb_plain")
        self.assertTrue(kb_access.can_see_page(d, user, self.db) and kb_access.can_edit_page(d, user, self.db))
        self.call(MGR, "POST", "/kb/pages/kb_plain/revisions", 409)   # a draft is edited directly
        self.call(MGR, "PATCH", "/kb/pages/kb_plain", title="Plain Page")


if __name__ == "__main__":
    unittest.main()
