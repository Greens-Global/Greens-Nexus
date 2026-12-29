"""HR packets built from the Documents module (Neil, Oct 14).

    "We add the documents on the document module, and then ... create packages,
    so it pulls from the document module and it pulls in the appropriate
    documents, but it uses variables like employee's name, employee's number
    ... The flow should be based on role and not based on person."

A documents packet (HrPacketSetting.engine == 'documents') is:

  - an ordered list of Documents templates (doc_template_ids), read at their
    PUBLISHED version - an edit someone is still typing never reaches a packet;
  - a signing order by ROLE (flow = [{key, role, action}]): `key` is the signer
    key the templates' signature blocks name, `role` is one of the checklist
    roles (hr_checklists.ROLES - the same vocabulary and the same resolver as
    the onboarding / offboarding checklists) or the packet-only `signatory`
    (the company's authorized signatory) and `sender`, and `action` is sign,
    approve or copy;
  - a verifier role: the person that role resolves to checks every generated
    document before anything goes out for signature.

Pay is salary data. A template can print pay under any variable name, so what
counts as pay is decided fail-closed (is_pay_token), hire and promotion
packets are treated as printing pay by default (pay_mode), pay values are
never written onto a document row (they are merged in at render time), and
everyone who would see a pay-printing document must hold Pay & Benefits.

Two packet features from Oct 14 (Pranshu):

  - the Details Form (details_form): fields the packet asks for beyond name,
    phone, address and emergency contact - any country, any field. Each is a
    {{variable}} the templates print. A field marked Sensitive travels exactly
    like pay (Pay & Benefits only, never written on a document row); a field
    marked Last 4 Only is kept - and printed - as its last four characters.
  - Signs Once (a flow step with `once`): the company signs a packet ONCE and
    that adopted signature is applied to every packet sent after it - when
    its turn comes, after the person has signed, never at send. It
    belongs to whoever holds the step's role for the company: when the HR
    contact (or the signatory) changes, the old one stops counting and the
    new holder signs once before the next packet can go.

The signing order (Neil, Oct 22 2026): "The company never signs prior to the
employee, ever." The person signs FIRST and the company countersigns after
them; an offer letter ("Offer is just saying, do you accept?") is signed by
the person ONLY - no company signer, and a company signature block in an
offer template prints nothing. signing_flow applies this to every packet,
including configs saved with the company first - they are reordered when
read, never refused.
"""
import hashlib
import json
import re
from types import SimpleNamespace
from typing import Optional

from sqlalchemy.orm import Session

import hire_details
import hr_checklists as hc
import pdf_templates
from countries import country_name
from models import DocLetterhead, DocTemplate, Document, HrEntity, HrPacketSetting, NexusEmployee

# ── vocabulary ───────────────────────────────────────────────────────────────

SUBJECT_ROLE = "employee"
FLOW_ROLES = hc.ROLES + ("signatory", "sender")
ROLE_LABELS = {**hc.ROLE_LABELS, "employee": "The Person", "signatory": "Authorized Signatory",
               "sender": "Whoever Starts It"}
ACTIONS = {"sign": "signer", "approve": "approver", "copy": "cc"}
ACTION_LABELS = {"sign": "Signs", "approve": "Approves", "copy": "Gets A Copy"}
VERIFY_ROLES = tuple(r for r in FLOW_ROLES if r not in (SUBJECT_ROLE, "sender"))
# Who can Sign Once: a role the COMPANY holds. The person, their manager and
# whoever starts it change from packet to packet, so a signature adopted once
# would be signed by the wrong person.
ONCE_ROLES = tuple(r for r in FLOW_ROLES if r not in (SUBJECT_ROLE, "manager", "sender"))
PAY_MODES = ("", "always", "auto")
EVENT_NOUN = {"offer": "offer letter", "hire": "hiring packet", "promotion": "promotion letter",
              "separation": "separation package"}
CANDIDATE_KINDS = ("offer", "hire")


class PacketProblem(ValueError):
    """Something about a packet that stops it, with the message HR reads."""


def role_label(role: str) -> str:
    return ROLE_LABELS.get(role, role.replace("_", " ").title())


def default_role(key: str, prints_signatory: bool = False) -> str:
    """A sensible role for a signer key when HR adds a document - HR can change it."""
    k = (key or "").lower()
    if k in ("employee", "candidate", "new_hire", "person", "recipient"):
        return SUBJECT_ROLE
    if k in ("signatory", "authorized_signatory"):
        return "signatory"
    if k in ("company", "company_representative", "employer"):
        return "signatory" if prints_signatory else "hr"
    if k in ("manager", "supervisor"):
        return "manager"
    if hc.norm_role(k) in hc.ROLES:
        return hc.norm_role(k)
    return "hr"


def signing_flow(setting: HrPacketSetting) -> list:
    """The order a packet is actually signed in (Neil, Oct 22 2026): The
    Person first, everyone else after in the order HR set; on an offer
    letter nobody but The Person signs (approve / copy steps stay, after
    them). A config saved with the company first is reordered here."""
    flow = clean_flow(setting.flow)
    rest = [s for s in flow if s["role"] != SUBJECT_ROLE]
    if setting.event == "offer":
        rest = [s for s in rest if s["action"] != "sign"]
    return [s for s in flow if s["role"] == SUBJECT_ROLE] + rest


def _without_blocks(node, keep: set):
    """Content minus every signature block whose signer is not in `keep` (on
    a PDF template: minus the boxes of those signers)."""
    if pdf_templates.is_pdf(node):
        return pdf_templates.keep_roles(node, keep)
    if isinstance(node, dict):
        return {k: _without_blocks(v, keep) for k, v in node.items()}
    if isinstance(node, list):
        return [_without_blocks(v, keep) for v in node
                if not (isinstance(v, dict) and v.get("type") == "signatureBlock"
                        and str((v.get("attrs") or {}).get("role") or "").strip().lower() not in keep)]
    return node


def signed_snaps(setting: HrPacketSetting, snaps: list) -> list:
    """An offer's documents with only The Person's signature blocks: a
    company block in an offer template prints nothing - no box, no line,
    no signature - and never holds the offer back."""
    if setting.event != "offer":
        return snaps
    keep = {s["key"] for s in signing_flow(setting) if s["action"] == "sign"}
    return [x if x.signature_roles <= keep else Snap(x.tpl, _without_blocks(x.content, keep), x.meta, x.version)
            for x in snaps]


def unsigned_names(db: Session, setting: HrPacketSetting, ctx: dict) -> dict:
    """{{signer.<key>}} for the company steps an offer no longer signs, so a
    letter closing "Sincerely, {{signer.company}}" still prints the name -
    as text, never a signature."""
    if setting.event != "offer":
        return {}
    out = {}
    for step in clean_flow(setting.flow):
        if step["role"] == SUBJECT_ROLE or step["action"] != "sign":
            continue
        email = resolve_role(db, step["role"], ctx)
        p = person(db, email) if email else None
        if p is not None:
            out[f"signer.{step['key']}"] = (p.display_name or f"{p.first_name} {p.last_name}").strip()
            out[f"signer.{step['key']}.title"] = p.job_title or ""
    return out


def clean_flow(flow) -> list:
    """[{key, role, action}] with keys normalized and de-duplicated, in order."""
    out, seen = [], set()
    for step in flow or []:
        if not isinstance(step, dict):
            continue
        key = re.sub(r"[^a-z0-9_]", "", str(step.get("key") or "").strip().lower())[:40]
        if not key or key in seen:
            continue
        seen.add(key)
        # Payroll / Finance / Equipment became Accounting / IT (Neil, Oct 19).
        row = {"key": key, "role": hc.norm_role(str(step.get("role") or "")),
               "action": str(step.get("action") or "sign").strip().lower()}
        if step.get("once"):
            row["once"] = True
        out.append(row)
    return out


def claim_blocks(flow: list, snaps: list) -> list:
    """The signing order with each unclaimed signature spot given to the step
    already set to sign for that role. A step added by hand is keyed "copy", so
    a document's "hr" spot said nobody signs it while HR stood right there
    (Pranshu, 12/23/2026)."""
    spots = {k for s in snaps for k in s.signature_roles}
    out = [dict(s) for s in flow]
    for key in sorted(spots - {s["key"] for s in out}):
        roles = {default_role(key, False), default_role(key, True)}
        step = next((s for s in out if s["action"] == "sign" and s["key"] not in spots and s["role"] in roles), None)
        if step:
            step["key"] = key
    return out


# ── the templates a packet prints ────────────────────────────────────────────

_TOKEN_RE = re.compile(r"\{\{\s*([a-z0-9_]+(?:\.[a-z0-9_]+)*)\s*\}\}")


def content_tokens(content) -> set:
    """Every {{variable}} the content prints - merge-field chips, typed
    {{tokens}}, and signature-block captions - body, header and footer. A
    PDF template prints the variables of its Variable boxes."""
    if pdf_templates.is_pdf(content):
        return pdf_templates.tokens(content)
    found = set()

    def walk(node):
        if isinstance(node, dict):
            t = node.get("type")
            if t == "mergeField":
                token = (node.get("attrs") or {}).get("token") or ""
                if token:
                    found.add(token)
            elif t == "signatureBlock":
                found.update(_TOKEN_RE.findall(str((node.get("attrs") or {}).get("label") or "")))
            text = node.get("text")
            if isinstance(text, str):
                found.update(_TOKEN_RE.findall(text))
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(content if isinstance(content, dict) else {})
    return found


def _always_printed(node):
    """The content without the paragraphs and rows marked Hide When Empty."""
    if isinstance(node, list):
        return [_always_printed(n) for n in node
                if not (isinstance(n, dict) and isinstance(n.get("attrs"), dict) and n["attrs"].get("hideEmpty"))]
    if isinstance(node, dict):
        return {k: _always_printed(v) for k, v in node.items()}
    return node


# Fill-in blanks a template still prints as lines (Neil, 10/22 56:42: "this
# stuff should be stuff you fill in ... that wiring is not yet done"): the
# patterns of the Word import's blank finder (frontend lib/wordBlanks.js).
_GAP_RE = re.compile(r"_{3,}|\[[\s ]*\]")
_LABEL_LINE_RE = re.compile(r"^([^:\x01]{2,40}?):\s*$")
_SECTION_HEAD_RE = re.compile(r"^(COMPANY|CONTRACTOR|EMPLOYEE|CLIENT|EMPLOYER)$")
_LIST_LEAD_RE = re.compile(r"^\s*(?:[([•\-–]|\d+[.)])")
# Filled by hand on the printed copy (a notary page), never by Nexus.
_PAPER_RE = re.compile(r"notar|witness|\bseal\b|stamp|franking|e-stamp|registration number|place of|purchased by|"
                       r"date of issue|state of issue|work e-?mail", re.I)
_TABLE_NODES = ("table", "tableRow", "tableCell", "tableHeader")


def _par_text(node) -> str:
    """A paragraph's text; a {{variable}} chip counts as filled (\\x01)."""
    out = []
    for c in node.get("content") or []:
        t = c.get("type") if isinstance(c, dict) else ""
        out.append((c.get("text") or "") if t == "text" else "\n" if t == "hardBreak" else "\x01")
    return "".join(out)


def fill_in_blanks(content) -> list:
    """The label of every fill-in blank nothing fills: "______" or "[   ]" in
    a sentence, and a "Label:" line with nothing after it (not a list's
    lead-in, not next to a signature block, not inside a table) - body,
    header and footer."""
    found = []

    def walk(nodes, in_table):
        nodes = [n for n in nodes if isinstance(n, dict)]
        for i, n in enumerate(nodes):
            if n.get("type") != "paragraph":
                tbl = in_table or n.get("type") in _TABLE_NODES
                for v in n.values():
                    walk(v if isinstance(v, list) else [v], tbl)
                continue
            text = _par_text(n)
            if _PAPER_RE.search(text) or not re.sub(r"[_\[\]\s .\-]", "", text):
                continue        # a notary line, or a bare line drawn for a pen
            for m in _GAP_RE.finditer(text):
                found.append(" ".join(_GAP_RE.sub(" ", text[:m.start()]).replace("\x01", " ").split()[-4:]) or "Blank")
            prev, nxt = (nodes[i - 1] if i else {}), (nodes[i + 1] if i + 1 < len(nodes) else {})
            # shortcut: an empty table cell beside a label is not looked at; add the wizard's 'cell' rule if HR hits it.
            if in_table or "signatureBlock" in (prev.get("type"), nxt.get("type")):
                continue
            nxt_text = _par_text(nxt) if nxt.get("type") == "paragraph" else ""
            for line in text.split("\n"):
                m = _LABEL_LINE_RE.match(line.strip())
                if (m and not _SECTION_HEAD_RE.match(m.group(1).strip()) and "List" not in str(nxt.get("type"))
                        and not _LIST_LEAD_RE.match(nxt_text)):
                    found.append(m.group(1).strip())

    walk([content] if isinstance(content, dict) else [], False)
    return found


class Snap:
    """One template of a packet, as its published version reads."""

    def __init__(self, tpl: DocTemplate, content: dict, meta: dict, version: int):
        from routers.documents import signature_roles
        self.tpl, self.content, self.meta, self.version = tpl, content, meta or {}, version
        self.field_defs = [fd for fd in (self.meta.get("fieldDefs") or []) if isinstance(fd, dict)]
        self.defs = {fd.get("token"): fd for fd in self.field_defs}
        self.tokens = content_tokens(content)
        # Printed only when they have a value (Hide When Empty): never missing.
        self.optional = self.tokens - content_tokens(_always_printed(content))
        self.signature_roles = signature_roles(content)

    @property
    def name(self) -> str:
        return self.tpl.name

    def as_template(self):
        """What `template.*` variables read: the PUBLISHED version, not the
        version someone is editing now."""
        t = self.tpl
        return SimpleNamespace(name=t.name, version=self.version, department=t.department or "",
                               updated_at=t.published_at or t.updated_at, created_at=t.created_at)


# DocTemplate.status of a PDF HR uploaded for one hire alone (Neil, 12/22/2026):
# it goes with that packet and never shows in the template library.
ONE_OFF = "one_off"


def load_snaps(db: Session, template_ids: list) -> tuple:
    """(snaps, problems) for the templates, in order. A template that is
    missing, not active or never published is a problem, never empty output."""
    from routers.documents import TemplateNotPublished, published_snapshot
    snaps, problems = [], []
    for tid in template_ids or []:
        tpl = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
        if not tpl:
            problems.append("A document in this packet no longer exists in Documents - remove it from the packet.")
            continue
        if tpl.status not in ("active", ONE_OFF):
            problems.append(f'"{tpl.name}" is {tpl.status} in Documents - publish it, or take it out of the packet.')
            continue
        try:
            content, meta, version = published_snapshot(db, tpl)
        except TemplateNotPublished as e:
            problems.append(str(e))
            continue
        snaps.append(Snap(tpl, content, meta, version))
    return snaps, problems


# ── pay ──────────────────────────────────────────────────────────────────────

PAY_NAMES = {"salary", "old_salary", "new_salary", "old_pay", "new_pay", "pay"}
PAY_WORDS = {"salary", "salaries", "wage", "wages", "pay", "rate", "rates", "bonus", "compensation",
             "comp", "ctc", "stipend", "commission", "allowance", "incentive", "equity", "esop",
             "stock", "hourly", "overtime", "remuneration", "earnings",
             # A contractor's pay is a fee (Neil, Oct 14: "what is your monthly
             # contractual fee?") - fail closed on it too.
             "fee", "fees", "payment", "payments", "retainer", "honorarium"}


def is_pay_token(token: str, defs: Optional[dict] = None) -> bool:
    """Fail closed: a built-in pay name, a field marked Pay (Restricted) or of
    type currency, or ANY part of the name that is a pay word - whatever its
    type, with or without a field definition. Over-matching only means a
    value is kept restricted; under-matching would leak a salary."""
    t = (token or "").strip().lower()
    if not t:
        return False
    if t in PAY_NAMES:
        return True
    fd = (defs or {}).get(t) or {}
    if fd.get("pay") or fd.get("type") == "currency":
        return True
    return any(part in PAY_WORDS for part in re.split(r"[._]", t))


def pay_tokens(snaps: list) -> set:
    return {t for s in snaps for t in s.tokens if is_pay_token(t, s.defs)}


def _mode(setting: HrPacketSetting) -> str:
    m = (setting.pay_mode or "").strip()
    if m:
        return m
    return "always" if setting.event in ("offer", "hire", "promotion") else "auto"


def doc_prints_pay(setting: HrPacketSetting, snap: Snap) -> bool:
    """Pay & Benefits only: a document printing pay - or a Sensitive answer
    from the packet's Details Form or the template's own Ask The Person
    variables (a bank account, an ID number)."""
    if _mode(setting) == "always":
        return True
    return (any(is_pay_token(t, snap.defs) for t in snap.tokens)
            or bool((sensitive_keys(setting) | snap_sensitive(snap)) & snap.tokens))


def packet_prints_pay(setting: HrPacketSetting, snaps: list) -> bool:
    return (_mode(setting) == "always" or bool(pay_tokens(snaps))
            or any((sensitive_keys(setting) | snap_sensitive(s)) & s.tokens for s in snaps))


def has_comp_for(db: Session, email: str) -> bool:
    """Pay & Benefits as `email` would have it signed in: the same level (the
    same role cache get_current_user reads) and the same _has_comp, so the
    team-tier rule ("a manager never sees pay") and the owner bypass apply
    exactly as they do to a request. External people never have it."""
    from auth import _role_for
    from routers.hr import _has_comp
    e = (email or "").strip().lower()
    if not e:
        return False
    role, level = _role_for(e, db)
    return _has_comp({"email": e, "level": level, "role": role}, db)


def pay_text(pay: dict) -> str:
    import hr_life_events as hle
    return hle.pay_text(pay or {})


def pay_merge(pay: Optional[dict], pay_values: Optional[dict]) -> dict:
    """The pay variables: what HR typed per pay variable, and {{salary}}
    falling back to the structured pay ("$85,000.00 per year"). Never indexes
    into the pay dict, so structured-only, text-only and none all work."""
    # An empty value is kept: an optional Sensitive answer left blank prints
    # blank (full_merge), never as an unfilled detail.
    out = {k: str(v if v is not None else "").strip() for k, v in (pay_values or {}).items()}
    if not out.get("salary"):
        text = pay_text(pay or {})
        if text:
            out["salary"] = text
    return out


# ── people ───────────────────────────────────────────────────────────────────

def person(db: Session, email: str) -> Optional[NexusEmployee]:
    e = (email or "").strip().lower()
    return db.query(NexusEmployee).filter(NexusEmployee.work_email == e).first() if e else None


def name_of(db: Session, email: str) -> str:
    p = person(db, email)
    if p:
        return (p.display_name or f"{p.first_name} {p.last_name}").strip()
    return (email or "").split("@")[0].replace(".", " ").title()


def resolve_role(db: Session, role: str, ctx: dict) -> str:
    """The email a flow role resolves to for this packet - '' when nobody holds
    it. Every role the checklists also use goes through the checklists' own
    resolver (hr_checklists.resolve_owner), so "HR", "Payroll", "IT" mean the
    same person for a signature and for a checklist step."""
    if role == SUBJECT_ROLE:
        return (ctx.get("subject_email") or "").strip().lower()
    if role == "sender":
        return (ctx.get("sender") or "").strip().lower()
    if role == "signatory":
        ent = ctx.get("entity")
        return ((getattr(ent, "signatory_email", "") if ent else "") or "").strip().lower()
    if role == "manager":
        return (ctx.get("manager_email") or "").strip().lower()
    return (hc.resolve_owner(db, role, None, ctx.get("owners") or {}, ctx.get("entity")) or "").strip().lower()


def role_holders(db: Session, entity: Optional[HrEntity]) -> dict:
    """{role: {email, name}} for the company today - the editor shows it next
    to each step ("HR - today: Charmi Shah")."""
    owners = hc.role_owners(db, entity.id if entity else "")
    ctx = {"entity": entity, "owners": owners}
    out = {}
    for role in FLOW_ROLES:
        if role in (SUBJECT_ROLE, "sender", "manager"):
            continue
        email = resolve_role(db, role, ctx)
        out[role] = {"email": email, "name": name_of(db, email) if email else ""}
    return out


def build_parties(db: Session, setting: HrPacketSetting, ctx: dict) -> tuple:
    """(parties, remap, problems) for the packet's flow. Each party:
    {key, role, action, email, name, title, kind, ordinal, partyRole}.

    Two CONSECUTIVE sign steps that land on the same person collapse into one
    party (their second key's fields are re-pointed with `remap`), so one
    signature covers both blocks. Order is signing_flow's: the person first."""
    problems, rows = [], []
    subject = (ctx.get("subject_email") or "").strip().lower()
    subject_alts = {subject} | {(e or "").strip().lower() for e in ctx.get("subject_emails") or []}
    for step in signing_flow(setting):
        role, action, key = step["role"], step["action"], step["key"]
        label = role_label(role)
        email = resolve_role(db, role, ctx)
        if not email:
            problems.append(_nobody(role, ctx))
            continue
        if role == SUBJECT_ROLE:
            name = ctx.get("subject_name") or email
            kind, title = ctx.get("subject_kind") or "external", ""
        else:
            p = person(db, email)
            if not p or (p.status or "") not in ("active", "onboarding"):
                problems.append(f"{label} is {email}, who is not an active person in Nexus People - "
                                f"set who holds {label} for this company.")
                continue
            if email in subject_alts:
                problems.append(f"{label} is {ctx.get('subject_name') or email} - the person this packet is about "
                                f"cannot also act for the company. Set someone else as {label}.")
                continue
            name = (p.display_name or f"{p.first_name} {p.last_name}").strip()
            kind, title = "internal", p.job_title or ""
        rows.append({"key": key, "role": role, "action": action, "email": email, "name": name,
                     "title": title, "kind": kind, "partyRole": ACTIONS.get(action, "signer"),
                     "once": bool(step.get("once"))})
    parties, remap = [], {}
    for r in rows:
        last = parties[-1] if parties else None
        if (last and r["action"] == "sign" and last["action"] == "sign" and last["email"] == r["email"]
                and not r["once"] and not last["once"]):
            remap[r["key"]] = last["key"]
            continue
        parties.append(r)
    for i, p in enumerate(parties):
        p["ordinal"] = i + 1
    return parties, remap, problems


def _nobody(role: str, ctx: dict) -> str:
    company = getattr(ctx.get("entity"), "name", "") or "this company"
    if role == SUBJECT_ROLE:
        return f"{ctx.get('subject_name') or 'The person'} has no email to send it to."
    if role == "hr":
        return (f"{company} has no HR contact - set a head for its HR department in "
                f"Settings > Companies > Departments, or an HR contact in People > Companies.")
    if role == "manager":
        return "No manager - pick the supervisor (or set their manager in People) first."
    if role == "signatory":
        return f"{company} has no Authorized Signatory person - pick one in People > Companies."
    if role == "sender":
        return "Nobody started this packet."
    return (f"No {role_label(role)} owner for {company} - set a head for its {role_label(role)} "
            f"department in Settings > Companies > Departments.")


def signer_values(parties: list, remap: dict) -> dict:
    """{{signer.<key>}} / {{signer.<key>.title}} - the name (and title) of
    whoever the flow puts in that signer slot, so "Sincerely, {{signer.company}}"
    always prints the person who actually signs."""
    by_key = {p["key"]: p for p in parties}
    out = {}
    for key, target in list(remap.items()) + [(k, k) for k in by_key]:
        p = by_key.get(target)
        if p:
            out[f"signer.{key}"] = p["name"]
            # Blank when People has no job title - prints an empty line rather
            # than holding the packet back.
            out[f"signer.{key}.title"] = p.get("title") or ""
    return out


def pay_exposure(db: Session, parties: list, prints_pay: bool) -> list:
    """Blocking problems: on a packet that prints pay, everyone but the person
    themself sees it - approvers and signers open it, and the sealed PDF is
    mailed to every party at completion - so each must hold Pay & Benefits."""
    if not prints_pay:
        return []
    out = []
    for p in parties:
        if p["role"] == SUBJECT_ROLE:
            continue
        if not has_comp_for(db, p["email"]):
            what = {"copy": "would receive a copy of", "approve": "approves", "sign": "signs"}.get(p["action"], "sees")
            out.append(f"{p['name']} ({role_label(p['role'])}) {what} documents that show pay but has no "
                       f"Pay & Benefits access - give them access or change that step.")
    return out


# ── configuration problems ───────────────────────────────────────────────────

def config_problems(db: Session, setting: HrPacketSetting, snaps: Optional[list] = None,
                    snap_problems: Optional[list] = None) -> list:
    """Why this packet could not be sent, as HR reads it - shown in the editor
    and enforced at save and at send."""
    if snaps is None:
        snaps, snap_problems = load_snaps(db, setting.doc_template_ids or [])
    snaps = signed_snaps(setting, snaps)
    out = []
    if not (setting.name or "").strip():
        out.append("Give the packet a name.")
    if not (setting.doc_template_ids or []):
        out.append("Add at least one document from Documents > Templates.")
    out += list(snap_problems or [])
    flow = clean_flow(setting.flow)
    for step in flow:
        if step["role"] not in FLOW_ROLES:
            out.append(f'"{step["key"]}" has no valid role - pick who signs as it.')
        if step["action"] not in ACTIONS:
            out.append(f'"{step["key"]}" must sign, approve or get a copy.')
    subjects = [s for s in flow if s["role"] == SUBJECT_ROLE]
    if len(subjects) != 1:
        out.append("Exactly one step must be The Person (the one the packet is about).")
    elif subjects[0]["action"] != "sign":
        out.append("The Person must sign the packet.")
    # A promotion letter is countersigned (Pranshu, Oct 23 2026, settling Oct 8
    # vs Oct 22): the manager - or HR - signs after the person.
    if setting.event == "promotion" and not any(s["role"] != SUBJECT_ROLE and s["action"] == "sign" for s in flow):
        out.append("A promotion letter is countersigned - add a signature spot for their manager (or HR) "
                   "to the letter, so someone signs after the person.")
    # Never "move the person": signing_flow puts them first (Neil, Oct 22 2026),
    # so an order saved with the company first still loads and sends.
    flow = signing_flow(setting)
    by_key = {s["key"]: s for s in flow}
    for step in flow:
        if not step.get("once"):
            continue
        if step["action"] != "sign":
            out.append(f'"{step["key"]}" is set to Signs Once, but only a step that signs can be.')
        elif step["role"] not in ONCE_ROLES:
            out.append(f'{role_label(step["role"])} changes from packet to packet, so it cannot Sign Once - '
                       f'only a company role such as HR or Authorized Signatory can.')
    if (setting.verify_role or "hr") not in VERIFY_ROLES:
        out.append("Verified By must be a role such as HR - not The Person or whoever starts it.")
    if (setting.pay_mode or "") not in PAY_MODES:
        out.append("Pay must be By Event, Always or Only Where A Document Prints It.")
    for snap in snaps:
        for key in sorted(snap.signature_roles):
            step = by_key.get(key)
            if step is None:
                role = role_label(default_role(key, "signatory" in snap.tokens))
                out.append(f'"{snap.name}" has a signature block for "{key}", but nobody in the signing order signs '
                           f'it - on Who Signs, click Add Someone, then pick {role} and Signs.')
            elif step["action"] != "sign":
                out.append(f'"{snap.name}" has a signature block for "{key}", but that step '
                           f'{ACTION_LABELS.get(step["action"], "does not sign").lower()} - make it Signs.')
        # The name printed over a signature is the person who signs it: a
        # letter closing "Sincerely, {{signatory}}" must be signed by the
        # authorized signatory, not by HR (s4.3 of the plan).
        if "signatory" in snap.tokens and setting.event != "offer":
            if not any((by_key.get(k) or {}).get("role") == "signatory" for k in snap.signature_roles):
                out.append(f'"{snap.name}" prints the authorized signatory ({{{{signatory}}}}) but nobody signs it as '
                           f'Authorized Signatory - set the company step to Authorized Signatory, or write '
                           f'{{{{signer.company}}}} in the template instead.')
        if (snap.meta.get("requiresLetterhead") and not (setting.entity_id or "")):
            out.append(f'"{snap.name}" prints a fixed letterhead, but this packet is for every company - make a '
                       f'packet per company and pick its letterhead, or use {{{{company}}}} in the template header.')
    blocks = {k for snap in snaps for k in snap.signature_roles}
    # The federal forms bring their own signature boxes (Neil, 11/02/2026):
    # the person signs each one, and HR signs the I-9's Section 2 - so a
    # step those cover is not missing a block. A contractor on the same packet
    # gets no forms: they still need something to sign, and HR gets no empty
    # step (build_envelope).
    import hr_life_events as hle
    fed = federal_forms_of(setting, hle.country_of(db, setting.entity_id or ""))
    if snaps:
        for step in flow:
            if step["action"] != "sign" or step["key"] in blocks:
                continue
            if fed and ((step["role"] == SUBJECT_ROLE and setting.worker_type == "employee")
                        or (step["role"] == "hr" and "i9" in fed)):
                continue
            if step["role"] == SUBJECT_ROLE:
                out.append(f'No document has a signature block for The Person ("{step["key"]}") - add one in Documents.')
            else:
                out.append(f'{role_label(step["role"])} signs as "{step["key"]}", but no document has a signature '
                           f'block for "{step["key"]}" - add one in Documents, or make the step Approves or Gets A Copy.')
    return list(dict.fromkeys(out))


# ── what a document prints ───────────────────────────────────────────────────

_DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
_DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def _clock(hhmm: str) -> str:
    m = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)", (hhmm or "").strip())
    if not m:
        return ""
    h = int(m.group(1))
    return f"{h % 12 or 12}:{m.group(2)} {'PM' if h >= 12 else 'AM'}"


def _local_hours(inputs: dict):
    """The hours as the person being hired reads them (Neil, 12/18/2026: "it
    should be very clear ... you are working from this time to this time,
    local"): (start, end, their zone's name, the zone HR typed them in when it
    is another one, days moved). None for an offer made before zones were kept.
    The clock change is read on the start date."""
    typed, own = inputs.get("work_zone") or "", inputs.get("local_zone") or ""
    if not typed:
        return None
    from datetime import date, datetime
    from zoneinfo import ZoneInfo
    try:
        day = date.fromisoformat(str(inputs.get("start_date") or "")[:10])
    except ValueError:
        day = date.today()
    try:
        src, dst = ZoneInfo(typed), ZoneInfo(own or typed)
        a, b = (datetime.combine(day, datetime.strptime(str(inputs.get(k))[:5], "%H:%M").time(), src)
                for k in ("work_start", "work_end"))
    except Exception:   # noqa: BLE001 - a zone this host lacks: the hours print as typed
        return None
    la, lb = a.astimezone(dst), b.astimezone(dst)
    moved = la.utcoffset() != a.utcoffset()
    clock = lambda t: _clock(t.strftime("%H:%M"))   # noqa: E731
    # PDT in summer, PST in winter, by the start date (Neil, 12/22/2026: "so that it auto updates").
    return (clock(la), clock(lb), la.strftime("%Z"), a.strftime("%Z") if moved else "",
            (la.date() - a.date()).days)


def timings(inputs: dict) -> dict:
    """Timings (one of the Four Options) as letters print them: 12-hour
    hours, a day range, and the two together - or what HR typed."""
    text = (inputs.get("timings_text") or "").strip()[:200]
    start, end = _clock(inputs.get("work_start") or ""), _clock(inputs.get("work_end") or "")
    hours = f"{start} - {end}" if start and end else ""
    local, shift = _local_hours(inputs) if hours else None, 0
    also = ""
    if local:
        also, hours, shift = (f"{hours} {local[3]}" if local[3] else ""), f"{local[0]} - {local[1]} {local[2]}", local[4]
    picked = [d for d in _DAY_KEYS if d in [str(x).lower()[:3] for x in (inputs.get("work_days") or [])]]
    if picked:
        idx = sorted((_DAY_KEYS.index(d) + shift) % 7 for d in picked)
        if len(idx) > 2 and idx == list(range(idx[0], idx[-1] + 1)):
            days = f"{_DAY_NAMES[idx[0]]} - {_DAY_NAMES[idx[-1]]}"
        else:
            days = ", ".join(_DAY_NAMES[i] for i in idx)
    else:
        days = ""
    schedule = text or ", ".join(x for x in (hours, days) if x) + (f" ({also})" if also else "")
    out = {}
    if hours:
        out["work_hours"] = hours
    if days:
        out["work_days"] = days
    if schedule:
        out["work_schedule"] = schedule
    return out


# What takes Additional Documents, and wording for this person alone, while it is
# reviewed - separation since Pranshu, 12/24/2026: "the same UI like ... offer letter and promotion".
TAKES_DOCS = ("offer", "promotion", "separation")


def _added_docs(db: Session, ev, d: dict) -> dict:
    """An offer's Additional Documents for its review: what was added for this
    hire, and what the hiring packet that follows already holds (so the list
    to pick from can say so)."""
    if ev.kind in ("promotion", "separation"):
        # A promotion's (or a separation's) added documents go out WITH the letter: they are among its own documents.
        names = {t.id: t.name for t in db.query(DocTemplate).filter(DocTemplate.id.in_(d.get("extra_docs") or [""])).all()}
        return {"addedDocs": [{"id": t, "name": names.get(t, "A template that is archived or gone"), "reworded": False}
                              for t in d.get("extra_docs") or []], "packetName": "", "packetDocIds": []}
    if ev.kind != "offer":
        return {}
    rows = db.query(DocTemplate).filter(DocTemplate.id.in_(d.get("extra_docs") or [""])).all()
    names, pdfs = {t.id: t.name for t in rows}, {t.id for t in rows if pdf_templates.is_pdf(t.content)}
    packet = (db.query(HrPacketSetting).filter(HrPacketSetting.id == d.get("hire_packet_id")).first()
              if d.get("hire_packet_id") else None)
    own = d.get("own_wording") or {}
    return {"addedDocs": [{"id": t, "name": names.get(t, "A template that is archived or gone"), "reworded": t in own,
                           "isPdf": t in pdfs}
                          for t in d.get("extra_docs") or []],
            "packetName": (packet.name if packet is not None else "") or "",
            "packetDocIds": template_ids_for(packet, {**d, "extra_docs": []}, "hire") if packet is not None else []}


def document_letterhead(db: Session, setting: HrPacketSetting, snap: Snap) -> str:
    """The letterhead a packet document prints: none unless the template
    requires one; then the packet's (picked for its company), else the
    template's, else the default."""
    if not snap.meta.get("requiresLetterhead"):
        return ""
    if setting.letterhead_id:
        return setting.letterhead_id
    if snap.meta.get("letterheadId"):
        return snap.meta["letterheadId"]
    lh = db.query(DocLetterhead).filter(DocLetterhead.is_default == True).first()  # noqa: E712
    return lh.id if lh else ""


def full_merge(db: Session, snap: Snap, *, employee_id: str = "", candidate_id: str = "",
               entity_id: str = "", overrides: dict, pay: Optional[dict] = None) -> dict:
    """What a packet document prints, through the same resolver and print
    pass as Documents' own export: person / company / template -> the
    non-pay values -> pay (merged at render time only)."""
    from routers.documents import display_merge
    from services.merge_fields import resolve_merge_data
    values = dict(overrides or {})
    if pay:
        values.update(pay)
    merge = resolve_merge_data(db, employee_id=employee_id, candidate_id=candidate_id,
                               entity_id=entity_id, overrides=values, template=snap.as_template())
    # A variable's Default Value set in the template (Define Variable) prints
    # when nothing else fills it - the client's name, an office address: set
    # once in the template, never typed per hire. Never for pay.
    for fd in snap.field_defs:
        token, default = fd.get("token") or "", str(fd.get("default") or "").strip()
        if (token and default and not str(merge.get(token) or "").strip()
                and not is_pay_token(token, snap.defs)):
            merge[token] = default
    # A value given as deliberately empty (an optional Details Form answer
    # left blank, a signer with no job title) prints blank - the resolver
    # drops empty values, which would leave it "unfilled".
    for k, v in values.items():
        if v == "" and k not in merge:
            merge[k] = ""
    return display_merge(merge, snap.field_defs)


def unresolved(snap: Snap, merge: dict) -> list:
    return sorted(t for t in snap.tokens - getattr(snap, "optional", set())
                  if t != "today" and not t.startswith("template.") and t not in merge)


class FillBox(str):
    """A blank the new hire fills in the document while signing (Pranshu,
    11/03/2026): prints as a line; the PDF records where it landed
    (doc_export's nxFill) and build_envelope puts their Nexus Sign text box
    there - Required and Private as the packet set them."""
    LINE = "_" * 16

    def __new__(cls, token: str, label: str, required: bool = False, sensitive: bool = False):
        s = super().__new__(cls, cls.LINE)
        s.fill_box = {"token": token, "label": label, "required": bool(required), "sensitive": bool(sensitive)}
        return s


def left_for_them(token: str, defs: Optional[dict] = None) -> bool:
    """A detail HR may send unfilled for the new hire to type while signing
    (Pranshu, 12/07/2026: "reviewed and send"): a built-in or a dotted
    variable - never pay, and never a standard detail the person left empty
    (that still stops the packet, Neil 10/22)."""
    return not is_pay_token(token, defs) and token not in STANDARD_DETAILS and token not in PERSON_KEYS


def signing_blanks(setting, snap: Snap, merge: dict, *, any_left: bool = False) -> dict:
    """{token: FillBox} - what a hiring packet's document still leaves unfilled
    that the new hire may type: never pay, a built-in or a dotted variable
    (those stay problems for HR) - unless HR ticked to send them for the new
    hire to fill (`any_left`; still never pay or a standard detail). Nothing
    on any other packet but an offer (Pranshu, 12/16/2026: "send the document
    but with a warning - so the unfilled details can be filled by candidate")."""
    if setting is None or not _fills_while_signing(setting):
        return {}
    reserved = _reserved_tokens()
    out = {}
    for t in unresolved(snap, merge):
        fd = snap.defs.get(t) or {}
        if not (t in reserved or "." in t or is_pay_token(t, snap.defs)):
            # A field the template itself leaves for signing keeps its own Required
            # setting, tick or no tick (12/09/2026: the packet now opens with
            # `any_left` by itself, and an optional answer must stay optional).
            out[t] = FillBox(t, str(fd.get("label") or t.replace("_", " ").title())[:120],
                             fd.get("required"), fd.get("sensitive"))
        elif any_left and left_for_them(t, snap.defs):
            # Sent on purpose for them to fill: required, so it never comes back blank.
            out[t] = FillBox(t, str(fd.get("label") or re.sub(r"[._]", " ", t).title())[:120], True, fd.get("sensitive"))
    return out


def render(db: Session, snap: Snap, *, title: str, letterhead_id: str, merge: dict,
           employee_id: str = "", entity_id: str = "", anchors: Optional[list] = None) -> bytes:
    """The PDF of a packet document. A transient Document is used for the
    render and never added to the session - previews write nothing."""
    from routers.documents import render_document
    row = Document(id="preview", title=title, content=snap.content, letterhead_id=letterhead_id or "",
                   employee_id=employee_id or "", entity_id=entity_id or "", merge_overrides={})
    return render_document(db, row, merge, anchors=anchors)


def values_hash(values: dict) -> str:
    return hashlib.sha256(json.dumps(values or {}, sort_keys=True, default=str).encode()).hexdigest()


# ── serialization for the packet screens ────────────────────────────────────

def ser_flow(db: Session, setting: HrPacketSetting) -> list:
    return [{**s, "roleLabel": role_label(s["role"]),
             "actionLabel": "Signs Once (Saved)" if s.get("once") else ACTION_LABELS.get(s["action"], s["action"])}
            for s in signing_flow(setting)]


def ser_documents(db: Session, setting: HrPacketSetting) -> list:
    out = []
    for tid in setting.doc_template_ids or []:
        tpl = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
        if not tpl:
            out.append({"id": tid, "name": "A template that no longer exists", "missing": True})
            continue
        from routers.documents import signature_roles
        out.append({"id": tpl.id, "name": tpl.name, "status": tpl.status,
                    "publishedVersion": tpl.published_version or 0,
                    "hasUnpublishedChanges": bool(tpl.published_version) and (
                        (tpl.version or 0) > tpl.published_version),
                    "signs": sorted(signature_roles(tpl.content))})
    return out


# ── planning: everything a packet would do, without doing it ────────────────

def offer_words(d: dict) -> dict:
    """The words one offer letter changes by how the person is hired (Neil,
    12/24/2026): a contractor is never called an employee, nor their Fee pay."""
    con = d.get("worker_type") == "contractor"
    kind = d.get("employment_type") or "full_time"
    term = {"intern": "Intern"}.get(kind) or f"{kind.replace('_', '-').title()} Employee"
    return {"offer_title": "Contractor Offer" if con else "Offer of Employment",
            "hired_as": "Independent Contractor" if con else term,
            "amount_label": "Fee" if con else "Base Pay",
            "terms_word": "engagement" if con else "employment",
            "signature_label": "Contractor Signature" if con else "Employee Signature",
            "job_description_line": ("The full Job Description for this role follows this letter."
                                     if offer_has_jd(d) else "")}


def event_values(db: Session, kind: str, d: dict) -> dict:
    """The non-pay variables an event fills, from what HR picked. Dates stay
    ISO here - the print pass formats them (MM/DD/YYYY)."""
    out = {}
    if kind in CANDIDATE_KINDS:
        out.update({"job_title": d.get("job_title", ""), "department": d.get("department", ""),
                    "role_description": d.get("role_description", ""),
                    "start_date": d.get("start_date", ""), "offer_expires": d.get("offer_expires", ""),
                    "employment_type": (d.get("employment_type") or "full_time").replace("_", "-").title(),
                    # What HR answered on the offer (Oct 14).
                    "worker_type": {"employee": "Employee", "contractor": "Independent Contractor"}.get(
                        d.get("worker_type") or "", ""),
                    "work_location": d.get("work_location", ""), "work_country": _country_name(d.get("country", ""))})
        if d.get("manager_email"):
            out["manager"] = out["supervisor"] = name_of(db, d["manager_email"])
        if kind == "offer" and d.get("offer_from_email"):
            # Offer Comes From (Neil, Oct 22): the name the letter closes with.
            p = person(db, d["offer_from_email"])
            title = ((p.job_title or p.designation) if p else "") or ""
            out["signatory"] = ", ".join(x for x in (name_of(db, d["offer_from_email"]), title.strip()) if x)
        if d.get("employee_code"):
            out["employee_code"] = d["employee_code"]
        if kind == "offer":
            out.update(offer_words(d))
    elif kind == "promotion":
        import hr_life_events as hle
        out.update({"change_type": hle.CHANGE_TYPES.get(d.get("change_type"), "Promotion").lower(),
                    "old_title": d.get("old_title", ""), "new_title": d.get("job_title", ""),
                    "job_title": d.get("job_title", ""), "old_role": d.get("old_role_name") or d.get("old_title", ""),
                    "new_role": d.get("role_name", ""), "department": d.get("department", ""),
                    "effective_date": d.get("effective_date", ""),
                    "responsibilities": d.get("responsibilities", ""),
                    "change_line": hle.change_line(d),       # one letter for every kind of change (12/15/2026)
                    # A role's Job Description template may print its duties.
                    "role_description": d.get("role_description", "")})
        if d.get("manager_email"):
            out["manager"] = name_of(db, d["manager_email"])
    elif kind == "separation":
        import hr_life_events as hle
        out.update({"last_day": d.get("last_day", ""),
                    "separation_type": hle.SEPARATION_TYPES.get(d.get("exit_type"), ""),
                    "job_title": d.get("job_title", ""), "department": d.get("department", "")})
    out.update(timings(d))
    return {k: str(v) for k, v in out.items() if str(v or "").strip()}


_COUNTRY_NAMES = {"US": "United States", "IN": "India", "CA": "Canada", "GB": "United Kingdom", "AE": "United Arab Emirates",
                  "PH": "Philippines", "MX": "Mexico", "AU": "Australia"}


def _country_name(code: str) -> str:
    code = (code or "").strip().upper()
    return _COUNTRY_NAMES.get(code, code)


MAX_OWN_WORDING = 400_000      # characters of JSON - a job description, not a book


def own_wording_templates(ev) -> set:
    """The documents of an offer whose wording may be changed for this
    candidate alone: the letter and its job description, each a Documents
    template (Neil, 12/09/2026: "you should have an option to edit that
    specific job description at the time of sending out"; the letter too,
    Pranshu 12/16/2026). An uploaded file is a PDF and has no template; a
    packet after the offer is never reworded."""
    if ev.kind not in TAKES_DOCS:      # a promotion letter too (Neil, 12/18/2026: "you now drive company truck 1")
        return set()
    return {str(e["templateId"]) for e in ev.documents or [] if e.get("templateId")}


def with_own_wording(snaps: list, own: Optional[dict]) -> list:
    """Snaps with this person's own wording in place of the template's. The
    template in Documents is never touched; the wording lives on the event."""
    own = own or {}
    return [Snap(x.tpl, own[x.tpl.id], x.meta, x.version) if isinstance(own.get(x.tpl.id), dict) else x
            for x in snaps]


def plan(db: Session, setting: HrPacketSetting, *, ctx: dict, overrides: dict, pay: Optional[dict],
         can_see_pay: bool, employee_id: str = "", candidate_id: str = "", entity_id: str = "",
         extra_template_ids: Optional[list] = None, own_wording: Optional[dict] = None) -> dict:
    """The packet as it would go out: its documents (with what is still
    unfilled in each), the signing order with real names, the verifier, and
    every problem. Writes nothing."""
    ids = _whole_packet(setting, extra_template_ids)
    snaps, snap_problems = load_snaps(db, ids)
    snaps = with_own_wording(snaps, own_wording)
    snaps = with_sources(setting, signed_snaps(setting, snaps))
    problems = config_problems(db, setting, snaps, snap_problems)
    parties, remap, party_problems = build_parties(db, setting, ctx)
    problems += party_problems
    sign_once = once_status(setting, parties, ctx)     # a missing one never blocks: that signer signs in their turn
    prints = packet_prints_pay(setting, snaps)
    vrole = ctx.get("verifier_role") or setting.verify_role or "hr"
    vemail = resolve_role(db, vrole, ctx)
    if not vemail:
        problems.append(f"Nobody holds {role_label(vrole)} to verify this packet - {_nobody(vrole, ctx)}")
    elif prints and not has_comp_for(db, vemail):
        problems.append(f"{name_of(db, vemail)} verifies this packet ({role_label(vrole)}) but cannot see pay - "
                        f"give them Pay & Benefits access or change Verified By.")
    problems += pay_exposure(db, parties, prints)
    values = {**(overrides or {}), **unsigned_names(db, setting, ctx), **signer_values(parties, remap)}
    pay_values = pay_merge(pay, ctx.get("pay_values")) if can_see_pay else {}
    docs = []
    for snap in snaps:
        merge = full_merge(db, snap, employee_id=employee_id, candidate_id=candidate_id, entity_id=entity_id,
                           overrides=values, pay=pay_values)
        blanks = signing_blanks(setting, snap, merge)
        merge.update(blanks)
        if not can_see_pay:
            # A preview for someone without pay access prints [Pay] - the
            # real figure is only ever rendered for Pay & Benefits holders.
            hidden = sensitive_keys(setting) | snap_sensitive(snap)
            for t in snap.tokens:
                if is_pay_token(t, snap.defs) and t not in merge:
                    merge[t] = "[Pay]"
                elif t in hidden and t not in merge:
                    merge[t] = "[Restricted]"
        docs.append({"templateId": snap.tpl.id, "name": snap.name, "version": snap.version,
                     "printsPay": doc_prints_pay(setting, snap), "signs": sorted(snap.signature_roles),
                     "unresolved": unresolved(snap, merge),
                     "atSigning": [b.fill_box["label"] for b in blanks.values()]})
    return {"snaps": snaps, "problems": list(dict.fromkeys(problems)), "parties": parties, "remap": remap,
            "values": values, "printsPay": prints, "documents": docs,
            "verifier": {"role": vrole, "roleLabel": role_label(vrole), "email": vemail,
                         "name": name_of(db, vemail) if vemail else ""},
            "signOnce": sign_once,
            "recipients": [{"order": p["ordinal"], "key": p["key"], "role": p["role"], "roleLabel": role_label(p["role"]),
                            "action": p["action"],
                            "actionLabel": "Signs Once (Saved)" if p.get("once") else ACTION_LABELS.get(p["action"], p["action"]),
                            "name": p["name"], "email": p["email"], "isSubject": p["role"] == SUBJECT_ROLE,
                            "once": bool(p.get("once")), "savedAt": (p.get("saved") or {}).get("adoptedAt", "")}
                           for p in parties]}


# ── an event: generate, review, verify, send ────────────────────────────────
# The documents are generated the moment the details are in ("then it
# generates that hiring paperwork instantly"), checked by the verifier, and
# sent as ONE Nexus Sign envelope only by the verifier. Before send nothing
# is frozen: a template published meanwhile regenerates the unsent documents.
# From send on the PDFs in Nexus Sign are the record and never change.

OPEN_STATUSES = ("intake", "review")
PERSON_KEYS = ("first_name", "last_name", "preferred_name", "phone", "address", "permanent_address",
               "emergency_name", "emergency_relationship", "emergency_phone")


def event_setting(db: Session, ev) -> Optional[HrPacketSetting]:
    return db.query(HrPacketSetting).filter(HrPacketSetting.id == ev.setting_id).first() if ev.setting_id else None


def person_values(ev) -> dict:
    """The person's details as typed on the details form (HR) or the intake
    (the candidate) - the legal name prints, whatever the card said."""
    i = ev.intake or {}
    out = {k: str(i[k]).strip() for k in PERSON_KEYS if str(i.get(k) or "").strip()}
    if out.get("first_name") or out.get("last_name"):
        out["full_name"] = f"{out.get('first_name', '')} {out.get('last_name', '')}".strip()
    # Date of Birth and Gender are asked once, on the form: a document prints
    # them whatever it calls them - and so are the parts of the address.
    import hr_life_events as hle
    for part in hire_details.ADDRESS_PARTS:
        if i.get(part):
            out.update({k: str(i[part]) for k in hire_details._PART_NAMES[part]})
    for field, v in (("dob", hle.us_date(i.get("dob") or "")), ("gender", i.get("gender") or "")):
        if v:
            out.update({k: v for k in hle._PROFILE_KEYS[field]})
    return out


def event_ctx(db: Session, ev, setting: HrPacketSetting, sender: str) -> dict:
    """Who each role is for THIS event, right now - read live, so a change of
    HR contact or HR department head moves an unsent packet with it."""
    from models import HrCandidate
    entity = db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None
    d = ev.inputs or {}
    if ev.kind in CANDIDATE_KINDS:
        import hr_life_events as hle
        cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first()
        ctx = hle.hire_ctx(db, cand, d, entity, sender) if cand else {"entity": entity, "owners": {}}
        full = person_values(ev).get("full_name")
        if full:
            ctx["subject_name"] = full
    else:
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first()
        ctx = {"entity": entity, "owners": hc.role_owners(db, ev.entity_id or ""), "sender": (sender or "").lower(),
               "subject_email": (ev.subject_email or "").lower(),
               "subject_emails": [emp.work_email, emp.personal_email] if emp else [],
               "subject_name": ev.subject_name,
               "subject_kind": d.get("send_kind") or ("internal" if ev.kind == "promotion" else "external"),
               "manager_email": ((emp.manager_email if emp else "") or "").lower()}
    ctx["verifier_role"] = d.get("verifier_role") or ""
    # Sensitive Details Form answers ride with pay: merged in at render, only
    # ever for Pay & Benefits, never written onto a document row.
    ctx["pay_values"] = {**promotion_pay_words(ev), **dict(ev.pay_values or {}),
                         **answer_values(event_form(db, ev, setting), event_answers(ev))[1]}
    return ctx


def promotion_pay_words(ev) -> dict:
    """A change letter's pay sentences - "Your pay changes from $20.00 per hour
    to $22.00 per hour." (Neil, 12/15/2026) - with {{previous_salary}} and
    {{pay_increase}}. Pay: merged only where pay may print (the generate pass
    and event_pay), never onto a document row."""
    if ev.kind != "promotion":
        return {}
    import hr_life_events as hle
    d = ev.inputs or {}
    return hle._pay_words(d.get("old_pay") or {}, ev.pay or None, d.get("salary_text", ""))


def event_answers(ev) -> dict:
    return dict((ev.intake or {}).get("answers") or {})


def event_overrides(db: Session, ev) -> dict:
    """The non-pay values a packet's documents print for this event."""
    extra = {k: str(v) for k, v in ((ev.inputs or {}).get("extra") or {}).items() if str(v or "").strip()}
    setting = event_setting(db, ev)
    plain = answer_values(event_form(db, ev, setting), event_answers(ev))[0] if setting is not None else {}
    return {**fixed_values(setting), **event_values(db, ev.kind, ev.inputs or {}), **person_values(ev), **plain, **extra}


def event_pay(db: Session, ev, setting: Optional[HrPacketSetting] = None) -> dict:
    """What a render merges in at print time for Pay & Benefits holders: the
    pay, and the Sensitive answers of the packet's Details Form."""
    setting = setting if setting is not None else event_setting(db, ev)
    restricted = answer_values(event_form(db, ev, setting), event_answers(ev))[1] if setting is not None else {}
    return {**promotion_pay_words(ev), **pay_merge(ev.pay or {}, {**dict(ev.pay_values or {}), **restricted})}


def event_plan(db: Session, ev, setting: HrPacketSetting, *, sender: str, can_see_pay: bool) -> dict:
    form = event_form(db, ev, setting)
    p = plan(db, setting, ctx=event_ctx(db, ev, setting, sender), overrides=event_overrides(db, ev),
             pay=ev.pay or {}, can_see_pay=can_see_pay, employee_id=ev.employee_id or "",
             candidate_id=ev.candidate_id or "", entity_id=ev.entity_id or "",
             extra_template_ids=event_template_ids(ev, setting),
             own_wording=(ev.inputs or {}).get("own_wording"))
    # A changed Sensitive answer must still regenerate (and re-version) the
    # documents the verifier is looking at - its hash, never its value.
    p["restrictedHash"] = values_hash(answer_values(form, event_answers(ev))[1])
    p["form"] = form
    extra = []
    missing = missing_answers(form, event_answers(ev)) if ev.kind in ("hire", "offer") else []
    if missing:
        extra.append("Still needed on the Details Form: " + ", ".join(missing) + ".")
    # A company signature not saved yet (Signs Once) never holds a packet back
    # (Neil, 12/18/2026: "we don't need HR to sign it ... nobody should have to
    # do anything"): the person signs first either way, and that signer signs
    # this packet when their turn comes. It is said on the review (signOnce),
    # never listed as a problem.
    p["problems"] = list(dict.fromkeys(p["problems"] + extra))
    return p


def _non_pay(values: dict, snaps: list) -> dict:
    """Never store pay on a document row - drop anything any template treats
    as pay, under whatever name."""
    defs = {}
    for s in snaps:
        defs.update(s.defs)
    return {k: v for k, v in (values or {}).items() if not is_pay_token(k, defs)}


def outdated(db: Session, ev, p: dict) -> dict:
    """{documentId: True} for each generated document that no longer matches
    what the packet would generate now (a template PUBLISHED since, a changed
    value, a changed signer). A pure read - nothing is written."""
    want = {s.tpl.id: s for s in p["snaps"]}
    h = values_hash({**_non_pay(p["values"], p["snaps"]), "__restricted": p.get("restrictedHash", "")})
    out = {}
    for e in ev.documents or []:
        snap = want.get(e.get("templateId"))
        out[e["documentId"]] = (snap is None or e.get("templateVersion") != snap.version
                                or e.get("valuesHash") != h)
    if set(want) - {e.get("templateId") for e in ev.documents or []}:
        out["__new__"] = True
    return out


def sync_documents(db: Session, ev, setting: HrPacketSetting, p: dict, by: str) -> bool:
    """Create or regenerate the event's Document rows to match `p`, and archive
    the ones whose template left the packet. Idempotent: run twice in a row,
    the second run changes nothing. Returns whether anything changed. The
    caller holds the event row lock and commits."""
    import uuid
    from datetime import datetime, timezone
    from models import DocumentVersion
    now = datetime.now(timezone.utc).isoformat()
    values = _non_pay(p["values"], p["snaps"])
    h = values_hash({**values, "__restricted": p.get("restrictedHash", "")})
    existing = {e.get("templateId"): e for e in ev.documents or []}
    changed, out = False, []
    for snap in p["snaps"]:
        lh = document_letterhead(db, setting, snap)
        e = existing.get(snap.tpl.id)
        row = db.query(Document).filter(Document.id == e["documentId"]).first() if e else None
        title = f"{snap.name} - {ev.subject_name}".strip(" -")
        if row is None:
            row = Document(id=str(uuid.uuid4()), title=title, folder_id="", template_id=snap.tpl.id,
                           template_version=snap.version, content=snap.content, letterhead_id=lh,
                           status="final", employee_id=ev.employee_id or "", candidate_id=ev.candidate_id or "",
                           entity_id=ev.entity_id or "", merge_overrides=values, owner_email=(by or "").lower(),
                           tags=[], current_version=1, source="hr-packet", life_event_id=ev.id,
                           created_by=by, created_at=now, updated_by=by, updated_at=now)
            db.add(row)
            db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=1, content=snap.content,
                                   edited_by=by, edited_at=now, note=f"Generated (template v{snap.version})"))
            changed = True
        elif (row.template_version != snap.version or (e or {}).get("valuesHash") != h
              or (row.letterhead_id or "") != lh or row.status == "archived" or row.content != snap.content):
            row.content, row.template_version, row.merge_overrides = snap.content, snap.version, values
            row.letterhead_id, row.title, row.status = lh, title, "final"
            row.current_version = (row.current_version or 1) + 1
            row.updated_by, row.updated_at = by, now
            db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=row.current_version,
                                   content=snap.content, edited_by=by, edited_at=now,
                                   note=f"Regenerated (template v{snap.version})"))
            changed = True
        out.append({"documentId": row.id, "templateId": snap.tpl.id, "templateVersion": snap.version,
                    "valuesHash": h, "title": title, "version": row.current_version or 1})
    keep = {o["templateId"] for o in out}
    for tid, e in existing.items():
        if tid not in keep:
            row = db.query(Document).filter(Document.id == e["documentId"]).first()
            if row is not None and row.status != "archived":
                row.status, row.archived_at = "archived", now
                changed = True
    if changed or [o["documentId"] for o in out] != [e.get("documentId") for e in ev.documents or []]:
        ev.documents = out            # reassigned, never mutated in place (JSON column)
        changed = True
    return changed


def row_snap(db: Session, row: Document) -> Snap:
    """A generated document as a Snap: its own frozen content, with the field
    definitions its template published (date formats, reserved placeholders)."""
    tpl = db.query(DocTemplate).filter(DocTemplate.id == row.template_id).first()
    meta = (tpl.published_meta or {}) if tpl is not None and tpl.published_version == row.template_version else {}
    stub = tpl or DocTemplate(id=row.template_id, name=row.title, department="", version=row.template_version)
    return Snap(stub, row.content or {}, meta, row.template_version or 0)


def render_row(db: Session, row: Document, pay: dict, anchors: Optional[list] = None,
               setting: Optional[HrPacketSetting] = None, blanks: Optional[dict] = None,
               any_left: bool = False) -> tuple:
    """(pdf, unresolved) for a generated document, pay merged in at render. With
    the packet's `setting`, a hiring packet's leftover fields print as blanks
    the new hire fills while signing (collected into `blanks`)."""
    from routers.documents import render_document
    snap, merge = row_merge(db, row, pay, setting=setting, blanks=blanks, any_left=any_left)
    return render_document(db, row, merge, anchors=anchors), unresolved(snap, merge)


def row_merge(db: Session, row: Document, pay: dict, setting: Optional[HrPacketSetting] = None,
              blanks: Optional[dict] = None, any_left: bool = False) -> tuple:
    """(snap, merge) - what a generated document prints, its leftover fields
    standing as the blanks the new hire fills (render_row's own rule)."""
    snap = row_snap(db, row)
    merge = full_merge(db, snap, employee_id=row.employee_id or "", candidate_id=row.candidate_id or "",
                       entity_id=row.entity_id or "", overrides=row.merge_overrides or {}, pay=pay)
    if setting is not None:
        found = signing_blanks(setting, with_sources(setting, [snap])[0], merge, any_left=any_left)
        merge.update(found)
        if blanks is not None:
            blanks.update(found)
    return snap, merge


def status_at_send(parties: list, subject_email: str) -> str:
    """awaiting_sender while anyone acts before the person; sent only when the
    person is invited at once. Never derived from who clicked Send. Since
    Oct 22 2026 the person is always first (signing_flow), so a new packet is
    'sent'; awaiting_sender is left only on envelopes sent before that."""
    want = (subject_email or "").strip().lower()
    subj = next((p for p in parties if (p["email"] or "").lower() == want), None)
    if subj is None:
        return "awaiting_sender"       # fail safe - on_progress moves it on when the person's turn comes
    ahead = [p for p in parties if p["ordinal"] < subj["ordinal"] and p["partyRole"] != "cc" and not p.get("saved")]
    return "awaiting_sender" if ahead else "sent"


def review_out(db: Session, ev, user: dict, *, can_see_pay: bool) -> dict:
    """The review screen: what was entered, every generated document (and
    whether it is out of date), the signing order with names, who verifies,
    and every problem. A pure read."""
    import hr_life_events as hle
    setting = event_setting(db, ev)
    if setting is None:
        return {"event": hle.ser_event(db, ev, show_pay=can_see_pay),
                "problems": ["This packet's settings were deleted - void it and start again."],
                "documents": [], "recipients": [], "canVerify": False, "verifier": {}}
    p = event_plan(db, ev, setting, sender=ev.created_by or user["email"], can_see_pay=True)
    stale = outdated(db, ev, p)
    unresolved_by_tpl = {d["templateId"]: d["unresolved"] for d in p["documents"]}
    signing_by_tpl = {d["templateId"]: d.get("atSigning", []) for d in p["documents"]}
    prints_by_tpl = {d["templateId"]: d["printsPay"] for d in p["documents"]}
    docs = []
    own_tpls, own = own_wording_templates(ev), (ev.inputs or {}).get("own_wording") or {}
    for e in ev.documents or []:
        tpl = db.query(DocTemplate).filter(DocTemplate.id == e.get("templateId")).first()
        prints = prints_by_tpl.get(e.get("templateId"), True)
        docs.append({"documentId": e["documentId"], "title": e.get("title", ""), "templateId": e.get("templateId"),
                     # An offer's documents may be reworded for this candidate alone, until it is sent.
                     # (Never a PDF template: its page is a file, not wording.)
                     "canReword": (e.get("templateId") in own_tpls and ev.status == "review"
                                   and not (tpl is not None and pdf_templates.is_pdf(tpl.content))),
                     "reworded": e.get("templateId") in own,
                     "templateName": tpl.name if tpl else "", "templateVersion": e.get("templateVersion"),
                     "version": e.get("version", 1), "publishedAt": (tpl.published_at if tpl else "") or "",
                     "publishedBy": (tpl.published_by if tpl else "") or "",
                     "outdated": bool(stale.get(e["documentId"])),
                     "printsPay": prints, "canOpen": can_see_pay or not prints,
                     "unresolved": unresolved_by_tpl.get(e.get("templateId"), []),
                     # Filled by the new hire while signing (Nov 3 2026), not a problem.
                     "atSigning": signing_by_tpl.get(e.get("templateId"), [])})
    problems = list(p["problems"])
    if ev.kind in CANDIDATE_KINDS:
        problems += _hire_problems(db, ev)
    if setting.verify_distinct and (user["email"] or "").lower() == (ev.created_by or "").lower():
        problems.append("This packet must be verified by someone other than who started it.")
    if not can_see_pay and p["printsPay"]:
        problems.append("These documents show pay - only someone with Pay & Benefits access can verify and send them.")
    # What the person left empty that a document prints (Neil, 10/22 56:42),
    # named before Verify And Send: a standard detail stops the packet, an
    # optional answer prints blank.
    from services.merge_fields import BUILTIN_VARIABLES
    labels = {t: lbl.title() for t, lbl, _ in BUILTIN_VARIABLES}
    labels.update({f["key"]: f["label"] for f in form_fields(p["form"])})
    first = (ev.subject_name or "").split(" ")[0] or "The person"

    def them(n):
        return "it" if n == 1 else "them"
    hire = _fills_while_signing(setting)
    defs_by_tpl = {s.tpl.id: s.defs for s in p["snaps"]}
    left_over = []
    for d in docs:
        left = [t for t in d["unresolved"] if t in PERSON_KEYS]
        if left:
            problems.append(f'{first} left {", ".join(labels.get(t, t) for t in left)} empty, and "{d["title"]}" '
                            f'prints {them(len(left))} - click Edit to fill {them(len(left))} in.')
        rest = [t for t in d["unresolved"] if t not in left]
        # Not a problem but a choice: HR may tick to send these for the new
        # hire to fill while signing (12/07/2026). Pay never.
        theirs = [t for t in rest if hire and left_for_them(t, defs_by_tpl.get(d["templateId"]))]
        if theirs:
            left_over.append({"title": d["title"], "details": [labels.get(t, re.sub(r"[._]", " ", t)) for t in theirs]})
        rest = [t for t in rest if t not in theirs]
        if rest:
            problems.append(f'"{d["title"]}" still has unfilled details: '
                            + ", ".join(t.replace("_", " ") for t in rest) + ".")
    empty = {k for part in answer_values(p["form"], event_answers(ev)) for k, v in part.items() if v == ""}
    # A field with a Default Value prints that default, not a blank.
    blank = [f"{labels.get(t, t)} ({s.name})" for s in p["snaps"] for t in sorted(s.tokens & empty)
             if not str((s.defs.get(t) or {}).get("default") or "").strip()]
    warnings = ([f"Prints blank: {', '.join(blank)} - {first} left {them(len(blank))} empty. "
                 f"Click Edit to fill {them(len(blank))} in, or send as is."] if blank else [])
    if can_see_pay and ev.kind in hle.CANDIDATE_KINDS and hle.letter_pay_differs(ev):
        warnings.append(f"The letter says {ev.pay_values['salary']}, but the pay entered is {hle.pay_text(ev.pay)}. "
                        f"Click Edit to make them match - as it is, their pay will not be recorded in People.")
    me = (user["email"] or "").lower()
    sends = may_send(ev, setting, p["verifier"]["email"], me)
    can_verify = ev.status == "review" and sends and not problems and not any(stale.values())
    d = ev.inputs or {}
    jd = db.query(DocTemplate).filter(DocTemplate.id == d.get("jd_template_id")).first() if d.get("jd_template_id") else None
    offer = {"roleId": d.get("role_id", ""), "jobTitle": d.get("job_title", ""), "department": d.get("department", ""),
             "startDate": d.get("start_date", ""), "offerExpires": d.get("offer_expires", ""),
             "employmentType": d.get("employment_type", ""), "managerEmail": d.get("manager_email", ""),
             "managerName": name_of(db, d["manager_email"]) if d.get("manager_email") else "",
             "backupManagerName": name_of(db, d["backup_manager_email"]) if d.get("backup_manager_email") else "",
             "workLocation": d.get("work_location", ""),
             **_added_docs(db, ev, d),
             "workStart": d.get("work_start", ""), "workEnd": d.get("work_end", ""),
             "workDays": list(d.get("work_days") or []), "timingsText": d.get("timings_text", ""),
             "schedule": timings(d).get("work_schedule", ""), "jdTemplateId": d.get("jd_template_id", ""),
             "jdName": jd.name if jd else ("Typed on the role" if d.get("jd_in_offer") and d.get("role_description")
                                           and offer_has_jd(d) and not d.get("role_jd_file") else ""),
             # The role's job description file, when it goes out after the offer letter (Neil, 11/03/2026).
             "jdFile": ((d.get("role_jd_file") or {}).get("name") or "") if d.get("jd_in_offer") else "",
             "jdInOffer": bool(d.get("jd_in_offer")), "effectiveDate": d.get("effective_date", ""),
             "lastDay": d.get("last_day", ""), "employeeCode": d.get("employee_code", "")}
    entity = db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None
    out = {"event": hle.ser_event(db, ev, show_pay=can_see_pay), "packetName": setting.name or "",
           "packetId": setting.id, "entityId": ev.entity_id or "", "companyName": entity.name if entity else "",
           "offer": offer, "documents": docs, "recipients": p["recipients"], "verifier": p["verifier"],
           "printsPay": p["printsPay"], "problems": list(dict.fromkeys(problems)), "warnings": warnings,
           "outdated": any(stale.values()), "canVerify": can_verify,
           # Unfilled details HR may send for the new hire to fill (the tick under Confirm and send).
           "leftForThem": left_over,
           # May this reader check and send it: the verifier, or an offer's own maker (may_send).
           "isVerifier": sends,
           # ...and as whom, when it is not as the verifier: the screen says "Checked and sent by <them>".
           "sendsAs": ({"name": name_of(db, me) or me, "roleLabel": "made this offer"}
                       if sends and p["verifier"]["email"] != me else None),
           # A manager here through Hiring never reads the birthday or the gender.
           "details": {k: v for k, v in (ev.intake or {}).items()
                       if k != "answers" and not (user.get("hiring_reach") and k in ("dob", "gender"))},
           # The packet's Details Form with what was entered (Sensitive ones
           # only for Pay & Benefits), and the Signs Once steps (Oct 14).
           "answers": [{**a, "value": "", "locked": True}
                       if user.get("hiring_reach") and (hle._asks(a, "dob") or hle._asks(a, "gender")) else a
                       for a in ser_answers(p["form"], event_answers(ev), can_see_pay)],
           "signOnce": [{**s, "isMe": s["email"] == me} for s in p.get("signOnce") or []],
           "extra": dict((ev.inputs or {}).get("extra") or {}),
           "seen": {e["documentId"]: e.get("version", 1) for e in ev.documents or []}}
    if can_see_pay:
        out["pay"] = ev.pay or {}
        out["payValues"] = dict(ev.pay_values or {})
        out["payText"] = pay_merge(ev.pay or {}, ev.pay_values).get("salary", "")
    return out


def _hire_problems(db: Session, ev) -> list:
    """An offer's or a hire's own checks at review and send: the candidate
    still at Offer (or, for the packet that follows a signed offer, still
    hired), the offer still open, and the letter or packet still the one
    their role gets."""
    import hr_life_events as hle
    from models import HrCandidate
    out = []
    d = ev.inputs or {}
    cand = db.query(HrCandidate).filter(HrCandidate.id == ev.candidate_id).first()
    if cand is None:
        return ["The candidate was deleted - void this packet."]
    if d.get("after_offer"):
        if cand.stage == "rejected":
            out.append(f"{ev.subject_name} is Rejected - void this packet.")
        return out
    if cand.stage != "offer":
        out.append(f"{ev.subject_name} is no longer at Offer - move them back to Offer or void this "
                   f"{EVENT_NOUN.get(ev.kind, 'packet')}.")
    exp = d.get("offer_expires") or ""
    if exp and exp < hle._today():
        out.append("The offer expiry date has passed - change Offer Expires before sending.")
    if not d.get("packet_id"):
        wt = d.get("worker_type") or hle.worker_type_of(d.get("employment_type", ""))
        want = hle.resolve_setting(db, ev.entity_id or "", ev.kind, wt, d.get("role_id", ""), d.get("country", ""),
                                   region=d.get("region", ""))
        if want is not None and want.id != ev.setting_id:
            out.append(f'This hire now gets the "{want.name or "other"}" {EVENT_NOUN.get(ev.kind, "packet")} - void this '
                       f'one and start again.')
    return out


def may_send(ev, setting: HrPacketSetting, verifier_email: str, email: str) -> bool:
    """Who may check and send a packet: its verifier (the person the packet's
    Verified By role resolves to) - and, for an OFFER LETTER, the person who
    made the offer (Neil, 12/09/2026: "the person creating it should be the
    one checking it ... the manager sends out the offer letter"; Pranshu:
    "it should not be only HR who can send the offer letter"). Not when the
    packet asks for someone other than who started it. Pay is a separate
    rule: a letter that prints pay still needs Pay & Benefits access."""
    me = (email or "").strip().lower()
    if not me:
        return False
    if me == (verifier_email or "").strip().lower():
        return True
    return ev.kind == "offer" and me == (ev.created_by or "").strip().lower() and not setting.verify_distinct


def verify_and_send(db: Session, ev, user: dict, *, seen: dict, excluded_ack: bool,
                    can_see_pay: bool, ip: str = "", user_agent: str = "", in_person: bool = False,
                    any_left: bool = False) -> None:
    """The verifier - the person the packet's verify role resolves to today -
    or, for an offer letter, whoever made the offer (may_send) releases it,
    after checking every document. The caller holds the event row lock; this
    commits (Nexus Sign commits the envelope)."""
    import hr_life_events as hle
    from datetime import datetime, timezone
    if ev.status != "review":
        raise hle.PacketError(f"This packet is {ev.status.replace('_', ' ')} - it cannot be sent now.", 409)
    setting = event_setting(db, ev)
    if setting is None:
        raise hle.PacketError("This packet's settings were deleted - void it and start again.", 409)
    me = (user["email"] or "").lower()
    p = event_plan(db, ev, setting, sender=me, can_see_pay=True)
    vemail = p["verifier"]["email"]
    if not may_send(ev, setting, vemail, me):
        if not vemail:
            raise hle.PacketError(f"Nobody holds {p['verifier']['roleLabel']} to verify this packet.", 409)
        who = f"{p['verifier']['name']} ({p['verifier']['roleLabel']})"
        also = " or whoever made the offer" if ev.kind == "offer" and not setting.verify_distinct else ""
        raise hle.PacketError(f"Only {who}{also} can verify and send this packet.", 403)
    if setting.verify_distinct and me == (ev.created_by or "").lower():
        raise hle.PacketError("This packet must be verified by someone other than who started it.", 403)
    if p["printsPay"] and not can_see_pay:
        raise hle.PacketError("These documents show pay - verifying them needs Pay & Benefits access.", 403)
    if sync_documents(db, ev, setting, p, me) or any(
            str(seen.get(e["documentId"])) != str(e.get("version", 1)) for e in ev.documents or []):
        db.commit()
        raise hle.PacketError("The documents changed while you were reviewing - look again.", 409)
    problems = list(p["problems"]) + (_hire_problems(db, ev) if ev.kind in CANDIDATE_KINDS else [])
    if problems:
        raise hle.PacketError(problems[0], 409)
    if not excluded_ack:
        raise hle.PacketError("Confirm the packet is not a record excluded from electronic signature.", 422)
    parties = p["parties"]
    first_actor = next((x for x in parties if x["partyRole"] != "cc"), None)
    if in_person and (first_actor is None or (first_actor["email"] or "").lower() != (ev.subject_email or "").lower()):
        raise hle.PacketError("Sign in person works when the person signs first - here someone else signs before "
                              "them, so send it electronically.", 409)
    hle.refresh_due(ev)                    # paperwork after a signed offer never goes out already expired
    status = status_at_send(parties, ev.subject_email)
    now = datetime.now(timezone.utc).isoformat()

    def link(request_id):
        # In the envelope's own commit, which also lets this packet's lock go: a
        # second Verify And Send that waited for it finds the packet sent, never
        # still in review - it used to send a second envelope.
        ev.sign_request_id, ev.status = request_id, status
        ev.verified_by, ev.verified_at, ev.updated_at = me, now, now
        if in_person:
            # Print And Send (11/04/2026): signed face to face; HR uploads the signed copy.
            ev.inputs = {**(ev.inputs or {}), "in_person": True}      # reassigned, never mutated (JSON column)
    build_envelope(db, ev, setting, user, p, excluded_ack=excluded_ack, ip=ip, user_agent=user_agent,
                   in_person=in_person, any_left=any_left, link=link)
    if in_person:
        hle._stage_note(db, ev, f"Verified by {name_of(db, me)} - to be signed in person on paper", by=me)
    else:
        hle._stage_note(db, ev, f"Verified and sent by {name_of(db, me)}", by=me)
    db.commit()


def release_after_intake(db: Session, ev, setting: HrPacketSetting, p: dict) -> bool:
    """Submit And Continue (Pranshu, 11/04/2026): the hiring packet after a
    signed offer opens for signing the moment the new hire sends their
    details - one flow, no second email, no HR step (Neil, 12/09/2026: "as
    soon as the offer letter gets signed, why not send them the packet
    instantly?"; Pranshu: "still the HR is reviewing the hiring packet and
    then they are sending it - this is what we need to eliminate"). Two things
    that used to send it to HR's review no longer do:
      * a company signature not adopted yet (Signs Once) - the person signs
        first either way, and that signer signs this packet when their turn
        comes (and is asked to Sign Once meanwhile);
      * a detail still unfilled that the new hire can type - it prints as a
        box they fill while signing (`any_left`, HR's tick of 12/07/2026).
    What still leaves it for HR: a detail only HR can give, a document that
    will not render, a packet set up wrongly, or one that must be verified by
    someone other than who started it. True when it opened. The caller has
    committed the details first: Nexus Sign commits the envelope, and a
    failure here rolls back to them."""
    import hr_life_events as hle
    from datetime import datetime, timezone
    if ev.kind != "hire" or not (ev.inputs or {}).get("after_offer") or setting.verify_distinct:
        return False
    if p["problems"] + _hire_problems(db, ev):
        return False
    # HR may have pressed Verify And Send meanwhile (the details were committed
    # and the lock let go): lock the row again and go on only if it still waits.
    db.refresh(ev, with_for_update=True)
    if ev.status != "review" or ev.sign_request_id:
        return False
    offer = db.query(hle.HrLifeEvent).filter(hle.HrLifeEvent.id == (ev.inputs or {}).get("offer_event_id")).first()
    checker = ((offer.verified_by if offer is not None else "") or ev.created_by or "").lower()
    now = datetime.now(timezone.utc).isoformat()

    def link(request_id):               # with the envelope, as in verify_and_send
        ev.sign_request_id = request_id
        ev.status = status_at_send(p["parties"], ev.subject_email)
        ev.verified_by, ev.verified_at, ev.updated_at = "", now, now
    try:
        hle.refresh_due(ev)
        build_envelope(db, ev, setting, {"email": checker}, p, excluded_ack=True, in_flow=True, any_left=True, link=link)
    except Exception as e:   # noqa: BLE001 - HR's review takes it from here, as before
        db.rollback()
        print(f"[life-events] packet {ev.id} not opened after the details form: {type(e).__name__}: {e}")
        return False
    hle._stage_note(db, ev, f"Details received - the hiring packet opened for {ev.subject_name} to sign straight away, "
                            f"with no separate check (the offer was checked by {name_of(db, checker) or 'HR'})",
                    by="candidate")
    hle.ask_sign_once(db, ev, p)      # a company signer still to adopt their signature hears of it
    return True


def subject_sign_link(db: Session, ev) -> str:
    """The new hire's own signing link while it is their turn, else ''."""
    from models import HrSignParty, HrSignRequest
    from routers import esign
    if not ev.sign_request_id or ev.status not in ("sent", "awaiting_sender") or (ev.inputs or {}).get("in_person"):
        return ""
    req = db.query(HrSignRequest).filter(HrSignRequest.id == ev.sign_request_id).first()
    party = (db.query(HrSignParty).filter(HrSignParty.request_id == ev.sign_request_id,
                                          HrSignParty.email == (ev.subject_email or "").lower()).first())
    if req is None or party is None or party.status == "signed" or req.status != "pending":
        return ""
    return esign._sign_link(party, req)


# ── the job description under the offer letter (Neil, 11/03/2026) ──────────
# One offer letter per kind of hire; the role brings its job description -
# its typed duties printed by the Job Description document, or its own file
# (a PDF, or a Word file Nexus converted). It is sent INSIDE the offer
# letter's PDF, after the letter's pages. No separate read-it page or tick
# box (Pranshu with Neil's OK, 12/15/2026): the job description template
# carries its own signature spot, so the tick box only repeated it.


def attach_jd(letter_pdf: bytes, letter_fields: list, jd_pdf: bytes, jd_fields: list) -> tuple:
    """(pdf, fields): the letter's pages, then the job description's. The job
    description's own boxes move with its pages."""
    return fold_offer(letter_pdf, letter_fields, [(jd_pdf, jd_fields, True)])


def offer_order(d: dict) -> list:
    """What follows the offer letter, in the role's order (Pranshu, 11/04/2026):
    template ids, and 'jd' once for the job description - first when the
    role never placed it, left out when the role took it off (a `no_jd`
    row; Pranshu with Neil's agreement, 12/06/2026). A document kept for one
    country or state goes only with offers for hires there (Pranshu,
    12/21/2026), the same rule as the hiring packet's (role_doc_applies)."""
    out, off = [], False
    for r in d.get("role_offer_docs") or []:
        if not isinstance(r, dict):
            continue
        if r.get("kind") == "no_jd":
            off = True
            continue
        if r.get("kind") != "jd" and not role_doc_applies(r, d.get("country", ""), d.get("region", "")):
            continue
        key = "jd" if r.get("kind") == "jd" else str(r.get("templateId") or "")
        if key and key not in out:
            out.append(key)
    if "jd" not in out and not off:
        out.insert(0, "jd")
    return out


def offer_has_jd(d: dict) -> bool:
    """Whether this offer carries the job description."""
    return "jd" in offer_order(d)


def fold_offer(letter_pdf: bytes, letter_fields: list, parts: list) -> tuple:
    """(pdf, fields): the letter, then each part [(pdf, fields, is_jd)] in
    order. Every part's own boxes move with its pages."""
    import io
    from pypdf import PdfReader, PdfWriter
    letter = PdfReader(io.BytesIO(letter_pdf))
    out = PdfWriter()
    for page in letter.pages:
        out.add_page(page)
    n, fields = len(letter.pages), list(letter_fields)
    for i, (pdf, part_fields, is_jd) in enumerate(parts):
        reader = PdfReader(io.BytesIO(pdf))
        for page in reader.pages:
            out.add_page(page)
        tag = "jd" if is_jd else f"o{i + 1}"
        fields += [{**f, "id": f"{tag}-{f['id']}", "page": int(f.get("page") or 0) + n} for f in part_fields]
        n += len(reader.pages)
    buf = io.BytesIO()
    out.write(buf)
    return buf.getvalue(), fields


def offer_jd_pdf(ev) -> Optional[bytes]:
    """The role's job description file frozen into this offer, or None when
    the offer carries the typed duties instead."""
    import hr_life_events as hle
    from routers import esign
    f = (ev.inputs or {}).get("role_jd_file") or {}
    if not f.get("path"):
        return None
    got = esign._storage_fetch(esign._DOC_BUCKET, f["path"])
    if not got.is_success:
        raise hle.PacketError("Could not open the role's job description file - try again in a minute.", 502)
    return got.content


def offer_with_jd(ev, rendered: list) -> list:
    """The offer's rendered documents [(row, entry, pdf, fields)] folded into
    the first - the offer letter: then the role's documents and its job
    description in the role's order (11/04/2026), one document to sign."""
    import hr_life_events as hle
    d = ev.inputs or {}
    rest = list(rendered[1:])

    def take(tid):
        hit = next((r for r in rest if r[1].get("templateId") == tid), None)
        if hit is not None:
            rest.remove(hit)
        return hit
    # b"" = the role took the job description off its offer: nothing to fetch or fold.
    jd_pdf, jd_fields = (offer_jd_pdf(ev) if offer_has_jd(d) else b""), []
    if jd_pdf is None and not d.get("jd_template_id") and d.get("role_description"):
        jd_pdf = duties_pdf(d.get("job_title", ""), d["role_description"])
    elif jd_pdf is None:
        hit = take(d.get("jd_template_id"))
        if hit is None:
            raise hle.PacketError("The job description is missing from this offer - click Edit and pick it again.", 409)
        jd_pdf, jd_fields = hit[2], hit[3]
    parts = []
    for key in offer_order(d):
        if key == "jd":
            parts.append((jd_pdf, jd_fields, True))
        else:
            hit = take(key)
            if hit is not None:
                parts.append((hit[2], hit[3], False))
    row, e, pdf, fields = rendered[0]
    pdf, fields = fold_offer(pdf, fields, parts)
    return [(row, e, pdf, fields)] + rest


_BULLET = re.compile(r"^(?:[-*\u2022\u00b7\u25cf\u25aa\u25e6\u2013\uf0b7]|o(?=\t))\s*(?=\S)")
MAX_HEADING = 60


def duties_lines(duties: str) -> list:
    """[(kind, words)] of a job description pasted from Word or an email: a
    bullet's sign or tab, and a short line of its own with no full stop
    before more text, say what each line is. No line is ever dropped."""
    lines = [x.strip() for x in (duties or "").splitlines()]
    out = []
    for i, line in enumerate(lines):
        if not line:
            if out and out[-1][0] != "space":
                out.append(("space", ""))
        elif _BULLET.match(line):
            out.append(("bullet", _BULLET.sub("", line)))
        elif (len(line) <= MAX_HEADING and line[-1] not in ".,;!?" and any(lines[i + 1:])
              and not re.match(r"^\d+[.)]", line) and (":" not in line[:-1])
              and (line.endswith(":") or not out or out[-1][0] == "space" or line.isupper())):
            out.append(("heading", line))
        else:
            out.append(("text", line))
    return out


def duties_pdf(job_title: str, duties: str) -> bytes:
    """A role's typed or pasted duties as Job Description pages of their own -
    after a promotion letter, or an offer with no Job Description document."""
    import io
    from xml.sax.saxutils import escape
    from reportlab.lib.pagesizes import LETTER
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer
    base = getSampleStyleSheet()["BodyText"]
    body = ParagraphStyle("jd", parent=base, fontSize=10.5, leading=15, spaceBefore=0, spaceAfter=4)
    styles = {"text": body, "bullet": ParagraphStyle("jdb", parent=body, leftIndent=18, bulletIndent=6),
              "heading": ParagraphStyle("jdh", parent=body, fontName="Helvetica-Bold", fontSize=12, leading=16, spaceBefore=8, keepWithNext=1)}
    title = ParagraphStyle("jdt", parent=body, fontName="Helvetica-Bold", fontSize=18, leading=23, spaceAfter=12)
    flow = [Paragraph(escape(f"Job Description - {job_title}" if job_title else "Job Description"), title)]
    for kind, words in duties_lines(duties):
        flow.append(Spacer(1, 6) if kind == "space" else
                    Paragraph(escape(words), styles[kind], bulletText="\u2022" if kind == "bullet" else None))
    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=LETTER, leftMargin=72, rightMargin=72, topMargin=72, bottomMargin=72).build(flow)
    return buf.getvalue()


# ── the hiring packet's contents page (Neil, 12/18/2026) ─────────────────────
# "If you add 8 items it should say 1 to 8, what the items are... if she takes
# out an item it should change." Made at send from what THIS envelope carries
# (the role's documents, any added for this hire, the federal forms), in
# signing order, never saved as a document: nothing in a template or a form
# changes. It goes first as a document of its own with nothing to sign, and
# its page numbers are the packet's own - Nexus Sign seals the documents into
# one PDF in this order (esign._finalize), so the signed copy matches.
CONTENTS_NAME = "Contents.pdf"


def page_count(pdf: bytes) -> int:
    import io
    from pypdf import PdfReader
    return len(PdfReader(io.BytesIO(pdf)).pages)


def contents_entries(docs: list, first_page: int, person: str = "") -> list:
    """[(number, name, pages words)] for each document, starting on first_page.
    A document titled "NDA - Jane Doe" is listed as "NDA": the page names her."""
    out, at = [], first_page
    tail = f" - {person}" if person else ""
    for n, d in enumerate(docs, 1):
        name = (d.get("name") or "Document").strip()
        name = name[:-4] if name.lower().endswith(".pdf") else name
        name = name[:-len(tail)] if tail and name.endswith(tail) and len(name) > len(tail) else name
        pages = max(int(d.get("pages") or 1), 1)
        out.append((n, name, f"Page {at}" if pages == 1 else f"Pages {at}-{at + pages - 1}"))
        at += pages
    return out


def _contents_render(entries: list, *, person: str, company: str, day: str) -> bytes:
    import io
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import LETTER
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    st = getSampleStyleSheet()
    body = ParagraphStyle("contents-body", parent=st["BodyText"], fontSize=11, leading=15)
    meta = ParagraphStyle("contents-meta", parent=body, textColor=colors.HexColor("#555555"))
    right = ParagraphStyle("contents-pages", parent=body, alignment=2)
    head = ParagraphStyle("contents-title", parent=st["Title"], alignment=0)
    line = " - ".join(x for x in (person, company, f"Sent {day}" if day else "") if x)
    flow = [Paragraph("Hiring Packet Contents", head), Paragraph(escape(line), meta), Spacer(1, 18)]
    rows = [[Paragraph(f"{n}.", body), Paragraph(escape(name), body), Paragraph(escape(pages), right)]
            for n, name, pages in entries]
    table = Table(rows, colWidths=[30, 330, 108], hAlign="LEFT")
    table.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"),
                               ("LINEBELOW", (0, 0), (-1, -1), 0.4, colors.HexColor("#d4d4d4")),
                               ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 6)]))
    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=LETTER, leftMargin=72, rightMargin=72, topMargin=72, bottomMargin=72,
                      title="Hiring Packet Contents").build(flow + [table])
    return buf.getvalue()


def contents_pdf(docs: list, *, person: str, company: str, day: str) -> bytes:
    """The contents page(s) for docs ([{name, pages}] in order). A list long
    enough to run past one page shifts every number, so it is drawn again
    until its own length is the one it assumed."""
    own = 1
    for _ in range(4):
        pdf = _contents_render(contents_entries(docs, own + 1, person), person=person, company=company, day=day)
        got = page_count(pdf)
        if got == own:
            return pdf
        own = got
    return pdf


def contents_document(db: Session, ev, docs: list) -> dict:
    """The contents page stored as the envelope's first document - no fields."""
    import uuid
    import hr_life_events as hle
    from routers import esign
    entity = db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None
    company = ((getattr(entity, "legal_name", "") or getattr(entity, "name", "")) if entity else "").strip()
    today = hle._today()        # the company's day (BUSINESS_TZ), never the server's UTC one
    pdf = contents_pdf(docs, person=(ev.subject_name or "").strip(), company=company,
                       day=f"{today[5:7]}/{today[8:10]}/{today[:4]}")
    path = f"esign/{uuid.uuid4()}/{CONTENTS_NAME}"
    if not esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf").is_success:
        raise hle.PacketError("Could not store the documents - try again in a minute.", 502)
    return {"name": CONTENTS_NAME, "path": path, "fields": [], "pages": page_count(pdf)}


def details_document(db: Session, ev, setting: Optional[HrPacketSetting]) -> Optional[dict]:
    """The packet's Employee Details page (Neil, 12/23/2026: the registration
    form every packet carried asked it all again): what the person answered,
    in the form's own order, made at send and stored after the contents page.
    An ID or account number prints as its last four."""
    import uuid
    import hr_life_events as hle
    from routers import esign
    given = ev.intake or {}
    info = hle.intake_layout(db, ev, setting)
    answers = event_answers(ev)
    if not any(k not in ("first_name", "last_name") and v for k, v in given.items()):
        return None                    # HR started it with a name alone - nothing to list
    form = {f["key"]: f for f in info["form"] if f.get("key")}
    standard = {f["key"]: f for f in info["fields"]}

    def answer(key):
        if key in standard:
            v = str(given.get(key) or "").strip()
            return hle.us_date(v) if key == "dob" else v
        v, f = str(answers.get(key) or "").strip(), form[key]
        named = hle._private_answer(f, "")               # private by its name or HR's tick, not by its digits
        if v and (named or ("@" not in v and hle._private_answer(f, v))):
            digits = len(re.findall(r"\d", v))
            return mask_last4(v) if digits >= 4 and "@" not in v else "On File"
        return hle.us_date(v) if f.get("type") == "date" else v
    groups = []
    for s in info["sections"]:
        rows = [((standard.get(k) or form.get(k))["label"], v) for k in s["keys"] if (v := answer(k))]
        if "street" in s["keys"] and not given.get("street") and given.get("address"):
            rows.insert(0, ("Current Address", str(given["address"])))           # typed by HR on one line
        if rows:
            groups.append((s["title"], rows))
    entity = db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first() if ev.entity_id else None
    company = ((entity.legal_name or entity.name) if entity else "") or ""
    pdf = hire_details.details_pdf(groups, person=(ev.subject_name or "").strip(), company=company.strip())
    path = f"esign/{uuid.uuid4()}/{hire_details.DETAILS_NAME}"
    if not esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf").is_success:
        raise hle.PacketError("Could not store the documents - try again in a minute.", 502)
    return {"name": hire_details.DETAILS_NAME, "path": path, "fields": [], "pages": page_count(pdf)}


def promotion_with_jd(ev, rendered: list) -> list:
    """A promotion letter (the first document) with the new role's job
    description folded in after it (Pranshu, 12/07/2026: "same like Offer
    letter"): the role's file, else its template's
    rendered pages, else its typed duties. No job description = unchanged."""
    import hr_life_events as hle
    d = ev.inputs or {}
    kind = hle.promotion_jd_kind(d)
    if not kind:
        return rendered
    rest, jd_fields = list(rendered[1:]), []
    if kind == "file":
        jd_pdf = offer_jd_pdf(ev)
    elif kind == "template":
        hit = next((r for r in rest if r[1].get("templateId") == d["jd_template_id"]), None)
        if hit is None:
            return rendered          # the template left the packet - the letter goes alone
        rest.remove(hit)
        jd_pdf, jd_fields = hit[2], hit[3]
    else:
        jd_pdf = duties_pdf(d.get("job_title", ""), d["role_description"])
    row, e, pdf, fields = rendered[0]
    pdf, fields = fold_offer(pdf, fields, [(jd_pdf, jd_fields, True)])
    return [(row, e, pdf, fields)] + rest


def build_envelope(db: Session, ev, setting: HrPacketSetting, user: dict, p: dict, *,
                   excluded_ack: bool, ip: str = "", user_agent: str = "", in_person: bool = False,
                   in_flow: bool = False, any_left: bool = False, link=None) -> dict:
    """Render every document with pay, refuse anything still showing a
    {{variable}}, upload the PDFs, place every signer's fields on the lines
    the templates drew, and hand Nexus Sign one envelope. `any_left`: HR
    ticked to send what is unfilled for the new hire to type (left_for_them).
    `link(request id)` marks the packet sent, in the envelope's own commit."""
    import io
    import uuid
    import hr_life_events as hle
    from fastapi import HTTPException
    from pypdf import PdfReader
    from routers import esign
    from routers.documents import signing_fields
    first = next((x for x in p["parties"] if x["partyRole"] != "cc"), None)
    if first is None or first["role"] != SUBJECT_ROLE:
        # Fail closed (Neil, Oct 22 2026): nobody acts before the person.
        raise hle.PacketError("The person must sign first - nobody signs for the company before them.", 409)
    pay = event_pay(db, ev, setting)
    remap = p["remap"]
    rendered = []
    private_blank = False
    for e in ev.documents or []:
        row = db.query(Document).filter(Document.id == e["documentId"]).first()
        anchors, blanks = [], {}
        if pdf_templates.is_pdf(row.content):
            # A PDF template (12/18/2026): the file goes as it is, and its
            # boxes go as Nexus Sign fields - the person's to fill, a variable
            # printed from the packet, one nothing fills left for the person.
            snap, merge = row_merge(db, row, pay, setting=setting, blanks=blanks, any_left=any_left)
            missing = unresolved(snap, merge)
            if missing:
                raise hle.PacketError(f'"{row.title}" still has unfilled details: {", ".join(missing)}.', 409)
            try:
                pdf = pdf_templates.fetch(row.content)
            except pdf_templates.PdfTemplateProblem as ex:
                raise hle.PacketError(f'"{row.title}": {ex}', 502)
            placed, private = pdf_templates.envelope_fields(row.content, merge, blanks, subject_key=first["key"],
                                                            remap=remap)
            private_blank = private_blank or private
            rendered.append((row, e, pdf, placed))
            continue
        pdf, missing = render_row(db, row, pay, anchors=anchors, setting=setting, blanks=blanks, any_left=any_left)
        if missing:
            raise hle.PacketError(f'"{row.title}" still has unfilled details: {", ".join(missing)}.', 409)
        text = "".join(pg.extract_text() or "" for pg in PdfReader(io.BytesIO(pdf)).pages)
        if "{{" in text:
            raise hle.PacketError(f'"{row.title}" still shows an unfilled variable - fix the template or the values.', 409)
        placed = [{**f, "role": remap.get(f["role"], f["role"])} for f in signing_fields(anchors)]
        # The blanks the new hire fills while signing: a text box on each line, theirs only.
        for n, a in enumerate(a for a in anchors if a.get("fill") in blanks):
            box = blanks[a["fill"]].fill_box
            private_blank = private_blank or box["sensitive"]
            # token: what was typed reaches People by its variable (hle._typed_while_signing).
            placed.append({"id": f"fill{n + 1}", "role": first["key"], "type": "text", "label": box["label"],
                           "token": box["token"],
                           "required": box["required"], "sensitive": box["sensitive"], "page": a["page"],
                           "x": round(a["x"], 5), "y": round(a["y"], 5), "w": round(a["w"], 5), "h": round(a["h"], 5)})
        rendered.append((row, e, pdf, placed))
    if ev.kind == "offer" and (ev.inputs or {}).get("jd_in_offer"):
        rendered = offer_with_jd(ev, rendered)
    elif ev.kind == "promotion" and rendered:
        rendered = promotion_with_jd(ev, rendered)
    docs = []
    for i, (row, e, pdf, placed) in enumerate(rendered):
        path = f"esign/{uuid.uuid4()}/{hle._safe_name(row.title, 90)}.pdf"
        if not esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf").is_success:
            raise hle.PacketError("Could not store the documents - try again in a minute.", 502)
        fields = [{**f, "id": f"d{i + 1}-{f['id']}"} for f in placed]
        docs.append({"name": f"{row.title}.pdf", "path": path, "fields": fields, "pages": page_count(pdf)})
    # The federal forms after the documents (Neil, 11/02/2026): a US hiring
    # packet for an employee sends the W-4, the I-9 and the direct deposit
    # authorization it lists; the I-9 needs an HR signer after the person,
    # added when the flow has none.
    kinds = federal_kinds_for(db, ev, setting)
    if ev.kind == "hire" and "i9" not in kinds:       # HR was there for the I-9 alone: nothing to sign here
        signed = {f["role"] for d in docs for f in d["fields"]}
        p = {**p, "parties": [x for x in p["parties"]
                              if x["role"] != "hr" or x["action"] != "sign" or x["key"] in signed]}
    rows = [dict(x) for x in p["parties"]]
    hr_row = None
    if kinds:
        if "i9" in kinds:
            hr_row = next((x for x in rows if x["role"] == "hr" and x["action"] == "sign"), None)
            if hr_row is None:
                ctx = event_ctx(db, ev, setting, (user["email"] or "").lower())
                hr_email = resolve_role(db, "hr", ctx)
                hr_person = person(db, hr_email) if hr_email else None
                if not hr_email or hr_person is None:
                    raise hle.PacketError(_nobody("hr", ctx), 409)
                if any(x["email"] == hr_email and x["role"] == SUBJECT_ROLE for x in rows):
                    raise hle.PacketError("The person this packet is about cannot sign Form I-9 Section 2 for the "
                                          "company - set someone else as HR.", 409)
                key = "hr" if not any(x["key"] == "hr" for x in rows) else "hr_i9"
                hr_row = {"key": key, "role": "hr", "action": "sign", "email": hr_email,
                          "name": (hr_person.display_name or f"{hr_person.first_name} {hr_person.last_name}").strip(),
                          "title": hr_person.job_title or "", "kind": "internal", "partyRole": "signer",
                          "ordinal": max(x["ordinal"] for x in rows) + 1}
                rows.append(hr_row)
        try:
            docs.extend(federal_documents(db, kinds=kinds, entity=db.query(HrEntity).filter(HrEntity.id == ev.entity_id).first(),
                                          start_date=str((ev.inputs or {}).get("start_date") or ""),
                                          person_key=first["key"], hr_key=hr_row["key"] if hr_row else ""))
        except FederalFormProblem as e:
            raise hle.PacketError(str(e), 400)
    if ev.kind == "hire" and docs:
        try:
            details = details_document(db, ev, setting)
            if details:
                docs.insert(0, details)
            docs.insert(0, contents_document(db, ev, docs))
        except hle.PacketError:
            federal_discard(docs)
            raise
    parties = [esign.PartyIn(role_key=x["key"], name=x["name"], email=x["email"], kind=x["kind"],
                             ordinal=x["ordinal"], party_role=x["partyRole"], title=x.get("title", ""))
               for x in rows]
    me = (user["email"] or "").lower()
    # Signs Once: the adopted signature goes on when that step's turn comes -
    # after the person, who signs first (Neil, Oct 22 2026); never at send.
    # Never for whoever completes the I-9's Section 2: their part is typed, not only signed.
    saved = {x["key"]: x["saved"] for x in p["parties"] if x.get("saved") and not (hr_row and x["key"] == hr_row["key"])}
    first = next((x for x in p["parties"] if not x.get("saved")), None)
    sender_first = bool(first and first["kind"] == "internal" and first["email"] == me
                        and first["partyRole"] != "cc")
    title = f"{hle.EVENT_TITLES.get(ev.kind, 'Packet')} - {ev.subject_name}"
    try:
        return esign.envelope_from_documents(
            db, user, documents=docs, parties=parties, title=title, employee_id=ev.employee_id or "",
            candidate_id=ev.candidate_id or "", entity_id=ev.entity_id or "",
            message=setting.email_message or "",
            expires_on=((ev.inputs or {}).get("due_on") or (ev.inputs or {}).get("offer_expires", "")
                        if ev.kind in CANDIDATE_KINDS else ""),
            ip=ip, user_agent=user_agent, excluded_ack=excluded_ack, document_class="employment",
            link_kind="life_event", link_id=ev.id, sender_signs_first=sender_first,
            prints_pay=p["printsPay"] or private_blank, saved=saved, in_person=in_person, in_flow=in_flow, link=link)
    except HTTPException as ex:
        federal_discard(docs)
        raise hle.PacketError(str(ex.detail), ex.status_code)


# ── the federal forms (Neil, 11/02/2026) ─────────────────────────────────────
# A US hiring packet for an EMPLOYEE may send the Form W-4, the Form I-9 and
# our Direct Deposit Authorization after its documents (HrPacketSetting.
# federal_forms, in registry order). federal_forms.prepare gives each form as
# a flat PDF plus typed boxes; here the boxes are pointed at the packet's
# signers (the person's key, the HR step's key), their ids prefixed with the
# form kind so the W-4's SSN and the I-9's never collide, and the
# merge-sourced boxes (the company's legal name, address and EIN, the first
# day of employment) are printed from the HrEntity and the hire. The same
# function builds the one-document envelope the person record sends.

# Two of the person's six subfolders (egnyte_wiring.person_subfolder, 12/09/2026):
# pay forms with their pay, the I-9 (identity documents) in Internal & Confidential.
FEDERAL_SUBFOLDERS = {"w4": "Paystubs & Compensation", "direct_deposit": "Paystubs & Compensation",
                      "i9": "Internal & Confidential"}


class FederalFormProblem(ValueError):
    """A form that cannot be sent today - the edition lapsed."""


def clean_federal_forms(kinds) -> list:
    """The saved list: known kinds only, de-duplicated, in registry order."""
    from federal_forms import FORMS
    want = {str(k).strip() for k in (kinds or []) if str(k or "").strip()}
    bad = sorted(want - set(FORMS))
    if bad:
        raise PacketProblem(f"Unknown federal form: {', '.join(bad)}. Pick from W-4, I-9 and Direct Deposit.")
    return [k for k in FORMS if k in want]


def federal_subfolder(kind: str) -> str:
    """Where the signed form files under the person's Egnyte folder."""
    return FEDERAL_SUBFOLDERS.get(kind, "Paystubs & Compensation")


def federal_applies(country: str, worker_type: str) -> bool:
    """US companies, employees (contractors keep the W-9 path)."""
    return (country or "").upper() == "US" and (worker_type or "employee") == "employee"


# The W-4 and the I-9 go to every US employee, ticked or not (Neil, 12/23/2026).
FEDERAL_ALWAYS = ("w4", "i9")


def federal_forms_of(setting: HrPacketSetting, company_country: str = "") -> list:
    """The forms a hiring packet carries: what is ticked, and always the W-4
    and I-9 on a packet for US employees (its own country, else its company's)."""
    kinds = list(getattr(setting, "federal_forms", None) or [])
    always = (setting.event == "hire" and setting.worker_type != "contractor"
              and (setting.country or company_country or "").upper() == "US")
    return clean_federal_forms([*kinds, *(FEDERAL_ALWAYS if always else ())])


def federal_kinds_for(db: Session, ev, setting: HrPacketSetting) -> list:
    """Which forms THIS hire's packet sends: none unless the company is in the
    US and the hire is an employee; then the W-4, the I-9 and what is ticked."""
    import hr_life_events as hle
    if ev.kind != "hire":
        return []
    return federal_kinds(setting, hle.country_of(db, ev.entity_id or ""),
                         hle.worker_type_of((ev.inputs or {}).get("employment_type")),
                         (ev.inputs or {}).get("country") or "")


def federal_kinds(setting: Optional[HrPacketSetting], company_country: str, worker_type: str,
                  hire_country: str = "") -> list:
    """`hire_country`: where this person works - the offer's country, else the
    packet's own, else the company's. A US company's employee in India signs no
    W-4 and no I-9 (12/28/2026)."""
    works_in = hire_country or getattr(setting, "country", "") or company_country
    if not federal_applies(company_country, worker_type) or not federal_applies(works_in, worker_type):
        return []
    return clean_federal_forms([*(getattr(setting, "federal_forms", None) or []), *FEDERAL_ALWAYS])


def federal_merge(entity: Optional[HrEntity], start_date: str) -> dict:
    """What each registry.MERGE_KEYS box prints."""
    import hr_life_events as hle
    legal = ((getattr(entity, "legal_name", "") or getattr(entity, "name", "")) if entity else "").strip()
    address = ((getattr(entity, "registered_address", "") or getattr(entity, "physical_address", "")) if entity else "").strip()
    return {"employer.legal_name": legal,
            "employer.address": address,
            "employer.name_address": ", ".join(x for x in (legal, address) if x),
            "employer.ein": ((getattr(entity, "tax_id", "") if entity else "") or "").strip(),
            "person.first_day": hle.us_date(start_date[:10]) if start_date else ""}


def federal_fields(kind: str, fields: list, *, person_key: str, hr_key: str, merge: dict) -> list:
    """The prepared boxes as Nexus Sign stores them: ids prefixed "<kind>-"
    with the bare id kept as `formField`, roles pointed at the packet's
    signer keys, merge-sourced boxes with no signer printed as merge boxes
    carrying their text, merge-sourced boxes a signer owns (the I-9's first
    day, the employer's name) prefilled and editable - the first day
    required, as Section 2 demands it."""
    out = []
    for f in fields:
        g = {**f, "id": f"{kind}-{f['id']}", "formField": f["id"]}
        role = f.get("role") or ""
        g["role"] = person_key if role == "employee" else hr_key if role == "hr" else ""
        if f.get("source") == "merge":
            value = str(merge.get(f.get("mergeKey", ""), "") or "")
            if not g["role"]:
                g = {"id": g["id"], "formField": g["formField"], "type": "merge", "merge": f.get("mergeKey", ""),
                     "value": value, "role": "", "required": False, "label": f.get("label", ""),
                     "page": f["page"], "x": f["x"], "y": f["y"], "w": f["w"], "h": f["h"], "source": "merge"}
            else:
                if value:
                    g["value"] = value
                if f["id"] == "first_day":
                    g["required"] = True
        if g["role"] == "" and g.get("type") != "merge":
            # A signer box whose signer the packet has none of (an HR box on
            # a form sent with no HR step) would wedge the envelope - refuse
            # loudly rather than seal a blank.
            raise ValueError(f"{kind}: no signer for the {role} boxes")
        out.append(g)
    return out


def federal_documents(db: Session, *, kinds: list, entity: Optional[HrEntity], start_date: str,
                      person_key: str, hr_key: str) -> list:
    """Nexus Sign document entries for the forms, uploaded - [{name, path,
    fields, formKind}]. Raises FederalFormProblem with the edition sentence
    when a form's edition has lapsed, or when a form has no HR signer.
    EVERY form is prepared and checked before ANY is stored (11/02/2026: a
    refusal on the second form used to leave the first one's flat PDF in the
    bucket), and a store that fails stores nothing more."""
    import uuid
    import federal_forms
    from federal_forms import editions
    from routers import esign
    import hr_life_events as hle
    for kind in kinds:
        refusal = editions.refusal(kind)
        if refusal:
            raise FederalFormProblem(refusal)
    merge = federal_merge(entity, start_date)
    ready = []
    for kind in kinds:
        spec = federal_forms.FORMS[kind]
        if "hr" in spec["roles"] and not hr_key:
            raise FederalFormProblem(f"{spec['title']} needs an HR signer for the company's part.")
        prepared = federal_forms.prepare(kind)
        fields = federal_fields(kind, prepared["fields"], person_key=person_key, hr_key=hr_key, merge=merge)
        ready.append((kind, spec, prepared["pdf"], fields))
    out = []
    for kind, spec, pdf, fields in ready:
        path = f"esign/{uuid.uuid4()}/{kind}.pdf"
        if not esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf").is_success:
            federal_discard(out)
            raise hle.PacketError("Could not store the forms - try again in a minute.", 502)
        out.append({"name": f"{spec['title']} ({spec['editionLabel']}).pdf", "path": path, "formKind": kind,
                    "fields": fields, "pages": page_count(pdf)})
    return out


def federal_discard(documents: list) -> None:
    """Take the federal forms' flat PDFs back out of the bucket when the
    envelope they were made for was refused after they were stored (the
    send's own checks: parties, documents). Only entries with a `formKind`
    - a packet's template documents are not this module's. Best effort: a
    delete that fails is logged, never raised over the refusal."""
    from routers import esign
    for d in documents or []:
        if isinstance(d, dict) and d.get("formKind") and d.get("path"):
            try:
                esign._storage_remove(esign._DOC_BUCKET, d["path"])
            except Exception as e:   # noqa: BLE001 - the refusal is the answer; this is housekeeping
                print(f"[federal-forms] could not remove {d['path']}: {e}")


# ── the packet's Details Form (Oct 14) ───────────────────────────────────────
# "India contractor is just an example ... it could be for any country and any
# fields" (Pranshu). HR builds the form per packet; the person fills it from
# their details link (or HR does); each answer is a {{variable}}.

# "text" takes letters and numbers (the default), "letters" no numbers; a
# "choice" is a dropdown, a "radio" the same choices as buttons (12/27/2026).
FORM_TYPES = ("text", "letters", "longtext", "number", "date", "email", "phone", "yesno", "choice", "radio", "heading")
PICK_TYPES = ("choice", "radio")
STANDARD_DETAILS = ("first_name", "last_name", "preferred_name", "phone", "address", "permanent_address",
                    "emergency_name", "emergency_relationship", "emergency_phone")
_MAX_FORM_FIELDS = 80
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def _reserved_tokens() -> set:
    """Variables Nexus fills itself - a form field may not shadow them."""
    from services.merge_fields import BUILTIN_VARIABLES
    return {t for t, _label, _group in BUILTIN_VARIABLES} | set(STANDARD_DETAILS) | PAY_NAMES | {"full_name", "today"}


def form_key(text: str) -> str:
    """"PAN Number" -> pan_number: the {{variable}} a field fills."""
    k = re.sub(r"[^a-z0-9]+", "_", str(text or "").lower()).strip("_")[:60].strip("_")
    return k if not k or k[0].isalpha() else f"f_{k}"


def _clean_options(raw) -> list:
    return list(dict.fromkeys(o for o in (_CTRL.sub("", str(x or "")).strip()[:80] for x in raw or []) if o))[:30]


def _few_choices(label: str, ftype: str) -> str:
    return f'"{label}" is a {"dropdown" if ftype == "choice" else "set of radio buttons"} - give it at least two choices.'


def clean_form(fields) -> list:
    """The Details Form as HR built it, checked. Raises PacketProblem with the
    message HR reads."""
    out, seen, reserved = [], set(), _reserved_tokens()
    for f in (fields or [])[:_MAX_FORM_FIELDS]:
        if not isinstance(f, dict):
            continue
        ftype = str(f.get("type") or "text").strip().lower()
        if ftype not in FORM_TYPES:
            raise PacketProblem(f'Unknown field type "{ftype}".')
        label = _CTRL.sub("", str(f.get("label") or "")).strip()[:120]
        if not label:
            raise PacketProblem("Every field on the Details Form needs a label.")
        if ftype == "heading":
            out.append({"key": "", "label": label, "type": "heading"})
            continue
        key = form_key(f.get("key") or label)
        if not key:
            raise PacketProblem(f'"{label}" needs letters or numbers in its name.')
        if key in seen:
            raise PacketProblem(f"Two fields on the Details Form would both be {{{{{key}}}}} - rename one.")
        if key in reserved:
            raise PacketProblem(f'"{label}" would be {{{{{key}}}}}, which Nexus already fills - use that built-in '
                                f'variable in the template, or rename the field.')
        if is_pay_token(key):
            raise PacketProblem(f'"{label}" reads as pay ({{{{{key}}}}}). Pay is entered when the packet starts, '
                                f'never on the Details Form - rename it if it is not pay.')
        seen.add(key)
        options = []
        if ftype in PICK_TYPES:
            options = _clean_options(f.get("options"))
            if len(options) < 2:
                raise PacketProblem(_few_choices(label, ftype))
        last4 = bool(f.get("last4")) and ftype in ("text", "number")
        out.append({"key": key, "label": label, "type": ftype, "required": bool(f.get("required")),
                    "options": options, "sensitive": bool(f.get("sensitive")), "last4": last4,
                    "help": _CTRL.sub("", str(f.get("help") or "")).strip()[:200]})
    return out


def form_fields(setting: Optional[HrPacketSetting]) -> list:
    """The form's answerable fields (headings left out)."""
    if setting is None:
        return []
    return [f for f in (setting.details_form or []) if isinstance(f, dict) and f.get("key") and f.get("type") != "heading"]


def sensitive_keys(setting: Optional[HrPacketSetting]) -> set:
    return {f["key"] for f in form_fields(setting) if f.get("sensitive")}


# ── who fills each variable: the template says (Oct 14) ─────────────────────
# Neil: "Pranshu is going to let you fill in everything and the document will
# make itself." A template variable carries its source (Documents > Templates,
# From Word File or Define Variable): 'person' = asked of the person on their
# intake form, 'hr' = answered by HR when they make the offer. The person's
# form is therefore BUILT FROM the documents - each Ask The Person variable
# once, however many documents print it - plus the packet's own Details Form
# for anything extra. HR never keeps a second list that drifts.

_FORM_TYPE = {"text": "text", "multiline": "longtext", "address": "longtext", "number": "number",
              "currency": "number", "date": "date", "email": "email", "dropdown": "choice", "radio": "choice",
              "checkbox": "yesno", "person": "text", "time": "text"}


def def_source(fd: Optional[dict]) -> str:
    return str((fd or {}).get("source") or "")


# ── who fills each variable, per packet (Pranshu, 11/03/2026) ───────────────
# "From that hiring packet only I want to get few fields in the intake form":
# the packet lists every variable its documents print and says who fills each.
# On a HIRING packet (Pranshu, later 11/03/2026: "HR at the offer is not
# logical"): ticked = asked on the intake form ('person'), not ticked = the new
# hire fills it in the document while signing ('signing', a Nexus Sign box -
# FillBox below), or one value for every hire ('same'). HR never answers a
# hiring packet's fields at the offer - only pay, with Pay & Benefits. An old
# 'hr' choice, and a template's own HR Answers variable, read as 'signing'.
# An offer letter or another letter keeps 'hr' (HR At The Offer) and 'same'.
# The choice is laid over the templates' own field definitions (with_sources)
# wherever a packet reads its documents, so the intake form, the readiness
# check and the documents follow ONE choice. The templates are never changed.

HIRE_SOURCES = ("person", "signing", "same")
LETTER_SOURCES = ("hr", "same")
FIELD_SOURCES = HIRE_SOURCES + ("hr",)


def _is_hire(setting) -> bool:
    return (getattr(setting, "event", "") or "hire") == "hire"


def _fills_while_signing(setting) -> bool:
    """A packet whose unfilled details the person may type while signing: a
    hiring packet, and an offer (12/16/2026)."""
    return _is_hire(setting) or getattr(setting, "event", "") == "offer"


def _source_for(setting_or_event, src: str) -> str:
    """A stored choice as it reads now: on a hiring packet 'hr' is 'signing'."""
    event = setting_or_event if isinstance(setting_or_event, str) else (
        getattr(setting_or_event, "event", "") or "hire")
    return "signing" if event == "hire" and src == "hr" else src


def _with_source(fd: dict, choice: dict) -> dict:
    g = {**fd, "required": bool(choice.get("required"))}
    if choice.get("source") == "same":
        g.update({"source": "", "default": str(choice.get("value") or "")})
    else:
        g["source"] = choice.get("source")
        if choice.get("source") in ("person", "signing"):
            g["sensitive"] = bool(choice.get("sensitive"))
        if choice.get("source") == "person" and choice.get("type"):
            # How this packet's intake form asks it, over the template's own type.
            g.update({"ask": choice["type"], "options": list(choice.get("options") or [])})
    return g


def with_sources(setting, snaps: list) -> list:
    """The packet's documents with its own Filled By choices applied (and, on a
    hiring packet, a template's HR Answers variable turned into one the new hire
    fills while signing - never pay). Safe to apply twice."""
    import copy
    hire = setting is not None and _is_hire(setting)
    raw = (getattr(setting, "field_sources", None) or {}) if setting is not None else {}
    choices = {t: {**c, "source": _source_for(setting, str(c.get("source") or ""))}
               for t, c in raw.items() if isinstance(c, dict)}
    if not choices and not hire:
        return snaps
    out = []
    for s in snaps:
        hit = {t: c for t, c in choices.items() if t in s.tokens and c.get("source") in FIELD_SOURCES}
        defs, changed = [], False
        for fd in s.field_defs:
            t = fd.get("token")
            if t in hit:
                defs.append(_with_source(fd, hit[t]))
                changed = True
            elif hire and def_source(fd) == "hr" and not is_pay_token(t or "", s.defs):
                defs.append({**fd, "source": "signing"})
                changed = True
            else:
                defs.append(fd)
        have = {fd.get("token") for fd in s.field_defs}
        added = [_with_source({"token": t, "label": t.replace("_", " ").title(), "type": "text"}, c)
                 for t, c in hit.items() if t not in have]
        if not changed and not added:
            out.append(s)
            continue
        g = copy.copy(s)
        g.field_defs = defs + added
        g.defs = {fd.get("token"): fd for fd in g.field_defs}
        out.append(g)
    return out


def clean_field_sources(raw, snaps: list, event: str, own_keys=(), strict: bool = True) -> dict:
    """The packet's choices, checked: only variables its documents print that
    something must fill (never a built-in, never a Details Form field), pay
    only ever HR's, the intake form only on a hiring packet, a fixed value
    never empty. Strict raises PacketProblem with the sentence HR reads; not
    strict (a preview while HR is still typing) drops what would not save."""
    if not isinstance(raw, dict):
        return {}
    reserved, defs, printed = _reserved_tokens(), {}, set()
    for s in snaps:
        defs.update(s.defs)
        printed |= s.tokens
    out = {}
    for token, c in raw.items():
        token = str(token)
        if not isinstance(c, dict) or token not in printed or token in reserved or "." in token or token in own_keys:
            continue                     # no longer printed, or not this list's to fill
        label = (defs.get(token) or {}).get("label") or token.replace("_", " ").title()
        src = _source_for(event, str(c.get("source") or ""))
        value = _CTRL.sub("", str(c.get("value") or "")).strip()[:500]
        allowed = HIRE_SOURCES if event == "hire" else LETTER_SOURCES + ("person",)
        problem = ("" if src in allowed else f'Pick who fills "{label}".') or (
            f'"{label}" cannot be asked on an intake form - only a hiring packet has one. Pick HR At The Offer '
            f'or One Value For Everyone.' if src == "person" and event != "hire" else
            f'"{label}" is pay - HR enters it when the offer is made, with Pay & Benefits access.'
            if (src != "hr" or event == "hire") and is_pay_token(token, defs) else
            f'Type the value every hire gets for "{label}".' if src == "same" and not value else "")
        # The Answer Type HR picked for the intake form; '' = the template's own.
        ask = str(c.get("type") or "") if src == "person" else ""
        options = _clean_options(c.get("options")) if ask in PICK_TYPES else []
        if ask and (ask not in FORM_TYPES or ask == "heading"):
            problem = problem or f'Unknown field type "{ask[:40]}".'
        elif ask in PICK_TYPES and len(options) < 2:
            if strict:
                problem = problem or _few_choices(label, ask)
            ask = ""                     # still typing the choices: asked as before meanwhile
        if problem:
            if strict:
                raise PacketProblem(problem)
            continue
        out[token] = {"source": src, **({"type": ask} if ask else {}), **({"options": options} if ask in PICK_TYPES else {}), "required": bool(c.get("required")) and src != "same",
                      "sensitive": bool(c.get("sensitive")) and src in ("person", "signing"),
                      **({"value": value} if src == "same" else {})}
    return out


def fixed_values(setting) -> dict:
    """{token: value} of the packet's One Value For Everyone choices - merged
    into what every document of the packet prints."""
    choices = (getattr(setting, "field_sources", None) or {}) if setting is not None else {}
    return {t: str(c.get("value") or "") for t, c in choices.items()
            if isinstance(c, dict) and c.get("source") == "same" and str(c.get("value") or "").strip()}


def field_rows(snaps: list, own_form: list, choices: dict) -> list:
    """Every variable the packet's documents print, once each, with who fills
    it now - the table on the packet. `snaps` already carry the choices."""
    reserved = _reserved_tokens()
    own = {f.get("key"): f for f in own_form or [] if isinstance(f, dict) and f.get("key")}
    rows, seen = {}, []
    for s in snaps:
        for t in sorted(s.tokens):
            if t == "today" or t.startswith("template."):
                continue
            if t in rows:
                rows[t]["documents"].append(s.name)
                continue
            fd = s.defs.get(t) or {}
            if t in STANDARD_DETAILS:
                fill = "standard"
            elif "." in t or (t in reserved and not is_pay_token(t, s.defs)):
                fill = "nexus"
            elif is_pay_token(t, s.defs):
                fill = "pay"
            elif t in own:
                fill = "form"
            else:
                src = def_source(fd)
                # Not on the intake form, no value for everyone: the new hire fills it while signing.
                fill = (src if src in ("person", "signing") else "same" if str(fd.get("default") or "").strip()
                        else "signing")
            label = own[t]["label"] if t in own else fd.get("label") or t.replace("_", " ").title()
            rows[t] = {"token": t, "label": str(label)[:120], "type": fd.get("type") or "text", "documents": [s.name],
                       "fill": fill, "value": str(fd.get("default") or "") if fill == "same" else "",
                       "required": bool((own.get(t) or fd).get("required")),
                       "sensitive": bool((own.get(t) or fd).get("sensitive")),
                       "editable": fill in ("person", "signing", "same"), "packetChoice": t in (choices or {})}
            seen.append(t)
    return [rows[t] for t in seen]


def snap_sensitive(snap: Snap) -> set:
    """The template's own Ask The Person variables marked Private."""
    return {fd.get("token") for fd in snap.field_defs
            if def_source(fd) == "person" and fd.get("sensitive") and fd.get("token")}


def template_form(snaps: list) -> list:
    """Every Ask The Person variable of these documents as a form field, once
    each, in document order. Built-in details (address, phone...) are already
    on every intake form, so they are never asked twice."""
    reserved, out, seen = _reserved_tokens(), [], set()
    for snap in snaps:
        for fd in snap.field_defs:
            token = fd.get("token") or ""
            if def_source(fd) != "person" or not token or token in seen or token in reserved or "." in token:
                continue
            if token not in snap.tokens:
                continue                                  # defined but no longer printed
            seen.add(token)
            ftype = fd.get("ask") or _FORM_TYPE.get(fd.get("type") or "text", "text")
            options = [str(o) for o in (fd.get("options") or []) if str(o).strip()] if ftype in PICK_TYPES else []
            if ftype in PICK_TYPES and len(options) < 2:
                ftype, options = "text", []
            out.append({"key": token, "label": str(fd.get("label") or token.replace("_", " ").title())[:120],
                        "type": ftype, "required": bool(fd.get("required")), "options": options,
                        "sensitive": bool(fd.get("sensitive")) or is_pay_token(token, snap.defs),
                        "last4": bool(fd.get("last4")) and ftype in ("text", "number"),
                        "help": str(fd.get("description") or "")[:200], "fromTemplate": snap.name})
    return out


class FormView:
    """The person's whole form for one packet - what every Details Form helper
    reads (they only look at .details_form): the packet's own fields, then
    each Ask The Person variable of its documents not already on it."""

    def __init__(self, setting: Optional[HrPacketSetting], snaps: list):
        snaps = with_sources(setting, snaps)          # the packet's own Filled By choices (Nov 3 2026)
        own = [f for f in ((setting.details_form or []) if setting is not None else []) if isinstance(f, dict)]
        keys = {f.get("key") for f in own if f.get("key")}
        derived = [f for f in template_form(snaps) if f["key"] not in keys]
        self.details_form = own + derived
        self.derived_keys = {f["key"] for f in derived}
        self.tokens = {t for s in snaps for t in s.tokens}      # every variable the documents print


def form_view(db: Session, setting: Optional[HrPacketSetting], template_ids: Optional[list] = None) -> FormView:
    if setting is None:
        return FormView(None, [])
    snaps, _ = load_snaps(db, _whole_packet(setting, template_ids))
    return FormView(setting, snaps)


def intake_preview(db: Session, template_ids: list, details_form, entity_id: str = "",
                   role_ids: Optional[list] = None, field_sources=None,
                   country: str = "", region: str = "", intake_order: Optional[list] = None) -> dict:
    """What the new hire will be asked, for a packet as its editor has it now
    (saved or not): the SAME FormView the intake page reads, each field with
    the documents that print it, plus what HR answers at the offer - and what
    each role's own hiring documents add for its hires (the packet's roles,
    else every role of its company). Raises PacketProblem for a Details Form
    that would not save."""
    import hr_life_events as hle
    from models import NexusGroup
    own = clean_form(details_form)
    ids = list(dict.fromkeys(t for t in template_ids or [] if t))
    snaps, problems = load_snaps(db, ids)
    # The editor's Filled By choices as they stand, unsaved - one still being
    # typed (a value left empty) is left out rather than refused.
    choices = clean_field_sources(field_sources, snaps, "hire", {f.get("key") for f in own}, strict=False)
    packet = SimpleNamespace(details_form=own, field_sources=choices, event="hire")
    snaps = with_sources(packet, snaps)
    view = FormView(packet, snaps)

    def printed_in(token):
        return [s.name for s in snaps if token and token in s.tokens]
    rq = db.query(NexusGroup).filter(NexusGroup.is_job_role == 1)
    if role_ids:
        rq = rq.filter(NexusGroup.id.in_(list(role_ids)))
    elif entity_id:
        rq = rq.filter(NexusGroup.company_id.in_(("", entity_id)))
    asked, names, roles = {f.get("key") for f in view.details_form}, {s.tpl.id: s.name for s in snaps}, []
    for r in sorted(rq.all(), key=lambda r: (r.name or "").lower()):
        mine = with_role_docs(ids, r.hiring_docs or [], country, region)     # only what this packet's place gets
        added, _ = load_snaps(db, [t for t in mine if t not in ids])
        if not added:
            continue
        role_view = FormView(packet, snaps + added)
        roles.append({"id": r.id, "name": r.name or "", "documents": [s.name for s in added],
                      "replaces": [names[t] for t in ids if t not in mine and t in names],
                      "asks": [f["label"] for f in role_view.details_form
                               if f.get("key") not in asked and f.get("type") != "heading"]})
    form = hle.required_form(view.details_form)
    place = country or hle.country_of(db, entity_id)
    standard = hle.intake_standard_fields(view.tokens, form, place)
    form = [f for f in form if not hire_details.address_part(f)]        # asked once, in the address
    return {"standard": standard, "sections": hire_details.sections(standard, form, intake_order),
            "country": country_name(place),
            "form": [{**f, "documents": printed_in(f.get("key")), "packetOnly": f.get("key") not in view.derived_keys}
                     for f in form],
            "hrAtOffer": [{**q, "documents": printed_in(q["token"])} for q in hr_questions(snaps)],
            # Every variable the documents print and who fills it (Nov 3 2026) - the table on the packet.
            "fields": field_rows(snaps, own, choices),
            "roles": roles, "problems": problems}


# ── building blocks (Oct 14) ────────────────────────────────────────────────
# Neil: "there's a different confidentiality and non-disclosure agreement for
# each team ... Pranshu can now connect it to a role." A packet is its common
# documents plus the ones added for the person's team (department) or role -
# one packet per kind of hire, never one per role.

BLOCK_MATCHES = ("department", "role")


def clean_blocks(rows) -> list:
    """[{match, value, templateIds}] - known matches, a value, at least one
    template; the same match + value only once."""
    out, seen = [], set()
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        match = str(r.get("match") or "").strip().lower()
        value = re.sub(r"[\x00-\x1f\x7f]", "", str(r.get("value") or "")).strip()[:120]
        ids = list(dict.fromkeys(str(t).strip() for t in (r.get("templateIds") or []) if str(t).strip()))[:10]
        if match not in BLOCK_MATCHES:
            raise PacketProblem("A team or role document needs Team or Role picked.")
        if not value:
            raise PacketProblem("Pick the team or role each added document is for.")
        if not ids:
            raise PacketProblem(f'Add at least one document for "{value}", or remove that row.')
        key = (match, value.lower())
        if key in seen:
            raise PacketProblem(f'"{value}" is listed twice - put its documents in one row.')
        seen.add(key)
        out.append({"match": match, "value": value, "templateIds": ids})
    return out


def block_ids(setting: Optional[HrPacketSetting], department: str = "", role_id: str = "") -> list:
    """The documents a packet adds for this person's team and role."""
    dep = (department or "").strip().lower()
    out = []
    for r in (getattr(setting, "extra_docs", None) or []) if setting is not None else []:
        if not isinstance(r, dict):
            continue
        hit = ((r.get("match") == "department" and dep and str(r.get("value") or "").strip().lower() == dep)
               or (r.get("match") == "role" and role_id and r.get("value") == role_id))
        if hit:
            out += [t for t in (r.get("templateIds") or []) if t not in out]
    return out


def all_block_ids(setting: Optional[HrPacketSetting]) -> list:
    out = []
    for r in (getattr(setting, "extra_docs", None) or []) if setting is not None else []:
        if isinstance(r, dict):
            out += [t for t in (r.get("templateIds") or []) if t not in out]
    return out


def role_doc_applies(r: dict, country: str = "", region: str = "") -> bool:
    """A role document kept for one place goes only to people hired there
    (Pranshu, 12/08/2026: "if I want that NDA only to be applicable for US
    based employees ... if that candidate is for India, the India should go to
    them"). No country on the row = every hire; a country with no state = the
    whole country. A blank on the other side - a packet for anywhere, a hire
    whose state is not known - fits."""
    rc, rr = str(r.get("country") or "").upper(), str(r.get("region") or "").upper()
    c, g = (country or "").upper(), (region or "").upper()
    return not rc or not c or (rc == c and (not rr or not g or rr == g))


def _whole_packet(setting, given: Optional[list]) -> list:
    """The documents a packet prints for ONE person. A list a caller gives is
    template_ids_for's - the packet's own documents with the team's and the
    role's filled in - and it is the whole packet: a document the role
    REPLACED is not in it and must not come back from the packet's own list
    (it did until 12/08/2026 - the hire signed the standard NDA and the
    role's). No list = the packet's own documents."""
    ids = given if given is not None else (setting.doc_template_ids or [])
    return list(dict.fromkeys(t for t in ids if t))


def with_role_docs(ids: list, role_docs, country: str = "", region: str = "") -> list:
    """The packet's documents with the role's own filled in (Neil, Oct 22: "the
    role gets filled into the hiring packet"): a role document that replaces
    one of the packet's - the standard confidentiality agreement - takes its
    place in the order; any other is added after the packet's own. So one
    California packet serves every role, and the construction associate still
    signs the construction confidentiality agreement. A document kept for
    another place than `country` / `region` is left out (role_doc_applies)."""
    out = list(ids)
    for r in role_docs or []:
        if not isinstance(r, dict) or not role_doc_applies(r, country, region):
            continue
        tid, rep = str(r.get("templateId") or ""), str(r.get("replaces") or "")
        if not tid or tid in out:
            continue
        if rep and rep in out:
            out[out.index(rep)] = tid
        else:
            out.append(tid)
    return out


def template_ids_for(setting: Optional[HrPacketSetting], inputs: dict, kind: str) -> list:
    """Every template a packet prints for one person: its own documents, the
    ones for their team and role, then their job description - on the offer
    when it was made with it (`jd_in_offer`, Neil 11/03/2026; a role's own
    file is attached at send instead, `offer_jd_pdf`), else on the packet."""
    d = inputs or {}
    ids = list((setting.doc_template_ids or []) if setting is not None else [])
    ids += [t for t in block_ids(setting, d.get("department", ""), d.get("role_id", "")) if t not in ids]
    if kind != "offer":
        # The role's own, then the documents added for this hire alone on the offer (12/18/2026).
        ids = with_role_docs(ids, list(d.get("role_docs") or []) + [{"templateId": t} for t in d.get("extra_docs") or []],
                             d.get("country", ""), d.get("region", ""))
    if kind == "offer":
        jd = ("" if not d.get("jd_in_offer") or d.get("role_jd_file") or not offer_has_jd(d)
              else d.get("jd_template_id") or "")
        if d.get("jd_in_offer"):
            # The role's documents that go with the offer (11/04/2026).
            ids += [t for t in offer_order(d) if t != "jd" and t not in ids]
    else:
        jd = "" if d.get("jd_in_offer") else d.get("jd_template_id") or ""
    if jd and jd not in ids:
        ids.append(jd)
    return ids


def event_template_ids(ev, setting: Optional[HrPacketSetting]) -> list:
    """Every template an event's packet prints: the packet's own documents,
    the team's and role's, then the job description picked for this hire."""
    return template_ids_for(setting, ev.inputs or {}, ev.kind)


def event_form(db: Session, ev, setting: Optional[HrPacketSetting]) -> FormView:
    return form_view(db, setting, event_template_ids(ev, setting))


def hr_questions(snaps: list) -> list:
    """Every HR Answers variable of these documents, once each - what HR is
    asked when they make the offer or start the packet. Pay ones are marked:
    they are entered only by Pay & Benefits holders and never stored on a
    document row."""
    reserved, out, seen = _reserved_tokens(), [], set()
    for snap in snaps:
        for fd in snap.field_defs:
            token = fd.get("token") or ""
            if def_source(fd) != "hr" or not token or token in seen or token in reserved or "." in token:
                continue
            if token not in snap.tokens:
                continue
            seen.add(token)
            ftype = _FORM_TYPE.get(fd.get("type") or "text", "text")
            out.append({"token": token, "label": str(fd.get("label") or token.replace("_", " ").title())[:120],
                        "type": ftype, "options": [str(o) for o in (fd.get("options") or []) if str(o).strip()],
                        "required": bool(fd.get("required")), "default": str(fd.get("default") or ""),
                        "pay": is_pay_token(token, snap.defs), "help": str(fd.get("description") or "")[:200],
                        "templateName": snap.name})
    return out


def mask_last4(value: str) -> str:
    chars = re.sub(r"[^0-9A-Za-z]", "", value or "")
    return f"XXXX {chars[-4:]}" if len(chars) >= 4 else ""


def clean_answers(setting: Optional[HrPacketSetting], values: Optional[dict], existing: Optional[dict] = None,
                  *, require: bool = False, keep: tuple = ()) -> dict:
    """The Details Form answers, each checked against its field: known keys
    only, the right shape for the type, Last 4 Only cut down before it is
    ever stored. `keep` = keys left as they were (a Sensitive answer someone
    without Pay & Benefits could not see)."""
    existing, values = dict(existing or {}), dict(values or {})
    out = {}
    for f in form_fields(setting):
        k, t, label = f["key"], f["type"], f["label"]
        if k in keep:
            if existing.get(k):
                out[k] = existing[k]
            continue
        v = _CTRL.sub("", str(values.get(k) if values.get(k) is not None else "")).strip()
        if f.get("last4") and v and v == existing.get(k):
            out[k] = v                 # the masked value shown back, unchanged
            continue
        if not v:
            if require and f.get("required"):
                raise PacketProblem(f"Please fill in {label}.")
            continue
        v = v[:2000] if t == "longtext" else v[:200]
        if t == "number" and not re.fullmatch(r"[0-9][0-9 ,.\-]*", v):
            raise PacketProblem(f"{label} must be a number.")
        if t == "letters" and re.search(r"\d", v):
            raise PacketProblem(f"{label} takes letters only, no numbers.")
        if t == "date":
            from datetime import datetime
            try:
                datetime.strptime(v, "%Y-%m-%d")
            except ValueError:
                raise PacketProblem(f"{label} must be a date.")
        if t == "email" and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", v):
            raise PacketProblem(f"{label} must be an email address.")
        if t == "phone" and not re.fullmatch(r"[0-9+()\-. ]{5,30}", v):
            raise PacketProblem(f"{label} must be a phone number.")
        if t == "yesno":
            v = {"yes": "Yes", "y": "Yes", "true": "Yes", "no": "No", "n": "No", "false": "No"}.get(v.lower(), "")
            if not v:
                raise PacketProblem(f"{label} must be Yes or No.")
        if t in PICK_TYPES and v not in (f.get("options") or []):
            raise PacketProblem(f"{label} must be one of: " + ", ".join(f.get("options") or []) + ".")
        if f.get("last4"):
            v = mask_last4(v)
            if not v:
                raise PacketProblem(f"{label} needs at least 4 letters or numbers.")
        out[k] = v
    return out


def missing_answers(setting: Optional[HrPacketSetting], answers: dict) -> list:
    return [f["label"] for f in form_fields(setting)
            if f.get("required") and not str((answers or {}).get(f["key"]) or "").strip()]


def answer_values(setting: Optional[HrPacketSetting], answers: dict) -> tuple:
    """(plain, restricted) {{variable}} values from the answers, as the
    documents print them (dates MM/DD/YYYY). Restricted = Sensitive fields."""
    from datetime import datetime
    plain, restricted = {}, {}
    for f in form_fields(setting):
        v = str((answers or {}).get(f["key"]) or "").strip()
        if not v:
            # An optional field left empty prints blank - it never blocks the
            # packet as an "unfilled detail". A required one is checked by
            # missing_answers.
            if not f.get("required"):
                (restricted if f.get("sensitive") else plain)[f["key"]] = ""
            continue
        if f["type"] == "date":
            try:
                v = datetime.strptime(v, "%Y-%m-%d").strftime("%m/%d/%Y")
            except ValueError:
                pass
        (restricted if f.get("sensitive") else plain)[f["key"]] = v
    return plain, restricted


def ser_answers(setting: Optional[HrPacketSetting], answers: dict, can_see_pay: bool) -> list:
    """The answers as the review screen shows them - a Sensitive one only to
    Pay & Benefits."""
    out = []
    for f in (setting.details_form or []) if setting is not None else []:
        if not isinstance(f, dict):
            continue
        if f.get("type") == "heading":
            out.append({"key": "", "label": f.get("label", ""), "type": "heading"})
            continue
        locked = bool(f.get("sensitive")) and not can_see_pay
        out.append({**f, "value": "" if locked else str((answers or {}).get(f["key"]) or ""), "locked": locked})
    return out


# ── Signs Once (Oct 14) ──────────────────────────────────────────────────────
# "HR just needs to sign one time ... if HR is changed for that company from
# company settings it again asks for sign" (Pranshu). The adoption is a real
# signature: the holder is signed in to Nexus AND verifies a one-time code,
# like every other Nexus signature, and the record is kept (never deleted).

def saved_signature(setting: HrPacketSetting, step_key: str, entity_id: str, email: str) -> Optional[dict]:
    """The signature in force for a step at a company - only while it was
    adopted by the person who holds the role TODAY."""
    for r in reversed(setting.saved_signatures or []):
        if (isinstance(r, dict) and r.get("step") == step_key and (r.get("entityId") or "") == (entity_id or "")
                and not r.get("replacedAt")):
            return r if (r.get("email") or "").lower() == (email or "").lower() else None
    return None


def once_status(setting: HrPacketSetting, parties: list, ctx: dict) -> list:
    """Each Signs Once step of this packet for this company: who holds it
    now and whether they have signed. Marks the parties with their record."""
    entity_id = getattr(ctx.get("entity"), "id", "") or ""
    out = []
    for party in parties:
        if not party.get("once"):
            continue
        rec = saved_signature(setting, party["key"], entity_id, party["email"])
        party["saved"] = rec
        out.append({"key": party["key"], "role": party["role"], "roleLabel": role_label(party["role"]),
                    "email": party["email"], "name": party["name"], "signed": bool(rec),
                    "adoptedAt": (rec or {}).get("adoptedAt", ""), "entityId": entity_id})
    return out


def company_once_status(db: Session, setting: HrPacketSetting, entity: Optional[HrEntity]) -> list:
    """For the packet editor: each Signs Once step, who holds it at this
    company today, and whether that person has signed it."""
    ctx = {"entity": entity, "owners": hc.role_owners(db, entity.id if entity else "")}
    out = []
    for step in signing_flow(setting):
        if not step.get("once"):
            continue
        email = resolve_role(db, step["role"], ctx)
        rec = saved_signature(setting, step["key"], entity.id if entity else "", email) if email else None
        last = next((r for r in reversed(setting.saved_signatures or [])
                     if isinstance(r, dict) and r.get("step") == step["key"]
                     and (r.get("entityId") or "") == (entity.id if entity else "")), None)
        out.append({"key": step["key"], "role": step["role"], "roleLabel": role_label(step["role"]),
                    "email": email, "name": name_of(db, email) if email else "", "signed": bool(rec),
                    "adoptedAt": (rec or {}).get("adoptedAt", ""),
                    "previous": ({"name": last.get("name", ""), "adoptedAt": last.get("adoptedAt", "")}
                                 if last and not rec else None)})
    return out


def adopt_signature(db: Session, setting: HrPacketSetting, *, step_key: str, entity: Optional[HrEntity],
                    email: str, kind: str, data: str, otp_challenge_id: str, consent_version: str,
                    ip: str = "", user_agent: str = "") -> dict:
    """Record `email`'s signature for a Signs Once step at a company. Only
    the person who holds the step's role there today may. The caller has
    checked the signature and the one-time code; the caller commits."""
    from datetime import datetime, timezone
    step = next((s for s in signing_flow(setting) if s["key"] == step_key and s.get("once")), None)
    if step is None:
        raise PacketProblem("That step does not Sign Once - save the packet with Signs Once ticked first.")
    entity_id = entity.id if entity else ""
    if setting.entity_id and setting.entity_id != entity_id:
        raise PacketProblem("This packet belongs to another company.")
    holder = resolve_role(db, step["role"], {"entity": entity, "owners": hc.role_owners(db, entity_id)})
    me = (email or "").strip().lower()
    if not holder or holder != me:
        raise PacketProblem(f"Only the person who holds {role_label(step['role'])} for this company "
                            f"({name_of(db, holder) if holder else 'nobody yet'}) can sign it once.")
    now = datetime.now(timezone.utc).isoformat()
    recs = [dict(r) for r in (setting.saved_signatures or []) if isinstance(r, dict)]
    for r in recs:
        if r.get("step") == step_key and (r.get("entityId") or "") == entity_id and not r.get("replacedAt"):
            r["replacedAt"] = now
    rec = {"step": step_key, "role": step["role"], "entityId": entity_id, "email": me, "name": name_of(db, me),
           "kind": kind, "data": data, "digest": hashlib.sha256((data or "").encode()).hexdigest(),
           "adoptedAt": now, "consentVersion": consent_version, "otpChallengeId": otp_challenge_id,
           "ip": (ip or "")[:64], "userAgent": (user_agent or "")[:300], "replacedAt": ""}
    recs.append(rec)
    setting.saved_signatures = recs        # reassigned, never mutated in place (JSON column)
    return rec


# ── Ready To Send (Oct 14) ───────────────────────────────────────────────────
# "Nothing is ever silently missing" (Pranshu, after running a hire end to end
# on dev: the salary never printed and the company had no HR contact - and
# nothing said so until deep in the flow). Every check a packet needs before a
# hire can go out, each with what fixes it. A pure read.

_PAY_EVENTS = ("offer", "hire", "promotion")


def _check(key: str, ok: bool, label: str, detail: str = "", severity: str = "block", fix: Optional[dict] = None) -> dict:
    return {"key": key, "ok": bool(ok), "label": label, "detail": detail,
            "severity": "ok" if ok else severity, "fix": fix if not ok else None}


def unfilled_variables(setting: HrPacketSetting, snaps: list) -> list:
    """{token, label} of every variable the packet's templates print that
    nothing fills: not built in, not asked of the person (the template's Ask
    The Person or the Details Form), not answered by HR, no Default Value,
    not pay. HR would have to type each one on every packet."""
    if _is_hire(setting):
        return []          # on a hiring packet whatever is left, the new hire fills while signing
    reserved = _reserved_tokens()
    snaps = with_sources(setting, snaps)
    form = {f["key"] for f in form_fields(FormView(setting, snaps))}
    out, seen = [], set()
    for s in snaps:
        defaults = {fd.get("token") for fd in s.field_defs if str(fd.get("default") or "").strip()}
        # HR answers it when the offer is made (or the packet starts).
        by_hr = {fd.get("token") for fd in s.field_defs if def_source(fd) == "hr"}
        for t in sorted(s.tokens):
            if (t in seen or t in reserved or t in form or t in defaults or t in by_hr or "." in t
                    or is_pay_token(t, s.defs)):
                continue
            seen.add(t)
            fd = s.defs.get(t) or {}
            out.append({"token": t, "label": fd.get("label") or t.replace("_", " ").title(),
                        "type": fd.get("type") or "text", "templateId": s.tpl.id, "templateName": s.name})
    return out


def readiness(db: Session, setting: HrPacketSetting) -> list:
    """The packet's Ready To Send checklist: what is fine, what stops a hire
    from going out (block) and what would come out wrong (warn) - each with
    the fix the screen offers. A team's or role's documents are checked too."""
    ids = list(setting.doc_template_ids or [])
    ids += [t for t in all_block_ids(setting) if t not in ids]
    snaps, snap_problems = load_snaps(db, ids)
    out = []
    # 1. The documents: there, active, published. An active template never
    #    published is released as it stands on first use (published_snapshot),
    #    so only one that is not active gets the fix - never a fix on a pass.
    unpublished = next((t for t in (db.query(DocTemplate).filter(DocTemplate.id == i).first() for i in ids)
                        if t is not None and t.status != "active"), None)
    out.append(_check("documents", bool(ids) and not snap_problems,
                      "Documents Published",
                      (snap_problems[0] if snap_problems else "Add at least one document from Documents > Templates.")
                      if (snap_problems or not ids) else f"{len(snaps)} document{'s' if len(snaps) != 1 else ''}, published",
                      fix={"kind": "template", "templateId": unpublished.id} if unpublished is not None else None))
    # 2. The signing order makes sense with the documents' signature blocks.
    order = config_problems(db, setting, snaps, [])
    out.append(_check("signing", not order, "Signing Order", order[0] if order else "Every signature block has a signer"))
    # 3. The company holds every role the packet needs (a company's packet;
    #    a packet for every company is checked per company when it starts).
    entity = db.query(HrEntity).filter(HrEntity.id == setting.entity_id).first() if setting.entity_id else None
    verify = setting.verify_role or "hr"
    if entity is not None:
        ctx = {"entity": entity, "owners": hc.role_owners(db, entity.id)}
        roles = list(dict.fromkeys([s["role"] for s in signing_flow(setting)
                                    if s["role"] not in (SUBJECT_ROLE, "manager", "sender")] + [verify]))
        for role in roles:
            email = resolve_role(db, role, ctx)
            p = person(db, email) if email else None
            ok = bool(email) and p is not None and (p.status or "") in ("active", "onboarding")
            field = {"hr": "hr_contact_email", "signatory": "signatory_email"}.get(role)
            fix = ({"kind": "entityField", "field": field, "entityId": entity.id, "role": role} if field
                   else {"kind": "checklistOwners", "role": role})
            label = {"hr": "HR Contact", "signatory": "Authorized Signatory"}.get(role, role_label(role))
            out.append(_check(f"role:{role}", ok, f"{entity.name} Has {label}",
                              f"{name_of(db, email)}" if ok else
                              (f"{email} is not an active person in People." if email else
                               f"Nobody holds {label} for {entity.name} yet - " +
                               ("they verify and sign this packet." if role == verify else "they sign this packet.")),
                              fix=fix))
        # Company details the documents print.
        tokens = {t for s in snaps for t in s.tokens - s.optional}
        merge = {"company_address": (getattr(entity, "physical_address", "") or entity.registered_address or "")}
        for tok, lbl in (("company_address", "Company Address"),):
            if tok in tokens:
                out.append(_check(f"company:{tok}", bool(merge[tok].strip()), f"{entity.name} Has A {lbl}",
                                  merge[tok] if merge[tok].strip() else f"The documents print {{{{{tok}}}}} - set it in Settings > Companies.",
                                  fix={"kind": "entityField", "field": "physical_address", "entityId": entity.id}))
        # 4. Whoever verifies can see pay, when the documents show it.
        vemail = resolve_role(db, verify, ctx)
        if vemail and packet_prints_pay(setting, snaps):
            out.append(_check("payAccess", has_comp_for(db, vemail), "Verifier Can See Pay",
                              f"{name_of(db, vemail)} has Pay & Benefits access" if has_comp_for(db, vemail) else
                              f"{name_of(db, vemail)} verifies this packet but has no Pay & Benefits access - "
                              f"give it in Settings > Access, or change Verified By."))
        # 5. Signs Once: the company has signed.
        for s in company_once_status(db, setting, entity):
            out.append(_check(f"once:{s['key']}", s["signed"], "Company Signed Once",
                              f"{s['name']} signed on {hc.us_date(s['adoptedAt'][:10])}" if s["signed"] else
                              (f"{s['name']} ({s['roleLabel']}) signs once - after that it goes on every packet."
                               if s["email"] else f"Nobody holds {s['roleLabel']} yet."),
                              fix={"kind": "signOnce", "step": s["key"], "email": s["email"]}))
    else:
        out.append(_check("company", True, "Company Roles", "Checked for each company the first time this packet is used"))
    # 6. The pay HR enters is printed somewhere (hire / promotion).
    if setting.event in _PAY_EVENTS and snaps:
        prints = bool(pay_tokens(snaps))
        out.append(_check("payPrints", prints, "Pay Shows In A Document",
                          "Printed where the templates say {{salary}}" if prints else
                          "The pay entered when the packet starts is not printed anywhere - put the Salary variable "
                          "where the pay goes in a template.",
                          severity="warn", fix={"kind": "template", "templateId": snaps[0].tpl.id}))
    # The date a raise or new role starts is what the profile uses: the letter has to say it (12/29/2026).
    if setting.event == "promotion" and snaps:
        dated = "effective_date" in snaps[0].tokens
        out.append(_check("datePrints", dated, "The Letter Says The Effective Date",
                          "Printed from the date HR enters" if dated else
                          "The profile changes on the effective date HR enters, but the letter does not say that date - "
                          "put the Effective Date variable in it.",
                          severity="warn", fix={"kind": "template", "templateId": snaps[0].tpl.id}))
    # 7. Every variable has a source.
    missing = unfilled_variables(setting, snaps)
    out.append(_check("variables", not missing, "Every Variable Is Filled",
                      ("Nexus fills each one, the intake form asks it, or the new hire fills it while signing"
                       if setting.event == "hire" else "Nexus fills each one, or it is asked of the person or of HR")
                      if not missing else
                      "Nothing fills " + ", ".join(m["label"] for m in missing[:6]) + ("..." if len(missing) > 6 else "") +
                      (" - in the template mark each one Ask The Person or HR Answers, give it a Default Value, "
                       "or add it to the Details Form."
                       if setting.event == "hire" else
                       " - in the template mark each one HR Answers, or give it a Default Value."),
                      fix={"kind": "addToForm" if setting.event == "hire" else "template", "variables": missing,
                           "templateId": missing[0]["templateId"] if missing else ""}))
    # 8. No fill-in line is left that nothing fills - it would print empty.
    blanks = [(s, b) for s in snaps for b in [fill_in_blanks(s.content)] if b]
    out.append(_check("blanks", not blanks, "No Fill-In Blanks Left",
                      "No ____ lines or empty Label: lines left in the documents" if not blanks else
                      "; ".join(f'"{s.name}" has {len(b)} fill-in blank{"s" if len(b) != 1 else ""} nothing fills ('
                                + ", ".join(b[:3]) + ("..." if len(b) > 3 else "") + ")" for s, b in blanks[:4]) +
                      " - they print empty. In the template, replace each one with a variable (Ask The Person, "
                      "HR Answers or a Nexus field).",
                      severity="warn", fix={"kind": "template", "templateId": blanks[0][0].tpl.id} if blanks else None))
    return out
