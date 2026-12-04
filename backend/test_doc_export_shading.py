"""Paragraph shading in the PDF matches the editor: shading alone paints
behind the text with no box or padding (a Word import's white #FFFFFF
shading on bullets shifted and spaced them in Preview & Send); a border
keeps its padded box."""
import unittest

from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, Table

from services.doc_export import _shaded_para, render_pdf, tiptap_to_blocks


class ShadingTests(unittest.TestCase):
    def setUp(self):
        self.style = getSampleStyleSheet()["Normal"]

    def test_shading_alone_is_a_plain_paragraph(self):
        f = _shaded_para("Cash handling", self.style, {"background": "#FFFFFF"}, 468)
        self.assertIsInstance(f, Paragraph)
        self.assertEqual(f.style.backColor.hexval().lower(), "0xffffff")
        self.assertEqual(f.style.leftIndent, self.style.leftIndent)

    def test_bad_color_is_ignored(self):
        f = _shaded_para("x", self.style, {"background": "not-a-color"}, 468)
        self.assertIsInstance(f, Paragraph)
        self.assertIsNone(f.style.backColor)

    def test_border_keeps_the_box(self):
        f = _shaded_para("x", self.style, {"border": "1px solid #000000", "background": "#eeeeee"}, 468)
        self.assertIsInstance(f, Table)

    def test_shaded_bullets_render(self):
        item = lambda text, bg: {"type": "listItem", "content": [{"type": "paragraph",  # noqa: E731
                                 "attrs": {"backgroundColor": bg}, "content": [{"type": "text", "text": text}]}]}
        body = {"type": "doc", "content": [{"type": "bulletList", "content": [
            item("Plain", None), item("Shaded", "#FFFFFF")]}]}
        pdf = render_pdf("T", [], [tiptap_to_blocks(body, {})], [], None, None)
        self.assertTrue(pdf.startswith(b"%PDF"))


if __name__ == "__main__":
    unittest.main()
