"""The PDF (Preview & Send) lays text out where the Document Builder does
(a Word import of the hiring packet, 12/04/2026): text on the page margin,
a tab line at its paragraph's indent, the empty line a closing line break
leaves, and lists at their indent numbered "1.".

Run: python -m unittest test_doc_export_editor_layout
"""
import io
import unittest

from pypdf import PdfReader

from services.doc_export import _runs_to_markup, render_pdf, tiptap_to_blocks

SETUP = {"size": "letter", "margins": "normal"}   # 1in = 72pt
MARGIN = 72


def _p(text, attrs=None, extra=None):
    content = [{"type": "text", "text": text}] + (extra or [])
    return {"type": "paragraph", "attrs": attrs or {}, "content": content}


def _positions(body):
    pdf = render_pdf("T", [], [tiptap_to_blocks({"type": "doc", "content": body}, {})], [], None, SETUP)
    out = {}

    def visit(text, cm, tm, _font, _size):
        if text.strip() and not text.startswith("Page"):
            out.setdefault(text.strip(), (cm[4] + tm[4], cm[5] + tm[5]))
    PdfReader(io.BytesIO(pdf)).pages[0].extract_text(visitor_text=visit)
    return out


class EditorLayoutTests(unittest.TestCase):
    def test_text_starts_on_the_margin(self):
        x, _ = _positions([_p("Plain")])["Plain"]
        self.assertAlmostEqual(x, MARGIN, delta=0.5)

    def test_a_tab_line_keeps_its_indent(self):
        pos = _positions([_p("City:", {"indentLeft": 18}, [{"type": "tab"}])])
        self.assertAlmostEqual(pos["City:"][0], MARGIN + 18, delta=0.5)

    def test_a_hanging_tab_line_starts_at_its_first_line(self):
        attrs = {"indentLeft": 126, "indentFirst": -108}
        pos = _positions([_p("Name:", attrs, [{"type": "tab"}, {"type": "text", "text": "x"}])])
        self.assertAlmostEqual(pos["Name:"][0], MARGIN + 18, delta=0.5)

    def test_a_closing_line_break_keeps_its_empty_line(self):
        runs = tiptap_to_blocks({"type": "doc", "content": [_p("A", extra=[{"type": "hardBreak"}])]}, {})[0]["runs"]
        self.assertTrue(_runs_to_markup(runs).endswith("<br/>&nbsp;"))
        plain = _positions([_p("A"), _p("B")])
        broken = _positions([_p("A", extra=[{"type": "hardBreak"}]), _p("B")])
        self.assertGreater(plain["B"][1] - broken["B"][1], 8)   # B sits a line lower

    def test_a_list_sits_at_its_indent_numbered_with_a_period(self):
        item = {"type": "listItem", "content": [_p("First")]}
        pos = _positions([{"type": "orderedList", "attrs": {"indent": 18}, "content": [item]}])
        self.assertAlmostEqual(pos["First"][0], MARGIN + 18, delta=0.5)
        self.assertIn("1.", pos)

    def test_a_list_with_no_indent_takes_half_an_inch(self):
        item = {"type": "listItem", "content": [_p("Item")]}
        pos = _positions([{"type": "bulletList", "content": [item]}])
        self.assertAlmostEqual(pos["Item"][0], MARGIN + 36, delta=0.5)


class TallTableRowTests(unittest.TestCase):
    """12/23/2026: a job description kept in one table cell was taller than a
    page, so the document - and the offer it goes with - could not be made."""

    def _pages(self, body):
        pdf = render_pdf("T", [], [tiptap_to_blocks({"type": "doc", "content": body}, {})], [], None, SETUP)
        return [p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages]

    def _cell(self, first, last):
        rows = [{"type": "tableRow", "content": [{"type": "tableCell", "attrs": {}, "content": [
            _p(f"Line {i} of the duties") for i in range(first, last)]}]}]
        return {"type": "table", "content": rows}

    def test_a_row_taller_than_a_page_runs_onto_the_next(self):
        pages = self._pages([self._cell(0, 120)])
        self.assertGreater(len(pages), 1)
        for i in range(120):
            self.assertEqual(sum(p.count(f"Line {i} of") for p in pages), 1, i)

    def test_a_row_that_fits_a_page_is_never_cut(self):
        pages = self._pages([_p(f"Intro {i}") for i in range(20)] + [self._cell(0, 20)])
        self.assertEqual(len(pages), 2)
        self.assertNotIn("of the duties", pages[0])


if __name__ == "__main__":
    unittest.main()
