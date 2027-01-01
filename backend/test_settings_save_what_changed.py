"""Settings saves that keep what somebody else changed (settings review,
01/01/2027): Cubby Tasks' facility picks, Workflows, the three reminder
screens and Marketing's location groups - and the older request shapes still
answer. Plus the letterhead guards and a removed item type coming back whole.

Run with: python -m pytest test_settings_save_what_changed.py
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest                                   # noqa: E402
from fastapi import FastAPI                     # noqa: E402
from fastapi.testclient import TestClient       # noqa: E402

import cubby_tasks                              # noqa: E402
import database                                 # noqa: E402
import equipment_reminder_config as erc         # noqa: E402
import hr_letters                               # noqa: E402
import hr_probation                             # noqa: E402
import hr_reminder_config as hrc                # noqa: E402
import kb_reminder_config as krc                # noqa: E402
import models                                   # noqa: E402
import scoped_settings                          # noqa: E402
from auth import get_current_user               # noqa: E402
from routers import documents, items, marketing_groups   # noqa: E402
from workflows import settings as wf            # noqa: E402

ADMIN = {"email": "admin@greensglobal.com", "role": "administrator", "level": 4}
MANAGER = {"email": "mgr@greensglobal.com", "role": "manager", "level": 3}
STAFF = {"email": "amy@greensglobal.com", "role": "employee", "level": 1}
who = dict(ADMIN)
models.Base.metadata.create_all(bind=database.engine)
app = FastAPI()
for r in (documents.router, items.router, marketing_groups.router):
    app.include_router(r)
app.dependency_overrides[get_current_user] = lambda: dict(who)
client = TestClient(app)


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.NexusSetting, models.TaskProject, models.NexusEmployee, models.MarketingLocationGroup,
              models.DocLetterhead, models.HrPacketSetting, models.ItemType):
        s.query(m).delete()
    s.commit()
    _as(ADMIN)
    yield s
    s.close()


def _as(user):
    who.clear()
    who.update(user)


# ── Cubby Tasks ──────────────────────────────────────────────────────────────

def test_cubby_a_pick_changes_its_own_facility_only(db):
    db.add_all([models.TaskProject(id="p1", name="One"), models.TaskProject(id="p2", name="Two"),
                models.NexusEmployee(id="e", first_name="Amy", work_email="amy@greensglobal.com", status="active")])
    db.commit()
    cubby_tasks.save(db, {"projectsFor": {"A": "p1"}}, ADMIN)
    cubby_tasks.save(db, {"projectsFor": {"B": "p2"}}, ADMIN)           # from a page opened before A was picked
    cubby_tasks.save(db, {"managersFor": {"A": "amy@greensglobal.com"}}, ADMIN)
    got = cubby_tasks.settings(db)
    assert got["projects"] == {"A": "p1", "B": "p2"} and got["managers"] == {"A": "amy@greensglobal.com"}
    assert cubby_tasks.save(db, {"projectsFor": {"A": ""}}, ADMIN)["projects"] == {"B": "p2"}
    assert cubby_tasks.save(db, {"projects": {"A": "p1"}}, ADMIN)["projects"] == {"A": "p1"}   # the older, whole map
    with pytest.raises(ValueError):
        cubby_tasks.save(db, {"projectsFor": {"B": "nope"}}, ADMIN)


# ── Workflows ────────────────────────────────────────────────────────────────

def test_workflows_a_switch_puts_nothing_back_and_hosts_merge(db):
    wf.save(db, "", {"webhookHosts": ["a.com"]}, "x", secrets={"a.com": "one"})
    wf.save(db, "", {"enabled": False, "webhookHosts": ["a.com", "b.com"], "webhookHostsAdd": ["b.com"], "webhookHostsRemove": []},
            "x", secrets={"b.com": "two"})
    wf.save(db, "", {"ownerDigest": True}, "y")
    # A page that only ever saw a.com adds c.com and takes a.com off.
    wf.save(db, "", {"webhookHosts": ["c.com"], "webhookHostsAdd": ["C.com "], "webhookHostsRemove": ["a.com"]}, "y")
    db.commit()
    got = wf.public(db)
    assert got["enabled"] is False and got["ownerDigest"] is True
    assert got["webhookHosts"] == ["b.com", "c.com"] and wf.webhook_secret(db, "b.com") == "two"
    assert wf.webhook_secret(db, "a.com") == ""
    wf.save(db, "", {"webhookHosts": ["d.com"]}, "y")                   # the older, whole list
    assert wf.get(db)["webhookHosts"] == ["d.com"]


# ── Reminders ────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("cfg,mine,theirs", [
    (hrc, {"newStarter": {"daysBefore": [7]}}, {"rightToWork": {"enabled": False}}),
    (erc, {"service": {"daysBefore": [7]}}, {"overdue": {"enabled": False}}),
    (krc, {"owners": {"email": False}}, {"learners": {"enabled": False}}),
])
def test_reminders_merge_under_the_row_lock(db, monkeypatch, cfg, mine, theirs):
    """The other save lands while this one is on its way: what is stored when
    the lock is taken is what the change is laid over."""
    cfg.save_config(db, {}, ADMIN)
    real = scoped_settings.lock_row

    def late(session, key):
        monkeypatch.setattr(scoped_settings, "lock_row", real)
        other = database.SessionLocal()
        cfg.save_config(other, theirs, MANAGER)
        other.close()
        return real(session, key)
    monkeypatch.setattr(scoped_settings, "lock_row", late)
    cfg.save_config(db, mine, ADMIN)
    got = cfg._load(db)["config"]
    for part in (mine, theirs):
        for key, fields in part.items():
            assert {f: got[key][f] for f in fields} == fields
    with pytest.raises(hrc.ReminderConfigError):
        cfg.save_config(db, {"nope": {}}, ADMIN)


# ── Marketing location groups ────────────────────────────────────────────────

def _groups(body):
    return client.put("/marketing/groups", json=body)


def test_location_groups_keep_what_the_screen_never_saw(db):
    [a, b] = _groups({"groups": [{"name": "Storage", "places": ["S"]}, {"name": "Medical"}]}).json()["groups"]
    _groups({"groups": [a, b, {"name": "New"}], "changed": [], "deleted": []})      # a colleague adds one
    # This page saw two: it edits Storage and removes Medical.
    out = _groups({"groups": [{**a, "places": ["S", "T"]}], "changed": [a["id"]], "deleted": [b["id"]]}).json()["groups"]
    assert [(g["name"], g["places"]) for g in out] == [("Storage", ["S", "T"]), ("New", [])]
    # An unchanged group travels along but does not put an old copy back.
    out = _groups({"groups": [a], "changed": [], "deleted": []}).json()["groups"]
    assert out[0]["places"] == ["S", "T"]
    assert _groups({"groups": [{"name": "new "}], "changed": [], "deleted": []}).status_code == 422
    assert _groups({"groups": [b], "changed": [b["id"]], "deleted": []}).status_code == 409   # removed meanwhile


def test_the_older_request_deletes_no_group_it_left_out(db):
    [a, _b] = _groups({"groups": [{"name": "Storage"}, {"name": "Medical"}]}).json()["groups"]
    out = _groups({"groups": [{**a, "name": "Self Storage"}]}).json()["groups"]
    assert [g["name"] for g in out] == ["Self Storage", "Medical"]


# ── Letterheads ──────────────────────────────────────────────────────────────

def test_only_an_administrator_changes_the_default_letterhead(db):
    _as(STAFF)
    lid = client.post("/documents/letterheads", json={"name": "Mine"}).json()["id"]
    url = f"/documents/letterheads/{lid}"
    assert client.patch(url, json={"address": "1 Main"}).status_code == 200          # theirs while it is not the default
    _as(ADMIN)
    assert client.patch(url, json={"isDefault": True}).json()["isDefault"] is True
    _as(STAFF)
    assert client.patch(url, json={"address": "2 Main"}).status_code == 403
    assert client.delete(url).status_code == 403
    _as(ADMIN)
    assert client.patch(url, json={"address": "3 Main"}).status_code == 200
    assert client.delete(url).status_code == 200


def test_a_letterhead_picked_in_settings_is_not_deleted(db):
    db.add_all([models.DocLetterhead(id="lh", name="India"), models.DocLetterhead(id="free", name="Free")])
    db.commit()
    hr_letters.save_settings(db, "", {"letterheadId": "lh"}, "x")
    db.commit()
    r = client.delete("/documents/letterheads/lh")
    assert r.status_code == 409 and "the HR Letters settings" in r.json()["detail"]
    hr_letters.save_settings(db, "", {"letterheadId": ""}, "x")
    hr_probation.save_settings(db, "c1", {"letterheadId": "lh"}, "x")                # one company's own
    r = client.delete("/documents/letterheads/lh")
    assert r.status_code == 409 and "the Probation settings" in r.json()["detail"]
    db.add(models.HrPacketSetting(id="s", entity_id="c1", event="hire", letterhead_id="lh"))
    db.commit()
    assert "the Probation settings and the Hiring Documents settings" in client.delete("/documents/letterheads/lh").json()["detail"]
    assert client.delete("/documents/letterheads/free").status_code == 200


# ── Item types ───────────────────────────────────────────────────────────────

def test_a_removed_type_comes_back_with_its_settings(db):
    db.add_all([models.ItemType(name="Laptops", sort_order=1, borrowable=False, max_loan_days=3, created_by="neil@x.com"),
                models.ItemType(name="Tools", sort_order=2)])
    db.commit()
    _as(MANAGER)
    assert client.patch("/items/types/Laptops", json={"max_loan_days": 0}).status_code == 403
    assert client.delete("/items/types/Laptops").json() == ["Tools"]
    assert client.post("/items/types", json={"name": "Laptops"}).json() == ["Laptops", "Tools"]
    db.expire_all()
    row = db.get(models.ItemType, "Laptops")
    assert (row.borrowable, row.max_loan_days, row.created_by) == (False, 3, "neil@x.com")
    client.post("/items/types", json={"name": "Golf Carts"})
    assert db.get(models.ItemType, "Golf Carts").borrowable is None
