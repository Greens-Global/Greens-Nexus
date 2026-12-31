"""Post To Intacct, an access of its own (Neil, 12/30/2026): who holds it, who
may hand it out, and the one-time move of the people who could post before.
ONE FILE PER PROCESS - it binds `database` to its own throwaway SQLite.

    python -m pytest test_post_access.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import accounting_assumptions as assumptions  # noqa: E402
import ama_review  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import post_access_seed as seed  # noqa: E402
from routers import groups  # noqa: E402

TEAM = [("Charmi", "Desai", "owner"), ("Urmi", "Gor", "employee"), ("Priyanka", "Sahu", "employee"), ("Vinod", "Bhole", "employee"), ("Neil", "Kadakia", "owner"),
        ("Natasha", "Ponponne", "employee"), ("Pranshu", "Pandey", "owner")]


def mail(first):
    return f"{first.lower()}@example.com"


@pytest.fixture(autouse=True)
def db(monkeypatch):
    assert str(database.engine.url) == f"sqlite:///{_tmp.name}"
    monkeypatch.setattr(assumptions, "AMA_BOOKKEEPERS_FALLBACK", [])
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    s = database.SessionLocal()
    s.add(m.NexusGroup(id="acct", name="Accounting Manager", allowed_modules="accounting:full", is_job_role=1))
    for first, last, tier in TEAM:
        s.add(m.NexusEmployee(id=first, first_name=first, last_name=last, work_email=mail(first), status="active"))
        s.add(m.NexusRole(email=mail(first), role=tier))
        s.add(m.NexusGroupMember(group_id="acct", email=mail(first)))      # everyone here has Accounting at Full
    s.commit()
    cache.module_grants.invalidate()
    yield s
    s.close()


def hold(db, gid, mods, *emails):
    db.merge(m.NexusGroup(id=gid, name=gid, allowed_modules=mods))
    db.add_all([m.NexusGroupMember(group_id=gid, email=e) for e in emails])
    db.commit()


def test_accounting_at_full_and_a_high_tier_do_not_post_without_the_grant(db):
    assert ama_review.pushers(db) == [] and ama_review.bookkeepers(db) == []
    assert not ama_review.may_push(db, mail("Pranshu")) and not ama_review.may_push(db, mail("Natasha")) and not ama_review.may_push(db, "")


def test_editor_posts_full_is_also_a_bookkeeper_and_viewer_opens_nothing(db):
    hold(db, "a", "intacct-post:editor", mail("Neil"))
    hold(db, "b", "accounting:viewer, intacct-post:full", mail("Urmi"))
    hold(db, "c", "intacct-post:viewer", mail("Natasha"))
    hold(db, "d", "not-intacct-post:full,intacct-posting:full", mail("Pranshu"))      # a name that only looks like it
    assert set(ama_review.pushers(db)) == {mail("Neil"), mail("Urmi")}
    assert ama_review.bookkeepers(db) == [mail("Urmi")]
    assert ama_review.may_push(db, mail("Neil").upper()) and not ama_review.is_bookkeeper(db, mail("Neil"))
    hold(db, "e", "intacct-post:full", mail("Neil"))                                  # the best of two groups counts
    assert ama_review.is_bookkeeper(db, mail("Neil"))


def test_acting_as_a_bookkeeper_does_not_lend_their_access(db):
    """Neil, 12/30/2026: "make sure no one except those that have authorization
    to write to intacct can use it"."""
    import audit_capture
    from routers import roles
    hold(db, "b", "intacct-post:full", mail("Urmi"))
    hold(db, "n", "intacct-post:editor", mail("Neil"))
    cache.module_grants.invalidate()

    def seen(real, acting=""):
        _, token = audit_capture.begin_request("/x", "POST")
        try:
            audit_capture.note_identity(real, acting)
            me = acting or real
            return ama_review.may_push(db, me), ama_review.is_bookkeeper(db, me), roles._can_post_entries(db, me)
        finally:
            audit_capture.end_request(token)
    assert seen(mail("Urmi")) == (True, True, True)
    assert seen(mail("Pranshu")) == (False, False, False)                              # the highest tier, no access
    assert seen(mail("Pranshu"), mail("Urmi")) == (False, False, False)                # nor by acting as Urmi
    assert seen(mail("Neil"), mail("Urmi")) == (True, False, True)                     # Neil posts himself; he is no bookkeeper
    assert seen(mail("Urmi"), mail("Natasha")) == (False, False, False)                # acting as somebody without it


def test_somebody_who_left_no_longer_posts_and_nothing_waits_on_them(db):
    hold(db, "b", "intacct-post:full", mail("Urmi"), mail("Vinod"))
    db.get(m.NexusEmployee, "Vinod").status = "offboarded"
    db.commit()
    assert ama_review.pushers(db) == [mail("Urmi")]
    db.add(m.NexusEmployee(id="v2", first_name="Vinod", last_name="Bhole", work_email=mail("Vinod"), status="active"))      # hired again
    db.commit()
    assert ama_review.may_push(db, mail("Vinod"))


def test_the_same_five_people_keep_it_and_nobody_else_gets_it(db):
    out = seed.apply_once(db)
    assert (sorted(out["bookkeepers"]), out["others"]) == (sorted(map(mail, ("Charmi", "Urmi", "Priyanka", "Vinod"))), [mail("Neil")])
    assert sorted(ama_review.pushers(db)) == sorted(map(mail, ("Charmi", "Urmi", "Priyanka", "Vinod", "Neil")))
    assert mail("Neil") not in ama_review.bookkeepers(db)                             # nothing waits on him (12/17/2026)
    made = {g.name: (g.allowed_modules, g.is_job_role, g.tier or "", g.company_id or "") for g in db.query(m.NexusGroup).filter(m.NexusGroup.created_by == seed.BY)}
    assert made == {"Bookkeepers": ("intacct-post:full", 0, "", ""), "Post To Intacct": ("intacct-post:editor", 0, "", "")}


def test_it_runs_once_so_a_change_in_roles_and_access_stands(db):
    seed.apply_once(db)
    db.query(m.NexusGroupMember).filter_by(email=mail("Vinod")).filter(m.NexusGroupMember.group_id != "acct").delete()
    db.commit()
    assert seed.apply_once(db) is None and not ama_review.may_push(db, mail("Vinod"))


def test_a_list_saved_in_the_old_settings_is_the_one_that_moves(db):
    db.add(m.AccountingAmaSetting(entity_code="", bookkeepers=[mail("Natasha")]))
    db.commit()
    assert seed.apply_once(db) == {"bookkeepers": [mail("Natasha")], "others": [mail("Neil")]}


def test_a_group_that_already_gives_it_is_left_alone(db):
    hold(db, "mine", "intacct-post:editor", mail("Urmi"))
    assert seed.apply_once(db) == {"bookkeepers": [], "others": []}
    assert ama_review.pushers(db) == [mail("Urmi")]


def test_an_empty_people_list_is_looked_at_again_next_time(db):
    db.query(m.NexusEmployee).delete()
    db.commit()
    assert seed.apply_once(db) == {"bookkeepers": [], "others": []} and db.get(m.NexusSetting, seed.MARK) is None


def test_two_people_with_one_first_name_are_never_guessed_between(db):
    db.add(m.NexusEmployee(id="p2", first_name="Priyanka", last_name="Other", work_email="priyanka2@example.com", status="active"))
    db.commit()
    assert not {mail("Priyanka"), "priyanka2@example.com"} & set(seed.apply_once(db)["bookkeepers"])


def test_only_a_super_administrator_gives_it_or_adds_somebody_to_it(db):
    admin, sup = {"email": "admin@example.com", "level": 4, "role": "administrator"}, {"email": mail("Neil"), "level": 5, "role": "owner"}
    for level in ("editor", "full"):
        with pytest.raises(HTTPException) as e:
            groups._guard_owner_only_grants(admin, db, [{"id": "intacct-post", "level": level}])
        assert e.value.status_code == 403
        groups._guard_owner_only_grants(sup, db, [{"id": "intacct-post", "level": level}])
    g = m.NexusGroup(id="x", name="x", allowed_modules="intacct-post:editor")
    with pytest.raises(HTTPException):
        groups._guard_holds_owner_only(admin, db, g)
    groups._guard_holds_owner_only(sup, db, g)
    assert "intacct-post" in auth.OWNER_ONLY_GRANTS
