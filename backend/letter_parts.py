"""The parts of a letter that must keep matching the person's profile (Pranshu,
12/29/2026: "the values which we put will get reflected in the employee profile").

HR's form is what changes a profile; the letter only prints the same values. So
whoever edits a letter's words may change everything but these: the name, the
role, the date and the pay each stay in the letter when it had them. Used by Edit
Letter (routers/documents.py) and by a letter reworded for one person
(hr_life_events.own_wording_save).
"""
import copy
from datetime import datetime, timezone
from types import SimpleNamespace

from models import DocTemplate, HrPacketSetting, NexusSetting

# (what HR reads, the variables that print it) - one of them is enough.
PARTS = (("name", ("full_name", "first_name", "last_name")),
         ("role", ("job_title", "new_title", "new_role", "change_line")),
         ("date", ("effective_date", "start_date", "last_day")),
         ("pay", ("salary", "pay_change_line")))

MARK = "hr.raise_letter_date_2026_12_29"
OLD_WORDS = "starting the next pay period"


def tokens_of(content) -> set:
    from routers.documents import _template_tokens
    return set(_template_tokens(SimpleNamespace(content=content)))


def parts_of(tokens) -> list:
    """The parts a letter prints: [{label, tokens}] - what an edit must keep."""
    return [{"label": label, "tokens": list(group)} for label, group in PARTS if set(group) & set(tokens)]


def dropped(before, after) -> list:
    """The parts the letter printed and no longer does."""
    now = set(after)
    return [p["label"] for p in parts_of(before) if not now & set(p["tokens"])]


def refusal(labels: list) -> str:
    return (f"The {' and the '.join(labels)} must stay in the letter - Nexus fills "
            f"{'it' if len(labels) == 1 else 'them'} in, so the letter and the profile say the same.")


def with_date(content: dict) -> tuple:
    """(content, changed): "starting the next pay period" becomes "effective
    <the date HR enters>" - the profile always used that date."""
    changed = False

    def walk(node):
        nonlocal changed
        if isinstance(node, list):
            out = []
            for n in node:
                text = n.get("text") if isinstance(n, dict) else None
                if isinstance(text, str) and OLD_WORDS in text:
                    before, after = text.split(OLD_WORDS, 1)
                    out += [{**n, "text": before + "effective "},
                            {"type": "mergeField", "attrs": {"token": "effective_date"}},
                            *([{**n, "text": after}] if after else [])]
                    changed = True
                else:
                    out.append(walk(n))
            return out
        return {k: walk(v) for k, v in node.items()} if isinstance(node, dict) else node

    return walk(copy.deepcopy(content or {})), changed


def apply_once(db) -> dict | None:
    """Each promotion packet's letter prints its effective date. {"changed",
    "left"} by name, or None when already done. A letter with edits nobody has
    published, or in other words, is left for HR. Commits."""
    from routers.documents import _has_unpublished_changes, _publish
    if db.get(NexusSetting, MARK):
        return None
    out, now, seen = {"changed": [], "left": []}, datetime.now(timezone.utc).isoformat(), set()
    for s in db.query(HrPacketSetting).filter(HrPacketSetting.event == "promotion", HrPacketSetting.engine == "documents").all():
        tid = (s.doc_template_ids or [None])[0]
        t = db.query(DocTemplate).filter(DocTemplate.id == tid).first() if tid and not s.archived_at and tid not in seen else None
        if t is None:
            continue
        seen.add(tid)
        if "effective_date" in tokens_of(t.content):
            continue
        content, changed = with_date(t.content)
        if not changed or t.status != "active" or not t.published_version or _has_unpublished_changes(t):
            out["left"].append(t.name)
            continue
        t.content, t.version = content, (t.version or 1) + 1
        t.updated_by, t.updated_at = "nexus", now
        _publish(db, t, "nexus", "Prints the effective date HR enters")
        out["changed"].append(t.name)
    db.add(NexusSetting(key=MARK, value=now, updated_by="nexus", updated_at=now))
    db.commit()
    return out
