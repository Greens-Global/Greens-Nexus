"""Who used a company computer, and when (shared computers, 12/11/2026).

A clock-in - or a break's end - that pairs with the desktop agent keeps the
PC on its punch (`time_punches.device_id`). A session on a PC runs from that
punch to the person's clock-out, or to the break they took before pairing at
another PC. The same person coming back to the same PC (after a break, or a
second clock-in with nobody else in between) is ONE continuous session.
People exempt from monitoring are never captured and are left out here too.
History starts with the release: older punches carry no PC.
"""
from datetime import datetime, timedelta, timezone

from models import AgentDevice, NexusEmployee, TimePunch, TimeScreenshot

_BIND_KINDS = ("in", "break_end")
_SESSION_CAP_H = 24   # a session never runs past this from its start (a lost clock-out)


def _parse(at: str):
    try:
        t = datetime.fromisoformat((at or "")[:19])
    except ValueError:
        return None
    return t.replace(tzinfo=timezone.utc)


def _end_of(punches: list, start_idx: int, device_id: str):
    """(end punch or None, closed automatically?) for the session that starts at
    punches[start_idx]. Ends at the clock-out, or at the break before a pairing
    on another PC; a break that ends unpaired or back on this PC continues it."""
    for i in range(start_idx + 1, len(punches)):
        p = punches[i]
        if p.kind == "out":
            return p, (p.source or "") == "auto_eod"
        if p.kind in _BIND_KINDS and (p.device_id or "") not in ("", device_id):
            prev = punches[i - 1]
            return (prev if prev.kind == "break_start" else p), False
    return None, False


def _raw_sessions(db, device_id: str, day: str, is_exempt) -> list:
    binds = (db.query(TimePunch)
             .filter(TimePunch.device_id == device_id, TimePunch.voided == 0,
                     TimePunch.kind.in_(_BIND_KINDS), TimePunch.local_date == day)
             .order_by(TimePunch.at).all())
    rows, exempt = [], {}
    for b in binds:
        email = b.employee_email
        if email not in exempt:
            exempt[email] = bool(is_exempt(db, email))
        start = _parse(b.at)
        if exempt[email] or start is None:
            continue
        cap = (start + timedelta(hours=_SESSION_CAP_H)).strftime("%Y-%m-%dT%H:%M:%S")
        mine = (db.query(TimePunch)
                .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                        TimePunch.at >= b.at, TimePunch.at <= cap)
                .order_by(TimePunch.at).all())
        idx = next((i for i, p in enumerate(mine) if p.id == b.id), None)
        if idx is None:
            continue
        end, auto = _end_of(mine, idx, device_id)
        rows.append({"email": email, "start": b.at, "end": end.at if end else "",
                     "autoClosed": auto})
    return rows


def sessions(db, device_id: str, day: str, is_exempt) -> list:
    """Sessions on one PC that started on `day` (YYYY-MM-DD, the person's own
    local day), oldest first, one per person while nobody else came between."""
    merged = []
    for r in _raw_sessions(db, device_id, day, is_exempt):   # in time order
        if merged and merged[-1]["email"] == r["email"]:
            merged[-1]["end"] = r["end"]          # continuous: the later end ('' = still on)
            merged[-1]["autoClosed"] = r["autoClosed"]
        else:
            merged.append(r)
    emails = {r["email"] for r in merged}
    names = ({e.work_email: f"{e.first_name} {e.last_name}".strip()
              for e in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()}
             if emails else {})
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    for r in merged:
        to = r["end"] or now
        r["name"] = names.get(r["email"]) or r["email"].split("@")[0].replace(".", " ").title()
        s, e = _parse(r["start"]), _parse(to)
        r["minutes"] = max(0, int((e - s).total_seconds() // 60)) if s and e else 0
        r["screenshots"] = (db.query(TimeScreenshot)
                            .filter(TimeScreenshot.device_id == device_id,
                                    TimeScreenshot.employee_email == r["email"],
                                    TimeScreenshot.at >= r["start"], TimeScreenshot.at <= to)
                            .count())
    return merged


def unpaired_ips(db, is_exempt) -> set:
    """Networks someone is clocked in from on a Windows browser right now without
    their clock-in pairing a PC. A shared PC online on one of them, with nobody
    bound, gets a quiet "didn't pair" line - a hint about pairing, never a guess
    at who sat there. Owners of an enrolled PC and exempt people are skipped."""
    since = (datetime.now(timezone.utc) - timedelta(hours=16)).strftime("%Y-%m-%dT%H:%M:%S")
    recent = (db.query(TimePunch)
              .filter(TimePunch.voided == 0, TimePunch.at >= since)
              .order_by(TimePunch.at).all())
    last, opener = {}, {}
    for p in recent:
        last[p.employee_email] = p
        if p.kind == "in":
            opener[p.employee_email] = p
    devices = db.query(AgentDevice).filter(AgentDevice.revoked == 0).all()
    owners = {d.employee_email for d in devices}
    bound = {d.active_email for d in devices if d.active_email}
    ips = set()
    for email, p in last.items():
        o = opener.get(email)
        if (p.kind == "out" or email in owners or email in bound or not o
                or o.device_id or not o.ip or "Windows" not in (o.user_agent or "")):
            continue
        if not is_exempt(db, email):
            ips.add(o.ip)
    return ips
