"""The Nexus Map's two server reads (What's New > Map; Neil, 12/09/2026).

  GET /nexus-map/pulls    the pull requests open on GitHub and the modules
                          each touches - "Being Built" on the map. Anyone
                          inside the company; never an outside guest (the map
                          names every module). `detail` says whether THIS
                          caller may open Under the Hood, so the screen asks
                          for it only then.
  GET /nexus-map/detail   Under the Hood: server files, routes, tables and why
                          two modules are tied. IT only (nexus_map.may_see_detail:
                          an Administrator and above, or the Build Mode grant).

Both are sync routes on purpose: GitHub and the file are read in FastAPI's
threadpool, off the event loop. The rules are in backend/nexus_map.py.
"""
from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.orm import Session

import nexus_map
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/nexus-map", tags=["Nexus Map"])


def _inside(user: dict) -> dict:
    if (user or {}).get("external"):
        raise HTTPException(404, "Not found")
    return user


@router.get("/pulls")
def open_pulls(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _inside(user)
    answer = dict(nexus_map.open_pulls())
    answer["detail"] = bool(nexus_map.may_see_detail(user, db) and nexus_map.detail_bytes())
    return answer


@router.get("/detail")
def under_the_hood(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _inside(user)
    if not nexus_map.may_see_detail(user, db):
        # A 403, never a 401: the app reads a 401 as a dead sign-in.
        raise HTTPException(403, "Under the Hood is for the IT team.")
    raw = nexus_map.detail_bytes()
    if raw is None:
        return {"available": False}
    # The file as the deploy wrote it: no second walk over a quarter megabyte.
    return Response(content=raw, media_type="application/json", headers={"Cache-Control": "private, no-store"})
