"""Birthdays and work anniversaries in Teams (Neil, 12/30/2026: "let nexus wish
a happy birthday to anyone who's birthday it is on the teams channel that they
post to").

One post at 9:00 AM the person's own time, on the day itself, in the channel
their start and end of day messages go to. It goes out under Neil's name, else
their manager's when Neil cannot post there ("it should be me as the managing
principal sending this out or their manager if i'm not in the channel").

  - A birth date never leaves the server and an age is never said.
  - Not for guests, for someone who turned it off (Profile > Date & Time), or for
    someone on leave that day: nothing is posted and nobody is told why. A
    vacation or personal day still gets the wish.
  - A start date of January 1 is a placeholder, never an anniversary.
  - Production only: the dev site never posts to Teams.

Delivery is the ticket Teams queue (kind "celebration", ticket_id =
"celebration:<person>:<day>", which is also what keeps it to one post).
"""
import asyncio
import html as html_lib
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func, or_

import dev_guard
import job_switch
import models
import occasions
from routers.task_util import gen_id, now_iso

JOB = "teams_celebrations"
KIND = "celebration"
EVERY_SEC = 600
FROM_HOUR, TO_HOUR = 9, 17          # their own time; a late server start still posts by 5 PM
CHANNEL_DAYS = 60                   # how far back "the channel they post to" is read
SENDER = "neil@greensglobal.com"
# People who post no daily message, and the channel Neil picked for each
# (12/30/2026). Anyone else without a channel is skipped.
PLACED = {
    "charmi@greensglobal.com": ("Accounting", "Accounting Team"),
    "viral.patel@greensglobal.com": ("Accounting", "Accounting Team"),
    "rk@greensglobal.com": ("Administration", "Administration Team"),
    "darshana@greensglobal.com": ("Administration", "Administration Team"),
    "sam@greensglobal.com": ("Administration", "Administration Team"),
}
STILL_WISHED = occasions.PLAIN_LEAVE | {"personal"}

# Neil's wording first (12/30/2026), then lines in the same voice: each asks the
# team to join in.
BIRTHDAY = (
    "Please join us in wishing {name} a very happy birthday! We are glad you are part of the team.",
    "Today is {name}'s birthday! Please join us in sending your best wishes for a wonderful day.",
    "Please join us in wishing {name} a happy birthday today! Thank you for all you bring to the team.",
    "Please join us in celebrating {name}'s birthday today! We hope it is a great day and an even better year.",
    "Please take a moment to wish {name} a happy birthday! We hope your day is a special one.",
    "Please join us in wishing {name} a wonderful birthday! We hope you find some time to celebrate today.",
)
ANNIVERSARY = (
    "Please join us in congratulating {name} on {years} with Greens! Thank you for everything you do for the team.",
    "Today marks {years} with Greens for {name}! Please join us in saying thank you.",
    "Please join us in celebrating {name} and {years} with Greens today! We are glad you are part of the team.",
    "Please join us in thanking {name} for {years} with Greens! We appreciate all you bring to the team.",
    "Please take a moment to congratulate {name} on {years} with Greens! We look forward to many more.",
    "Please join us in wishing {name} a happy work anniversary! Thank you for {years} with Greens.",
)
BOTH = (
    "Today is a double celebration for {name}: a birthday and {years} with Greens! "
    "Please join us in sending your best wishes and congratulations.",
)


def _low(s) -> str:
    return (s or "").strip().lower()


def years_words(n: int) -> str:
    word = occasions.NUMBERS[n].lower() if n < len(occasions.NUMBERS) else str(n)
    return f"{word} year{'' if n == 1 else 's'}"


def lines_for(emp, day: date) -> tuple:
    """(the lines to pick from, years) for this person on this day; ((), 0) = nothing today."""
    birthday = occasions.comes_round((emp.personal or {}).get("dob"), day)
    start = str(emp.start_date or "")
    years = 0 if start[5:10] == "01-01" else occasions.comes_round(start, day)
    if birthday and years:
        return BOTH, years
    return (BIRTHDAY, 0) if birthday else (ANNIVERSARY, years) if years else ((), 0)


def wants(db, email: str) -> bool:
    row = db.get(models.NexusPersonPref, _low(email))
    return row is None or row.celebrations is None or bool(row.celebrations)


def set_wants(db, email: str, on: bool) -> None:
    email = _low(email)
    row = db.get(models.NexusPersonPref, email)
    if row is None:
        row = models.NexusPersonPref(email=email)
        db.add(row)
    row.celebrations, row.updated_at = int(on), now_iso()
    db.commit()


def on_leave(db, email: str, day: date) -> bool:
    """Away all day today on leave that is nobody's business."""
    T, iso = models.TimeOffRequest, day.isoformat()
    kinds = (db.query(T.type).filter(func.lower(T.employee_email) == email, T.status == "approved",
                                     or_(T.start_time == "", T.start_time.is_(None)),
                                     T.start_date <= iso, T.end_date >= iso).all())
    return any(_low(k) not in STILL_WISHED for (k,) in kinds)


def channel_for(db, email: str) -> str:
    """'<team id>|<channel id>' of the channel they last posted to, else the one
    Neil picked for them; '' = none."""
    B = models.TimeBod
    q = db.query(B.team_id, B.channel_id).filter(B.target_type == "channel", B.team_id != "", B.channel_id != "")
    since = (datetime.now(timezone.utc) - timedelta(days=CHANNEL_DAYS)).isoformat()
    row = (q.filter(func.lower(B.employee_email) == email, B.created_at >= since)
           .order_by(B.created_at.desc()).first())
    if row is None and email in PLACED:
        team, channel = PLACED[email]
        row = q.filter(B.team_name == team, B.channel_name == channel).order_by(B.created_at.desc()).first()
    return "|".join(row) if row else ""


def senders(emp) -> list:
    me = _low(emp.work_email)
    return [e for e in dict.fromkeys(map(_low, (SENDER, emp.manager_email, emp.backup_manager_email))) if e and e != me]


def _name(emp) -> str:
    return (emp.display_name or f"{emp.first_name or ''} {emp.last_name or ''}").strip()


def post_html(line: str, name: str, mention_id: str = "") -> tuple:
    """(html, mentions) - the person @mentioned when their Microsoft id is known."""
    who = html_lib.escape(name)
    who = f'<at id="0">{who}</at>' if mention_id else f"<strong>{who}</strong>"
    html = "<p>" + line.replace("{name}", who) + "</p>"
    mentions = [{"id": 0, "mentionText": name, "mentioned": {"user": {
        "id": mention_id, "displayName": name, "userIdentityType": "aadUser"}}}] if mention_id else None
    return html, mentions


def queue_due(db, now: datetime) -> list:
    """Queue today's posts; commits. Returns the new rows' ids."""
    from item_due import Zones
    from shift_expect import zone
    E, M = models.NexusEmployee, models.TicketTeamsMessage
    # Whoever has the day somewhere on earth, before anything is asked per person.
    near = [(now + timedelta(days=n)).date() for n in (-1, 0, 1)]
    people = {}
    for emp in db.query(E).filter(E.status == "active", E.work_email != "").all():
        if (emp.identity_type or "internal") == "internal" and not (emp.deleted_at or "") \
                and _name(emp) and any(lines_for(emp, d)[0] for d in near):
            people.setdefault(_low(emp.work_email), emp)
    zones, ids = Zones(db).expect(people), []
    for email, emp in people.items():
        local = now.astimezone(zone(zones.get(email)))
        lines, years = lines_for(emp, local.date())
        key = f"celebration:{emp.id}:{local.date().isoformat()}"
        if not lines or not FROM_HOUR <= local.hour < TO_HOUR or not senders(emp) \
                or db.query(M.id).filter(M.ticket_id == key, M.kind == KIND).first() \
                or not wants(db, email) or on_leave(db, email, local.date()):
            continue
        channel = channel_for(db, email)
        if not channel:
            continue
        # The lines take turns by channel, so a team never reads the same one twice running.
        turn = db.query(func.count(M.id)).filter(M.kind == KIND, M.chat_id == channel).scalar() or 0
        row = M(id=gen_id(), ticket_id=key, agent_email=SENDER, requester_email=email, chat_id=channel, kind=KIND,
                html=lines[turn % len(lines)].replace("{years}", years_words(years)), created_at=now_iso())
        db.add(row)
        db.commit()
        ids.append(row.id)
    return ids


def deliver(db, row, now: datetime = None) -> bool:
    """One attempt for a claimed row (teams_post.deliver_ticket_row). Commits."""
    import perf_kudos_teams as pkt
    import teams_post
    from item_due import zone_for
    from shift_expect import zone
    _, emp_id, day = row.ticket_id.split(":")
    emp = db.get(models.NexusEmployee, emp_id)
    local = (now or datetime.now(timezone.utc)).astimezone(zone(zone_for(db, row.requester_email)))
    if emp is None or emp.status != "active" or local.date().isoformat() != day or not wants(db, row.requester_email):
        row.sent, row.send_error = 1, "skipped: the day has passed, or they left or turned it off"
        db.commit()
        return False
    team, channel = row.chat_id.split("|", 1)
    errors = []
    for who in senders(emp):
        tok = pkt.token_for(db, who, pkt.send_scopes("channel"))
        if not tok:
            errors.append(f"{who}: no Teams session")
            continue
        mention = pkt.id_for_email(db, pkt.token_for(db, who, pkt.read_scopes("channel")), row.requester_email)
        for mid in dict.fromkeys((mention, "")):     # Teams may refuse the tag; the name still goes
            html, mentions = post_html(row.html, _name(emp), mid)
            try:
                teams_post.send_channel_message(tok, team, channel, html, mentions=mentions)
            except RuntimeError as ex:               # Teams said no: without the tag, then the next person
                errors.append(f"{who}: {str(ex)[:120]}")
                continue
            except Exception as ex:                  # noqa: BLE001 - no answer: wait for the retry
                row.send_error = f"{who}: {str(ex)[:200]}"
                db.commit()
                return False
            row.agent_email, row.sent, row.send_error = who, 1, ""
            db.commit()
            return True
    row.send_error = ("; ".join(errors) or "nobody to post as")[:300]
    db.commit()
    return False


def run_once(now: datetime = None) -> int:
    if job_switch.off(JOB) or dev_guard.dev_site():
        return 0
    import teams_post
    from database import SessionLocal
    db = SessionLocal()
    try:
        ids = queue_due(db, now or datetime.now(timezone.utc))
        return sum(teams_post.deliver_ticket_row(db, db.get(models.TicketTeamsMessage, i)) for i in ids)
    finally:
        db.close()


async def teams_celebrations_loop():
    while True:
        try:
            n = await asyncio.to_thread(run_once)
            if n:
                print(f"[celebrations] posted {n}")
        except Exception as e:   # noqa: BLE001 - the next tick tries again
            print(f"[celebrations] pass failed: {e}")
        await asyncio.sleep(EVERY_SEC)
