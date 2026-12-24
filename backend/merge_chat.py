"""Merge notices in the team chat (Neil, 12/08/2026: "Please enable so the
communication improves on merges and we get heads up on each item").

Every pull request merged into `dev` or `main` posts ONE message to the
team's Teams group chat - the PR's number and title, what it does (the first
lines of its description), who merged it and what that means for the dev or
production site. It fires from the GitHub webhook (routers/github_webhook.py)
that already bells the Super Administrators, so it covers every merge however
it was made - the GitHub button, a terminal, anyone's Claude - and nobody has
to remember to announce it.

WHERE it posts is `CHANNEL` below and WHO it posts as is the person who merged
(Neil, 12/22/2026: "make this happen not using azure ... at a project level
for all of us"): no server setting. The two Azure settings it read before
named a chat that no longer existed, and 191 notices never went out. When the
person who merged has no Teams session in Nexus, one of the other developers
(changelog_prs.GITHUB_PEOPLE) posts it; the message always says who merged.

PRODUCTION posts every merge, into dev and main alike (Neil, 12/22/2026): the
dev API may not post to Teams (dev_guard.py) - its posts were answered as sent
and never arrived - so it queues none.

Delivery rides the ticket Teams queue (`ticket_teams_message`, kind
"merge_chat", `ticket_id` = "github-pr:<branch>:<number>") like the feature
request post (feature_requests.py): one inline attempt after the webhook
answers, then teams_post's sweep retries, and a failure keeps its reason in
send_error - never dropped silently. The ticket_id is also the dedupe key: a
webhook GitHub redelivers is posted once.

EVERY PROJECT (Neil, 12/23/2026: "all merges both dev and prod for the entire
project ... and for the greens storage website project ... make it clear in
the message if it is dev or prod"): `PROJECTS` lists each repository whose
webhook points here, its name and what a merge into dev or main does. The
first line of every post names the project and says DEV or PRODUCTION. Greens
Nexus keeps its old dedupe key; another project's key carries its repository
name, since PR numbers repeat across repositories. A repository not listed is
ignored.
"""
import html as html_lib
import json
import re

import models
from changelog_prs import GITHUB_PEOPLE
from routers.task_util import gen_id, now_iso

KIND = "merge_chat"
CHANNEL = ("IT", "-Announcements")          # Team, channel - as Teams shows them
CHAT_ID_KEY = "merge_chat_id"
SUMMARY_CHARS = 400

BRANCH_WORD = {"dev": "DEV", "main": "PRODUCTION"}

NEXUS = "greens-global/greens-nexus"

# Each repository whose merges are announced: (name, what a merge into each branch does).
PROJECTS = {
    NEXUS: ("Greens Nexus", {
        "dev": "The dev site updates in about a minute and the dev API restarts for about 4 minutes - "
               "if you are testing on dev, expect a short interruption.",
        "main": "nexus.greensglobal.com updates in about a minute and the production API in a few minutes.",
    }),
    "greens-global/greens-storage": ("Greens Storage Website", {
        "dev": "dev.greens-storage.pages.dev updates in a few minutes.",
        "main": "The production branch: dev.greensstorage.com updates in a few minutes (it shows production "
                "until the production site is set up).",
    }),
}


def project_of(full_name) -> str:
    """The PROJECTS key for a webhook's repository.full_name, '' when it is not
    one we announce. A payload with no repository is Greens Nexus (its own hook)."""
    key = str(full_name or NEXUS).strip().lower()
    return key if key in PROJECTS else ""


def posters(first: str = "") -> list:
    """Whose Teams session may post it: the person who merged, then the other developers."""
    return list(dict.fromkeys([e for e in [first] if e] + [email for _name, email in GITHUB_PEOPLE.values()]))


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


def key_for(branch: str, number, repo: str = NEXUS) -> str:
    if repo == NEXUS:
        return f"github-pr:{branch}:{number}"
    return f"github-pr:{repo.split('/')[-1]}:{branch}:{number}"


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


def merger(pr: dict) -> tuple:
    """(GitHub login, (name, work email)) of who merged it; blanks when not one of ours."""
    login = ((pr.get("merged_by") or {}).get("login") or (pr.get("user") or {}).get("login") or "")
    return login, GITHUB_PEOPLE.get(login.lower(), ("", ""))


def chat_html(pr: dict, branch: str, repo: str = NEXUS) -> str:
    e = html_lib.escape
    project, effects = PROJECTS.get(repo, PROJECTS[NEXUS])
    label, effect = BRANCH_WORD.get(branch, branch), effects.get(branch, "")
    number = pr.get("number", "?")
    title = pr.get("title") or "(untitled)"
    url = pr.get("html_url") or ""
    login, person = merger(pr)
    who = person[0] or login or "someone"
    head = ((pr.get("head") or {}).get("ref") or "")
    pr_ref = f"<a href=\"{e(url)}\">PR #{e(str(number))}</a>" if url else f"PR #{e(str(number))}"
    about = summary(pr.get("body") or "")
    return (f"<p><strong>{e(project)}: Merged to {e(label)}</strong> · {pr_ref} · {e(title)}</p>"
            + (f"<p>{e(about)}</p>" if about else "")
            + f"<p>Merged by {e(who)}" + (f" from {e(head)}" if head else "") + f". {e(effect)}</p>")


# ── Queue and deliver ──────────────────────────────────────────────────────

def queue(db, pr: dict, branch: str, repo: str = NEXUS):
    """Queue (not send) the merge notice for a PR of `repo` merged into
    `branch`. Commits. Returns the row, or None for a repeat delivery."""
    number = pr.get("number")
    if number is None or repo not in PROJECTS:
        return None
    M = models.TicketTeamsMessage
    key = key_for(branch, number, repo)
    if db.query(M.id).filter(M.ticket_id == key, M.kind == KIND).first() is not None:
        return None
    who = posters(merger(pr)[1][1])[0]
    row = M(id=gen_id(), ticket_id=key, agent_email=who, requester_email=who,
            html=chat_html(pr, branch, repo), created_at=now_iso(), kind=KIND)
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
    return v.get("chatId", "") if v.get("topic") == " > ".join(CHANNEL) else ""


def _remember_chat_id(db, chat_id: str) -> None:
    s = db.query(models.NexusSetting).filter(models.NexusSetting.key == CHAT_ID_KEY).first()
    if s is None:
        s = models.NexusSetting(key=CHAT_ID_KEY)
        db.add(s)
    s.value = json.dumps({"topic": " > ".join(CHANNEL), "chatId": chat_id})


def deliver(db, row) -> bool:
    """One delivery attempt for a claimed merge-notice row (teams_post.
    deliver_ticket_row calls this after _claim). Commits the outcome."""
    import bff_session
    from teams_post import send_channel_message
    team, channel = CHANNEL
    errors = []
    cached = row.chat_id or _cached_chat_id(db)
    for who in posters(row.requester_email):      # requester_email = who merged
        tok = bff_session.graph_token_for_email(db, who, bff_session.GRAPH_CHANNEL_SCOPES)
        if not tok:
            errors.append(f"{who}: no Teams session with channel permission")
            continue
        try:
            chat_id = cached or find_channel(tok, team, channel)
            if not chat_id:
                errors.append(f"{who}: no channel {channel} in a team named {team}")
                continue
            _, team_id, chan_id = chat_id.split("|", 2)
            send_channel_message(tok, team_id, chan_id, row.html)
        except Exception as e:  # noqa: BLE001 - the next person may be in the channel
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
