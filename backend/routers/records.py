"""Record references (Neil, 12/05/2026 - One Record Reference).

Two reads over the ONE list of record kinds (backend/record_kinds.py):

  GET /records/search?q=&kinds=&limit=   the records a few words find, grouped
                                         by kind - the header search and the
                                         [[ picker.
  GET /records/resolve?refs=a,b          each ref as its record is now, for
                                         someone who may open it - a From
                                         line, a chip's name.

Any signed-in person may call both: every kind answers through its own
module's access rule, so a route gate here would only be a second rule. A
record the caller could not open in its module is never found or named, and
the answer never says why one is missing.
"""
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

import record_kinds
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/records", tags=["Records"])


def _list(text: str) -> list:
    return [x.strip() for x in (text or "").split(",") if x.strip()]


@router.get("/search")
def search_records(q: str = "", kinds: str = "", limit: int = 5,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A sync route on purpose: the vendor kind reads the accounting app, and
    FastAPI runs this in the threadpool, off the event loop."""
    want = [k for k in _list(kinds) if k in record_kinds.KINDS]
    return {"groups": record_kinds.search(db, user, q, want or None, limit)}


@router.get("/resolve")
def resolve_records(refs: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return {"records": record_kinds.resolve(db, user, _list(refs))}


@router.get("/kinds")
def list_kinds(user: dict = Depends(get_current_user)):
    """The list itself: what a kind is called, and whether words find it."""
    return {"kinds": [{"key": k.key, "label": k.label, "plural": k.plural, "finds": k.find is not None}
                      for k in record_kinds.KINDS.values()]}
