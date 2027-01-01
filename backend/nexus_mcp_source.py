"""Where an answer came from (Neil, 12/26/2026: "Any information that comes
out should provide the sources to the mcp so we can back validate any mess
ups"; docs/Nexus-MCP.md, "Sources").

Every tool's answer carries `source`: the place in Nexus a person opens to
see the same thing, when it was read, and whatever pins it down further - the
report, the companies, the period and the book for a figure; the record's own
code for a record. A row that stands for one record carries `ref`
(`<kind>:<id>`, the One Record Reference) or its code, and `open` where it has
an address in the app. Nothing here widens what is read: it only names it.
"""
from __future__ import annotations

from datetime import datetime, timezone


def where(nexus: str, **more) -> dict:
    """`nexus` = the place as the screen reads it ("Accounting > Reports >
    Income Statement"). `more` = what pins the answer down; empty values are
    left out."""
    out = {"nexus": nexus, "readAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    out.update({k: v for k, v in more.items() if v not in (None, "", [], {})})
    return out


def link(view: str, sub: str = "") -> str:
    """The address of a place in the app ("" when the app's address is not known here)."""
    from app_url import app_url
    base = (app_url() or "").rstrip("/")
    if not base or not view:
        return ""
    return f"{base}/{view}" + (f"/{sub}" if sub else "")


# The place each tool reads, for the tools that do not say a finer one themselves
# (routers/nexus_mcp.py stamps it on an answer that carries no `source`).
PLACES = {
    "whoami": "My Profile", "my_work": "Dashboard > My Work", "my_updates": "Tasks > Home > Updates",
    "search_tasks": "Tasks", "get_task": "Tasks", "find_people": "People > Contact Directory",
    "search_tickets": "Tickets", "get_ticket": "Tickets", "ticket_options": "Tickets > New Ticket",
    "search_kb": "Knowledge Base", "get_kb_page": "Knowledge Base", "assistant_usage": "Settings > Audit Log",
    "underwriting_deals": "Finance > Underwriting > Deals", "underwriting_deal": "Finance > Underwriting > Deals",
    "underwriting_packages": "Finance > Underwriting > Received", "underwriting_package_file": "Finance > Underwriting > Received",
    "underwriting_reading_format": "Finance > Underwriting > Received", "underwriting_file_reading": "Finance > Underwriting > Received",
    "list_reviews": "Marketing > Reviews", "get_review": "Marketing > Reviews", "marketing_numbers": "Marketing > Insights",
    "my_schedule": "Workday > My Schedule", "schedule_live": "Shift Planner", "schedule_teams": "Shift Planner",
    "team_schedule": "Shift Planner", "schedule_unshared": "Shift Planner", "schedule_confirmations": "Shift Planner",
    "schedule_who_can_cover": "Shift Planner",
    "approvals_waiting": "Dashboard > Approvals", "facility_numbers": "Operations",
    "task_files": "Tasks", "read_task_file": "Tasks", "ticket_files": "Tickets", "read_ticket_file": "Tickets",
    "my_day": "Tasks > My Day", "who_is_in": "People > Contact Directory", "nexus_status": "What's New > Status",
    "find_notes": "Dashboard > Notes", "get_note": "Dashboard > Notes", "my_time_off": "Workday > Time Off",
    "time_sheet": "Workday > Time Sheet",
    "construction_jobs": "Construction", "construction_job": "Construction", "construction_punch": "Construction > Punch",
    "construction_inspections": "Construction > Permits And Inspections", "construction_daily_logs": "Construction > Daily Logs",
    "find_properties": "Asset Management > Properties", "get_property": "Asset Management", "property_records": "Asset Management > Records",
    "property_dates": "Asset Management > Dates", "teams_places": "Microsoft Teams (the person's own teams and chats)",
}


def stamp(name: str, out):
    """`out` with a `source`, when it is an answer (a dict) that names none itself."""
    if isinstance(out, dict) and "source" not in out and not out.get("preview"):
        out["source"] = where(PLACES.get(name) or "Greens Nexus")
    return out


def task_link(task_id: str) -> str:
    """Where a task opens in the app - the task emails' own address."""
    from app_url import app_url
    from task_mail_templates import _task_url
    url = _task_url(app_url(), task_id)
    return "" if url == "#" else url


def ticket_link(ticket_id: str, for_requester: bool = False) -> str:
    """Where a ticket opens - the desk's Tickets, or Support for whoever raised it (the ticket emails' own rule)."""
    from app_url import app_url
    from ticket_mail_templates import _ticket_url
    url = _ticket_url(app_url(), ticket_id, for_requester=for_requester)
    return "" if url == "#" else url
