"""Task table preferences - the per-user column arrangement API.

Covers the shape guarantees the client relies on: that a width save never
wipes the order the user just dragged, that junk is dropped rather than
stored, and that "restore defaults" means what it says at both scopes.

Uses a throwaway sqlite file. Run with: python -m unittest test_task_prefs
"""
import os, tempfile, unittest
_t = tempfile.NamedTemporaryFile(suffix=".db", delete=False); _t.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_t.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "sagar.shoundik@greensglobal.com"
from fastapi.testclient import TestClient
import database, models
import main
models.Base.metadata.create_all(bind=database.engine)
c = TestClient(main.app)

class T(unittest.TestCase):
    def test_empty_until_arranged(self):
        c.delete("/task-prefs")
        r = c.get("/task-prefs"); self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["prefs"], {})

    def test_order_round_trips(self):
        c.delete("/task-prefs")
        r = c.put("/task-prefs/richlist", json={"order": ["status", "task", "due"]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["order"], ["status", "task", "due"])

    def test_width_save_does_not_wipe_order(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"order": ["status", "task"]})
        c.put("/task-prefs/richlist", json={"widths": {"task": 300}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["status", "task"])
        self.assertEqual(got["widths"], {"task": 300})

    def test_duplicates_and_junk_are_dropped(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"order": ["task", "task", "", "  ", "due"],
                                            "widths": {"task": 5, "due": 99999, "ok": 150}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["task", "due"])
        self.assertEqual(got["widths"], {"ok": 150})   # 5 too small, 99999 too large

    def test_reset_one_table_leaves_the_others(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"order": ["task"]})
        c.put("/task-prefs/projects", json={"order": ["name"]})
        c.delete("/task-prefs/richlist")
        prefs = c.get("/task-prefs").json()["prefs"]
        self.assertNotIn("richlist", prefs)
        self.assertIn("projects", prefs)

    def test_the_board_layout_and_show_subtasks_are_kept(self):
        # Oct 22 2026: both were silently dropped, so a Board set up off a
        # project (and Show Subtasks) came back at its defaults on reload.
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"board": {"lanes": "label", "columns": "due", "previews": False},
                                            "showSubtasks": {"board": True, "timeline": False}})
        c.put("/task-prefs/richlist", json={"group": "priority"})          # a later save keeps them
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["board"], {"lanes": "label", "columns": "due", "previews": False})
        self.assertEqual(got["showSubtasks"], {"board": True, "timeline": False})
        self.assertEqual(got["group"], "priority")
        c.put("/task-prefs/richlist", json={"board": {"lanes": "cf:abc123"}})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["board"], {"lanes": "cf:abc123"})

    def test_board_junk_is_dropped(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={
            "board": {"lanes": "status", "columns": "weird", "previews": "yes", "extra": {"x": 1}},
            "showSubtasks": {"board": "true", "timeline": True, "list": True}})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["board"], {})
        self.assertEqual(got["showSubtasks"], {"timeline": True})
        c.put("/task-prefs/richlist", json={"board": {"lanes": "cf:" + "x" * 80}})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"]["board"], {})

    def test_reset_all(self):
        c.put("/task-prefs/richlist", json={"order": ["task"]})
        c.put("/task-prefs/projects", json={"order": ["name"]})
        self.assertEqual(c.delete("/task-prefs").json()["prefs"], {})
        self.assertEqual(c.get("/task-prefs").json()["prefs"], {})

    def test_hidden_and_collapsed_round_trip(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"hidden": ["estimate", "actual"],
                                            "collapsed": ["completed"]})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["hidden"], ["estimate", "actual"])
        self.assertEqual(got["collapsed"], ["completed"])

    def test_an_empty_list_is_stored_not_treated_as_unset(self):
        # Re-opening a section that ships collapsed by default writes [], and
        # that has to survive - otherwise it reads back as "use the default"
        # and the section closes itself again on the next visit.
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"collapsed": ["completed"]})
        c.put("/task-prefs/richlist", json={"collapsed": []})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["collapsed"], [])

    def test_hidden_does_not_wipe_order_or_widths(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"order": ["task"], "widths": {"task": 300}})
        c.put("/task-prefs/richlist", json={"hidden": ["team"]})
        got = c.get("/task-prefs").json()["prefs"]["richlist"]
        self.assertEqual(got["order"], ["task"])
        self.assertEqual(got["widths"], {"task": 300})
        self.assertEqual(got["hidden"], ["team"])

    def test_view_group_and_sort_round_trip(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/mytasks", json={"view": "board", "group": "priority",
                                           "sort": {"key": "dueOn", "dir": "desc"}})
        got = c.get("/task-prefs").json()["prefs"]["mytasks"]
        self.assertEqual(got["view"], "board")
        self.assertEqual(got["group"], "priority")
        self.assertEqual(got["sort"], {"key": "dueOn", "dir": "desc"})

    def test_motion_and_layout_round_trip(self):
        # The rail's strength (lib/railMotion.js) and the Tickets desk's side
        # pane (useTableValue('tickets-v3','layout')) are single words.
        c.delete("/task-prefs")
        r = c.put("/task-prefs/nav", json={"motion": "bold"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"]["motion"], "bold")
        c.put("/task-prefs/tickets-v3", json={"layout": "pane"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["tickets-v3"]["layout"], "pane")
        # Not a word: dropped, not stored.
        c.put("/task-prefs/nav", json={"motion": "<script>alert(1)</script>"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"]["motion"], "bold")

    def test_an_unknown_key_is_still_dropped(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/nav", json={"motion": "subtle", "wallpaper": "stars"})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["nav"], {"motion": "subtle"})

    def test_full_width_follows_the_account(self):
        # Neil, 12/14/2026: each module's Full Width choice is kept with the
        # account. The screen sends {"<module>": true / false}; every one was
        # dropped and the table stored as {} (found 12/16/2026).
        c.delete("/task-prefs")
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
        c.delete("/task-prefs")
        c.put("/task-prefs/view-size", json={"accounting": True, "operations": "yes", "hr": 1, "notes": None,
                                             "Bad Name": True, "<script>": True, "x" * 40: True})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["view-size"], {"accounting": True})

    def test_a_switch_is_kept_for_full_width_only(self):
        # Every other table still drops a name it does not know.
        c.delete("/task-prefs")
        c.put("/task-prefs/richlist", json={"accounting": True, "order": ["task"]})
        self.assertEqual(c.get("/task-prefs").json()["prefs"]["richlist"], {"order": ["task"]})

    def test_a_bad_sort_direction_is_dropped_not_stored(self):
        c.delete("/task-prefs")
        c.put("/task-prefs/mytasks", json={"sort": {"key": "dueOn", "dir": "sideways"}})
        self.assertNotIn("sort", c.get("/task-prefs").json()["prefs"].get("mytasks", {}))

    def test_rejects_a_blank_table_id(self):
        self.assertEqual(c.put("/task-prefs/%20", json={"order": ["a"]}).status_code, 400)

if __name__ == "__main__":
    unittest.main(verbosity=2)
