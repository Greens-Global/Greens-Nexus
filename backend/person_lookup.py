"""The caller's OWN People record, by their work email (People review, 01/01/2027).

A rehire can have two rows under one address: the old one that left and the one
that works here now. Workday used to take whichever the database gave first, so
a new emergency contact could be saved on the record nobody reads any more. ONE
lookup for every "my record" route: the row that has not left, the newest first;
someone whose only row has left still gets that one.
"""
from sqlalchemy import func

from models import NexusEmployee


def own_record(db, email: str, lock: bool = False):
    """Their NexusEmployee row, or None. `lock` reads it FOR UPDATE. Someone
    removed from Nexus is never found (the soft-delete hook in database.py)."""
    em = (email or "").strip().lower()
    if not em:
        return None
    q = (db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em)
         .order_by(NexusEmployee.created_at.desc(), NexusEmployee.id))
    rows = (q.with_for_update() if lock else q).all()
    return next((r for r in rows if (r.status or "") != "offboarded"), rows[0] if rows else None)
