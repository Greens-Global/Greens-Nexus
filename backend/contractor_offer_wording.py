"""The contractor offer letter never calls a contractor an employee, once
(Neil, 12/24/2026: it "should not say employee signature and employment terms").

The live letter is a Documents template HR wrote, so its words are fixed there:
at startup, once, in the templates a contractor's offer uses. The change is a new
version, published, with the old one kept in the template's history. Only these
phrases (and "Salary", which is a contractor's Fee); a letter with edits nobody has published is left for HR, never
published by this. HR edits it freely afterwards.
"""
import copy
from datetime import datetime, timezone

from models import DocTemplate, HrPacketSetting, NexusSetting

MARK = "hr.contractor_offer_wording_2026_12_24"
WORDS = (("Employee Signature", "Contractor Signature"), ("standard employment terms", "standard engagement terms"),
         ("Salary:", "Fee:"))


def reworded(node):
    if isinstance(node, list):
        return [reworded(n) for n in node]
    if not isinstance(node, dict):
        return node
    out = {k: reworded(v) for k, v in node.items()}
    if out.get("type") == "text" and isinstance(out.get("text"), str):
        for old, new in WORDS:
            out["text"] = out["text"].replace(old, new)
    return out


def apply_once(db) -> dict | None:
    """{"changed": [names], "left": [names]}, or None when already done. Commits."""
    from routers.documents import _has_unpublished_changes, _publish
    if db.get(NexusSetting, MARK):
        return None
    out, now = {"changed": [], "left": []}, datetime.now(timezone.utc).isoformat()
    ids = []
    for s in db.query(HrPacketSetting).filter(HrPacketSetting.event == "offer", HrPacketSetting.worker_type == "contractor").all():
        if not s.archived_at:
            ids += [t for t in [*(s.doc_template_ids or []), s.template_id] if t and t not in ids]
    for tid in ids:
        t = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
        if t is None or t.status != "active":
            continue
        new = reworded(copy.deepcopy(t.content or {}))
        if new == t.content:
            continue
        if not t.published_version or _has_unpublished_changes(t):
            out["left"].append(t.name)
            continue
        t.content, t.version = new, (t.version or 1) + 1
        t.updated_by, t.updated_at = "neil@greensglobal.com", now
        _publish(db, t, t.updated_by, "Contractor wording")
        out["changed"].append(t.name)
    db.add(NexusSetting(key=MARK, value=now, updated_by="nexus", updated_at=now))
    db.commit()
    return out
