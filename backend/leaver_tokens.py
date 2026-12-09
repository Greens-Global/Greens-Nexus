"""A person who leaves keeps no way in (12/09/2026).

Offboard already ends their Nexus sign-in sessions (bff_session) and the
identity gate refuses their next Microsoft sign-in (auth.apply_external_policy,
`left`). The other doors are tokens that never pass that gate: a Build Token
(dev_notes), a Nexus MCP token (nexus_mcp), a desktop-agent enrollment
(agent_devices), and an Act As session THEY started (the actor's identity rides
their own bearer, which is already dead, but the row is ended too so nothing
can pick it up). `revoke_all` closes every one at Offboard; `has_left` is the
same "every People row says Left" answer auth uses, for the token resolvers.

An Act As session running ON the leaver stays the actor's to end (CLAUDE.md,
"A person who left cannot sign in")."""
from datetime import datetime, timezone

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import models


def has_left(email: str) -> bool:
    """True when the address belongs to someone who left (every People row
    Left), or to an outside guest whose access is no longer active - the
    identity gate's own record (auth._external_record, cached 60 seconds and
    cleared by Offboard)."""
    import auth
    em = (email or "").strip().lower()
    if not em:
        return False
    rec = auth._external_record(em)
    if rec is None:
        return False
    if rec.get("external"):
        return (rec.get("status") or "active") not in ("active", "staged")
    return bool(rec.get("left"))


def revoke_all(db: Session, email: str) -> dict:
    """End every token and Act As session that is the leaver's own, and
    commit (the Act As cache is cleared only once the end is saved, so no
    request in between can cache the old answer). Returns the counts."""
    em = (email or "").strip().lower()
    out = {"buildTokens": 0, "mcpTokens": 0, "agentDevices": 0, "actAsSessions": 0}
    if not em:
        return out
    now = datetime.now(timezone.utc).isoformat()
    out["buildTokens"] = (db.query(models.DevNoteToken)
                          .filter(func.lower(models.DevNoteToken.email) == em,
                                  or_(models.DevNoteToken.revoked_at == "", models.DevNoteToken.revoked_at.is_(None)))
                          .update({"revoked_at": now}, synchronize_session=False))
    out["mcpTokens"] = (db.query(models.NexusMcpToken)
                        .filter(func.lower(models.NexusMcpToken.email) == em,
                                or_(models.NexusMcpToken.revoked_at == "", models.NexusMcpToken.revoked_at.is_(None)))
                        .update({"revoked_at": now}, synchronize_session=False))
    # A computer enrolled to them stops checking in; a shared PC they were
    # merely clocked in on lets them go and keeps working for the others.
    out["agentDevices"] = (db.query(models.AgentDevice)
                           .filter(func.lower(models.AgentDevice.employee_email) == em,
                                   or_(models.AgentDevice.revoked == 0, models.AgentDevice.revoked.is_(None)))
                           .update({"revoked": 1}, synchronize_session=False))
    (db.query(models.AgentDevice)
     .filter(func.lower(models.AgentDevice.active_email) == em)
     .update({"active_email": "", "active_session_id": ""}, synchronize_session=False))
    ended = [r.id for r in db.query(models.ActAsSession.id)
             .filter(func.lower(models.ActAsSession.real_email) == em,
                     or_(models.ActAsSession.ended_at == "", models.ActAsSession.ended_at.is_(None))).all()]
    if ended:
        (db.query(models.ActAsSession).filter(models.ActAsSession.id.in_(ended))
         .update({"ended_at": now}, synchronize_session=False))
    db.commit()
    if ended:
        try:
            import act_as
            for sid in ended:
                act_as.invalidate_session_cache(sid)
        except Exception:   # noqa: BLE001 - the cache lapses on its own in seconds
            pass
    out["actAsSessions"] = len(ended)
    return out
