"""Exhibit A of the India contractor packet names the role being hired (Neil,
12/24/2026: "Yes use the roles own job description hours and location").

It printed one administrative job for every hire: fixed hours, "Hyderabad",
twelve duties and a list of qualifications. It now prints the position, hours
and place on the person's own offer, and takes the scope from the Job
Description that went out with that offer (an offer is never made without one).

At startup, once, the change becomes the template's new published version; the
one before stays in its history. A template with edits nobody has published, or
whose Exhibit A no longer reads as it did, is left for HR.
"""
import copy
from datetime import datetime, timezone

from models import DocTemplate, NexusSetting

NAME = "HIRING PACKET - Contractor (India)"
MARK = "hr.india_packet_scope_2026_12_24"
SCOPE = ("Contractor will provide the services described in the Job Description for ", "job_title",
         " that Company provided to Contractor with the offer. That Job Description, including its duties, skills and "
         "qualifications, forms part of this Exhibit A.")
HEADS = ("AVAILABILITY", "RESPONSIBILITIES AND DUTIES")


def _words(n) -> str:
    return n.get("text", "") if n.get("type") == "text" else "".join(_words(c) for c in n.get("content") or [])


def _line(like: dict, *parts, hide: bool = False) -> dict:
    """A paragraph in the same type as `like`; every second part is a variable."""
    marks = [m for m in like["content"][0].get("marks") or [] if m.get("type") != "bold"]
    out = {"type": "paragraph", "attrs": {**(like.get("attrs") or {}), "hideEmpty": True if hide else None}, "content": []}
    for i, part in enumerate(parts):
        # The variable is typed, so it prints in the paragraph's own font.
        out["content"].append({"type": "text", "marks": copy.deepcopy(marks), "text": "{{%s}}" % part if i % 2 else part})
    return out


def rewritten(content: dict) -> dict | None:
    """The content with Exhibit A on the role's own terms; None when it does not read as expected."""
    out = copy.deepcopy(content)
    for page in out.get("pages") or []:
        nodes = (page.get("json") or {}).get("content") or []
        at = {h: next((i for i, n in enumerate(nodes) if _words(n).strip() == h), None) for h in HEADS}
        a, r = at[HEADS[0]], at[HEADS[1]]
        if a is None or r is None:
            continue
        hours = next((i for i in range(a + 1, r) if nodes[i].get("type") == "bulletList"), None)
        duties = next((i for i in range(r + 1, len(nodes)) if nodes[i].get("type") == "table"), None)
        if hours is None or duties is None or "Hyderabad" not in _words(nodes[hours]) or "WORK SKILLS" not in _words(nodes[duties]):
            return None
        head = nodes[a]
        nodes[duties] = _line(head, *SCOPE)
        nodes[hours:hours + 1] = [_line(head, "Position: ", "job_title"),
                                  _line(head, "Working Hours: ", "work_schedule", hide=True),
                                  _line(head, "Work Location: ", "work_location", hide=True)]
        return out
    return None


def apply_once(db) -> str | None:
    """"changed", or why it was left; None when already done or there is no such template. Commits."""
    from routers.documents import _has_unpublished_changes, _publish
    if db.get(NexusSetting, MARK):
        return None
    t = db.query(DocTemplate).filter(DocTemplate.name == NAME, DocTemplate.status == "active").first()
    if t is None:
        return None
    now = datetime.now(timezone.utc).isoformat()
    new = rewritten(t.content or {}) if t.published_version and not _has_unpublished_changes(t) else None
    if new is not None:
        t.content, t.version = new, (t.version or 1) + 1
        t.updated_by, t.updated_at = "neil@greensglobal.com", now
        _publish(db, t, t.updated_by, "Exhibit A uses the role's own job description, hours and location")
    db.add(NexusSetting(key=MARK, value=now if new is not None else "left", updated_by="nexus", updated_at=now))
    db.commit()
    return "changed" if new is not None else "left as it is"
