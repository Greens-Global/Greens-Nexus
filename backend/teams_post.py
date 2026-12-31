"""Server-side Teams delivery for BOD/EOD posts (guaranteed-delivery queue).

The browser only COMPOSES the message; delivery is the backend's job. Each
`time_bod` row with html + channel_id and sent=0 is an undelivered post: the
/timeclock/bod endpoint makes one inline attempt so the common case lands
instantly, and `teams_post_loop` (leader-gated, main.py) retries the rest until
they deliver. The post goes out AS THE USER via a delegated Graph token minted
from their server-side BFF session (bff_session.graph_token_for_email) - the
confidential-client refresh chain lives ~90 days rolling, which is what removes
the browser-side 24h token cliff that made client-side posting lossy.

Retry policy: every RETRY_EVERY_SEC for up to MAX_ATTEMPTS or MAX_AGE_HOURS,
whichever comes first. A row that exhausts both stays sent=0 with its last
send_error recorded - visible in the row, never silently dropped. Rows from
pre-Aug-5 clients (html='') are never touched: those posted client-side and
reported their own outcome.

Ticket-update DMs (Sept 2026, bottom of this file) reuse the same queue
shape and retry policy for a second, unrelated source table
(`ticket_teams_message`) - see get_or_create_one_on_one_chat /
deliver_ticket_row / ticket_teams_post_loop.
"""
import asyncio
from datetime import datetime, timezone, timedelta

import httpx
import job_switch

GRAPH = "https://graph.microsoft.com/v1.0"
RETRY_EVERY_SEC = 180
MAX_ATTEMPTS = 40          # with the loop cadence this spans well past a workday
MAX_AGE_HOURS = 48         # after this the message is stale - stop trying


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# Every message Nexus posts to Teams goes out AS a person (a delegated token),
# so in the chat it looked exactly like something they typed (Neil, 10/07: "a
# very SUBTLE way of differentiating Teams messages vs other standard
# messages"). One quiet grey line at the bottom says where it came from. It is
# added here, at delivery, so every sender - BOD / EOD / break posts, ticket
# DMs, anything later - carries it the same way and none can forget it. The
# marker attribute keeps a retry, or a body that already has it, from signing
# twice. Plain <em> underneath, so a client that drops the color still shows
# a small italic line rather than a styled one.
SIGNATURE_MARK = "data-nexus-sig"
SIGNATURE_HTML = (f'<p {SIGNATURE_MARK}="1"><span style="color:#8a8886;font-size:12px">'
                  '<em>Sent by Nexus</em></span></p>')


def with_signature(html: str) -> str:
    html = html or ""
    if SIGNATURE_MARK in html:
        return html
    return f"{html}{SIGNATURE_HTML}"


def _message_body(html: str, mentions=None, hosted=None) -> dict:
    body = {"body": {"contentType": "html", "content": with_signature(html)}}
    if mentions:
        body["mentions"] = mentions
    if hosted:                             # pictures inside the message (Graph's hostedContents)
        body["hostedContents"] = hosted
    return body


def send_chat_message(token: str, chat_id: str, html: str, mentions=None, hosted=None) -> dict:
    """POST one message into a Teams chat as the token's user. Raises on failure
    so the caller records the reason. Mirrors the frontend's postChatMessage.
    Returns Graph's message ({id, webUrl, ...}) for a caller that keeps it;
    `mentions` is Graph's list for the <at id="n"> tags in the html."""
    r = httpx.post(
        f"{GRAPH}/chats/{chat_id}/messages",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json=_message_body(html, mentions, hosted),
        timeout=60 if hosted else 15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return _json_or_empty(r)


def send_channel_message(token: str, team_id: str, channel_id: str, html: str, mentions=None, hosted=None) -> dict:
    """POST one message into a Teams channel as the token's user (a new post
    in the channel). Needs ChannelMessage.Send; the user must be a member of
    the team - and of the channel, if it is private. Raises on failure.
    Returns Graph's message, as send_chat_message does."""
    r = httpx.post(
        f"{GRAPH}/teams/{team_id}/channels/{channel_id}/messages",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json=_message_body(html, mentions, hosted),
        timeout=60 if hosted else 15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return _json_or_empty(r)


def send_channel_reply(token: str, team_id: str, channel_id: str, message_id: str, html: str) -> dict:
    """POST a reply in a channel post's thread as the token's user
    (ChannelMessage.Send). Raises on failure; returns Graph's reply."""
    r = httpx.post(
        f"{GRAPH}/teams/{team_id}/channels/{channel_id}/messages/{message_id}/replies",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json=_message_body(html),
        timeout=15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return _json_or_empty(r)


def message_path(kind: str, team_id: str, conv_id: str, message_id: str) -> str:
    """The Graph path of one message in a channel ('channel') or a chat."""
    if kind == "channel":
        return f"/teams/{team_id}/channels/{conv_id}/messages/{message_id}"
    return f"/chats/{conv_id}/messages/{message_id}"


def set_reaction(token: str, path: str, reaction: str, on: bool = True) -> None:
    """setReaction / unsetReaction on the message at `path` (message_path) as
    the token's user - ChatMessage.Send in a chat, ChannelMessage.Send in a
    channel. `reaction` is a Unicode emoji or one of Teams' legacy names
    (like, heart, laugh, surprised, sad, angry). Raises on failure."""
    r = httpx.post(
        f"{GRAPH}{path}/{'setReaction' if on else 'unsetReaction'}",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json={"reactionType": reaction},
        timeout=15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")


def _json_or_empty(r) -> dict:
    try:
        v = r.json()
    except (ValueError, AttributeError):   # an empty 201, or a stand-in response without a body
        return {}
    return v if isinstance(v, dict) else {}


def send_chat_message_urgent(token: str, chat_id: str, html: str) -> None:
    """POST one URGENT message into a Teams chat as the token's user
    (Weather Call, Oct 2026): Teams re-notifies the reader every two minutes
    for twenty minutes until they open it. Urgent works in one-to-one and
    small group chats, not channels - a weather call to one person. Raises
    on failure so the caller records the reason."""
    r = httpx.post(
        f"{GRAPH}/chats/{chat_id}/messages",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json={"body": {"contentType": "html", "content": with_signature(html)}, "importance": "urgent"},
        timeout=15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")


CLAIM_WINDOW_SEC = 90      # one deliverer owns a row for this long per attempt
SWEEP_MIN_AGE_SEC = 120    # sweeps leave rows this young to the endpoint's inline attempt


def _claim(db, model, row) -> bool:
    """Take the row for one delivery attempt with a single conditional UPDATE, so
    a second process (another sweep, or the inline attempt racing a sweep) sees
    zero rows affected and backs off instead of posting the same message again.
    A Graph POST is not idempotent - this is the only thing between a race and a
    duplicate in the chat."""
    from sqlalchemy import func, or_
    now = datetime.now(timezone.utc)
    stale = (now - timedelta(seconds=CLAIM_WINDOW_SEC)).isoformat()
    n = (db.query(model)
         .filter(model.id == row.id, model.sent == 0,
                 or_(model.last_try_at == "", model.last_try_at == None, model.last_try_at < stale))  # noqa: E711
         .update({model.attempts: func.coalesce(model.attempts, 0) + 1, model.last_try_at: now.isoformat()},
                 synchronize_session=False))
    db.commit()
    if n:
        db.refresh(row)
    return bool(n)


def deliver_row(db, row) -> bool:
    """One delivery attempt for a queued TimeBod row; commits the outcome either
    way. Synchronous (outbound HTTP) - callers must be off the event loop:
    sync endpoints run in FastAPI's threadpool, the loop uses to_thread."""
    import bff_session
    from models import TimeBod
    if not _claim(db, TimeBod, row):
        return False   # already sent, or another deliverer holds it
    try:
        channel = (getattr(row, "target_type", "") or "chat") == "channel"
        tok = bff_session.graph_token_for_email(
            db, row.employee_email,
            bff_session.GRAPH_CHANNEL_SCOPES if channel else bff_session.GRAPH_CHAT_SCOPES)
        if not tok:
            raise RuntimeError("no usable session token (signed out everywhere, or Teams "
                               + ("channel consent missing)" if channel else "consent missing)"))
        if channel:
            if not row.team_id:
                raise RuntimeError("channel post has no team")
            send_channel_message(tok, row.team_id, row.channel_id, row.html)
        else:
            send_chat_message(tok, row.channel_id, row.html)
        row.sent = 1
        row.send_error = ""
        db.commit()
        return True
    except Exception as e:
        row.send_error = str(e)[:300]
        db.commit()
        return False


def _sweep_once() -> int:
    if job_switch.off("teams_post"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    from models import TimeBod
    from sqlalchemy import or_
    db = SessionLocal()
    delivered = 0
    try:
        now = datetime.now(timezone.utc)
        cutoff = (now - timedelta(hours=MAX_AGE_HOURS)).isoformat()
        fresh = (now - timedelta(seconds=SWEEP_MIN_AGE_SEC)).isoformat()
        rows = (db.query(TimeBod)
                .filter(TimeBod.sent == 0, TimeBod.html != "", TimeBod.channel_id != "",
                        TimeBod.attempts < MAX_ATTEMPTS, TimeBod.created_at >= cutoff,
                        TimeBod.created_at < fresh,
                        # held for a scheduled punch out - scheduled_punch_out.py releases it
                        or_(TimeBod.scheduled_out == "", TimeBod.scheduled_out.is_(None)))
                .order_by(TimeBod.created_at.asc()).limit(25).all())
        for row in rows:
            if deliver_row(db, row):
                delivered += 1
    finally:
        db.close()
    return delivered


async def teams_post_loop():
    """Leader-gated retry sweep (started from main.py's background jobs). All
    blocking work rides to_thread - never the event loop (Aug 2 freeze rule)."""
    while True:
        try:
            n = await asyncio.to_thread(_sweep_once)
            if n:
                print(f"[teams-post] delivered {n} queued post(s)")
        except Exception as e:
            print(f"[teams-post] sweep failed: {e}")
        await asyncio.sleep(RETRY_EVERY_SEC)


# ── Ticket-update Teams DMs ──────────────────────────────────────────────────
# Same guaranteed-delivery shape as the BOD/EOD queue above, but a 1:1 DM
# rather than a pre-bound channel post - Graph has to be asked to create the
# chat, not just told where an existing one is.

def get_or_create_one_on_one_chat(token: str, agent_upn: str, requester_upn: str) -> str:
    """Returns the id of the 1:1 chat between these two, creating it if they
    have never messaged before. Graph documents oneOnOne creation as
    idempotent: POSTing for a pair that already has a chat returns that chat
    unchanged rather than erroring, so callers don't need to check first -
    but the caller here still caches the id once known (row.chat_id) so a
    retry after a transient failure doesn't repeat the create call. Requires
    the delegated Chat.Create scope in addition to Chat.ReadBasic/
    ChatMessage.Send - if the Azure AD app hasn't been granted it yet, this
    raises and the row's send_error records exactly that (never silently
    dropped, same as every other failure mode in this queue)."""
    body = {
        "chatType": "oneOnOne",
        "members": [
            {"@odata.type": "#microsoft.graph.aadUserConversationMember", "roles": ["owner"],
             "user@odata.bind": f"https://graph.microsoft.com/v1.0/users('{agent_upn}')"},
            {"@odata.type": "#microsoft.graph.aadUserConversationMember", "roles": ["owner"],
             "user@odata.bind": f"https://graph.microsoft.com/v1.0/users('{requester_upn}')"},
        ],
    }
    r = httpx.post(
        f"{GRAPH}/chats",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json=body, timeout=15,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:180]}")
    return r.json()["id"]


def deliver_ticket_row(db, row) -> bool:
    """One delivery attempt for a queued TicketTeamsMessage row; commits the
    outcome either way. Synchronous - see deliver_row's note above."""
    import bff_session
    from models import TicketTeamsMessage
    if not _claim(db, TicketTeamsMessage, row):
        return False
    if (getattr(row, "kind", "") or "") == "feedback_chat":
        # A new Feature Request for the Nexus - Feedback and Bugs group chat,
        # not a DM: feature_requests.deliver picks who posts it.
        import feature_requests
        return feature_requests.deliver(db, row)
    if (getattr(row, "kind", "") or "") == "kudos":
        # A kudos for the channel or chat Settings names (perf_feedback.py).
        import perf_feedback
        return perf_feedback.deliver_teams(db, row)
    if (getattr(row, "kind", "") or "") in ("kudos_react", "kudos_unreact"):
        # A Nexus thanks mirrored onto that kudos post (perf_kudos_teams.py).
        import perf_kudos_teams
        return perf_kudos_teams.deliver_reaction(db, row)
    if (getattr(row, "kind", "") or "") == "build_mode":
        # A Build Session card for the chat its author picked, screenshots
        # inline (build_mode_chat.py).
        import build_mode_chat
        return build_mode_chat.deliver(db, row)
    if (getattr(row, "kind", "") or "") == "merge_chat":
        # A merged pull request for the team chat (merge_chat.py).
        import merge_chat
        return merge_chat.deliver(db, row)
    if (getattr(row, "kind", "") or "") == "celebration":
        # A birthday or work anniversary in the person's channel (teams_celebrations.py).
        import teams_celebrations
        return teams_celebrations.deliver(db, row)
    try:
        tok = bff_session.graph_token_for_email(db, row.agent_email)
        if not tok:
            raise RuntimeError("no usable session token for the agent (signed out everywhere, or Teams consent missing)")
        chat_id = row.chat_id
        if not chat_id:
            chat_id = get_or_create_one_on_one_chat(tok, row.agent_email, row.requester_email)
            row.chat_id = chat_id
        send_chat_message(tok, chat_id, row.html)
        row.sent = 1
        row.send_error = ""
        db.commit()
        return True
    except Exception as e:
        row.send_error = str(e)[:300]
        db.commit()
        return False


def _sweep_ticket_once() -> int:
    if job_switch.off("ticket_teams_post"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    from models import TicketTeamsMessage
    db = SessionLocal()
    delivered = 0
    try:
        now = datetime.now(timezone.utc)
        cutoff = (now - timedelta(hours=MAX_AGE_HOURS)).isoformat()
        fresh = (now - timedelta(seconds=SWEEP_MIN_AGE_SEC)).isoformat()
        rows = (db.query(TicketTeamsMessage)
                .filter(TicketTeamsMessage.sent == 0, TicketTeamsMessage.html != "",
                        TicketTeamsMessage.attempts < MAX_ATTEMPTS, TicketTeamsMessage.created_at >= cutoff,
                        TicketTeamsMessage.created_at < fresh)
                .order_by(TicketTeamsMessage.created_at.asc()).limit(25).all())
        for row in rows:
            if deliver_ticket_row(db, row):
                delivered += 1
    finally:
        db.close()
    return delivered


async def ticket_teams_post_loop():
    """Leader-gated retry sweep for ticket-update DMs - same cadence and
    lifecycle as teams_post_loop, kept separate since the two queue tables
    and delivery shapes (channel post vs. 1:1 DM creation) differ."""
    while True:
        try:
            n = await asyncio.to_thread(_sweep_ticket_once)
            if n:
                print(f"[ticket-teams-post] delivered {n} queued message(s)")
        except Exception as e:
            print(f"[ticket-teams-post] sweep failed: {e}")
        await asyncio.sleep(RETRY_EVERY_SEC)
