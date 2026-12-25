"""Documents (DMS) - Phase 4: TipTap JSON -> renderable blocks -> PDF/DOCX.
Phase 7: alignment/color/font/hyperlink formatting added to the block model
so those editor features aren't silently stripped on export.

Single AST walk (tiptap_to_blocks) shared by both exporters so table/list/image/
merge-field handling isn't duplicated between the reportlab and python-docx
paths. Unknown TipTap node types (blockquote, codeBlock, horizontalRule - all
StarterKit defaults not explicitly special-cased) fall back to recursing into
`.content` so a stray node type can't crash export.

PDF rendering mirrors routers/esign.py's _build_template_pdf(): reportlab
Platypus flowables (not manual canvas.drawString), LETTER page size, mm-based
margins, and the same _pesc()-style XML-escaping (duplicated for the same
reason merge_fields.py duplicates _merge_data() - a small, self-contained,
compliance-adjacent helper isn't worth an esign.py refactor to reuse).

Known, deliberate approximations (see the plan, not silent gaps):
- PDF font family maps to reportlab's built-in base-14 fonts (no TTF embedding).
- DOCX numbered lists always count 1, 2, 3 (a letter or roman format needs a
  numbering definition python-docx cannot write); the PDF honors the format.
- The bullet glyph (disc / circle / square), the watermark and the page
  number position are PDF-only; the Word file keeps Word's defaults.
"""
import base64
import contextvars
import re
import io
from urllib.parse import unquote_to_bytes
from xml.sax.saxutils import escape as _esc

import safe_fetch
from app_url import app_url


# ── Page Setup (Phase 14) ────────────────────────────────────────────────────
# `content.pageSetup` (a sibling of body/header/footer in the same JSON blob -
# no schema change needed) drives both exporters: {size, orientation, margins}.
# Sizes in inches (w, h) as portrait; render_pdf/render_docx swap them for
# landscape. Tabloid has no reportlab.lib.pagesizes constant, so all four are
# defined here directly rather than mixing a library constant with hand-rolled
# ones.
PAGE_SIZES_IN = {
    "letter": (8.5, 11.0),     # US default
    "legal": (8.5, 14.0),      # legal agreements/contracts
    "tabloid": (11.0, 17.0),   # large reports/drawings
    "a4": (8.27, 11.69),       # international
    # Word's Layout > Size list; kept in step with the frontend's PAGE_SIZES.
    "a3": (11.69, 16.54),
    "a5": (5.83, 8.27),
    "b5": (6.93, 9.84),
    "executive": (7.25, 10.5),
}
# Symmetric margins on all four sides - a simplification of Word's own
# presets (whose "Wide" is asymmetric, 2in sides/1in top-bottom); kept simple
# since both export paths apply one margin value to every side.
MARGINS_IN = {"normal": 1.0, "narrow": 0.5, "wide": 1.5}

DEFAULT_PAGE_SETUP = {"size": "letter", "orientation": "portrait", "margins": "normal"}


def _resolve_page_setup(page_setup: dict = None):
    """(width_in, height_in, margins) for the given {size, orientation,
    margins[, marginIn]} - margins is {top, right, bottom, left} in inches;
    unknown/missing values fall back to the US Letter default. `custom`
    margins carry each side in marginIn (the frontend's marginsOf)."""
    ps = {**DEFAULT_PAGE_SETUP, **(page_setup or {})}
    w, h = PAGE_SIZES_IN.get(ps.get("size"), PAGE_SIZES_IN["letter"])
    if ps.get("orientation") == "landscape":
        w, h = h, w
    all_sides = MARGINS_IN.get(ps.get("margins"), MARGINS_IN["normal"])
    margins = {side: all_sides for side in ("top", "right", "bottom", "left")}
    custom = ps.get("marginIn") if ps.get("margins") == "custom" else None
    if isinstance(custom, dict):
        for side in margins:
            try:
                v = float(custom.get(side))
            except (TypeError, ValueError):
                continue
            if 0.2 <= v <= 3:
                margins[side] = v
    return w, h, margins


# ── TipTap JSON -> neutral blocks ────────────────────────────────────────────

# One render's own state (Word export, Neil 11/11/2026): the comments' runs,
# the footnotes, whether variables become Word merge fields, the text width.
# A ContextVar, so two exports in two worker threads never share one.
_DOCX_STATE = contextvars.ContextVar("nexus_docx_state", default=None)
_PDF_STATE = contextvars.ContextVar("nexus_pdf_state", default=None)

_EMPTY_RUN_STYLE = {"color": None, "fontFamily": None, "fontSize": None, "link": None,
                     "strike": False, "subscript": False, "superscript": False, "highlight": None}


# A {{token}} written as ORDINARY TEXT, not as the editor's mergeField node.
# Both exist: the Document Builder inserts real merge-field nodes, but a
# template typed by hand, pasted in, or imported from Word carries its tokens
# as plain text - and those were never substituted, so the generated document
# showed "Dear {{full_name}}" to the recipient (Sagar, Sep 21 2026). Same
# taxonomy the resolver accepts (services/merge_fields.is_valid_token), and an
# unknown token is left exactly as written, like the node path does.
_TEXT_TOKEN_RE = re.compile(r"\{\{\s*([a-z0-9_]+(?:\.[a-z0-9_]+)*)\s*\}\}")


def _fill_text_tokens(text: str, merge: dict) -> str:
    if not text or "{{" not in text:
        return text
    return _TEXT_TOKEN_RE.sub(lambda m: str(merge.get(m.group(1), m.group(0))), text)


def _fill_segments(text: str, merge: dict) -> list:
    """[(text, fill_box)]: a typed {{token}} whose value is a blank the new hire
    fills while signing (hr_packet_docs.FillBox) stays its own piece, so the PDF
    can place a Nexus Sign box on it; everything else is filled as usual."""
    if not text or "{{" not in text or not any(getattr(v, "fill_box", None) for v in merge.values()):
        return [(_fill_text_tokens(text, merge), None)]
    out, at = [], 0
    for m in _TEXT_TOKEN_RE.finditer(text):
        value = merge.get(m.group(1))
        box = getattr(value, "fill_box", None)
        if box:
            out += [(_fill_text_tokens(text[at:m.start()], merge), None), (str(value), box)]
            at = m.end()
    out.append((_fill_text_tokens(text[at:], merge), None))
    return [x for x in out if x[0]]


# Markdown bold typed as ORDINARY TEXT ("a **b** c"): a template pasted or
# imported from an AI draft or a .txt kept the asterisks, and packets printed
# them (Neil, Oct 22). Only a pair on the same text node, hugging non-space
# text, is bold; a lone or spaced-out asterisk stays as written. Same rule as
# the browser's lib/markdownBold.js.
_MD_BOLD_RE = re.compile(r"\*\*(?=[^\s*])(.+?)(?<=[^\s*])\*\*")


def split_md_bold(text: str) -> list:
    """[(segment, bold)] for `text` with its **pairs** taken out."""
    if not text or "**" not in text:
        return [(text, False)]
    out, last = [], 0
    for m in _MD_BOLD_RE.finditer(text):
        if m.start() > last:
            out.append((text[last:m.start()], False))
        out.append((m.group(1), True))
        last = m.end()
    if last < len(text):
        out.append((text[last:], False))
    return out or [(text, False)]


def _text_runs(nodes, merge: dict) -> list:
    runs = []
    for n in nodes or []:
        t = n.get("type")
        if t == "text":
            marks = n.get("marks") or []
            mark_types = {m.get("type") for m in marks}
            # Tracked changes ride along on the run: the PDF prints a deletion
            # as accepted (gone), Word gets <w:ins> / <w:del> to accept or reject.
            change = None
            for m in marks:
                if m.get("type") in ("insertion", "deletion"):
                    a = m.get("attrs") or {}
                    change = {"type": "ins" if m["type"] == "insertion" else "del",
                              "author": a.get("name") or a.get("author") or "Nexus", "at": a.get("at") or ""}
            comment_ids = [((m.get("attrs") or {}).get("id")) for m in marks if m.get("type") == "comment"]
            style_attrs = next((m.get("attrs") or {} for m in marks if m.get("type") == "textStyle"), {})
            link_attrs = next((m.get("attrs") or {} for m in marks if m.get("type") == "link"), {})
            highlight_attrs = next((m.get("attrs") or {} for m in marks if m.get("type") == "highlight"), {})
            run = {"bold": "bold" in mark_types,
                   "italic": "italic" in mark_types, "underline": "underline" in mark_types,
                   "strike": "strike" in mark_types, "subscript": "subscript" in mark_types,
                   "superscript": "superscript" in mark_types, "highlight": highlight_attrs.get("color"),
                   "color": style_attrs.get("color"), "fontFamily": style_attrs.get("fontFamily"),
                   "fontSize": style_attrs.get("fontSize"), "link": link_attrs.get("href")}
            if change:
                run["change"] = change
                if change["type"] == "del":
                    run["deleted"] = True
            if any(comment_ids):
                run["comments"] = [c for c in comment_ids if c]
            # Filled first, so "**{{full_name}}**" prints the name in bold.
            for piece, box in _fill_segments(n.get("text") or "", merge):
                if box:
                    runs.append({**run, "text": piece, "fill": box})
                    continue
                for seg, bold in split_md_bold(piece):
                    runs.append({**run, "text": seg, "bold": run["bold"] or bold})
        elif t == "mergeField":
            token = (n.get("attrs") or {}).get("token") or ""
            value = merge.get(token, "{{%s}}" % token)
            run = {"text": value, "bold": False, "italic": False, "underline": False, **_EMPTY_RUN_STYLE,
                   "merge": token}
            if getattr(value, "fill_box", None):
                run["fill"] = value.fill_box      # filled by the new hire while signing
            runs.append(run)
        elif t == "hardBreak":
            runs.append({"text": "\n", "bold": False, "italic": False, "underline": False, **_EMPTY_RUN_STYLE})
        elif t == "footnote":
            # Word's footnote: the note's words travel on the run; Word gets a
            # real footnote, the PDF a numbered note at the end.
            note = str((n.get("attrs") or {}).get("text") or "").strip()
            if note:
                runs.append({"text": "", "footnote": note, "bold": False, "italic": False, "underline": False, **_EMPTY_RUN_STYLE})
        elif t == "tab":
            # A real tab (Word's w:tab): the PDF lays the text out at the
            # paragraph's stops (_tab_row), Word gets its own <w:tab/>.
            runs.append({"text": "\t", "tab": True, "bold": False, "italic": False, "underline": False, **_EMPTY_RUN_STYLE})
        elif t == "image":
            # An INLINE picture - the editor's image node is inline, because
            # Word puts a picture inside the run where it sits (a meeting
            # transcript's speaker avatar belongs beside the name, not on a
            # line of its own). It rides along as a run so it keeps its exact
            # position in the text; both renderers draw it in place.
            attrs = n.get("attrs") or {}
            src = attrs.get("src") or ""
            if src:
                runs.append({"text": "", "bold": False, "italic": False, "underline": False,
                             **_EMPTY_RUN_STYLE,
                             "image": {"src": src, "width": attrs.get("width"),
                                       "height": attrs.get("height"), "style": _image_style(attrs)}})
        else:
            runs.extend(_text_runs(n.get("content"), merge))
    return runs


# Word's tab stops (Neil, 11/11/2026): a paragraph's [{pos, align}], `pos` in
# points from the left margin - what the editor stores (lib/docTabs.js) and
# what Word writes as w:tabs (twips / 20).
_TAB_ALIGNS = ("left", "center", "right", "decimal")
_DEFAULT_TAB_PT = 36


def _clean_tab_stops(raw) -> list:
    out = []
    if not isinstance(raw, list):
        return out
    for st in raw:
        if not isinstance(st, dict):
            continue
        pos = _num(st.get("pos"))
        if not pos or pos <= 0 or pos > 1584:
            continue
        pos = round(pos * 2) / 2
        if any(abs(o["pos"] - pos) < 0.5 for o in out):
            continue
        out.append({"pos": pos, "align": st.get("align") if st.get("align") in _TAB_ALIGNS else "left"})
    return sorted(out, key=lambda x: x["pos"])


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f else None   # NaN


def _para_layout(attrs: dict) -> dict:
    """The paragraph-level formatting both renderers honor: the Layout tab's
    spacing and border, plus what a Word import carries - line spacing
    (a bare multiple, or "Npt"), Indent Left / First Line (points), the
    level-based indent and paragraph shading."""
    return {
        "border": attrs.get("border"),
        "spacingBefore": _num(attrs.get("spacingBefore")),
        "spacingAfter": _num(attrs.get("spacingAfter")),
        "lineHeight": attrs.get("lineHeight"),
        "indentLeft": (_num(attrs.get("indentLeft")) or 0) + 18 * (int(_num(attrs.get("indent")) or 0)),
        "indentFirst": _num(attrs.get("indentFirst")),
        "indentRight": _num(attrs.get("indentRight")),
        "background": attrs.get("backgroundColor"),
        "tabStops": _clean_tab_stops(attrs.get("tabStops")),
    }


def _own_tokens(node, out: set) -> set:
    """Every variable a node prints: its chips and its typed {{tokens}}."""
    if isinstance(node, list):
        for x in node:
            _own_tokens(x, out)
    elif isinstance(node, dict):
        if node.get("type") == "mergeField":
            out.add((node.get("attrs") or {}).get("token") or "")
        if isinstance(node.get("text"), str):
            out.update(m.group(1) for m in _TEXT_TOKEN_RE.finditer(node["text"]))
        _own_tokens(node.get("content"), out)
    return out


def left_out(node: dict, merge: dict) -> bool:
    """A paragraph or table row marked Hide When Empty whose variables all have
    no value: it does not print at all (one letter for everyone, Neil 12/24/2026)."""
    if not (node.get("attrs") or {}).get("hideEmpty"):
        return False
    tokens = _own_tokens(node.get("content"), set())
    return bool(tokens) and not any(str(merge.get(t) or "").strip() for t in tokens)


def _walk_blocks(nodes, merge: dict) -> list:
    blocks = []
    for n in nodes or []:
        t = n.get("type")
        if left_out(n, merge):
            continue
        if t == "paragraph":
            attrs = n.get("attrs") or {}
            align = attrs.get("textAlign") or "left"
            blocks.append({"type": "paragraph", "align": align, "runs": _text_runs(n.get("content"), merge),
                           **_para_layout(attrs)})
        elif t == "heading":
            attrs = n.get("attrs") or {}
            blocks.append({"type": "heading", "level": attrs.get("level", 1), "align": attrs.get("textAlign") or "left",
                           "runs": _text_runs(n.get("content"), merge), **_para_layout(attrs)})
        elif t in ("bulletList", "orderedList"):
            items = [_walk_blocks(li.get("content"), merge) for li in (n.get("content") or [])]
            # A numbered list that continues an earlier one (Word's "2." after
            # a paragraph) keeps its number - it used to restart at 1.
            try:
                start = max(1, int((n.get("attrs") or {}).get("start") or 1))
            except (TypeError, ValueError):
                start = 1
            list_type = (n.get("attrs") or {}).get("type")   # a / A / i / I, else 1 2 3
            indent = _num((n.get("attrs") or {}).get("indent"))
            blocks.append({"type": t, "items": items, "start": start,
                           "listType": list_type if list_type in ("a", "A", "i", "I") else None,
                           "indent": indent if indent is not None and 0 <= indent <= 400 else None})
        elif t == "table":
            rows = []
            for row in n.get("content") or []:
                if left_out(row, merge):
                    continue
                cells = []
                for cell in (row.get("content") or []):
                    ca = cell.get("attrs") or {}
                    widths = ca.get("colwidth") if isinstance(ca.get("colwidth"), list) else None
                    cells.append({
                        "blocks": _walk_blocks(cell.get("content"), merge),
                        "background": ca.get("backgroundColor"),
                        "colspan": max(1, int(_num(ca.get("colspan")) or 1)),
                        "rowspan": max(1, int(_num(ca.get("rowspan")) or 1)),
                        "widths": [w for w in (_num(x) for x in widths) if w] if widths else None,
                    })
                rows.append(cells)
            blocks.append({"type": "table", "rows": rows,
                           "borders": (n.get("attrs") or {}).get("borders") != "none",
                           "rules": (n.get("attrs") or {}).get("borders") == "rows"})
        elif t == "image":
            attrs = n.get("attrs") or {}
            src = attrs.get("src") or ""
            if src:
                blocks.append({"type": "image", "src": src, "width": attrs.get("width"), "height": attrs.get("height"),
                               "style": _image_style(attrs)})
        elif t == "pageBreak":
            blocks.append({"type": "pageBreak"})
        elif t == "docShape":
            attrs = n.get("attrs") or {}
            blocks.append({"type": "shape", "shapeType": attrs.get("shapeType", "rectangle"),
                           "width": attrs.get("width", 160), "height": attrs.get("height", 100),
                           "fillColor": attrs.get("fillColor", "#dbeafe"), "strokeColor": attrs.get("strokeColor", "#2563eb")})
        elif t == "docTextbox":
            # Floating position/wrap (x/y/wrapMode) is a live-editor-only
            # concept - export keeps textboxes in document order like any
            # other block (documented Phase 9 scope trim, see the plan) and
            # renders the nested content as a bordered single-cell table,
            # reusing the existing table flowable rather than a new primitive.
            blocks.append({"type": "textbox", "blocks": _walk_blocks(n.get("content"), merge)})
        elif t == "mergeField":
            blocks.append({"type": "paragraph", "align": "left", "runs": _text_runs([n], merge)})
        elif t == "signatureBlock":
            # Where a signer signs is part of the template (Neil, Oct 14: "the
            # signatures are in as it is"). An atom node with no content, so
            # without this branch the generic fallback below would drop it.
            a = n.get("attrs") or {}
            blocks.append({"type": "signature", "role": str(a.get("role") or "").strip().lower(),
                           "label": _fill_text_tokens(str(a.get("label") or ""), merge),
                           "withName": a.get("withName", True) is not False,
                           "withDate": a.get("withDate", True) is not False})
        elif t == "sectionBox":
            # The live editor renders this as a bordered box (no export
            # primitive for that yet) - fall back to a bold label line so the
            # section heading isn't silently lost from the PDF/DOCX.
            label = (n.get("attrs") or {}).get("label") or ""
            if label:
                blocks.append({"type": "heading", "level": 3, "align": "left",
                               "runs": [{"text": label, "bold": True, "italic": False, "underline": False, **_EMPTY_RUN_STYLE}]})
            blocks.extend(_walk_blocks(n.get("content"), merge))
        else:
            nested = n.get("content")
            if nested:
                blocks.extend(_walk_blocks(nested, merge))
    return blocks


def tiptap_to_blocks(tiptap_doc, merge: dict) -> list:
    if not tiptap_doc or not isinstance(tiptap_doc, dict):
        return []
    return _walk_blocks(tiptap_doc.get("content") or [], merge)


def _blocks_to_plaintext(blocks: list) -> str:
    """Single-line collapse for header/footer - not full wrapping, just a
    readable one-liner per page (documented tradeoff, see the plan)."""
    lines = []
    for b in blocks or []:
        if b["type"] in ("paragraph", "heading"):
            text = "".join(r["text"] for r in b.get("runs", []) if not r.get("deleted"))
            if text.strip():
                lines.append(text.strip())
    return "   |   ".join(lines)


def _image_style(attrs: dict):
    """What Picture Format did to a picture (Pranshu, 11/05/2026: it must
    print too): a crop, rotation, flips, a border color and a frame. None
    when the picture is as inserted, so the bytes pass through untouched."""
    crop = attrs.get("crop") or {}
    crop = {k: float(crop.get(k) or 0) for k in ("top", "right", "bottom", "left")}
    style = {"rotation": int(attrs.get("rotation") or 0) % 360, "flipH": bool(attrs.get("flipH")),
             "flipV": bool(attrs.get("flipV")), "borderColor": attrs.get("borderColor") or None,
             "frame": attrs.get("frame") or "none", "crop": crop if any(crop.values()) else None}
    plain = (not style["rotation"] and not style["flipH"] and not style["flipV"]
             and not style["borderColor"] and style["frame"] == "none" and not style["crop"])
    return None if plain else style


def _styled_image_bytes(data, style):
    """Bakes a picture's Picture Format into its pixels (a PNG), the same
    look the editor draws with CSS: the crop (percent of each edge), flips,
    rotation, a 2px border, and the Simple Frame / Soft Shadow / Rounded
    Corners styles. Pillow only; a picture Pillow cannot read comes back as
    it was."""
    if not data or not style:
        return data
    try:
        from PIL import Image, ImageDraw, ImageFilter
        img = Image.open(io.BytesIO(data)).convert("RGBA")
        crop = style.get("crop")
        if crop:
            w, h = img.size
            box = (round(w * crop["left"] / 100), round(h * crop["top"] / 100),
                   round(w * (1 - crop["right"] / 100)), round(h * (1 - crop["bottom"] / 100)))
            if box[2] - box[0] >= 2 and box[3] - box[1] >= 2:
                img = img.crop(box)
        if style.get("flipH"):
            img = img.transpose(Image.FLIP_LEFT_RIGHT)
        if style.get("flipV"):
            img = img.transpose(Image.FLIP_TOP_BOTTOM)
        unit = max(1, round(img.width / 160))          # about 1 CSS px at the size the editor shows it
        if style.get("frame") == "rounded":
            mask = Image.new("L", img.size, 0)
            ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.width - 1, img.height - 1], radius=14 * unit, fill=255)
            img.putalpha(mask)
        if style.get("borderColor"):
            ImageDraw.Draw(img).rectangle([0, 0, img.width - 1, img.height - 1], outline=style["borderColor"], width=2 * unit)
        if style.get("frame") == "simple":
            pad = 4 * unit
            framed = Image.new("RGBA", (img.width + 2 * pad + 2 * unit, img.height + 2 * pad + 2 * unit), (209, 213, 219, 255))
            inner = Image.new("RGBA", (img.width + 2 * pad, img.height + 2 * pad), (255, 255, 255, 255))
            inner.alpha_composite(img, (pad, pad))
            framed.alpha_composite(inner, (unit, unit))
            img = framed
        elif style.get("frame") == "shadow":
            off, blur = 4 * unit, 6 * unit
            canvas = Image.new("RGBA", (img.width + off + blur * 2, img.height + off + blur * 2), (0, 0, 0, 0))
            shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
            ImageDraw.Draw(shadow).rectangle([off + blur, off + blur, off + blur + img.width, off + blur + img.height], fill=(0, 0, 0, 77))
            canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(blur)))
            canvas.alpha_composite(img, (blur, blur))
            img = canvas
        if style.get("rotation"):
            img = img.rotate(-style["rotation"], expand=True)   # CSS rotates clockwise
        out = io.BytesIO()
        img.save(out, format="PNG")
        return out.getvalue()
    except Exception:
        return data


def _docx_baked(style):
    """For DOCX only the frame styles are baked into the pixels; crop,
    rotation, flips and the border go into Word's own XML (_docx_picture_format)
    so Word, and a re-import, keep them editable."""
    if style and style.get("frame") not in (None, "none"):
        return {"frame": style["frame"]}
    return None


def _docx_picture_format(shape, style):
    """a:srcRect (the crop, in thousandths of a percent), a:xfrm rot / flipH /
    flipV and a:ln (the border) on the picture python-docx just added - the
    elements the importer (docxToTiptap.js pictureFormatFrom) reads back."""
    if not style or shape is None:
        return
    try:
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        pic = shape._inline.graphic.graphicData.pic
        crop = style.get("crop")
        if crop:
            rect = OxmlElement("a:srcRect")
            for key, val in (("l", crop["left"]), ("t", crop["top"]), ("r", crop["right"]), ("b", crop["bottom"])):
                if val:
                    rect.set(key, str(int(round(val * 1000))))
            pic.blipFill.blip.addnext(rect)
        xfrm = pic.spPr.find(qn("a:xfrm"))
        if xfrm is not None:
            if style.get("rotation"):
                xfrm.set("rot", str(int(style["rotation"] * 60000)))
            if style.get("flipH"):
                xfrm.set("flipH", "1")
            if style.get("flipV"):
                xfrm.set("flipV", "1")
        color = (style.get("borderColor") or "").lstrip("#")
        if re.fullmatch(r"[0-9a-fA-F]{6}", color):
            ln = OxmlElement("a:ln")
            ln.set("w", "19050")                   # 1.5pt, Word's default picture border
            fill = OxmlElement("a:solidFill")
            clr = OxmlElement("a:srgbClr")
            clr.set("val", color.upper())
            fill.append(clr)
            ln.append(fill)
            pic.spPr.append(ln)
    except Exception:
        pass                                       # the picture is in; its format is a nicety


def _fetch_image_bytes(url: str, style=None):
    if not url:
        return None
    if style:
        return _styled_image_bytes(_fetch_image_bytes(url), style)
    # A picture carried INLINE as a data: URI rather than hosted. The .docx
    # importer falls back to this whenever the storage upload does not happen -
    # no bucket configured, an offline laptop, a permission - and httpx cannot
    # fetch a data: URI, so every one of them was silently dropped and the
    # exported document came out with no pictures at all.
    if url.startswith("data:"):
        try:
            header, _, payload = url.partition(",")
            if not payload:
                return None
            if ";base64" in header:
                return base64.b64decode(payload)
            return unquote_to_bytes(payload)
        except Exception:
            return None
    # Letterhead logos may be stored as a path relative to the frontend's own
    # static assets (e.g. "/assets/branding/logo.png") - the browser resolves
    # that against the current origin for free, but this export runs on the
    # backend with no origin of its own, so resolve it against the frontend's
    # public URL (same helper email links already use) before fetching.
    if url.startswith("/"):
        url = app_url() + url
    # The src comes out of the document's stored JSON, which anyone who can
    # save a document writes - so it is only ever fetched from the app's own
    # storage or the frontend's own static assets. Anything else (an internal
    # address, some other site) is not requested at all and the picture is
    # left out, the same as one that fails to download. See safe_fetch.
    return safe_fetch.own_image(url, also_prefixes=(app_url() + "/",))


_FONT_SIZE_RE = re.compile(r"-?\d*\.?\d+")
# Word's own ceiling on font size. Anything above this is not a size someone
# chose, it is a parse gone wrong, and rendering it produces a document
# hundreds of pages long instead of an obvious error.
_MAX_FONT_PT = 1638


def _font_size_num(font_size):
    """'18px' -> 18.0, '12.2pt' -> 12.2. Treated as points directly (an
    approximation already baked into this export pipeline - see module
    docstring).

    Parses the NUMBER, not the digits. This used to keep every digit character
    and int() the result, so a fractional size - which is both valid CSS and
    what a Word document stating its sizes in millimetres imports as - came out
    an order of magnitude too big: '12.2pt' became 122pt, and a transcript
    exported as a 498-page PDF.
    """
    if not font_size:
        return None
    m = _FONT_SIZE_RE.search(str(font_size))
    if not m:
        return None
    try:
        size = float(m.group())
    except ValueError:
        return None
    if size <= 0:
        return None
    return min(size, _MAX_FONT_PT)


def _letterhead_text(letterhead: dict, key: str) -> str:
    val = (letterhead or {}).get(key)
    return (val or {}).get("text", "") if isinstance(val, dict) else ""


# ── PDF (reportlab Platypus) ─────────────────────────────────────────────────

# Keyword heuristic (Phase 8) rather than an exhaustive per-name table - the
# frontend's font list grew to ~24 names and reportlab can only ever
# approximate to its built-in base-14 fonts anyway (no TTF embedding), so a
# per-name map would just be maintenance overhead for the same three buckets.
_PDF_SERIF_HINTS = ("times", "georgia", "garamond", "cambria", "palatino", "book antiqua", "serif")
_PDF_MONO_HINTS = ("courier", "consolas", "monaco", "lucida console", "mono")


def _pdf_font_face(family: str) -> str:
    f = (family or "").strip().lower()
    if any(h in f for h in _PDF_MONO_HINTS):
        return "Courier"
    if any(h in f for h in _PDF_SERIF_HINTS):
        return "Times-Roman"
    return "Helvetica"


def _pdf_image_flowable(url: str, max_width_pt: float, style=None):
    from reportlab.lib.utils import ImageReader
    from reportlab.platypus import Image as RLImage
    data = _fetch_image_bytes(url, style)
    if not data:
        return None
    try:
        buf = io.BytesIO(data)
        reader = ImageReader(buf)
        iw, ih = reader.getSize()
        if not iw:
            return None
        scale = min(1.0, max_width_pt / iw)
        buf.seek(0)
        return RLImage(buf, width=iw * scale, height=ih * scale)
    except Exception:
        return None


_INLINE_IMAGE_MAX_PT = 400   # a picture wider than the text column is the sender's mistake, not ours

# Read from the bytes, never from the src's own claim about itself - an
# imported picture's declared type and its actual encoding do not always agree.
_IMAGE_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
    (b"BM", "image/bmp"),
)


def _image_mime(data: bytes) -> str:
    for magic, mime in _IMAGE_MAGIC:
        if data.startswith(magic):
            return mime
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


def _pdf_inline_image_markup(image: dict) -> str:
    """One inline picture as reportlab Paragraph markup.

    The bytes are resolved here and handed to reportlab as a data: URI rather
    than the original src, so every source (hosted URL, app-relative path,
    already-inline data URI) goes through the same one reader, and reportlab
    never has to reach the network mid-render.
    """
    data = _fetch_image_bytes(image.get("src") or "", image.get("style"))
    if not data:
        return ""
    try:
        from reportlab.lib.utils import ImageReader
        reader = ImageReader(io.BytesIO(data))
        iw, ih = reader.getSize()
        if not iw or not ih:
            return ""
        # The width the editor shows it at, honored as points (the same
        # px-as-pt approximation the rest of this pipeline makes); its own
        # pixel size when the document does not say.
        w = _font_size_num(image.get("width")) or iw
        h = _font_size_num(image.get("height")) or (ih * (w / iw))
        if w > _INLINE_IMAGE_MAX_PT:
            h, w = h * (_INLINE_IMAGE_MAX_PT / w), _INLINE_IMAGE_MAX_PT
        uri = f"data:{_image_mime(data)};base64," + base64.b64encode(data).decode("ascii")
        return f'<img src="{uri}" width="{w:z.1f}" height="{h:z.1f}" valign="middle"/>'
    except Exception:
        return ""


# Characters the built-in PDF fonts (WinAnsi) do not have print as a black box.
# An India offer letter's "₹45,000 per month" printed "■45,000" (Oct 14), and a
# Word form's ☐ checkboxes did too - print the plain equivalent instead.
_PDF_FALLBACKS = {"₹": "Rs. ", "☐": "[  ]", "☑": "[X]", "☒": "[X]", "✓": "[X]",
                  "✔": "[X]", "✗": "X", "→": "->", "←": "<-", "≤": "<=",
                  "≥": ">=", "−": "-", " ": " ", " ": " ", "​": ""}
_PDF_FALLBACK_RE = re.compile("|".join(map(re.escape, _PDF_FALLBACKS)))


def _pdf_text(text: str) -> str:
    out = _PDF_FALLBACK_RE.sub(lambda m: _PDF_FALLBACKS[m.group(0)], text or "")
    return out.replace("Rs.  ", "Rs. ")


def _runs_to_markup(runs: list) -> str:
    parts = []
    for r in runs or []:
        if r.get("image"):
            markup = _pdf_inline_image_markup(r["image"])
            if markup:
                parts.append(markup)
            continue
        if r.get("deleted"):
            continue
        if r.get("footnote"):
            st = _PDF_STATE.get()
            if st is None:
                parts.append("<super>*</super>")
            else:
                st["notes"].append(r["footnote"])
                parts.append(f"<super>{len(st['notes'])}</super>")
            continue
        if r.get("tab"):
            parts.append("&nbsp;" * 6)
            continue
        t = _esc(_pdf_text(r.get("text") or "")).replace("\n", "<br/>")
        if r.get("bold"):
            t = f"<b>{t}</b>"
        if r.get("italic"):
            t = f"<i>{t}</i>"
        if r.get("underline"):
            t = f"<u>{t}</u>"
        if r.get("strike"):
            t = f"<strike>{t}</strike>"
        if r.get("superscript"):
            t = f"<super>{t}</super>"
        elif r.get("subscript"):
            t = f"<sub>{t}</sub>"
        font_attrs = []
        if r.get("color"):
            font_attrs.append(f"color='{r['color']}'")
        if r.get("highlight"):
            font_attrs.append(f"backColor='{r['highlight']}'")
        size = _font_size_num(r.get("fontSize"))
        if size:
            font_attrs.append(f"size={size}")
        if r.get("fontFamily"):
            font_attrs.append(f"face='{_pdf_font_face(r['fontFamily'])}'")
        if font_attrs:
            t = f"<font {' '.join(font_attrs)}>{t}</font>"
        # An in-document link (the editor's "#toc:..." Table of Contents
        # entries, a "#bookmark") is plain text here: reportlab takes a "#"
        # href as a PDF destination and fails the whole export when it is
        # not defined. Word's own table of contents prints as text too.
        if r.get("link") and not str(r["link"]).startswith("#"):
            t = f'<a href="{_esc(r["link"])}" color="blue">{t}</a>'
        if r.get("fill"):
            # render_pdf's nxFill callback records where this blank is drawn.
            t = f'<onDraw name="nxFill" label="{_esc(r["fill"]["token"])}"/>{t}'
        parts.append(t)
    # A line break that ends the paragraph leaves an empty line in the editor
    # (and Word); reportlab drops a trailing <br/> unless something follows it.
    live = [r for r in runs or [] if not r.get("deleted")]
    if live and (live[-1].get("text") or "").endswith("\n"):
        parts.append("&nbsp;")
    return "".join(parts)


def _para_style_for_runs(base_style, runs):
    """A run's inline font-size (from a textStyle mark - e.g. an imported
    Word heading with a real 26pt custom font) is applied via `_runs_to_markup`
    as a `<font size=X>` tag INSIDE the paragraph, but reportlab's Paragraph
    flowable allocates vertical space using the STYLE's own fixed `leading`,
    not the actual rendered glyph size. When an inline size exceeds that fixed
    leading, the text visually overflows into whatever flows next - reportlab
    doesn't reflow line height per inline tag the way a browser does. Widening
    the style's fontSize/leading to match the largest size actually used
    (keeping the style's own leading:fontSize ratio) fixes it for whichever
    run is biggest; smaller runs in the same paragraph still render at their
    own explicit inline size, just with more headroom than they need."""
    sizes = [_font_size_num(r.get("fontSize")) for r in (runs or [])]
    sizes = [s for s in sizes if s]
    max_size = max(sizes) if sizes else None
    if not max_size or max_size <= base_style.fontSize:
        return base_style
    ratio = (base_style.leading / base_style.fontSize) if base_style.fontSize else 1.22
    return base_style.clone(f"{base_style.name}_sz{max_size}", fontSize=max_size, leading=max_size * ratio)


_PDF_ALIGN = None  # populated lazily (import needs reportlab, kept local to render functions)


def _pdf_align_style(base_style, align):
    from reportlab.lib.enums import TA_LEFT, TA_CENTER, TA_RIGHT, TA_JUSTIFY
    align_map = {"left": TA_LEFT, "center": TA_CENTER, "right": TA_RIGHT, "justify": TA_JUSTIFY}
    ta = align_map.get(align)
    if ta is None or base_style.alignment == ta:
        return base_style
    return base_style.clone(f"{base_style.name}_{align}", alignment=ta)


def _shape_drawing(b: dict):
    """Real vector graphics (Phase 8) - reportlab draws these natively, no
    rasterization needed here (contrast with the DOCX path below, which has
    no vector-drawing API and must rasterize via Pillow)."""
    from reportlab.graphics.shapes import Drawing, Rect, Circle, Line, Polygon
    from reportlab.lib.colors import HexColor
    w, h = b.get("width", 160), b.get("height", 100)
    fill = HexColor(b.get("fillColor") or "#dbeafe")
    stroke = HexColor(b.get("strokeColor") or "#2563eb")
    st = b.get("shapeType")
    d = Drawing(w, h)
    if st == "circle":
        d.add(Circle(w / 2, h / 2, min(w, h) / 2 - 2, fillColor=fill, strokeColor=stroke, strokeWidth=2))
    elif st == "line":
        d.add(Line(2, h / 2, w - 2, h / 2, strokeColor=stroke, strokeWidth=3))
    elif st == "triangle":
        d.add(Polygon([w / 2, h - 2, w - 2, 2, 2, 2], fillColor=fill, strokeColor=stroke, strokeWidth=2))
    elif st == "arrow":
        d.add(Line(2, h / 2, w - 14, h / 2, strokeColor=stroke, strokeWidth=3))
        d.add(Polygon([w - 14, h / 2 - 6, w - 2, h / 2, w - 14, h / 2 + 6], fillColor=stroke, strokeColor=stroke))
    else:
        d.add(Rect(2, 2, w - 4, h - 4, rx=4, fillColor=fill, strokeColor=stroke, strokeWidth=2))
    return d


def _leading_for(style, line_height):
    """CSS line-height -> reportlab leading: a bare multiple scales the font
    size (the browser's own rule), "Npt" is exact."""
    if not line_height:
        return None
    s = str(line_height).strip()
    if s.endswith("pt"):
        return _num(s[:-2])
    ratio = _num(s)
    return style.fontSize * ratio if ratio and ratio > 0 else None


def _para_layout_style(style, b: dict):
    """spacingBefore/spacingAfter (points, set via the Layout tab's numeric
    fields) map straight onto ParagraphStyle's own space-before/after, which
    reportlab already measures in points - no unit conversion needed. Line
    spacing and the indents (a Word import's, or the Layout tab's) likewise."""
    before, after = b.get("spacingBefore"), b.get("spacingAfter")
    leading = _leading_for(style, b.get("lineHeight"))
    left, first, right = b.get("indentLeft") or 0, b.get("indentFirst") or 0, b.get("indentRight") or 0
    if before is None and after is None and leading is None and not left and not first and not right:
        return style
    return style.clone(f"{style.name}_lay{before}_{after}_{leading}_{left}_{first}_{right}",
                        spaceBefore=before if before is not None else style.spaceBefore,
                        spaceAfter=after if after is not None else style.spaceAfter,
                        leading=leading if leading is not None else style.leading,
                        leftIndent=style.leftIndent + left,
                        rightIndent=style.rightIndent + right,
                        firstLineIndent=first if first else style.firstLineIndent)


def _bordered_para(flowable, content_width: float, border: str, background: str = None):
    """Wraps a single Paragraph in a 1-cell borderless-elsewhere Table, the
    same technique already used for text boxes below - reportlab's Paragraph
    flowable has no native border/box (or background) of its own."""
    from reportlab.lib import colors
    from reportlab.platypus import Table, TableStyle
    color = colors.HexColor("#111827")
    for hex_str in (border or "").split():
        if hex_str.startswith("#"):
            color = colors.HexColor(hex_str)
    tbl = Table([[flowable]], colWidths=[content_width])
    cmds = [
        ("LEFTPADDING", (0, 0), (-1, -1), 6), ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]
    if border:
        cmds.append(("BOX", (0, 0), (-1, -1), 1, color))
    if background:
        try:
            cmds.append(("BACKGROUND", (0, 0), (-1, -1), colors.HexColor(background)))
        except ValueError:
            pass
    tbl.setStyle(TableStyle(cmds))
    return tbl


def _shaded_para(markup: str, style, b: dict, content_width: float):
    """A paragraph with its border / shading. Shading alone is painted behind
    the text like the editor's CSS background - no box, no padding (Word's
    white #FFFFFF shading on imported bullets used to shift and space them
    out); a border keeps the padded box."""
    from reportlab.lib import colors
    from reportlab.platypus import Paragraph
    if b.get("border"):
        return _bordered_para(Paragraph(markup, style), content_width, b.get("border"), b.get("background"))
    if b.get("background"):
        try:
            style = style.clone(f"{style.name}_bg{b['background']}", backColor=colors.HexColor(b["background"]))
        except ValueError:
            pass
    return Paragraph(markup, style)


def _table_grid(rows: list):
    """Lays a table's cells (with colspan/rowspan) onto a column grid.
    Returns (ncols, placed) where placed is [(ri, ci, cell)] - the top-left
    slot of every real cell; slots a merge covers hold no cell."""
    nrows = len(rows)
    ncols = max((sum(c["colspan"] for c in r) for r in rows), default=1)
    occupied = [[False] * ncols for _ in range(nrows)]
    placed = []
    for ri, row in enumerate(rows):
        ci = 0
        for cell in row:
            while ci < ncols and occupied[ri][ci]:
                ci += 1
            if ci >= ncols:
                break
            cs, rs = cell["colspan"], cell["rowspan"]
            for r in range(ri, min(ri + rs, nrows)):
                for c in range(ci, min(ci + cs, ncols)):
                    occupied[r][c] = True
            placed.append((ri, ci, cell))
            ci += cs
    return ncols, placed


def _table_col_widths(ncols: int, placed: list, content_width: float) -> list:
    """Column widths in points from the cells' own (px) widths where known,
    the remaining width shared by the rest, never wider than the page."""
    known = {}
    for _ri, ci, cell in placed:
        ws = cell.get("widths")
        if ws and len(ws) == cell["colspan"]:
            for k, w in enumerate(ws):
                known.setdefault(ci + k, w * 0.75)
    unknown = [c for c in range(ncols) if c not in known]
    used = sum(known.values())
    share = max(30.0, (content_width - used) / len(unknown)) if unknown else 0
    widths = [known.get(c, share) for c in range(ncols)]
    total = sum(widths)
    if total > content_width and total > 0:
        widths = [w * content_width / total for w in widths]
    return widths


_ANCHOR_CLASS = None


def _anchor_class():
    """The signature line flowable, built on first use (reportlab is imported
    lazily throughout this module)."""
    global _ANCHOR_CLASS
    if _ANCHOR_CLASS is not None:
        return _ANCHOR_CLASS
    from reportlab.platypus import Flowable

    class SignatureAnchor(Flowable):
        """One box of a signature block: draws the line and its caption, and
        records where it landed (page points) so Nexus Sign puts the signer's
        field exactly there - positions are never stored, they are measured on
        every render, because the text reflows per person."""
        CAP = 9                                   # caption strip under the line, points

        def __init__(self, sink, role, ftype, width, height, caption):
            super().__init__()
            self.sink, self.role, self.ftype, self.caption = sink, role, ftype, caption
            self.width, self.height = width, height

        def wrap(self, avail_w, avail_h):
            return self.width, self.height

        def draw(self):                           # drawOn() wraps this in save/restoreState
            c = self.canv
            c.setLineWidth(0.6)
            c.setStrokeGray(0.25)
            c.line(0, self.CAP, self.width, self.CAP)
            c.setFont("Helvetica", 7.5)
            c.setFillGray(0.42)
            c.drawString(0, 1, self.caption)
            if self.sink is not None:
                x, y = c.absolutePosition(0, self.CAP)   # honors table-cell translations
                self.sink.append({"role": self.role, "type": self.ftype,
                                  "page": c.getPageNumber() - 1, "x0": x, "y0": y,
                                  "w": self.width, "h": self.height - self.CAP})

    _ANCHOR_CLASS = SignatureAnchor
    return _ANCHOR_CLASS


def _signature_flow(b: dict, body_style, content_width: float, anchors) -> list:
    """A signature block: optional caption, the signature line, then Name and
    Date lines, as one unit that never splits across pages."""
    from reportlab.lib.units import inch, mm
    from reportlab.platypus import Paragraph, Spacer, Table, TableStyle
    Anchor = _anchor_class()
    role = b.get("role") or ""
    width = min(3.2 * inch, content_width)
    parts = [Spacer(1, 4 * mm)]
    if b.get("label"):
        parts.append(Paragraph(f"<b>{_esc(b['label'])}</b>", body_style))
    parts.append(Anchor(anchors, role, "sign", width, 0.45 * inch + Anchor.CAP, "Signature"))
    if b.get("withName", True):
        parts.append(Anchor(anchors, role, "name", width, 0.24 * inch + Anchor.CAP, "Name"))
    if b.get("withDate", True):
        parts.append(Anchor(anchors, role, "date", width * 0.6, 0.24 * inch + Anchor.CAP, "Date"))
    parts.append(Spacer(1, 3 * mm))
    # A one-row table never splits across pages and, unlike KeepTogether, can
    # sit inside a table cell (a two-column signature row).
    box = Table([[parts]], colWidths=[width])
    box.hAlign = "LEFT"
    box.setStyle(TableStyle([("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                             ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0)]))
    return [box]


def _tab_row(b: dict, style, content_width: float):
    """A paragraph with tabs, laid out as Word does: each piece of text after
    a tab starts at the next stop past the text before it (left), ends there
    (right, decimal) or is centered on it (center); past the last stop Word's
    defaults fall every half inch. Drawn as one borderless row of cells at
    those positions. None when the pieces will not fit - the caller then
    prints the paragraph with a plain gap for each tab."""
    from reportlab.lib.enums import TA_LEFT, TA_CENTER, TA_RIGHT
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from reportlab.platypus import Paragraph, Table, TableStyle
    segs = [[]]
    for r in b.get("runs") or []:
        if r.get("deleted"):
            continue
        if r.get("tab"):
            segs.append([])
        else:
            segs[-1].append(r)
    if len(segs) < 2:
        return None
    stops = b.get("tabStops") or []
    base = style.fontSize

    def width(runs):
        total = 0.0
        for r in runs:
            if r.get("image"):
                return None
            face = style.fontName
            try:
                total += stringWidth(r.get("text") or "", face, _font_size_num(r.get("fontSize")) or base)
            except Exception:
                total += len(r.get("text") or "") * base * 0.5
        return total

    start = (b.get("indentLeft") or 0) + (b.get("indentFirst") or 0)
    w0 = width(segs[0])
    if w0 is None:
        return None
    # The text before the first tab starts where the paragraph's first line
    # does (its indent), as in the editor - it used to sit on the margin.
    cells = [{"lo": max(0.0, start), "hi": None, "align": "left", "runs": segs[0]}]
    x = start + w0
    for seg in segs[1:]:
        w = width(seg)
        if w is None:
            return None
        stop = next((st for st in stops if st["pos"] > x + 0.5), None)
        if stop is None:
            pos, align = (int((x + 0.5) // _DEFAULT_TAB_PT) + 1) * _DEFAULT_TAB_PT, "left"
        else:
            pos, align = stop["pos"], stop["align"]
        prev = cells[-1]
        if align == "left":
            lo, hi, end = pos, None, pos + w
        elif align == "center":
            lo = max(x, pos - w / 2)
            hi, end = lo + 2 * (pos - lo), pos + w / 2
        else:   # right, decimal
            lo, hi, end = x, pos, pos
        if prev["hi"] is None:
            prev["hi"] = lo
        cells.append({"lo": lo, "hi": hi, "align": align, "runs": seg})
        x = end
    if cells[-1]["hi"] is None:
        cells[-1]["hi"] = content_width
    cols, row, cur = [], [], 0.0
    for c in cells:
        lo, hi = max(c["lo"], cur), min(c["hi"], content_width)
        if lo > cur + 0.5:
            cols.append(lo - cur)
            row.append("")
        if hi - lo < 1:
            return None
        ta = {"left": TA_LEFT, "center": TA_CENTER}.get(c["align"], TA_RIGHT)
        cs = style.clone(f"{style.name}_tab{len(cols)}", alignment=ta, leftIndent=0, firstLineIndent=0, rightIndent=0,
                         spaceBefore=0, spaceAfter=0)
        row.append(Paragraph(_runs_to_markup(c["runs"]) or "&nbsp;", cs))
        cols.append(hi - lo)
        cur = hi
    if cur < content_width - 0.5:
        cols.append(content_width - cur)
        row.append("")
    table = Table([row], colWidths=cols, hAlign="LEFT")
    table.setStyle(TableStyle([
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    table.spaceBefore = getattr(style, "spaceBefore", 0) or 0
    table.spaceAfter = getattr(style, "spaceAfter", 0) or 0
    return table


def _page_table(data, widths):
    """A Table whose row may run onto the next page, but only a row taller
    than a whole page (a job description kept in one cell, 12/23/2026) - it
    raised a LayoutError and the document could not be printed. Any other row
    still moves to the next page in one piece."""
    from reportlab.platypus import Table

    class PageTable(Table):
        def split(self, avail_width, avail_height):
            page = getattr(getattr(self, "_frame", None), "_aH", 0)
            self.splitInRow = int(bool(page) and max(self._rowHeights or [0]) > page)
            return super().split(avail_width, avail_height)

    return PageTable(data, colWidths=widths)


def _blocks_to_flow(blocks: list, body_style, styles, content_width: float, anchors=None) -> list:
    from reportlab.lib import colors
    from reportlab.lib.units import mm
    from reportlab.platypus import Paragraph, Spacer, TableStyle, PageBreak, ListFlowable, ListItem
    flow = []
    for b in blocks or []:
        t = b["type"]
        if t == "signature":
            flow.extend(_signature_flow(b, body_style, content_width, anchors))
        elif t == "paragraph":
            style = _pdf_align_style(body_style, b.get("align"))
            style = _para_style_for_runs(style, b["runs"])
            style = _para_layout_style(style, b)
            row = _tab_row(b, style, content_width) if any(r.get("tab") for r in b["runs"]) else None
            if row is not None:
                flow.append(row)
                continue
            flow.append(_shaded_para(_runs_to_markup(b["runs"]) or "&nbsp;", style, b, content_width))
        elif t == "heading":
            level = max(1, min(6, b.get("level", 1)))
            style = _pdf_align_style(styles[f"Heading{level}"], b.get("align"))
            style = _para_style_for_runs(style, b["runs"])
            style = _para_layout_style(style, b)
            row = _tab_row(b, style, content_width) if any(r.get("tab") for r in b["runs"]) else None
            if row is not None:
                flow.append(row)
                continue
            flow.append(_shaded_para(_runs_to_markup(b["runs"]), style, b, content_width))
        elif t in ("bulletList", "orderedList"):
            items = []
            for item_blocks in b["items"]:
                sub = _blocks_to_flow(item_blocks, body_style, styles, content_width, anchors) or [Paragraph("", body_style)]
                items.append(ListItem(sub))
            # The editor's list: text at the list's indent (a Word import's),
            # else half an inch, and numbers that read "1." / "a.".
            indent = b.get("indent") if b.get("indent") is not None else 36
            if t == "bulletList":
                flow.append(ListFlowable(items, bulletType="bullet", leftIndent=indent))
            else:
                flow.append(ListFlowable(items, bulletType=b.get("listType") or "1", start=b.get("start") or 1,
                                         leftIndent=indent, bulletFormat="%s."))
        elif t == "table":
            rows = b["rows"]
            if rows:
                ncols, placed = _table_grid(rows)
                col_widths = _table_col_widths(ncols, placed, content_width)
                data = [[""] * ncols for _ in rows]
                style_cmds = [
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 6), ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                    ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
                ]
                if b.get("rules"):          # Lines Between Rows: no sides, the words line up with the page's text
                    style_cmds += [("LINEABOVE", (0, 0), (-1, 0), 0.5, colors.HexColor("#d1d5db")),
                                   ("LINEBELOW", (0, 0), (-1, -1), 0.5, colors.HexColor("#d1d5db")),
                                   ("LEFTPADDING", (0, 0), (0, -1), 0), ("RIGHTPADDING", (-1, 0), (-1, -1), 0),
                                   ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 6)]
                elif b.get("borders", True):
                    style_cmds.append(("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#d1d5db")))
                for ri, ci, cell in placed:
                    c2 = min(ci + cell["colspan"], ncols) - 1
                    r2 = min(ri + cell["rowspan"], len(rows)) - 1
                    width = sum(col_widths[ci:c2 + 1]) - 12
                    data[ri][ci] = (_blocks_to_flow(cell["blocks"], body_style, styles, width, anchors)
                                    or [Paragraph("", body_style)])
                    if c2 > ci or r2 > ri:
                        style_cmds.append(("SPAN", (ci, ri), (c2, r2)))
                    # Word-style cell shading (Phase 15) - one BACKGROUND command
                    # per shaded cell; unshaded cells are left to the table's
                    # default (white) background.
                    if cell.get("background"):
                        try:
                            style_cmds.append(("BACKGROUND", (ci, ri), (c2, r2), colors.HexColor(cell["background"])))
                        except ValueError:
                            pass
                tbl = _page_table(data, col_widths)
                tbl.setStyle(TableStyle(style_cmds))
                flow.append(tbl)
                flow.append(Spacer(1, 3 * mm))
        elif t == "image":
            # Word-parity resize (Phase 15) - an explicit width (set by
            # dragging the image's resize handle) is honored in points
            # (px * 72/96, the standard CSS-px-to-point conversion) as a max
            # width instead of always auto-scaling to the column width.
            # Known asymmetry vs. the DOCX path: _pdf_image_flowable always
            # preserves the source image's own aspect ratio and never
            # upscales past its natural size (see that helper) - a
            # non-uniform (stretched) resize in the editor is honored
            # exactly in DOCX but only approximated (width capped, height
            # follows aspect ratio) here.
            if b.get("width"):
                img = _pdf_image_flowable(b["src"], min(b["width"] * 0.75, content_width), b.get("style"))
            else:
                img = _pdf_image_flowable(b["src"], content_width, b.get("style"))
            if img:
                flow.append(img)
                flow.append(Spacer(1, 3 * mm))
        elif t == "shape":
            flow.append(_shape_drawing(b))
            flow.append(Spacer(1, 3 * mm))
        elif t == "textbox":
            inner = _blocks_to_flow(b.get("blocks"), body_style, styles, content_width * 0.9, anchors) or [Paragraph("", body_style)]
            tbl = _page_table([[inner]], [content_width])
            tbl.setStyle(TableStyle([
                ("BOX", (0, 0), (-1, -1), 1, colors.HexColor("#9ca3af")),
                ("LEFTPADDING", (0, 0), (-1, -1), 8), ("RIGHTPADDING", (0, 0), (-1, -1), 8),
                ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
            ]))
            flow.append(tbl)
            flow.append(Spacer(1, 3 * mm))
        elif t == "pageBreak":
            flow.append(PageBreak())
    return flow


def _letterhead_flow(letterhead: dict, content_width: float) -> list:
    from reportlab.lib import colors
    from reportlab.lib.units import mm
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.platypus import Paragraph, Spacer, Table, TableStyle, HRFlowable
    if not letterhead:
        return []
    flow = []
    logo_url = letterhead.get("logoPath") or ""
    name = letterhead.get("name") or ""
    address = letterhead.get("address") or ""
    header_text = _letterhead_text(letterhead, "headerJson")
    footer_text = _letterhead_text(letterhead, "footerJson")

    if header_text:
        flow.append(Paragraph(f"<font size=8 color='#6b7280'>{_esc(header_text)}</font>",
                              ParagraphStyle("lh_header", fontName="Helvetica", fontSize=8)))
        flow.append(Spacer(1, 2 * mm))

    text_parts = []
    if name:
        text_parts.append(f"<b>{_esc(name)}</b>")
    if address:
        text_parts.append(f"<font size=9 color='#6b7280'>{_esc(address)}</font>")
    text_flow = Paragraph("<br/>".join(text_parts) or "&nbsp;", ParagraphStyle("lh", fontName="Helvetica", fontSize=13, leading=17))
    logo_img = _pdf_image_flowable(logo_url, 45 * mm) if logo_url else None
    if logo_img:
        t = Table([[logo_img, text_flow]], colWidths=[50 * mm, content_width - 50 * mm])
        t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 0)]))
        flow.append(t)
    else:
        flow.append(text_flow)

    if footer_text:
        flow.append(Spacer(1, 2 * mm))
        flow.append(Paragraph(f"<font size=8 color='#6b7280'>{_esc(footer_text)}</font>",
                              ParagraphStyle("lh_footer", fontName="Helvetica", fontSize=8)))

    flow.append(Spacer(1, 3 * mm))
    flow.append(HRFlowable(width="100%", thickness=1.3, color=colors.HexColor("#111827")))
    flow.append(Spacer(1, 6 * mm))
    return flow


def render_pdf(title: str, header_blocks: list, pages_blocks: list, footer_blocks: list,
               letterhead: dict = None, page_setup: dict = None, anchors: list = None) -> bytes:
    """`anchors`, when a list is passed, receives one entry per signature-block
    box as it lands: {role, type: sign|name|date, page, x, y, w, h}, with x/y
    from the page's top-left and every value a fraction of the page - the
    convention Nexus Sign's fields use (esign._stamp_pdf)."""
    from reportlab.lib.units import inch
    from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
    from reportlab.lib import colors
    from reportlab.platypus import (BaseDocTemplate, PageTemplate, Frame,
                                    NextPageTemplate, Paragraph, PageBreak)

    w_in, h_in, margins = _resolve_page_setup(page_setup)
    pagesize = (w_in * inch, h_in * inch)
    m_top, m_right, m_bottom, m_left = (margins[s] * inch for s in ("top", "right", "bottom", "left"))

    styles = getSampleStyleSheet()
    body_style = ParagraphStyle("body", parent=styles["Normal"], fontName="Helvetica",
                                fontSize=10.5, leading=15, spaceAfter=8)
    content_width = pagesize[0] - m_left - m_right

    # The document's NAME is not part of the document (Sagar, Sep 18: "Document
    # name should not be posted in the document"). It was printed as a Title
    # paragraph above the letterhead, so every export opened with a heading
    # nobody had written - and on a letterhead document it sat above the
    # letterhead, which reads as if the company were a subheading of the file
    # name. It still goes into the PDF's metadata title below, which is where a
    # file name belongs.
    raw_anchors = [] if anchors is not None else None

    def make_flow(sink):
        # pages_blocks: one block-list per page (Document Builder's Pages panel -
        # each page is now a real, independent unit, not a pageBreak marker
        # inside one continuous body). Force a real page boundary between them;
        # _blocks_to_flow's own pageBreak-block handling still runs too, for
        # backward compat with content saved before pages were real, independent
        # units (a single-page body doc could still carry manual pageBreak nodes).
        out = []
        token = _PDF_STATE.set({"notes": []})
        try:
            for i, blocks in enumerate(pages_blocks):
                if i > 0:
                    out.append(PageBreak())
                out.extend(_blocks_to_flow(blocks, body_style, styles, content_width, sink))
            notes = _PDF_STATE.get()["notes"]
        finally:
            _PDF_STATE.reset(token)
        if notes:
            from reportlab.platypus import HRFlowable, Spacer
            note_style = ParagraphStyle("note", parent=body_style, fontSize=8.5, leading=11, spaceAfter=3)
            out.append(Spacer(1, 10))
            out.append(HRFlowable(width="30%", thickness=0.6, color=colors.HexColor("#9ca3af"), hAlign="LEFT", spaceAfter=6))
            for k, note in enumerate(notes, 1):
                out.append(Paragraph(f"<super>{k}</super> {_esc(_pdf_text(note))}", note_style))
        if not out:
            out.append(Paragraph("", body_style))
        return out

    # The header and footer are real paragraphs drawn into the margins (they
    # used to collapse to one plain line). The footer leaves the right quarter
    # to the page number.
    band_style = ParagraphStyle("band", parent=body_style, fontSize=9, leading=11, spaceAfter=2,
                                textColor=colors.HexColor("#6b7280"))
    header_flow = _blocks_to_flow([b for b in header_blocks or [] if b["type"] != "pageBreak"],
                                  band_style, styles, content_width)
    footer_flow = _blocks_to_flow([b for b in footer_blocks or [] if b["type"] != "pageBreak"],
                                  band_style, styles, content_width * 0.75)

    def band_height(flowables, width):
        total = 0.0
        for f in flowables:
            try:
                total += f.wrap(width, pagesize[1])[1]
            except Exception:
                pass
        return total

    total_pages = [1]   # filled by the counting pass below

    def fill_at(canv, _kind, token):
        """<onDraw name="nxFill"> (a blank the new hire fills while signing):
        where its line starts, for the Nexus Sign box (build_envelope)."""
        if raw_anchors is None:
            return
        from reportlab.pdfbase.pdfmetrics import stringWidth
        info = getattr(canv, "_curr_tx_info", None) or {}
        tx = info.get("tx")
        size = float(getattr(tx, "_fontsize", 10) or 10)
        x, y = canv.absolutePosition(info.get("cur_x", 0), info.get("cur_y", 0))
        w = stringWidth("_" * 16, getattr(tx, "_fontname", "Helvetica") or "Helvetica", size)
        raw_anchors.append({"fill": str(token or ""), "page": canv.getPageNumber() - 1,
                            "x0": x, "y0": y - size * 0.3, "w": w, "h": size * 1.4})

    def decorate(canvas, doc):
        canvas.nxFill = fill_at                   # every page, before its paragraphs draw
        canvas.saveState()
        if header_flow:
            y = pagesize[1] - m_top + 6 + band_height(header_flow, content_width)
            for f in header_flow:
                try:
                    h = f.wrap(content_width, pagesize[1])[1]
                    y -= h
                    f.drawOn(canvas, m_left, y)
                except Exception:
                    pass
        if footer_flow:
            y = m_bottom - 8
            for f in footer_flow:
                try:
                    h = f.wrap(content_width * 0.75, pagesize[1])[1]
                    y -= h
                    f.drawOn(canvas, m_left, y)
                except Exception:
                    pass
        # A text watermark (Layout > Watermark), faint and diagonal across the page.
        watermark = str((page_setup or {}).get("watermark") or "").strip()
        if watermark:
            canvas.saveState()
            canvas.setFillAlpha(0.12)
            canvas.setFillColor(colors.HexColor("#1f2937"))
            canvas.setFont("Helvetica-Bold", 72)
            canvas.translate(pagesize[0] / 2, pagesize[1] / 2)
            canvas.rotate(45)
            canvas.drawCentredString(0, 0, watermark[:40])
            canvas.restoreState()
        # The page number where Insert > Page Numbers put it (bottom right by
        # default, as a printed SOP's footer). "of N" comes from the counting pass.
        where = str((page_setup or {}).get("pageNumbers") or "bottom-right")
        if where != "none":
            canvas.setFont("Helvetica", 9)
            canvas.setFillColor(colors.HexColor("#6b7280"))
            label = f"Page {canvas.getPageNumber()} of {total_pages[0]}"
            y = pagesize[1] - m_top + 8 if where.startswith("top") else m_bottom - 14
            if where.endswith("left"):
                canvas.drawString(m_left, y, label)
            elif where.endswith("center"):
                canvas.drawCentredString(pagesize[0] / 2, y, label)
            else:
                canvas.drawRightString(pagesize[0] - m_right, y, label)
        canvas.restoreState()

    # The letterhead belongs in the FIRST PAGE'S HEADER, not at the top of the
    # body (Sagar, Sep 18). Two page templates: page 1 gets a shorter frame with
    # the letterhead drawn into the band above it, later pages get the full
    # frame. SimpleDocTemplate cannot vary a frame per page, so this drops to
    # BaseDocTemplate - the flow itself is unchanged.
    lh_flow = _letterhead_flow(letterhead, content_width) if letterhead else []
    lh_height = 0.0
    if lh_flow:
        # Measure against a generous height: wrap() returns what each flowable
        # actually needs, and the band is the sum.
        for f in lh_flow:
            try:
                lh_height += f.wrap(content_width, pagesize[1])[1]
            except Exception:
                pass
        # Never let the letterhead eat the page: if it somehow measures huge,
        # cap it at a third of the sheet and let it clip rather than leave no
        # room for the body.
        lh_height = min(lh_height, pagesize[1] / 3.0)

    def draw_letterhead(canvas, doc):
        decorate(canvas, doc)
        if not lh_flow:
            return
        y = pagesize[1] - m_top
        for f in lh_flow:
            try:
                h = f.wrap(content_width, pagesize[1])[1]
                y -= h
                f.drawOn(canvas, m_left, y)
            except Exception:
                pass

    def build(sink):
        buf = io.BytesIO()
        doc_tmpl = BaseDocTemplate(buf, pagesize=pagesize, topMargin=m_top, bottomMargin=m_bottom,
                                   leftMargin=m_left, rightMargin=m_right, title=title)
        body_h = pagesize[1] - m_top - m_bottom
        # No frame padding: reportlab's default 6pt on every side moved the
        # text off the margins the editor draws and wrapped it 12pt narrower.
        pad = {"leftPadding": 0, "rightPadding": 0, "topPadding": 0, "bottomPadding": 0}
        first_frame = Frame(m_left, m_bottom, content_width, max(1.0, body_h - lh_height), id="first", **pad)
        rest_frame = Frame(m_left, m_bottom, content_width, body_h, id="rest", **pad)
        doc_tmpl.addPageTemplates([
            PageTemplate(id="first", frames=[first_frame], onPage=draw_letterhead),
            PageTemplate(id="rest", frames=[rest_frame], onPage=decorate),
        ])
        # Without this, reportlab keeps using the FIRST template for every page and
        # the letterhead reprints on all of them - it only switches when the flow
        # says so. Queued ahead of the content, so it takes effect from page 2.
        doc_tmpl.build([NextPageTemplate("rest"), *make_flow(sink)])
        return buf.getvalue(), doc_tmpl.page

    # Two passes: the first only counts the pages so every footer can say
    # "Page X of N"; the second is the real render (and the one whose
    # signature anchors are kept).
    _, total_pages[0] = build(None)
    if raw_anchors:
        # The counting pass drew the paragraphs too, and nxFill (fill_at) wrote
        # each signing blank's anchor then - kept, every blank got two boxes
        # in Nexus Sign, a required one asked for twice.
        raw_anchors.clear()
    pdf_bytes, _ = build(raw_anchors)
    if anchors is not None:
        pw, ph = pagesize
        for a in raw_anchors:
            if a.get("fill"):
                anchors.append({"fill": a["fill"], "page": a["page"], "x": a["x0"] / pw,
                                "y": (ph - (a["y0"] + a["h"])) / ph, "w": a["w"] / pw, "h": a["h"] / ph})
                continue
            anchors.append({"role": a["role"], "type": a["type"], "page": a["page"],
                            "x": a["x0"] / pw, "y": (ph - (a["y0"] + a["h"])) / ph,
                            "w": a["w"] / pw, "h": a["h"] / ph})
    return pdf_bytes


# ── DOCX (python-docx) ────────────────────────────────────────────────────────

_DOCX_ALIGN_NAMES = {"left": "LEFT", "center": "CENTER", "right": "RIGHT", "justify": "JUSTIFY"}


def _docx_align(align):
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    name = _DOCX_ALIGN_NAMES.get(align)
    return getattr(WD_ALIGN_PARAGRAPH, name) if name else None


def _hex_to_rgbcolor(hex_color):
    from docx.shared import RGBColor
    try:
        h = (hex_color or "").lstrip("#")
        if len(h) != 6:
            return None
        return RGBColor(int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    except Exception:
        return None


_DOCX_HIGHLIGHT_MAP = {
    # python-docx only accepts WD_COLOR_INDEX's fixed named palette, not
    # arbitrary hex - each TipTap highlight color snaps to its nearest match.
    "#fef08a": "YELLOW", "#fde68a": "YELLOW", "#fecaca": "RED", "#fca5a5": "RED",
    "#bbf7d0": "BRIGHT_GREEN", "#86efac": "BRIGHT_GREEN", "#bfdbfe": "TURQUOISE",
    "#93c5fd": "TURQUOISE", "#e9d5ff": "VIOLET", "#d8b4fe": "VIOLET",
    "#fed7aa": "DARK_YELLOW", "#fdba74": "DARK_YELLOW",
}


def _docx_highlight(hex_color: str):
    from docx.enum.text import WD_COLOR_INDEX
    name = _DOCX_HIGHLIGHT_MAP.get((hex_color or "").lower(), "YELLOW" if hex_color else None)
    return getattr(WD_COLOR_INDEX, name) if name else None


def _docx_add_inline_image(paragraph, image: dict) -> None:
    """One inline picture, in its own run, at its position in the text - which
    is what makes the avatar sit beside the speaker's name rather than on a
    line below it. python-docx draws a picture added to a run inline by
    default, so this needs no drawing-anchor XML of its own."""
    from docx.shared import Inches
    data = _fetch_image_bytes(image.get("src") or "", _docx_baked(image.get("style")))
    if not data:
        return
    width = _font_size_num(image.get("width"))
    height = _font_size_num(image.get("height"))
    try:
        # The editor's px at 96 an inch, the same as the block path and what
        # the importer reads back (11/06/2026: in points, a 240px picture
        # came back 320px wide). No width: python-docx uses the picture's own
        # size. Both sides given: honored exactly, a stretch included.
        max_px = _INLINE_IMAGE_MAX_PT / 0.75
        if width and width > max_px:
            height = height * (max_px / width) if height else None
            width = max_px
        kwargs = {}
        if width:
            kwargs["width"] = Inches(width / 96)
        if width and height:
            kwargs["height"] = Inches(height / 96)
        shape = paragraph.add_run().add_picture(io.BytesIO(data), **kwargs)
        _docx_picture_format(shape, image.get("style"))
    except Exception:
        # A picture python-docx cannot decode must not take the document with
        # it - the text around it is the part that matters.
        pass


def _docx_link_run(paragraph, url: str, text: str):
    """A real, clickable Word hyperlink: python-docx's public API has none, so
    the <w:hyperlink r:id> element and its external relationship are written
    directly (the same shape Word itself writes)."""
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.text.run import Run
    r_id = paragraph.part.relate_to(url, RT.HYPERLINK, is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), r_id)
    r_el = OxmlElement("w:r")
    hyperlink.append(r_el)
    paragraph._p.append(hyperlink)
    run = Run(r_el, paragraph)
    run.text = text
    return run


def _docx_field(paragraph, instr: str, cached: str):
    """A Word field (PAGE, NUMPAGES, MERGEFIELD, TOC...): begin, the code,
    separate, the result Word shows until it updates, end. Returns the result run."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    def fld(kind):
        r = paragraph.add_run()
        el = OxmlElement("w:fldChar")
        el.set(qn("w:fldCharType"), kind)
        r._r.append(el)
        return r
    fld("begin")
    r = paragraph.add_run()
    it = OxmlElement("w:instrText")
    it.set(qn("xml:space"), "preserve")
    it.text = f" {instr} "
    r._r.append(it)
    fld("separate")
    result = paragraph.add_run(cached)
    fld("end")
    return result


def _docx_track(run, change: dict, seq: list) -> None:
    """Wraps a written run in Word's <w:ins> / <w:del>, so the change can be
    accepted or rejected in Word (a deletion's text becomes w:delText)."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    seq[0] += 1
    wrap = OxmlElement("w:ins" if change["type"] == "ins" else "w:del")
    wrap.set(qn("w:id"), str(seq[0]))
    wrap.set(qn("w:author"), str(change.get("author") or "Nexus")[:255])
    at = str(change.get("at") or "")
    if at:
        wrap.set(qn("w:date"), at if at.endswith("Z") or "+" in at[10:] else at + "Z")
    r = run._r
    r.addprevious(wrap)
    wrap.append(r)
    if change["type"] == "del":
        for t in r.findall(qn("w:t")):
            t.tag = qn("w:delText")


def _add_runs(paragraph, runs: list) -> None:
    from docx.shared import Pt, RGBColor
    state = _DOCX_STATE.get()
    for r in runs or []:
        if r.get("image"):
            _docx_add_inline_image(paragraph, r["image"])
            continue
        if r.get("footnote"):
            if state is not None:
                _docx_footnote_ref(paragraph, state, r["footnote"])
            continue
        text = r.get("text") or ""
        if not text:
            continue
        if r.get("merge") and state is not None and state.get("merge_fields"):
            # A template's variable is a Word merge field, so Word's own mail
            # merge (and a re-import) knows it as a variable: «token».
            run = _docx_field(paragraph, f'MERGEFIELD {r["merge"]} \\* MERGEFORMAT', f'«{r["merge"]}»')
            _note_comments(state, r, run)
            continue
        link = r.get("link")
        run = None
        if link and str(link).startswith(("http://", "https://", "mailto:")):
            try:
                run = _docx_link_run(paragraph, str(link), text)
            except Exception:
                run = None
        if run is None:
            run = paragraph.add_run(text)
        run.bold = bool(r.get("bold"))
        run.italic = bool(r.get("italic"))
        run.underline = bool(r.get("underline")) or bool(link)
        run.font.strike = bool(r.get("strike"))
        run.font.subscript = bool(r.get("subscript"))
        run.font.superscript = bool(r.get("superscript"))
        if r.get("highlight"):
            hl = _docx_highlight(r["highlight"])
            if hl:
                run.font.highlight_color = hl
        color = _hex_to_rgbcolor(r.get("color")) or (RGBColor(0x1a, 0x0d, 0xab) if link and not r.get("color") else None)
        if color:
            run.font.color.rgb = color
        size = _font_size_num(r.get("fontSize"))
        if size:
            run.font.size = Pt(size)
        if r.get("fontFamily"):
            run.font.name = r["fontFamily"]
        if state is not None:
            if r.get("change"):
                _docx_track(run, r["change"], state["seq"])
            _note_comments(state, r, run)


def _note_comments(state: dict, r: dict, run) -> None:
    """The first and last run each comment thread covers (add_comment anchors
    on them once the document is written)."""
    for cid in r.get("comments") or []:
        span = state["comments_at"].setdefault(cid, [run, run])
        span[1] = run


def _docx_footnote_ref(paragraph, state: dict, text: str) -> None:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    state["footnotes"].append(text)
    fid = len(state["footnotes"])
    run = paragraph.add_run()
    rpr = run._r.get_or_add_rPr()
    va = OxmlElement("w:vertAlign")
    va.set(qn("w:val"), "superscript")
    rpr.append(va)
    ref = OxmlElement("w:footnoteReference")
    ref.set(qn("w:id"), str(fid))
    run._r.append(ref)


_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _docx_add_footnotes(doc, notes: list) -> None:
    """Word's footnotes part: the two separators Word expects, then one
    footnote per reference, numbered in order (python-docx has no API)."""
    from xml.sax.saxutils import escape
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.opc.packuri import PackURI
    from docx.opc.part import Part
    body = [f'<w:footnotes xmlns:w="{_W_NS}">',
            '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>',
            '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>']
    for i, text in enumerate(notes, 1):
        body.append(f'<w:footnote w:id="{i}"><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>'
                    f'<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r>'
                    f'<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve"> {escape(text)}</w:t></w:r></w:p></w:footnote>')
    body.append('</w:footnotes>')
    part = Part(PackURI("/word/footnotes.xml"),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
                "".join(body).encode("utf-8"), doc.part.package)
    doc.part.relate_to(part, RT.FOOTNOTES)


def _shape_png_bytes(b: dict):
    """Rasterize via Pillow (Phase 8) - python-docx's public API has no
    vector-drawing support (same category of limitation as Phase 7's
    non-clickable DOCX hyperlinks), so this is a deliberate, documented
    approximation rather than a native shape."""
    from PIL import Image, ImageDraw
    w, h = b.get("width", 160), b.get("height", 100)
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    fill = b.get("fillColor") or "#dbeafe"
    stroke = b.get("strokeColor") or "#2563eb"
    st = b.get("shapeType")
    try:
        if st == "circle":
            draw.ellipse([2, 2, w - 2, h - 2], fill=fill, outline=stroke, width=2)
        elif st == "line":
            draw.line([2, h // 2, w - 2, h // 2], fill=stroke, width=3)
        elif st == "triangle":
            draw.polygon([(w / 2, 2), (w - 2, h - 2), (2, h - 2)], fill=fill, outline=stroke)
        elif st == "arrow":
            draw.line([2, h // 2, w - 16, h // 2], fill=stroke, width=3)
            draw.polygon([(w - 16, h // 2 - 6), (w - 2, h // 2), (w - 16, h // 2 + 6)], fill=stroke)
        else:
            draw.rounded_rectangle([2, 2, w - 2, h - 2], radius=6, fill=fill, outline=stroke, width=2)
    except Exception:
        return None
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _shade_docx_cell(cell, hex_color: str) -> None:
    """Word-style cell background shading (Phase 15) - python-docx has no
    public API for this (unlike paragraph/run formatting), so it's set via
    the raw <w:shd> OOXML element on the cell's <w:tcPr>, the same technique
    Word itself uses under the hood for "Table > Shading"."""
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement
    hex_color = (hex_color or "").lstrip("#")
    if len(hex_color) != 6:
        return
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_color)
    tcPr.append(shd)


def _border_docx_paragraph(paragraph, border: str) -> None:
    """Paragraph border (Layout tab) - same rationale as _shade_docx_cell
    above: python-docx has no public API for a paragraph border, so it's set
    via the raw <w:pBdr> OOXML element on <w:pPr>."""
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement
    color = "111827"
    for hex_str in (border or "").split():
        if hex_str.startswith("#") and len(hex_str) == 7:
            color = hex_str.lstrip("#")
    pPr = paragraph._p.get_or_add_pPr()
    pBdr = OxmlElement("w:pBdr")
    for side in ("top", "left", "bottom", "right"):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:val"), "single")
        el.set(qn("w:sz"), "6")
        el.set(qn("w:space"), "4")
        el.set(qn("w:color"), color)
        pBdr.append(el)
    pPr.append(pBdr)


def _shade_docx_paragraph(paragraph, hex_color: str) -> None:
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement
    hex_color = (hex_color or "").lstrip("#")
    if len(hex_color) != 6:
        return
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_color)
    paragraph._p.get_or_add_pPr().append(shd)


def _apply_docx_para_extras(paragraph, b: dict) -> None:
    """spacingBefore/spacingAfter, line spacing, indents, shading + border
    (Layout tab, and a Word import's own) - applied after _add_runs so this
    stays a thin, self-contained post-processing step rather than threading
    extra params through the run-formatting call."""
    from docx.shared import Pt
    pf = paragraph.paragraph_format
    before, after = b.get("spacingBefore"), b.get("spacingAfter")
    if before is not None:
        pf.space_before = Pt(before)
    if after is not None:
        pf.space_after = Pt(after)
    lh = str(b.get("lineHeight") or "").strip()
    if lh.endswith("pt") and _num(lh[:-2]):
        pf.line_spacing = Pt(_num(lh[:-2]))
    elif lh and _num(lh):
        # The editor's multiple is the browser's (x the font's own line
        # height); Word's "multiple" is of single spacing, which IS that.
        pf.line_spacing = round(_num(lh) / 1.2, 2)
    if b.get("indentLeft"):
        pf.left_indent = Pt(b["indentLeft"])
    if b.get("indentFirst"):
        pf.first_line_indent = Pt(b["indentFirst"])
    if b.get("indentRight"):
        pf.right_indent = Pt(b["indentRight"])
    if b.get("tabStops"):
        from docx.enum.text import WD_TAB_ALIGNMENT
        kinds = {"left": WD_TAB_ALIGNMENT.LEFT, "center": WD_TAB_ALIGNMENT.CENTER,
                 "right": WD_TAB_ALIGNMENT.RIGHT, "decimal": WD_TAB_ALIGNMENT.DECIMAL}
        for st in b["tabStops"]:
            pf.tab_stops.add_tab_stop(Pt(st["pos"]), kinds.get(st["align"], WD_TAB_ALIGNMENT.LEFT))
    if b.get("background"):
        _shade_docx_paragraph(paragraph, b["background"])
    if b.get("border"):
        _border_docx_paragraph(paragraph, b["border"])


def _docx_row_lines(table) -> None:
    """Lines Between Rows in Word: no left, right or column lines."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    edges = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement(f"w:{side}")
        line = side in ("top", "bottom", "insideH")
        for k, v in (("val", "single" if line else "nil"), ("sz", "4"), ("space", "0"), ("color", "D1D5DB")):
            e.set(qn(f"w:{k}"), v)
        edges.append(e)
    pr = table._tbl.tblPr
    for old in pr.findall(qn("w:tblBorders")):
        pr.remove(old)
    # The schema's order: tblBorders comes before these.
    after = [x for x in pr if x.tag in {qn(f"w:{t}") for t in ("shd", "tblLayout", "tblCellMar", "tblLook")}]
    after[0].addprevious(edges) if after else pr.append(edges)


def _docx_table(container, b: dict, is_document: bool):
    """A table with merged cells, column widths and borders only when the
    editor shows them. `container` is the Document or a header/footer part
    (whose add_table takes a width)."""
    from docx.shared import Inches, Pt
    rows = b["rows"]
    ncols, placed = _table_grid(rows)
    # The page's own text width (landscape, narrow margins), not a fixed 6.5".
    text_in = (_DOCX_STATE.get() or {}).get("text_in") or 6.5
    col_widths = _table_col_widths(ncols, placed, text_in * 72)
    if is_document:
        table = container.add_table(rows=len(rows), cols=ncols)
    else:
        table = container.add_table(rows=len(rows), cols=ncols, width=Inches(text_in))
    if b.get("borders", True):
        try:
            table.style = "Table Grid"
        except Exception:
            pass
    if b.get("rules"):
        _docx_row_lines(table)
    for ri, ci, cell in placed:
        c2 = min(ci + cell["colspan"], ncols) - 1
        r2 = min(ri + cell["rowspan"], len(rows)) - 1
        docx_cell = table.cell(ri, ci)
        if c2 > ci or r2 > ri:
            try:
                docx_cell = docx_cell.merge(table.cell(r2, c2))
            except Exception:
                pass
        try:
            docx_cell.width = Pt(sum(col_widths[ci:c2 + 1]))
        except Exception:
            pass
        if cell.get("background"):
            _shade_docx_cell(docx_cell, cell["background"])
        first = True
        for cb in cell["blocks"]:
            if cb["type"] not in ("paragraph", "heading"):
                continue
            p = docx_cell.paragraphs[0] if first else docx_cell.add_paragraph()
            align = _docx_align(cb.get("align"))
            if align is not None:
                p.alignment = align
            _add_runs(p, cb["runs"])
            _apply_docx_para_extras(p, cb)
            first = False
    container.add_paragraph()


def _blocks_to_docx(doc, blocks: list) -> None:
    """`doc` is the Document, or a header/footer part - those take paragraphs,
    tables and pictures the same way but have no headings or page breaks."""
    from docx.shared import Inches
    is_document = hasattr(doc, "add_page_break")
    for b in blocks or []:
        t = b["type"]
        if t == "paragraph":
            p = doc.add_paragraph()
            align = _docx_align(b.get("align"))
            if align is not None:
                p.alignment = align
            _add_runs(p, b["runs"])
            _apply_docx_para_extras(p, b)
        elif t == "heading":
            level = max(1, min(6, b.get("level", 1)))
            p = doc.add_heading("", level=level) if is_document else doc.add_paragraph()
            align = _docx_align(b.get("align"))
            if align is not None:
                p.alignment = align
            _add_runs(p, b["runs"] if is_document else [{**r, "bold": True} for r in b["runs"]])
            _apply_docx_para_extras(p, b)
        elif t == "bulletList" and _is_toc_list(b):
            _docx_toc(doc, b)
        elif t in ("bulletList", "orderedList"):
            style = "List Bullet" if t == "bulletList" else "List Number"
            for item_blocks in b["items"]:
                if not item_blocks:
                    continue
                first, rest = item_blocks[0], item_blocks[1:]
                if first["type"] == "paragraph" and is_document:
                    _add_runs(doc.add_paragraph(style=style), first["runs"])
                    _blocks_to_docx(doc, rest)
                else:
                    _blocks_to_docx(doc, item_blocks)
        elif t == "table":
            if b["rows"]:
                _docx_table(doc, b, is_document)
        elif t == "image":
            data = _fetch_image_bytes(b["src"], _docx_baked(b.get("style")))
            if data:
                try:
                    # Word-parity resize (Phase 15) - an explicit width/height
                    # (set by dragging the image's resize handle) is honored
                    # exactly (px/96 = inches, same convention `shape` below
                    # already uses). Passing ONLY width to add_picture makes
                    # python-docx auto-scale height to the source image's own
                    # aspect ratio, silently ignoring a non-uniform resize -
                    # both must be passed explicitly when both are known.
                    kwargs = {}
                    if b.get("width"):
                        kwargs["width"] = Inches(b["width"] / 96)
                    if b.get("height"):
                        kwargs["height"] = Inches(b["height"] / 96)
                    if not kwargs:
                        kwargs["width"] = Inches(5.5)
                    shape = doc.add_paragraph().add_run().add_picture(io.BytesIO(data), **kwargs)
                    _docx_picture_format(shape, b.get("style"))
                except Exception:
                    pass
        elif t == "shape":
            data = _shape_png_bytes(b)
            if data:
                try:
                    doc.add_paragraph().add_run().add_picture(io.BytesIO(data), width=Inches(b.get("width", 160) / 96))
                except Exception:
                    pass
        elif t == "textbox":
            table = doc.add_table(rows=1, cols=1) if is_document else doc.add_table(rows=1, cols=1, width=Inches(6.5))
            table.style = "Table Grid"
            cell = table.cell(0, 0)
            first = True
            for cb in b.get("blocks") or []:
                if cb["type"] not in ("paragraph", "heading"):
                    continue
                p = cell.paragraphs[0] if first else cell.add_paragraph()
                _add_runs(p, cb.get("runs") or [])
                first = False
            doc.add_paragraph()
        elif t == "signature":
            # A Word export is never signed - a plain line with its caption.
            if b.get("label"):
                doc.add_paragraph().add_run(b["label"]).bold = True
            doc.add_paragraph("_" * 34)
            doc.add_paragraph("Signature")
            if b.get("withName", True):
                doc.add_paragraph("Name: " + "_" * 28)
            if b.get("withDate", True):
                doc.add_paragraph("Date: " + "_" * 18)
        elif t == "pageBreak" and is_document:
            doc.add_page_break()


def _is_toc_list(b: dict) -> bool:
    """The editor's Table of Contents: a bullet list whose every entry links
    to a "#toc:" heading anchor (DocumentBuilder insertTableOfContents)."""
    items = b.get("items") or []
    if not items:
        return False
    for blocks in items:
        runs = [r for r in ((blocks[0].get("runs") if blocks else None) or []) if (r.get("text") or "").strip()]
        if not runs or not all(str(r.get("link") or "").startswith("#toc:") for r in runs):
            return False
    return True


def _docx_toc(doc, b: dict) -> None:
    """Word's own TOC field, its entries as the result Word shows until
    someone presses Update Field (Word rebuilds it with Word's page numbers)."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt
    entries = []
    for blocks in b["items"]:
        first = blocks[0]
        text = "".join(r.get("text") or "" for r in first.get("runs") or [])
        level = 1 + int((first.get("indentLeft") or 0) // 18)
        entries.append((re.sub(r"\s+-\s+p\.\d+$", "", text).strip(), level))

    def fld(p, kind):
        el = OxmlElement("w:fldChar")
        el.set(qn("w:fldCharType"), kind)
        p.add_run()._r.append(el)
    for i, (text, level) in enumerate(entries):
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Pt(12 * (level - 1))
        if i == 0:
            fld(p, "begin")
            r = p.add_run()
            it = OxmlElement("w:instrText")
            it.set(qn("xml:space"), "preserve")
            it.text = ' TOC \\o "1-3" \\h \\z \\u '
            r._r.append(it)
            fld(p, "separate")
        p.add_run(text)
        if i == len(entries) - 1:
            fld(p, "end")


def _docx_section_extras(doc, section, page_setup: dict, w_in: float) -> None:
    """What the PDF draws and Word must be told: page numbers as Word's own
    PAGE / NUMPAGES fields, the watermark (Word's own, in the header), text
    columns, line numbers, the page border and the page color."""
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement, parse_xml
    from docx.oxml.ns import qn
    ps = page_setup or {}
    sect = section._sectPr

    def before_cols(el):
        cols = sect.find(qn("w:cols"))
        if cols is not None:
            cols.addprevious(el)
        else:
            sect.append(el)

    # Page border (Layout > Page Borders).
    border = ps.get("pageBorder") if isinstance(ps.get("pageBorder"), dict) else None
    if border and border.get("style"):
        kind = {"solid": "single", "dashed": "dashed", "dotted": "dotted", "double": "double"}.get(border["style"], "single")
        color = str(border.get("color") or "#111827").lstrip("#")[:6] or "111827"
        size = max(2, min(96, int(round((_num(border.get("width")) or 1) * 6))))
        pg = OxmlElement("w:pgBorders")
        pg.set(qn("w:offsetFrom"), "page")
        for side in ("top", "left", "bottom", "right"):
            e = OxmlElement(f"w:{side}")
            e.set(qn("w:val"), kind)
            e.set(qn("w:sz"), str(size))
            e.set(qn("w:space"), "24")
            e.set(qn("w:color"), color)
            pg.append(e)
        before_cols(pg)
    # Line numbers (Layout > Line Numbers).
    if ps.get("lineNumbers"):
        ln = OxmlElement("w:lnNumType")
        ln.set(qn("w:countBy"), "1")
        ln.set(qn("w:restart"), "continuous")
        before_cols(ln)
    # Columns (Layout > Columns).
    try:
        ncols = int(ps.get("columns") or 1)
    except (TypeError, ValueError):
        ncols = 1
    if ncols > 1:
        cols = sect.find(qn("w:cols"))
        if cols is None:
            cols = OxmlElement("w:cols")
            sect.append(cols)
        cols.set(qn("w:num"), str(min(ncols, 3)))
        cols.set(qn("w:space"), "480")   # 1/3 inch, the PDF's gap
    # Page color (Design > Page Color).
    color = str(ps.get("pageColor") or "").lstrip("#")
    if re.fullmatch(r"[0-9A-Fa-f]{6}", color):
        bg = OxmlElement("w:background")
        bg.set(qn("w:color"), color.upper())
        doc.element.insert(0, bg)
        settings = doc.settings.element
        if settings.find(qn("w:displayBackgroundShape")) is None:
            settings.insert(0, OxmlElement("w:displayBackgroundShape"))

    # Page numbers: "Page X of Y" as Word's PAGE and NUMPAGES fields, where
    # the document puts them (Insert > Page Numbers), on every page.
    where = str(ps.get("pageNumbers") or "bottom-right")
    bands = []
    if where != "none":
        top = where.startswith("top")
        bands = [section.header if top else section.footer]
        if section.different_first_page_header_footer:
            bands.append(section.first_page_header if top else section.first_page_footer)
        align = {"left": WD_ALIGN_PARAGRAPH.LEFT, "center": WD_ALIGN_PARAGRAPH.CENTER}.get(where.split("-")[-1], WD_ALIGN_PARAGRAPH.RIGHT)
        for band in bands:
            band.is_linked_to_previous = False
            p = band.add_paragraph()
            p.alignment = align
            p.add_run("Page ")
            _docx_field(p, "PAGE", "1")
            p.add_run(" of ")
            _docx_field(p, "NUMPAGES", "1")

    # The watermark: Word's own (a WordArt shape behind the text, in the header).
    mark = str(ps.get("watermark") or "").strip()[:40]
    if mark:
        from xml.sax.saxutils import quoteattr
        width_pt = int(min(w_in * 72 * 0.9, 9 * 72))
        heads = [section.header] + ([section.first_page_header] if section.different_first_page_header_footer else [])
        for i, head in enumerate(heads):
            head.is_linked_to_previous = False
            p = head.paragraphs[0] if head.paragraphs else head.add_paragraph()
            vml = (
                '<w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
                'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">'
                '<w:rPr><w:noProof/></w:rPr><w:pict>'
                '<v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e">'
                '<v:formulas><v:f eqn="sum #0 0 10800"/><v:f eqn="prod #0 2 1"/><v:f eqn="sum 21600 0 @1"/><v:f eqn="sum 0 0 @2"/>'
                '<v:f eqn="sum 21600 0 @3"/><v:f eqn="if @0 @3 0"/><v:f eqn="if @0 21600 @1"/><v:f eqn="if @0 0 @2"/>'
                '<v:f eqn="if @0 @4 21600"/><v:f eqn="mid @5 @6"/><v:f eqn="mid @8 @5"/><v:f eqn="mid @7 @8"/>'
                '<v:f eqn="mid @6 @7"/><v:f eqn="sum @6 0 @5"/></v:formulas>'
                '<v:path textpathok="t" o:connecttype="custom" o:connectlocs="@9,0;@10,10800;@11,21600;@12,10800" o:connectangles="270,180,90,0"/>'
                '<v:textpath on="t" fitshape="t"/><o:lock v:ext="edit" text="t" shapetype="t"/></v:shapetype>'
                f'<v:shape id="NexusWatermark{i}" o:spid="_x0000_s20{50 + i}" type="#_x0000_t136" '
                f'style="position:absolute;margin-left:0;margin-top:0;width:{width_pt}pt;height:{int(width_pt / 4)}pt;rotation:315;'
                'z-index:-251657216;mso-position-horizontal:center;mso-position-horizontal-relative:margin;'
                'mso-position-vertical:center;mso-position-vertical-relative:margin" o:allowincell="f" fillcolor="silver" stroked="f">'
                '<v:fill opacity=".35"/>'
                f'<v:textpath style="font-family:&quot;Calibri&quot;;font-size:1pt" string={quoteattr(mark)}/>'
                '</v:shape></w:pict></w:r>')
            p._p.append(parse_xml(vml))


def _fill_docx_band(part, blocks: list) -> None:
    """A header or footer part, with the document's real paragraphs/tables in
    it (it used to get one flattened line of text). The part starts with one
    empty paragraph, which would otherwise print as a blank line above."""
    if not blocks:
        return
    first = part.paragraphs[0] if part.paragraphs else None
    _blocks_to_docx(part, blocks)
    if first is not None and len(part.paragraphs) > 1 and not first.text:
        first._p.getparent().remove(first._p)


def render_docx(title: str, header_blocks: list, pages_blocks: list, footer_blocks: list,
                letterhead: dict = None, page_setup: dict = None, comments: dict = None,
                merge_fields: bool = False) -> bytes:
    """`comments`: {thread id: {author, initials, text}} - the Review tab's
    open threads, written as Word comments on the text they mark.
    `merge_fields`: a template's variables become Word MERGEFIELDs."""
    w_in, h_in, margins = _resolve_page_setup(page_setup)
    state = {"seq": [0], "comments_at": {}, "footnotes": [], "merge_fields": bool(merge_fields),
             "text_in": max(1.0, w_in - margins["left"] - margins["right"])}
    token = _DOCX_STATE.set(state)
    try:
        return _render_docx(title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                            w_in, h_in, margins, state, comments or {})
    finally:
        _DOCX_STATE.reset(token)


def _render_docx(title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                 w_in, h_in, margins, state, comments) -> bytes:
    from docx import Document as DocxDocument
    from docx.shared import Pt, Inches
    from docx.enum.section import WD_ORIENT

    doc = DocxDocument()
    section = doc.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE if (page_setup or {}).get("orientation") == "landscape" else WD_ORIENT.PORTRAIT
    # python-docx's .orientation flag is metadata only - it does not swap
    # page_width/page_height itself, so w_in/h_in (already swapped by
    # _resolve_page_setup for landscape) are what actually reshape the page.
    section.page_width = Inches(w_in)
    section.page_height = Inches(h_in)
    section.left_margin = Inches(margins["left"])
    section.right_margin = Inches(margins["right"])
    section.top_margin = Inches(margins["top"])
    section.bottom_margin = Inches(margins["bottom"])

    _fill_docx_band(section.header, [b for b in header_blocks or [] if b["type"] != "pageBreak"])
    _fill_docx_band(section.footer, [b for b in footer_blocks or [] if b["type"] != "pageBreak"])

    # No title heading: the document's NAME is not part of the document
    # (Sagar, Sep 18). Word still carries it as the file's core title property,
    # set by the caller, which is where a file name belongs.

    if letterhead:
        # Into the FIRST PAGE'S HEADER, not the body. different_first_page_
        # header_footer gives page 1 its own header part, so the letterhead
        # appears once - a real Word letterhead, editable in Word's own header
        # view - instead of being body text anyone can type over.
        section.different_first_page_header_footer = True
        hdr = section.first_page_header
        # The part starts with one empty paragraph; write into it rather than
        # leaving a blank line above the letterhead.
        slots = list(hdr.paragraphs)
        def _hdr_para():
            return slots.pop(0) if slots else hdr.add_paragraph()

        lh_header = _letterhead_text(letterhead, "headerJson")
        if lh_header:
            p = _hdr_para()
            run = p.add_run(lh_header)
            run.font.size = Pt(8)
        logo_url = letterhead.get("logoPath") or ""
        if logo_url:
            data = _fetch_image_bytes(logo_url)
            if data:
                try:
                    _hdr_para().add_run().add_picture(io.BytesIO(data), width=Inches(1.8))
                except Exception:
                    pass
        name = letterhead.get("name") or ""
        if name:
            run = _hdr_para().add_run(name)
            run.bold = True
            run.font.size = Pt(13)
        address = letterhead.get("address") or ""
        if address:
            run = _hdr_para().add_run(address)
            run.font.size = Pt(9)
        lh_footer = _letterhead_text(letterhead, "footerJson")
        if lh_footer:
            run = _hdr_para().add_run(lh_footer)
            run.font.size = Pt(8)

    # pages_blocks: one block-list per page (see render_pdf's matching
    # comment) - a real page break between each one, on top of
    # _blocks_to_docx's own pageBreak-block handling (backward compat).
    for i, blocks in enumerate(pages_blocks):
        if i > 0:
            doc.add_page_break()
        _blocks_to_docx(doc, blocks)

    _docx_section_extras(doc, section, page_setup, w_in)
    if state["footnotes"]:
        _docx_add_footnotes(doc, state["footnotes"])
    # Comments go on last: python-docx anchors each on the first and last run
    # its thread covers.
    for cid, (first, last) in state["comments_at"].items():
        info = comments.get(cid)
        if not info or not (info.get("text") or "").strip():
            continue
        try:
            doc.add_comment([first, last], text=info["text"], author=str(info.get("author") or "Nexus")[:255],
                            initials=str(info.get("initials") or "")[:9])
        except Exception:
            continue

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()
