"""What's New > Release (Neil, 12/21/2026, release_readiness.py).

  GET /whats-new/release   what is waiting for production and whether it is
                           ready. Super Administrators only (level 5), never an
                           outside guest - a 403, never a 401 (the app reads a
                           401 as a dead sign-in).

Read only: the release itself is merged on GitHub. A sync route on purpose -
GitHub is read in FastAPI's threadpool, off the event loop.
"""
from fastapi import APIRouter, Depends, HTTPException

import release_readiness
from auth import get_current_user

router = APIRouter(prefix="/whats-new", tags=["What's New"])

SUPER_LEVEL = 5


@router.get("/release")
def release(user: dict = Depends(get_current_user)):
    if user.get("external") or (user.get("level") or 0) < SUPER_LEVEL:
        raise HTTPException(403, "Release is for Super Administrators.")
    return release_readiness.readiness()
