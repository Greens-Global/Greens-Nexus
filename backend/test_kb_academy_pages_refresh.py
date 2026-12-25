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


# --- 12/16/2026: a refresh keeps an importer's course the importer's, the
# --- second refresh, and a course that reads as a known state.

def _fp_row(s, c):
    return s.get(models.NexusSetting, kb_academy_seed.FP_PREFIX + c.id)


def _draft(c):
    from routers.kb_training import _draft_of
    return _draft_of(c)


def test_a_refresh_that_moves_a_courses_pins_leaves_it_the_importers(db):
    s, rv = _setup(db)
    kb_academy_seed._stamp(s, rv.id, _draft(rv))   # published exactly as the importer wrote it
    s.commit()
    assert kb_academy_seed.refresh_pages_once(s)["courses"] == 1
    s.refresh(rv)
    assert _fp_row(s, rv).value == kb_academy_seed._fp(_draft(rv))
    assert kb_academy_seed._untouched(s, rv, _draft(rv), None)


def test_a_refresh_never_stamps_a_course_a_person_changed(db):
    s, rv = _setup(db)   # its pins were set by hand before the publish: not what the importer stamped
    before = _fp_row(s, rv).value
    assert before != kb_academy_seed._fp(_draft(rv))
    kb_academy_seed.refresh_pages_once(s)
    s.refresh(rv)
    assert _fp_row(s, rv).value == before
    assert not kb_academy_seed._untouched(s, rv, _draft(rv), None)


def test_the_second_refresh_has_its_own_list_mark_and_note(db):
    s, rv = _setup(db)
    _, tmp_path, monkeypatch = db
    d = _page(s, "Greens Vehicle Storage Rules")
    f = tmp_path / "prev_rules.json"
    f.write_text(json.dumps({"pages": {d.title: [kb_academy_seed._blocks_hash(d.blocks)]}}))
    monkeypatch.setattr(kb_academy_seed, "PREV_PAGES_RULES", f)
    assert kb_academy_seed.refresh_rule_pages_once(s) == {"published": 1, "drafts": 0, "courses": 1}
    d = _page(s, "Greens Vehicle Storage Rules")
    assert d.version == "1.1" and "Planned Non-Operation" in d.content_text
    v = s.query(models.KbPageVersion).filter(models.KbPageVersion.doc_id == d.id, models.KbPageVersion.version == "1.1").one()
    assert v.change_note == kb_academy_seed.PAGES_RULES_NOTE
    assert _page(s, "Site Profile: Temecula").content_text.startswith("Pending")   # the first refresh's page is not this one's
    assert s.get(models.NexusSetting, kb_academy_seed.PAGES_MARK) is None
    assert kb_academy_seed.refresh_rule_pages_once(s) is None
    assert kb_academy_seed.refresh_pages_once(s) is not None   # and the first still runs by its own mark


def _typed_into(s, rv, words):
    """A person typed into the PUBLISHED course, as production's was on 12/15/2026."""
    lessons = json.loads(rv.lessons)
    first = next(L for L in lessons if L["type"] == "text")
    first["blocks"] = kb_blocks.doc([kb_blocks.paragraph(words)])
    rv.lessons = json.dumps(lessons)
    s.commit()


def _known(db, rv, draft):
    _, tmp_path, monkeypatch = db
    f = tmp_path / "known.json"
    f.write_text(json.dumps({"courses": {rv.title: [{"lessons": kb_academy_seed.lesson_sequence(draft["lessons"]),
                                                     "quiz": kb_academy_seed.quiz_hash(draft["quiz"])}]}}))
    monkeypatch.setattr(kb_academy_seed, "KNOWN_COURSES", f)


def test_a_course_that_reads_as_a_known_state_takes_the_package_and_goes_live(db):
    """Until 12/24/2026 the package went into the draft and the live course waited for Publish.
    Neil, 12/24/2026: "as nexus updates these courses should update so they stay current" -
    a published course that is still the package's own is published by the release."""
    s, rv = _setup(db)
    _typed_into(s, rv, "Typed into the live course.")
    assert not kb_academy_seed._untouched(s, rv, _draft(rv), None)
    _known(db, rv, _draft(rv))
    assert kb_academy_seed._untouched(s, rv, _draft(rv), None)
    major = rv.major
    assert kb_academy_seed.apply_content_once(s)["published"] >= 1
    s.refresh(rv)
    assert rv.status == "published" and rv.major == major + 1 and not rv.draft
    assert "Typed into the live course." not in rv.lessons            # the live course reads as the package does
    assert _fp_row(s, rv).value == kb_academy_seed._fp(_draft(rv))    # and is still the package's own for the next release


def test_a_course_a_person_changed_any_other_way_stays_theirs(db):
    s, rv = _setup(db)
    _typed_into(s, rv, "Typed into the live course.")
    _known(db, rv, _draft(rv))
    _typed_into(s, rv, "And then changed again by its author.")
    assert not kb_academy_seed._untouched(s, rv, _draft(rv), None)
    kb_academy_seed.apply_content_once(s)
    s.refresh(rv)
    assert "And then changed again by its author." in rv.lessons
    assert not rv.draft or "And then changed again by its author." in rv.draft


def test_the_shipped_lists_name_the_packages_own_courses_and_pages():
    import kb_academy
    import kb_media
    a = kb_academy.load(kb_academy.ROOT)
    known = json.loads(kb_academy_seed.KNOWN_COURSES.read_text(encoding="utf-8"))["courses"]
    assert known and set(known) <= {c.title for c in a.courses}
    for states in known.values():
        assert states and all(s_["lessons"] and s_["quiz"] for s_ in states)
    prev = json.loads(kb_academy_seed.PREV_PAGES_RULES.read_text(encoding="utf-8"))["pages"]
    now = {p.title: kb_academy_seed._blocks_hash(kb_blocks.dumps(kb_blocks.sanitize(p.blocks, image_ok=kb_media.is_storage_url))) for p in a.pages.values()}
    assert prev and set(prev) <= set(now)
    for title, hashes in prev.items():
        assert hashes and now[title] not in hashes   # a page already current is never "the old text"


# --- 12/16/2026: an older release that starts beside a newer one puts nothing
# --- back, and a course nobody changed gets no draft.

def _mark(s):
    row = s.get(models.NexusSetting, kb_academy_seed.CONTENT_MARK)
    return row.value if row is not None else None


def _seen_list(s):
    return kb_academy_seed._seen(s)


def _as_package(monkeypatch, digest):
    import kb_academy
    monkeypatch.setattr(kb_academy, "digest", lambda root: digest)


def _newer_release_wrote(s, rv, words):
    """The newer release's lessons in the draft, stamped as the importer's own."""
    draft = _draft(rv)
    first = next(L for L in draft["lessons"] if L["type"] == "text")
    first["blocks"] = kb_blocks.doc([kb_blocks.paragraph(words)])
    rv.draft = json.dumps(draft)
    kb_academy_seed._stamp(s, rv.id, draft)
    s.commit()


def test_an_older_release_starting_beside_a_newer_one_puts_nothing_back(db):
    s, _, monkeypatch = db
    rv = s.query(models.KbCourse).filter(models.KbCourse.title == "RV & Boat Storage Fundamentals").one()
    _as_package(monkeypatch, "older")
    assert kb_academy_seed.apply_content_once(s) is not None
    _as_package(monkeypatch, "newer")
    assert kb_academy_seed.apply_content_once(s) is not None
    assert (_mark(s), _seen_list(s)) == ("newer", ["older", "newer"])
    _newer_release_wrote(s, rv, "The newer release's words.")
    assert kb_academy_seed._untouched(s, rv, _draft(rv), None)   # the very course an older pass would have taken back

    _as_package(monkeypatch, "older")   # the outgoing release restarts for a few seconds after the swap
    assert kb_academy_seed.apply_content_once(s) is None
    s.refresh(rv)
    assert "The newer release's words." in rv.draft
    assert (_mark(s), _seen_list(s)) == ("newer", ["older", "newer"])

    _as_package(monkeypatch, "newest")   # a package this database never took still runs
    assert kb_academy_seed.apply_content_once(s) is not None
    assert (_mark(s), _seen_list(s)) == ("newest", ["older", "newer", "newest"])
    s.refresh(rv)
    assert "The newer release's words." not in rv.draft


def test_a_release_live_before_the_list_was_kept_writes_itself_down(db):
    s, _, monkeypatch = db
    s.add(models.NexusSetting(key=kb_academy_seed.CONTENT_MARK, value="live", updated_by="startup", updated_at=kb_core.now()))
    s.commit()
    _as_package(monkeypatch, "live")
    assert kb_academy_seed.apply_content_once(s) is None
    assert _seen_list(s) == ["live"]
    _as_package(monkeypatch, "next")
    assert kb_academy_seed.apply_content_once(s) is not None
    _as_package(monkeypatch, "live")   # and so it knows itself as the older one afterwards
    assert kb_academy_seed.apply_content_once(s) is None
    assert _mark(s) == "next"


def test_a_removed_mark_still_forces_the_pass(db):
    s, _, monkeypatch = db
    _as_package(monkeypatch, "one")
    assert kb_academy_seed.apply_content_once(s) is not None
    s.delete(s.get(models.NexusSetting, kb_academy_seed.CONTENT_MARK))
    s.commit()
    assert kb_academy_seed.apply_content_once(s) is not None   # a person took the mark away on purpose
    assert _mark(s) == "one"


def test_a_persons_published_course_that_already_reads_as_the_package_gets_no_draft(db):
    s, rv = _setup(db)   # published with its pins set by hand: a person's course to the importer
    _, _, monkeypatch = db
    assert not kb_academy_seed._untouched(s, rv, _draft(rv), None) and not rv.draft
    _as_package(monkeypatch, "a new package")
    assert kb_academy_seed.apply_content_once(s) is not None
    s.refresh(rv)
    assert not rv.draft   # every lesson already holds the package's figures: nothing to publish


def test_a_lesson_that_gains_its_figures_still_lands_in_the_draft(db):
    s, rv = _setup(db)
    _, _, monkeypatch = db
    lessons = json.loads(rv.lessons)
    hit = next(L for L in lessons if L["type"] == "text" and any(b.get("type") == "figure" for b in L["blocks"].get("content") or []))
    hit["blocks"] = kb_academy_seed._without_figures(hit["blocks"])   # the lesson as it read before the package drew it
    rv.lessons = json.dumps(lessons)
    s.commit()
    _as_package(monkeypatch, "a new package")
    kb_academy_seed.apply_content_once(s)
    s.refresh(rv)
    got = next(L for L in json.loads(rv.draft)["lessons"] if L.get("title") == hit["title"])
    assert any(b.get("type") == "figure" for b in got["blocks"]["content"])
    assert not any(b.get("type") == "figure" for b in next(L for L in json.loads(rv.lessons) if L.get("title") == hit["title"])["blocks"]["content"])


def test_a_draft_that_is_exactly_the_live_course_is_emptied_once(db):
    s, rv = _setup(db)
    from routers.kb_training import _live_of
    unpublished = s.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one()
    before = unpublished.draft
    theirs = _live_of(rv)
    theirs["description"] = "An author's unpublished edit."
    rv.draft = json.dumps(theirs)
    s.commit()
    assert kb_academy_seed.clear_unchanged_drafts_once(s) == {"cleared": 0}   # a draft that differs in anything is left alone
    s.refresh(rv)
    assert "An author's unpublished edit." in rv.draft

    s.delete(s.get(models.NexusSetting, kb_academy_seed.DRAFTS_MARK))
    rv.draft = json.dumps(_live_of(rv))   # what the content pass left on production's courses
    s.commit()
    assert kb_academy_seed.clear_unchanged_drafts_once(s) == {"cleared": 1}
    s.refresh(rv)
    s.refresh(unpublished)
    assert rv.draft == "" and rv.status == "published"
    assert unpublished.status == "draft" and unpublished.draft == before   # a course never published keeps its draft

    rv.draft = json.dumps(_live_of(rv))
    s.commit()
    assert kb_academy_seed.clear_unchanged_drafts_once(s) is None   # once
    s.refresh(rv)
    assert rv.draft
