"""The Shift Planner review of 12/29/2026 - what it fixed on the server.

  1. Share is no longer a handful of statements per shift: the companies of
     the people and teams are read once (shift_log.Companies) and the
     Workflows events go out as one insert (shift_log.bulk) - the same
     events with the same payloads. Clear, Discard, a fill and a copy that
     replace, and Undo of Take Off the Schedule use the same block.
  2. Edit, remove, move and discard lock their row, as Share does.
  3. A shared shift moved away and back is the same shift again - not a
     removal and a new draft.
  4. A manager assigning an open shift ends the requests for it and tells
     the people who asked; it hands out what the scheduler sees (an unshared
     edit included) and refuses a slot that is being removed.
  5. A team's second scheduler may change and share the team's open shifts.
  6. The refusals name the person and the day.
  7. Create, move and assign take a lock on the person's day before the
     duplicate check.
  8. The week read asks for nothing twice that it can help - pinned.

Run with: python -m pytest test_shift_review_fixes.py -q
"""
import json
import os
import re
import tempfile
import unittest
from collections import Counter

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

from fastapi.testclient import TestClient          # noqa: E402
from sqlalchemy import event                       # noqa: E402
from sqlalchemy.dialects import postgresql         # noqa: E402

import auth                                        # noqa: E402
import cache                                       # noqa: E402
import database                                    # noqa: E402
import main                                        # noqa: E402
import models                                      # noqa: E402
import shift_log                                   # noqa: E402
import shift_rules                                 # noqa: E402
from routers import shift_requests as sr           # noqa: E402
from routers import timeclock as tc                # noqa: E402
from workflows.packs import shifts as shifts_pack  # noqa: E402

ADMIN = "rv.admin@greensglobal.com"     # administrator: the whole company
MIA = "rv.mia@greensglobal.com"         # manager, named Scheduler on the crew - posts the open shift
NOAH = "rv.noah@greensglobal.com"       # manager, named Scheduler on the crew too
OTIS = "rv.otis@greensglobal.com"       # manager, schedules nothing
ANA, BEN, CAL = "rv.ana@greensglobal.com", "rv.ben@greensglobal.com", "rv.cal@greensglobal.com"
CREW, OTHER = "rv-crew", "rv-other"
MON, TUE = "2027-01-04", "2027-01-05"
WEEK = [f"2027-01-{d:02d}" for d in range(4, 9)]
NAMES = {ADMIN: ("Ada", "Lee"), MIA: ("Mia", "Reyes"), NOAH: ("Noah", "Park"), OTIS: ("Otis", "Bell"),
         ANA: ("Ana", "Santos"), BEN: ("Ben", "Cruz"), CAL: ("Cal", "Ortiz")}


class _Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, self._email = auth.SKIP_AUTH, os.environ.get("NEXUS_DEV_EMAIL")
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        try:
            for m in (models.NexusEmployee, models.NexusRole, models.ScheduledShift, models.Shift, models.ShiftGroup,
                      models.ShiftGroupMember, models.ShiftChangeLog, models.ShiftRequest, models.WorkflowEvent,
                      models.NexusNotification, models.NexusSetting, models.HrEntity, models.ShiftAvailabilityPref,
                      models.ShiftPublish, models.ShiftPublishConfirm):
                db.query(m).execution_options(include_deleted=True).delete(synchronize_session=False)
            for em, (first, last) in NAMES.items():
                db.add(models.NexusEmployee(id=f"emp-{em}", first_name=first, last_name=last, work_email=em,
                                            status="active", deleted_at=""))
            db.add(models.NexusRole(email=ADMIN, role="administrator", assigned_by="test"))
            for em in (MIA, NOAH, OTIS):
                db.add(models.NexusRole(email=em, role="manager", assigned_by="test"))
            db.add(models.ShiftGroup(id=CREW, name="Yard Crew", open_shifts=1,
                                     scheduler_emails=json.dumps([MIA, NOAH])))
            db.add(models.ShiftGroup(id=OTHER, name="Office", open_shifts=1))
            for em in (ANA, BEN):
                db.add(models.ShiftGroupMember(id=f"m-{em}", group_id=CREW, employee_email=em))
            db.add(models.ShiftGroupMember(id=f"m-{CAL}", group_id=OTHER, employee_email=CAL))
            db.add(models.Shift(id="rv-day", code="DAY", name="Day", start_hhmm="08:30", end_hhmm="17:00",
                                color="#3b82f6"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()
        self._as(ADMIN)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    # ── helpers ──────────────────────────────────────────────────────────
    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _row(self, sid):
        db = database.SessionLocal()
        try:
            return db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
        finally:
            db.close()

    def _rows(self, **where):
        db = database.SessionLocal()
        try:
            q = db.query(models.ScheduledShift)
            for k, v in where.items():
                q = q.filter(getattr(models.ScheduledShift, k) == v)
            return q.order_by(models.ScheduledShift.work_date, models.ScheduledShift.start_hhmm).all()
        finally:
            db.close()

    def _add(self, email, day=MON, **more):
        r = self.client.post("/timeclock/schedule", json={"employee_email": email, "work_date": day,
                                                          "start_hhmm": "08:30", "end_hhmm": "17:00", **more})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _share(self, start=MON, end=None, **more):
        r = self.client.post("/timeclock/schedule/publish", json={"start_date": start, "end_date": end or start,
                                                                  **more})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _unshared(self):
        return self.client.get("/timeclock/schedule/unshared").json()["count"]

    def _seed(self, sid, email, day=MON, published=1, **more):
        """A shift put straight on the schedule (no route, no log)."""
        db = database.SessionLocal()
        try:
            db.add(models.ScheduledShift(**{"id": sid, "employee_email": email, "work_date": day, "shift_id": "",
                                            "start_hhmm": "08:30", "end_hhmm": "17:00", "label": "", "note": "",
                                            "published": published, "group_id": CREW, "created_by": ADMIN,
                                            "created_at": "2026-12-01T00:00:00", **more}))
            db.commit()
        finally:
            db.close()
        return sid

    def _bells(self, email):
        db = database.SessionLocal()
        try:
            return {n.title: n.body for n in db.query(models.NexusNotification)
                    .filter(models.NexusNotification.recipient == email).all()}
        finally:
            db.close()

    def _events(self):
        db = database.SessionLocal()
        try:
            return db.query(models.WorkflowEvent).order_by(models.WorkflowEvent.at, models.WorkflowEvent.id).all()
        finally:
            db.close()

    def _counted(self, call):
        """(the call's answer, every statement it sent)."""
        seen = []
        listen = lambda conn, cur, stmt, *a: seen.append(stmt)   # noqa: E731
        event.listen(database.engine, "before_cursor_execute", listen)
        try:
            out = call()
        finally:
            event.remove(database.engine, "before_cursor_execute", listen)
        return out, seen


def _lock_reads(call):
    """(the call's answer, [(table, the SQL as Postgres would get it)] for
    every read of `call` that locks its rows, in the order they were sent)."""
    seen = []

    def listen(state):
        if not state.is_select:
            return
        sql = str(state.statement.compile(dialect=postgresql.dialect()))
        if "FOR UPDATE" in sql:
            seen.append((re.search(r"FROM (\w+)", sql).group(1), sql))
    event.listen(database.SessionLocal, "do_orm_execute", listen)
    try:
        out = call()
    finally:
        event.remove(database.SessionLocal, "do_orm_execute", listen)
    return out, seen


def _tables(statements):
    """{(verb, table): how many} - what a failed count prints."""
    out = Counter()
    for s in statements:
        m = re.search(r"(?:FROM|INTO|UPDATE)\s+\"?(\w+)", s, re.I)
        out[(s.split()[0].upper(), m.group(1) if m else "?")] += 1
    return dict(out)


# ── 1. Share is not a query per shift ────────────────────────────────────────
class ShareStatementTests(_Base):
    def _crew(self, n):
        """n more people on the crew, a draft each day of the week."""
        db = database.SessionLocal()
        try:
            for i in range(n):
                em = f"rv.p{i}@greensglobal.com"
                db.add(models.NexusEmployee(id=f"emp-p{i}", first_name=f"P{i}", last_name="Lee", work_email=em,
                                            status="active", deleted_at=""))
                db.add(models.ShiftGroupMember(id=f"m-p{i}", group_id=CREW, employee_email=em))
                for d in WEEK:
                    db.add(models.ScheduledShift(id=f"sh-{i}-{d}", employee_email=em, work_date=d, shift_id="rv-day",
                                                 start_hhmm="08:30", end_hhmm="17:00", label="", note="",
                                                 published=0, group_id=CREW, created_by=ADMIN,
                                                 created_at="2026-12-01T00:00:00"))
            db.commit()
        finally:
            db.close()

    def _share_count(self, people):
        self.setUp()
        self._crew(people)
        self._share(WEEK[0], WEEK[-1], notify="none", confirm_major=True)     # warm the process caches (roles, grants, packs)
        self.setUp()
        self._crew(people)
        out, seen = self._counted(lambda: self._share(WEEK[0], WEEK[-1]))
        self.assertEqual(out["published"], people * len(WEEK))
        return seen

    def test_a_share_does_not_grow_by_a_statement_per_shift(self):
        small, big = self._share_count(4), self._share_count(12)      # 20 shifts, then 60
        grew = len(big) - len(small)
        # 40 more shifts, 8 more people. Before 12/29/2026: 122 -> 275 statements
        # (three per shift, four per person). Now one per person: the confirm ask.
        self.assertLessEqual(grew, 12, (len(small), len(big), _tables(big)))
        tables = _tables(big)
        self.assertEqual(tables.get(("INSERT", "workflow_events")), 1, tables)     # one insert for all 60 events
        self.assertLessEqual(tables.get(("SELECT", "shift_groups"), 0), 3, tables)
        self.assertLessEqual(len(big), 75, tables)                                 # 62 when this was written

    def test_every_shared_shift_still_has_its_event_with_the_same_payload(self):
        db = database.SessionLocal()
        try:
            db.add(models.HrEntity(id="co-a", name="Greens A"))
            db.add(models.HrEntity(id="co-g", name="Greens G"))
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == ANA).update({"company": "co-a"})
            db.query(models.ShiftGroup).filter(models.ShiftGroup.id == CREW).update({"company_id": "co-g"})
            db.commit()
        finally:
            db.close()
        ids = [self._add(ANA), self._add(BEN), self._add(CAL, group_id=OTHER),
               self._add("", group_id=CREW, open_slots=2)]
        before = len(self._events())
        out = self._share(MON, reason="ok")
        self.assertEqual(out["published"], 4)
        mine = [e for e in self._events()[before:] if e.key == "shift.shared"]
        self.assertEqual(sorted(e.subject_id for e in mine), sorted(ids))
        by_id = {e.subject_id: e for e in mine}
        # Ana's own company; Ben has none, so his team's; Cal and his team have none; the open shift's team's.
        self.assertEqual([by_id[i].company_id for i in ids], ["co-a", "co-g", "", "co-g"])
        for e in mine:
            self.assertEqual((e.entity, e.actor, e.payload["extra"]["action"]), ("shift", ADMIN, "shared"))
            self.assertEqual(e.payload["extra"]["publishId"], out["publishId"])
            self.assertEqual(e.payload["subject"]["status"], "open" if e.subject_id == ids[3] else "shared")
            self.assertEqual(e.payload["extra"]["after"]["start"], "08:30")
        # The log row per shift is there as before.
        db = database.SessionLocal()
        try:
            logged = db.query(models.ShiftChangeLog).filter(models.ShiftChangeLog.action == "shared").count()
        finally:
            db.close()
        self.assertEqual(logged, 4)

    def test_the_cache_answers_what_the_pack_works_out_itself(self):
        db = database.SessionLocal()
        try:
            db.add(models.HrEntity(id="co-a", name="Greens A"))
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == ANA).update({"company": "co-a"})
            db.query(models.ShiftGroup).filter(models.ShiftGroup.id == OTHER).update({"company_id": "co-o"})
            db.commit()
            rows = [models.ScheduledShift(id=f"c{i}", employee_email=em, work_date=MON, group_id=gid)
                    for i, (em, gid) in enumerate([(ANA, CREW), (ANA.upper(), OTHER), (BEN, OTHER), (BEN, CREW),
                                                   ("", OTHER), ("", ""), ("gone@greensglobal.com", "-"),
                                                   ("gone@greensglobal.com", "no-such-team")])]
            for r in rows:
                db.add(r)
            primed = shift_log.Companies(db).prime(rows)
            lazy = shift_log.Companies(db)
            for r in rows:
                want = shifts_pack._shift_company(r)
                self.assertEqual(primed.of(r), want, (r.employee_email, r.group_id))
                self.assertEqual(lazy.of(r), want, (r.employee_email, r.group_id))
            # Primed: nothing more is read, however many shifts ask.
            _, seen = self._counted(lambda: [primed.of(r) for r in rows * 20])
            self.assertEqual(seen, [])
            db.rollback()
        finally:
            db.close()

    def test_a_record_inside_bulk_writes_the_same_event_as_one_outside(self):
        sid = self._seed("ev-1", ANA)
        db = database.SessionLocal()
        try:
            row = db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
            snap = shift_log.snapshot(row)
            shift_log.record(db, "shared", row, ADMIN, before=snap, after=snap, reason="why", publish_id="p1")
            with shift_log.bulk(db, [row]) as companies:
                shift_log.record(db, "shared", row, ADMIN, before=snap, after=snap, reason="why", publish_id="p1",
                                 companies=companies)
                held = (db.query(models.WorkflowEvent)              # the second waits for the block to close
                        .filter(models.WorkflowEvent.subject_id == sid).count())
            db.commit()
        finally:
            db.close()
        plain, batched = [e for e in self._events() if e.subject_id == sid]
        self.assertEqual(held, 1)
        for col in ("key", "entity", "subject_id", "company_id", "actor", "payload", "depth", "wanted"):
            self.assertEqual(getattr(plain, col), getattr(batched, col), col)

    def test_a_block_that_fails_writes_no_event(self):
        sid = self._seed("ev-2", ANA)
        db = database.SessionLocal()
        try:
            row = db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
            with self.assertRaises(RuntimeError):
                with shift_log.bulk(db, [row]) as companies:
                    shift_log.record(db, "removed", row, ADMIN, before=shift_log.snapshot(row), companies=companies)
                    raise RuntimeError("the route failed")
            db.rollback()
        finally:
            db.close()
        self.assertEqual([e for e in self._events() if e.subject_id == sid], [])

    def test_clear_and_discard_do_not_grow_by_a_statement_per_shift(self):
        def run(people, path, body):
            self.setUp()
            self._crew(people)
            self._share(WEEK[0], WEEK[-1], notify="none", confirm_major=True)
            if path.endswith("discard-all"):       # something to discard: every shift marked for removal
                self.client.post("/timeclock/schedule/clear", json={"start_date": WEEK[0], "end_date": WEEK[-1]})
            before = len(self._events())
            r, seen = self._counted(lambda: self.client.post(path, json=body))
            self.assertEqual(r.status_code, 200, r.text)
            return r.json(), seen, len(self._events()) - before

        span = {"start_date": WEEK[0], "end_date": WEEK[-1]}
        for path, body, key in (("/timeclock/schedule/clear", span, "pending"),
                                ("/timeclock/schedule/discard-all", span, "discarded"),
                                ("/timeclock/schedule/discard-all", {**span, "include_drafts": True}, "discarded")):
            (a, small, ev_a), (b, big, ev_b) = run(4, path, body), run(12, path, body)
            self.assertEqual((a[key], b[key], ev_a, ev_b), (20, 60, 20, 60), path)       # an event per shift, as before
            self.assertLessEqual(len(big) - len(small), 4, (path, body, _tables(big)))  # 40 more shifts
            self.assertEqual(_tables(big).get(("INSERT", "workflow_events")), 1, path)

    def test_an_imported_shift_is_in_the_history_and_costs_no_read_of_its_own(self):
        def run(n):
            self.setUp()
            rows = [{"row": i + 2, "email": ANA if i % 2 else BEN, "date": f"2027-02-{i // 2 + 1:02d}",
                     "start": "08:30", "end": "17:00"} for i in range(n)]
            r, seen = self._counted(lambda: self.client.post("/timeclock/schedule/import", json={"rows": rows}))
            self.assertEqual((r.status_code, r.json()["created"]), (200, n), r.text)
            return seen
        small, big = run(10), run(40)
        self.assertLessEqual(len(big) - len(small), 2, (len(small), len(big), _tables(big)))
        db = database.SessionLocal()
        try:
            logs = db.query(models.ShiftChangeLog).all()
        finally:
            db.close()
        self.assertEqual({(e.action, e.actor, e.reason) for e in logs},
                         {("created", ADMIN, "Imported from a spreadsheet")})
        self.assertEqual(len(logs), 40)
        self.assertEqual({e.shift_id for e in logs}, {r.id for r in self._rows()})

    def test_a_fill_that_replaces_reads_the_companies_once(self):
        def run(people):
            self.setUp()
            self._crew(people)
            emails = [f"rv.p{i}@greensglobal.com" for i in range(people)]
            body = {"emails": emails, "start_date": WEEK[0], "end_date": WEEK[-1], "start_hhmm": "10:00",
                    "end_hhmm": "18:00", "overwrite": True, "skip_holidays": False}
            r, seen = self._counted(lambda: self.client.post("/timeclock/schedule/bulk", json=body))
            self.assertEqual((r.status_code, r.json()["replaced"]), (200, people * len(WEEK)), r.text)
            return seen
        small, big = run(4), run(12)
        tables = _tables(big)
        self.assertEqual(tables.get(("INSERT", "workflow_events")), 1, tables)
        # What still grows is one team lookup a person (_first_group_of), not anything per shift.
        self.assertLessEqual(len(big) - len(small), 20, (len(small), len(big), tables))


# ── Share only what was previewed ────────────────────────────────────────────
class ShareOnlyPreviewedTests(_Base):
    def _review(self, day=MON):
        r = self.client.get(f"/timeclock/schedule/publish/review?start={day}&end={day}")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_only_the_previewed_rows_are_shared_and_only_their_people_told(self):
        first = self._add(ANA)
        previewed = [c["shiftId"] for c in self._review()["changes"]]
        self.assertEqual(previewed, [first])                        # the preview hands back each row's id
        second = self._add(BEN)                                      # added after the preview
        out = self._share(MON, only_ids=previewed)
        self.assertEqual((out["published"], out["added"], out["notified"], out["leftUnshared"]), (1, 1, 1, 1))
        self.assertEqual((self._row(first).published, self._row(second).published), (1, 0))
        self.assertIn("Your Schedule Was Updated", self._bells(ANA))
        self.assertEqual(self._bells(BEN), {})
        self.assertEqual(self._unshared(), 1)
        # One event and one history row: the shared shift's.
        shared = [e.subject_id for e in self._events() if e.key == "shift.shared"]
        self.assertEqual(shared, [first])
        # The rest is still there to share, as always.
        out = self._share(MON)
        self.assertEqual((out["published"], out["leftUnshared"]), (1, 0))
        self.assertIn("Your Schedule Was Updated", self._bells(BEN))

    def test_the_list_only_narrows_what_the_caller_could_share(self):
        mine = self._seed("mine-1", ANA, published=0)
        theirs = self._seed("cal-draft", CAL, published=0, group_id=OTHER)       # a team Mia does not schedule
        elsewhere = self._seed("ana-tue", ANA, day=TUE, published=0)              # hers, outside the range
        self._as(MIA)
        out = self._share(MON, only_ids=[mine, theirs, elsewhere, "no-such-shift"])
        self.assertEqual((out["published"], out["leftUnshared"]), (1, 0))
        self.assertEqual([self._row(i).published for i in (mine, theirs, elsewhere)], [1, 0, 0])
        self.assertEqual(self._bells(CAL), {})

    def test_an_empty_list_shares_nothing_and_no_list_shares_everything(self):
        a, b = self._add(ANA), self._add(BEN)
        out = self._share(MON, only_ids=[])
        self.assertEqual((out["published"], out["notified"], out["leftUnshared"]), (0, 0, 2))
        self.assertEqual((self._row(a).published, self._row(b).published), (0, 0))
        self.assertEqual(self._bells(ANA), {})
        out = self._share(MON)
        self.assertEqual((out["published"], out["leftUnshared"]), (2, 0))

    def test_the_review_judges_only_the_rows_shared(self):
        # Ben's draft is not minor; left out of the list, a quiet save of Ana's small edit goes through.
        sid = self._add(ANA)
        self._share(MON)
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": ANA, "work_date": MON,
                                                                  "label": "Gate"})
        self.assertEqual(r.status_code, 200, r.text)
        self._add(BEN)
        refused = self.client.post("/timeclock/schedule/publish", json={"start_date": MON, "end_date": MON,
                                                                        "notify": "none"})
        self.assertEqual(refused.status_code, 400, refused.text)
        out = self._share(MON, notify="none", only_ids=[sid])
        self.assertEqual((out["published"], out["updated"], out["quiet"], out["leftUnshared"]), (1, 1, True, 1))
        self.assertEqual(self._row(sid).label, "Gate")


# ── 2. An edit waits for a share ─────────────────────────────────────────────
class RowLockTests(_Base):
    def _locking_reads(self, call):
        """The scheduled_shifts reads of `call` that take their row FOR UPDATE."""
        seen = []

        def listen(state):
            if state.is_select and "scheduled_shifts" in str(state.statement):
                sql = str(state.statement.compile(dialect=postgresql.dialect()))
                if "FOR UPDATE" in sql:
                    seen.append(sql)
        event.listen(database.SessionLocal, "do_orm_execute", listen)
        try:
            r = call()
        finally:
            event.remove(database.SessionLocal, "do_orm_execute", listen)
        return r, seen

    def test_edit_remove_move_and_discard_lock_their_row(self):
        sid = self._seed("lock-1", ANA)
        calls = (
            ("edit", lambda: self.client.patch(f"/timeclock/schedule/{sid}", json={
                "employee_email": ANA, "work_date": MON, "start_hhmm": "09:00", "end_hhmm": "17:00"})),
            ("discard", lambda: self.client.post(f"/timeclock/schedule/{sid}/discard")),
            ("move", lambda: self.client.post(f"/timeclock/schedule/{sid}/move",
                                              json={"employee_email": ANA, "work_date": TUE})),
            ("remove", lambda: self.client.delete(f"/timeclock/schedule/{self._rows(work_date=TUE)[0].id}")),
        )
        for name, call in calls:
            r, locked = self._locking_reads(call)
            self.assertEqual(r.status_code, 200, (name, r.text))
            self.assertTrue(any("scheduled_shifts.id =" in sql for sql in locked), (name, locked))

    def test_share_still_locks_what_it_shares(self):
        self._add(ANA)
        _, locked = self._locking_reads(lambda: self.client.post(
            "/timeclock/schedule/publish", json={"start_date": MON, "end_date": MON}))
        self.assertTrue(locked)


# ── 3. Moved away and back ───────────────────────────────────────────────────
class MoveBackTests(_Base):
    def _move(self, sid, email, day, duplicate=False):
        r = self.client.post(f"/timeclock/schedule/{sid}/move",
                             json={"employee_email": email, "work_date": day, "duplicate": duplicate})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_a_shared_shift_moved_away_and_back_is_one_shift_again(self):
        sid = self._add(ANA, label="Gate")
        self._share(MON)
        self.assertEqual(self._unshared(), 0)
        away = self._move(sid, ANA, TUE)
        self.assertTrue(away["sourcePending"])
        self.assertEqual(self._unshared(), 2)                       # the removal and the draft
        back = self._move(away["shift"]["id"], ANA, MON)
        self.assertEqual((back["shift"]["id"], back["moved"], back["sourcePending"]), (sid, True, False))
        self.assertEqual((back["shift"]["published"], back["shift"]["pendingDelete"], back["shift"]["hasChanges"]),
                         (True, False, False))
        rows = self._rows(employee_email=ANA)
        self.assertEqual([(r.id, r.work_date, r.published, r.pending_delete, r.pending_json or "") for r in rows],
                         [(sid, MON, 1, 0, "")])
        self.assertEqual(self._unshared(), 0)
        # Sharing now tells nobody anything: nothing changed.
        self.assertEqual(self._share(MON, TUE)["published"], 0)
        self.assertEqual(self._bells(ANA).get("Your Schedule Was Updated", "").count("removed"), 0)
        # It is in the shift's history, through shift_log.record.
        hist = self.client.get(f"/timeclock/schedule/{sid}/history").json()
        entries = hist["entries"] if isinstance(hist, dict) else hist
        self.assertIn("Moved back - kept after all", [e["reason"] for e in entries])

    def test_to_another_person_and_back(self):
        sid = self._add(ANA)
        self._share(MON)
        away = self._move(sid, BEN, MON)
        back = self._move(away["shift"]["id"], ANA, MON)
        self.assertEqual(back["shift"]["id"], sid)
        self.assertEqual([(r.employee_email, r.pending_delete) for r in self._rows(work_date=MON)], [(ANA, 0)])
        self.assertEqual(self._unshared(), 0)

    def test_what_changed_while_it_was_away_comes_back_as_an_unshared_edit(self):
        sid = self._add(ANA, label="Gate")
        self._share(MON)
        away = self._move(sid, ANA, TUE)["shift"]["id"]
        r = self.client.patch(f"/timeclock/schedule/{away}", json={"employee_email": ANA, "work_date": TUE,
                                                                   "label": "Yard"})
        self.assertEqual(r.status_code, 200, r.text)
        back = self._move(away, ANA, MON)["shift"]
        self.assertEqual((back["id"], back["label"], back["hasChanges"], back["was"]["label"]),
                         (sid, "Yard", True, "Gate"))
        row, = self._rows(employee_email=ANA)
        self.assertEqual((row.label, row.pending_delete, json.loads(row.pending_json)["label"]), ("Gate", 0, "Yard"))
        self.assertEqual(self._unshared(), 1)                       # one edit - not a removal and an addition
        out = self._share(MON, TUE)
        self.assertEqual((out["updated"], out["added"], out["removed"]), (1, 0, 0))

    def test_an_unshared_edit_it_carried_is_still_there(self):
        sid = self._add(ANA)
        self._share(MON)
        self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": ANA, "work_date": MON,
                                                              "start_hhmm": "10:00", "end_hhmm": "18:00"})
        away = self._move(sid, ANA, TUE)["shift"]
        self.assertEqual(away["start"], "10:00")                    # the move carries what the scheduler saw
        back = self._move(away["id"], ANA, MON)["shift"]
        self.assertEqual((back["id"], back["start"], back["was"]["start"], back["hasChanges"]),
                         (sid, "10:00", "08:30", True))
        self.assertEqual(self._unshared(), 1)

    def test_other_times_or_another_team_land_as_a_draft_as_before(self):
        sid = self._add(ANA)
        self._share(MON)
        away = self._move(sid, ANA, TUE)["shift"]["id"]
        self.client.patch(f"/timeclock/schedule/{away}", json={"employee_email": ANA, "work_date": TUE,
                                                               "start_hhmm": "12:00", "end_hhmm": "20:00"})
        back = self._move(away, ANA, MON)["shift"]
        self.assertNotEqual(back["id"], sid)
        self.assertEqual(sorted((r.start_hhmm, r.published, r.pending_delete) for r in self._rows(work_date=MON)),
                         [("08:30", 1, 1), ("12:00", 0, 0)])

    # ── what is, and is not, the same shift ───────────────────────────────
    def _team_zone(self):
        db = database.SessionLocal()
        try:
            return tc._team_tz(db)
        finally:
            db.close()

    def _removing(self, sid="was-1", email=ANA, **more):
        """A shared shift of `email` on Monday, marked for removal."""
        self._seed(sid, email, **{"timezone": self._team_zone(), **more})
        self.assertTrue(self.client.delete(f"/timeclock/schedule/{sid}").json()["pending"])
        return sid

    def _dropped_on_monday(self, **more):
        """A live draft of Ana's, same times, dragged from Tuesday onto Monday; the row it landed as."""
        draft = self._add(ANA, day=TUE, **more)
        return self._move(draft, ANA, MON)["shift"]

    def test_a_shift_a_weather_call_touched_is_never_the_same_shift(self):
        for i, marks in enumerate(({"weather_status": "cancelled"},
                                   {"weather_status": "delayed", "original_start_hhmm": "07:00"},
                                   {"original_work_date": "2027-01-03"},
                                   {"weather_decision_id": "call-1"})):
            self.setUp()
            sid = self._removing(f"wx-{i}", **marks)
            landed = self._dropped_on_monday()
            self.assertNotEqual(landed["id"], sid, marks)            # a draft of its own, as before the review
            self.assertEqual((landed["weatherStatus"], landed["published"], landed["paidMin"] > 0),
                             ("", False, True), marks)
            self.assertEqual(sorted((r.published, r.pending_delete) for r in self._rows(work_date=MON)),
                             [(0, 0), (1, 1)], marks)
            out = self._share(MON, TUE, reason="ok")
            self.assertEqual((out["added"], out["removed"]), (1, 1), marks)
            row, = self._rows(employee_email=ANA)
            self.assertEqual((row.id, row.weather_status or "", row.published), (landed["id"], "", 1), marks)

    def test_a_weather_touched_shift_that_is_moved_lands_as_a_draft_too(self):
        sid = self._removing()
        self._seed("wx-moved", ANA, day=TUE, weather_status="delayed", original_start_hhmm="07:00",
                   timezone=self._team_zone())
        landed = self._move("wx-moved", ANA, MON)["shift"]
        self.assertNotEqual(landed["id"], sid)
        self.assertEqual(self._row(sid).pending_delete, 1)

    def test_another_team_zone_jobsite_or_person_is_another_shift(self):
        cases = (("team", {"group_id": OTHER}, {}),
                 ("time zone", {"timezone": "America/New_York"}, {}),
                 ("jobsite", {"jobsite": "site-yard"}, {}),
                 ("person", {}, {"email": BEN}))
        for what, differs, whose in cases:
            self.setUp()
            sid = self._removing(**differs, **whose)
            landed = self._dropped_on_monday()
            self.assertNotEqual(landed["id"], sid, what)
            was = self._row(sid)
            self.assertEqual((was.published, was.pending_delete, was.pending_json or ""), (1, 1, ""), what)
            self.assertEqual(len(self._rows(work_date=MON)), 2, what)
        # ...and with all of them the same it IS the same shift (the cases above differ in one thing each).
        self.setUp()
        sid = self._removing()
        self.assertEqual(self._dropped_on_monday()["id"], sid)

    def test_another_day_is_another_shift(self):
        sid = self._removing()
        draft = self._add(ANA, day=TUE)
        landed = self._move(draft, ANA, "2027-01-06")["shift"]
        self.assertNotEqual(landed["id"], sid)
        self.assertEqual(self._row(sid).pending_delete, 1)

    def test_break_note_color_activities_and_type_come_back_as_an_edit(self):
        # The fields an unshared edit can hold are carried, never compared.
        sid = self._removing(shift_id="rv-day", label="Gate")
        acts = [{"start": "12:00", "end": "12:30", "label": "Lunch", "paid": False}]
        back = self._dropped_on_monday(label="Yard", note="bring keys", color="#112233", activities=acts)
        self.assertEqual((back["id"], back["hasChanges"], back["label"], back["note"], back["ownColor"],
                          back["breakMin"], back["shiftId"]), (sid, True, "Yard", "bring keys", "#112233", 30, ""))
        row = self._row(sid)
        self.assertEqual((row.label, row.note or "", row.color or "", row.shift_id, row.break_min or 0),
                         ("Gate", "", "", "rv-day", 0))               # what staff see is untouched
        out = self._share(MON, TUE, reason="ok")
        self.assertEqual((out["updated"], out["added"], out["removed"]), (1, 0, 0))

    def test_an_open_shift_moved_away_and_back(self):
        sid = self._add("", group_id=CREW, open_slots=2)
        self._share(MON)
        away = self._move(sid, "", TUE)["shift"]["id"]
        back = self._move(away, "", MON)["shift"]
        self.assertEqual((back["id"], back["openSlots"], back["pendingDelete"]), (sid, 2, False))
        self.assertEqual(self._unshared(), 0)

    def test_a_copy_dropped_on_a_shift_being_removed_keeps_that_shift(self):
        sid = self._add(ANA)
        other = self._add(ANA, day=TUE)
        self._share(MON, TUE)
        self.assertEqual(self.client.delete(f"/timeclock/schedule/{sid}").json()["pending"], True)
        out = self._move(other, ANA, MON, duplicate=True)
        self.assertEqual((out["shift"]["id"], out["moved"]), (sid, False))
        self.assertEqual([(r.work_date, r.published, r.pending_delete) for r in self._rows(employee_email=ANA)],
                         [(MON, 1, 0), (TUE, 1, 0)])
        self.assertEqual(self._unshared(), 0)


# ── 4. A manager assigns an open shift ───────────────────────────────────────
class AssignOpenTests(_Base):
    def _open(self, slots=1, **more):
        return self._seed(f"open-{slots}-{len(more)}", "", open_slots=slots, **more)

    def _ask(self, rid, who, shift_id):
        db = database.SessionLocal()
        try:
            db.add(models.ShiftRequest(id=rid, kind="open", status="pending_manager", requester_email=who,
                                       shift_id=shift_id, shift_date=MON, shift_start="08:30", shift_end="17:00",
                                       created_at="2026-12-20T00:00:00"))
            db.add(models.NexusNotification(id=f"ask-{rid}", type="custom_alert", recipient=ADMIN,
                                            title=sr.APPROVE_ASK, body="x", ref_id=f"{sr.REF_PREFIX}{rid}",
                                            actioned=False, read_by="", created_at="2026-12-20T00:00:00"))
            db.commit()
        finally:
            db.close()
        return rid

    def _request(self, rid):
        db = database.SessionLocal()
        try:
            r = db.query(models.ShiftRequest).filter(models.ShiftRequest.id == rid).first()
            ask = db.query(models.NexusNotification).filter(models.NexusNotification.id == f"ask-{rid}").first()
            return r.status, r.decision_note, r.decided_by, bool(ask.actioned)
        finally:
            db.close()

    def _assign(self, sid, who):
        return self.client.post(f"/timeclock/schedule/{sid}/assign", json={"employee_email": who})

    def test_the_last_slot_ends_the_requests_and_tells_who_asked(self):
        sid = self._open(1)
        self._ask("rq-ben", BEN, sid)
        r = self._assign(sid, ANA)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNone(self._row(sid))
        self.assertEqual(self._request("rq-ben"), ("declined", sr.ASSIGNED_NOTE, ADMIN, True))
        self.assertIn("A manager filled the open shift", self._bells(BEN)["Shift Request Declined"])
        # Nothing left for a decider to trip over.
        self.assertEqual(self.client.get("/timeclock/shift-requests").json()["pending"], [])

    def test_slots_left_keep_the_other_requests_and_close_the_assignees_own(self):
        sid = self._open(2)
        self._ask("rq-ana", ANA, sid)
        self._ask("rq-ben", BEN, sid)
        r = self._assign(sid, ANA)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(sid).open_slots, 1)
        self.assertEqual(self._request("rq-ben")[0], "pending_manager")          # still possible
        self.assertEqual(self._request("rq-ana"), ("cancelled", sr.ASSIGNED_YOU_NOTE, ADMIN, True))
        said = self._bells(ANA)["Shift Request Closed"]
        self.assertIn("01/04/2027 8:30 AM - 5:00 PM", said)
        self.assertIn("once the schedule is shared", said)
        self.assertNotIn("Shift Request Declined", self._bells(BEN))

    def test_an_unshared_edit_is_what_gets_assigned(self):
        sid = self._open(1)
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={
            "employee_email": "", "work_date": MON, "start_hhmm": "10:00", "end_hhmm": "18:00", "open_slots": 3,
            "label": "Late"})
        self.assertEqual(r.status_code, 200, r.text)
        got = self._assign(sid, ANA)
        self.assertEqual(got.status_code, 200, got.text)
        self.assertEqual((got.json()["start"], got.json()["end"], got.json()["label"]), ("10:00", "18:00", "Late"))
        self.assertEqual(self._row(sid).start_hhmm, "08:30")         # what staff see is untouched until Share
        left = self._row(sid)                                        # the scheduler saw 3 slots: 2 are left
        self.assertIsNotNone(left)
        self.assertEqual((left.open_slots, json.loads(left.pending_json)["openSlots"]), (0, 2))
        grid = self.client.get(f"/timeclock/schedule?start={MON}&end={MON}").json()
        self.assertEqual([s["openSlots"] for s in grid["openShifts"]], [2])
        self._share(MON, reason="ok")
        self.assertEqual((self._row(sid).open_slots, self._row(sid).start_hhmm), (2, "10:00"))

    # ── an unshared edit to the slot count stays an unshared edit ──────────
    def _edited(self, shared, to, **more):
        """A shared open shift with `shared` slots and an unshared edit to `to`; Ben has asked for it."""
        sid = self._open(shared)
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": "", "work_date": MON,
                                                                  "open_slots": to, **more})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row(sid).open_slots, shared)          # staff still see the shared count
        self._ask("rq-ben", BEN, sid)
        got = self._assign(sid, ANA)
        self.assertEqual(got.status_code, 200, got.text)
        self.assertEqual([(r.published, r.open_slots) for r in self._rows(employee_email=ANA)], [(0, 0)])
        return sid

    def _state(self, sid):
        row = self._row(sid)
        if row is None:
            return None
        pend = json.loads(row.pending_json) if row.pending_json else {}
        return row.published, row.open_slots, row.pending_delete, pend.get("openSlots")

    def test_a_cut_not_shared_yet_never_takes_the_shift_from_staff(self):
        # Staff see 2 slots; the scheduler cut it to 1 and has not shared that. Assigning the one they see
        # used to delete the shared shift and decline Ben - with nothing shared.
        sid = self._edited(2, 1)
        self.assertEqual(self._state(sid), (1, 1, 1, None))          # one slot left for staff, marked for removal
        self.assertEqual(self._request("rq-ben")[0], "pending_manager")
        self.assertEqual(self._bells(BEN), {})
        # Discard brings it back as staff see it...
        self.assertEqual(self.client.post(f"/timeclock/schedule/{sid}/discard").status_code, 200)
        self.assertEqual(self._state(sid), (1, 1, 0, None))
        self.assertEqual(self._request("rq-ben")[0], "pending_manager")
        # ...and marked again and shared, the removal is told like any other.
        self.assertTrue(self.client.delete(f"/timeclock/schedule/{sid}").json()["pending"])
        out = self._share(MON, reason="ok")
        self.assertEqual((out["removed"], out["requestsCancelled"]), (1, 1))
        self.assertIsNone(self._row(sid))
        self.assertEqual(self._request("rq-ben")[0], "cancelled")
        self.assertIn("Shift Request Canceled", self._bells(BEN))

    def test_a_cut_with_slots_left_drops_both_counts(self):
        sid = self._edited(3, 2)
        self.assertEqual(self._state(sid), (1, 2, 0, 1))
        self.assertEqual((self._request("rq-ben")[0], self._bells(BEN)), ("pending_manager", {}))
        self._share(MON, reason="ok")
        self.assertEqual(self._state(sid), (1, 1, 0, None))          # the edit, as it now stands, is what was shared

    def test_slots_added_and_a_shared_one_left_drops_both_counts(self):
        sid = self._edited(2, 3)
        self.assertEqual(self._state(sid), (1, 1, 0, 2))
        self.assertEqual((self._request("rq-ben")[0], self._bells(BEN)), ("pending_manager", {}))

    def test_slots_added_and_the_last_shared_one_ends_the_requests(self):
        # Staff see 1 slot; 3 are waiting to be shared. The one staff could ask for is used up: Ben is told
        # now - not left with a request that could only be declined - and the shift stays for the other two.
        sid = self._edited(1, 3)
        self.assertEqual(self._state(sid), (1, 0, 0, 2))
        self.assertEqual(self._request("rq-ben"), ("declined", sr.ASSIGNED_NOTE, ADMIN, True))
        self.assertIn("A manager filled the open shift", self._bells(BEN)["Shift Request Declined"])
        d = self.client.post("/timeclock/shift-requests/rq-ben/decide", json={"approve": True})
        self.assertEqual((d.status_code, d.json()["detail"]), (409, "This request is not waiting on a manager."))
        # The next two go out of the unshared count; the last takes the shift with it.
        self.assertEqual(self._assign(sid, BEN).status_code, 200)
        self.assertEqual(self._state(sid), (1, 0, 0, 1))
        self.assertEqual(self._assign(sid, CAL).status_code, 200)
        self.assertIsNone(self._row(sid))

    def test_an_edit_that_keeps_the_count_goes_with_the_last_slot_as_before(self):
        sid = self._edited(1, 1, label="Gate")
        self.assertIsNone(self._row(sid))
        self.assertEqual(self._request("rq-ben")[0], "declined")
        self.assertEqual(self._rows(employee_email=ANA)[0].label, "Gate")

    # ── one lock order: the requests about a shift, then the shift ─────────
    def test_assign_locks_the_requests_before_the_shift(self):
        sid = self._open(1)
        self._ask("rq-ben", BEN, sid)
        r, locks = _lock_reads(lambda: self._assign(sid, ANA))
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([t for t, _ in locks], ["shift_requests", "scheduled_shifts"], locks)
        self.assertIn("ORDER BY shift_requests.id", locks[0][1])     # every pending ask, in one stable order

    def test_approve_locks_every_request_about_the_shift_before_the_shift(self):
        db = database.SessionLocal()
        try:
            db.add(models.NexusSetting(key=sr._settings_key(""), value=json.dumps({"openShifts": True})))
            db.commit()
        finally:
            db.close()
        sid = self._open(1)
        self._ask("rq-ana", ANA, sid)
        self._ask("rq-ben", BEN, sid)
        r, locks = _lock_reads(lambda: self.client.post("/timeclock/shift-requests/rq-ben/decide",
                                                        json={"approve": True, "force": True}))
        self.assertEqual(r.status_code, 200, r.text)
        order = [t for t, _ in locks]
        self.assertEqual(order[0], "shift_requests", locks)
        first = locks[0][1]
        self.assertIn("ORDER BY shift_requests.id", first)
        self.assertIn("shift_requests.shift_id IN", first)           # not only its own request: all of them
        self.assertLess(order.index("shift_requests"), order.index("scheduled_shifts"))
        self.assertEqual((self._request("rq-ben")[0], self._request("rq-ana")[0]), ("approved", "declined"))

    def test_whoever_comes_second_gets_a_plain_refusal(self):
        db = database.SessionLocal()
        try:
            db.add(models.NexusSetting(key=sr._settings_key(""), value=json.dumps({"openShifts": True})))
            db.commit()
        finally:
            db.close()
        # Assign first: the approval that follows is refused in words.
        sid = self._open(1)
        self._ask("rq-ben", BEN, sid)
        self.assertEqual(self._assign(sid, ANA).status_code, 200)
        d = self.client.post("/timeclock/shift-requests/rq-ben/decide", json={"approve": True, "force": True})
        self.assertEqual((d.status_code, d.json()["detail"]), (409, "This request is not waiting on a manager."))
        # Approve first: the assign that follows finds the slot gone.
        other = self._seed("open-second", "", day=TUE, open_slots=1)
        db = database.SessionLocal()
        try:
            db.add(models.ShiftRequest(id="rq-cal", kind="open", status="pending_manager", requester_email=BEN,
                                       shift_id=other, shift_date=TUE, shift_start="08:30", shift_end="17:00",
                                       created_at="2026-12-20T00:00:00"))
            db.commit()
        finally:
            db.close()
        d = self.client.post("/timeclock/shift-requests/rq-cal/decide", json={"approve": True, "force": True})
        self.assertEqual(d.status_code, 200, d.text)
        late = self._assign(other, ANA)
        self.assertEqual((late.status_code, late.json()["detail"]), (404, "Shift not found"))

    def test_a_slot_being_removed_is_not_handed_out(self):
        sid = self._open(1)
        self.assertTrue(self.client.delete(f"/timeclock/schedule/{sid}").json()["pending"])
        r = self._assign(sid, ANA)
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (400, "This shift is being removed - discard that change first."))
        self.assertEqual(self._rows(employee_email=ANA), [])


# ── 5. A team's second scheduler ─────────────────────────────────────────────
class CoSchedulerTests(_Base):
    def _post_open(self):
        self._as(MIA)
        return self._add("", group_id=CREW, open_slots=2)

    def test_the_second_scheduler_sees_edits_assigns_and_shares_the_teams_open_shift(self):
        sid = self._post_open()
        self._as(NOAH)
        grid = self.client.get(f"/timeclock/schedule?start={MON}&end={MON}").json()
        mine, = [s for s in grid["openShifts"] if s["id"] == sid]
        self.assertTrue(mine["canEdit"])
        self.assertEqual(grid["unsharedCount"], 1)
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": "", "work_date": MON,
                                                                  "label": "Gate"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.client.post(f"/timeclock/schedule/{sid}/assign",
                                          json={"employee_email": ANA}).status_code, 200)
        out = self._share(MON, reason="ok")
        self.assertEqual(out["published"], 2)                       # the open shift and Ana's
        self.assertEqual(self._row(sid).published, 1)

    def test_a_manager_who_does_not_schedule_the_team_is_still_refused(self):
        sid = self._post_open()
        self._seed("otis-open", "", group_id=OTHER, open_slots=1, created_by=OTIS, published=0)
        self._as(OTIS)
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": "", "work_date": MON,
                                                                  "label": "Mine now"})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], "Outside your team")    # not on his screen: nothing more is said
        self.assertEqual(self.client.delete(f"/timeclock/schedule/{sid}").status_code, 403)
        self.assertEqual(self._share(MON)["published"], 1)          # his own slot only
        self.assertEqual((self._row(sid).published, self._row("otis-open").published), (0, 1))
        # ...and the crew's second scheduler has no say over another team's slot.
        self._seed("otis-open-2", "", day=TUE, group_id=OTHER, open_slots=1, created_by=OTIS, published=0)
        self._as(NOAH)
        self.assertEqual(self.client.delete("/timeclock/schedule/otis-open-2").status_code, 403)
        r = self.client.post("/timeclock/schedule/otis-open-2/assign", json={"employee_email": ANA})
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (403, "This open shift was posted by another manager for a team you do not schedule."))

    def test_an_open_shift_on_no_team_stays_its_posters(self):
        self._seed("loose", "", group_id="", open_slots=1, created_by=MIA, published=0)
        self._as(NOAH)
        self.assertEqual(self.client.delete("/timeclock/schedule/loose").status_code, 403)
        self._as(MIA)
        self.assertEqual(self.client.delete("/timeclock/schedule/loose").status_code, 200)


# ── 6. Refusals that name the person and the day ─────────────────────────────
class RefusalWordsTests(_Base):
    def test_a_duplicate_names_the_person_the_day_and_the_times(self):
        self._add(ANA)
        r = self.client.post("/timeclock/schedule", json={"employee_email": ANA, "work_date": MON,
                                                          "start_hhmm": "08:30", "end_hhmm": "17:00"})
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (409, "Ana Santos is already on the schedule for 01/04/2027, 8:30 AM - 5:00 PM."))

    def test_a_duplicate_open_shift_says_so(self):
        self._add("", group_id=CREW, open_slots=1)
        r = self.client.post("/timeclock/schedule", json={"employee_email": "", "work_date": MON, "group_id": CREW,
                                                          "start_hhmm": "08:30", "end_hhmm": "17:00"})
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (409, "That team already has an open shift on the schedule for 01/04/2027, 8:30 AM - 5:00 PM."))

    def test_the_display_name_wins_as_on_the_grid(self):
        db = database.SessionLocal()
        try:
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == ANA).update(
                {"display_name": "Ana Maria Santos"})
            db.commit()
        finally:
            db.close()
        self._add(ANA)
        r = self.client.post("/timeclock/schedule", json={"employee_email": ANA, "work_date": MON,
                                                          "start_hhmm": "08:30", "end_hhmm": "17:00"})
        self.assertTrue(r.json()["detail"].startswith("Ana Maria Santos is already"), r.text)

    def _on_cals_team(self, who=MIA):
        """`who` is ON Cal's team: reads it on the planner, schedules nobody on it."""
        db = database.SessionLocal()
        try:
            db.add(models.ShiftGroupMember(id=f"m-other-{who}", group_id=OTHER, employee_email=who))
            db.commit()
        finally:
            db.close()

    def _place(self, email, day=MON):
        return self.client.post("/timeclock/schedule", json={"employee_email": email, "work_date": day,
                                                             "start_hhmm": "08:30", "end_hhmm": "17:00"})

    def test_someone_the_caller_may_see_is_named(self):
        self._on_cals_team()
        self._as(MIA)
        r = self._place(CAL)
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (403, "Outside your team - Cal Ortiz is not someone you can schedule."))

    def test_someone_out_of_reach_is_not_named_and_nothing_is_said_back(self):
        self._as(MIA)                                                # Cal is on no team of hers
        for email in (CAL, "nobody.at.all@greensglobal.com", "x@elsewhere.example"):
            r = self._place(email)
            self.assertEqual((r.status_code, r.json()["detail"]), (403, "Outside your team"), email)
        # The same for a shift by its id: no name, no day.
        sid = self._seed("cal-far", CAL, group_id=OTHER)
        for call in (lambda: self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": CAL,
                                                                                   "work_date": MON}),
                     lambda: self.client.delete(f"/timeclock/schedule/{sid}"),
                     lambda: self.client.post(f"/timeclock/schedule/{sid}/discard"),
                     lambda: self.client.post(f"/timeclock/schedule/{sid}/move",
                                              json={"employee_email": CAL, "work_date": TUE})):
            r = call()
            self.assertEqual((r.status_code, r.json()["detail"]), (403, "Outside your team"))

    def test_an_open_shift_names_its_day_only_on_the_callers_own_screen(self):
        sid = self._seed("crew-open", "", open_slots=1, created_by=MIA)
        edit = {"employee_email": "", "work_date": MON, "label": "Mine now"}
        self._as(OTIS)                                               # nobody of his is on the crew
        r = self.client.patch(f"/timeclock/schedule/{sid}", json=edit)
        self.assertEqual((r.status_code, r.json()["detail"]), (403, "Outside your team"))
        db = database.SessionLocal()
        try:                                                         # Ben reports to Otis: the crew is on his screen
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == BEN).update(
                {"manager_email": OTIS})
            db.commit()
        finally:
            db.close()
        r = self.client.patch(f"/timeclock/schedule/{sid}", json=edit)
        self.assertEqual((r.status_code, r.json()["detail"]),
                         (403, "Outside your team - the open shift on 01/04/2027 was posted by another manager "
                               "for a team you do not schedule."))

    def test_someone_elses_shift_names_whose_and_when(self):
        sid = self._seed("cal-1", CAL, group_id=OTHER)
        self._on_cals_team()
        self._as(MIA)
        want = (403, "Outside your team - Cal Ortiz's shift on 01/04/2027 is not yours to change.")
        r = self.client.patch(f"/timeclock/schedule/{sid}", json={"employee_email": CAL, "work_date": MON})
        self.assertEqual((r.status_code, r.json()["detail"]), want)
        for call in (lambda: self.client.delete(f"/timeclock/schedule/{sid}"),
                     lambda: self.client.post(f"/timeclock/schedule/{sid}/discard"),
                     lambda: self.client.post(f"/timeclock/schedule/{sid}/move",
                                              json={"employee_email": CAL, "work_date": TUE})):
            r = call()
            self.assertEqual((r.status_code, r.json()["detail"]), want)


# ── 7. A double submit ───────────────────────────────────────────────────────
class _FakeSession:
    """A session that says it is on Postgres and keeps what it was sent."""

    def __init__(self, dialect="postgresql"):
        self.sent = []
        self._dialect = dialect

    def get_bind(self):
        return type("Bind", (), {"dialect": type("Dialect", (), {"name": self._dialect})()})()

    def execute(self, statement, params=None):
        self.sent.append((str(statement), dict(params or {})))


class SlotLockTests(_Base):
    def test_postgres_takes_a_transaction_lock_keyed_on_the_person_and_day(self):
        db = _FakeSession()
        tc._lock_shift_day(db, " Ana@Greensglobal.com ", "2027-01-04")
        tc._lock_shift_day(db, "", "2027-01-04", "crew-1")
        self.assertEqual(db.sent, [
            ("select pg_advisory_xact_lock(hashtext(:k))", {"k": "shift-day:ana@greensglobal.com:2027-01-04"}),
            ("select pg_advisory_xact_lock(hashtext(:k))", {"k": "shift-day:open:crew-1:2027-01-04"})])

    def test_sqlite_sends_nothing(self):
        db = _FakeSession("sqlite")
        tc._lock_shift_day(db, ANA, MON)
        self.assertEqual(db.sent, [])

    def test_create_move_and_assign_lock_before_they_check_for_a_duplicate(self):
        order = []
        lock, dup = tc._lock_shift_day, tc._dup_check

        def spy_lock(db, email, day, group_id=""):
            order.append(("lock", email, day, group_id))
            return lock(db, email, day, group_id)

        def spy_dup(db, email, day, start, end, exclude_id="", group_id=""):
            order.append(("dup", email, day))
            return dup(db, email, day, start, end, exclude_id=exclude_id, group_id=group_id)

        tc._lock_shift_day, tc._dup_check = spy_lock, spy_dup
        try:
            sid = self._add(ANA)
            self.client.post(f"/timeclock/schedule/{sid}/move", json={"employee_email": ANA, "work_date": TUE})
            open_id = self._add("", group_id=CREW, open_slots=1)
            r = self.client.post(f"/timeclock/schedule/{open_id}/assign", json={"employee_email": BEN})
            self.assertEqual(r.status_code, 200, r.text)
            moved = self._rows(employee_email=ANA)[0].id
            r = self.client.patch(f"/timeclock/schedule/{moved}", json={
                "employee_email": ANA, "work_date": TUE, "start_hhmm": "09:00", "end_hhmm": "17:00"})
            self.assertEqual(r.status_code, 200, r.text)
        finally:
            tc._lock_shift_day, tc._dup_check = lock, dup
        self.assertEqual(order, [("lock", ANA, MON, CREW), ("dup", ANA, MON),
                                 ("lock", ANA, TUE, CREW), ("dup", ANA, TUE),
                                 ("lock", "", MON, CREW), ("dup", "", MON),
                                 ("lock", BEN, MON, ""), ("dup", BEN, MON),
                                 ("lock", ANA, TUE, CREW), ("dup", ANA, TUE)])       # the edit


class _Refused(Exception):
    """What psycopg2 raises for FOR UPDATE NOWAIT on a row someone holds."""
    pgcode = "55P03"


class BulkWriterLockTests(_Base):
    def _nowait_reads(self, call):
        r, locks = _lock_reads(call)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json(), [sql for table, sql in locks if table == "scheduled_shifts" and "NOWAIT" in sql]

    def test_clear_discard_fill_and_copy_lock_the_rows_they_change(self):
        span = {"start_date": MON, "end_date": MON}
        self._seed("d1", ANA, published=0)
        out, locked = self._nowait_reads(lambda: self.client.post("/timeclock/schedule/clear", json=span))
        self.assertEqual((out["removed"], len(locked)), (1, 1), locked)
        self._seed("d2", ANA)
        self.client.delete("/timeclock/schedule/d2")
        out, locked = self._nowait_reads(lambda: self.client.post("/timeclock/schedule/discard-all", json=span))
        self.assertEqual((out["discarded"], len(locked)), (1, 1), locked)
        self.client.delete("/timeclock/schedule/d2")
        out, locked = self._nowait_reads(lambda: self.client.post(
            "/timeclock/schedule/discard-all", json={**span, "include_drafts": True}))
        self.assertEqual((out["discarded"], len(locked)), (1, 1), locked)
        out, locked = self._nowait_reads(lambda: self.client.post("/timeclock/schedule/bulk", json={
            **span, "emails": [ANA], "start_hhmm": "10:00", "end_hhmm": "18:00", "overwrite": True,
            "skip_holidays": False}))
        self.assertEqual((out["replaced"], len(locked)), (1, 1), locked)
        self._seed("d3", ANA, day="2027-01-11")
        out, locked = self._nowait_reads(lambda: self.client.post("/timeclock/schedule/copy", json={
            "source_start": MON, "source_end": MON, "target_start": "2027-01-11", "overwrite": True,
            "skip_holidays": False}))
        self.assertEqual((out["replaced"], len(locked)), (1, 1), locked)
        self.assertIn("scheduled_shifts.id IN", locked[0])           # the day it lands on - not the whole range
        # A fill or a copy that replaces nothing locks nothing.
        _, locked = self._nowait_reads(lambda: self.client.post("/timeclock/schedule/bulk", json={
            "start_date": TUE, "end_date": TUE, "emails": [BEN], "start_hhmm": "10:00", "end_hhmm": "18:00",
            "overwrite": True, "skip_holidays": False}))
        self.assertEqual(locked, [])

    def test_a_row_someone_else_holds_is_a_409_and_nothing_is_changed(self):
        from fastapi import HTTPException
        from sqlalchemy.exc import OperationalError

        class Held:
            def __init__(self, orig):
                self.orig = orig

            def with_for_update(self, **kw):
                assert kw == {"nowait": True}, kw
                return self

            def all(self):
                raise OperationalError("select ... for update nowait", {}, self.orig)

        class Db:
            rolled_back = 0

            def rollback(self):
                self.rolled_back += 1

        db = Db()
        with self.assertRaises(HTTPException) as got:
            tc._locked_now(db, Held(_Refused()))
        self.assertEqual((got.exception.status_code, got.exception.detail, db.rolled_back), (409, tc.SCHEDULE_BUSY, 1))
        other = Exception("the connection dropped")
        with self.assertRaises(OperationalError):                    # anything else is not swallowed
            tc._locked_now(db, Held(other))
        self.assertEqual(db.rolled_back, 1)

    def _meanwhile(self, change):
        """Run `change` in a session of its own after the route has read its rows and before it locks them -
        what a Share or an edit by someone else in that moment would do."""
        real = tc._lock_rows

        def lock_rows(db, rows):
            if not lock_rows.done:
                lock_rows.done = True
                other = database.SessionLocal()
                try:
                    change(other)
                    other.commit()
                finally:
                    other.close()
            return real(db, rows)
        lock_rows.done = False
        tc._lock_rows = lock_rows
        self.addCleanup(setattr, tc, "_lock_rows", real)

    def test_a_draft_shared_while_clear_was_reading_is_marked_not_deleted(self):
        sid = self._seed("race-1", ANA, published=0)
        self._meanwhile(lambda db: db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid)
                        .update({"published": 1}))
        r = self.client.post("/timeclock/schedule/clear", json={"start_date": MON, "end_date": MON})
        self.assertEqual((r.status_code, r.json()), (200, {"removed": 0, "pending": 1}), r.text)
        row = self._row(sid)
        self.assertEqual((row.published, row.pending_delete), (1, 1))  # staff keep it until the removal is shared

    def test_a_shift_gone_while_a_fill_was_reading_leaves_the_day_free(self):
        sid = self._seed("race-2", ANA)
        self._meanwhile(lambda db: db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).delete())
        r = self.client.post("/timeclock/schedule/bulk", json={
            "start_date": MON, "end_date": MON, "emails": [ANA], "start_hhmm": "10:00", "end_hhmm": "18:00",
            "overwrite": True, "skip_holidays": False})
        self.assertEqual((r.status_code, r.json()["created"], r.json()["replaced"]), (200, 1, 0), r.text)
        self.assertEqual([(x.start_hhmm, x.published) for x in self._rows(employee_email=ANA)], [("10:00", 0)])

    def test_an_edit_shared_while_discard_was_reading_is_not_undone(self):
        sid = self._seed("race-3", ANA, pending_json=json.dumps({
            "shiftId": "", "start": "10:00", "end": "18:00", "label": "", "note": "", "openSlots": 0,
            "breakMin": 0, "activities": [], "color": ""}))
        self._meanwhile(lambda db: db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid)
                        .update({"start_hhmm": "10:00", "end_hhmm": "18:00", "pending_json": ""}))
        r = self.client.post("/timeclock/schedule/discard-all", json={"start_date": MON, "end_date": MON})
        self.assertEqual((r.status_code, r.json()), (200, {"discarded": 0}), r.text)
        self.assertEqual(self._row(sid).start_hhmm, "10:00")


# ── 8. The week read ─────────────────────────────────────────────────────────
class WeekReadTests(_Base):
    def setUp(self):
        super().setUp()
        db = database.SessionLocal()
        try:
            for cid in ("co-1", "co-2"):
                db.add(models.HrEntity(id=cid, name=cid))
            for i, em in enumerate((ANA, BEN, CAL, MIA, NOAH)):
                db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == em).update(
                    {"company": "co-1" if i % 2 else "co-2", "manager_email": MIA if em in (ANA, BEN) else ""})
            db.add(models.ShiftAvailabilityPref(employee_email=ANA, preferred_hours_week=30, max_hours_week=8))
            for em in (ANA, BEN, CAL):
                for d in WEEK:
                    db.add(models.ScheduledShift(id=f"wk-{em}-{d}", employee_email=em, work_date=d, shift_id="rv-day",
                                                 start_hhmm="08:30", end_hhmm="17:00", label="", note="",
                                                 published=1, group_id=CREW if em != CAL else OTHER,
                                                 created_by=ADMIN, created_at="2026-12-01T00:00:00"))
            db.commit()
        finally:
            db.close()

    def _week(self, who):
        self._as(who)
        url = f"/timeclock/schedule?start={WEEK[0]}&end={WEEK[-1]}"
        self.assertEqual(self.client.get(url).status_code, 200)     # warm the process caches
        r, seen = self._counted(lambda: self.client.get(url))
        self.assertEqual(r.status_code, 200, r.text)
        return r.json(), seen

    def test_an_administrators_week_is_pinned(self):
        body, seen = self._week(ADMIN)
        tables = _tables(seen)
        # 36 before 12/29/2026; 32 after. The number may go down, never up without a reason.
        self.assertLessEqual(len(seen), 32, tables)
        self.assertEqual(tables.get(("SELECT", "nexus_settings")), 4, tables)   # tenant, two companies, last shared
        self.assertLessEqual(tables.get(("SELECT", "shift_groups"), 0), 2, tables)
        self.assertEqual(tables.get(("SELECT", "shift_availability_prefs")), 1, tables)
        self.assertEqual(len(body["scheduled"]), 15)

    def test_a_scheduling_managers_week_is_pinned(self):
        body, seen = self._week(MIA)
        tables = _tables(seen)
        # 46 before 12/29/2026; 38 after.
        self.assertLessEqual(len(seen), 38, tables)
        self.assertLessEqual(tables.get(("SELECT", "hr_entities"), 0), 3, tables)
        self.assertEqual({s["email"] for s in body["scheduled"]}, {ANA, BEN})
        crew, = [g for g in body["groups"] if g["id"] == CREW]
        self.assertTrue(crew["canEdit"])                             # named Scheduler: unchanged
        self.assertFalse(body["canConfigure"])

    def test_the_week_does_not_grow_with_the_team(self):
        _, small = self._week(ADMIN)
        db = database.SessionLocal()
        try:
            for i in range(30):
                em = f"rv.q{i}@greensglobal.com"
                db.add(models.NexusEmployee(id=f"emp-q{i}", first_name=f"Q{i}", last_name="Lee", work_email=em,
                                            status="active", deleted_at="", company="co-1"))
                db.add(models.ShiftGroupMember(id=f"m-q{i}", group_id=CREW, employee_email=em))
                for d in WEEK:
                    db.add(models.ScheduledShift(id=f"wk-q{i}-{d}", employee_email=em, work_date=d,
                                                 start_hhmm="08:30", end_hhmm="17:00", published=1, group_id=CREW,
                                                 created_by=ADMIN, created_at="2026-12-01T00:00:00"))
            db.commit()
        finally:
            db.close()
        _, big = self._week(ADMIN)
        self.assertLessEqual(len(big), len(small), _tables(big))

    def test_the_rules_still_warn_from_the_reads_the_grid_hands_them(self):
        # Ana set her own cap at 8 hours a week and works five 8-hour days.
        body, _ = self._week(ADMIN)
        mine = [s for s in body["scheduled"] if s["email"] == ANA]
        self.assertTrue(any("cap" in " ".join(s.get("ruleWarnings") or []).lower()
                            or "most" in " ".join(s.get("ruleWarnings") or []).lower() for s in mine),
                        [s.get("ruleWarnings") for s in mine])
        # ...and exactly what the rules say when they read everything themselves.
        db = database.SessionLocal()
        try:
            alone = shift_rules.rule_warnings(db, [ANA, BEN, CAL], WEEK[0], WEEK[-1])
        finally:
            db.close()
        self.assertEqual({s["id"]: s.get("ruleWarnings") or [] for s in body["scheduled"]},
                         {s["id"]: alone.get(s["id"], []) for s in body["scheduled"]})

    def test_a_settings_reader_asks_once_and_a_save_still_reads_fresh(self):
        db = database.SessionLocal()
        try:
            _, seen = self._counted(lambda: [sr.get_settings(db, "co-1", memo=True) for _ in range(5)])
            self.assertEqual(len(seen), 2, seen)                    # the tenant row and the company's
            got = sr.get_settings(db, memo=True)
            got["weekStart"] = "changed by the caller"              # a copy: the next reader is not affected
            self.assertEqual(sr.get_settings(db, memo=True)["weekStart"], "monday")
            _, seen = self._counted(lambda: [sr.get_settings(db) for _ in range(3)])
            self.assertEqual(len(seen), 3, seen)                    # without memo: every call reads
        finally:
            db.close()


# ── the second review (12/29/2026) ──────────────────────────────────────────
def _edit_json(slots):
    return json.dumps({"shiftId": "", "start": "08:30", "end": "17:00", "label": "", "note": "", "openSlots": slots,
                       "breakMin": 0, "activities": [], "color": ""})


class SecondReviewTests(_Base):
    """Found by reviewing the fixes above. The races themselves were run on a
    real Postgres; what SQLite can show of each is pinned here."""

    def _held(self, call):
        """`call(db, id)` on a session that read a draft BEFORE a Share published it."""
        sid = self._add(ANA)
        db = database.SessionLocal()
        try:
            kept = db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
            self.assertEqual(kept.published, 0)
            db.commit()                       # the read is over; SQLite would hold the file otherwise
            db.expire_on_commit = False
            kept = db.query(models.ScheduledShift).filter(models.ScheduledShift.id == sid).first()
            db.connection().connection.commit()
            self._share(MON)
            call(db, sid)
        finally:
            db.close()
        return sid

    def _user(self):
        return {"email": ADMIN, "role": "administrator", "level": 4, "name": "Ada Lee"}

    def test_a_remove_that_read_the_draft_before_it_was_shared_marks_it_and_never_deletes_it(self):
        sid = self._held(lambda db, i: tc.delete_scheduled(i, user=self._user(), db=db))
        self.assertIsNotNone(self._row(sid))
        self.assertEqual((self._row(sid).published, self._row(sid).pending_delete), (1, 1))

    def test_an_edit_that_read_the_draft_before_it_was_shared_waits_as_an_edit(self):
        sid = self._held(lambda db, i: tc.update_scheduled(i, tc.ScheduledShiftIn(
            employee_email=ANA, work_date=MON, start_hhmm="11:00", end_hhmm="19:00"), user=self._user(), db=db))
        row = self._row(sid)
        self.assertEqual((row.published, row.start_hhmm, json.loads(row.pending_json)["start"]), (1, "08:30", "11:00"))

    def test_a_share_locks_the_requests_it_may_cancel_before_the_shifts(self):
        sid = self._seed("s-edit", ANA, pending_json=_edit_json(0))
        db = database.SessionLocal()
        try:
            db.add(models.ShiftRequest(id="rq", kind="offer", status="pending_manager", requester_email=ANA,
                                       target_email=BEN, shift_id=sid, shift_date=MON, shift_start="08:30",
                                       shift_end="17:00", created_at="2026"))
            db.commit()
        finally:
            db.close()
        _, seen = _lock_reads(lambda: self._share(MON, reason="ok"))
        self.assertEqual([t for t, _ in seen][:2], ["shift_requests", "scheduled_shifts"])

    def _emptied(self):
        """1 slot shared, an unshared edit to 3, and the shared one given to Ana."""
        sid = self._seed("o-edit", "", open_slots=1, pending_json=_edit_json(3))
        self.assertEqual(self.client.post(f"/timeclock/schedule/{sid}/assign", json={"employee_email": ANA}).status_code, 200)
        self.assertEqual(self._row(sid).open_slots, 0)
        return sid

    def test_discarding_the_edit_of_an_emptied_open_shift_leaves_no_ghost(self):
        for discard in (lambda sid: self.client.post(f"/timeclock/schedule/{sid}/discard"),
                        lambda sid: self.client.post("/timeclock/schedule/discard-all",
                                                     json={"start_date": MON, "end_date": MON, "include_drafts": True})):
            with self.subTest(discard=discard):
                self.setUp()
                sid = self._emptied()
                self.assertEqual(discard(sid).status_code, 200)
                self.assertIsNone(self._row(sid))

    def test_an_approved_claim_keeps_the_slots_still_to_be_shared(self):
        sid = self._seed("o-claim", "", open_slots=1, pending_json=_edit_json(3))
        db = database.SessionLocal()
        try:
            db.merge(models.NexusSetting(key=sr._settings_key(""), value=json.dumps({"openShifts": True})))
            db.add(models.ShiftRequest(id="rq", kind="open", status="pending_manager", requester_email=BEN, shift_id=sid,
                                       shift_date=MON, shift_start="08:30", shift_end="17:00", created_at="2026"))
            db.commit()
        finally:
            db.close()
        r = self.client.post("/timeclock/shift-requests/rq/decide", json={"approve": True, "force": True})
        self.assertEqual(r.status_code, 200, r.text)
        row = self._row(sid)
        self.assertEqual((row.open_slots, json.loads(row.pending_json)["openSlots"]), (0, 2))
        self.assertEqual([x.published for x in self._rows(employee_email=BEN)], [1])


if __name__ == "__main__":
    unittest.main()
