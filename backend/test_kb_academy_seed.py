"""Storage Academy importer: drafts only, once. ONE FILE PER PROCESS."""
import json
import os
import tempfile

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import kb_academy  # noqa: E402
import kb_academy_seed  # noqa: E402
import kb_access  # noqa: E402
import models  # noqa: E402
from kb_academy_testpkg import _pkg, _q  # noqa: E402  the same minimal package the content test validates

ROWS = (models.KbCollection, models.KbDocument, models.KbCourse, models.KbTrainingPlan, models.NexusSetting, models.NexusEmployee)


@pytest.fixture(autouse=True)
def _package(tmp_path, monkeypatch):
    assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
    models.Base.metadata.create_all(bind=database.engine)
    db = database.SessionLocal()
    for m in ROWS:
        db.query(m).delete()
    db.commit()
    monkeypatch.setattr(kb_academy, "MIN_READING", dict.fromkeys(kb_academy.ORDER, 0))
    root = _pkg(tmp_path)
    for f in root.glob("courses/*/course.json"):  # distinct titles: the importer finds courses by title
        c = json.loads(f.read_text())
        f.write_text(json.dumps(dict(c, title=c["slug"].replace("-", " ").title())))
    monkeypatch.setattr(kb_academy, "ROOT", root)
    yield db
    db.close()


def _counts(db):
    return {m.__tablename__: db.query(m).count() for m in ROWS}


def test_first_run_creates_drafts(_package):
    db = _package
    a = kb_academy.load(kb_academy.ROOT)
    res = kb_academy_seed.apply_once(db)
    assert res and res["pages"] == len(a.pages) and res["courses"] == len(a.courses)
    col = db.get(models.KbCollection, res["collection"])
    assert col.name == "Greens Storage Academy"
    parent = db.get(models.KbCollection, col.parent_id)
    assert parent.department == "Operations" and parent.parent_id == ""
    pages = db.query(models.KbDocument).all()
    assert len(pages) == len(a.pages)
    for p in pages:
        assert (p.status, p.collection_id, p.departments, p.major, p.minor) == ("draft", col.id, "Operations", 0, 1)
        assert p.require_ack == (p.page_type == "policy") and p.doc_code
    courses = {c.title: c for c in db.query(models.KbCourse).all()}
    assert len(courses) == len(a.courses)
    for spec in a.courses:
        c = courses[spec.title]
        assert c.status == "draft" and c.recert_months == 0 and c.departments == "Operations" and c.course_code
        assert len(json.loads(c.draft)["lessons"]) == len(spec.lessons)
    plan = db.get(models.KbTrainingPlan, res["plan"])
    assert plan.active is False and plan.due_days == 30
    ids = {c.id: t for t, c in courses.items()}
    assert [(i["kind"], ids[i["id"]]) for i in json.loads(plan.items)] == [("course", s.title) for s in a.courses if s.slug in a.plan["courses"]]   # the plan's six, not the manager course
    assert db.get(models.NexusSetting, kb_academy_seed.MARK)
    # Learning paths (11/07/2026): the plan is the onboarding path with its
    # stages, each course in one; courses carry the package's level and tags.
    assert plan.kind == "onboarding" and json.loads(plan.stages) == kb_academy_seed.ACADEMY_STAGES
    assert [i["stage"] for i in json.loads(plan.items)] == kb_academy_seed.ACADEMY_STAGE_OF
    assert all(c.level == "foundations" and c.tags == "storage, new hire" for c in courses.values())


def test_paths_pass_upgrades_a_plan_a_first_run_made_before_paths(_package):
    db = _package
    res = kb_academy_seed.apply_once(db)
    plan = db.get(models.KbTrainingPlan, res["plan"])
    # as the plan and the courses stood before 11/07/2026
    plan.kind, plan.stages = "custom", ""
    plan.items = json.dumps([{"kind": i["kind"], "id": i["id"]} for i in json.loads(plan.items)])
    for c in db.query(models.KbCourse).all():
        c.level, c.tags = "", ""
    db.commit()
    out = kb_academy_seed.apply_paths_once(db)
    assert out == {"plan": plan.id, "courses": len(kb_academy.ORDER)}
    db.expire_all()
    plan = db.get(models.KbTrainingPlan, plan.id)
    assert plan.kind == "onboarding" and json.loads(plan.stages) == kb_academy_seed.ACADEMY_STAGES
    assert [i["stage"] for i in json.loads(plan.items)] == kb_academy_seed.ACADEMY_STAGE_OF
    assert all(c.level == "foundations" for c in db.query(models.KbCourse).all())
    assert kb_academy_seed.apply_paths_once(db) is None   # marked: never again


def test_paths_pass_leaves_hand_set_values_alone(_package):
    db = _package
    res = kb_academy_seed.apply_once(db)
    plan = db.get(models.KbTrainingPlan, res["plan"])
    plan.kind, plan.stages = "role", json.dumps(["Mine"])
    for c in db.query(models.KbCourse).all():
        c.level, c.tags = "", ""
    c = db.query(models.KbCourse).first()
    c.level, c.tags = "advanced", "mine"
    db.commit()
    out = kb_academy_seed.apply_paths_once(db)
    assert out["plan"] == "" and out["courses"] == len(kb_academy.ORDER) - 1
    db.expire_all()
    assert db.get(models.KbTrainingPlan, plan.id).kind == "role"
    assert db.get(models.KbCourse, c.id).level == "advanced"


def test_page_lesson_points_at_the_created_page(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    page = db.query(models.KbDocument).one()
    lesson = json.loads(db.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one().draft)["lessons"][1]
    assert lesson["type"] == "page" and lesson["docId"] == page.id


def test_second_run_is_a_no_op(_package):
    db = _package
    assert kb_academy_seed.apply_once(db)
    before = _counts(db)
    assert kb_academy_seed.apply_once(db) is None
    assert _counts(db) == before


def test_existing_title_is_not_overwritten(_package):
    db = _package
    db.add(models.KbCourse(id="crs_mine", title="Nexus Fundamentals", description="MARKER", status="published"))
    db.commit()
    kb_academy_seed.apply_once(db)
    rows = db.query(models.KbCourse).filter(models.KbCourse.title == "Nexus Fundamentals").all()
    assert [(r.id, r.description) for r in rows] == [("crs_mine", "MARKER")]


def test_owner_falls_back_to_neil(_package):
    assert kb_academy_seed.owner_email(_package) == "neil@greensglobal.com"


def test_owner_is_operations_manager(_package):
    db = _package
    db.add(models.NexusEmployee(id="e1", first_name="O", last_name="M", work_email="ops.gone@example.com",
                                job_title="Operations Manager", status="offboarded"))
    db.add(models.NexusEmployee(id="e2", first_name="O", last_name="M", work_email="ops@example.com",
                                job_title="  operations manager ", status="active"))
    db.commit()
    assert kb_academy_seed.owner_email(db) == "ops@example.com"
    assert kb_academy_seed.apply_once(db)["owner"] == "ops@example.com"


def test_staff_cannot_see_drafts(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    staff = {"email": "staff@example.com", "level": 1}
    with pytest.raises(HTTPException) as e:
        kb_access.get_page(db, db.query(models.KbDocument).first().id, staff)
    assert e.value.status_code in (403, 404)
    with pytest.raises(HTTPException) as e:
        kb_access.get_course(db, db.query(models.KbCourse).first().id, staff)
    assert e.value.status_code in (403, 404)


def test_refuses_invalid_package(_package, monkeypatch):
    db = _package
    monkeypatch.setattr(kb_academy, "problems", lambda a: ["x"])
    assert kb_academy_seed.apply_once(db) is None
    assert all(n == 0 for n in _counts(db).values())


def test_unrelated_page_with_same_title_is_not_reused(_package):
    db = _package
    db.add(models.KbCollection(id="col_other", name="Other", parent_id="", department="HR"))
    db.add(models.KbDocument(id="kb_other", title="Gate Codes", status="approved", collection_id="col_other"))
    db.commit()
    kb_academy_seed.apply_once(db)
    page = db.query(models.KbDocument).filter(models.KbDocument.id != "kb_other").one()
    assert page.title == "Gate Codes" and page.status == "draft"
    lesson = json.loads(db.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one().draft)["lessons"][1]
    assert lesson["docId"] == page.id


def test_question_lesson_id_survives_import(_package, tmp_path, monkeypatch):
    db = _package
    (tmp_path / "tagged").mkdir()
    root = _pkg(tmp_path / "tagged", lambda c: c["quiz"]["questions"][0].update(lesson="01.md"))
    for f in root.glob("courses/*/course.json"):
        c = json.loads(f.read_text())
        f.write_text(json.dumps(dict(c, title=c["slug"].replace("-", " ").title())))
    monkeypatch.setattr(kb_academy, "ROOT", root)
    kb_academy_seed.apply_once(db)
    draft = json.loads(db.query(models.KbCourse).filter(models.KbCourse.title == "Nexus Fundamentals").one().draft)
    assert draft["quiz"]["questions"][0]["lessonId"] == draft["lessons"][0]["_id"] == "l_nexus-fundamentals_01"


def test_content_pass_refreshes_untouched_courses_and_figures_in_touched_ones(_package, tmp_path):
    db = _package
    kb_academy_seed.apply_once(db)   # the package as imported: no figures, one text lesson per course
    import kb_academy
    # the package grows: a figure in every first lesson, and a brand-new lesson in the first course
    for f in kb_academy.ROOT.glob("courses/*/lessons/01.md"):
        f.write_text(f.read_text() + '\n```figure\n{"kind": "steps", "title": "Flow", "items": [{"label": "One"}]}\n```\n', encoding="utf-8")
    first = sorted(kb_academy.ROOT.glob("courses/*"))[0]
    (first / "lessons" / "01a.md").write_text("---\ntitle: The Facility\nsummary: What a site is made of.\n---\n\nA fence, a gate, an office.\n", encoding="utf-8")
    cfg = json.loads((first / "course.json").read_text())
    cfg["lessons"].insert(1, {"file": "01a.md"})
    cfg["teaches"] = "Workday, Time Clock"   # Keeps Up: the tag reaches the imported course too
    (first / "course.json").write_text(json.dumps(cfg), encoding="utf-8")
    courses = {c.title: c for c in db.query(models.KbCourse).all()}
    # one course's lesson was saved by hand since the import (updated_at moves, like every save route)
    edited = db.get(models.KbCourse, courses["Hands On Check"].id)
    d = json.loads(edited.draft)
    d["lessons"][0]["blocks"]["content"].append({"type": "paragraph", "content": [{"type": "text", "text": "Edited by hand."}]})
    edited.draft, edited.updated_at = json.dumps(d), "2026-11-07T10:00:00"
    # another course was saved by hand without changing the seeded lesson: it keeps its lessons but still gets the figure
    saved = db.get(models.KbCourse, courses["Cubby Fundamentals"].id)
    saved.updated_at = "2026-11-07T10:00:00"
    db.commit()
    out = kb_academy_seed.apply_content_once(db)
    n = len(kb_academy.ORDER)
    assert out == {"pages": 0, "courses": n - 1, "lessons": n, "published": 0}   # every untouched course whole (one of them now two lessons), one figure into the saved course
    db.expire_all()
    for title, c in courses.items():
        d = json.loads(db.get(models.KbCourse, c.id).draft)
        has = any(b.get("type") == "figure" for b in d["lessons"][0]["blocks"]["content"])
        assert has == (title != "Hands On Check"), title
    d = json.loads(db.get(models.KbCourse, courses["Nexus Fundamentals"].id).draft)
    assert [L["title"] for L in d["lessons"]][:2] == [d["lessons"][0]["title"], "The Facility"]   # the new lesson landed, in place
    assert d["lessons"][1]["_id"] == "l_nexus-fundamentals_01a"   # by file name: the lessons after it keep theirs
    assert db.get(models.KbCourse, courses["Nexus Fundamentals"].id).teaches == "Workday, Time Clock"
    assert kb_academy_seed.apply_content_once(db) is None   # the package did not change
    # the package grows a course (the code's ORDER grows with it): the pass imports it as a draft
    import kb_academy as ka
    extra = kb_academy.ROOT / "courses" / "99-extra-course"   # sorts after every package course, so the slugs stay in ORDER
    (extra / "lessons").mkdir(parents=True)
    (extra / "lessons" / "01.md").write_text("---\ntitle: Extra Lesson\nsummary: s\n---\n\n## Hi\n\nMore words here.\n", encoding="utf-8")
    (extra / "course.json").write_text(json.dumps({"slug": "extra-course", "title": "Extra Course", "description": "d", "overview": ["o"], "est_minutes": 30,
                                                   "delivery": "online", "level": "core", "tags": "x", "min_reading_minutes": 0,
                                                   "lessons": [{"file": "01.md"}], "quiz": {"passPct": 80, "drawCount": 25, "maxTries": 3, "questions": [_q(i) for i in range(45)]}}), encoding="utf-8")
    monkeypatch_order = list(ka.ORDER) + ["extra-course"]
    ka.ORDER, saved = monkeypatch_order, ka.ORDER
    ka.MIN_READING["extra-course"] = 0
    try:
        out = kb_academy_seed.apply_content_once(db)
    finally:
        ka.ORDER = saved
    assert out == {"pages": 0, "courses": 1, "lessons": 0, "published": 0}
    made = db.query(models.KbCourse).filter(models.KbCourse.title == "Extra Course").one()
    assert made.status == "draft" and json.loads(made.draft)["lessons"][0]["title"] == "Extra Lesson"
    assert made.id not in [i["id"] for i in json.loads(db.query(models.KbTrainingPlan).one().items)]   # not in the plan: not added to it


# ---- "untouched" = nobody changed it since the package last wrote it (11/08/2026)

def _rewrite(old, new, teaches=None, draw=None):
    """The package changes every first lesson's words (and optionally teaches / drawCount)."""
    for f in kb_academy.ROOT.glob("courses/*/lessons/01.md"):
        f.write_text(f.read_text().replace(old, new), encoding="utf-8")
        cfg_path = f.parent.parent / "course.json"
        cfg = json.loads(cfg_path.read_text())
        if teaches is not None:
            cfg["teaches"] = teaches
        if draw is not None and cfg.get("quiz"):
            cfg["quiz"]["drawCount"] = draw
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")


def _first_text(db, title):
    c = db.query(models.KbCourse).filter(models.KbCourse.title == title).one()
    d = json.loads(c.draft) if c.draft else {"lessons": json.loads(c.lessons)}
    return json.dumps(d["lessons"][0]["blocks"]), d, c


def _publish(db, monkeypatch, title):
    from routers import kb_training
    monkeypatch.setattr(kb_training.kb_access, "get_course", lambda db_, cid, u: db_.get(models.KbCourse, cid))
    monkeypatch.setattr(kb_training.kb_access, "assert_edit_course", lambda *a: None)
    monkeypatch.setattr(kb_training, "builder", lambda *a: None)
    for p in db.query(models.KbDocument).all():
        p.status = "approved"
    db.commit()
    c = db.query(models.KbCourse).filter(models.KbCourse.title == title).one()
    kb_training.publish_course(c.id, kb_training.PublishIn(change_note="first"), {"email": "neil@greensglobal.com"}, db)
    db.expire_all()
    return db.get(models.KbCourse, c.id)


def test_importer_only_course_takes_every_rewrite_not_just_the_first(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    _rewrite("Hello there.", "Second words.")
    assert kb_academy_seed.apply_content_once(db)   # stamps updated_at on every course it rewrote
    _rewrite("Second words.", "Third words.")
    assert kb_academy_seed.apply_content_once(db)
    db.expire_all()
    assert "Third words." in _first_text(db, "Nexus Fundamentals")[0]


def test_teaches_and_draw_count_follow_the_package_into_an_importer_only_course(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    _rewrite("Hello there.", "Hello there.", teaches="Workday, Time Clock", draw=20)
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    _, d, c = _first_text(db, "Cubby Fundamentals")
    assert d["quiz"]["drawCount"] == 20 and d["teaches"] == "Workday, Time Clock" and c.teaches == "Workday, Time Clock"


def test_person_edited_course_keeps_its_words_and_its_teaches(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    c = db.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one()
    d = json.loads(c.draft)
    d["lessons"][0]["blocks"]["content"].append({"type": "paragraph", "content": [{"type": "text", "text": "Edited by hand."}]})
    d["teaches"] = "Tickets"
    d["quiz"]["drawCount"] = 30
    c.draft, c.teaches = json.dumps(d), "Tickets"
    db.commit()
    _rewrite("Hello there.", "New words.", teaches="Workday", draw=20)
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    blocks, d, c = _first_text(db, "Cubby Fundamentals")
    assert "New words." not in blocks and "Edited by hand." in blocks
    assert (d["teaches"], c.teaches, d["quiz"]["drawCount"]) == ("Tickets", "Tickets", 30)
    # and it stays a person's course on every later pass, whatever its updated_at says
    _rewrite("New words.", "Later words.")
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    assert "Later words." not in _first_text(db, "Cubby Fundamentals")[0]


def test_blank_teaches_on_a_person_edited_course_is_filled(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    c = db.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one()
    d = json.loads(c.draft)
    d["lessons"][0]["title"] = "Renamed By Hand"
    c.draft = json.dumps(d)
    db.commit()
    _rewrite("Hello there.", "Hello there.", teaches="Workday")
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    _, d, c = _first_text(db, "Cubby Fundamentals")
    assert d["lessons"][0]["title"] == "Renamed By Hand" and d["teaches"] == c.teaches == "Workday"


def test_published_importer_only_course_goes_live_with_the_release(_package, monkeypatch):
    """Neil, 12/24/2026: "as nexus updates these courses should update so they stay current".
    A published course nobody edited by hand takes the package AND is published by the pass."""
    db = _package
    kb_academy_seed.apply_once(db)
    live = _publish(db, monkeypatch, "Nexus Fundamentals")
    assert live.status == "published" and live.draft == "" and live.major == 1
    done = json.loads(live.lessons)[0]["_id"]
    _rewrite("Hello there.", "Rewritten words.", draw=20)
    out = kb_academy_seed.apply_content_once(db)
    assert out["published"] == 1          # the one published course; the drafts stay drafts
    db.expire_all()
    c = db.get(models.KbCourse, live.id)
    assert "Rewritten words." in c.lessons and json.loads(c.quiz)["drawCount"] == 20   # live, not waiting in a draft
    assert (c.status, c.draft, c.major) == ("published", "", 2)
    assert json.loads(c.lessons)[0]["_id"] == done          # a learner's finished lesson is still that lesson
    v = db.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == c.id, models.KbCourseVersion.major == 2).one()
    assert v.change_note == kb_academy_seed.PACKAGE_NOTE and "Rewritten words." in v.lessons
    drafts = [x for x in db.query(models.KbCourse).all() if x.id != c.id]
    assert drafts and all(x.status == "draft" and x.major == 0 for x in drafts)
    # still the package's own afterwards: the next release goes live too
    _rewrite("Rewritten words.", "Rewritten twice.")
    assert kb_academy_seed.apply_content_once(db)["published"] == 1
    db.expire_all()
    c = db.get(models.KbCourse, live.id)
    assert "Rewritten twice." in c.lessons and c.major == 3 and c.draft == ""


def test_a_course_that_teaches_more_than_twelve_modules_stays_the_packages_own_after_a_publish(_package, monkeypatch):
    """A publish keeps 12 modules of `teaches`. Nexus Fundamentals lists 15, so production's
    copy read as edited from the day it was published (12/15/2026) and no release reached it."""
    db = _package
    many = ", ".join(f"Module {i}" for i in range(1, 16))
    _rewrite("Hello there.", "Hello there.", teaches=many)
    kb_academy_seed.apply_once(db)
    live = _publish(db, monkeypatch, "Nexus Fundamentals")
    assert len(live.teaches.split(", ")) == 12
    _rewrite("Hello there.", "Rewritten words.", teaches=many)
    assert kb_academy_seed.apply_content_once(db)["published"] == 1
    db.expire_all()
    assert "Rewritten words." in db.get(models.KbCourse, live.id).lessons


def test_a_published_course_a_person_edited_keeps_its_draft_for_its_author(_package, monkeypatch):
    db = _package
    kb_academy_seed.apply_once(db)
    live = _publish(db, monkeypatch, "Nexus Fundamentals")
    from routers.kb_training import _draft_of
    draft = _draft_of(live)
    draft["lessons"][0]["blocks"]["content"].append({"type": "paragraph", "content": [{"type": "text", "text": "Typed by a person."}]})
    live.draft = json.dumps(draft)
    db.commit()
    _rewrite("Hello there.", "Rewritten words.")
    out = kb_academy_seed.apply_content_once(db)
    assert out["published"] == 0
    db.expire_all()
    c = db.get(models.KbCourse, live.id)
    assert c.major == 1 and "Rewritten words." not in c.lessons            # the live course is as its author left it
    assert "Typed by a person." in c.draft and "Rewritten words." not in c.draft   # and so is the draft


def test_a_release_does_not_publish_over_a_page_that_is_not_published(_package, monkeypatch):
    db = _package
    kb_academy_seed.apply_once(db)
    live = _publish(db, monkeypatch, "Nexus Fundamentals")
    for p in db.query(models.KbDocument).all():
        p.status = "draft"                       # the page a lesson points at is pulled back
    db.commit()
    _rewrite("Hello there.", "Rewritten words.")
    out = kb_academy_seed.apply_content_once(db)
    assert out["published"] == 0
    db.expire_all()
    c = db.get(models.KbCourse, live.id)
    assert c.major == 1 and "Rewritten words." not in c.lessons and "Rewritten words." in c.draft   # it waits in the draft, as before


def test_course_without_a_fingerprint_last_written_by_the_content_pass_counts_as_untouched(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    _rewrite("Hello there.", "Second words.")
    kb_academy_seed.apply_content_once(db)
    # rows from before fingerprints: none stored, updated_at = the content pass's run
    db.query(models.NexusSetting).filter(models.NexusSetting.key.like(kb_academy_seed.FP_PREFIX + "%")).delete(synchronize_session=False)
    db.commit()
    _rewrite("Second words.", "Third words.")
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    blocks, _, c = _first_text(db, "Nexus Fundamentals")
    assert "Third words." in blocks
    assert db.get(models.NexusSetting, kb_academy_seed.PREV_PREFIX + c.id)   # what it had is kept, recoverable


def _prev_file(tmp_path, monkeypatch, lessons, quiz):
    import kb_academy_seed as s
    f = tmp_path / "prev.json"
    f.write_text(json.dumps({"courses": {"Course A": {"lessons": s.lesson_sequence(lessons), "quiz": s.quiz_hash(quiz)}}}))
    monkeypatch.setattr(s, "PREV_LESSONS", f)


def test_previous_package_match(tmp_path, monkeypatch):
    """A course with no fingerprint (e.g. published as imported) counts as
    untouched only while its lessons, in order, and its quiz are exactly the
    old package's (figures aside)."""
    import kb_academy_seed as s
    words = {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Old words"}]}]}
    lessons = [{"type": "text", "title": "One", "blocks": words},
               {"type": "checkpoint", "title": "Check", "questions": [{"q": "Q1?"}, {"q": "Q2?"}]},
               {"type": "page", "title": "Gate Codes", "docId": "kb1"},
               {"type": "text", "title": "Two", "blocks": words}]
    quiz = {"questions": [{"q": "F1?", "_id": "q1"}, {"q": "F2?", "_id": "q2"}]}
    _prev_file(tmp_path, monkeypatch, lessons, quiz)

    def same(ls, qz=quiz, title="Course A"):
        return s._matches_previous_package(title, {"lessons": ls, "quiz": qz})
    fig = {"type": "figure", "attrs": {"kind": "steps"}}
    with_fig = [dict(lessons[0], blocks={"type": "doc", "content": words["content"] + [fig]})] + lessons[1:]
    assert same(with_fig, {"questions": [{"q": "F1?", "_id": "x"}, {"q": "F2?", "_id": "y"}]})   # figures and fresh question ids: still the package's
    assert not same(lessons, {"questions": [{"q": "F1?"}, {"q": "F2 edited?"}]})   # an edited quiz question
    assert not same(lessons[:-1])                                                  # a removed lesson
    assert not same([dict(lessons[0], title="Renamed")] + lessons[1:])             # a renamed lesson
    assert not same([lessons[0], dict(lessons[1], questions=[{"q": "Q1?"}, {"q": "Changed?"}])] + lessons[2:])   # an edited checkpoint
    assert not same(lessons[1:] + lessons[:1])                                     # reordered
    assert not same(lessons, title="Course B")
    assert not same([])


def test_academy_path_audience_is_never_filled_and_only_an_untouched_order_moves(_package):
    db = _package
    res = kb_academy_seed.apply_once(db)
    plan = db.get(models.KbTrainingPlan, res["plan"])
    by_id = {c.title: c.id for c in db.query(models.KbCourse).all()}
    slug_id = {s: by_id[s.replace("-", " ").title()] for s in kb_academy_seed.PREV_PLAN_ORDER}
    old = [slug_id[s] for s in kb_academy_seed.PREV_PLAN_ORDER]
    plan.audience = ""   # a plan made before the package named an audience
    plan.items = json.dumps([{"kind": "course", "id": i, "stage": kb_academy_seed.ACADEMY_STAGE_OF[n]} for n, i in enumerate(old)])
    db.commit()
    kb_academy_seed.apply_content_once(db)
    plan = db.get(models.KbTrainingPlan, plan.id)
    assert plan.audience == ""   # kb_daily would assign it to every current Operations hire: never filled
    new = [slug_id[s] for s in kb_academy.load(kb_academy.ROOT).plan["courses"]]
    assert new != old and [i["id"] for i in json.loads(plan.items)] == new   # the untouched old order follows the package


def test_academy_path_a_persons_order_or_stages_survive(_package):
    db = _package
    res = kb_academy_seed.apply_once(db)
    plan = db.get(models.KbTrainingPlan, res["plan"])
    by_id = {c.title: c.id for c in db.query(models.KbCourse).all()}
    old = [by_id[s.replace("-", " ").title()] for s in kb_academy_seed.PREV_PLAN_ORDER]
    mine = [old[1], old[0]] + old[2:]   # a person reordered it
    plan.items = json.dumps([{"kind": "course", "id": i, "stage": 0} for i in mine])
    db.commit()
    kb_academy_seed.apply_content_once(db)
    plan = db.get(models.KbTrainingPlan, plan.id)
    assert [i["id"] for i in json.loads(plan.items)] == mine
    # the old order but a person's own stages: left alone too
    plan.items = json.dumps([{"kind": "course", "id": i, "stage": 0} for i in old])
    plan.stages = json.dumps(["Everything"])
    db.commit()
    p = kb_academy.ROOT / "plan.json"
    p.write_text(json.dumps(dict(json.loads(p.read_text()), description="changed")))   # a new digest: the pass runs again
    kb_academy_seed.apply_content_once(db)
    plan = db.get(models.KbTrainingPlan, plan.id)
    assert [i["id"] for i in json.loads(plan.items)] == old


def test_an_authors_description_overview_or_minutes_reads_as_edited(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    for title, key, val in (("Nexus Fundamentals", "description", "Mine."), ("Cubby Fundamentals", "overview", ["My point"]),
                            ("Self Storage Fundamentals", "est_minutes", 999)):
        c = db.query(models.KbCourse).filter(models.KbCourse.title == title).one()
        d = json.loads(c.draft)
        d[key] = val
        c.draft = json.dumps(d)
    db.commit()
    _rewrite("Hello there.", "New words.")
    kb_academy_seed.apply_content_once(db)
    db.expire_all()
    for title in ("Nexus Fundamentals", "Cubby Fundamentals", "Self Storage Fundamentals"):
        assert "New words." not in _first_text(db, title)[0], title
    assert "New words." in _first_text(db, "Customer Service Sales Fundamentals")[0]   # an untouched one still follows


def test_a_save_seconds_after_the_content_pass_is_a_persons(_package):
    db = _package
    kb_academy_seed.apply_once(db)
    _rewrite("Hello there.", "Second words.")
    kb_academy_seed.apply_content_once(db)
    db.query(models.NexusSetting).filter(models.NexusSetting.key.like(kb_academy_seed.FP_PREFIX + "%")).delete(synchronize_session=False)
    mark = db.get(models.NexusSetting, kb_academy_seed.CONTENT_MARK)
    c = db.query(models.KbCourse).filter(models.KbCourse.title == "Cubby Fundamentals").one()
    from datetime import datetime, timedelta
    c.created_at = "2026-11-01T00:00:00"   # imported days ago
    c.updated_at = (datetime.fromisoformat(mark.updated_at) + timedelta(seconds=20)).isoformat()   # a person saved 20 s after the pass
    db.commit()
    assert not kb_academy_seed._untouched(db, c, json.loads(c.draft), mark)
    c.updated_at = mark.updated_at
    assert kb_academy_seed._untouched(db, c, json.loads(c.draft), mark)


def test_progress_ignores_a_stale_lesson_id(_package):
    """Rewritten lessons get new ids; an old tick in lessons_done is simply not counted."""
    import kb_core
    db = _package
    kb_academy_seed.apply_once(db)
    c = db.query(models.KbCourse).filter(models.KbCourse.title == "Nexus Fundamentals").one()
    d = json.loads(c.draft)
    c.lessons, c.quiz = json.dumps(d["lessons"]), json.dumps(d["quiz"])
    prog = models.KbCourseProgress(id="prg1", course_id=c.id, user_email="a@x.com", lessons_done=json.dumps(["l_nexus-fundamentals_07", d["lessons"][0]["_id"]]),
                                   quiz_score=None, passed=False, started_at="2026-11-01T00:00:00", completed_at="", course_major=0, unlock_rounds=0, certificate_id="")
    st = kb_core.training_status(db, c, prog)
    assert st["pct"] == round(100 * 1 / (len(d["lessons"]) + 1))


# ---- "publish": true - a new course goes live with its release (Neil, 12/24/2026)

def _marked(slug, keep_page=False):
    p = next(d for d in kb_academy.ROOT.glob("courses/*/course.json") if json.loads(d.read_text())["slug"] == slug)
    c = json.loads(p.read_text())
    lessons = [L for L in c["lessons"] if keep_page or "page" not in L]
    p.write_text(json.dumps(dict(c, publish=True, departments="IT", level="core", lessons=lessons)))


def _empty_draft(db, title, **more):
    """The course hr_onboarding_training.seed_paths makes when a path names one nobody has written."""
    c = models.KbCourse(**{**dict(id="crs_empty", course_code="", title=title, description="", status="draft", est_minutes=0, lessons="[]", quiz="{}",
                                  departments="IT", owner_email="neil@greensglobal.com", created_at="2026-12-24T21:25:00", updated_at="2026-12-24T21:25:00"), **more})
    db.add(c)
    db.commit()
    return c


def test_an_empty_draft_is_filled_and_published_once(_package):
    db = _package
    _marked("nexus-it")
    _empty_draft(db, "Nexus It")
    kb_academy_seed.apply_once(db)
    out = kb_academy_seed.apply_content_once(db)
    assert out["published"] == 1
    db.expire_all()
    c = db.get(models.KbCourse, "crs_empty")
    assert (c.status, c.major, c.draft, c.departments, c.level) == ("published", 1, "", "IT", "core")
    assert c.course_code.startswith("LRN-") and len(json.loads(c.lessons)) > 0 and len(json.loads(c.quiz)["questions"]) >= 45
    assert db.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == c.id).count() == 1
    assert db.query(models.KbCourse).filter(models.KbCourse.title == "Nexus It").count() == 1
    others = db.query(models.KbCourse).filter(models.KbCourse.status == "published").count()
    assert others == 1   # a course that does not ask for it stays a draft
    assert kb_academy_seed.apply_content_once(db) is None


@pytest.mark.parametrize("theirs", [
    dict(updated_at="2026-12-24T22:40:00"),                                   # a person saved it since
    dict(status="archived"),
    dict(status="draft", major=1, published_at="2026-12-24T21:30:00", updated_at="2026-12-24T22:40:00"),
])
def test_a_course_a_person_touched_is_never_published(_package, theirs):
    db = _package
    _marked("nexus-it")
    c = _empty_draft(db, "Nexus It", **theirs)
    before = c.status, c.major or 0
    kb_academy_seed.apply_once(db)
    assert kb_academy_seed.apply_content_once(db)["published"] == 0
    db.expire_all()
    c = db.get(models.KbCourse, "crs_empty")
    assert (c.status, c.major or 0) == before and c.lessons == "[]"


def test_a_course_with_an_unpublished_page_waits_as_a_draft(_package):
    db = _package
    _marked("nexus-it", keep_page=True)
    _empty_draft(db, "Nexus It")
    kb_academy_seed.apply_once(db)
    assert kb_academy_seed.apply_content_once(db)["published"] == 0
    db.expire_all()
    c = db.get(models.KbCourse, "crs_empty")
    assert c.status == "draft" and len(json.loads(c.draft)["lessons"]) == 3   # filled, and waiting for the page


def test_every_course_the_onboarding_paths_name_is_written():
    """12/24/2026: the paths went live naming eight courses that had no lessons."""
    from pathlib import Path
    import hr_onboarding_training as tr
    root = Path(kb_academy.__file__).parent / "kb_seed" / "academy"
    have = {c.title for c in kb_academy.load(root).courses if c.lessons}
    want = {t for _, _, _, titles in tr.PATHS for t in titles}
    assert want <= have, want - have
