"""Task table preferences - the per-user column arrangement API.

Covers the shape guarantees the client relies on: that a width save never
wipes the order the user just dragged, that junk is dropped rather than
stored, and that "restore defaults" means what it says at both scopes.

Uses a throwaway sqlite file. Run with: python -m unittest test_task_prefs
"""
import os, pathlib, re, tempfile, unittest
_t = tempfile.NamedTemporaryFile(suffix=".db", delete=False); _t.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_t.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "sagar.shoundik@greensglobal.com"
from unittest import mock
from fastapi.testclient import TestClient
from sqlalchemy.orm import Query
import database, models
import main
models.Base.metadata.create_all(bind=database.engine)
from routers import task_prefs as P
c = TestClient(main.app)
SRC = pathlib.Path(__file__).resolve().parent.parent / "frontend" / "src"


def wipe():
    """Start from no saved document (the API's reset keeps everything but columns)."""
    with database.SessionLocal() as db:
        db.query(models.TaskTablePref).delete()
        db.commit()


def saved(table):
    return c.get("/task-prefs").json()["prefs"].get(table, {})


def _call_args(text, at):
    """The top-level arguments of the call whose "(" is at `at`."""
    args, depth, quote, cur = [], 0, "", ""
    for ch in text[at + 1:]:
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"`":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                break
            depth -= 1
        elif ch == "," and depth == 0:
            args.append(cur.strip())
            cur = ""
            continue
        cur += ch
    return [a for a in args + [cur.strip()] if a]


def screen_settings():
    """Every (table, name, fallback, file) the screens pass to useTableValue and
    useTableSetting. A `const TABLE = '...'` in the same file is read; a name
    or table that is worked out at run time comes back as None."""
    out = []
    for f in sorted(SRC.rglob("*.js*")):
        if ".test." in f.name:
            continue
        text = f.read_text(encoding="utf-8")
        consts = dict(re.findall(r"const (\w+) = '([^']*)'", text))
        for hit in re.finditer(r"(?<!function )\buseTable(?:Value|Setting)\(", text):
            args = _call_args(text, hit.end() - 1)
            table, name = ((a[1:-1] if re.fullmatch(r"'[^']*'", a) else consts.get(a)) for a in args[:2])
            out.append((table, name, args[2] if len(args) > 2 else "", f.relative_to(SRC).as_posix()))
    return out


class T(unittest.TestCase):
    def test_empty_until_arranged(self):
        wipe()
        r = c.get("/task-prefs"); self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["prefs"], {})

    def test_order_round_trips(self):
        wipe()
        r = c.put("/task-prefs/richlist", json={"order": ["status", "task", "due"]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["order"], ["status", "task", "due"])

    def test_width_save_does_not_wipe_order(self):
        wipe()
        c.put("/task-prefs/richlist", json={"order": ["status", "task"]})
        c.put("/task-prefs/richlist", json={"widths": {"task": 300}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["status", "task"])
        self.assertEqual(got["widths"], {"task": 300})

    def test_duplicates_and_junk_are_dropped(self):
        wipe()
        c.put("/task-prefs/richlist", json={"order": ["task", "task", "", "  ", "due"],
                                            "widths": {"task": 5, "due": 99999, "ok": 150}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["task", "due"])
        self.assertEqual(got["widths"], {"ok": 150})   # 5 too small, 99999 too large

    def test_reset_one_table_leaves_the_others(self):
        wipe()
        c.put("/task-prefs/richlist", json={"order": ["task"]})
        c.put("/task-prefs/projects", json={"order": ["name"]})
        c.delete("/task-prefs/richlist")
        prefs = c.get("/task-prefs").json()["prefs"]
        self.assertNotIn("richlist", prefs)
        self.assertIn("projects", prefs)

    def test_the_board_layout_and_show_subtasks_are_kept(self):
        # Oct 22 2026: both were silently dropped, so a Board set up off a
        # project (and Show Subtasks) came back at its defaults on reload.
        wipe()
        c.put("/task-prefs/richlist", json={"board": {"lanes": "label", "columns": "due", "previews": False},
                                            "showSubtasks": {"board": True, "timeline": False}})
        c.put("/task-prefs/richlist", json={"group": "priority"})          # a later save keeps them
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["board"], {"lanes": "label", "columns": "due", "previews": False})
        self.assertEqual(got["showSubtasks"], {"board": True, "timeline": False})
        self.assertEqual(got["group"], "priority")
        # The Calendar and Workload have the switch too (01/01/2027).
        c.put("/task-prefs/richlist", json={"showSubtasks": {"calendar": True, "workload": True}})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["showSubtasks"],
                         {"calendar": True, "workload": True})
        c.put("/task-prefs/richlist", json={"board": {"lanes": "cf:abc123"}})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["board"], {"lanes": "cf:abc123"})

    def test_board_junk_is_dropped(self):
        wipe()
        c.put("/task-prefs/richlist", json={
            "board": {"lanes": "status", "columns": "weird", "previews": "yes", "extra": {"x": 1}},
            "showSubtasks": {"board": "true", "timeline": True, "list": True}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["board"], {})
        self.assertEqual(got["showSubtasks"], {"timeline": True})
        c.put("/task-prefs/richlist", json={"board": {"lanes": "cf:" + "x" * 80}})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["board"], {})

    def test_reset_columns_takes_the_columns_and_nothing_else(self):
        # The browser dropped the whole document and sent the rest back, one
        # call a table, each rewriting it whole: whatever landed last won.
        for call in (lambda: c.post("/task-prefs/reset-columns"), lambda: c.delete("/task-prefs")):
            wipe()
            c.put("/task-prefs/richlist", json={"order": ["task"], "widths": {"task": 300}, "hidden": ["team"],
                                                "view": "board", "collapsed": ["completed"]})
            c.put("/task-prefs/projects", json={"order": ["name"]})
            c.put("/task-prefs/home", json={"data": {"left": ["updates"]}})
            c.put("/task-prefs/view-size", json={"accounting": True})
            want = {"richlist": {"view": "board", "collapsed": ["completed"]},
                    "home": {"data": {"left": ["updates"]}}, "view-size": {"accounting": True}}
            r = call()
            self.assertEqual((r.status_code, r.json()["prefs"]), (200, want))
            self.assertEqual(c.get("/task-prefs").json()["prefs"], want)
            # An older tab sends the rest straight back - the same document.
            for table, rest in want.items():
                c.put(f"/task-prefs/{table}", json=rest)
            self.assertEqual(c.get("/task-prefs").json()["prefs"], want)

    def test_every_write_takes_the_row_lock(self):
        # SQLite ignores FOR UPDATE, so the statements are read instead.
        locked = []
        real = Query.with_for_update

        def seen(q, *a, **k):
            locked.append(str(q))
            return real(q, *a, **k)
        wipe()
        with mock.patch.object(Query, "with_for_update", seen):
            for call in (lambda: c.put("/task-prefs/richlist", json={"view": "list"}),
                         lambda: c.delete("/task-prefs/richlist"), lambda: c.delete("/task-prefs"),
                         lambda: c.post("/task-prefs/reset-columns")):
                locked.clear()
                self.assertEqual(call().status_code, 200)
                self.assertTrue([q for q in locked if "task_table_prefs" in q])

    def test_reset_all(self):
        c.put("/task-prefs/richlist", json={"order": ["task"]})
        c.put("/task-prefs/projects", json={"order": ["name"]})
        self.assertEqual(c.delete("/task-prefs").json()["prefs"], {})
        self.assertEqual(c.get("/task-prefs").json()["prefs"], {})

    def test_hidden_and_collapsed_round_trip(self):
        wipe()
        c.put("/task-prefs/richlist", json={"hidden": ["estimate", "actual"],
                                            "collapsed": ["completed"]})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["hidden"], ["estimate", "actual"])
        self.assertEqual(got["collapsed"], ["completed"])

    def test_an_empty_list_is_stored_not_treated_as_unset(self):
        # Re-opening a section that ships collapsed by default writes [], and
        # that has to survive - otherwise it reads back as "use the default"
        # and the section closes itself again on the next visit.
        wipe()
        c.put("/task-prefs/richlist", json={"collapsed": ["completed"]})
        c.put("/task-prefs/richlist", json={"collapsed": []})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["collapsed"], [])

    def test_hidden_does_not_wipe_order_or_widths(self):
        wipe()
        c.put("/task-prefs/richlist", json={"order": ["task"], "widths": {"task": 300}})
        c.put("/task-prefs/richlist", json={"hidden": ["team"]})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["task"])
        self.assertEqual(got["widths"], {"task": 300})
        self.assertEqual(got["hidden"], ["team"])

    def test_view_group_and_sort_round_trip(self):
        wipe()
        c.put("/task-prefs/mytasks", json={"view": "board", "group": "priority",
                                           "sort": {"key": "dueOn", "dir": "desc"}})
        got = c.get("/task-prefs").json()["prefs"]["mytasks"]
        self.assertEqual(got["view"], "board")
        self.assertEqual(got["group"], "priority")
        self.assertEqual(got["sort"], {"key": "dueOn", "dir": "desc"})

    def test_motion_and_layout_round_trip(self):
        # The rail's strength (lib/railMotion.js) and the Tickets desk's side
        # pane (useTableValue('tickets-v3','layout')) are single words.
        wipe()
        r = c.put("/task-prefs/nav", json={"motion": "bold"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"]["motion"], "bold")
        c.put("/task-prefs/tickets-v3", json={"layout": "pane"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["tickets-v3"]["layout"], "pane")
        # Not a word: dropped, not stored.
        c.put("/task-prefs/nav", json={"motion": "<script>alert(1)</script>"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"]["motion"], "bold")

    def test_an_unknown_key_is_still_dropped(self):
        wipe()
        c.put("/task-prefs/nav", json={"motion": "subtle", "wallpaper": "stars"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"], {"motion": "subtle"})

    def test_full_width_follows_the_account(self):
        # Neil, 12/14/2026: each module's Full Width choice is kept with the
        # account. The screen sends {"<module>": true / false}; every one was
        # dropped and the table stored as {} (found 12/16/2026).
        wipe()
        r = c.put("/task-prefs/view-size", json={"accounting": False})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["view-size"], {"accounting": False})
        # One module's switch never wipes another's, and a choice can be changed.
        c.put("/task-prefs/view-size", json={"workflows": True})
        c.put("/task-prefs/view-size", json={"documents-sheet": True})
        c.put("/task-prefs/view-size", json={"accounting": True})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["view-size"],
                         {"accounting": True, "workflows": True, "documents-sheet": True})

    def test_full_width_keeps_only_a_real_true_or_false(self):
        wipe()
        c.put("/task-prefs/view-size", json={"accounting": True, "operations": "yes", "hr": 1, "notes": None,
                                             "Bad Name": True, "<script>": True, "x" * 40: True})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["view-size"], {"accounting": True})

    def test_what_a_screen_keeps_under_its_own_name_round_trips(self):
        # Each of these was answered 200 and dropped, so it was gone at the
        # next reload (12/22/2026: a person's own My Tasks sections).
        cases = {
            ("mytasks", "customSections"): {"list": [{"id": "sec-1", "name": "Annual Recurring"}],
                                            "assign": {"t-1": "sec-1"}},
            ("portfolios", "showUnassigned"): True,
            ("tickets-v3", "rows"): "table",
            ("asset-portfolio", "mode"): "gallery",
            ("asset-portfolio", "views"): [{"id": "v1", "name": "Mine", "view": {"group": "state"}}],
            ("asset-overview", "scope"): "everyone",
            ("approvals-inbox", "sort"): "newest",
            ("approvals-inbox", "groupBy"): "department",
            ("approvals-inbox", "groupsStart"): "folded",
            ("construction-program", "colWidths"): {"name": 210.5, "budget": 90},
            ("documents", "ruler"): False,
            ("timesheet", "hideEmpty"): True,
        }
        self.assertEqual(set(cases), set(P.SCREEN_NAMES))
        wipe()
        for (table, name), val in cases.items():
            self.assertEqual(c.put(f"/task-prefs/{table}", json={name: val}).status_code, 200, name)
        for (table, name), val in cases.items():
            self.assertEqual(saved(table).get(name), val, (table, name))
        c.put("/task-prefs/approvals-inbox", json={"groupBy": ""})       # "" = back to the default
        self.assertEqual(saved("approvals-inbox")["groupBy"], "")
        self.assertEqual(saved("approvals-inbox")["sort"], "newest")

    def test_a_screens_own_name_keeps_only_its_kind_of_value(self):
        wipe()
        with self.assertLogs("nexus.task_prefs", "WARNING"):
            c.put("/task-prefs/documents", json={"ruler": "yes"})
            c.put("/task-prefs/asset-portfolio", json={"mode": "<b>", "views": {"a": 1}})
            c.put("/task-prefs/mytasks", json={"customSections": ["x"], "ruler": True})
        self.assertEqual([saved(t) for t in ("documents", "asset-portfolio", "mytasks")], [{}, {}, {}])
        self.assertEqual(c.put("/task-prefs/asset-portfolio", json={"views": [{"x": "y" * 70000}]}).status_code, 400)

    def test_custom_sections_are_cleaned_and_never_refused_for_size(self):
        wipe()
        filed = {f"t-{i}": "a" for i in range(P.MAX_FILED + 5)}
        c.put("/task-prefs/mytasks", json={"customSections": {
            "list": [{"id": "a", "name": " Yearly ", "x": 1}, {"id": "a", "name": "Twice"}, {"id": "b"}, "junk"],
            "assign": {"gone": "deleted-section", **filed}}})
        got = saved("mytasks")["customSections"]
        self.assertEqual(got["list"], [{"id": "a", "name": "Yearly"}])
        self.assertEqual(len(got["assign"]), P.MAX_FILED)
        self.assertIn(f"t-{P.MAX_FILED + 4}", got["assign"])            # the latest filed stay
        self.assertNotIn("gone", got["assign"])

    def test_a_name_nobody_keeps_is_said_in_the_log(self):
        wipe()
        with self.assertLogs("nexus.task_prefs", "WARNING") as logs:
            self.assertEqual(c.put("/task-prefs/richlist", json={"brandNew": 1, "sort": "due"}).status_code, 200)
        self.assertEqual(saved("richlist"), {})
        self.assertIn("'brandNew'", " ".join(logs.output))
        self.assertIn("'sort'", " ".join(logs.output))

    def test_every_setting_a_screen_sends_is_kept(self):
        """Reads frontend/src: a (table, name) the server would drop fails here,
        not in front of the person whose choice is gone after a reload. The
        fix is one line in task_prefs.SCREEN_NAMES."""
        found = screen_settings()
        self.assertGreater(len(found), 40, "the scan no longer finds the calls")
        samples = {"true": True, "false": False, "[]": [], "{}": {}}
        wipe()
        for table, name, fallback, where in found:
            with self.subTest(where=where, table=table, name=name):
                if table == P.VIEW_SIZE_TABLE:
                    continue                                # any module's switch is kept
                self.assertTrue(table and name, "a table or name worked out at run time cannot be checked")
                self.assertTrue(name in P.TablePrefIn.model_fields or (table, name) in P.SCREEN_NAMES,
                                f"task_prefs.py drops {table}.{name}")
                # ... and as the KIND of value the screen starts from.
                text = re.fullmatch(r"'([^']*)'", fallback)
                val = text.group(1) if text else samples.get(fallback)
                if val is None or (val == "" and name in P.TablePrefIn.model_fields):
                    continue
                self.assertEqual(c.put(f"/task-prefs/{table}", json={name: val}).status_code, 200)
                self.assertEqual(saved(table).get(name), val)

    def test_a_switch_is_kept_for_full_width_only(self):
        # Every other table still drops a name it does not know.
        wipe()
        c.put("/task-prefs/richlist", json={"accounting": True, "order": ["task"]})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"], {"order": ["task"]})

    def test_a_bad_sort_direction_is_dropped_not_stored(self):
        wipe()
        c.put("/task-prefs/mytasks", json={"sort": {"key": "dueOn", "dir": "sideways"}})
        self.assertNotIn("sort", c.get("/task-prefs").json()["prefs"].get("mytasks", {}))

    def test_rejects_a_blank_table_id(self):
        self.assertEqual(c.put("/task-prefs/%20", json={"order": ["a"]}).status_code, 400)

if __name__ == "__main__":
    unittest.main(verbosity=2)
