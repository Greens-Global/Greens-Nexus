"""Ready-made commands on the Nexus MCP server (Neil, 12/26/2026: "Ready-made
commands ... seem good to do now"; docs/Nexus-MCP.md, "Ready-Made Commands").

MCP calls them prompts: an assistant that supports them (Claude does) lists
them where the person picks what to do, and a pick hands the assistant the
words below. They hold no access of their own - each is only a way of asking
for tools the person already has, so a command whose tools they lack is not
offered. Nothing here calls anybody or spends anything.
"""
from __future__ import annotations

_DATES = ("Say dates as MM/DD/YYYY and times as 12-hour AM/PM, in the person's own time zone (whoami gives it). "
          "Keep it short: plain sentences, no tables unless asked.")
_ASK = "Change nothing in Nexus unless the person asks; when a tool answers with a preview, show it and wait for their yes."

PROMPTS = [
    {"name": "morning_brief", "title": "Morning Brief", "needs": {"my_work"},
     "description": "What is yours to do today in Nexus, what changed since yesterday and what is waiting on you.",
     "arguments": [],
     "text": "Give me my morning brief from Nexus. Call whoami for my time zone and today's date, my_work for what is mine "
             "to do, and my_updates (days 1) for what other people changed or asked of me since yesterday. If my_schedule "
             "is available, add today's shift. Then tell me, in this order: what is waiting on me (asks, tickets that "
             "need my reply), what is overdue, what is due today, and anything due this week worth starting. Name each "
             f"task or ticket by its code. {_DATES} {_ASK}"},
    {"name": "weekly_review", "title": "Weekly Review", "needs": {"my_work", "search_tasks"},
     "description": "The week behind and the week ahead: what moved, what slipped, what is due next.",
     "arguments": [],
     "text": "Run my weekly review from Nexus. Call whoami, my_updates (days 7), my_work, and search_tasks with assignee "
             "\"me\" and state \"completed\" for what I finished. Tell me what I finished this week, what other people "
             "moved on my tasks, what slipped (overdue, with how late), and what is due in the next 7 days. End with the "
             f"three things I should do first on Monday and why. {_DATES} {_ASK}"},
    {"name": "triage_my_tickets", "title": "Triage My Tickets", "needs": {"search_tickets"},
     "description": "The tickets waiting on you or on nobody, oldest first, with a next step for each.",
     "arguments": [],
     "text": "Triage my tickets in Nexus. Call search_tickets with queue \"needs_reply\", then queue \"mine\", then queue "
             "\"unassigned\". For each ticket that needs a reply, read it with get_ticket and suggest the reply or the "
             "next step in one or two lines. List the unassigned ones with who I might assign them to if I may assign. "
             f"{_DATES} {_ASK} Draft replies for me to approve; send none by yourself."},
    {"name": "file_a_ticket", "title": "File a Ticket", "needs": {"file_ticket"},
     "description": "Describe a problem and it is filed with the right team, topic and property.",
     "arguments": [{"name": "problem", "description": "What is wrong, in your own words.", "required": True}],
     "text": "File a ticket in Nexus about this: {problem}\n\nFirst call nexus_status (if it is available) in case it is "
             "already reported - if it is, tell me instead of filing. Then call ticket_options and pick the team, topic "
             "and kind that fit; if it is about a property, find it with ticket_options' property words. Write a clear "
             "subject and a description with what happened, where, and what I already tried, using only what I told "
             f"you - ask me for anything missing. Show me the preview from file_ticket and wait for my yes. {_DATES}"},
    {"name": "post_release_note", "title": "Post a Release Note", "needs": {"post_to_teams", "teams_places"},
     "description": "Write up what changed and post it to a Teams channel as you, after you approve it.",
     "arguments": [{"name": "what_changed", "description": "What changed, or the pull request to describe.", "required": True},
                   {"name": "where", "description": "The Teams channel or chat (default: ask).", "required": False}],
     "text": "Post a release note to Teams as me about this: {what_changed}\n\nWhere: {where}\n\nFind the place with "
             "teams_places (ask me if it is not clear which). Write it like a What's New update: the kind of change (New "
             "Feature, Improvement or Bug Fix), a plain title, one or two short lines on what changed for people and "
             "where it is in Nexus, and the pull request number if there is one. Plain words, no jargon. Show me the "
             "preview from post_to_teams and post only after my yes."},
    # Round four (Neil, 12/26/2026): asking the data, with where each figure came from.
    {"name": "month_in_numbers", "title": "Month in Numbers", "needs": {"accounting_income_statement"},
     "description": "Last month's income statement against the month before, with what moved most and where to check it.",
     "arguments": [{"name": "company", "description": "A company's name or code (default: every company you may read).",
                    "required": False}],
     "text": "Give me last month in numbers from Nexus Accounting. Company: {company}\n\nCall accounting_entities if a "
             "company is named, to get its code. Call accounting_income_statement with period \"last_month\" and compare "
             "\"prior_period\". Tell me revenue, operating expenses and net income against the month before, then the five "
             "accounts that moved most, each with its account number. For the largest one, call accounting_account_lines "
             "and name the entries behind it. Use only the figures the tools return - work nothing out beyond a "
             "difference, and say when a figure is one you worked out. End with a Sources line: the report, the "
             f"companies, the dates and the book, exactly as each answer's `source` gives them. {_DATES} {_ASK}"},
    {"name": "facility_check", "title": "Facility Check", "needs": {"ops_rent_roll"},
     "description": "One facility at a glance: how full it is, rent against street rate, past due and recent move-ins.",
     "arguments": [{"name": "facility", "description": "The facility's name.", "required": True}],
     "text": "Give me a check on this facility from Nexus Operations: {facility}\n\nCall ops_rent_roll, ops_delinquency "
             "and ops_activity (months 3) for it, and ops_rates if I may. Tell me how full it is, the unit types furthest "
             "below street rate, what is past due by how late, and move-ins against move-outs. Never name a tenant. Use "
             "only the figures the tools return and end with a Sources line: the report and how old the Cubby data is, "
             f"as each answer's `source` gives them. {_DATES} {_ASK}"},
    # Neil, 12/29/2026: one ask and one yes - a manager on the phone to the person who said they can come in.
    {"name": "fill_a_shift", "title": "Fill a Shift", "needs": {"schedule_add_shifts", "schedule_share"},
     "description": "Put someone on a shift, or find who can cover one, and let them know after your yes.",
     "arguments": [{"name": "shift", "description": "Who, which day, the hours and where - for example \"Maria, Friday 8 to "
                                                    "4 at Riverside\". Leave the person out to see who can cover it.",
                    "required": True}],
     "text": "Fill this shift in the Nexus Shift Planner: {shift}\n\nCall whoami for today's date in my time zone, so the "
             "day I named is the right date. If I named nobody, call schedule_who_can_cover for that day and hours and tell "
             "me who is free, the most suitable first, with the hours each already has that week and any warning - then "
             "wait for me to pick. Never say or guess why somebody is off. Once there is a person, call "
             "schedule_add_shifts once: a first name is enough for someone on my teams, the hours with their AM or PM, and "
             "the jobsite if I named one. If an open shift that is still a draft is there for it, fill that one instead "
             "with schedule_change_shift and move_to_person; one the team already sees is filled in Nexus, so tell me. "
             "That is a draft: nobody has been told. The answer carries "
             "`shareNext`. Show me its preview - the shift with its note and break, everyone who will be told, any "
             "shift request it cancels and every warning - in a line or two and "
             "ask for my yes. If it needs a reason, ask me for it in my own words. Only after my yes, call schedule_share "
             f"with exactly the arguments and the confirm code it gave. If I say no, call undo_last. {_DATES}"},
]
BY_NAME = {p["name"]: p for p in PROMPTS}


def listed(tool_names: set) -> list:
    """The commands this connection is offered: those whose tools it has."""
    return [{k: p[k] for k in ("name", "title", "description", "arguments")}
            for p in PROMPTS if p["needs"] <= tool_names]


def get(name: str, arguments: dict, tool_names: set) -> dict | None:
    """The words of one command with its blanks filled, else None (unknown, or its tools are not this connection's)."""
    p = BY_NAME.get(name)
    if p is None or not p["needs"] <= tool_names:
        return None
    text = p["text"]
    for a in p["arguments"]:
        value = arguments.get(a["name"]) if isinstance(arguments, dict) else None
        value = value.strip() if isinstance(value, str) else ""
        if a["required"] and not value:
            raise ValueError(f"{a['name']} is required")
        text = text.replace("{" + a["name"] + "}", value[:4000] or "(not said - ask me)")
    return {"description": p["description"], "messages": [{"role": "user", "content": {"type": "text", "text": text}}]}
