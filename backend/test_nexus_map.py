"""
The Nexus Map's server side (Neil, 12/09/2026) - nexus_map.py and /nexus-map.

  * `home_of` gives the answers frontend/scripts/nexus-map/homes.mjs gives
    (both run nexus_map_home_cases.json);
  * open pull requests: no token = off and GitHub is never called; GitHub is
    asked once per LIST_TTL and a pull request's files once per commit; a
    GitHub that does not answer is a quiet empty list, never an error; no
    email leaves the server;
  * Under the Hood is IT's: an Administrator and above or the Build Mode
    grant, never an outside guest - a 403, never a 401; a server that shipped
    without the file says so;
  * neither route answers an outside guest.

No database, no network. Run: python -m pytest test_nexus_map.py -q
"""
import json
import os
import tempfile
from pathlib import Path

# Its own throwaway database, like every test file here: nothing in this file
# reads one, but importing `database` binds to whatever DATABASE_URL names.
_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import pytest                                              # noqa: E402
from fastapi import FastAPI                                # noqa: E402
from fastapi.testclient import TestClient                  # noqa: E402

import auth                                                # noqa: E402
import changelog_prs                                       # noqa: E402
import nexus_map                                           # noqa: E402
from auth import get_current_user                          # noqa: E402
from database import get_db                                # noqa: E402
from routers import nexus_map as nexus_map_router          # noqa: E402

CASES = json.loads(Path(__file__).with_name("nexus_map_home_cases.json").read_text())
HOMES = CASES["homes"]

DETAIL = {"v": 1, "buildId": "abc1234", "modules": {"tickets": {"server": [], "records": ["task_tickets"]}},
          "homes": HOMES}

PULLS = [
    {"number": 12, "title": "Tickets: a waiting ticket comes back", "draft": False,
     "user": {"login": "pranshuup"}, "created_at": "2026-12-08T17:00:00Z", "updated_at": "2026-12-09T01:00:00Z",
     "base": {"ref": "dev"}, "head": {"sha": "aaa"}, "html_url": "https://github.com/x/y/pull/12"},
    {"number": 13, "title": "  ", "draft": True,
     "user": {"login": "dependabot[bot]"}, "created_at": "2026-12-09T02:00:00Z", "updated_at": "2026-12-09T02:00:00Z",
     "base": {"ref": "main"}, "head": {"sha": "bbb"}, "html_url": "https://github.com/x/y/pull/13"},
]
FILES = {
    12: [{"filename": "backend/ticket_sla.py"}, {"filename": "frontend/src/tickets/TicketDrawer.jsx"},
         {"filename": "frontend/src/tickets/TicketDrawer.test.jsx"}, {"filename": "CLAUDE.md"},
         {"filename": "frontend/src/components/Modal.jsx", "previous_filename": "frontend/src/asset/Modal.jsx"}],
    13: [{"filename": "frontend/package.json"}],
}


class FakeClient:
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def github(monkeypatch, tmp_path):
    """A token, a detail file and a GitHub that counts what it is asked."""
    asked = []
    # What Round 2 asks (dev against main, a note's comments) is counted apart,
    # so the counts above stay about the open pull requests.
    asked_more = []
    state = {"fail": False, "pulls": PULLS, "files": FILES, "dev_head": "d3", "compare": [], "comments": {}}

    def fake_get(client, path, **params):
        if path.startswith(("/branches/", "/compare/", "/issues/")):
            asked_more.append(path)
            if state["fail"]:
                raise changelog_prs.GitHubError(f"GitHub {path} - HTTP 502")
            if path.startswith("/branches/"):
                return {"commit": {"sha": state["dev_head"]}}
            if path.startswith("/compare/"):
                return {"commits": state["compare"], "total_commits": len(state["compare"])}
            return state["comments"].get(int(path.split("/")[2]), [])
        asked.append(path)
        if state["fail"]:
            raise changelog_prs.GitHubError(f"GitHub {path} - HTTP 502")
        if path == "/pulls":
            assert params.get("state") == "open"
            return state["pulls"]
        number = int(path.split("/")[2])
        return state["files"][number]

    file = tmp_path / "nexus_map_detail.json"
    file.write_text(json.dumps(DETAIL))
    monkeypatch.setattr(nexus_map, "DETAIL_FILE", file)
    monkeypatch.setattr(changelog_prs, "_token", lambda: "t0ken")
    monkeypatch.setattr(changelog_prs, "_client", lambda: FakeClient())
    monkeypatch.setattr(changelog_prs, "_get", fake_get)
    nexus_map._reset_for_tests()
    yield {"asked": asked, "asked_more": asked_more, "state": state, "file": file}
    nexus_map._reset_for_tests()


def client_as(user):
    app = FastAPI()
    app.include_router(nexus_map_router.router)
    app.dependency_overrides[get_current_user] = lambda: user
    app.dependency_overrides[get_db] = lambda: None
    return TestClient(app)


EMPLOYEE = {"email": "sam@greensglobal.com", "role": "employee", "level": 1}
ADMIN = {"email": "ada@greensglobal.com", "role": "administrator", "level": 4}
GUEST = {"email": "guest@vendor.example", "role": "employee", "level": 1, "external": True}


# ── home_of ──────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("path,want", CASES["cases"])
def test_home_of_agrees_with_the_shared_cases(path, want):
    assert nexus_map.home_of(path, HOMES) == want


def test_home_of_with_no_table_knows_nothing():
    assert nexus_map.home_of("backend/routers/tickets.py", None) is None


def test_touched_by_counts_files_per_module_most_first():
    got = nexus_map.touched_by([f["filename"] for f in FILES[12]], HOMES)
    assert got == [{"key": "tickets", "files": 3}, {"key": "nexus", "files": 1}]


# ── open pull requests ───────────────────────────────────────────────────────

def test_no_token_is_off_and_never_calls_github(github, monkeypatch):
    monkeypatch.setattr(changelog_prs, "_token", lambda: "")
    assert nexus_map.open_pulls() == {"enabled": False, "pulls": []}
    assert github["asked"] == []


def test_open_pulls_names_the_modules_each_touches(github):
    out = nexus_map.open_pulls()
    assert out["enabled"] is True and out["asOf"].endswith("Z")
    first, second = out["pulls"]
    assert first["number"] == 12 and first["author"] == "Pranshu Pandey" and first["base"] == "dev"
    # The renamed file counts where it came from too.
    assert first["modules"] == [{"key": "tickets", "files": 3}, {"key": "nexus", "files": 1},
                                {"key": "property-asset", "files": 1}]
    assert second["title"] == "Pull request 13" and second["draft"] is True and second["author"] == "dependabot"
    assert second["modules"] == []
    # Never an email, whoever the author is.
    assert "@" not in json.dumps(out)


def test_github_is_asked_once_per_ttl_and_files_once_per_commit(github, monkeypatch):
    nexus_map.open_pulls()
    nexus_map.open_pulls()
    assert github["asked"] == ["/pulls", "/pulls/12/files", "/pulls/13/files"]
    # The answer is old: the list is read again, the files of an unchanged commit are not.
    nexus_map._state["at"] = 0.0
    nexus_map.open_pulls()
    assert github["asked"][3:] == ["/pulls"]
    # A new commit on 12: its files are read again; 13 left the list and is forgotten.
    github["state"]["pulls"] = [{**PULLS[0], "head": {"sha": "ccc"}}]
    nexus_map._state["at"] = 0.0
    out = nexus_map.open_pulls()
    assert github["asked"][4:] == ["/pulls", "/pulls/12/files"]
    assert [p["number"] for p in out["pulls"]] == [12]
    assert list(nexus_map._touched) == ["12:ccc"]


def test_a_github_that_does_not_answer_is_quiet(github):
    github["state"]["fail"] = True
    out = nexus_map.open_pulls()
    assert out == {"enabled": True, "pulls": [], "unread": True}
    # ...and it is not asked again until the answer is old.
    nexus_map.open_pulls()
    assert github["asked"] == ["/pulls"]


def test_a_failure_later_keeps_the_last_good_answer(github):
    good = nexus_map.open_pulls()
    github["state"]["fail"] = True
    nexus_map._state["at"] = 0.0
    assert nexus_map.open_pulls() == good


def test_without_the_detail_file_pulls_are_listed_but_not_placed(github):
    github["file"].unlink()
    nexus_map._reset_for_tests()
    out = nexus_map.open_pulls()
    assert [p["modules"] for p in out["pulls"]] == [None, None]
    assert github["asked"] == ["/pulls"]


# ── the routes ───────────────────────────────────────────────────────────────

def test_pulls_route_for_someone_inside(github):
    r = client_as(EMPLOYEE).get("/nexus-map/pulls")
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is True and len(body["pulls"]) == 2
    assert body["detail"] is False       # an employee does not get Under the Hood


def test_pulls_route_tells_an_administrator_the_detail_is_there(github):
    assert client_as(ADMIN).get("/nexus-map/pulls").json()["detail"] is True
    github["file"].unlink()
    nexus_map._reset_for_tests()
    assert client_as(ADMIN).get("/nexus-map/pulls").json()["detail"] is False


def test_an_outside_guest_gets_neither_route(github):
    c = client_as(GUEST)
    assert c.get("/nexus-map/pulls").status_code == 404
    assert c.get("/nexus-map/detail").status_code == 404
    assert github["asked"] == []


def test_detail_is_refused_below_administrator_with_a_403_never_a_401(github, monkeypatch):
    monkeypatch.setattr(nexus_map, "may_see_detail", lambda user, db: False)
    r = client_as(EMPLOYEE).get("/nexus-map/detail")
    assert r.status_code == 403


def test_detail_for_an_administrator_is_the_file_as_written(github):
    r = client_as(ADMIN).get("/nexus-map/detail")
    assert r.status_code == 200
    assert r.json() == DETAIL
    assert r.headers["cache-control"] == "private, no-store"


def test_a_server_that_shipped_without_the_file_says_so(github):
    github["file"].unlink()
    nexus_map._reset_for_tests()
    assert client_as(ADMIN).get("/nexus-map/detail").json() == {"available": False}


def test_a_broken_file_is_no_file(github):
    github["file"].write_text("{not json")
    nexus_map._reset_for_tests()
    assert nexus_map.detail_bytes() is None and nexus_map.homes() is None


def test_may_see_detail(monkeypatch):
    assert nexus_map.may_see_detail(ADMIN, None) is True
    assert nexus_map.may_see_detail({**ADMIN, "external": True}, None) is False
    assert nexus_map.may_see_detail(None, None) is False
    # Below Administrator only the Build Mode grant opens it.
    grants = {"sam@greensglobal.com": 0, "dev@greensglobal.com": auth._MODULE_LEVEL_RANK["viewer"]}
    asked = []

    def level(email, module, db):
        asked.append(module)
        return grants[email]

    monkeypatch.setattr(auth, "_module_level", level)
    assert nexus_map.may_see_detail(EMPLOYEE, object()) is False
    assert nexus_map.may_see_detail({"email": "dev@greensglobal.com", "level": 1}, object()) is True
    assert set(asked) == {"build-mode"}


# ── Round 2: testing on the dev site, and an update's place on the map ──────
# (Neil, 12/09/2026, plan https://claude.ai/artifact/8VAedKnexrTivHk6dUpdcZ)

def _commit(sha, parents, message, date):
    return {"sha": sha, "parents": [{"sha": p} for p in parents], "author": {"login": "pranshuup"},
            "commit": {"message": message, "committer": {"date": date}}}


DEV_LINE = [
    _commit("d1", ["m0", "f1"], "Merge pull request #12 from Greens-Global/feat/a\n\nTickets: Mine leads", "2026-12-08T10:00:00Z"),
    _commit("f1", ["m0"], "feat: work inside the branch", "2026-12-08T09:00:00Z"),
    _commit("d2", ["d1"], "People: probation dates (#13)", "2026-12-08T12:00:00Z"),
    _commit("d3", ["d2", "f2"], "Merge pull request #14 from Greens-Global/feat/b\n\nA third change", "2026-12-09T10:00:00Z"),
    _commit("f2", ["d2"], "feat: more", "2026-12-09T09:00:00Z"),
]


def test_testing_lists_what_is_on_dev_and_not_in_production_newest_first(github):
    github["state"]["compare"] = DEV_LINE
    github["state"]["files"] = {**FILES, 14: [{"filename": "backend/ticket_sla.py"}]}
    out = nexus_map.open_pulls()
    rows = out["testing"]
    assert [r["number"] for r in rows] == [14, 13, 12]
    assert out["testingTotal"] == 3
    assert [r["title"] for r in rows] == ["A third change", "People: probation dates", "Tickets: Mine leads"]
    assert rows[0]["modules"] == [{"key": "tickets", "files": 1}]
    assert rows[0]["url"].endswith("/pull/14") and rows[0]["mergedAt"] == "2026-12-09T10:00:00Z"
    # A commit inside a branch is not a change of its own.
    assert "f1" not in json.dumps(rows)
    assert github["asked_more"][:2] == ["/branches/dev", "/compare/main...d3"]


def test_a_merged_pull_requests_files_are_asked_for_once(github):
    github["state"]["compare"] = DEV_LINE
    github["state"]["files"] = {**FILES, 14: []}
    nexus_map.open_pulls()
    before = list(github["asked"])
    nexus_map._state["at"] = 0.0
    nexus_map.open_pulls()
    # The open list again, and its unchanged commits' files are not; nor are the merged ones'.
    assert github["asked"][len(before):] == ["/pulls"]


def test_testing_that_github_will_not_say_is_left_out_not_an_error(github, monkeypatch):
    def broken(client, table):
        raise changelog_prs.GitHubError("GitHub /compare - HTTP 404")
    monkeypatch.setattr(nexus_map, "_read_testing", broken)
    out = nexus_map.open_pulls()
    assert "testing" not in out and out["enabled"] is True and len(out["pulls"]) == 2


NOTE_BODY = ("<!-- nexus-map-note -->\n### Nexus Map\n\nThis pull request touches **Tickets**.\n\n"
             '<!-- nexus-map-data {"v":1,"touched":[{"key":"tickets","files":2}],'
             '"changes":["Tickets now works with Tasks.","A --\\u003e B is new on the map."]} -->\n')


def test_note_data_reads_the_line_ci_writes():
    data = nexus_map._note_data(NOTE_BODY)
    assert data["changes"] == ["Tickets now works with Tasks.", "A --> B is new on the map."]
    assert nexus_map._note_data("no data here") is None
    assert nexus_map._note_data("<!-- nexus-map-data {broken -->") is None


def test_stamp_names_the_modules_and_the_map_changes(github):
    github["state"]["comments"] = {12: [{"body": "Looks good"}, {"body": NOTE_BODY}]}
    files = [f["filename"] for f in FILES[12]]
    out = nexus_map.stamp({"title": "x", "origin": "pr"}, {"kind": "pr", "number": 12, "files": files})
    assert out["title"] == "x"
    assert out["mapModules"][0] == {"key": "tickets", "files": 3}
    assert out["mapChanges"] == ["Tickets now works with Tasks.", "A --> B is new on the map."]


def test_stamp_is_quiet_without_the_detail_file_or_a_note(github):
    github["file"].unlink()
    nexus_map._reset_for_tests()
    out = nexus_map.stamp({"title": "x"}, {"kind": "commit", "files": ["backend/ticket_sla.py"]})
    assert out == {"title": "x"}
    # A GitHub that fails is no note.
    github["state"]["fail"] = True
    assert nexus_map.map_changes_of(12) is None


def test_a_follow_from_the_map_matches_every_update_that_touched_the_module():
    import changelog_reach

    class Sub:
        modules = ["map:tickets"]
        categories = []
    assert changelog_reach._matches(Sub, {"module": "Tasks", "mapModules": [{"key": "tickets", "files": 2}]})
    assert not changelog_reach._matches(Sub, {"module": "Tickets"})
    assert not changelog_reach._matches(Sub, {"module": "Tasks", "mapModules": [{"key": "tasks", "files": 1}]})


class _Row:
    def __init__(self, payload, created_at="2026-12-08T10:00:00Z"):
        self.payload, self.created_at = payload, created_at


class _FakeDb:
    def __init__(self, rows):
        self.rows, self.commits = rows, 0

    def query(self, _model):
        db = self

        class Q:
            def all(self):
                return db.rows
        return Q()

    def commit(self):
        self.commits += 1


def test_backfill_stamps_recent_updates_from_pull_requests_a_few_a_run(github, monkeypatch):
    from datetime import datetime, timezone
    import models
    monkeypatch.setattr(nexus_map, "BACKFILL_PER_RUN", 2)
    rows = [
        _Row({"origin": "pr", "prNumber": 12, "releasedAt": "2026-12-08T10:00:00Z"}),
        _Row({"origin": "pr", "prNumber": 13, "releasedAt": "2026-12-07T10:00:00Z"}),
        _Row({"origin": "pr", "prNumber": 12, "releasedAt": "2026-12-06T10:00:00Z"}),               # over the cap
        _Row({"origin": "pr", "prNumber": 12, "releasedAt": "2026-01-01T10:00:00Z"}),               # too old
        _Row({"origin": "manual", "releasedAt": "2026-12-08T10:00:00Z"}),                           # not from a PR
        _Row({"origin": "pr", "prNumber": 12, "mapModules": [], "releasedAt": "2026-12-08T10:00:00Z"}),  # done before
    ]
    db = _FakeDb(rows)
    now = datetime(2026, 12, 9, 20, tzinfo=timezone.utc)
    assert nexus_map.backfill_updates(db, models, now=now) == 2
    assert rows[0].payload["mapModules"][0] == {"key": "tickets", "files": 3}
    # Asked once even when nothing is named: it says so with [].
    assert rows[1].payload["mapModules"] == []
    assert "mapModules" not in rows[2].payload and "mapModules" not in rows[3].payload and "mapModules" not in rows[4].payload
    assert db.commits == 1
    # The next run takes the next one.
    assert nexus_map.backfill_updates(db, models, now=now) == 1
    assert rows[2].payload["mapModules"]


def test_backfill_does_nothing_without_a_token(github, monkeypatch):
    import models
    monkeypatch.setattr(changelog_prs, "_token", lambda: "")
    db = _FakeDb([_Row({"origin": "pr", "prNumber": 12, "releasedAt": "2026-12-08T10:00:00Z"})])
    assert nexus_map.backfill_updates(db, models) == 0
    assert github["asked"] == [] and db.commits == 0
