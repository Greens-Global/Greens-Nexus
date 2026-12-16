"""
What's New > Builders (Neil, 12/16/2026) - routers/builders.py.

  * Administrators and above only: a Manager or an outside guest gets a 403,
    never a 401 (the app reads a 401 as a dead sign-in);
  * a server that shipped without the file says so (`available: false`);
  * a GitHub login of ours carries the person's Nexus name and work email;
    Claude's work nobody could be matched to says so; anyone else keeps the
    name git has for them;
  * a new file from the next deploy is read without a restart.

No database, no network. Run: python -m pytest test_builders.py -q
"""
import json
import os
import tempfile

# Its own throwaway database, like every test file here: nothing in this file
# reads one, but importing `database` binds to whatever DATABASE_URL names.
_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import pytest                                              # noqa: E402
from fastapi import FastAPI                                # noqa: E402
from fastapi.testclient import TestClient                  # noqa: E402

from auth import get_current_user                          # noqa: E402
from routers import builders                               # noqa: E402

STATS = {
    "v": 1, "builtAt": "2026-12-16T07:34:12Z", "sha": "412507d", "since": "2026-05-26T02:43:09Z",
    "pullsRead": 3, "totals": {"today": 1000, "files": 10},
    "people": [
        {"login": "neilkadakia", "gitName": "Neil Kadakia", "today": 600, "todayClaude": 200, "modules": [["tasks", 400]],
         "all": {"added": 900, "commits": 9}, "d90": {}, "d30": {}, "weeks": [0] * 12},
        {"login": "git:someone@example.com", "gitName": "Some One", "today": 300, "modules": [],
         "all": {"added": 300, "commits": 3}, "d90": {}, "d30": {}, "weeks": [0] * 12},
        {"login": "claude-not-matched", "gitName": "", "today": 100, "modules": [],
         "all": {"added": 100, "commits": 1}, "d90": {}, "d30": {}, "weeks": [0] * 12},
    ],
    "modules": [{"key": "tasks", "lines": 400, "people": [["neilkadakia", 400]]}],
}

ADMIN = {"email": "admin@greensglobal.com", "level": 4}
SUPER = {"email": "super@greensglobal.com", "level": 5}
MANAGER = {"email": "manager@greensglobal.com", "level": 3}
GUEST = {"email": "guest@outside.com", "level": 5, "external": True}


@pytest.fixture
def stats_file(tmp_path, monkeypatch):
    file = tmp_path / "builders_stats.json"
    file.write_text(json.dumps(STATS))
    monkeypatch.setattr(builders, "STATS_FILE", file)
    builders._cache.update(mtime=None, data=None)
    yield file
    builders._cache.update(mtime=None, data=None)


def client_as(user):
    app = FastAPI()
    app.include_router(builders.router)
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


@pytest.mark.parametrize("user", [MANAGER, GUEST, {"email": "x@greensglobal.com", "level": 1}])
def test_below_administrator_or_outside_is_a_403_never_a_401(stats_file, user):
    r = client_as(user).get("/whats-new/builders")
    assert r.status_code == 403
    assert "people" not in r.text


@pytest.mark.parametrize("user", [ADMIN, SUPER])
def test_an_administrator_and_a_super_administrator_read_it(stats_file, user):
    r = client_as(user).get("/whats-new/builders")
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is True
    assert body["totals"]["today"] == 1000
    assert [p["login"] for p in body["people"]] == ["neilkadakia", "git:someone@example.com", "claude-not-matched"]


def test_people_carry_their_nexus_name_and_email(stats_file):
    people = {p["login"]: p for p in client_as(ADMIN).get("/whats-new/builders").json()["people"]}
    assert people["neilkadakia"]["name"] == "Neil Kadakia"
    assert people["neilkadakia"]["email"] == "neil@greensglobal.com"
    assert people["git:someone@example.com"]["name"] == "Some One"
    assert people["git:someone@example.com"]["email"] == ""
    assert people["claude-not-matched"]["unmatched"] is True
    assert people["claude-not-matched"]["email"] == ""


def test_a_server_that_shipped_without_the_file_says_so(tmp_path, monkeypatch):
    monkeypatch.setattr(builders, "STATS_FILE", tmp_path / "missing.json")
    builders._cache.update(mtime=None, data=None)
    r = client_as(ADMIN).get("/whats-new/builders")
    assert r.status_code == 200
    assert r.json() == {"available": False}


def test_a_broken_file_is_not_there(tmp_path, monkeypatch):
    file = tmp_path / "builders_stats.json"
    file.write_text("{not json")
    monkeypatch.setattr(builders, "STATS_FILE", file)
    builders._cache.update(mtime=None, data=None)
    assert client_as(ADMIN).get("/whats-new/builders").json() == {"available": False}


def test_the_next_deploys_file_is_read_without_a_restart(stats_file):
    c = client_as(ADMIN)
    assert c.get("/whats-new/builders").json()["totals"]["today"] == 1000
    newer = {**STATS, "totals": {"today": 2000, "files": 11}}
    stats_file.write_text(json.dumps(newer))
    st = stats_file.stat()
    os.utime(stats_file, (st.st_atime, st.st_mtime + 5))
    assert c.get("/whats-new/builders").json()["totals"]["today"] == 2000
