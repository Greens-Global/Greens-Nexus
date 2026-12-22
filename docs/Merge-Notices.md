# Merge Notices in Teams

Every pull request merged into `dev` or `main`, by anyone, posts one message
to the IT team's **-Announcements** channel in Teams (Neil, 12/08/2026 and
12/22/2026): the PR number and title as a link, the first lines of its
description, who merged it and from which branch, and what it means for the
site ("the dev API restarts for about 4 minutes").

It comes from the GitHub webhook Nexus already has (`/webhooks/github`, which
bells the Super Administrators), so it covers every merge - the GitHub button,
a terminal, anyone's Claude. Code: `backend/merge_chat.py`.

**Production posts them all**, merges into `dev` included: the dev site never
sends to Teams (`backend/dev_guard.py`), and GitHub tells both sites about every
merge. So a change to this code takes effect with the next production release.

## Nothing to Set Up

- **Where:** `CHANNEL` in `backend/merge_chat.py`. To move it, change that line.
- **Who it posts as:** the person who merged. If they have no Teams session in
  Nexus (production), another developer posts it, and the message still says
  who merged. The developers are `GITHUB_PEOPLE` in `backend/changelog_prs.py`:
  a new developer is one line there.
- `NEXUS_MERGE_CHAT_TOPIC` and `NEXUS_MERGE_CHAT_POSTERS` in Azure are no
  longer read and can be deleted whenever convenient.

## How It Behaves

- One post per PR: a webhook GitHub delivers again is not posted twice.
- Do not also post a merge by hand (or have Claude do it) - it would show twice.
  A summary of a production release is still welcome.
- Delivery rides the ticket Teams queue (`ticket_teams_message`, kind
  `merge_chat`): one attempt right away, then a retry every 3 minutes, 40 at
  most. A post that cannot go keeps its reason in `send_error`.
- The message ends with the usual quiet "Sent by Nexus" line.
