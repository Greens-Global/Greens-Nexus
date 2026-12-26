"""Where a person can post in Teams, and posting there as them (12/15/2026).

Visesh: "I'm working in Claude ... I just say send the release note to the
operations team and it should directly go to the operations team without me
doing a clipboard." The Nexus MCP write tools `teams_places` and
`post_to_teams` (nexus_mcp_write.py) read and post through here.

Everything runs on the PERSON'S OWN delegated Graph token
(bff_session.graph_token_for_email) - the channels of the teams they belong
to and the chats they are in, nothing else - so Teams' own membership is the
only rule. Channels need the channel scopes Beginning of Day already uses;
chats the chat scopes the ticket and kudos posts use. A place is named
"Team > Channel" for a channel and by its topic (or its people) for a chat;
its id is "channel|<team id>|<channel id>" or "chat|<chat id>" (channel ids
carry colons, so the parts are joined with '|'). The message gets
teams_post's "Sent by Nexus" line like every post Nexus makes.
"""
from __future__ import annotations

import html
import re
from concurrent.futures import ThreadPoolExecutor

import httpx

GRAPH = "https://graph.microsoft.com/v1.0"
MAX_TEAMS = 60
AT_ONCE = 8                 # teams whose channels are read side by side
MAX_CHAT_PAGES = 4          # 200 most recent chats
TEXT_MAX = 8000


class TeamsUnavailable(Exception):
    """No Teams token for this person, or Graph refused the list."""


def _token(db, email: str, kind: str) -> str:
    """The person's own token for channels or for chats ('' = none). Each one
    is a round trip to Microsoft: a caller that needs one asks for one."""
    import bff_session
    scopes = bff_session.GRAPH_CHANNEL_SCOPES if kind == "channel" else bff_session.GRAPH_CHAT_SCOPES
    return bff_session.graph_token_for_email(db, email, scopes) or ""


def _tokens(db, email: str) -> tuple:
    return _token(db, email, "channel"), _token(db, email, "chat")


def _get(url: str, token: str) -> dict:
    r = httpx.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=15)
    if r.status_code >= 400:
        raise TeamsUnavailable(f"Graph {r.status_code}: {r.text[:160]}")
    return r.json() or {}


def channels(token: str) -> list:
    """Every channel of every team the token's user is in."""
    out = []
    teams = sorted(_get(f"{GRAPH}/me/joinedTeams?$select=id,displayName", token).get("value") or [],
                   key=lambda t: (t.get("displayName") or "").lower())[:MAX_TEAMS]
    def of(t: dict) -> list:
        try:
            return _get(f"{GRAPH}/teams/{t['id']}/channels?$select=id,displayName", token).get("value") or []
        except TeamsUnavailable:
            return []                      # one team failing never hides the rest

    # Side by side (12/25/2026): one team after another took about 15 seconds
    # for someone in many teams, at the preview and again at the yes.
    if len(teams) > 1:
        with ThreadPoolExecutor(max_workers=AT_ONCE) as pool:
            lists = list(pool.map(of, teams))
    else:
        lists = [of(t) for t in teams]
    for t, chans in zip(teams, lists):
        for c in chans:
            team = (t.get("displayName") or "Team").strip()
            out.append({"id": f"channel|{t['id']}|{c.get('id')}", "kind": "channel",
                        "name": f"{team} > {(c.get('displayName') or 'Channel').strip()}",
                        "type": f"Channel in the {team} team"})
    return out


def _chat_name(c: dict, me: str) -> str:
    topic = (c.get("topic") or "").strip()
    if topic:
        return topic
    people = [(m.get("displayName") or "").strip() for m in c.get("members") or []
              if (m.get("email") or "").lower() != me and (m.get("displayName") or "").strip()]
    return ", ".join(people[:4]) + (f" and {len(people) - 4} more" if len(people) > 4 else "")


def chats(token: str, me: str) -> list:
    """The token user's recent group and one-on-one chats that have a name."""
    out = []
    url = f"{GRAPH}/me/chats?$top=50&$expand=members"
    for _ in range(MAX_CHAT_PAGES):
        try:
            data = _get(url, token)
        except TeamsUnavailable:
            if "$expand" not in url:
                raise
            url = f"{GRAPH}/me/chats?$top=50"         # members not readable: topics only
            data = _get(url, token)
        for c in data.get("value") or []:
            if c.get("chatType") == "meeting":
                continue
            name = _chat_name(c, me.lower())
            if name and c.get("id"):
                out.append({"id": f"chat|{c['id']}", "kind": "chat", "name": name,
                            "type": "One-on-one chat" if c.get("chatType") == "oneOnOne" else "Group chat"})
        url = data.get("@odata.nextLink")
        if not url:
            break
    return out


def places(db, email: str) -> dict:
    """{'places': [...], 'missing': [reasons]} - channels first, then chats."""
    chan_tok, chat_tok = _tokens(db, email)
    out, missing = [], []
    # The chats are read while the channels are (neither read touches the database).
    with ThreadPoolExecutor(max_workers=1) as pool:
        later = pool.submit(chats, chat_tok, email) if chat_tok else None
        if chan_tok:
            try:
                out += channels(chan_tok)
            except TeamsUnavailable as e:
                missing.append(f"channels: {e}")
        else:
            missing.append("channels: no Teams channel permission from your Nexus sign-in - open Nexus in the "
                           "browser and sign in again, or ask IT about the channel permissions")
        if later is not None:
            try:
                out += later.result()
            except TeamsUnavailable as e:
                missing.append(f"chats: {e}")
        else:
            missing.append("chats: no Teams session - open Nexus in the browser and sign in again")
    return {"places": out, "missing": missing}


def one_place(db, email: str, place_id: str) -> dict | None:
    """The place with this id, asked for by itself with the person's own token
    - Teams answers only for a channel of a team they are in or a chat they are
    in - instead of listing every team to find it. None when it is not an id,
    there is no token, or Teams does not answer: the caller then lists as before."""
    kind, _, rest = (place_id or "").partition("|")
    if kind not in ("channel", "chat") or not rest:
        return None
    try:
        chan_tok = chat_tok = _token(db, email, kind)
        if kind == "channel" and "|" in rest and chan_tok:
            team_id, chan_id = rest.split("|", 1)
            team = (_get(f"{GRAPH}/teams/{team_id}?$select=id,displayName", chan_tok).get("displayName") or "Team").strip()
            chan = _get(f"{GRAPH}/teams/{team_id}/channels/{chan_id}?$select=id,displayName", chan_tok)
            if not chan.get("id"):
                return None
            return {"id": place_id, "kind": "channel", "name": f"{team} > {(chan.get('displayName') or 'Channel').strip()}",
                    "type": f"Channel in the {team} team"}
        if kind == "chat" and rest and chat_tok:
            try:
                c = _get(f"{GRAPH}/chats/{rest}?$expand=members", chat_tok)
            except TeamsUnavailable:
                c = _get(f"{GRAPH}/chats/{rest}", chat_tok)       # members not readable: its topic only
            name = _chat_name(c, email.lower())
            if not c.get("id") or not name or c.get("chatType") == "meeting":
                return None
            return {"id": place_id, "kind": "chat", "name": name,
                    "type": "One-on-one chat" if c.get("chatType") == "oneOnOne" else "Group chat"}
    except Exception:  # noqa: BLE001 - any doubt: list as before
        return None
    return None


def _norm(name: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"\s*>\s*", " > ", (name or "").strip().lower()))


def resolve(found: list, to: str) -> tuple:
    """(place, '') for an id or an exact name (case and spacing blind), else a
    channel name on its own when only one team has it; else (None, reason).
    CHANNELS COME FIRST (Visesh, 12/15/2026): a name that fits a channel and
    a chat is the channel; only channels that tie are asked about."""
    to = (to or "").strip()
    for p in found:
        if p["id"] == to:
            return p, ""
    want = _norm(to)
    exact = [p for p in found if _norm(p["name"]) == want]
    bare = ([p for p in found if p["kind"] == "channel" and _norm(p["name"]).split(" > ", 1)[-1] == want]
            if ">" not in want else [])
    hits = ([p for p in exact if p["kind"] == "channel"] or bare or exact)
    if len(hits) == 1:
        return hits[0], ""
    if hits:
        return None, "More than one place is called that: " + "; ".join(label(p) for p in hits[:6])
    close = [label(p) for p in sorted(found, key=lambda p: p["kind"] != "channel")
             if want and want in _norm(p["name"])][:8]
    return None, ("No Teams channel or chat of yours is called that."
                  + (" Did you mean: " + "; ".join(close) if close else " Call teams_places to see the list."))


def label(p: dict) -> str:
    """'IT > IT Development Team (Channel in the IT team)' / 'Neil K (One-on-one chat)'."""
    return f"{p['name']} ({p.get('type') or ('Channel' if p['kind'] == 'channel' else 'Chat')})"


GAP = "<p>&nbsp;</p>"


def message_html(text: str, mark: str = "", pictures: list = ()) -> str:
    """Plain text to Teams HTML: a blank line starts a paragraph, lines that
    start with '- ' or '* ' are a list, '**bold**' is bold. Everything else is
    escaped. Teams draws a chat's paragraphs with no gap between them, so an
    empty paragraph (GAP, what Teams' own box writes for a blank line) stands
    between blocks (12/16/2026: a two-paragraph post read as one block).
    `pictures` are ready <p><img></p> blocks: a paragraph that is only
    "[picture 2]" is where the second one goes, the rest stand at the end."""
    waiting = dict(enumerate(pictures, 1))
    def inline(s: str) -> str:
        return re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", html.escape(s))
    blocks = []
    for para in [p for p in re.split(r"\n\s*\n", (text or "").strip()) if p.strip()]:
        spot = re.fullmatch(r"\s*\[picture (\d+)\]\s*", para, re.I)
        if spot and int(spot.group(1)) in waiting:
            blocks.append(waiting.pop(int(spot.group(1))))
            continue
        lines = [ln.rstrip() for ln in para.splitlines() if ln.strip()]
        out, items = [], []
        for ln in lines:
            m = re.match(r"^\s*[-*•]\s+(.*)$", ln)
            if m:
                items.append(f"<li>{inline(m.group(1))}</li>")
                continue
            if items:
                out.append("<ul>" + "".join(items) + "</ul>")
                items = []
            out.append(inline(ln))
        if items:
            out.append("<ul>" + "".join(items) + "</ul>")
        text_part = []
        for o in out:
            if o.startswith("<ul>"):
                if text_part:
                    blocks.append("<p>" + "<br>".join(text_part) + "</p>")
                    text_part = []
                blocks.append(o)
            else:
                text_part.append(o)
        if text_part:
            blocks.append("<p>" + "<br>".join(text_part) + "</p>")
    blocks += waiting.values()
    if mark:
        # The mark IS the post's quiet line (Visesh, 12/17/2026: "remove sent by
        # nexus just keep the assistant part"): drawn like teams_post's
        # signature and carrying its marker, so "Sent by Nexus" is not added too.
        blocks.append(f'<p data-nexus-sig="1"><span style="color:#8a8886;font-size:12px">'
                      f'<em>{html.escape(mark)}</em></span></p>')
    return GAP.join(blocks)


def post(db, email: str, place: dict, body_html: str, hosted: list | None = None) -> dict:
    """Post as `email` into the place. Raises on failure. Returns Graph's
    message ({id, webUrl, ...})."""
    import teams_post
    chan_tok = chat_tok = _token(db, email, "channel" if place["kind"] == "channel" else "chat")
    if place["kind"] == "channel":
        if not chan_tok:
            raise TeamsUnavailable("no Teams channel permission from your Nexus sign-in")
        _, team_id, chan_id = place["id"].split("|", 2)
        return teams_post.send_channel_message(chan_tok, team_id, chan_id, body_html, hosted=hosted)
    if not chat_tok:
        raise TeamsUnavailable("no Teams session - open Nexus in the browser and sign in again")
    return teams_post.send_chat_message(chat_tok, place["id"].split("|", 1)[1], body_html, hosted=hosted)
