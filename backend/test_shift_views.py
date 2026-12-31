"""Shift activities, drag-and-drop move/copy and day notes (Sep 29 2026,
Shifts QA gap list item 6).

    python -m unittest test_shift_views
"""
import os
import unittest

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models

models.Base.metadata.create_all(bind=database.engine)
from sqlalchemy import text as _text  # noqa: E402
with database.engine.connect() as _c:
    # A local sqlite file older than these columns (CI builds a fresh one).
    for _sql in ("ALTER TABLE scheduled_shifts ADD COLUMN open_slots INTEGER DEFAULT 0",
                 "ALTER TABLE scheduled_shifts ADD COLUMN published INTEGER DEFAULT 1",
                 "ALTER TABLE scheduled_shifts ADD COLUMN pending_json TEXT DEFAULT ''",
                 "ALTER TABLE scheduled_shifts ADD COLUMN pending_delete INTEGER DEFAULT 0",
                 "ALTER TABLE shifts ADD COLUMN break_min INTEGER DEFAULT 0",
                 "ALTER TABLE shifts ADD COLUMN company_id VARCHAR DEFAULT ''",
                 "ALTER TABLE shift_groups ADD COLUMN company_id VARCHAR DEFAULT ''",
                 "ALTER TABLE scheduled_shifts ADD COLUMN break_min INTEGER DEFAULT 0",
                 "ALTER TABLE scheduled_shifts ADD COLUMN activities_json TEXT DEFAULT ''",
                 "ALTER TABLE scheduled_shifts ADD COLUMN color TEXT DEFAULT ''",
                 "ALTER TABLE shift_groups ADD COLUMN scheduler_emails TEXT DEFAULT ''",
                 "ALTER TABLE shift_groups ADD COLUMN archived INTEGER DEFAULT 0",
                 "ALTER TABLE shift_groups ADD COLUMN sort_order INTEGER DEFAULT 0"):
        try:
            _c.execute(_text(_sql)); _c.commit()
        except Exception:
            pass

ADMIN = "view.admin@greensglobal.com"
A = "view.a@greensglobal.com"
B = "view.b@greensglobal.com"
MGR = "view.mgr@greensglobal.com"      # a plain manager; B reports to them
VIEWER = "view.viewer@greensglobal.com"
G_ED, G_VW, GROUP = "grant-view-ed", "grant-view-vw", "group-view"
MON, TUE = "2026-11-16", "2026-11-17"
ACTS = [{"start": "12:00", "end": "13:00", "label": "Training"}]
ACTS_OUT = [{**a, "paid": True} for a in ACTS]   # as the API returns them (Oct 2)


class ShiftViewTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            for em in (ADMIN, A, B, VIEWER, MGR):
                db.add(models.NexusEmployee(id=f"emp-{em}", first_name=em.split(".")[1], last_name="X",
                                            work_email=em, status="active", deleted_at="",
                                            manager_email=MGR if em == B else ""))
            db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
            db.add(models.NexusGroup(id=G_ED, name="ed", allowed_modules="hr:editor"))
            db.add(models.NexusGroupMember(group_id=G_ED, email=ADMIN))
            # Changing shifts needs a manager (Sep 29). Since Oct 6 (People:
            # the Manager tier sees only its own team) a manager's People grant
            # is team-limited, so the company-wide scope these tests exercise
            # is an administrator's.
            # Company-wide: a Super Administrator (Neil, 11/02/2026 - an
            # Administrator is walled to their own company, the switch on or off).
            db.add(models.NexusRole(email=ADMIN, role="owner", assigned_by="test"))
            db.add(models.NexusGroup(id=G_VW, name="vw", allowed_modules="hr:viewer"))
            db.add(models.NexusGroupMember(group_id=G_VW, email=VIEWER))
            db.add(models.ShiftGroup(open_shifts=1, id=GROUP, name="Store"))
            db.add(models.ShiftGroupMember(id="sgm-view-a", group_id=GROUP, employee_email=A))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()
        self._as(ADMIN)

    def tearDown(self):
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusRole).filter(models.NexusRole.email.in_([ADMIN, MGR])).delete(synchronize_session=False)
            (db.query(models.NexusEmployee).execution_options(include_deleted=True)
               .filter(models.NexusEmployee.work_email.like("view.%")).delete(synchronize_session=False))
            for gid in (G_ED, G_VW):
                db.query(models.NexusGroup).filter(models.NexusGroup.id == gid).delete(synchronize_session=False)
                db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == gid).delete(synchronize_session=False)
            db.query(models.ShiftGroup).filter(models.ShiftGroup.id == GROUP).delete(synchronize_session=False)
            db.query(models.ShiftGroupMember).filter(models.ShiftGroupMember.group_id == GROUP).delete(synchronize_session=False)
            db.query(models.ScheduledShift).filter(
                (models.ScheduledShift.employee_email.like("view.%")) |
                (models.ScheduledShift.created_by == ADMIN)).delete(synchronize_session=False)
            db.query(models.ScheduleDayNote).filter(models.ScheduleDayNote.work_date.in_([MON, TUE])).delete(synchronize_session=False)
            db.query(models.NexusNotification).filter(models.NexusNotification.recipient.like("view.%")).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _place(self, email=A, day=MON, **kw):
        r = self.client.post("/timeclock/schedule", json={"employee_email": email, "work_date": day,
                                                          "start_hhmm": "09:00", "end_hhmm": "17:00", **kw})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _publish(self):
        self.client.post("/timeclock/schedule/publish", json={"start_date": MON, "end_date": TUE})

    def _grid(self, email=A):
        return [s for s in self.client.get(f"/timeclock/schedule?start={MON}&end={TUE}").json()["scheduled"]
                if s["email"] == email]

    # ── Activities ────────────────────────────────────────────────────────

    def test_activities_are_saved_sorted_and_checked(self):
        s = self._place(activities=[{"start": "15:00", "end": "15:15", "label": "Break"}] + ACTS)
        self.assertEqual([a["label"] for a in s["activities"]], ["Training", "Break"])
        bad = self.client.post("/timeclock/schedule", json={"employee_email": A, "work_date": MON,
                                                             "activities": [{"start": "noon", "end": "13:00"}]})
        self.assertEqual(bad.status_code, 400)

    def test_an_activity_change_on_a_published_shift_waits_for_publish(self):
        sid = self._place()["id"]
        self._publish()
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": A, "work_date": MON,
                                                                   "start_hhmm": "09:00", "end_hhmm": "17:00",
                                                                   "activities": ACTS})
        self.assertTrue(r.json()["hasChanges"])
        self._as(VIEWER)
        self.assertEqual(self._grid()[0]["activities"], [])       # staff: not yet
        self._as(ADMIN)
        self._publish()
        self._as(VIEWER)
        self.assertEqual(self._grid()[0]["activities"], ACTS_OUT)

    def test_copy_carries_activities(self):
        self._place(activities=ACTS)
        self.client.post("/timeclock/schedule/copy", json={"source_start": MON, "source_end": MON, "target_start": TUE})
        tue = [s for s in self._grid() if s["date"] == TUE]
        self.assertEqual(tue[0]["activities"], ACTS_OUT)

    # ── Drag and drop ─────────────────────────────────────────────────────

    def test_moving_a_draft_moves_it(self):
        sid = self._place(activities=ACTS, label="Front desk")["id"]
        r = self.client.post(f"/timeclock/schedule/{sid}/move", json={"employee_email": B, "work_date": TUE})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._grid(A), [])
        moved = self._grid(B)
        self.assertEqual([(m["date"], m["label"], m["activities"], m["published"]) for m in moved],
                         [(TUE, "Front desk", ACTS_OUT, False)])

    def test_moving_a_published_shift_waits_for_publish(self):
        sid = self._place()["id"]
        self._publish()
        r = self.client.post(f"/timeclock/schedule/{sid}/move", json={"employee_email": A, "work_date": TUE}).json()
        self.assertTrue(r["sourcePending"])
        self._as(VIEWER)
        self.assertEqual([s["date"] for s in self._grid()], [MON])      # staff keep Monday for now
        self._as(ADMIN)
        self._publish()
        self._as(VIEWER)
        self.assertEqual([s["date"] for s in self._grid()], [TUE])

    def test_copy_leaves_the_original(self):
        sid = self._place()["id"]
        self.client.post(f"/timeclock/schedule/{sid}/move", json={"employee_email": B, "work_date": MON, "duplicate": True})
        self.assertEqual(len(self._grid(A)), 1)
        self.assertEqual(len(self._grid(B)), 1)

    def test_open_shifts_stay_open_and_removals_cannot_move(self):
        open_id = self._place(email="", open_slots=2, group_id=GROUP)["id"]
        self.assertEqual(self.client.post(f"/timeclock/schedule/{open_id}/move",
                                          json={"employee_email": A, "work_date": MON}).status_code, 400)
        moved = self.client.post(f"/timeclock/schedule/{open_id}/move", json={"employee_email": "", "work_date": TUE}).json()
        self.assertEqual((moved["shift"]["date"], moved["shift"]["openSlots"]), (TUE, 2))
        sid = self._place()["id"]
        self._publish()
        self.client.delete(f"/timeclock/schedule/{sid}")
        self.assertEqual(self.client.post(f"/timeclock/schedule/{sid}/move",
                                          json={"employee_email": A, "work_date": TUE}).status_code, 400)

    def test_staff_cannot_move(self):
        sid = self._place()["id"]
        self._as(VIEWER)
        self.assertIn(self.client.post(f"/timeclock/schedule/{sid}/move",
                                       json={"employee_email": A, "work_date": TUE}).status_code, (401, 403))

    # ── Per-shift color ───────────────────────────────────────────────────

    def test_a_shift_can_have_its_own_color(self):
        s = self._place(color="#DC2626")
        self.assertEqual((s["color"], s["ownColor"]), ("#dc2626", "#dc2626"))
        plain = self._place(day=TUE)
        self.assertEqual(plain["ownColor"], "")
        bad = self.client.post("/timeclock/schedule", json={"employee_email": A, "work_date": MON, "color": "red"})
        self.assertEqual(bad.status_code, 400)

    def test_a_color_change_on_a_published_shift_waits_for_publish(self):
        sid = self._place()["id"]
        self._publish()
        self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": A, "work_date": MON,
                                                              "start_hhmm": "09:00", "end_hhmm": "17:00", "color": "#16a34a"})
        self._as(VIEWER)
        self.assertEqual(self._grid()[0]["ownColor"], "")
        self._as(ADMIN)
        self._publish()
        self._as(VIEWER)
        self.assertEqual(self._grid()[0]["color"], "#16a34a")

    def test_copy_and_move_keep_the_color(self):
        sid = self._place(color="#8b5cf6")["id"]
        self.client.post("/timeclock/schedule/copy", json={"source_start": MON, "source_end": MON, "target_start": TUE})
        self.client.post(f"/timeclock/schedule/{sid}/move", json={"employee_email": B, "work_date": MON})
        self.assertEqual({s["ownColor"] for s in self._grid(A) + self._grid(B)}, {"#8b5cf6"})

    # ── Discard all ───────────────────────────────────────────────────────

    def test_discard_all_reverts_edits_and_removals_but_keeps_drafts(self):
        edited, removed = self._place()["id"], self._place(email=B)["id"]
        self._publish()
        self.client.patch(f"/timeclock/schedule/{edited}", json={"employee_email": A, "work_date": MON,
                                                                 "start_hhmm": "10:00", "end_hhmm": "18:00"})
        self.client.delete(f"/timeclock/schedule/{removed}")
        draft = self._place(day=TUE)["id"]
        r = self.client.post("/timeclock/schedule/discard-all", json={"start_date": MON, "end_date": TUE})
        self.assertEqual(r.json(), {"discarded": 2})
        grid = {s["id"]: s for s in self._grid(A) + self._grid(B)}
        self.assertEqual((grid[edited]["start"], grid[edited]["hasChanges"]), ("09:00", False))
        self.assertFalse(grid[removed]["pendingDelete"])
        self.assertIn(draft, grid)                                   # new drafts are left alone
        self._as(VIEWER)
        self.assertIn(self.client.post("/timeclock/schedule/discard-all",
                                       json={"start_date": MON, "end_date": TUE}).status_code, (401, 403))

    def test_discard_everything_deletes_drafts_too_on_every_date_or_one_team(self):
        # Save / Discard (Neil, Oct 28 2026): the Discard button throws away
        # every unshared change - drafts deleted, edits and removals reverted.
        edited = self._place()["id"]
        self._publish()
        self.client.patch(f"/timeclock/schedule/{edited}", json={"employee_email": A, "work_date": MON,
                                                                 "start_hhmm": "10:00", "end_hhmm": "18:00"})
        draft_a, draft_b = self._place(day=TUE)["id"], self._place(email=B, day=TUE)["id"]
        r = self.client.post("/timeclock/schedule/discard-all", json={"include_drafts": True, "emails": [B]})
        self.assertEqual(r.json(), {"discarded": 1})                 # narrowed to B: only B's draft
        ids = {s["id"] for s in self._grid(A) + self._grid(B)}
        self.assertNotIn(draft_b, ids)
        self.assertIn(draft_a, ids)
        r = self.client.post("/timeclock/schedule/discard-all", json={"include_drafts": True})   # no dates = every week
        self.assertEqual(r.json(), {"discarded": 2})
        grid = {s["id"]: s for s in self._grid(A) + self._grid(B)}
        self.assertNotIn(draft_a, grid)
        self.assertEqual((grid[edited]["start"], grid[edited]["hasChanges"]), ("09:00", False))
        self._as(VIEWER)
        self.assertIn(self.client.post("/timeclock/schedule/discard-all", json={"include_drafts": True}).status_code, (401, 403))

    # A leaver's shifts (12/30/2026): Discard put back what Offboard had taken
    # off, so people who left stayed on the live schedule for weeks.
    DISCARDS = (("discard-all", {"start_date": MON, "end_date": TUE}),
                ("discard-all", {"include_drafts": True}),
                ("{id}/discard", None))

    def _left(self, *entries, extra_status=""):
        """A's People record says they left; `extra_status` = a second record for the same address."""
        db = database.SessionLocal()
        try:
            e = db.query(models.NexusEmployee).filter(models.NexusEmployee.id == f"emp-{A}").first()
            e.status, e.status_log = "offboarded", list(entries)
            if extra_status:
                db.add(models.NexusEmployee(id="emp-view-again", first_name="A", last_name="X", work_email=A,
                                            status=extra_status, deleted_at=""))
            db.commit()
        finally:
            db.close()

    def _discard_after_leaving(self, path, body, last_day, **kw):
        """A shared Tuesday shift, marked for removal, then A leaves and the
        planner discards. Returns (its id, the answer, the row that is left)."""
        sid = self._place(day=TUE)["id"]
        self._publish()
        self.client.delete(f"/timeclock/schedule/{sid}")
        self._left({"to": "offboarded", "effectiveDate": last_day, "at": "2026-11-16T20:00:00"}, **kw)
        r = self.client.post("/timeclock/schedule/" + path.format(id=sid), json=body)
        self.assertEqual(r.status_code, 200, r.text)
        db = database.SessionLocal()
        try:
            row = db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
            return sid, r.json(), row
        finally:
            db.close()

    def test_no_discard_brings_back_a_leavers_shift(self):
        for path, body in self.DISCARDS:
            with self.subTest(path=path, body=body):
                self.tearDown()
                self.setUp()
                sid, out, row = self._discard_after_leaving(path, body, MON)
                self.assertIsNone(row)
                self.assertEqual(out.get("gone") if body is None else out["discarded"], True if body is None else 1)
                db = database.SessionLocal()
                try:
                    last = (db.query(models.ShiftChangeLog).filter(models.ShiftChangeLog.shift_id == sid)
                            .order_by(models.ShiftChangeLog.at.desc()).first())
                    self.assertEqual((last.action, last.reason, last.actor), ("removed", "offboarded", ADMIN))
                    self.assertIn("09:00", last.before_json)         # what it was, so it can be put back
                finally:
                    db.close()

    def test_discard_still_restores_the_last_day_and_a_rehire(self):
        for path, body in self.DISCARDS:
            for case, last_day, kw in (("worked that day", TUE, {}), ("rehired", MON, {"extra_status": "active"})):
                with self.subTest(path=path, body=body, case=case):
                    self.tearDown()
                    self.setUp()
                    _sid, _out, row = self._discard_after_leaving(path, body, last_day, **kw)
                    self.assertEqual((row.published, row.pending_delete), (1, 0))

    def test_a_request_about_a_leavers_discarded_shift_is_canceled(self):
        for path, body in self.DISCARDS:
            with self.subTest(path=path, body=body):
                self.tearDown()
                self.setUp()
                sid = self._place(day=TUE)["id"]
                self._publish()
                self.client.delete(f"/timeclock/schedule/{sid}")
                self._left({"to": "offboarded", "effectiveDate": MON})
                db = database.SessionLocal()
                try:
                    db.query(models.ShiftRequest).filter(models.ShiftRequest.id == "req-view").delete()
                    db.add(models.ShiftRequest(id="req-view", kind="swap", status="pending_manager",
                                               requester_email=B, shift_id="other", target_email=A, target_shift_id=sid))
                    db.commit()
                finally:
                    db.close()
                self.client.post("/timeclock/schedule/" + path.format(id=sid), json=body)
                db = database.SessionLocal()
                try:
                    req = db.query(models.ShiftRequest).filter(models.ShiftRequest.id == "req-view").first()
                    self.assertEqual(req.status, "cancelled")
                    db.delete(req)
                    db.commit()
                finally:
                    db.close()

    # ── Day notes ─────────────────────────────────────────────────────────

    def test_day_notes_show_on_the_grid_and_in_my_shifts(self):
        r = self.client.put("/timeclock/schedule/day-note", json={"work_date": MON, "note": "Inventory day"})
        self.assertEqual(r.json()["note"], "Inventory day")
        self.client.put("/timeclock/schedule/day-note", json={"work_date": TUE, "note": "Store A only", "group_id": GROUP})
        grid = self.client.get(f"/timeclock/schedule?start={MON}&end={TUE}").json()["dayNotes"]
        self.assertEqual(sorted(n["note"] for n in grid), ["Inventory day", "Store A only"])
        self._as(A)                                   # in the group: sees both
        mine = self.client.get(f"/timeclock/my-schedule?start={MON}&end={TUE}").json()["dayNotes"]
        self.assertEqual([n["note"] for n in mine], ["Inventory day", "Store A only"])
        self._as(B)                                   # not in the group: only the team-wide one
        mine = self.client.get(f"/timeclock/my-schedule?start={MON}&end={TUE}").json()["dayNotes"]
        self.assertEqual([n["note"] for n in mine], ["Inventory day"])

    def test_my_schedule_lists_company_holidays(self):
        # Sep 30: a week with a company holiday crashed My Shifts - the API
        # sent {date: {...}} where the screen loops over a list.
        co = "co-view-holiday"
        db = database.SessionLocal()
        try:
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == A).first().company = co
            db.add(models.HrCompanyHoliday(id="hol-view-1", company_id=co, date=TUE, name="Founders Day", type="mandatory"))
            db.commit()
        finally:
            db.close()
        try:
            self._as(A)
            hol = self.client.get(f"/timeclock/my-schedule?start={MON}&end={TUE}").json()["holidays"]
            self.assertEqual(hol, [{"date": TUE, "name": "Founders Day", "type": "mandatory"}])
            self._as(B)                               # another company: none, still a list
            self.assertEqual(self.client.get(f"/timeclock/my-schedule?start={MON}&end={TUE}").json()["holidays"], [])
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.HrCompanyHoliday).filter(models.HrCompanyHoliday.id == "hol-view-1").delete()
                db.commit()
            finally:
                db.close()

    def test_an_empty_note_removes_it_and_staff_cannot_write(self):
        self.client.put("/timeclock/schedule/day-note", json={"work_date": MON, "note": "Temp"})
        self.client.put("/timeclock/schedule/day-note", json={"work_date": MON, "note": "  "})
        self.assertEqual(self.client.get(f"/timeclock/schedule?start={MON}&end={MON}").json()["dayNotes"], [])
        self._as(VIEWER)
        self.assertIn(self.client.put("/timeclock/schedule/day-note", json={"work_date": MON, "note": "x"}).status_code,
                      (401, 403))

    # ── Teams (Neil, Sep 30) ──────────────────────────────────────────────
    def test_a_manager_sees_and_changes_only_their_own_team(self):
        # Neil, 11/04/2026: another team is not on a manager's planner at all
        # (it used to show, read-only - "a lot of bloat").
        self._place(email=A)                          # someone else's person
        self._as(MGR)
        data = self.client.get(f"/timeclock/schedule?start={MON}&end={TUE}").json()
        rows = {e["email"]: e["canEdit"] for e in data["employees"]}
        self.assertTrue(rows[B] and rows[MGR])
        self.assertNotIn(A, rows)
        self.assertEqual([s for s in data["scheduled"] if s["email"] == A], [])
        self.assertNotIn(GROUP, [g["id"] for g in data["groups"]])
        self.assertEqual(self.client.post("/timeclock/schedule", json={"employee_email": A, "work_date": TUE,
                                                                       "start_hhmm": "09:00", "end_hhmm": "17:00"}).status_code, 403)
        self._place(email=B, day=TUE)

    def test_a_manager_sees_the_whole_team_they_are_on(self):
        # A manager ON a team (Amy on the Operations Team) sees all of it,
        # though she may change only her own people: rows say canEdit.
        db = database.SessionLocal()
        try:
            db.add(models.ShiftGroupMember(id="sv-mgr-in", group_id=GROUP, employee_email=MGR))
            db.commit()
        finally:
            db.close()
        self._place(email=A)
        self._as(MGR)
        data = self.client.get(f"/timeclock/schedule?start={MON}&end={TUE}").json()
        rows = {e["email"]: e["canEdit"] for e in data["employees"]}
        self.assertIn(A, rows)
        self.assertFalse(rows[A])
        self.assertEqual([s["canEdit"] for s in data["scheduled"] if s["email"] == A], [False])
        store = next(g for g in data["groups"] if g["id"] == GROUP)
        self.assertEqual(sorted(store["members"]), sorted([A, MGR]))
        self.assertFalse(store["canEdit"])

    def test_team_members_rename_archive_and_order(self):
        r = self.client.post(f"/timeclock/shift-groups/{GROUP}/members", json={"add": [B, B.upper()], "remove": [A]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["members"], [B])
        self.assertEqual(self.client.post(f"/timeclock/shift-groups/{GROUP}/members",
                                          json={"add": ["nobody@greensglobal.com"]}).status_code, 400)
        r = self.client.patch(f"/timeclock/shift-groups/{GROUP}/meta", json={"name": "Front Store", "archived": True})
        self.assertEqual(r.json(), {"id": GROUP, "name": "Front Store", "archived": True})
        g = next(g for g in self.client.get("/timeclock/shift-groups").json()["groups"] if g["id"] == GROUP)
        self.assertEqual((g["name"], g["archived"], g["members"]), ("Front Store", True, [B]))
        self.assertEqual(self.client.post("/timeclock/shift-groups/reorder", json={"ids": [GROUP]}).status_code, 200)
        ids = [g["id"] for g in self.client.get("/timeclock/shift-groups").json()["groups"]]
        self.assertEqual(ids[0], GROUP)
        # Another manager's team is off limits.
        self._as(MGR)
        self.assertEqual(self.client.post(f"/timeclock/shift-groups/{GROUP}/members", json={"add": [MGR]}).status_code, 403)
        self.assertEqual(self.client.patch(f"/timeclock/shift-groups/{GROUP}/meta", json={"name": "x"}).status_code, 403)
        self.assertEqual(self.client.post("/timeclock/shift-groups/reorder", json={"ids": []}).status_code, 403)


if __name__ == "__main__":
    unittest.main()
