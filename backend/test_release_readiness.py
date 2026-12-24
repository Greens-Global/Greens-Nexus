"""What's New > Release (Neil, 12/21/2026) - release_readiness.py.

  * Super Administrators only: an Administrator or a guest gets a 403, never
    a 401 (the app reads a 401 as a dead sign-in);
  * ready only when every part was read and is clean; a part GitHub would not
    answer is named and never reads as ready;
  * it only ever READS GitHub.

No database, no network. Run: python -m pytest test_release_readiness.py -q
"""
import _testdb  # noqa: F401 - a throwaway database, before `database` is imported

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import changelog_prs
import nexus_map
import release_readiness as rr
from auth import get_current_user
from routers import release_readiness as route

SUPER = {"email": "super@greensglobal.com", "level": 5}
ADMIN = {"email": "admin@greensglobal.com", "level": 4}
GUEST = {"email": "guest@outside.com", "level": 5, "external": True}


def commit(sha, parents, message, hour=10):
    return {"sha": sha, "parents": [{"sha": p} for p in parents], "author": {"login": "pranshuup"},
            "commit": {"message": message, "committer": {"date": f"2026-12-21T{hour}:00:00Z"}}}


def run(name, conclusion, started="2026-12-21T10:00:00Z"):
    return {"name": name, "status": "completed" if conclusion else "in_progress", "conclusion": conclusion,
            "started_at": started, "html_url": f"https://github.com/run/{name}"}


class Reply:
    status_code = 200

    def __init__(self, text):
        self.text = text


class Client:
    """Reads only: anything but .get is an AttributeError."""
    def __init__(self, gh):
        self.gh = gh

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def get(self, url, params=None, headers=None):
        assert url.endswith("/contents/backend/models.py")
        return Reply(self.gh["models"][params["ref"]])


@pytest.fixture
def gh(monkeypatch):
    state = {
        "waiting": [commit("d1", ["m0"], "Tickets: Mine leads (#12)"), commit("d2", ["d1"], "Dev bar (#13)", 11)],
        "only_main": [], "open": [], "fail": "",
        "runs": [run("Lint", "success"), run("Build", "failure", "2026-12-21T09:00:00Z"), run("Build", "success")],
        "models": {"main": '    __tablename__ = "tasks"\n',
                   "dev": '    __tablename__ = "tasks"\n    __tablename__ = "uw_deals"\n'},
    }

    def fake_get(client, path, **params):
        if state["fail"] and state["fail"] in path:
            raise changelog_prs.GitHubError(f"GitHub {path} - HTTP 502")
        if path == "/branches/dev":
            return {"commit": {"sha": "d2"}}
        if path == "/commits/main":
            return {"commit": {"committer": {"date": "2026-12-20T21:24:38Z"}}}
        if path.startswith("/compare/main..."):
            return {"commits": state["waiting"], "total_commits": len(state["waiting"])}
        if path == "/compare/dev...main":
            return {"commits": state["only_main"], "total_commits": len(state["only_main"])}
        if path.endswith("/check-runs"):
            return {"check_runs": state["runs"]}
        if path.endswith("/files"):
            return []
        assert path == "/pulls"
        if params["base"] == "main":
            return state["open"]
        return [{"number": 12, "user": {"login": "pranshuup"}}, {"number": 13, "user": {"login": "neilkadakia"}}]

    monkeypatch.setattr(changelog_prs, "_token", lambda: "t0ken")
    monkeypatch.setattr(changelog_prs, "_client", lambda: Client(state))
    monkeypatch.setattr(changelog_prs, "_get", fake_get)
    nexus_map._reset_for_tests()
    rr._reset_for_tests()
    yield state
    nexus_map._reset_for_tests()
    rr._reset_for_tests()


def ask(user):
    app = FastAPI()
    app.include_router(route.router)
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app).get("/whats-new/release")


def test_super_administrators_only(gh):
    assert ask(SUPER).status_code == 200
    assert ask(ADMIN).status_code == 403
    assert ask(GUEST).status_code == 403


def test_ready_with_who_built_what_and_the_new_tables(gh):
    out = ask(SUPER).json()
    assert out["ready"] is True and out["unread"] == []
    assert out["waiting"]["total"] == 2
    assert [r["number"] for r in out["waiting"]["rows"]] == [13, 12]
    assert out["waiting"]["rows"][0]["author"] == "Neil Kadakia"
    assert out["tables"] == ["uw_deals"]
    # An older failed run of a check that passed since is not a failure.
    assert [c["name"] for c in out["checks"]["passed"]] == ["Build", "Lint"] and out["checks"]["failed"] == []
    assert out["github"].endswith("/compare/main...dev?expand=1")


@pytest.mark.parametrize("change", [
    {"runs": [run("Build", "failure")]},
    {"runs": [run("Build", None)]},
    {"runs": []},
    {"waiting": []},
    {"only_main": [commit("h1", ["m0"], "Hotfix: a push (#90)")]},
])
def test_not_ready(gh, change):
    gh.update(change)
    assert rr.readiness()["ready"] is False


def test_a_release_merge_on_main_is_not_a_missing_hotfix(gh):
    gh["only_main"] = [commit("r1", ["m0", "d0"], "Merge pull request #1589 from Greens-Global/dev\n\nAll changes")]
    assert rr.readiness()["onlyMain"] == []


def test_a_part_github_will_not_answer_is_named_and_never_ready(gh):
    gh["fail"] = "/check-runs"
    out = rr.readiness()
    assert out["checks"] is None and out["unread"] == ["checks"] and out["ready"] is False
    assert out["waiting"]["total"] == 2


def test_an_open_release_is_the_link(gh):
    gh["open"] = [{"number": 99, "title": "Release", "html_url": "https://github.com/x/y/pull/99"}]
    out = rr.readiness()
    assert out["pull"]["number"] == 99 and out["github"].endswith("/pull/99")


def test_no_token_is_off_not_an_error(monkeypatch):
    monkeypatch.setattr(changelog_prs, "_token", lambda: "")
    assert rr.readiness() == {"enabled": False}
