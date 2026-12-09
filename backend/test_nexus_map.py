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
    state = {"fail": False, "pulls": PULLS, "files": FILES}

    def fake_get(client, path, **params):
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
    yield {"asked": asked, "state": state, "file": file}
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
