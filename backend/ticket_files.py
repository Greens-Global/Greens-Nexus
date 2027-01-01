"""Which files on a ticket are the desk's own (Neil, 12/06/2026: what the work
cost is not on the ticket for all; an internal note never leaves the desk).

An attachment row is on the ticket, not on the reply it came with. Since
`TaskAttachment.internal` a file says so itself when it is added; an older one
is worked out from what is around it: a file an internal note shows or links
to, a file a deleted internal note may have carried, and a maintenance record's
invoice (it names the cost).

ONE rule, read by the ticket's Attachments (routers/tickets.py) and by the
Nexus MCP (nexus_mcp_files.py). Who may see a desk file is the caller's to ask
(tickets._sees_internal / _sees_cost).
"""
from __future__ import annotations

import html
import json
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote

from sqlalchemy.orm import Session

import models


def of(a) -> dict:
    """An attachment row as plain values - what `desk_side`'s test reads, and
    what the Nexus MCP lists."""
    return {"id": a.id, "name": a.name or "", "raw": a.kind or "other", "url": a.url or "", "size": a.size or "",
            "by": (a.added_by or "").lower(), "at": a.added_at or "", "internal": bool(getattr(a, "internal", False))}


def _when(s):
    try:
        d = datetime.fromisoformat((s or "").replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def desk_side(db: Session, t):
    """A test for "this file is the desk's", for the files of ticket `t`:
    `test({"url", "by", "at", "internal"?}) -> bool` (`of` makes one from a
    row; `by` is a lower-case email, `at` an ISO moment). Three reads for
    the ticket, none per file."""
    from routers import tickets
    C, A, M = models.TaskComment, models.TaskActivity, models.TicketMaintenanceRecord
    notes = [unquote(html.unescape(c.body or "")) for c in
             db.query(C).filter(C.task_id == t.id, C.internal.is_(True)).all()]
    invoices = {r.doc_url for r in db.query(M.doc_url).filter(M.ticket_id == t.id).all() if r.doc_url}
    gone = []                      # (author, when it was written) of each deleted internal note
    for a in db.query(A).filter(A.entity_kind == "ticket", A.entity_id == t.id, A.type == "comment_deleted").all():
        if tickets._is_internal_activity(a.detail):
            d = json.loads(a.detail)
            gone.append(((d.get("author") or "").lower(), _when(d.get("createdAt"))))

    def needle(url: str) -> str:
        from routers import files as F
        parsed = F.parse_public_url(url)
        return unquote("/".join(parsed) if parsed else url)

    def test(f: dict) -> bool:
        if f.get("internal"):
            return True
        if f["url"] in invoices or (f["url"] and any(needle(f["url"]) in n for n in notes)):
            return True
        # A deleted note's pictures stay on the ticket and nothing ties them to it: what its author
        # added in the day before it (a reply's files go up while it is written) cannot be told apart.
        at = _when(f["at"])
        return any(who and f["by"] == who and (at is None or note is None
                                       or note - timedelta(days=1) <= at <= note + timedelta(minutes=10))
                   for who, note in gone)
    return test
