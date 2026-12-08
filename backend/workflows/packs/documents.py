"""Documents pack (Forms & Checklists, Neil 11/02/2026 - plan Task 2): the
entity `form_entry` (a filled form, models.DocFormEntry) and the two
things that happen to it:

  * `form.submitted` - routers/forms.py `submit_entry`, right after the row
    is added, inside the request's transaction (a retry on the same
    entryKey returns the first entry and emits nothing);
  * `form.reviewed`  - routers/forms.py `review_entry`, after the status
    change, with `changes.status` from / to.

Both carry the answers FLAT in `extra` - each token at the top level, plus
`form` (the title) and, on a review, `decision` and `note` - so a workflow
reads `{{ event.odometer }}` or `{{ event.form }}` straight through
workflows/context.py (`event.<key>` resolves from a flat `extra`). The
reserved keys win over a token of the same name. The answers are the
cleaned, validated, computed set the server stored - a hidden field's
stale value never rides along.

`site` and `category` are derived (the work site's name, the template's
category) through properties attached to the model. `visible_to` is
form_audience's one reach rule (the submitter, their manager, a manager of
the site's team, HR for the company, an administrator). Building on the
events takes a manager, the Documents grant or an administrator - the
people who review entries.
"""
from __future__ import annotations

from sqlalchemy import select

import models
from workflows.catalog import F, P, action, entity, event, option_source
from workflows.packs._people import (_conn, attach_property, company_hr_contacts, emails, has_grant, is_admin,
                                     is_manager, person_manager)

MODULE = "documents"
GRANT = "documents"      # the module id in RoleContext.jsx MODULES ("Documents")

ENTRY_STATUSES = [("submitted", "Submitted"), ("reviewed", "Reviewed"), ("follow_up", "Needs Follow-Up"),
                  ("closed", "Closed")]
SOURCES = [("web", "Web"), ("phone", "Phone")]


# ── derived attributes ───────────────────────────────────────────────────────
def _one_column(row, table, where_col, where_val, col):
    conn = _conn(row)
    if conn is None or not where_val:
        return ""
    t = table.__table__
    return conn.execute(select(t.c[col]).where(t.c[where_col] == where_val)).scalar() or ""


def _site_name(row) -> str:
    return str(_one_column(row, models.HrWorkSite, "id", row.work_site_id or "", "name"))


def _category(row) -> str:
    return str(_one_column(row, models.DocTemplate, "id", row.template_id or "", "category"))


attach_property(models.DocFormEntry, "wf_site_name", _site_name)
attach_property(models.DocFormEntry, "wf_category", _category)


# ── access ───────────────────────────────────────────────────────────────────
def may_use(db, user) -> bool:
    if not user:
        return False
    return is_admin(user) or is_manager(user) or has_grant(db, user, GRANT)


def _visible(db, user, row) -> bool:
    if not user or row is None:
        return False
    import form_audience
    return bool(form_audience.viewer_reach(db, user)(row))


# ── people ───────────────────────────────────────────────────────────────────
def _submitter(db, row) -> list[str]:
    return emails(row.submitted_by)


def _manager(db, row) -> list[str]:
    return person_manager(db, row.submitted_by)


def _reviewer(db, row) -> list[str]:
    return emails(row.reviewer_email)


def _hr_contact(db, row) -> list[str]:
    return company_hr_contacts(db, row.company or "")


# ── entity ───────────────────────────────────────────────────────────────────
entity("form_entry", label="Form Entry", model=models.DocFormEntry, module=MODULE,
       company=lambda row: row.company or "",
       # Documents > Forms, the entry open beside the list - the same detail the review bell carries.
       link=lambda row: {"view": "documents", "sub": f"documents-forms:entry:{row.id}", "entryId": row.id},
       people={"self": _submitter, "manager": _manager, "reviewer": _reviewer, "hr_contact": _hr_contact},
       people_labels={"self": "Submitter", "reviewer": "Reviewer", "hr_contact": "HR Contact"},
       fields=[
           F("title", "Form", "text"),
           F("status", "Status", "select", options=ENTRY_STATUSES),
           F("submitted_by", "Submitted By", "person"),
           F("site", "Site", "text", path="wf_site_name"),
           F("category", "Category", "text", path="wf_category"),
           F("company", "Company", "select", options="companies"),
           F("submitted_at", "Submitted At", "datetime"),
           F("source", "Source", "select", options=SOURCES),
           F("reviewer_email", "Reviewer", "person"),
           F("reviewed_at", "Reviewed At", "datetime"),
           F("review_note", "Review Note", "text"),
           F("linked_ticket_id", "Linked Ticket", "text"),
           F("linked_task_id", "Linked Task", "text"),
       ],
       label_of=lambda row: f"{row.title or 'Form'} - {row.submitted_by or ''}".strip(" -"),
       visible_to=_visible)

# ── a signed document (12/05/2026, the integration pass) ─────────────────────
# `envelope` is a Nexus Sign envelope (models.HrSignRequest); `envelope.signed`
# is emitted from routers/esign.py `_finalize`, the ONE place an envelope
# becomes complete, inside that transaction. It carries the envelope's name,
# kind and people - never a field's value, a page or the sealed copy, which
# keep their own gates. A signed Time Sheet and a performance review are not
# emitted: they are not on Nexus Sign's own list either, and each has its own
# trail. A row is seen by its sender and by HR readers, as Sent Requests is.
ENVELOPE_STATUSES = [("pending", "Out for Signature"), ("completed", "Signed"), ("declined", "Declined"),
                     ("voided", "Voided"), ("expired", "Expired")]
ENVELOPE_KINDS = [("", "Nexus Sign"), ("life_event", "HR Packet"), ("hr_letter", "HR Letter"),
                  ("federal_form", "Federal Form"), ("meal_waiver", "Meal Waiver"), ("kb_policy", "Policy"),
                  ("change_order", "Change Order"), ("owner_signoff", "Owner Sign-Off")]
ENVELOPE_QUIET_KINDS = ("timesheet", "perf_review", "corrective_action")


def _envelope_subject(row) -> str:
    return str(_one_column(row, models.NexusEmployee, "id", row.employee_id or "", "work_email") or "").lower()


def _envelope_signers(row) -> list:
    conn = _conn(row)
    if conn is None:
        return []
    t = models.HrSignParty.__table__
    got = conn.execute(select(t.c.email).where(t.c.request_id == row.id).order_by(t.c.ordinal)).scalars().all()
    return emails(*got)


attach_property(models.HrSignRequest, "wf_subject_email", _envelope_subject)
attach_property(models.HrSignRequest, "wf_signer_emails", _envelope_signers)


def _hr_reader(db, user) -> bool:
    return bool(user) and (is_admin(user) or has_grant(db, user, "hr"))


def _envelope_may_use(db, user) -> bool:
    """Whoever reads Sent Requests: HR readers, and a Files Editor for the
    envelopes they sent."""
    return bool(user) and (_hr_reader(db, user) or has_grant(db, user, GRANT, "editor"))


def _envelope_visible(db, user, row) -> bool:
    if not user or row is None or (row.link_kind or "") in ENVELOPE_QUIET_KINDS:
        return False
    me = (user.get("email") or "").strip().lower()
    if me and me == (row.created_by or "").strip().lower():
        return True
    return _hr_reader(db, user)


entity("envelope", label="Signed Document", model=models.HrSignRequest, module=MODULE,
       company=lambda row: row.entity_id or "",
       link=lambda row: {"view": "documents", "sub": "documents-esign-requests"},      # Nexus Sign > Sent Requests
       people={"self": lambda db, row: emails(_envelope_subject(row)),
               "manager": lambda db, row: person_manager(db, _envelope_subject(row)),
               "sender": lambda db, row: emails(row.created_by),
               "signers": lambda db, row: _envelope_signers(row)},
       people_labels={"self": "Person It Is About", "sender": "Sender", "signers": "Signers"},
       fields=[
           F("title", "Document", "text"),
           F("kind", "Kind", "select", options=ENVELOPE_KINDS, path="link_kind"),
           F("status", "Status", "select", options=ENVELOPE_STATUSES),
           F("sender", "Sender", "person", path="created_by"),
           F("subject", "Person It Is About", "person", path="wf_subject_email"),
           F("signers", "Signers", "people", path="wf_signer_emails"),
           F("created_at", "Sent At", "datetime"),
           F("completed_at", "Signed At", "datetime"),
       ],
       label_of=lambda row: row.title or "Document",
       visible_to=_envelope_visible)

SAMPLE_ENVELOPE = {
    "title": "Hiring Packet - Priya Shah", "kind": "life_event", "status": "completed",
    "sender": "hana.hr@greensglobal.com", "subject": "priya.shah@greensglobal.com",
    "signers": ["priya.shah@greensglobal.com", "hana.hr@greensglobal.com"],
    "created_at": "2026-12-01T16:00:00+00:00", "completed_at": "2026-12-02T18:20:00+00:00",
}

SAMPLE_ENTRY = {
    "title": "Vehicle Check", "status": "submitted", "submitted_by": "priya.shah@greensglobal.com",
    "site": "Escondido Yard", "category": "vehicle", "company": "", "submitted_at": "2026-11-02T15:10:00+00:00",
    "source": "phone", "reviewer_email": "", "reviewed_at": "", "review_note": "", "linked_ticket_id": "",
    "linked_task_id": "",
}
SAMPLE_ANSWERS = {"odometer": 48210, "injury": False, "fuel_level": "3/4", "tires": [{"tire_psi": 32}, {"tire_psi": 34}]}


def _full(subject: dict, changes: dict = None, extra: dict = None, actor: str = "") -> dict:
    return {"subject": subject, "changes": changes or {}, "extra": extra or {}, "actor": actor}


# ── events ───────────────────────────────────────────────────────────────────
event("form.submitted", entity="form_entry", label="Form Is Submitted", module=MODULE, group="Forms",
      may_use=may_use,
      sample=_full(SAMPLE_ENTRY, extra={**SAMPLE_ANSWERS, "form": "Vehicle Check"},
                   actor="priya.shah@greensglobal.com"))
event("form.reviewed", entity="form_entry", label="Form Is Reviewed", module=MODULE, group="Forms",
      changes=("status",), may_use=may_use,
      sample=_full(dict(SAMPLE_ENTRY, status="follow_up", reviewer_email="max.miller@greensglobal.com",
                        reviewed_at="2026-11-02T17:40:00+00:00", review_note="Check the rear tires"),
                   changes={"status": {"from": "submitted", "to": "follow_up"}},
                   extra={**SAMPLE_ANSWERS, "form": "Vehicle Check", "decision": "follow_up",
                          "note": "Check the rear tires"},
                   actor="max.miller@greensglobal.com"))
event("envelope.signed", entity="envelope", label="Document Is Signed", module=MODULE, group="Nexus Sign",
      changes=("status",), may_use=_envelope_may_use,
      sample=_full(SAMPLE_ENVELOPE, changes={"status": {"from": "pending", "to": "completed"}},
                   actor="priya.shah@greensglobal.com"))


# ── Ask For A Form (12/05/2026, the integration pass) ────────────────────────
# A bell that opens one live form to fill (Workday's "form:<id>" deep link).
# It asks; it assigns nothing - a form still has no assignment, so there is
# no due date and nothing to chase. Only people the form's own audience lets
# fill it are asked (form_audience.may_fill); the rest are counted and left
# out. The owner must be someone who may build on forms (`may_use`).
def _live_forms(db) -> list:
    import form_audience
    rows = (db.query(models.DocTemplate).filter(models.DocTemplate.doc_type == "form")
            .order_by(models.DocTemplate.name).all())
    return [{"value": t.id, "label": t.name or t.id} for t in rows if form_audience._is_form(t)]


option_source("forms_live", _live_forms)


def _form(ctx, params):
    import form_audience
    v = params.get("form")
    if isinstance(v, dict):
        v = v.get("id") or v.get("value")
    tpl = ctx.db.query(models.DocTemplate).filter(models.DocTemplate.id == str(v or "").strip()).first() if v else None
    return tpl if (tpl is not None and form_audience._is_form(tpl)) else None


def _ask_people(ctx, params, tpl) -> tuple:
    """(may fill, left out): the recipients the form's own audience admits."""
    import form_audience
    from workflows.packs.core import resolve_to
    to, dropped = resolve_to(ctx, params.get("to"))
    ok = [e for e in to if form_audience.may_fill(ctx.db, tpl, e)]
    return ok, dropped + (len(to) - len(ok))


def _ask_allowed(ctx, params) -> str:
    if not ctx.run_as:
        return "Asking for a form needs a person's identity"
    if not may_use(ctx.db, ctx.run_as):
        return "The owner needs to be a manager or hold the Documents grant to ask for a form"
    if _form(ctx, params) is None:
        return "Pick a live form"
    return ""


def _ask_plan(ctx, params) -> str:
    from workflows.packs.core import _names
    tpl = _form(ctx, params)
    if tpl is None:
        return "Pick a live form"
    ok, left = _ask_people(ctx, params, tpl)
    note = f" ({left} left out: the form is not theirs to fill)" if left else ""
    return f"Would ask {_names(ctx, ok)} to fill {tpl.name}{note}"


def _ask_run(ctx, params) -> dict:
    import notify_rollup
    from workflows.context import render
    from workflows.packs.core import _already_sent, _names, _run_as_email, _workflow_id
    reason = _ask_allowed(ctx, params)
    if reason:
        raise PermissionError(reason)
    tpl = _form(ctx, params)
    ok, left = _ask_people(ctx, params, tpl)
    note = render(str(params.get("note") or ""), ctx)[0].strip()
    sent = _already_sent(ctx)
    for who in ok:
        if who in sent:
            continue
        notify_rollup.upsert_rollup(
            ctx.db, recipient=who, key=f"wf-form:{_workflow_id(ctx)}:{tpl.id}:{ctx.subject_id() or 'run'}",
            title=f"Form To Fill: {tpl.name}", line=note or f"Please fill {tpl.name}.",
            action={"view": "timeclock", "sub": f"form:{tpl.id}", "label": "Fill It"},
            company=ctx.company(), requested_by=_run_as_email(ctx), replace=True)
        ctx.db.commit()          # durable before the person counts as asked (as Send A Notification)
        sent.append(who)
    line = f"Asked {_names(ctx, ok)} to fill {tpl.name}" if ok else f"Nobody was asked to fill {tpl.name}"
    if left:
        line += f" ({left} left out: the form is not theirs to fill)"
    return {"line": line, "sent": list(sent), "affected": []}


action("form.ask", label="Ask For A Form", module=MODULE,
       params=[P("form", "Form", "select", options="forms_live", hint="Live forms only"),
               P("to", "Ask", "recipients"),
               P("note", "Note", "template", required=False, max=500)],
       plan=_ask_plan, run=_ask_run, allowed=_ask_allowed)
