"""
New people into their department's Microsoft team (department_teams.py, Neil 12/24/2026).

Microsoft is a fake that keeps member lists and records every write. Uses a
throwaway sqlite file; nothing reaches Teams.

Run with: python -m unittest test_department_teams -v
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock
from urllib.parse import unquote

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

from fastapi import HTTPException                        # noqa: E402

import database                                          # noqa: E402
import department_teams as dt                            # noqa: E402
import dev_guard                                         # noqa: E402
import hr_checklists                                     # noqa: E402
import models                                            # noqa: E402
from routers import hr                                   # noqa: E402

OPS, ACCT = "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"
MGR = "19:managers@thread.tacv2"
NOW = datetime(2026, 12, 28, 18, 0, tzinfo=timezone.utc)
LATER = NOW + timedelta(hours=1)


def uid(n):
    return f"10000000-0000-0000-0000-{n:012d}"


class FakeTeams:
    def __init__(self, lists=None, users=None, read_status=200, write_status=201):
        self.lists = {k: dict(v) for k, v in (lists or {}).items()}   # (team, channel) -> {uid: roles}
        self.users, self.read_status, self.write_status = users or {}, read_status, write_status
        self.writes = []

    def __call__(self, method, path, body=None):
        path = unquote(path)
        if path.startswith("/users/"):
            found = self.users.get(path[len("/users/"):].split("?")[0])
            return (200, {"id": found}) if found else (404, {})
        bits = path.split("?")[0].strip("/").split("/")
        team, channel = bits[1], bits[3] if bits[2] == "channels" else ""
        there = self.lists.setdefault((team, channel), {})
        if method == "GET":
            return self.read_status, {"value": [{"id": f"m-{u}", "userId": u, "roles": r} for u, r in there.items()]}
        if method == "POST":
            if self.write_status >= 300:
                return self.write_status, {"error": {"message": "no"}}
            who = body["user@odata.bind"].split("'")[1]
            assert body["roles"] == [], "Nexus never makes an owner"
            there[who] = []
            self.writes.append(("add", team, channel, who))
            return 201, {"id": f"m-{who}"}
        who = bits[-1][2:]
        there.pop(who, None)
        self.writes.append(("remove", team, channel, who))
        return 204, {}


class DepartmentTeamsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        p = mock.patch.object(dt, "WRITE_GAP_SEC", 0)
        p.start()
        self.addCleanup(p.stop)
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (models.DepartmentTeamMember, models.HrDepartment, models.NexusEmployee, models.NexusSetting,
                  models.HrEntity, models.HrChecklistTemplate, models.NexusGroup):
            self.db.query(m).delete()
        self.db.add_all([
            models.HrEntity(id="co", name="Oversite"), models.HrEntity(id="co2", name="Greens Global"),
            models.HrDepartment(id="d-ops", company_id="co", name="Operations", teams_team_id=OPS, teams_team_name="Operations",
                                teams_channels=[{"id": MGR, "name": "Operations - Managers",
                                                 "titles": ["Area Manager", "Technical Manager"]}]),
            models.HrDepartment(id="d-ops2", company_id="co2", name="Operations", teams_team_id=OPS, teams_team_name="Operations"),
            models.HrDepartment(id="d-acct", company_id="co", name="Accounting", teams_team_id=ACCT, teams_team_name="Accounting"),
            models.HrDepartment(id="d-none", company_id="co", name="Medical")])
        self.db.commit()

    def person(self, n, title="Site Manager I", dept="Operations", **kw):
        kw = {"status": "active", "identity_type": "internal", "m365_id": uid(n), "company": "co",
              "work_email": f"p{n}@greensstorage.com", **kw}
        e = models.NexusEmployee(id=f"e{n}", first_name=f"P{n}", last_name="X", job_title=title, department=dept, **kw)
        self.db.add(e)
        self.db.commit()
        return e

    def run_it(self, g, now=NOW):
        return dt.sync_once(self.db, now=now, graph=g)

    def test_a_new_person_joins_and_nobody_is_added_twice(self):
        self.person(1)
        g = FakeTeams()
        self.assertEqual(self.run_it(g)["added"], 1)
        self.assertEqual(self.run_it(g, LATER)["added"], 0)
        self.assertEqual(g.writes, [("add", OPS, "", uid(1))])

    def test_someone_it_took_out_by_hand_stays_out(self):
        self.person(1)
        g = FakeTeams()
        self.run_it(g)
        g.lists[(OPS, "")].clear()
        self.run_it(g, LATER)
        self.assertEqual(len(g.writes), 1)

    def test_managers_channel_by_title_at_any_level_after_the_team(self):
        self.person(1, "Area Manager II")
        self.person(2, "Site Manager I")
        g = FakeTeams()
        self.run_it(g)
        self.assertNotIn(("add", OPS, MGR, uid(1)), g.writes)      # the team first, the channel on the next pass
        self.run_it(g, NOW + timedelta(minutes=5))
        self.assertIn(("add", OPS, MGR, uid(1)), g.writes)
        self.assertNotIn(("add", OPS, MGR, uid(2)), g.writes)

    def test_who_is_never_added(self):
        self.person(1, identity_type="guest")
        self.person(2, status="inactive")
        self.person(3, status="offboarded")
        self.person(4, dept="Medical")
        self.person(5, dept="")
        g = FakeTeams()
        self.run_it(g)
        self.assertEqual(g.writes, [])

    def test_no_linked_account_is_found_by_work_email_or_waits(self):
        self.person(1, m365_id="")
        self.person(2, m365_id="")
        g = FakeTeams(users={"p1@greensstorage.com": uid(1)})
        out = self.run_it(g)
        self.assertEqual((out["added"], out["waiting"]), (1, 1))
        words = {p["name"]: p["words"] for p in dt.people_of(self.db, self.db.get(models.HrDepartment, "d-ops"))["people"]}
        self.assertEqual(words["P1 X"], "In the team")
        self.assertEqual(words["P2 X"], "Waiting - Microsoft has no account for p2@greensstorage.com yet")
        g.users["p2@greensstorage.com"] = uid(2)
        self.assertEqual(self.run_it(g, NOW + timedelta(minutes=5))["added"], 0)     # not asked every pass
        self.assertEqual(self.run_it(g, LATER)["added"], 1)

    def test_leaving_takes_out_only_who_nexus_added(self):
        a, b = self.person(1), self.person(2)
        g = FakeTeams({(OPS, ""): {uid(2): []}})                    # 2 was already in it
        self.assertEqual(self.run_it(g)["found"], 1)
        a.status = b.status = "offboarded"
        self.db.commit()
        self.assertEqual(self.run_it(g, LATER)["removed"], 1)
        self.assertEqual(g.writes[-1], ("remove", OPS, "", uid(1)))
        self.assertIn(uid(2), g.lists[(OPS, "")])
        self.assertEqual(self.db.query(models.DepartmentTeamMember).count(), 0)

    def test_an_owner_is_never_taken_out(self):
        a = self.person(1)
        g = FakeTeams()
        self.run_it(g)
        g.lists[(OPS, "")][uid(1)] = ["owner"]
        a.status = "offboarded"
        self.db.commit()
        self.assertEqual(self.run_it(g, LATER)["removed"], 0)

    def test_changing_department_moves_them_and_the_same_team_elsewhere_keeps_them(self):
        a = self.person(1)
        g = FakeTeams()
        self.run_it(g)
        a.company = "co2"
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(len(g.writes), 1)
        a.company, a.department = "co", "Accounting"
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(set(g.writes[1:]), {("remove", OPS, "", uid(1)), ("add", ACCT, "", uid(1))})

    def test_a_new_title_leaves_the_managers_channel_not_the_team(self):
        a = self.person(1, "Area Manager I")
        g = FakeTeams()
        self.run_it(g)
        self.run_it(g, LATER)
        a.job_title = "Site Manager I"
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(g.writes[-1], ("remove", OPS, MGR, uid(1)))
        self.assertIn(uid(1), g.lists[(OPS, "")])

    def test_a_new_level_changes_nothing(self):
        a = self.person(1, "Area Manager I")
        g = FakeTeams()
        self.run_it(g)
        self.run_it(g, LATER)
        a.job_title = "Area Manager III"
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(len(g.writes), 2)

    def test_changing_the_setting_takes_nobody_out(self):
        self.person(1, "Area Manager I")
        g = FakeTeams()
        self.run_it(g)
        self.run_it(g, LATER)
        before = len(g.writes)
        d = self.db.get(models.HrDepartment, "d-ops")
        d.teams_channels = [{"id": MGR, "name": "Operations - Managers", "titles": ["Technical Manager"]}]
        self.db.commit()
        self.run_it(g, LATER)
        d.teams_team_id = ""
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(g.writes[before:], [])

    def test_on_leave_or_removed_from_nexus_stays_in(self):
        a = self.person(1)
        g = FakeTeams()
        self.run_it(g)
        a.status = "inactive"
        self.db.commit()
        self.run_it(g, LATER)
        self.db.delete(a)
        self.db.commit()
        self.run_it(g, LATER)
        self.assertEqual(len(g.writes), 1)

    def test_a_rehire_is_not_taken_out_by_the_old_record(self):
        a = self.person(1)
        g = FakeTeams()
        self.run_it(g)
        a.status = "offboarded"
        self.db.commit()
        self.person(9, m365_id=uid(1), work_email="p1@greensstorage.com")
        self.run_it(g, LATER)
        self.assertIn(uid(1), g.lists[(OPS, "")])

    def test_no_permission_pauses_and_the_screen_says_why(self):
        self.person(1)
        g = FakeTeams(read_status=403)
        out = self.run_it(g)
        self.assertEqual(out["paused"], dt.DENIED)
        self.assertEqual(g.writes, [])
        dt._note_pause(self.db, out["paused"])
        self.assertEqual(dt.people_of(self.db, self.db.get(models.HrDepartment, "d-ops"))["paused"], dt.DENIED)
        self.assertEqual(self.run_it(FakeTeams())["added"], 1)      # approved since: straight in

    def test_one_refusal_never_stops_the_rest_and_is_tried_again(self):
        self.person(1)
        g = FakeTeams(write_status=400)
        self.assertEqual(self.run_it(g)["errors"], 1)
        g.write_status = 201
        self.assertEqual(self.run_it(g, NOW + timedelta(minutes=5))["added"], 0)
        self.assertEqual(self.run_it(g, LATER)["added"], 1)

    def test_nothing_is_asked_of_microsoft_with_no_team_set(self):
        self.db.query(models.HrDepartment).update({"teams_team_id": ""})
        self.db.commit()
        self.person(1)
        self.run_it(lambda *a: self.fail("Graph was called"))

    def test_the_checklist_condition(self):
        a = self.person(1, "Area Manager I")
        g = FakeTeams()
        self.run_it(g)
        self.assertFalse(hr_checklists._signal_met(self.db, a, "teams_joined"))      # the private channel is still to come
        self.run_it(g, LATER)
        self.assertTrue(hr_checklists._signal_met(self.db, a, "teams_joined"))
        self.assertFalse(hr_checklists._signal_met(self.db, self.person(2, dept="Medical"), "teams_joined"))

    def test_who_may_pick_which_team(self):
        places = [{"teamId": OPS, "teamName": "Operations", "channelId": MGR, "channelName": "Operations - Managers",
                   "membershipType": "private"},
                  {"teamId": OPS, "teamName": "Operations", "channelId": "19:open@thread.tacv2", "channelName": "GS Temecula",
                   "membershipType": "standard"}]
        d = self.db.get(models.HrDepartment, "d-none")
        for bad in ({"id": ACCT}, {"id": "../x"}, {"id": OPS, "channels": [{"id": "19:secret@thread.tacv2", "titles": ["Site Manager"]}]},
                    {"id": OPS, "channels": [{"id": "19:open@thread.tacv2", "titles": ["Site Manager"]}]}):
            with self.assertRaises(ValueError):
                dt.set_team(d, bad, places)
        dt.set_team(d, {"id": OPS, "name": "Hacked", "channels": [{"id": MGR, "titles": ["Area Manager I", "Area Manager III"]}]}, places)
        self.assertEqual(dt.team_of(d), {"id": OPS, "name": "Operations", "channels": [
            {"id": MGR, "name": "Operations - Managers", "titles": ["Area Manager"]}]})
        dt.set_team(d, {"id": OPS, "channels": [{"id": MGR, "titles": ["Technical Manager"]}]}, [])      # kept by someone not in it
        self.assertEqual(dt.team_of(d)["channels"][0]["titles"], ["Technical Manager"])

    def test_only_an_administrator_saves_it(self):
        body = hr.DepartmentUpdate(team={"id": OPS})
        with mock.patch.object(hr, "hr_scope", return_value=None), \
                mock.patch.object(hr, "_my_teams", return_value=([{"teamId": OPS, "teamName": "Operations", "channelId": MGR,
                                                                    "channelName": "M", "membershipType": "private"}], "")):
            with self.assertRaises(HTTPException) as c:
                hr.update_department("co", "d-none", body, {"email": "hr@x.com", "level": 3}, self.db)
            self.assertEqual(c.exception.status_code, 403)
            rows = hr.update_department("co", "d-none", body, {"email": "a@x.com", "level": 4}, self.db)
            self.assertEqual(next(r for r in rows if r["id"] == "d-none")["team"]["name"], "Operations")
            view = hr.department_team("co", "d-none", {"email": "hr@x.com", "level": 3}, self.db)
            self.assertEqual((view["mayChange"], view["teams"], view["titles"]), (False, [], []))

    def test_set_once_for_greens_only(self):
        self.db.query(models.HrDepartment).update({"teams_team_id": "", "teams_channels": []})
        self.db.get(models.HrDepartment, "d-acct").teams_team_id = OPS          # somebody already chose
        self.db.add(models.HrDepartment(id="d-it", company_id="co2", name="IT"))
        self.db.add(models.HrChecklistTemplate(id="t", kind="onboarding", entity_id="", name="Onboarding", role_id="", items=[
            {"key": "A", "title": "Teams Channels And Groups Added", "signal": ""}, {"key": "B", "title": "Shared Mailbox Access Granted"}]))
        self.db.commit()
        self.assertIsNone(dt.apply_once(self.db, "another-tenant"))
        self.assertEqual(dt.apply_once(self.db, dt.TENANT), {"departments": 3, "steps": 1})
        self.assertIsNone(dt.apply_once(self.db, dt.TENANT))
        ops = dt.team_of(self.db.get(models.HrDepartment, "d-ops"))
        self.assertEqual(ops["channels"][0]["titles"], ["Area Manager", "Technical Manager"])
        self.assertEqual(self.db.get(models.HrDepartment, "d-acct").teams_team_id, OPS)
        it = {c["name"]: c["titles"] for c in dt.team_of(self.db.get(models.HrDepartment, "d-it"))["channels"]}
        self.assertEqual(it, {"IT Development Team": ["IT Development Associate", "IT Development Manager"],
                              "IT Support Team": ["IT Support Administrator"]})
        for _tid, _name, channels in dt.SEED.values():              # kept without a level, as people are matched
            for t in [t for c in channels for t in c["titles"]]:
                self.assertEqual(dt.base_title(t), t)
        self.assertEqual([i.get("signal") for i in self.db.get(models.HrChecklistTemplate, "t").items], ["teams_joined", None])

    def test_dev_never_runs_it(self):
        self.assertIn(dt.JOB, dev_guard.FORCED_OFF)
        with mock.patch.object(hr, "_entra_writes_enabled", return_value=False), \
                mock.patch.object(dt, "sync_once", side_effect=AssertionError("ran")):
            self.assertEqual(dt._tick(), {})


if __name__ == "__main__":
    unittest.main()
