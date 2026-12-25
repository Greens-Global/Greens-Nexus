"""One offer letter for every hire, employee or contractor (Neil, 12/24/2026:
"we need to be able to make this letter look way better. Just make it dynamic
letter").

The letter is a Documents template HR can edit. Nexus fills it from the offer:
the company that hires, the role, the hours and days, the place, the pay. The
words that differ between an employee and a contractor are variables too
(hr_packet_docs.offer_words): Base Pay or Fee, employment or engagement, whose
signature. A line with nothing to say (a company with no address, no work
location) is left out.

At startup, once, it becomes the new published version of the employees' offer
letter (the old one stays in the template's history), and the contractors' offer
packet sends that same letter; the separate contractor letter stays in Documents,
no longer sent. A letter with edits nobody has published is left for HR. HR edits
it freely afterwards.
"""
from datetime import datetime, timezone

from models import DocTemplate, HrPacketSetting, NexusSetting

NAME = "Offer Letter"
MARK = "hr.offer_letter_2026_12_24"
INK, MUTED, GREEN = "#111827", "#6b7280", "#15803d"
LABEL_W, VALUE_W = 170, 454       # px, 6.5 inches together

ROWS = (("Position", "job_title"), ("Department", "department"), ("Hired As", "hired_as"), ("Start Date", "start_date"),
        ("Working Hours", "work_schedule"), ("Work Location", "work_location"),
        ("{{amount_label}}", "salary"), ("Reporting Manager", "manager"), ("Please Sign By", "offer_expires"))
ALWAYS = ("job_title", "start_date", "salary")      # missing one of these still stops the offer


def _text(words: str, *, size: str = "", color: str = "", bold: bool = False) -> dict:
    marks = [{"type": "bold"}] if bold else []
    if size or color:
        marks.append({"type": "textStyle", "attrs": {"fontSize": size or None, "color": color or None}})
    return {"type": "text", "text": words, **({"marks": marks} if marks else {})}


def _var(token: str) -> dict:
    return {"type": "mergeField", "attrs": {"token": token}}


def _p(*content, before=None, after=None, left=None, hide: bool = False) -> dict:
    attrs = {"spacingBefore": before, "spacingAfter": after, "indentLeft": left}
    return {"type": "paragraph", "attrs": {**attrs, **({"hideEmpty": True} if hide else {})}, "content": list(content)}


def _cell(width: int, *content) -> dict:
    return {"type": "tableCell", "attrs": {"colspan": 1, "rowspan": 1, "colwidth": [width]},
            "content": [_p(*content, after=0)]}


def _terms() -> dict:
    return {"type": "table", "attrs": {"borders": "rows"}, "content": [
        {"type": "tableRow", "attrs": {"hideEmpty": token not in ALWAYS},
         "content": [_cell(LABEL_W, _text(label, color=MUTED)), _cell(VALUE_W, _var(token))]}
        for label, token in ROWS]}


def _closing(role: str) -> dict:
    """Who the offer comes from on the left, their signature on the right."""
    # -6: a cell's own margin, so the words line up with the page's text; the
    # short first line sets "Sincerely" level with the signature's caption.
    ours = [{"type": "paragraph", "attrs": {"lineHeight": "11pt", "spacingAfter": 0}},
            _p(_text("Sincerely,"), after=10, left=-6),
            _p(_text("{{signatory}}", bold=True), after=0, left=-6, hide=True), _p(_var("company_legal"), after=0, left=-6)]
    theirs = [{"type": "signatureBlock", "attrs": {"role": role, "label": "{{signature_label}}", "withName": True,
                                                   "withDate": True}}]
    side = {"colspan": 1, "rowspan": 1, "colwidth": [312]}
    return {"type": "table", "attrs": {"borders": "none"}, "content": [{"type": "tableRow", "content": [
        {"type": "tableCell", "attrs": side, "content": ours}, {"type": "tableCell", "attrs": side, "content": theirs}]}]}


def letter(role: str = "employee") -> dict:
    """The template's content. `role` is the signer the packet's signing order
    names for the new hire."""
    body = [
        _p(_text("{{company_legal}}", size="15pt", color=GREEN, bold=True), after=2),
        _p(_text("{{company_address}}", size="9pt", color=MUTED), after=0, hide=True),
        _p(_text("{{offer_title}}", size="22pt", color=INK, bold=True), before=16, after=6),
        _p(_text("{{today}}", color=MUTED), after=10),
        _p(_text("Dear "), _var("full_name"), _text(",")),
        _p(_var("company_legal"), _text(" is pleased to offer you the position of "), _text("{{job_title}}", bold=True),
           _text(". The key terms of your offer are below."), after=10),
        _terms(),
        _p(_var("job_description_line"), hide=True),
        _p(_text("This offer is contingent upon successful completion of any applicable background and reference "
                 "checks, and your acceptance of the Company's standard "), _var("terms_word"),
           _text(" terms and policies.")),
        _p(_text("To accept, please sign below. We look forward to welcoming you to the team."), after=4),
        _closing(role),
    ]
    return {"pages": [{"id": "p1", "json": {"type": "doc", "content": body}}], "header": None, "footer": None,
            "pageSetup": {"size": "letter", "orientation": "portrait", "margins": "custom",
                          "marginIn": {"top": 0.8, "right": 1, "bottom": 0.8, "left": 1}}}


def _signer(s) -> str:
    """The key the packet's signing order gives the new hire, '' when nobody signs."""
    from hr_packet_docs import SUBJECT_ROLE, clean_flow
    return next((x["key"] for x in clean_flow(s.flow) if x["role"] == SUBJECT_ROLE and x["action"] == "sign"), "")


def apply_once(db) -> dict | None:
    """{"changed": [names], "left": [names]}, or None when already done. Commits."""
    from routers.documents import _has_unpublished_changes, _publish
    if db.get(NexusSetting, MARK):
        return None
    out, now, ours = {"changed": [], "left": []}, datetime.now(timezone.utc).isoformat(), None
    offers = [s for s in db.query(HrPacketSetting).filter(HrPacketSetting.event == "offer", HrPacketSetting.engine == "documents").all()
              if not s.archived_at and s.doc_template_ids and _signer(s)]
    # The employees' letter first: it is the one every offer then sends.
    for s in sorted(offers, key=lambda s: (s.worker_type == "contractor", s.entity_id or "", s.id)):
        t = db.query(DocTemplate).filter(DocTemplate.id == s.doc_template_ids[0]).first()
        if t is None or (ours is not None and t.id == ours[0].id):
            continue
        if t.status != "active" or not t.published_version or _has_unpublished_changes(t):
            out["left"].append(t.name)
            continue
        if ours is None:
            t.content, t.name, t.version = letter(_signer(s)), NAME, (t.version or 1) + 1
            t.updated_by, t.updated_at = "neil@greensglobal.com", now
            _publish(db, t, t.updated_by, "One offer letter for employees and contractors")
            ours = (t, _signer(s))
        elif _signer(s) != ours[1]:
            out["left"].append(t.name)
            continue
        else:
            s.doc_template_ids = [ours[0].id, *s.doc_template_ids[1:]]
            s.updated_by, s.updated_at = "neil@greensglobal.com", now
        out["changed"].append(s.name or t.name)
    db.add(NexusSetting(key=MARK, value=now, updated_by="nexus", updated_at=now))
    db.commit()
    return out
