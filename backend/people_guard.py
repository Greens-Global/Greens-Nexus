"""Two refusals People shares (People review, 12/29/2026): what is never done
through Act As, and who a People editor may act on. One place, so the routes
that reach past People - pay, Account Type, a status change with its
Microsoft 365 steps, Offboard - ask the same question in the same words.

Both raise a 403 - never a 401, which the app reads as a dead sign-in
(lib/session401.js)."""
from fastapi import HTTPException


def refuse_acting(user: dict, what: str) -> None:
    """403 while the caller is acting as someone (Neil, 12/29/2026: pay, a person's own
    record and a Microsoft account are not opened through Act As - the rule Passwords
    already has). `what` starts the sentence: "Pay", "Provision"."""
    if (user or {}).get("acting_as"):
        raise HTTPException(403, f"{what} is not available while acting as someone.")


def refuse_above(db, user: dict, emp, doing: str) -> None:
    """Who a People editor may act on (Neil, 12/29/2026), the mailbox export's rule
    (routers/hr.py `_assert_may_export`) for the other things that reach past People:
    Account Type, status with its Microsoft 365 steps, Offboard. A Super Administrator
    acts on anyone but themselves; everyone else never on someone ABOVE their own tier,
    never on an Administrator or a Super Administrator, and never on themselves.
    `doing` finishes the sentence: "offboard", "change the status of"."""
    import auth   # here, not at the top: auth is imported by nearly everything
    theirs_email = (getattr(emp, "work_email", "") or "").strip().lower()
    # Under Act As the caller is two people: the one acted as and the real one.
    me = {str((user or {}).get(k) or "").strip().lower() for k in ("email", "real_email")} - {""}
    if theirs_email and theirs_email in me:
        raise HTTPException(403, f"You can't {doing} your own record - ask another administrator.")
    mine = int((user or {}).get("level", 0) or 0)
    if mine >= auth._LEVELS["owner"]:
        return
    theirs = auth.level_for(theirs_email, db)
    if theirs > mine or theirs >= auth._LEVELS["administrator"]:
        raise HTTPException(403, f"Only a Super Administrator can {doing} someone above your tier "
                                 "or an Administrator.")


def refuse_email_change(db, user: dict, emp) -> None:
    """403 when the caller may not change this person's work email (People review,
    01/01/2027). The tier, the Access Groups and the access limits follow the
    address (routers/hr.py `move_access_to_email`), so changing it hands all of
    them to whoever signs in with the new one: refuse_above's rule, and a member
    of a Super Administrators group counts as one whatever their tier says."""
    import auth
    refuse_above(db, user, emp, "change the work email of")
    theirs = (getattr(emp, "work_email", "") or "").strip().lower()
    if (theirs and int((user or {}).get("level", 0) or 0) < auth._LEVELS["owner"]
            and auth.is_global_admin({"email": theirs, "level": 0}, db)):
        raise HTTPException(403, "Only a Super Administrator can change the work email of a member of a "
                                 "Super Administrators group.")
