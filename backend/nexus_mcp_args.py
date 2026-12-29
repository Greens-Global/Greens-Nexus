"""What an assistant sent, put into the shape the tool asked for (12/28/2026).

ChatGPT and Claude fill a tool's arguments a little differently: a blank or a
null for something left out, "10" for 10, "High" for "high", one email where a
list was asked for, 12/28/2026 for 2026-12-28, task_id where the tool says id.
Each used to be refused, and the assistant guessed again. `tidy` puts right only
what can be read ONE way; everything else is left as it came, for the tool's own
check to refuse in words. It never fills a blank in and never drops a word."""
from __future__ import annotations

import json
import re

_ISO = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$")
_US = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")
# The same thing by another tool's name for it.
_SAME = ({"id", "task_id"}, {"id", "ticket_id"}, {"project", "project_id"}, {"query", "q"}, {"query", "search"},
         {"due_on", "due_date"}, {"start_on", "start_date"}, {"text", "message"}, {"text", "body"}, {"text", "comment"},
         {"assignee_emails", "assignees"}, {"assignee", "assignee_email"}, {"subject", "title"}, {"confirm", "confirm_code"},
         {"start", "start_date"}, {"end", "end_date"}, {"entities", "entity"})
# Asked for once and never used: a published tool list an assistant still holds may send it.
_IGNORED = {"tz_offset_min"}
_LISTS = re.compile(r"(emails?|ids|people|collaborators)$")


def _is_day(rule: dict) -> bool:
    return r"\d{4}-\d{2}-\d{2}" in (rule.get("pattern") or "") or (rule.get("description") or "").startswith("YYYY-MM-DD")


def _day(text: str) -> str:
    t = text.strip()
    if m := _ISO.match(t):
        return m.group(1)
    if m := _US.match(t):                     # how Nexus writes a day everywhere: MM/DD/YYYY
        return f"{m.group(3)}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
    return text


def _blank_is_nothing(rule: dict) -> bool:
    """A blank means "left out", unless the tool gives a blank a meaning of its own (take the assignee off)."""
    kind = rule.get("type")
    if kind != "string":
        return kind in ("integer", "boolean", "array", "object")
    return rule.get("minLength", 0) > 0 or "enum" in rule or ("pattern" in rule and not re.match(rule["pattern"], ""))


def _value(key: str, rule: dict, v):
    kind = rule.get("type")
    if kind == "string":
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            v = str(int(v)) if isinstance(v, float) and v.is_integer() else str(v)
        elif isinstance(v, list) and all(isinstance(x, str) for x in v):
            v = ", ".join(v)
        if isinstance(v, str):
            if "enum" in rule and v not in rule["enum"]:
                word = re.sub(r"[\s-]+", "_", v.strip().lower())
                v = next((e for e in rule["enum"] if e.lower() == word), v)
            elif _is_day(rule):
                v = _day(v)
    elif kind == "integer":
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        elif isinstance(v, str) and re.fullmatch(r"\s*-?\d{1,9}(\.0+)?\s*", v):
            v = int(float(v))
        if key == "limit" and isinstance(v, int) and not isinstance(v, bool) and v > rule.get("maximum", v):
            v = rule["maximum"]               # "as many as you can": the most one answer holds, and it says how many there are
    elif kind == "boolean":
        if isinstance(v, str) and v.strip().lower() in ("true", "false", "yes", "no"):
            v = v.strip().lower() in ("true", "yes")
    elif kind == "array":
        if isinstance(v, str):
            got = None
            if v.strip().startswith("["):
                try:
                    got = json.loads(v)
                except ValueError:
                    got = None
            v = got if isinstance(got, list) else \
                [x.strip() for x in re.split(r"[,;]", v) if x.strip()] if _LISTS.search(key) else [v]
        elif isinstance(v, dict) and (rule.get("items") or {}).get("type") == "object":
            v = [v]
        if isinstance(v, list):
            item = rule.get("items") or {}
            v = [_value(key, item, x) for x in v]
    elif kind == "object" and isinstance(v, str) and v.strip().startswith("{"):
        try:
            v = json.loads(v)
        except ValueError:
            pass
    if kind == "object" and isinstance(v, dict) and rule.get("properties"):
        v = tidy(rule, v)
    return v


def tidy(schema: dict, args: dict) -> dict:
    """`args` as `schema` asks for them, where there is only one way to read them."""
    props, out = schema["properties"], {}
    for key, v in args.items():
        if key not in props:
            if key in _IGNORED:
                continue
            names = {n for pair in _SAME if key in pair for n in pair if n in props and n not in args}
            if len(names) != 1:
                out[key] = v
                continue
            key = names.pop()
        rule = props[key]
        if v is None or (isinstance(v, str) and not v.strip() and _blank_is_nothing(rule)):
            continue                          # left out (a required one is then said to be missing, by name)
        out[key] = _value(key, rule, v)
    return out


def unknown(key: str, schema: dict) -> str:
    """Which argument is not one of the tool's, and which are."""
    takes = [k for k in schema["properties"] if k != "confirm"]
    return f"Unknown argument {str(key)[:60]}. This tool takes: {', '.join(takes) or 'no arguments'}."


def bad_form(key: str, rule: dict) -> str:
    """A value in the wrong form, said so the next try can be right."""
    if _is_day(rule):
        return f"{key} must be a date written YYYY-MM-DD"
    return f"{key} must be {rule.get('description') or 'in the right form'}"
