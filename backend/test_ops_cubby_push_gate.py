"""ops_cubby_push gates (12/09/2026): a Manager and above by tier, never
under Act As, and only the production API writes."""
import pytest
from fastapi import HTTPException

import ops_cubby_push as p


def test_may_push_is_manager_tier_and_never_under_act_as():
    assert not p.may_push(None)
    assert not p.may_push({"level": 2})
    assert p.may_push({"level": 3})
    assert p.may_push({"level": 5})
    assert not p.may_push({"level": 5, "acting_as": "someone@example.com"})


def test_require_push_refuses_act_as_before_anything_else():
    with pytest.raises(HTTPException) as e:
        p.require_push(None, {"level": 5, "acting_as": "someone@example.com"})
    assert e.value.status_code == 403 and e.value.detail == p.ACTING_AS


@pytest.mark.parametrize("site,ok", [("", False), ("greens-nexus-api-dev", False), ("Greens-Nexus-DEV-api", False),
                                     ("greens-nexus-api", True)])
def test_only_the_production_api_writes(monkeypatch, site, ok):
    monkeypatch.setenv("WEBSITE_SITE_NAME", site)
    assert p.writes_allowed_here() is ok


def test_write_refuses_off_production_before_any_http(monkeypatch):
    monkeypatch.setenv("WEBSITE_SITE_NAME", "greens-nexus-api-dev")
    monkeypatch.setattr(p, "is_on", lambda db: True)
    monkeypatch.setattr(p.httpx, "post", lambda *a, **k: pytest.fail("no HTTP off production"))
    with pytest.raises(p.PushOff):
        p.change_rent(None, "L1", 10000, "2027-01-01", "2026-12-01")


def test_change_rate_sends_only_the_rates_given(monkeypatch):
    sent = []
    monkeypatch.setattr(p, "_write", lambda db, path, body, gate=None: sent.append(body) or {})
    p.change_rate(None, "G1", 12300, None)
    p.change_rate(None, "G1", None, 9900)
    assert sent == [{"pricingGroups": [{"pricingGroupId": "G1", "standardRate": 12300}]},
                    {"pricingGroups": [{"pricingGroupId": "G1", "webRate": 9900}]}]
    with pytest.raises(ValueError):
        p.change_rate(None, "G1", None, None)


def test_unknown_outcome():
    import cubby
    assert p.unknown(cubby.CubbyError(0, "timeout"))
    assert p.unknown(cubby.CubbyError(502, "bad gateway"))
    assert not p.unknown(cubby.CubbyError(400, "bad request"))
    assert not p.unknown(cubby.CubbyError(503, p.WRITE_MISSING))
