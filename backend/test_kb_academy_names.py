"""Courses name what is on the screen (kb_academy_names). ONE FILE PER PROCESS."""
import kb_academy_names as n


def test_a_screen_name_is_bold_title_case():
    assert n.is_name("Review & Sign") and n.is_name("Push to This Device") and n.is_name("Workday")
    assert not n.is_name("yellow bar") and not n.is_name("Click a notice")
    assert not n.is_name("Leaving an announcement unacknowledged")
    assert not n.is_name("One Two Three Four Five Six Seven")


def test_names_come_from_the_words_not_the_figures():
    md = "Click **Review & Sign**.\n\n```figure\n{\"title\": \"**Not Prose**\"}\n```\n\nThen the **yellow bar**, then **Workday**."
    assert n.names_in(md) == {"Review & Sign", "Workday"}


def test_a_name_the_app_dropped_is_reported(tmp_path):
    (tmp_path / "pkg" / "courses" / "01-x" / "lessons").mkdir(parents=True)
    (tmp_path / "pkg" / "courses" / "01-x" / "lessons" / "01.md").write_text("Click **Send to Manager**, then **Old Button**. See **Gate Arm**.", encoding="utf-8")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "A.jsx").write_text("<button>Send to Manager</button>", encoding="utf-8")
    (tmp_path / "src" / "A.test.jsx").write_text("'Old Button'", encoding="utf-8")   # a test is not a screen
    out = n.missing(tmp_path / "pkg", tmp_path / "src", allow={"Gate Arm"})
    assert len(out) == 1 and "courses/01-x/lessons/01.md: **Old Button**" in out[0]


def test_every_name_the_courses_use_is_on_a_nexus_screen():
    out = n.missing()
    assert out == [], "\n" + "\n".join(out)


def test_the_allowed_list_holds_nothing_the_app_has():
    """A name the app does use never hides in the list: it would stop being checked."""
    app = n.app_text()
    assert sorted(a for a in n.allowed() if a in app) == []


def test_every_documentation_page_a_lesson_names_exists():
    """A lesson's `docs:` links to Documentation pages by id (12/24/2026): renaming or removing
    a page fails here until the lesson that links to it is updated."""
    assert len(n.doc_ids()) > 20
    assert n.missing_docs() == [], "\n" + "\n".join(n.missing_docs())
    linked = n.lesson_docs()
    assert any("01-nexus-fundamentals" in f for f in linked)


def test_a_page_the_guide_does_not_have_is_reported(tmp_path):
    (tmp_path / "pkg" / "courses" / "01-x" / "lessons").mkdir(parents=True)
    (tmp_path / "pkg" / "courses" / "01-x" / "lessons" / "01.md").write_text("---\ntitle: T\ndocs: workday, gone-page\n---\n\nBody.", encoding="utf-8")
    (tmp_path / "src" / "support").mkdir(parents=True)
    (tmp_path / "src" / "support" / "docsContent.js").write_text("export const DOCS = [\n  {\n    id: 'workday', name: 'Workday',\n  },\n];", encoding="utf-8")
    out = n.missing_docs(tmp_path / "pkg", tmp_path / "src")
    assert len(out) == 1 and "gone-page" in out[0]
