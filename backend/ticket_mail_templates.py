"""HTML email templates for the Ticket Notification workflow (Jul 2026).

One shared "ticket card" shell (branding block, status badge, details grid,
one CTA button, disclaimer footer) - matches the visual language of the
existing alert email in routers/notifications.py (_alert_html: dark-green
NEXUS header, inline styles only since email clients ignore <style> sheets)
so ticket emails look like they come from the same system. Per-event
functions below just supply the heading/rows/CTA; nobody building a new
notification should hand-roll HTML.

The look is the 11/17/2026 rule (CLAUDE.md): a state is plain colored text,
sections are type and hairlines - no pill, no colored bar, no tinted box, no
uppercase line over a title.
"""
from html import escape

import email_theme
from mail_text import Rich, rich_to_email_html

from ticket_code import ticket_no

# Title Case, like every status chip in the app (Neil, Sep 30: "In Progress",
# "On Hold") - mirrors TICKET_STATUS_META in frontend/src/tickets/ticketMeta.js.
TICKET_STATUS_META = {
    "new":         {"label": "New",         "color": "#2563eb"},
    "open":        {"label": "Open",        "color": "#7c3aed"},
    "in_progress": {"label": "In Progress", "color": "#d97706"},
    "waiting_user":   {"label": "Waiting for User",   "color": "#2563eb"},
    "waiting_vendor": {"label": "Waiting for Vendor", "color": "#6b7280"},
    "on_hold":     {"label": "On Hold",     "color": "#6b7280"},
    "resolved":    {"label": "Resolved",    "color": "#16a34a"},
    "closed":      {"label": "Closed",      "color": "#9ca3af"},
    "reopened":    {"label": "Reopened",    "color": "#dc2626"},
}
PRIORITY_LABEL = {"urgent": "Urgent", "high": "High", "medium": "Medium", "low": "Low"}


def status_label(status: str) -> str:
    """The Title Case label for a status key - for bell titles and email copy,
    which used to show the raw key ("Ticket moved to in_progress")."""
    m = TICKET_STATUS_META.get(status or "")
    return m["label"] if m else (status or "-").replace("_", " ").title()


def _status_text(status: str) -> str:
    m = TICKET_STATUS_META.get(status, {"label": status.title() if status else "-", "color": "#6b7280"})
    return (
        f"<span style='color:{m['color']};font-weight:600'>{escape(m['label'])}</span>"
    )


def _cell(value) -> str:
    """A Rich value is already safe email HTML (mail_text.rich_to_email_html);
    anything else is escaped, so a row that forgets to convert stays safe."""
    if isinstance(value, Rich):
        return str(value) or "-"
    return escape(str(value)) if value not in (None, "") else "-"


def _rows_table(rows: list[tuple[str, str]]) -> str:
    trs = "".join(
        f"<tr>"
        f"<td style='padding:8px 0;border-bottom:1px solid #f0f1f3;font-size:12.5px;"
        f"color:#6b7280;width:150px;vertical-align:top'>{escape(label)}</td>"
        f"<td style='padding:8px 0;border-bottom:1px solid #f0f1f3;font-size:13.5px;"
        f"color:#1f2937;vertical-align:top'>"
        f"{_cell(value)}</td>"
        f"</tr>"
        for label, value in rows
    )
    return f"<table width='100%' cellpadding='0' cellspacing='0' style='border-collapse:collapse;margin:14px 0'>{trs}</table>"


def ticket_email_html(*, ticket_code: str, ticket_subject: str, status: str, heading: str,
                       intro: str, rows: list[tuple[str, str]], cta_label: str, cta_url: str,
                       secondary_ctas: list[tuple[str, str]] | None = None,
                       note: str = "", logo_url: str = "",
                       comment_label: str = "", comment_text: str = "",
                       thread: list[dict] | None = None) -> str:
    th = email_theme.current()
    logo_block = th.logo_block(logo_url)
    secondary_html = ""
    if secondary_ctas:
        links = "&nbsp;&nbsp;·&nbsp;&nbsp;".join(
            f"<a href='{escape(url)}' style='color:#2563eb;text-decoration:none;font-size:13px;font-weight:600'>{escape(label)}</a>"
            for label, url in secondary_ctas
        )
        secondary_html = f"<p style='margin:14px 0 0;text-align:center'>{links}</p>"
    note_html = f"<p style='margin:14px 0 0;font-size:12.5px;color:#6b7280;font-style:italic'>{escape(note)}</p>" if note else ""
    # Full-width comment block - deliberately NOT a table row: comments can be
    # long, so they get the full width and the full text (pre-wrap keeps the
    # author's line breaks) at a readable size.
    comment_html = ""
    if comment_text:
        comment_html = f"""
    <tr>
      <td style="padding:0 28px 18px">
        <div style="font-size:13px;font-weight:700;color:#111827;margin:0 0 4px">{escape(comment_label or 'Latest Comment')}</div>
        <div style="font-size:14px;line-height:1.6;color:#1f2937;white-space:pre-wrap;word-break:break-word">{rich_to_email_html(comment_text, 4000)}</div>
      </td>
    </tr>"""

    return f"""<div style="background:#f4f5f7;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif">
  <table align="center" width="580" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%;background:#ffffff;border-radius:14px;border:1px solid #e5e7eb;border-collapse:separate;overflow:hidden">
    <tr>
      <td style="{th.band()};padding:18px 28px">{logo_block}</td>
    </tr>
    <tr>
      <td style="padding:26px 28px 8px">
        <h2 style="margin:0 0 4px;font-size:19px;color:#111827;line-height:1.35">{escape(ticket_subject or '')}</h2>
        <div style="font-size:13px;color:#6b7280">{' - '.join(x for x in (escape(ticket_no(ticket_code)), _status_text(status)) if x)}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:14px 28px 6px">
        <h3 style="margin:0 0 8px;font-size:15px;color:#111827">{escape(heading)}</h3>
        <p style="margin:0;font-size:13.5px;line-height:1.6;color:#374151">{escape(intro)}</p>
        {_rows_table(rows) if rows else ''}
      </td>
    </tr>{_conversation_html(thread) if thread else comment_html}
    <tr>
      <td style="padding:4px 28px 28px;text-align:center">
        <a href="{escape(cta_url)}" style="display:inline-block;background:{th.color('#0f3d2e')};color:#ffffff;text-decoration:none;
          font-size:13.5px;font-weight:700;padding:11px 28px;border-radius:8px">{escape(cta_label)}</a>
        {secondary_html}
        {note_html}
      </td>
    </tr>
    <tr>
      <td style="border-top:1px solid #e5e7eb;padding:14px 28px;font-size:11.5px;color:#6b7280;line-height:1.5">
        This is an automated notification from the Ticket Management System. Please open the ticket using the link above to provide updates or responses.{th.footer_lines()}
      </td>
    </tr>
  </table>
</div>"""


def _initials(name: str) -> str:
    parts = [p for p in (name or "").replace("@", " ").split() if p]
    return ((parts[0][0] + (parts[1][0] if len(parts) > 1 else "")) if parts else "?").upper()


def _avatar_html(name: str, photo_url: str) -> str:
    """36px round avatar: the person's Nexus People photo when they have one
    (public bucket URLs embed directly), otherwise an initials circle. Outlook's
    Word engine ignores border-radius (square avatar) - acceptable fallback."""
    if photo_url:
        return (f"<img src='{escape(photo_url)}' width='36' height='36' alt='{escape(_initials(name))}' "
                "style='display:block;width:36px;height:36px;border-radius:50%;object-fit:cover;background:#e5e7eb' />")
    return ("<div style='width:36px;height:36px;border-radius:50%;"
            f"background:{email_theme.current().color('#0f3d2e')};color:#ffffff;"
            "font-size:13px;font-weight:700;text-align:center;line-height:36px'>"
            f"{escape(_initials(name))}</div>")


def _conversation_html(thread: list[dict]) -> str:
    """Zendesk-style thread: newest first, avatar + name + timestamp + full body."""
    items = []
    for i, c in enumerate(thread):
        divider = "border-top:1px solid #e5e7eb;" if i else ""
        items.append(f"""
        <table width="100%" cellpadding="0" cellspacing="0" style="{divider}">
          <tr>
            <td width="48" valign="top" style="padding:14px 12px 0 0">{_avatar_html(c.get('name', ''), c.get('photoUrl', ''))}</td>
            <td valign="top" style="padding:12px 0 14px">
              <div style="font-size:13.5px;color:#111827"><strong>{escape(c.get('name', ''))}</strong>
                <span style="color:#9ca3af;font-size:11.5px;font-weight:400">&nbsp;&nbsp;{escape(c.get('at', ''))}</span></div>
              <div style="margin-top:5px;font-size:14px;line-height:1.6;color:#1f2937;white-space:pre-wrap;word-break:break-word">{rich_to_email_html(c.get('body', ''), 4000)}</div>
            </td>
          </tr>
        </table>""")
    return f"""
    <tr>
      <td style="padding:8px 28px 6px">{''.join(items)}</td>
    </tr>"""


def _ticket_url(base_url: str, ticket_id: str, *, for_requester: bool = False) -> str:
    # Tickets is its own top-level module (Jul 2026) - /tickets, not the old
    # /tasks/tickets sub-path. App.jsx's parsePath() still redirects old links
    # there for emails already sent. Plus a ?ticket= query param that
    # TicketsView.jsx reads once on mount to auto-open that ticket (then
    # strips it from the URL).
    #
    # Tickets is grant-gated to supervisor+ (App.jsx VIEW_MIN_ROLES) - a plain
    # requester following this link hits Access Restricted instead of their
    # own ticket. Support is the requester's own entry point: it mounts the
    # same TicketDrawer directly (Support.jsx), unaffected by that gate, and
    # reads the identical ?ticket= param. Every requester-facing email must
    # route through it instead (Pranshu, Sept 8 2026). Its address is
    # /help-center (Oct 2026); /support still resolves for mail already sent,
    # and the app keeps the ?ticket= through that rewrite (lib/routes.js).
    base = (base_url or "").rstrip("/")
    path = "help-center" if for_requester else "tickets"
    return f"{base}/{path}?ticket={ticket_id}" if base else "#"


# ── Per-event builders - each returns (subject, html) ────────────────────────

# Fallback for a ticket carrying no company of its own (see _ticket_subject).
# Ours, not the internal product name - a recipient recognises the company, and
# most of them never think of the tool as "Nexus". Kept separate from the task
# templates' own COMPANY_NAME because the two subject shapes differ on purpose.
COMPANY_NAME = "Greens Global"


def _ticket_subject(t: dict) -> str:
    """Uniform subject across every ticket email: Ticket No - Company ("Title") -
    State. State is always the ticket's current status, not the event that
    triggered the email - the event/heading lives in the email body instead."""
    company = t.get("companyName") or COMPANY_NAME
    status_label = TICKET_STATUS_META.get(t["status"], {}).get("label", t["status"])
    return f'{ticket_no(t["code"])} - {company} ("{t["subject"]}") - {status_label}'


def created_email_requester(*, t: dict, base_url: str, logo_url: str) -> tuple[str, str]:
    subject = _ticket_subject(t)
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="Your Ticket Has Been Submitted",
        intro="Thanks - we've received your request and it's now in the queue for triage.",
        rows=[
            ("Description", rich_to_email_html(t.get("description"))),
            ("Department", t.get("departmentName") or "-"),
            ("Category", t.get("typeLabel") or "-"),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
            ("Created By", t.get("requesterName") or t.get("requesterId")),
            ("Created", t.get("createdAtDisplay") or "-"),
            ("Status", TICKET_STATUS_META.get(t["status"], {}).get("label", t["status"])),
        ],
        cta_label="View Ticket", cta_url=_ticket_url(base_url, t["id"], for_requester=True), logo_url=logo_url,
    )
    return subject, html


def created_email_triage(*, t: dict, base_url: str, logo_url: str) -> tuple[str, str]:
    """The IT Admin desk's copy: a ticket has landed and needs handing out."""
    subject = _ticket_subject(t)
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="A New Ticket Needs to Be Assigned",
        intro="This ticket has been raised and is waiting for someone to be assigned to it.",
        rows=[
            ("Description", rich_to_email_html(t.get("description"))),
            ("Department", t.get("departmentName") or "-"),
            ("Category", t.get("typeLabel") or "-"),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
            ("Created By", t.get("requesterName") or t.get("requesterId")),
            ("Created", t.get("createdAtDisplay") or "-"),
        ],
        cta_label="Assign Ticket", cta_url=_ticket_url(base_url, t["id"]), logo_url=logo_url,
    )
    return subject, html


def approval_email(*, t: dict, base_url: str, logo_url: str, for_requester: bool = False) -> tuple[str, str]:
    """`for_requester`: the approver has no desk access, so the button opens
    the ticket in Support (their entry point) rather than the Tickets module."""
    subject = _ticket_subject(t)
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="This Ticket Is Waiting for Your Approval",
        intro="You are listed as the approver for this request. Please review it and approve or reject so work can proceed.",
        rows=[
            ("Description", rich_to_email_html(t.get("description"))),
            ("Department", t.get("departmentName") or "-"),
            ("Category", t.get("typeLabel") or "-"),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
            ("Requested By", t.get("requesterName") or t.get("requesterId")),
            ("Created", t.get("createdAtDisplay") or "-"),
        ],
        cta_label="Review & Approve", cta_url=_ticket_url(base_url, t["id"], for_requester=for_requester),
        logo_url=logo_url,
    )
    return subject, html


def approval_decision_email(*, t: dict, base_url: str, logo_url: str, approved: bool,
                            reason: str = "") -> tuple[str, str]:
    """The answer to a request, to whoever asked for it."""
    who = t.get("actorName") or t.get("actorEmail")
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="Your Request Was Approved" if approved else "Your Request Was Rejected",
        intro=(f"{who} approved this request. The service desk can start on it now." if approved else
               f"{who} did not approve this request, so the ticket is closed."),
        rows=[
            ("Approved By" if approved else "Rejected By", who),
            ("Decided", t.get("eventAtDisplay") or "-"),
            ("Category", t.get("typeLabel") or "-"),
        ],
        cta_label="View Ticket", cta_url=_ticket_url(base_url, t["id"], for_requester=True), logo_url=logo_url,
        comment_label=("Note" if approved else "Reason") if reason else "", comment_text=reason,
    )
    return _ticket_subject(t), html


def _comment_block(t: dict, latest_comment: str) -> dict:
    """A reply saved in the same Done as the change this email is about
    (update_ticket sends one email per save) - shown under the details, the
    same block update_email uses."""
    if not latest_comment:
        return {}
    actor = t.get("actorName") or t.get("actorEmail")
    return {"comment_label": f"Latest Comment - {actor}", "comment_text": latest_comment}


def assigned_email(*, t: dict, base_url: str, logo_url: str, audience: str, for_requester: bool = False,
                   latest_comment: str = "") -> tuple[str, str]:
    subject = _ticket_subject(t)
    intro = (
        "You've been assigned this ticket - please review and take action."
        if audience == "assignee" else
        f"This ticket has been assigned to {t.get('assigneeName') or t.get('assigneeId')}."
    )
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="Ticket Assigned" if audience != "assignee" else "You've Been Assigned a Ticket",
        intro=intro,
        rows=[
            ("Department", t.get("departmentName") or "-"),
            ("Assigned To", f"{t.get('assigneeName') or t.get('assigneeId')} ({t.get('assigneeId')})"),
            ("Assigned By", t.get("actorName") or t.get("actorEmail")),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
            ("Assigned", t.get("eventAtDisplay") or "-"),
            ("Status", TICKET_STATUS_META.get(t["status"], {}).get("label", t["status"])),
            ("Due Date", t.get("dueDateDisplay") or "-"),
        ],
        cta_label="Open Ticket", cta_url=_ticket_url(base_url, t["id"], for_requester=for_requester), logo_url=logo_url,
        note="Action required." if audience == "assignee" else "",
        **_comment_block(t, latest_comment),
    )
    return subject, html


def update_email(*, t: dict, base_url: str, logo_url: str, update_kind: str,
                  # "updated" events go to the requester only (ticket_notify.py
                  # _recipients_for), so both CTAs below hardcode
                  # for_requester=True rather than taking an audience param.
                  prev_status: str = "", latest_comment: str = "",
                  thread: list[dict] | None = None) -> tuple[str, str]:
    actor = t.get("actorName") or t.get("actorEmail")
    # Comment updates render Zendesk-style: the conversation thread (avatars from
    # Nexus People, full bodies, newest first) replaces the details table.
    if thread:
        subject = _ticket_subject(t)
        html = ticket_email_html(
            ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
            heading=f"{actor} Replied to This Ticket",
            intro="Open the ticket to respond - the latest conversation is below.",
            rows=[], cta_label="View Ticket", cta_url=_ticket_url(base_url, t["id"], for_requester=True), logo_url=logo_url,
            thread=thread,
        )
        return subject, html
    subject = _ticket_subject(t)
    # No "Update" row - the intro line already says what changed. Comments get
    # their own full-width block below the table instead of a cramped row.
    rows = [
        ("Previous Status", TICKET_STATUS_META.get(prev_status, {}).get("label", prev_status) if prev_status else "-"),
        ("Updated Status", TICKET_STATUS_META.get(t["status"], {}).get("label", t["status"])),
        ("Updated By", actor),
        ("Updated", t.get("eventAtDisplay") or "-"),
        ("Current Assignee", t.get("assigneeName") or t.get("assigneeId") or "Unassigned"),
    ]
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="Your Ticket Has an Update",
        intro=f"{actor} made a change to this ticket: {update_kind}.",
        rows=rows, cta_label="View Ticket", cta_url=_ticket_url(base_url, t["id"], for_requester=True), logo_url=logo_url,
        comment_label=f"Latest Comment - {actor}" if latest_comment else "",
        comment_text=latest_comment,
    )
    return subject, html


def resolved_email(*, t: dict, base_url: str, logo_url: str, audience: str,
                   latest_comment: str = "") -> tuple[str, str]:
    subject = _ticket_subject(t)
    secondary = None
    note = ""
    for_requester = audience == "requester"
    if audience == "requester":
        secondary = [
            ("Reopen Ticket", _ticket_url(base_url, t["id"], for_requester=True)),
            ("Provide Feedback", _ticket_url(base_url, t["id"], for_requester=True)),
        ]
        note = (f"This ticket will stay Resolved and auto-close in {t['autoCloseDays']} day(s) "
                f"if you don't reopen it - or you can confirm/close it now from the ticket."
                if t.get("autoCloseDays") else
                "Reopen the ticket from the link above if this didn't fully resolve your issue.")
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="This Ticket Has Been Resolved",
        intro="Here's a summary of the resolution.",
        rows=[
            ("Resolution", t.get("resolutionLabel") or "-"),
            ("Resolution Notes", t.get("resolutionNote") or "-"),
            ("Resolved By", t.get("actorName") or t.get("actorEmail")),
            ("Resolved", t.get("eventAtDisplay") or "-"),
            ("Total Resolution Time", t.get("resolutionDuration") or "-"),
        ],
        cta_label="Confirm Resolution" if audience == "requester" else "Review Ticket",
        cta_url=_ticket_url(base_url, t["id"], for_requester=for_requester), secondary_ctas=secondary, note=note, logo_url=logo_url,
        **_comment_block(t, latest_comment),
    )
    return subject, html


def reopened_email(*, t: dict, base_url: str, logo_url: str, reason: str = "",
                   latest_comment: str = "") -> tuple[str, str]:
    subject = _ticket_subject(t)
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="This Ticket Has Been Reopened",
        intro=f"{t.get('actorName') or t.get('actorEmail')} reopened this ticket - it needs another look.",
        rows=[
            ("Reason", reason or "No reason given"),
            ("Reopened By", t.get("actorName") or t.get("actorEmail")),
            ("Reopened", t.get("eventAtDisplay") or "-"),
            ("Current Assignee", t.get("assigneeName") or t.get("assigneeId") or "Unassigned"),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
        ],
        cta_label="Open Ticket", cta_url=_ticket_url(base_url, t["id"]), logo_url=logo_url,
        note="Action required.",
        **_comment_block(t, latest_comment),
    )
    return subject, html


def escalated_email(*, t: dict, base_url: str, logo_url: str, audience: str) -> tuple[str, str]:
    """A distress flare, not a status update - the requester or assignee is
    saying this needs eyes on it right now. `audience` is "dept_head" (the
    department the ticket is ABOUT) or "other" (no head on file, routed to
    the service desk instead - see escalate_ticket)."""
    subject = f'URGENT - {_ticket_subject(t)}'
    intro = (
        f"{t.get('actorName') or t.get('actorEmail')} escalated this ticket - it needs your immediate attention."
        if audience == "dept_head" else
        f"{t.get('actorName') or t.get('actorEmail')} escalated this ticket. No department head is on file "
        f"for it, so it has come to the service desk instead."
    )
    html = ticket_email_html(
        ticket_code=t["code"], ticket_subject=t["subject"], status=t["status"],
        heading="This Ticket Has Been Escalated",
        intro=intro,
        rows=[
            ("Description", rich_to_email_html(t.get("description"))),
            ("Department", t.get("departmentName") or "-"),
            ("Priority", PRIORITY_LABEL.get(t.get("priority"), t.get("priority"))),
            ("Escalated By", t.get("actorName") or t.get("actorEmail")),
            ("Escalated", t.get("eventAtDisplay") or "-"),
            ("Requester", t.get("requesterName") or t.get("requesterId")),
            ("Assignee", t.get("assigneeName") or t.get("assigneeId") or "Unassigned"),
        ],
        cta_label="View Ticket", cta_url=_ticket_url(base_url, t["id"]), logo_url=logo_url,
        note="Action required.",
    )
    return subject, html


# ── Teams chat message to the requester (Neil, Oct 1 2026) ──────────────────
# Only three things reach a requester in Teams: their ticket was ASSIGNED, a
# public REPLY from someone else (with what was said), or it was RESOLVED /
# CLOSED (with the resolution). One message per save, however many of those
# it carried. Status moves, priority and field edits stay in the bell and the
# Support list - "we don't need any other Teams spam".

def _has_text(raw: str) -> bool:
    return bool(str(rich_to_email_html(raw or "", limit=10)).replace("<br>", "").strip())


def requester_teams_dm_html(*, code: str, subject: str, link: str, actor_name: str = "",
                            closed_status: str = "",
                            resolution_note: str = "", comment: str = "") -> str:
    """The HTML body of one Teams chat message, or "" when nothing in it is
    news to the requester. One summary line per event, the reply or the
    resolution quoted under it, and a short masked link ("Open Ticket #27")
    instead of the raw URL. Every value is escaped; rich-text comment bodies
    are reduced to text first (mail_text.rich_to_email_html), never pasted
    in as markup."""
    no = ticket_no(code) or "Ticket"
    title = f'{escape(no)} "{escape(subject or "")}"'
    parts = []
    if closed_status in ("resolved", "closed"):
        lead = title
        parts.append(f"<p>{lead} has been {closed_status}.</p>")
        if _has_text(resolution_note):
            parts.append(f"<p><b>Resolution:</b> {rich_to_email_html(resolution_note, limit=1500)}</p>")
    if _has_text(comment):
        who = escape(actor_name or "Someone")
        lead = f"{who} replied:" if parts else f"{who} replied on {title}:"
        parts.append(f"<p>{lead}</p><blockquote>{rich_to_email_html(comment, limit=2000)}</blockquote>")
    if not parts:
        return ""
    parts.append(f'<p><a href="{escape(link, quote=True)}">Open {escape(no)}</a></p>')
    return "".join(parts)


def assignment_teams_dm_html(*, code: str, subject: str, link: str,
                             handed_to: str = "", reassigned: bool = False) -> str:
    """An assignment told to the requester BY the assignees (Neil, 10/14) -
    whoever clicked Assign is never in it. `handed_to` = the previous
    assignee saying who has it now; otherwise the new assignee taking it."""
    no = ticket_no(code) or "Ticket"
    title = f'{escape(no)} "{escape(subject or "")}"'
    line = (f"has been reassigned to {escape(handed_to)}" if handed_to
            else "has been reassigned to me" if reassigned
            else "has been assigned to me and is being worked on")
    return f'<p>{title} {line}.</p><p><a href="{escape(link, quote=True)}">Open {escape(no)}</a></p>'


def walkthrough_email(*, property_name: str, property_id: str, actor_name: str, rows: list, audience: str,
                      base_url: str, logo_url: str) -> tuple[str, str]:
    """One email for a whole batch (Property Walkthrough, Neil 10/05; Batch
    Create since Oct 13 2026, when the property became optional): a table of
    its tickets instead of one email per ticket. Requesters open theirs through
    Support (see _ticket_url); the asset manager is sent to the property's
    Open Tickets in Asset Management, which they can open without the Tickets
    grant."""
    n = len(rows)
    s = "s" if n != 1 else ""
    who = actor_name or "A colleague"
    at = f" at {property_name}" if property_name else ""
    heading, intro = {
        "requester": (f"Your {n} Ticket{s}{at} Were Submitted",
                      f"{who} filed these in one batch. Each is its own ticket, and you will hear about each one as it is worked."),
        "assignee": (f"You Were Assigned {n} Ticket{s}{at}",
                     f"Assigned in a batch by {who}."),
        "asset_manager": (f"{n} New Ticket{s}{at}",
                          f"{who} filed these for the property. They show under the property's Maintenance > Open Tickets."),
    }.get(audience, (f"{n} New Ticket{s}{at} to Assign",
                     f"Filed in one batch by {who}. Each needs an owner."))
    th = email_theme.current()
    base = (base_url or "").rstrip("/")
    for_req = audience == "requester"
    linked = audience != "asset_manager"
    trs = "".join(
        "<tr>"
        "<td style='padding:8px 8px 8px 0;border-bottom:1px solid #f0f1f3;font-size:12.5px;white-space:nowrap;font-weight:700'>"
        + (f"<a href='{escape(_ticket_url(base_url, r['id'], for_requester=for_req))}' style='color:#2563eb;text-decoration:none'>"
           f"{escape(ticket_no(r['code']))}</a>" if linked else escape(ticket_no(r["code"])))
        + "</td>"
        f"<td style='padding:8px;border-bottom:1px solid #f0f1f3;font-size:13.5px;color:#1f2937'>{escape(r['subject'])}"
        f"<div style='font-size:12px;color:#6b7280'>{escape(' · '.join(x for x in (r['category'], r['location']) if x))}"
        f"{' · Needs Approval' if r['pending'] else ''}</div></td>"
        "<td style='padding:8px 0 8px 8px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:#374151;white-space:nowrap'>"
        f"{escape(PRIORITY_LABEL.get(r['priority'], r['priority']))}</td>"
        "</tr>" for r in rows)
    if audience == "asset_manager":
        cta_label, cta_url = "View Property Maintenance", (f"{base}/property-asset/tickets:{property_id}" if base else "#")
    elif for_req:
        cta_label, cta_url = "View My Tickets", (f"{base}/support" if base else "#")
    else:
        cta_label, cta_url = "View Tickets", (f"{base}/tickets" if base else "#")
    html = f"""<div style="background:#f4f5f7;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif">
  <table align="center" width="580" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%;background:#ffffff;border-radius:14px;border:1px solid #e5e7eb;border-collapse:separate;overflow:hidden">
    <tr><td style="{th.band()};padding:18px 28px">{th.logo_block(logo_url)}</td></tr>
    <tr><td style="padding:26px 28px 8px">
      <h2 style="margin:0 0 10px;font-size:19px;color:#111827;line-height:1.35">{escape(heading)}</h2>
      <p style="margin:0;font-size:13.5px;line-height:1.6;color:#374151">{escape(intro)}</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:14px 0 8px">{trs}</table>
    </td></tr>
    <tr><td style="padding:8px 28px 28px;text-align:center">
      <a href="{escape(cta_url)}" style="display:inline-block;background:{th.color('#0f3d2e')};color:#ffffff;text-decoration:none;
        font-size:13.5px;font-weight:700;padding:11px 28px;border-radius:8px">{escape(cta_label)}</a>
    </td></tr>
    <tr><td style="border-top:1px solid #e5e7eb;padding:14px 28px;font-size:11.5px;color:#6b7280;line-height:1.5">
      This is an automated notification from the Ticket Management System.{th.footer_lines()}
    </td></tr>
  </table>
</div>"""
    return f"{n} New Ticket{s}{at} - Batch Create", html


# ── Overdue reminders (Oct 15 2026, ticket_overdue.py) ──────────────────────
# One message per person listing every ticket that is due today or past due.
# Each row: {id, code, subject, due (MM/DD/YYYY), late (business days past
# due, 0 = due today), status, assignee (name; the lead's copy only)}.

def _late_text(late: int) -> str:
    if late <= 0:
        return "due today"
    return f"{late} business day{'s' if late != 1 else ''} overdue"


def _overdue_heading(rows: list, audience: str, dept_name: str = "") -> tuple[str, str]:
    n = len(rows)
    s = "s" if n != 1 else ""
    if audience == "lead":
        where = f" in {dept_name}" if dept_name else ""
        return (f"{n} Ticket{s}{where} Past Due",
                f"These ticket{s} are past due and earlier reminders to the assignee went unanswered.")
    if all(r["late"] <= 0 for r in rows):
        return (f"{n} Ticket{s} Due Today", f"These ticket{s} assigned to you are due today and not closed yet.")
    return (f"{n} Ticket{s} Not Closed", f"These ticket{s} assigned to you are due or past due and not closed yet.")


def overdue_teams_html(*, rows: list, audience: str, base_url: str, first_name: str = "",
                       dept_name: str = "") -> str:
    """The Teams chat message: a short greeting, one line per ticket with a
    masked link, and a note that Nexus sent it - it goes out from the
    assignee's manager's account, so it must not read as typed by them."""
    heading, intro = _overdue_heading(rows, audience, dept_name)
    lead_in = f"Hi {escape(first_name)}, {escape(intro[0].lower() + intro[1:])}" if first_name else escape(intro)
    items = []
    for r in rows:
        link = _ticket_url(base_url, r["id"])
        who = f" - assigned to {escape(r['assignee'])}" if audience == "lead" and r.get("assignee") else ""
        items.append(f'<li><a href="{escape(link, quote=True)}">{escape(ticket_no(r["code"]))}</a> '
                     f'"{escape(r["subject"])}" - due {escape(r["due"])}, {_late_text(r["late"])}{who}</li>')
    return (f"<p>{lead_in}</p>"
            f"<ul>{''.join(items)}</ul>"
            f"<p>Please update or close {'them' if len(rows) != 1 else 'it'} in Nexus.</p>"
            f"<p><i>Automatic reminder from Nexus ({escape(heading)})</i></p>")
