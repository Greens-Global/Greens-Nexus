"""Merge notices in the team chat (Neil, 12/08/2026: "Please enable so the
communication improves on merges and we get heads up on each item").

Every pull request merged into `dev` or `main` posts ONE message to the
team's Teams group chat - the PR's number and title, what it does (the first
lines of its description), who merged it and what that means for the dev or
production site. It fires from the GitHub webhook (routers/github_webhook.py)
that already bells the Super Administrators, so it covers every merge however
it was made - the GitHub button, a terminal, anyone's Claude - and nobody has
to remember to announce it.

OFF until the API carries both settings (Neil or Visesh sets them):

  NEXUS_MERGE_CHAT_TOPIC    the group chat's name, exactly as Teams shows it -
                            or "<Team> > <Channel>" for a channel in a Team
                            (12/15/2026: "IT > IT Development Team" is a
                            channel, which a chat lookup never finds)
  NEXUS_MERGE_CHAT_POSTERS  work emails, comma separated: whose delegated
                            Graph token posts it (the first one who is signed
                            in to Nexus and is in the chat)

Each backend only hears about its own branch (task_config.deployment_branch),
so set them on the dev API for merges into dev and on the prod API (and its
staging slot) for merges into main.

Delivery rides the ticket Teams queue (`ticket_teams_message`, kind
"merge_chat", `ticket_id` = "github-pr:<branch>:<number>") like the feature
request post (feature_requests.py): one inline attempt after the webhook
answers, then teams_post's sweep retries, and a failure keeps its reason in
send_error - never dropped silently. The ticket_id is also the dedupe key: a
webhook GitHub redelivers is posted once. A merge made with Build Mode's
Merge To Dev already sent its own heads-up to the team chat, so it is not
announced twice.
"""
import html as html_lib
import json
import os
import re

import models
from routers.task_util import gen_id, now_iso

KIND = "merge_chat"
CHAT_ID_KEY = "merge_chat_id"
SUMMARY_CHARS = 400

# What the merge means for people testing, per branch.
_EFFECT = {
    "dev": ("Dev", "The dev site updates in about a minute and the dev API restarts for about 4 minutes - "
                   "if you are testing on dev, expect a short interruption."),
    "main": ("Production", "nexus.greensglobal.com updates in about a minute and the production API in a few "
                          "minutes."),
}


def chat_topic() -> str:
    return (os.getenv("NEXUS_MERGE_CHAT_TOPIC") or "").strip()


def _env_posters() -> list:
    raw = os.getenv("NEXUS_MERGE_CHAT_POSTERS") or ""
    return list(dict.fromkeys(e.strip().lower() for e in raw.split(",") if e.strip()))


def channel_target() -> tuple:
    """("<team>", "<channel>") when the topic names a channel as
    "Team > Channel", else ("", "") - the topic is a group chat's name."""
    team, sep, chan = chat_topic().partition(">")
    if not sep or not team.strip() or not chan.strip():
        return "", ""
    return team.strip(), chan.strip()


CHANNEL_PREFIX = "channel|"


def find_channel(token: str, team: str, channel: str) -> str:
    """'channel|<team id>|<channel id>' for the channel named `channel` in the
    token user's team named `team` (names matched case-blind), or ''. Channel
    ids carry colons, so the parts are joined with '|'."""
    import httpx
    from teams_post import GRAPH
    hdr = {"Authorization": f"Bearer {token}"}
    r = httpx.get(f"{GRAPH}/me/joinedTeams?$select=id,displayName", headers=hdr, timeout=15)
    if r.status_code >= 400:
        raise RuntimeError(f"Graph {r.status_code}: {r.text[:120]}")
    for t in (r.json() or {}).get("value") or []:
        if (t.get("displayName") or "").strip().lower() != team.lower():
            continue
        c = httpx.get(f"{GRAPH}/teams/{t['id']}/channels?$select=id,displayName", headers=hdr, timeout=15)
        if c.status_code >= 400:
            raise RuntimeError(f"Graph {c.status_code}: {c.text[:120]}")
        for ch in (c.json() or {}).get("value") or []:
            if (ch.get("displayName") or "").strip().lower() == channel.lower():
                return f"{CHANNEL_PREFIX}{t['id']}|{ch['id']}"
    return ""


def enabled() -> bool:
    return bool(chat_topic() and _env_posters())


def key_for(branch: str, number) -> str:
    return f"github-pr:{branch}:{number}"


# ── The message ────────────────────────────────────────────────────────────

_SKIP_LINE = re.compile(r"^(#+\s|🤖|generated with|co-authored-by:|---+$|<!--)", re.I)


def summary(body: str) -> str:
    """The first lines of a PR description as plain text: headings, the
    "Generated with" footer, comments and markdown marks left out."""
    text = re.sub(r"<!--.*?-->", "", body or "", flags=re.S)
    lines = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            if lines:
                break                     # the first paragraph (or list) only
            continue
        if _SKIP_LINE.match(line):
            if lines:
                break
            continue
        line = re.sub(r"^[-*+]\s+|^\d+[.)]\s+", "", line)      # list marks
        line = re.sub(r"[*_`]+", "", line)                     # emphasis, code
        line = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", line)   # [text](url) -> text
        lines.append(line)
    out = " ".join(lines).strip()
    return out if len(out) <= SUMMARY_CHARS else out[:SUMMARY_CHARS - 3].rstrip() + "..."


def chat_html(pr: dict, branch: str) -> str:
    e = html_lib.escape
    label, effect = _EFFECT.get(branch, (branch, ""))
    number = pr.get("number", "?")
    title = pr.get("title") or "(untitled)"
    url = pr.get("html_url") or ""
    who = ((pr.get("merged_by") or {}).get("login") or (pr.get("user") or {}).get("login") or "someone")
    head = ((pr.get("head") or {}).get("ref") or "")
    pr_ref = f"<a href=\"{e(url)}\">PR #{e(str(number))}</a>" if url else f"PR #{e(str(number))}"
    about = summary(pr.get("body") or "")
    return (f"<p><strong>Merged to {e(label)}</strong> · {pr_ref} · {e(title)}</p>"
            + (f"<p>{e(about)}</p>" if about else "")
            + f"<p>Merged by {e(who)}" + (f" from {e(head)}" if head else "") + f". {e(effect)}</p>")


# ── Queue and deliver ──────────────────────────────────────────────────────

def _announced_by_build_mode(db, number) -> bool:
    """Merge To Dev queued its own heads-up for this PR (routers/dev_notes.py
    `_merge_card`: "Merging To Dev" with a link ending /pull/<n>)."""
    M = models.TicketTeamsMessage
    rows = (db.query(M.html).filter(M.kind == "build_mode", M.html.like("%Merging To Dev%"),
                                    M.html.like(f"%/pull/{number}'%")).limit(1).all())
    return bool(rows)


def queue(db, pr: dict, branch: str):
    """Queue (not send) the merge notice for a PR merged into `branch`.
    Commits. Returns the row, or None when there is nothing to post (off, a
    repeat delivery, or already announced by Build Mode)."""
    posters = _env_posters()
    if not enabled():
        return None
    number = pr.get("number")
    if number is None:
        return None
    M = models.TicketTeamsMessage
    key = key_for(branch, number)
    if db.query(M.id).filter(M.ticket_id == key, M.kind == KIND).first() is not None:
        return None
    if branch == "dev" and _announced_by_build_mode(db, number):
        return None
    row = M(id=gen_id(), ticket_id=key, agent_email=posters[0], requester_email=posters[0],
            html=chat_html(pr, branch), created_at=now_iso(), kind=KIND)
    db.add(row)
    db.commit()
    return row


def _cached_chat_id(db) -> str:
    s = db.query(models.NexusSetting).filter(models.NexusSetting.key == CHAT_ID_KEY).first()
    if not s:
        return ""
    try:
        v = json.loads(s.value or "{}")
    except (TypeError, ValueError):
        return ""
    return v.get("chatId", "") if v.get("topic") == chat_topic() else ""


def _remember_chat_id(db, chat_id: str) -> None:
    s = db.query(models.NexusSetting).filter(models.NexusSetting.key == CHAT_ID_KEY).first()
    if s is None:
        s = models.NexusSetting(key=CHAT_ID_KEY)
        db.add(s)
    s.value = json.dumps({"topic": chat_topic(), "chatId": chat_id})


def deliver(db, row) -> bool:
    """One delivery attempt for a claimed merge-notice row (teams_post.
    deliver_ticket_row calls this after _claim). Commits the outcome."""
    import bff_session
    from feature_requests import find_chat
    from teams_post import send_channel_message, send_chat_message
    topic = chat_topic()
    team, channel = channel_target()
    errors = []
    cached = row.chat_id or _cached_chat_id(db)
    if cached and bool(team) != cached.startswith(CHANNEL_PREFIX):
        cached = ""                       # the topic moved between a chat and a channel
    for who in _env_posters():
        tok = (bff_session.graph_token_for_email(db, who, bff_session.GRAPH_CHANNEL_SCOPES) if team
               else bff_session.graph_token_for_email(db, who))
        if not tok:
            errors.append(f"{who}: no Teams session" + (" with channel permission" if team else ""))
            continue
        try:
            if team:
                chat_id = cached or find_channel(tok, team, channel)
                if not chat_id:
                    errors.append(f"{who}: no channel {channel} in a team named {team}")
                    continue
                _, team_id, chan_id = chat_id.split("|", 2)
                send_channel_message(tok, team_id, chan_id, row.html)
            else:
                chat_id = cached or find_chat(tok, topic)
                if not chat_id:
                    errors.append(f"{who}: not in a chat named {topic or '(no NEXUS_MERGE_CHAT_TOPIC)'}")
                    continue
                send_chat_message(tok, chat_id, row.html)
        except Exception as e:  # noqa: BLE001 - the next person may be in the chat
            errors.append(f"{who}: {str(e)[:120]}")
            continue
        row.chat_id, row.agent_email, row.sent, row.send_error = chat_id, who, 1, ""
        _remember_chat_id(db, chat_id)
        db.commit()
        return True
    if cached and not row.chat_id:
        _remember_chat_id(db, "")         # nobody could post there: look it up afresh next time
    row.send_error = ("; ".join(errors) or "nobody to post as")[:300]
    db.commit()
    return False


def deliver_now(row_id: str) -> None:
    """The inline attempt, on its own session (run in a thread). A failure
    stays queued for ticket_teams_post_loop's sweep."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        row = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.id == row_id).first()
        if row is not None and not row.sent:
            import teams_post
            teams_post.deliver_ticket_row(db, row)
    except Exception as e:  # noqa: BLE001
        print(f"[merge-chat] inline attempt {row_id}: {e}")
    finally:
        db.close()
