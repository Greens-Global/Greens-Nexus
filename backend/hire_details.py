"""The new hire's details form: its address, its sections and the packet page
that lists the answers (Neil and Pranshu, 12/24/2026).

One clean form - About You, Address, Emergency Contact, Bank Details, Tax and
ID - in the order HR dragged it into for that packet (HrPacketSetting.
intake_order), and the same sections, in the same order, on the Employee
Details page the hiring packet opens with. Nothing here reads the database.
"""
from __future__ import annotations

import re

# The address is asked in parts; `address` stays the one printed line every
# letter, form and profile already reads.
ADDRESS_PARTS = ("street", "street2", "city", "state", "zip", "country")
_PART_NAMES = {
    "street": {"street", "street_address", "street_1", "street1", "address_line_1", "address_1"},
    "street2": {"street2", "street_2", "address_line_2", "address_2", "apartment"},
    "city": {"city", "town"},
    "state": {"state", "province", "state_province"},
    "zip": {"zip", "zip_code", "zipcode", "postal_code", "postcode", "pin_code", "pincode"},
    "country": {"country"},
}
LABELS = {
    "first_name": "Legal First Name", "last_name": "Legal Last Name", "preferred_name": "Preferred Name",
    "dob": "Date of Birth", "gender": "Gender", "phone": "Phone", "address": "Current Address",
    "street": "Street Address 1", "street2": "Street Address 2", "city": "City", "state": "State", "zip": "ZIP Code",
    "country": "Country", "permanent_address": "Permanent Address",
    "emergency_name": "Emergency Contact Name", "emergency_relationship": "Relationship",
    "emergency_phone": "Emergency Contact Phone",
}
ABOUT, ADDRESS, EMERGENCY, BANK, IDS = "About You", "Address", "Emergency Contact", "Bank Details", "Tax and ID"
_BANK = re.compile(r"(^|_)(bank|account|ifsc|routing|branch|upi)(_|$)")
_IDS = re.compile(r"(^|_)(ssn|social_security|pan|aadhaar|aadhar|passport|tax|itin|national_id|visa|"
                  r"driver_s_licen[cs]e|drivers?_licen[cs]e)(_|$)")
_EMERGENCY = re.compile(r"(^|_)(emergency|alternate_contact|next_of_kin|relationship)(_|$)")
_US_LINE = re.compile(r"^(?P<street>.+?),\s*(?P<city>[^,]+),\s*(?P<state>[A-Za-z]{2}),?\s+(?P<zip>\d{5}(?:-\d{4})?)$")
_CTRL = re.compile(r"[\x00-\x1f\x7f]")


def _slug(s) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(s or "").lower()).strip("_")


def label_for(key: str, country: str = "") -> str:
    if key == "zip" and country and country != "US":
        return "PIN Code" if country == "IN" else "Postal Code"
    return LABELS.get(key, key.replace("_", " ").title())


def address_part(f: dict) -> str:
    """The part of the address a packet's own question asks for ("PIN Code" ->
    zip), '' for any other question."""
    if f.get("type") in ("heading", "choice", "radio", "yesno", "date"):
        return ""
    names = {_slug(f.get("key")), _slug(f.get("label"))}
    return next((part for part, known in _PART_NAMES.items() if names & known), "")


def one_line(parts: dict) -> str:
    """'12 Pine St, Apt 4, Springfield, CA 90000' - the country is kept beside it."""
    get = {k: str(parts.get(k) or "").strip() for k in ADDRESS_PARTS}
    line = get["street"]
    for piece in (get["street2"], get["city"], " ".join(x for x in (get["state"], get["zip"]) if x)):
        # The whole address typed into Street Address 1 is not repeated.
        if piece and piece.lower() not in [x.strip().lower() for x in line.split(",")]:
            line = f"{line}, {piece}" if line else piece
    return line[:300]


def parts_from_line(line: str) -> dict:
    """An address HR typed on one line (the offer's), split when it reads as a
    US address, else all of it as Street Address 1 for the person to tidy."""
    line = " ".join(str(line or "").split())
    m = _US_LINE.match(line)
    return m.groupdict() if m else ({"street": line} if line else {})


def clean_order(rows) -> list:
    """[{title, keys}] as HR arranged it - shapes and lengths only; a question
    the packet no longer asks is passed over when the form is laid out."""
    out, seen = [], set()
    for r in (rows if isinstance(rows, list) else [])[:40]:
        if not isinstance(r, dict):
            continue
        title = _CTRL.sub("", str(r.get("title") or "")).strip()[:120]
        keys = []
        for k in (r.get("keys") if isinstance(r.get("keys"), list) else [])[:200]:
            k = str(k)[:80]
            if k and k not in seen:
                seen.add(k)
                keys.append(k)
        if title and keys:
            out.append({"title": title, "keys": keys})
    return out


def _own_section(f: dict) -> str:
    name = f"{_slug(f.get('key'))}_{_slug(f.get('label'))}"
    return (EMERGENCY if _EMERGENCY.search(name) else BANK if _BANK.search(name) else IDS if _IDS.search(name)
            else ABOUT)


def sections(standard: list, form: list, order=None) -> list:
    """The form's sections, [{title, keys}]: where each question sits by
    itself, then HR's own arrangement for this packet laid over it. A question
    HR has not placed (a document added since) goes to its usual section."""
    home = {f["key"]: (EMERGENCY if f["key"].startswith("emergency") else ADDRESS
                       if f["key"] in (*ADDRESS_PARTS, "address", "permanent_address") else ABOUT) for f in standard}
    titles, heading = [ABOUT, ADDRESS, EMERGENCY, BANK, IDS], ""
    for f in form:
        if f.get("type") == "heading":
            heading = str(f.get("label") or "").strip()
            if heading and heading not in titles:
                titles.append(heading)
        elif f.get("key"):
            home[f["key"]] = heading or _own_section(f)
    out, placed = [], set()
    for r in clean_order(order):
        keys = [k for k in r["keys"] if k in home]
        placed.update(keys)
        if keys:
            out.append({"title": r["title"], "keys": keys})
    for title in titles:
        rest = [k for k in home if k not in placed and home[k] == title]
        if not rest:
            continue
        mine = next((s for s in out if s["title"] == title), None)
        if mine:
            mine["keys"] = mine["keys"] + rest
        else:
            out.append({"title": title, "keys": rest})
    return out


# ── the Employee Details page ────────────────────────────────────────────────
DETAILS_NAME = "Employee Details.pdf"


def details_pdf(groups: list, *, person: str, company: str) -> bytes:
    """groups = [(section, [(label, answer)])] on plain Letter pages."""
    import io
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import LETTER
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    st = getSampleStyleSheet()
    body = ParagraphStyle("details-body", parent=st["BodyText"], fontSize=10.5, leading=14)
    soft = ParagraphStyle("details-label", parent=body, textColor=colors.HexColor("#555555"))
    head = ParagraphStyle("details-title", parent=st["Title"], alignment=0)
    part = ParagraphStyle("details-part", parent=st["Heading3"], spaceBefore=12, spaceAfter=2)
    flow = [Paragraph("Employee Details", head),
            Paragraph(escape(" - ".join(x for x in (person, company) if x)), soft), Spacer(1, 6)]
    for title, rows in groups:
        table = Table([[Paragraph(escape(label), soft), Paragraph(escape(value), body)] for label, value in rows],
                      colWidths=[190, 278], hAlign="LEFT")
        table.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (0, -1), 0),
                                   ("LINEBELOW", (0, 0), (-1, -1), 0.4, colors.HexColor("#d4d4d4")),
                                   ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]))
        flow += [Paragraph(escape(title), part), table]
    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=LETTER, leftMargin=72, rightMargin=72, topMargin=60, bottomMargin=60,
                      title="Employee Details").build(flow)
    return buf.getvalue()
