"""An older version never replaces a newer one (deploy_order.py), and the two
server deploys ask it. No network.  python -m pytest test_deploy_order.py"""
import json
from pathlib import Path

import pytest
import yaml

import deploy_order as D

A, B = "a" * 40, "b" * 40
FLOWS = Path(__file__).resolve().parent.parent / ".github" / "workflows"


def _boom(*_):
    raise OSError("no answer")


def _go(live=B, said="behind", event="push", attempt=1, read=None, compare=None):
    return D.may_go(event, attempt, A, read or (lambda: live), compare or (lambda _: said))


def test_only_a_newer_version_that_is_live_stops_a_deploy():
    go, level, why = _go(said="ahead")
    assert (go, level) == (False, "notice") and "bbbbbbb is live and newer" in why and "re-run" in why
    for said in ("behind", "diverged", "identical", ""):
        assert _go(said=said)[0] is True, said
    assert _go(live=A, compare=_boom)[0] is True                  # the same commit: nothing to compare


def test_a_deploy_started_by_hand_always_goes():
    """How a release is rolled back."""
    assert _go(said="ahead", event="workflow_dispatch", read=_boom)[:2] == (True, "notice")
    assert _go(said="ahead", attempt=2, read=_boom)[:2] == (True, "notice")


@pytest.mark.parametrize("broken", [{"read": _boom}, {"live": ""}, {"compare": _boom}])
def test_a_check_that_cannot_tell_never_holds_a_deploy_back(broken):
    go, level, why = _go(**broken)
    assert (go, level) == (True, "warning") and "unchecked" in why


def test_waiting_for_the_server_to_say_it_runs_this_commit():
    now, said = [0.0], iter([_boom, lambda: B, lambda: "", lambda: A])

    def wait(read, minutes=5):
        return D.wait_live(A, read, minutes, clock=lambda: now[0], sleep=lambda s: now.__setitem__(0, now[0] + s))
    assert wait(lambda: next(said)()) is True and now[0] == 30     # restarting, the old code, no word, then this one
    assert wait(lambda: B, minutes=1) is False


def test_the_commands_the_deploys_run(monkeypatch, tmp_path, capsys):
    out = tmp_path / "out"
    monkeypatch.setattr(D, "STAMP", tmp_path / "deployed_commit.json")
    for k, v in {"GITHUB_SHA": A, "GITHUB_EVENT_NAME": "push", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_OUTPUT": str(out),
                 "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t"}.items():
        monkeypatch.setenv(k, v)
    assert D.commit() == "" and D.main(["stamp"]) == 0 and D.commit() == A
    asked = []

    def answer(url, headers=None):
        asked.append(url)
        return {"commit": B} if url.endswith("/version") else {"status": "ahead"}
    monkeypatch.setattr(D, "_get", answer)
    assert D.main(["may-go", "https://api.test/"]) == 0 and out.read_text() == "go=false\n"
    assert asked[0] == "https://api.test/version" and f"/repos/o/r/compare/{A}...{B}" in asked[1]
    monkeypatch.setattr(D, "wait_live", lambda *a: False)
    assert D.main(["wait-live", "https://api.test", "1"]) == 1 and D.main(["wait-live", "https://api.test", "1", "--only-say"]) == 0
    assert "::error::" in capsys.readouterr().out and D.main([]) == 2
    (tmp_path / "deployed_commit.json").write_text(json.dumps({"commit": "<script>"}))
    assert D.commit() == ""


@pytest.mark.parametrize("name", ["dev_greens-nexus-api-dev.yml", "main_greens-nexus-api.yml"])
def test_both_server_deploys_go_one_at_a_time_and_ask_first(name):
    jobs = yaml.safe_load((FLOWS / name).read_text(encoding="utf-8"))["jobs"]
    build, deploy = jobs["build"], jobs["deploy"]
    group = deploy["concurrency"]
    assert group["cancel-in-progress"] is False and group["queue"] == "max"      # one waiting is never dropped for another
    assert build["timeout-minutes"] <= 20 and deploy["timeout-minutes"] <= 60
    assert any("deploy_order.py stamp" in (s.get("run") or "") for s in build["steps"])
    steps = deploy["steps"]
    ask = next(i for i, s in enumerate(steps) if s.get("id") == "order")
    assert "deploy_order.py may-go" in steps[ask]["run"]
    for i, s in enumerate(steps):                                                # nothing that ships code runs without the answer
        if "webapps-deploy" in (s.get("uses") or "") or "slot swap -g" in (s.get("run") or "") and "Swap" in s["name"]:
            assert i > ask and ("steps.order.outputs.go == 'true'" in s["if"] or "steps.slot.outputs.ready == 'true'" in s["if"]), s["name"]
    slot = next((s for s in steps if s.get("id") == "slot"), None)
    assert slot is None or slot["if"] == "steps.order.outputs.go == 'true'"      # no slot = none of the staging steps run
