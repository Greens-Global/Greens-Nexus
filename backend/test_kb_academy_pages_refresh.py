"""Academy pages still as imported take the package's text, once (Neil,
12/15/2026). ONE FILE PER PROCESS."""
import json
import os
import tempfile

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

import pytest  # noqa: E402

import database  # noqa: E402
import kb_academy_seed  # noqa: E402
import kb_blocks  # noqa: E402
import kb_core  # noqa: E402
import models  # noqa: E402

OLD = kb_blocks.doc([kb_blocks.paragraph("Pending: the Operations Manager adds this before launch.")])


@pytest.fixture()
def db(tmp_path, monkeypatch):
    models.Base.metadata.drop_all(bind=database.engine)
    models.Base.metadata.create_all(bind=database.engine)
    s = database.SessionLocal()
    kb_academy_seed.apply_once(s)
    s.commit()
    yield s, tmp_path, monkeypatch
    s.close()


def _page(s, title):
    return s.query(models.KbDocument).filter(models.KbDocument.title == title).one()


def _as_imported(s, d, listed: dict):
    """Give the page the old import's text and list its hash, as production holds it."""
    kb_core.set_content(d, OLD)
    listed.setdefault(d.title, []).append(kb_academy_seed._blocks_hash(d.blocks))


def _publish_course(s, c):
    from routers import kb_training as kt
    user = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
    kt.publish_course(c.id, kt.PublishIn(change_note=""), user, s)


def _setup(db, published=("Site Profile: Temecula", "Greens Vehicle Storage Rules"), draft=("Cubby How-To: Notes",)):
    s, tmp_path, monkeypatch = db
    listed = {}
    for t in published + draft:
        _as_imported(s, _page(s, t), listed)
    edited = _page(s, "Greens Fees and Charges")   # a person's page: published, its hash not listed
    kb_core.set_content(edited, kb_blocks.doc([kb_blocks.paragraph("Neil's own words.")]))
    f = tmp_path / "prev.json"
    f.write_text(json.dumps({"pages": listed}))
    monkeypatch.setattr(kb_academy_seed, "PREV_PAGES", f)
    rv = s.query(models.KbCourse).filter(models.KbCourse.title == "RV & Boat Storage Fundamentals").one()
    rv_pages = [s.get(models.KbDocument, L["docId"]).title for L in json.loads(rv.draft)["lessons"] if L["type"] == "page"]
    for t in dict.fromkeys(published + ("Greens Fees and Charges",) + tuple(rv_pages)):
        kb_core.publish(s, _page(s, t), blocks=kb_blocks.loads(_page(s, t).blocks), title=t, summary="", change_kind="major",
                        change_note="First version", author="neil@greensglobal.com", approved_by="neil@greensglobal.com")
    s.commit()
    draft_ = json.loads(rv.draft)
    for L in draft_["lessons"]:   # pinned the way the 12/15/2026 publish pinned them
        if L["type"] == "page" and L["docId"] in {_page(s, t).id for t in published}:
            L["docVersion"] = "1.0"
    rv.draft = json.dumps(draft_)
    s.commit()
    _publish_course(s, rv)
    return s, rv


def test_a_published_page_as_imported_takes_the_package_text_as_its_next_version(db):
    s, rv = _setup(db)
    res = kb_academy_seed.refresh_pages_once(s)
    assert res == {"published": 2, "drafts": 1, "courses": 1}
    d = _page(s, "Site Profile: Temecula")
    assert (d.status, d.version) == ("approved", "1.1")
    assert "Pending" not in d.content_text and "until the site profile is filled in" in d.content_text
    v = s.query(models.KbPageVersion).filter(models.KbPageVersion.doc_id == d.id, models.KbPageVersion.version == "1.1").one()
    assert v.blocks == d.blocks and v.change_note == kb_academy_seed.PAGES_NOTE
    assert s.query(models.KbEvent).filter(models.KbEvent.doc_id == d.id, models.KbEvent.version == "1.1").count() == 1


def test_course_lessons_follow_the_new_version_live_and_in_the_version_row(db):
    s, rv = _setup(db)
    kb_academy_seed.refresh_pages_once(s)
    s.refresh(rv)
    ids = {_page(s, "Site Profile: Temecula").id, _page(s, "Greens Vehicle Storage Rules").id}
    live = [L["docVersion"] for L in json.loads(rv.lessons) if L.get("docId") in ids]
    assert live and set(live) == {"1.1"}
    cv = s.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == rv.id, models.KbCourseVersion.major == rv.major).one()
    assert [L["docVersion"] for L in json.loads(cv.lessons) if L.get("docId") in ids] == live
    others = [L["docVersion"] for L in json.loads(rv.lessons) if L["type"] == "page" and L["docId"] not in ids]
    assert others and "1.1" not in others   # pages it did not refresh keep their pins


def test_a_page_a_person_changed_is_left_alone_and_a_draft_just_takes_the_text(db):
    s, rv = _setup(db)
    kb_academy_seed.refresh_pages_once(s)
    fees = _page(s, "Greens Fees and Charges")
    assert (fees.version, fees.content_text) == ("1.0", "Neil's own words.")
    notes = _page(s, "Cubby How-To: Notes")
    assert notes.status == "draft" and notes.version == "0.1" and "Pending" not in notes.content_text
    untouched = _page(s, "Cubby How-To: Gate Code")   # never listed: the seed's own text stays as it is
    assert untouched.status == "draft"


def test_it_runs_once(db):
    s, rv = _setup(db)
    assert kb_academy_seed.refresh_pages_once(s) is not None
    d = _page(s, "Site Profile: Temecula")
    kb_core.set_content(d, OLD)
    s.commit()
    assert kb_academy_seed.refresh_pages_once(s) is None
    assert _page(s, "Site Profile: Temecula").content_text.startswith("Pending")
