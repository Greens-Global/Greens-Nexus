"""PDF templates (Pranshu, 12/18/2026): a Documents template that IS a PDF.

A form that already exists as a PDF (a W-4, a vendor form, a scanned policy)
is saved from PDF Tools as a template: the file is kept byte for byte - the
page is never re-typed or re-flowed, so it reads in a packet exactly as it
read in the editor - and the template's content is that file plus the boxes
placed on it:

    {"type": "nexus-pdf",
     "file": {"path": "esign/templates/<uuid>-<name>.pdf", "name": ..., "pages": N},
     "fields": [{id, type, page, x, y, w, h, label, required, role, ...}]}

A box is one of two things:
  - a field somebody fills while signing (text, a number or a date through
    the text box's `format`, a checkbox, a dropdown, a choice, a signature,
    initials, their name, the date signed) - `role` is the signer key, the
    same key a signature block names ("employee" = the person);
  - a variable (`type: "merge"`, `merge: <token>`): one of the template
    variables ({{full_name}}, {{job_title}}, a custom one), printed from the
    packet's values. One nothing fills goes to the person as a text box,
    exactly as a typed template's leftover variable does.

Coordinates are fractions of the page from its top left corner - what Nexus
Sign's own placed fields use, so the envelope, the signing screen and the
sealed PDF need nothing new. This module is the ONE place that reads the
shape; routers/documents.py and hr_packet_docs.py ask it.
"""
import io
import re
import uuid

import esign_formats
from services.merge_fields import is_valid_token

TYPE = "nexus-pdf"
PATH_PREFIX = "esign/templates/"
PERSON = "employee"
SIGNER_TYPES = ("text", "check", "dropdown", "radio", "sign", "initials", "name", "date")
TYPES = SIGNER_TYPES + ("merge",)
MAX_FIELDS = 400
MAX_BYTES = 15 * 1024 * 1024
MAX_PAGES = 500
# The only place a template's PDF ever lives: what store() itself wrote. A
# path of any other shape is refused wherever it is read (security review,
# 12/18/2026: the bucket also holds sealed envelopes).
_PATH_RE = re.compile(r"esign/templates/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[A-Za-z0-9._-]{1,120}")
_ROLE_RE = re.compile(r"[^a-z0-9_]")
# Formats whose value is private wherever it shows (masked, stored encrypted).
PRIVATE_FORMATS = ("ssn", "routing", "account")


class PdfTemplateProblem(ValueError):
    """Why a PDF template cannot be saved or read, as its author reads it."""


def is_pdf(content) -> bool:
    return isinstance(content, dict) and content.get("type") == TYPE


def own_path(path) -> str:
    """`path` when it is a template PDF this module stored, else ''."""
    path = str(path or "")
    return path if _PATH_RE.fullmatch(path) and ".." not in path else ""


def _fields(content) -> list:
    return [f for f in (content.get("fields") or []) if isinstance(f, dict)] if is_pdf(content) else []


def _unit(value, low: float = 0.0) -> float:
    try:
        return min(1.0, max(low, float(value)))
    except (TypeError, ValueError):
        raise PdfTemplateProblem("A field has no position on the page - place it again.")


def clean_fields(raw, pages: int) -> list:
    """The placed boxes, validated: what an envelope will carry must never be
    something the sealing step cannot print."""
    if not isinstance(raw, list):
        raise PdfTemplateProblem("The fields did not arrive as a list.")
    if len(raw) > MAX_FIELDS:
        raise PdfTemplateProblem(f"A template holds up to {MAX_FIELDS} fields.")
    out, seen = [], set()
    for f in raw:
        if not isinstance(f, dict) or f.get("type") not in TYPES:
            raise PdfTemplateProblem("One of the fields has a type Nexus does not know.")
        ftype = f["type"]
        fid = re.sub(r"[^A-Za-z0-9_-]", "", str(f.get("id") or ""))[:40]
        if not fid or fid in seen:
            fid = uuid.uuid4().hex[:12]
        seen.add(fid)
        try:
            page = int(f.get("page") or 0)
        except (TypeError, ValueError):
            page = -1
        if not 0 <= page < max(1, pages):
            raise PdfTemplateProblem("A field sits on a page the PDF does not have - place it again.")
        w, h = _unit(f.get("w"), 0.005), _unit(f.get("h"), 0.005)
        row = {"id": fid, "type": ftype, "page": page,
               "x": round(min(_unit(f.get("x")), 1.0 - w), 5), "y": round(min(_unit(f.get("y")), 1.0 - h), 5),
               "w": round(w, 5), "h": round(h, 5),
               "label": " ".join(str(f.get("label") or "").split())[:120]}
        if ftype == "merge":
            token = str(f.get("merge") or "").strip().lower()
            if not is_valid_token(token):
                raise PdfTemplateProblem("Pick which variable each Variable box prints.")
            row["merge"] = token
            out.append(row)
            continue
        row["role"] = _ROLE_RE.sub("", str(f.get("role") or PERSON).strip().lower())[:40] or PERSON
        # Auto-filled boxes (their name, the date signed) are never "missing".
        row["required"] = bool(f.get("required", ftype != "check")) and ftype not in ("name", "date")
        if ftype in ("dropdown", "radio"):
            opts = f.get("options") if isinstance(f.get("options"), list) else []
            opts = list(dict.fromkeys(str(o).strip()[:100] for o in opts if str(o).strip()))[:30]
            if len(opts) < 2:
                raise PdfTemplateProblem(f'"{row["label"] or "A choice field"}" needs at least two choices.')
            row["options"] = opts
        if ftype == "text":
            fmt = str(f.get("format") or "")
            if fmt and fmt not in esign_formats.FORMATS:
                raise PdfTemplateProblem("One of the fields has a format Nexus does not know.")
            if fmt:
                row["format"] = fmt
            if f.get("sensitive") or fmt in PRIVATE_FORMATS:
                row["sensitive"] = True
        out.append(row)
    return out


def clean_content(content, file: dict) -> dict:
    """What is stored: the server's own record of the file (never the
    client's - a path from outside could name any object in the bucket) and
    the validated fields."""
    path = own_path((file or {}).get("path"))
    if not path:
        raise PdfTemplateProblem("This template has no PDF behind it.")
    pages = int((file or {}).get("pages") or 0)
    fields = clean_fields((content or {}).get("fields") or [], pages)
    return {"type": TYPE,
            "file": {"path": path, "name": str(file.get("name") or "document.pdf")[:200], "pages": pages},
            "fields": fields}


def tokens(content) -> set:
    """Every variable the template prints."""
    return {f["merge"] for f in _fields(content) if f.get("type") == "merge" and f.get("merge")}


def roles(content) -> set:
    """Every signer key a box belongs to - what a signature block's role is
    to a typed template: the packet needs a signing step for each."""
    return {f.get("role") for f in _fields(content) if f.get("type") != "merge" and f.get("role")}


def keep_roles(content: dict, keep: set) -> dict:
    """The content without the boxes of signers not in `keep` (an offer is
    signed by the person alone). Variables belong to no signer and stay."""
    return {**content, "fields": [f for f in _fields(content) if f.get("type") == "merge" or f.get("role") in keep]}


def page_count(blob: bytes) -> int:
    """Pages of an uploaded PDF, or a sentence about why it cannot be used."""
    if not blob or len(blob) > MAX_BYTES:
        raise PdfTemplateProblem("The PDF is empty or larger than 15 MB.")
    if b"%PDF-" not in blob[:1024]:
        raise PdfTemplateProblem("That file is not a PDF.")
    try:
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(blob))
        if reader.is_encrypted:
            raise ValueError("encrypted")
        pages = len(reader.pages)
    except Exception:
        raise PdfTemplateProblem("This PDF cannot be read - it may be damaged or password-protected. "
                                 "Remove the password in PDF Tools and save it again.")
    if not pages:
        raise PdfTemplateProblem("This PDF has no pages.")
    if pages > MAX_PAGES:
        raise PdfTemplateProblem(f"A template holds a PDF of up to {MAX_PAGES} pages - this one has {pages}.")
    return pages


def store(blob: bytes, name: str) -> dict:
    """Keep the PDF exactly as it came and answer its `file` record."""
    from routers import esign
    pages = page_count(blob)
    safe = re.sub(r"\.{2,}", ".", re.sub(r"[^a-zA-Z0-9._-]", "_", name or "document.pdf"))[:120] or "document.pdf"
    path = f"{PATH_PREFIX}{uuid.uuid4()}-{safe}"
    if not esign._storage_put(esign._DOC_BUCKET, path, blob, "application/pdf").is_success:
        raise PdfTemplateProblem("Could not store the PDF - try again in a minute.")
    return {"path": path, "name": name or "document.pdf", "pages": pages}


def fetch(content) -> bytes:
    """The template's PDF, byte for byte."""
    from routers import esign
    path = own_path(((content or {}).get("file") or {}).get("path")) if is_pdf(content) else ""
    if not path:
        raise PdfTemplateProblem("This template has no PDF behind it.")
    got = esign._storage_fetch(esign._DOC_BUCKET, path)
    if not got.is_success:
        raise PdfTemplateProblem("Could not open the template's PDF - try again in a minute.")
    return got.content


def _printed(merge: dict, token: str) -> str:
    """What a variable box prints: its value, or nothing while it is a blank
    the person fills (hr_packet_docs.FillBox)."""
    value = (merge or {}).get(token)
    return "" if value is None or hasattr(value, "fill_box") else str(value)


def preview(content, merge: dict, outline: bool = False) -> bytes:
    """The PDF with its variables printed from `merge`. `outline` also draws
    each fill-in box with its name, so a template's preview shows what will
    be asked and where. The file itself is never changed."""
    from routers import esign
    blob = fetch(content)
    stamped = [{**f, "value": _printed(merge, f["merge"])} for f in _fields(content) if f.get("type") == "merge"]
    out = esign._stamp_pdf(blob, stamped, []) if any(f["value"] for f in stamped) else blob
    return _outlined(out, _fields(content), merge) if outline else out


def _outlined(blob: bytes, fields: list, merge: dict) -> bytes:
    from pypdf import PdfReader, PdfWriter
    from reportlab.pdfgen import canvas as rl_canvas
    reader, writer = PdfReader(io.BytesIO(blob)), PdfWriter()
    for idx, page in enumerate(reader.pages):
        mine = [f for f in fields if f.get("page") == idx]
        if mine:
            if getattr(page, "rotation", 0):
                page.transfer_rotation_to_content()
            pw, ph = float(page.mediabox.width), float(page.mediabox.height)
            buf = io.BytesIO()
            c = rl_canvas.Canvas(buf, pagesize=(pw, ph))
            c.setLineWidth(0.6)
            for f in mine:
                x, w, h = f["x"] * pw, f["w"] * pw, f["h"] * ph
                y = ph - f["y"] * ph - h
                is_var = f.get("type") == "merge"
                c.setStrokeColorRGB(*((0.06, 0.46, 0.43) if is_var else (0.09, 0.40, 0.20)))
                c.setDash(2, 2) if is_var else c.setDash()
                c.rect(x, y, w, h, stroke=1, fill=0)
                if is_var and _printed(merge, f["merge"]):
                    continue                      # its value is already printed in the box
                name = field_name(f)
                size = min(7.5, h * 0.62)
                c.setFillColorRGB(0.09, 0.40, 0.20)
                c.setFont("Helvetica", size)
                while name and c.stringWidth(name, "Helvetica", size) > w - 3:
                    name = name[:-1]
                c.drawString(x + 1.5, y + (h - size) / 2 + 1, name)
            c.save()
            buf.seek(0)
            page.merge_page(PdfReader(buf).pages[0])
        writer.add_page(page)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


_TYPE_NAMES = {"text": "Text", "check": "Checkbox", "dropdown": "Dropdown", "radio": "Choice", "sign": "Signature",
               "initials": "Initials", "name": "Name", "date": "Date Signed"}


def field_name(f: dict) -> str:
    """The words a box goes by on a screen or in a message."""
    if f.get("type") == "merge":
        return f.get("label") or str(f.get("merge") or "").replace("_", " ").replace(".", " ").title()
    return f.get("label") or _TYPE_NAMES.get(f.get("type"), "Field")


def envelope_fields(content, merge: dict, blanks: dict, *, subject_key: str, remap: dict) -> tuple:
    """(fields, private) - the template's boxes as Nexus Sign fields for one
    send. A variable prints its value; one the packet left for the new hire
    (`blanks`, hr_packet_docs.signing_blanks) becomes their text box. `private`
    says a sensitive box is among them, so the envelope is kept restricted."""
    out, private = [], False
    for n, f in enumerate(_fields(content)):
        base = {"id": f"p{n + 1}", "page": f["page"], "x": f["x"], "y": f["y"], "w": f["w"], "h": f["h"]}
        if f["type"] == "merge":
            token = f["merge"]
            box = getattr((blanks or {}).get(token), "fill_box", None)
            if box:
                private = private or bool(box["sensitive"])
                out.append({**base, "type": "text", "role": subject_key, "label": box["label"], "token": token,
                            "required": bool(box["required"]), "sensitive": bool(box["sensitive"])})
            else:
                out.append({**base, "type": "merge", "merge": token, "value": _printed(merge, token),
                            "role": "", "required": False})
            continue
        role = f.get("role") or PERSON
        row = {**base, "type": f["type"], "role": (remap or {}).get(role, role), "required": bool(f.get("required")),
               "label": field_name(f)}
        for key in ("options", "format"):
            if f.get(key):
                row[key] = f[key]
        if f.get("sensitive"):
            row["sensitive"] = True
            private = True
        if f["type"] == "check":
            row["mark"] = "x"       # the form draws its own box: an X when ticked, nothing when not
        out.append(row)
    return out, private
