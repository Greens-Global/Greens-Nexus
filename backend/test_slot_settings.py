"""A release never swaps the iPhone push settings out (slot_settings.py). No
network.  python -m pytest test_slot_settings.py"""
import json
from pathlib import Path

import yaml

import apns
import slot_settings as S

FLOW = Path(__file__).resolve().parent.parent / ".github" / "workflows" / "main_greens-nexus-api.yml"
KEY = "-----BEGIN PRIVATE KEY-----\nabc=\n-----END PRIVATE KEY-----"
FULL = {"APNS_KEY_ID": "K1", "APNS_TEAM_ID": "T1", "APNS_KEY": KEY}


def _rows(**held):
    return [{"name": n, "value": v, "slotSetting": False} for n, v in {"DATABASE_URL": "secret", **held}.items()]


def test_the_names_are_the_ones_the_server_reads():
    assert set(S.NAMES) == {apns.KEY_ID, apns.TEAM_ID, apns.KEY, apns.KEY_PATH}


def test_what_staging_lacks_or_has_differently_is_copied_and_nothing_else():
    assert S.to_copy(_rows(**FULL), _rows())[0] == FULL
    assert S.to_copy(_rows(**FULL), _rows(**{**FULL, "APNS_KEY_ID": "old"}))[0] == {"APNS_KEY_ID": "K1"}
    assert S.to_copy(_rows(**FULL), _rows(**FULL))[0] == {}


def test_staging_is_never_blanked_so_the_swap_brings_them_back():
    for production in (_rows(), _rows(APNS_KEY=" ", APNS_KEY_ID=None)):
        new, level, said = S.to_copy(production, _rows(**FULL))
        assert new == {} and level == "warning" and "brings back" in said
    assert "neither" in S.to_copy(_rows(), _rows())[2]


def test_the_command_writes_the_file_and_shows_no_value(tmp_path, capsys):
    a, b, out = tmp_path / "a", tmp_path / "b", tmp_path / "out"
    a.write_text(json.dumps(_rows(**FULL)))
    b.write_text(json.dumps(_rows()))
    assert S.main([str(a), str(b), str(out)]) == 0
    assert json.loads(out.read_text()) == FULL
    lines = capsys.readouterr().out.splitlines()
    assert all(f"::add-mask::{x}" in lines for x in ("K1", "T1", *KEY.splitlines()))
    shown = " ".join(x for x in lines if not x.startswith("::add-mask::"))
    assert "APNS_KEY_ID" in shown and not any(v in shown for v in ("K1", "T1", "abc=", "secret"))
    out.unlink()
    assert S.main([str(a), str(a), str(out)]) == 0 and not out.exists()
    assert S.main([]) == 2


def test_the_release_copies_them_before_the_new_code_starts_and_never_stops_for_it():
    steps = yaml.safe_load(FLOW.read_text(encoding="utf-8"))["jobs"]["deploy"]["steps"]
    at = {s["name"]: i for i, s in enumerate(steps)}
    i = next(i for i, s in enumerate(steps) if "slot_settings.py" in (s.get("run") or ""))
    assert i < at["Start staging slot for this deploy"] < at["Swap staging into production (zero downtime)"]
    step = steps[i]
    assert step["continue-on-error"] is True and step["if"] == "steps.slot.outputs.ready == 'true'"
    sets = [x for x in step["run"].splitlines() if "appsettings set" in x]
    assert len(sets) == 1 and '--slot "$SLOT"' in sets[0] and "-o none" in sets[0]      # staging only, nothing shown
