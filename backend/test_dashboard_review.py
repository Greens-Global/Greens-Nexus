"""The Dashboard code review (01/01/2027): who Insights tells what, whose
calendar the tile may open, and the rows that were lost or told twice.

Run alone (one file per process): python -m pytest test_dashboard_review.py
"""
import atexit
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from unittest import mock
from zoneinfo import ZoneInfo

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["SUPABASE_URL"] = "https://example.supabase.co"

from fastapi import HTTPException  # noqa: E402

import approvals_inbox  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import daily_briefing  # noqa: E402
import database  # noqa: E402
import models as M  # noqa: E402
import my_work_sources  # noqa: E402
from routers import accounting, action_counts, dashboards, my_team, shift_requests  # noqa: E402

M.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


SUP = {"email": "sup@greensglobal.com", "role": "supervisor", "level": 2}
MGR = {"email": "mgr@greensglobal.com", "role": "manager", "level": 3}
ADMIN = {"email": "admin@greensglobal.com", "role": "administrator", "level": 4}
OWNER = {"email": "owner@greensglobal.com", "role": "owner", "level": 5}
ANA, BO = "ana@greensglobal.com", "bo@greensglobal.com"      # Ana is in company A, Bo in company B
UTC = timezone.utc


class Case(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for t in reversed(M.Base.metadata.sorted_tables):
            if t.name not in ("audit_log",):
                self.db.execute(t.delete())
        for em, co in ((SUP["email"], "A"), (MGR["email"], "A"), (ADMIN["email"], "A"), (OWNER["email"], "A"), (ANA, "A"), (BO, "B")):
            self.db.add(M.NexusEmployee(id=f"e-{em}", work_email=em, first_name=em.split("@")[0].title(), last_name="Test",
                                        company=co, status="active", department="Operations", manager_email=MGR["email"] if em == ANA else ""))
        self.db.commit()
        self._flush()
        self.addCleanup(self.db.close)

    def _flush(self):
        for c in (cache.settings_config, cache.module_grants, cache.dashboard_insights, cache.dashboard_kpis):
            c.invalidate()
        auth.invalidate_role_cache()

    def add(self, *rows):
        self.db.add_all(rows)
        self.db.commit()
        self._flush()

    def grant(self, user, module, level="viewer"):
        self.add(M.NexusGroup(id=f"g-{module}", name=module, allowed_modules=f"{module}:{level}"),
                 M.NexusGroupMember(group_id=f"g-{module}", email=user["email"]))

    def walls_on(self):
        self.add(M.NexusSetting(key="company_walls", value="on"))

    def board(self, user):
        return {m["id"]: {s["key"]: s["value"] for s in m["stats"]} for m in dashboards.insights(user=user, db=self.db)["modules"]}

    def drill(self, user, module, metric):
        return [r["label"] for r in dashboards.insights_drilldown(module=module, metric=metric, user=user, db=self.db)["rows"]]


class InsightsAccess(Case):
    def setUp(self):
        super().setUp()
        self.asked = []

        def books(path, params):
            self.asked.append((path, params))
            return {"total": 100} if "cash" in path else {"totals": {"net_income": 7, "gross_profit": 9}}
        p = mock.patch.object(accounting, "_acct_get_sync", books)
        p.start()
        self.addCleanup(p.stop)
        self.add(M.VaultCredential(id="c1", name="Bank Login", owner_email=ANA, strength="weak", deleted_at=""),
                 M.VaultCredential(id="c2", name="B Portal", owner_email=BO, strength="weak", deleted_at=""))

    def test_a_supervisor_gets_neither_the_books_nor_the_logins(self):
        b = self.board(SUP)
        self.assertNotIn("accounting", b)
        self.assertNotIn("credential_vault", b)
        self.assertEqual(self.asked, [])
        with self.assertRaises(HTTPException) as e:
            self.drill(SUP, "credential_vault", "weak")
        self.assertEqual(e.exception.status_code, 403)

    def test_an_owner_loading_first_never_hands_them_over(self):
        self.assertIn("accounting", self.board(OWNER))
        self.assertNotIn("accounting", self.board(SUP))

    def test_each_grant_brings_its_own_block(self):
        self.grant(SUP, "accounting")
        b = self.board(SUP)
        self.assertEqual(b["accounting"]["cash_on_hand"], "$100")
        self.assertNotIn("credential_vault", b)
        self.grant(SUP, "credvault")
        self.assertEqual(self.board(SUP)["credential_vault"]["weak"], 2)
        self.assertEqual(self.drill(SUP, "credential_vault", "weak"), ["Bank Login", "B Portal"])

    def test_a_person_limited_to_entities_gets_only_theirs(self):
        self.grant(SUP, "accounting")
        self.add(M.NexusAccessScope(id="s1", email=SUP["email"], module_id=accounting.ACCOUNTING_SCOPE_MODULE, scope_type="entity", scope_id="100"),
                 M.NexusAccessScope(id="s2", email=SUP["email"], module_id=accounting.ACCOUNTING_SCOPE_MODULE, scope_type="entity", scope_id="200"))
        self.assertEqual(accounting.allowed_entities(SUP, self.db), {"100", "200"})
        self.assertEqual(self.board(SUP)["accounting"]["cash_on_hand"], "$200")
        self.assertEqual([p["location"] for path, p in self.asked if "cash" in path], ["100", "200"])
        self.assertEqual([p["locations"] for path, p in self.asked if "pnl" in path], ["100,200"])

    def test_passwords_are_never_shown_while_acting_as_someone(self):
        acting = {**ADMIN, "acting_as": True, "real_email": OWNER["email"], "real_level": 5}
        self.assertNotIn("credential_vault", self.board(acting))

    def test_the_cards_keep_their_order(self):
        ids = [m["id"] for m in dashboards.insights(user=OWNER, db=self.db)["modules"]]
        self.assertEqual(ids, [i for i in dashboards._BOARD_ORDER if i in ids])
        self.assertEqual(ids[-3:], ["people", "credential_vault", "accounting"])


class InsightsWall(Case):
    def setUp(self):
        super().setUp()
        soon = (date.today() + timedelta(days=5)).isoformat()
        now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S")
        rows = []
        for who, co in ((ANA, "A"), (BO, "B")):
            rows += [M.TimeOffRequest(id=f"t-{co}", employee_email=who, type="sick", start_date=soon, end_date=soon, status="pending"),
                     M.HrDocument(id=f"d-{co}", employee_id=f"e-{who}", kind="id", file_name="x", storage_path="x", expires_on=soon),
                     M.TimePunch(id=f"p-{co}", employee_email=who, kind="in", at=now, local_date=now[:10], voided=0),
                     M.KbDocument(id=f"k-{co}", title=co, status="draft", owner_email=who),
                     M.Document(id=f"o-{co}", title=co, status="draft", owner_email=who),
                     M.HrSignRequest(id=f"s-{co}", title=co, status="pending", created_by=who),
                     M.VaultCredential(id=f"v-{co}", name=f"Login {co}", owner_email=who, strength="weak", deleted_at=""),
                     M.Requisition(id=f"r-{co}", item="Laptop", quantity=1, reason="x", employee_name=co, employee_dept="x", employee_email=who, status="ordered", company_id=co, created_at="", updated_at=""),
                     M.HrEntity(id=co, name=f"Company {co}"),
                     M.PropertyAsset(id=f"a-{co}", name=f"Yard {co}", parent_id="", payload={"companyId": co}),
                     M.PropertyRecord(id=f"w-{co}", property_id=f"a-{co}", collection="warranties", payload={"expiration": soon, "scope": f"Roof {co}"})]
        self.add(*rows)

    COUNTS = (("people", "leave_pending"), ("people", "docs_expiring"), ("attendance", "clocked_in"), ("knowledge_base", "draft"),
              ("documents", "pending_signatures"), ("documents", "total_documents"), ("credential_vault", "weak"),
              ("operations", "open_purchases"), ("asset_management", "total_properties"), ("asset_management", "warranties_expiring"))
    DRILLS = (("people", "leave_pending"), ("people", "docs_expiring"), ("attendance", "clocked_in"), ("knowledge_base", "draft"),
              ("documents", "pending_signatures"), ("credential_vault", "weak"), ("operations", "open_purchases"),
              ("asset_management", "warranties_expiring"))

    def test_walls_off_everyone_is_counted(self):
        self.grant(SUP, "credvault")
        b = self.board(SUP)
        for mod, key in self.COUNTS:
            self.assertEqual(b[mod][key], 2, (mod, key))
        for mod, key in self.DRILLS:
            self.assertEqual(len(self.drill(SUP, mod, key)), 2, (mod, key))

    def test_walls_on_another_company_is_not_there(self):
        self.grant(SUP, "credvault")
        self.walls_on()
        b = self.board(SUP)
        for mod, key in self.COUNTS:
            self.assertEqual(b[mod][key], 1, (mod, key))
        self.assertEqual(b["people"]["headcount"], 5)      # six people, Bo is company B's
        self.assertNotIn("it", b)                          # a hardware record names no company
        for mod, key in self.DRILLS:
            names = self.drill(SUP, mod, key)
            self.assertEqual(len(names), 1, (mod, key))
            self.assertNotIn("B", names[0].split(), (mod, key))
            self.assertFalse(names[0].startswith("Bo"), (mod, key))
        self.assertEqual(self.board(OWNER)["people"]["leave_pending"], 2)     # never walled

    def test_private_and_out_of_reach_assets_are_one_persons_answer(self):
        self.add(M.PropertyAsset(id="a-p", name="Private Ranch", parent_id="", payload={"private": True}))
        self.assertEqual(self.board(OWNER)["asset_management"]["total_properties"], 3)
        self.assertEqual(self.board(SUP)["asset_management"]["total_properties"], 2)     # not the owner's cached 3
        self.add(M.NexusAccessScope(id="s9", email=SUP["email"], module_id="property-asset", scope_type="property", scope_id="a-A"))
        self.assertEqual(self.board(SUP)["asset_management"]["total_properties"], 1)
        self.assertEqual(self.drill(SUP, "asset_management", "warranties_expiring"), ["Roof A"])


class InsightsClock(Case):
    def punch(self, pid, who, kind, minutes_ago, day, voided=0):
        at = (datetime.now(UTC) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%S")
        self.add(M.TimePunch(id=pid, employee_email=who, kind=kind, at=at, local_date=day, voided=voided))

    def test_the_person_counts_whatever_utc_calls_the_day_and_a_voided_punch_never_does(self):
        yesterday = (datetime.now(UTC).date() - timedelta(days=1)).isoformat()
        self.punch("1", ANA, "in", 300, yesterday)         # 4:30 PM Pacific: UTC is already tomorrow
        self.punch("2", BO, "in", 200, datetime.now(UTC).date().isoformat(), voided=1)
        b = self.board(SUP)["attendance"]
        self.assertEqual((b["clocked_in"], b["on_break"], b["not_clocked_in"]), (1, 0, 5))
        self.assertEqual(self.drill(SUP, "attendance", "clocked_in"), ["Ana Test"])
        self.assertNotIn("Ana Test", self.drill(SUP, "attendance", "not_clocked_in"))
        self.punch("3", ANA, "break_start", 10, yesterday)
        self.assertEqual(self.board(SUP)["attendance"]["on_break"], 1)


class Kpis(Case):
    def kpis(self, user):
        self._flush()
        return dashboards.kpis(scope="team", tz_offset_min=0, user=user, db=self.db)["kpis"]

    def req(self, rid, status, **kw):
        self.add(M.Requisition(id=rid, item="Laptop", quantity=1, reason="x", employee_name="Ana", employee_dept="x", status=status,
                               created_at="2026-12-01", updated_at="", **{"employee_email": ANA, **kw}))

    def test_requisitions_to_approve_are_the_ones_this_person_can_approve(self):
        self.req("r1", "pending_manager")                          # Ana's manager is MGR
        self.req("r2", "pending_manager", employee_email=BO)       # sent to somebody else
        self.add(M.NexusNotification(id="n", type="req_pending", recipient="else@greensglobal.com", ref_id="r2", title="t", body="b", created_at="2026-12-01"))
        self.assertEqual(self.kpis(MGR)["pending_requisitions"], 1)
        self.assertEqual(self.kpis(SUP)["pending_requisitions"], 0)

    def test_open_purchases_reads_the_requests_people_file(self):
        self.req("r1", "manager_approved")
        self.req("r2", "ordered", employee_email=SUP["email"])
        self.req("r3", "fulfilled")
        self.assertEqual(self.kpis(MGR)["open_purchases"], 2)
        self.assertEqual(self.kpis(SUP)["open_purchases"], 1)      # below manager: their own, as the list shows


class CalendarAndViews(Case):
    def test_act_as_never_opens_the_other_persons_calendar(self):
        acting = {"email": ANA, "role": "employee", "level": 1, "acting_as": True, "real_email": MGR["email"], "real_level": 3}
        with mock.patch.object(dashboards.httpx, "get", side_effect=AssertionError("read a mailbox")):
            self.assertEqual(dashboards.agenda(user=acting, db=self.db), {"available": False, "reason": "acting_as"})

    def test_a_person_with_no_department_is_sent_no_departments_view(self):
        self.add(M.DashboardView(id="v", scope="department", target="dashboard", department="Operations", owner_email="", layout=[]),
                 M.NexusEmployee(id="new", work_email="new@greensglobal.com", first_name="New", last_name="Hire", status="active", department=""))
        names = lambda u: [v["id"] for v in dashboards.list_views(user=u, db=self.db)["views"]]  # noqa: E731
        self.assertEqual(names({"email": "new@greensglobal.com", "level": 1}), [])
        self.assertEqual(names({"email": ANA, "level": 1}), ["v"])
        self.assertEqual(names(MGR), ["v"])


class Approvals(Case):
    def test_protected_leave_is_acknowledged_in_place(self):
        # The key is what the screen runs (lib/approvalActions.js time_off.approve);
        # "acknowledge" has no time-off route and only opened People > Time.
        self.assertEqual(approvals_inbox.A_ACK_LEAVE["key"], "approve")
        self.assertEqual(approvals_inbox.A_ACKNOWLEDGE["key"], "acknowledge")

    def test_an_administrator_sees_the_ticket_they_were_named_on(self):
        self.add(M.TaskTicket(id="t1", code="TKT-1", subject="New Server", company_id="B", requester_email=BO,
                              approver_email=ADMIN["email"], approval_status="pending", status="open", created_at="2026-12-01"))
        self.walls_on()
        self.assertEqual([r["id"] for r in approvals_inbox._ticket_approvals(self.db, ADMIN, {})], ["t1"])

    def test_an_offer_for_tonight_stays_until_the_day_is_over_where_the_shift_is(self):
        # 4:15 PM Pacific on 01/05/2027; the server's UTC date is 01/06.
        fixed = datetime(2027, 1, 6, 0, 15, tzinfo=UTC)

        class Frozen(datetime):
            @classmethod
            def now(cls, tz=None):
                return fixed.astimezone(tz) if tz else fixed.replace(tzinfo=None)
        for rid, day in (("tonight", "2027-01-05"), ("gone", "2027-01-04"), ("next", "2027-01-07")):
            self.add(M.ShiftRequest(id=rid, kind="offer", status="pending_peer", requester_email=BO, target_email=ANA,
                                    shift_id="", shift_date=day, shift_start="18:00", shift_end="22:00", created_at=day))
        with mock.patch.object(shift_requests, "datetime", Frozen), \
                mock.patch.object(shift_requests, "_shift_local_now", lambda tz: fixed.astimezone(ZoneInfo(tz)).replace(tzinfo=None)):
            rows = approvals_inbox._shift_swaps_for_me(self.db, {"email": ANA, "level": 1}, {})
            self.assertEqual([r["id"] for r in rows], ["tonight", "next"])
            self.assertEqual(len(daily_briefing._shift_request_rows(self.db, ANA, {})), 2)

    def test_my_work_names_the_part_of_yours_to_do_that_failed(self):
        row = approvals_inbox.row("announcement_ack", "a", title="Read this", scope="act")
        got = {"rows": [{**row, "sourceLabel": "Announcements"}], "errors": [{"source": "nexus_sign", "label": "Documents To Sign"}]}
        todo = [s for s in my_work_sources.SOURCES if s.key == "todo"]
        with mock.patch.object(approvals_inbox, "yours_to_do", lambda db, user: got), mock.patch.object(my_work_sources, "SOURCES", todo):
            out = my_work_sources.collect(self.db, SUP, SUP["email"], 0, "2027-01-01")
        self.assertEqual([i["title"] for i in out["items"]], ["Read this"])
        self.assertEqual(out["errors"], [{"source": "todo", "label": "Documents To Sign"}])

    def test_a_policy_across_the_wall_is_not_on_the_badge(self):
        self.add(M.KbDocument(id="k1", title="B Policy", status="approved", require_ack=True, owner_email=BO))
        user = {"email": ANA, "level": 1}
        state = {"required": True, "signed": False}
        with mock.patch("kb_core.signoff_state", lambda db, d, me: state):
            self.assertEqual(action_counts._kb_signoffs(self.db, user, ANA), 1)
            self.walls_on()
            self.assertEqual(action_counts._kb_signoffs(self.db, user, ANA), 0)


class Briefing(Case):
    def _send(self, mail):
        emp = self.db.query(M.NexusEmployee).filter_by(work_email=ANA).one()
        with mock.patch.object(daily_briefing.graph_mail, "send_mail", mail), \
                mock.patch.object(daily_briefing, "build_sections", lambda *a, **k: {"action_required": [{"title": "x"}]}):
            return daily_briefing._send_one(self.db, emp, {"mode": "live"}, "2026-12-09")

    def test_a_refused_send_is_tried_again(self):
        def refuse(**k):
            raise daily_briefing.graph_mail.GraphMailError("503")
        self.assertFalse(self._send(refuse))
        self.assertFalse(daily_briefing._already_logged_today(self.db, ANA, "2026-12-09"))
        sent = []
        self.assertTrue(self._send(lambda **k: sent.append(k)))
        self.assertEqual(len(sent), 1)
        self.assertTrue(daily_briefing._already_logged_today(self.db, ANA, "2026-12-09"))

    def test_the_email_shows_the_latest_comment(self):
        for i, words in enumerate(("Can you start?", "Parts are late", "Done, please review")):
            self.add(M.TaskComment(id=f"c{i}", task_id="t", author_email=BO, body=words, created_at=f"2026-12-0{i + 1}T00:00:00", internal=False))
        row = {"task_id": "t"}
        daily_briefing._attach_task_comment_previews(self.db, [row])
        html = daily_briefing._comments_html(row)
        self.assertIn("Done, please review", html)
        self.assertNotIn("Can you start?", html)

    def test_two_hours_off_is_not_a_day_off(self):
        self.add(M.TimeOffRequest(id="t", employee_email=MGR["email"], type="personal", status="approved", start_date="2026-12-09",
                                  end_date="2026-12-09", start_time="14:00", end_time="16:00"))
        say = lambda rows: [(r["title"], r["detail"]) for r in rows]  # noqa: E731
        self.assertEqual(say(daily_briefing._blue_rows_my_manager(self.db, ANA, "2026-12-09")),
                         [("Your Manager Mgr Test Is Out Part of Today", "2:00 PM - 4:00 PM")])
        self.assertEqual(say(daily_briefing._blue_rows_my_manager(self.db, ANA, "2026-12-08")),
                         [("Your Manager Mgr Test Is Out Part of Tomorrow", "Off 12/09/2026, 2:00 PM - 4:00 PM")])
        boss = {MGR["email"]: self.db.query(M.NexusEmployee).filter_by(work_email=MGR["email"]).one()}
        self.assertEqual(say(daily_briefing._blue_rows_manager(self.db, OWNER["email"], boss, "2026-12-09")),
                         [("Out Part of Today: Mgr Test (personal)", "2:00 PM - 4:00 PM")])
        self.assertEqual(say(daily_briefing._blue_rows_manager(self.db, OWNER["email"], boss, "2026-12-08")),
                         [("Out Part of Tomorrow: Mgr Test", "12/09/2026, 2:00 PM - 4:00 PM")])


class OverdueAlert(Case):
    def test_it_is_owed_until_the_item_is_back(self):
        from bell_checks.items import _overdue
        self.add(M.ItemCheckout(id="co", item_id="i", item_name="Drill", requested_by="Ana", requested_by_email=ANA, raised_by="Ana", created_at="2026-12-01", status="allocated"),
                 M.HardwareAsset(id="hw", name="Laptop", category="IT", status="Available"))
        owed = lambda ref: _overdue(self.db, M.NexusNotification(ref_id=ref), {})  # noqa: E731
        self.assertTrue(owed("co"))
        self.db.get(M.ItemCheckout, "co").status = "returned"
        self.db.commit()
        self.assertFalse(owed("co"))
        self.assertFalse(owed("hw"))
        self.assertIsNone(owed("gone"))          # cannot tell: left alone


class PartDayLeave(unittest.TestCase):
    """My Team's two rules for part-day time off."""
    def leave(self, *parts):
        return {"parts": list(parts)}

    def test_away_only_in_its_hours(self):
        two = self.leave(("14:00", "16:00"))
        self.assertEqual([my_team._away_now(two, t) for t in ("13:59", "14:00", "15:59", "16:00", "")],
                         [False, True, True, False, False])
        self.assertTrue(my_team._away_now(self.leave(), "09:00"))          # a full day
        self.assertFalse(my_team._away_now(None, "09:00"))

    def test_leave_over_the_start_moves_when_late_begins(self):
        self.assertEqual(my_team._excused_until(self.leave(("08:00", "10:00")), "09:00"), "10:00")
        self.assertEqual(my_team._excused_until(self.leave(("08:00", "10:00"), ("10:00", "11:00")), "09:00"), "11:00")
        self.assertEqual(my_team._excused_until(self.leave(("14:00", "16:00")), "09:00"), "")
        self.assertEqual(my_team._excused_until(None, "09:00"), "")


class PartDayOnTheTeam(Case):
    def test_an_hour_off_does_not_hide_a_missed_shift(self):
        now = datetime(2026, 10, 8, 18, 0, tzinfo=UTC)                     # 11:00 AM Pacific
        boss = {**SUP}
        ana = self.db.query(M.NexusEmployee).filter_by(work_email=ANA).one()
        ana.manager_email = SUP["email"]
        self.add(M.TimeOffRequest(id="t", employee_email=ANA, type="personal", status="approved", start_date="2026-10-08",
                                  end_date="2026-10-08", start_time="15:00", end_time="16:00"))
        exp = {ANA: {"start": "09:00", "grace": 10, "tz": "America/Los_Angeles"}}

        def today(at):
            with mock.patch.object(my_team, "_utcnow", lambda: at), \
                    mock.patch.object(my_team.shift_expect, "expected_starts", lambda db, emails, day: exp):
                return my_team.my_team_today(tz_offset_min=420, user=boss, db=self.db)
        self.assertEqual([p["email"] for p in today(now)["late"]], [ANA])
        on = today(now + timedelta(hours=4, minutes=30))["onLeave"]        # 3:30 PM, inside the hour
        self.assertEqual([p["detail"] for p in on], ["Personal, 3:00 PM - 4:00 PM"])


if __name__ == "__main__":
    unittest.main()
