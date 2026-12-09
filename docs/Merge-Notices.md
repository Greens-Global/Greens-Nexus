# Merge Notices in the Team Chat

Every pull request merged into `dev` or `main` posts one message to the team's
Teams group chat (Neil, 12/08/2026): the PR number and title as a link, the
first lines of its description, who merged it and from which branch, and what
it means for the site ("the dev API restarts for about 4 minutes").

It comes from the GitHub webhook Nexus already has (`/webhooks/github`, which
bells the Super Administrators), so it covers every merge - the GitHub button,
a terminal, anyone's Claude. Code: `backend/merge_chat.py`.

## Turn It On (Neil or Visesh)

Azure app settings, on the dev API for merges into `dev` and on the prod API
AND its staging slot for merges into `main`:

- `NEXUS_MERGE_CHAT_TOPIC` = the group chat's name, exactly as Teams shows it.
- `NEXUS_MERGE_CHAT_POSTERS` = work emails, comma separated. The notice goes
  out as the first of them who is signed in to Nexus on that site and is a
  member of the chat (the same delegated Teams token BOD / EOD posts use).

Both blank = off. The GitHub webhook must be registered for that API with
`GITHUB_WEBHOOK_SECRET` (see `routers/github_webhook.py`).

## How It Behaves

- One post per PR: a webhook GitHub delivers again is not posted twice.
- A PR merged with Build Mode's Merge To Dev already sent its own heads-up, so
  the webhook does not post it again.
- Delivery rides the ticket Teams queue (`ticket_teams_message`, kind
  `merge_chat`): one attempt right away, then the sweep retries for up to 48
  hours. A post that cannot go keeps its reason in `send_error` ("not in a chat
  named ...", "no Teams session").
- The message ends with the usual quiet "Sent by Nexus" line.
