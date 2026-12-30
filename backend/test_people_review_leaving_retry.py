"""An offboarding finishes, and says what did not happen (People review, 12/29/2026).

  * An offboarding that failed halfway finishes on the retry. The status
    change commits "Left" first; when a step after it threw, the next pass
    found them "Already marked Left" and stopped - their reports kept naming
    the leaver and their open asks were never handed on. Now the steps after
    the status change run again (each only acts on what is still outstanding),
    the leaver steps themselves never run twice, and the record says what the
    first try did.
  * A database error while their open asks are handed on cannot take the
    reports that just moved with it (its own savepoint).
  * Leaver steps that did not happen (`problems` on the status change's
    result) are said on the offboarding and flagged, each one.
  * Who takes their work is a person on the People list who works here.
  * A manager picked for their reports who has left by the last day: the
    reports go to the leaver's own manager, or stay and are flagged.
  * A direct report picked as the new manager goes up to the leaver's manager.

Graph is replaced by recorders - nothing leaves the machine. Binds its own
throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_leaving_retry.py -q
"""
import atexit
import os
import tempfile
import unittest
import uuid
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import exit_statement  # noqa: E402
import hr_checklists  # noqa: E402
import hr_life_events as hle  # noqa: E402
import leaver_asks  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CO = "co-leaving-retry"
HR = "hr.retry" + D
BOSS = "boss.retry" + D
LEAVER = "leaver.retry" + D
NEXT = "next.retry" + D
REPORT = "report.retry" + D
SECOND = "second.retry" + D
FUTURE = (date.today() + timedelta(days=30)).isoformat()
ASK = "Shift Request to Approve"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        os.environ["NEXUS_DEV_EMAIL"] = HR
        db = database.SessionLocal()
        try:
            for m in (models.HrLifeEvent, models.ServerSession, models.NexusGroupMember, models.NexusGroup,
                      models.NexusRole, models.HrEntity, models.HrChecklist, models.HrChecklistItem,
                      models.ExitStatement, models.HrMailboxExport, models.NexusNotification):
                db.query(m).delete(synchronize_session=False)
            db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
            db.add(models.HrEntity(id=CO, name="Retry Co", hr_contact_email=HR))
            db.add(models.NexusRole(email=HR, role="owner"))
            for eid, first, em, extra in (
                    ("e-hr", "Hana", HR, {}), ("e-boss", "Bo", BOSS, {}), ("e-next", "Nia", NEXT, {}),
                    ("e-leaver", "Lee", LEAVER, {"personal_email": "lee@home.example", "manager_email": BOSS,
                                                 "m365_id": "m365-leaver"}),
                    ("e-rep", "Rae", REPORT, {"manager_email": LEAVER}),
                    ("e-two", "Sol", SECOND, {"manager_email": LEAVER})):
                db.add(models.NexusEmployee(id=eid, first_name=first, last_name="Fix", work_email=em, company=CO,
                                            status="active", deleted_at="", **extra))
            # One ask still waiting on the leaver: it goes to their backup.
            db.add(models.NexusNotification(
                id=str(uuid.uuid4()), type="custom_alert", recipient=LEAVER, title=ASK, body="Line one",
                ref_id="shift-req-1", item_name="", requested_by="", action="", actioned=False, read_by="",
                company="", created_at="2026-12-10T10:00:00+00:00", priority=1))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()
        self.calls = []
        self._saved = [(hr, n, getattr(hr, n)) for n in
                       ("_graph_token", "_graph_set_signin", "_graph_revoke_sessions", "_graph_remove_all_licenses",
                        "_graph_find_user", "apply_status_change", "_entra_writes_enabled", "_graph_rename")]
        self._saved += [(hr_checklists, "close_for_leaver", hr_checklists.close_for_leaver),
                        (leaver_asks, "hand_on", leaver_asks.hand_on)]
        # As on production (People review, 12/29/2026): the status change's Microsoft
        # 365 steps run only where this site may write there, and the rename with them.
        hr._entra_writes_enabled = lambda: True
        hr._graph_rename = lambda t, uid, name: None
        hr._graph_token = lambda: "tok"
        hr._graph_find_user = lambda t, em: ""      # never reach Graph from a test
        hr._graph_set_signin = lambda t, uid, en: self.calls.append(("signin", uid, en))
        hr._graph_revoke_sessions = lambda t, uid: self.calls.append(("revoke", uid))
        hr._graph_remove_all_licenses = lambda t, uid: (self.calls.append(("licenses", uid)), "1 released")[1]
        real = hr.apply_status_change
        self.real_status_change = real
        hr.apply_status_change = lambda *a, **k: (self.calls.append(("status",)), real(*a, **k))[1]

    def tearDown(self):
        for obj, name, real in self._saved:
            setattr(obj, name, real)
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    # ── helpers ──
    def _one(self, model, **by):
        db = database.SessionLocal()
        try:
            return db.query(model).filter_by(**by).first()
        finally:
            db.close()

    def _set(self, eid, **vals):
        db = database.SessionLocal()
        db.query(models.NexusEmployee).filter_by(id=eid).update(vals)
        db.commit()
        db.close()

    def _manager(self, eid):
        return self._one(models.NexusEmployee, id=eid).manager_email

    def _event(self):
        return self._one(models.HrLifeEvent, employee_id="e-leaver")

    def _asks_for(self, who):
        db = database.SessionLocal()
        try:
            return [n.title for n in db.query(models.NexusNotification)
                    .filter(models.NexusNotification.recipient == who,
                            models.NexusNotification.actioned == False).all()]   # noqa: E712
        finally:
            db.close()

    def _offboard(self, last_day, **off):
        inputs = {"last_day": last_day, "exit_type": "resignation", "reason": "Moving away", "send_package": False,
                  "start_checklist": True, "offboarding": {"mailboxAction": "remove", "reportsTo": NEXT, **off}}
        return self.client.post("/hr/employees/e-leaver/offboard", json={"inputs": inputs})

    def _make_due(self, day=""):
        day = day or (date.fromisoformat(hle._today()) - timedelta(days=1)).isoformat()   # their last day was yesterday
        db = database.SessionLocal()
        db.query(models.HrLifeEvent).filter_by(apply_status="scheduled").update({"effective_date": day})
        db.commit()
        db.close()

    def _codes(self):
        return [f["code"] for f in (self._event().flags or [])]


class AHalfDoneOffboardingFinishes(Base):
    def _fail_once(self):
        real, state = hr_checklists.close_for_leaver, {"n": 0}

        def boom(*a, **k):
            state["n"] += 1
            if state["n"] == 1:
                raise RuntimeError("lock timeout")
            return real(*a, **k)
        hr_checklists.close_for_leaver = boom

    def test_the_second_pass_moves_the_reports_and_hands_on_the_asks(self):
        self._fail_once()
        r = self._offboard(hle._today())
        self.assertEqual(r.status_code, 502, r.text)             # said clearly, as before
        # The first try: Left is committed, everything after it is not.
        self.assertEqual(self._one(models.NexusEmployee, id="e-leaver").status, "offboarded")
        self.assertEqual(self._manager("e-rep"), LEAVER)
        self.assertEqual(self._asks_for(BOSS), [])
        ev = self._event()
        self.assertEqual(ev.apply_status, "scheduled")
        self.assertIn("left_result", ev.inputs)                  # what the status change did is kept
        steps_run = list(self.calls)
        self.assertEqual(steps_run.count(("status",)), 1)

        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertEqual((self._manager("e-rep"), self._manager("e-two")), (NEXT, NEXT))
        self.assertEqual(self._asks_for(BOSS), [ASK])            # their backup: the leaver's supervisor
        self.assertEqual(self._asks_for(LEAVER), [])
        ev = self._event()
        self.assertEqual(ev.apply_status, "applied")
        self.assertTrue(ev.apply_note.startswith("Finished the steps a first try left"), ev.apply_note)
        self.assertIn("2 direct report(s) moved to", ev.apply_note)
        self.assertIn("1 open ask(s) sent to their backup", ev.apply_note)
        self.assertNotIn("left_result", ev.inputs)
        self.assertEqual(self.calls, steps_run)                  # no leaver step ran a second time
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.HrChecklist).filter_by(employee_id="e-leaver",
                                                                    kind="offboarding").count(), 1)
            hist = [h for row in db.query(models.ExitStatement).filter_by(employee_id="e-leaver")
                    for h in row.history]
        finally:
            db.close()
        left = [h["note"] for h in hist if h["action"] == "left"]
        self.assertEqual(len(left), 1)
        self.assertTrue(left[0].startswith("Finished the steps a first try left"))
        # A third pass finds nothing to do.
        self.assertEqual(hle.apply_due_separations(), 0)

    def test_the_retry_still_says_what_the_first_try_found_in_microsoft_365(self):
        def refuse(t, uid, en):
            raise RuntimeError("Graph said no")
        hr._graph_set_signin = refuse
        self._fail_once()
        self.assertEqual(self._offboard(hle._today()).status_code, 502)
        self.assertEqual(self._codes(), [])                      # the first try's flag was rolled back with it
        self.assertEqual(hle.apply_due_separations(), 1)
        ev = self._event()
        self.assertIn("M365: Graph said no", ev.apply_note)
        self.assertIn("m365_issue", self._codes())

    def test_a_first_try_that_never_reported_is_not_vouched_for(self):
        real = self.real_status_change

        def dies_after_the_commit(*a, **k):
            real(*a, **k)
            raise RuntimeError("worker restarted")
        hr.apply_status_change = dies_after_the_commit
        self.assertEqual(self._offboard(hle._today()).status_code, 502)
        self.assertEqual(self._one(models.NexusEmployee, id="e-leaver").status, "offboarded")
        self.assertNotIn("left_result", self._event().inputs)
        self.assertEqual(hle.apply_due_separations(), 1)
        ev = self._event()
        self.assertEqual(self._manager("e-rep"), NEXT)
        self.assertIn("Microsoft 365 was not confirmed on the first try", ev.apply_note)
        self.assertIn("leaver_step:m365", self._codes())

    def test_an_offboarding_already_applied_runs_nothing_again(self):
        self.assertEqual(self._offboard(hle._today()).status_code, 200)
        self._set("e-rep", manager_email=LEAVER)                 # as if someone pointed them back
        db = database.SessionLocal()
        try:
            ev = db.query(models.HrLifeEvent).filter_by(employee_id="e-leaver").first()
            hle.apply_separation_now(db, ev)
        finally:
            db.close()
        self.assertEqual(self._manager("e-rep"), LEAVER)         # applied means applied
        self.assertEqual(self.calls.count(("status",)), 1)

    def test_a_database_error_handing_on_the_asks_does_not_undo_the_reports(self):
        def breaks_the_flush(db, emp, to, actor=""):
            # What leaver_asks.hand_on does with any error: it prints and goes on.
            try:
                for _ in range(2):
                    db.add(models.NexusRole(email=HR, role="owner"))    # the same key twice
                db.flush()
            except Exception:   # noqa: BLE001
                pass
            return {}
        leaver_asks.hand_on = breaks_the_flush
        r = self._offboard(hle._today())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["applyStatus"], "applied")
        self.assertEqual((self._manager("e-rep"), self._manager("e-two")), (NEXT, NEXT))


class StepsThatDidNotHappenAreSaid(Base):
    PROBLEMS = ["Their future shifts were not removed - take them off the schedule",
                "Their Microsoft sessions were not ended - press Revoke Sessions in Entra"]

    def _with_problems(self, problems):
        real = self.real_status_change

        def change(*a, **k):
            out = real(*a, **k)
            if problems is not None:
                out["problems"] = list(problems)
            return out
        hr.apply_status_change = change

    def test_each_is_on_the_note_and_flagged_on_the_offboarding(self):
        self._with_problems(self.PROBLEMS)
        r = self._offboard(hle._today())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["result"]["problems"], self.PROBLEMS)      # for the Offboard sheet to show
        ev = self._event()
        for p in self.PROBLEMS:
            self.assertIn(p, ev.apply_note)
        self.assertEqual([f["message"] for f in ev.flags if f["code"].startswith("leaver_step")], self.PROBLEMS)
        self.assertEqual(self._codes(), ["leaver_step:1", "leaver_step:2"])
        # The Offboarding tab names them: the record's own lines, and the list's words.
        st = self.client.get("/exit-statements/e-leaver").json()["statement"]
        self.assertEqual([i["message"] for i in st["issues"]], self.PROBLEMS)
        self.assertEqual(len({i["code"] for i in st["issues"]}), 2)      # one line each on the screen
        db = database.SessionLocal()
        try:
            row = [x for x in exit_statement.exits_in_progress(db, None) if x["employeeId"] == "e-leaver"][0]
        finally:
            db.close()
        labels = [f["label"] for f in row["facts"]]
        self.assertIn("2 leaver steps need a look", labels)
        self.assertNotIn("Microsoft 365 needs a look", labels)

    def test_a_result_with_no_list_is_as_before(self):
        for problems in (None, []):
            with self.subTest(problems=problems):
                self.setUp()
                self._with_problems(problems)
                self.assertEqual(self._offboard(hle._today()).status_code, 200)
                self.assertEqual(self._codes(), [])
                self.assertTrue(self._event().apply_note.startswith("Marked Left"))

    def test_they_survive_a_retry(self):
        self._with_problems(self.PROBLEMS[:1])
        real, state = hr_checklists.close_for_leaver, {"n": 0}

        def boom(*a, **k):
            state["n"] += 1
            if state["n"] == 1:
                raise RuntimeError("lock timeout")
            return real(*a, **k)
        hr_checklists.close_for_leaver = boom
        self.assertEqual(self._offboard(hle._today()).status_code, 502)
        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertIn(self.PROBLEMS[0], self._event().apply_note)
        self.assertEqual(self._codes(), ["leaver_step:1"])


class WhoTakesTheirWork(Base):
    def test_only_someone_on_the_people_list_who_works_here(self):
        db = database.SessionLocal()
        for eid, em, extra in (("e-guest", "guest@outside.example", {"identity_type": "guest"}),
                               ("e-gone", "gone.retry" + D, {"status": "offboarded"}),
                               ("e-away", "away.retry" + D, {"status": "inactive"})):
            db.add(models.NexusEmployee(id=eid, first_name=eid, work_email=em, company=CO, deleted_at="",
                                        **{"status": "active", **extra}))
        db.commit()
        db.close()
        for who in ("shared.mailbox" + D, "guest@outside.example", "gone.retry" + D, "away.retry" + D, LEAVER):
            r = self._offboard(FUTURE, handoverTo=who)
            self.assertEqual(r.status_code, 400, (who, r.text))
            self.assertIn("Pick someone on the People list who works here", r.json()["detail"])
            # Review says it first.
            r = self.client.post("/hr/employees/e-leaver/offboard/preview", json={"inputs": {
                "last_day": FUTURE, "exit_type": "resignation", "send_package": False,
                "offboarding": {"mailboxAction": "remove", "reportsTo": NEXT, "handoverTo": who}}})
            self.assertEqual(r.status_code, 400, (who, r.text))
        self.assertIsNone(self._event())
        r = self._offboard(FUTURE, handoverTo=NEXT.upper())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._event().inputs["offboarding"]["handoverTo"], NEXT)

    def test_blank_still_means_you_pick(self):
        self.assertEqual(self._offboard(FUTURE, handoverTo="").status_code, 200)


class TheReportsOnTheLastDay(Base):
    def test_a_picked_manager_who_left_since_gives_way_to_the_leavers_own_manager(self):
        self.assertEqual(self._offboard(FUTURE).status_code, 200)
        self._set("e-next", status="offboarded")                 # gone by the last day
        self._make_due()
        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertEqual((self._manager("e-rep"), self._manager("e-two")), (BOSS, BOSS))
        ev = self._event()
        self.assertIn("no longer works here - they went to Bo Fix instead", ev.apply_note)
        self.assertIn("2 direct report(s) moved to Bo Fix", ev.apply_note)
        flag = [f for f in ev.flags if f["code"] == "reports_manager"]
        self.assertEqual(len(flag), 1)
        self.assertIn("Nia Fix was picked", flag[0]["message"])
        st = self.client.get("/exit-statements/e-leaver").json()["statement"]
        self.assertIn("reports_manager", [i["code"] for i in st["issues"]])

    def test_with_nobody_above_them_the_reports_stay_and_hr_is_told(self):
        self._set("e-leaver", manager_email="")
        self.assertEqual(self._offboard(FUTURE).status_code, 200)
        self._set("e-next", status="offboarded")
        self._make_due()
        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertEqual((self._manager("e-rep"), self._manager("e-two")), (LEAVER, LEAVER))
        ev = self._event()
        self.assertIn("their reports still need a manager", ev.apply_note)
        self.assertIn("reports_manager", self._codes())
        db = database.SessionLocal()
        try:
            row = [x for x in exit_statement.exits_in_progress(db, None) if x["employeeId"] == "e-leaver"][0]
        finally:
            db.close()
        self.assertIn("2 people need a manager", [f["label"] for f in row["facts"]])

    def test_a_removed_pick_counts_as_gone_too(self):
        self.assertEqual(self._offboard(FUTURE).status_code, 200)
        self._set("e-next", deleted_at="2026-12-29T00:00:00+00:00")
        self._make_due()
        self.assertEqual(hle.apply_due_separations(), 1)
        self.assertEqual(self._manager("e-rep"), BOSS)

    def test_a_pick_who_is_still_here_is_untouched(self):
        self.assertEqual(self._offboard(hle._today()).status_code, 200)
        self.assertEqual((self._manager("e-rep"), self._manager("e-two")), (NEXT, NEXT))
        self.assertEqual(self._codes(), [])

    def test_a_direct_report_picked_as_the_new_manager_goes_up_a_level(self):
        r = self._offboard(hle._today(), reportsTo=REPORT)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._manager("e-two"), REPORT)
        self.assertEqual(self._manager("e-rep"), BOSS)           # was left pointing at the leaver
        ev = self._event()
        self.assertIn("1 direct report(s) moved to Rae Fix", ev.apply_note)
        self.assertIn("Rae now reports to Bo Fix", ev.apply_note)
        db = database.SessionLocal()
        try:
            row = [x for x in exit_statement.exits_in_progress(db, None, include_closed=True)
                   if x["employeeId"] == "e-leaver"][0]
            hist = [h["note"] for st in db.query(models.ExitStatement).filter_by(employee_id="e-leaver")
                    for h in st.history if h["action"] == "reports_moved"]
        finally:
            db.close()
        self.assertNotIn("reports", [f["key"] for f in row["facts"]])   # nobody still reports to them
        self.assertIn("Rae now reports to Bo Fix", hist)

    def test_with_no_manager_above_the_leaver_the_pick_has_none(self):
        self._set("e-leaver", manager_email="")
        self.assertEqual(self._offboard(hle._today(), reportsTo=REPORT).status_code, 200)
        self.assertEqual(self._manager("e-rep"), "")
        self.assertIn("Rae has no manager now", self._event().apply_note)

    def test_a_manager_above_who_already_left_is_never_given_anyone(self):
        self._set("e-boss", status="offboarded")
        self.assertEqual(self._offboard(hle._today(), reportsTo=REPORT).status_code, 200)
        self.assertEqual(self._manager("e-rep"), "")
        self.assertIn("Rae has no manager now", self._event().apply_note)


if __name__ == "__main__":
    unittest.main()
