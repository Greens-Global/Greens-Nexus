# The Nexus MCP Server

Lets a person's own AI assistant (Claude Code or another MCP client) read
Nexus as that person. Separate from the Build Mode connector, which stays
Build Mode only.

## What It Is

- Address: `<Nexus API>/nexus-mcp/mcp` (Streamable HTTP, plain JSON).
- Reads by default (writing: see Making Changes). Read tools: `whoami`, `my_work`, `search_tasks`, `get_task`,
  `find_people`, `search_tickets`, `get_ticket`, `search_kb`, `get_kb_page`, and for holders of
  the Underwriting grant `underwriting_deals`, `underwriting_deal`,
  `underwriting_packages`, `underwriting_package_file`,
  `underwriting_reading_format`.
- **Underwriting's one writing tool** (Neil, 12/09/2026: "Token route is
  good"): `underwriting_file_reading` files what an assistant read out of a
  package received as a DRAFT reading - on a package, or as a new package on a
  deal or on none. It sits behind the same three gates as every other change
  (Making Changes, below) and takes Editor in Underwriting. It changes no
  deal, no model and no market study: a person reviews the draft in Nexus and
  keeps what they tick (`docs/Underwriting.md`, "Packages received"). Never
  widen it.
- **Marketing's Google reviews and numbers** (Neil, 12/22/2026): see Google
  Reviews, below.
- A package's file is handed over as its TEXT, in parts, or - for a scan - as
  one page's picture. A file link never leaves through this server.
- The ledger stays in: there is no tool for a deal's twelve months from the
  books, and a reading leaves as counts, never its lines. A figure a person
  kept into a deal's model is the deal's from then on.
- A person sees what their own Nexus access shows them, decided by each
  module's own rule. Never: confidential (Ask HR) tickets, internal ticket
  notes, unpublished pages, HR, pay, Time Sheets, Passwords, personal
  financial statements, accounting, investors.
- It spends nothing of Nexus's: the assistant calls Nexus, Nexus calls nobody.
  The AI switch is not involved.
- What an assistant reads leaves Nexus and goes to its provider under that
  person's own plan. Decide which plans people may use before opening it up.

## Turn It On (Neil or Visesh, Once per Server)

Azure app settings on the API:

- `NEXUS_MCP` = `true`
- `NEXUS_MCP_USERS` = work emails, comma separated (or `everyone`). Blank = nobody.

The API restarts on save. Remove `NEXUS_MCP` to turn it off for everyone.
The first deploy creates `nexus_mcp_tokens`: confirm its Row Level Security is
on with `get_advisors`, on dev and on prod. On prod, set both settings on the
staging slot too, or the next swap drops them.

## Connect From Claude (Each Person, 12/07/2026)

1. Nexus > Profile > Security > Connect an AI Assistant > Copy Address.
2. In Claude's own Connectors (desktop, claude.ai or the phone), choose
   Add Custom Connector, paste the address, click Connect.
3. Nexus opens, signs you in, names the app and the account, and offers
   Can Make Changes where writing is on for you. Allow - and you are back in
   Claude, connected. Disconnect under Profile > Security.

How it works (`routers/nexus_mcp_oauth.py`, OAuth 2.1 as the MCP spec asks):
the MCP endpoint's 401 points to `/.well-known/oauth-protected-resource`;
registration stores nothing (the client id is signed) and accepts only
Claude's return addresses (`https://claude.ai/api/mcp/auth_callback`,
`https://claude.com/...`) and `http://localhost` / `127.0.0.1` - add exact
others with `NEXUS_MCP_OAUTH_REDIRECTS`. ChatGPT connects the same
way and has the SAME ACCESS AS CLAUDE (Neil, 12/24/2026: "it can get same as
Claude ... we have to build for all ai not just Claude"; it was Marketing only
before) - its fixed address
`https://chatgpt.com/connector_platform_oauth_redirect` and its per-connector
`https://chatgpt.com/connector/oauth/<id>` ones. `NEXUS_MCP_CHATGPT=false`
on the server is an emergency off for ChatGPT alone. What an assistant reads
goes to its own provider, and the Allow page says so. Every reply that sends the
browser back carries `iss` (RFC 9207), which ChatGPT expects; authorize sends the browser to the
app's `/connect-ai` page; the code is one-use, five minutes, PKCE S256 only;
a grant (`nexus_mcp_grants`, RLS by the startup sweep - check `get_advisors`
on dev and prod) keeps a refresh token's hash only, rotated on every use,
30 days from last use; access tokens (`nxmcpa_`) are signed, one hour, and
re-read the grant each call. Every step re-checks the read list; writing
needs Make Changes on the grant AND the write list. The person gets a bell
when an app connects. With Claude Team or Enterprise, an admin can add the
connector once for the organization; each person still signs in.

The register / token / well-known routes are in `SHARED_SOURCE_PREFIXES`
(Claude's servers call them for everyone from shared addresses).

## Connect With a Token (Claude Code and Other Tools)

1. Nexus > Profile > Security > Connect an AI Assistant > Make a Token.
2. Copy Command and run it in a terminal:

```
claude mcp add --transport http greens-nexus <Nexus API>/nexus-mcp/mcp --header "Authorization: Bearer <token>"
```

3. `claude mcp list` should show `greens-nexus` as connected.

A token is shown once, dies 30 days after its last use, and is revoked on the
same screen. Never paste one into a chat or a repo file.


## Making Changes (12/07/2026)

Off unless ALL of these hold: `NEXUS_MCP_WRITE` = `true` on the API,
the person is in `NEXUS_MCP_WRITE_USERS` (its own list, or `everyone`), and
their token was made with **Can Make Changes** ticked. Tokens made before
stay read only. Taking someone off the list ends it at their next call.
On prod, set the settings on the staging slot too.

Code: `backend/nexus_mcp_write.py`. Every write goes through the module's
own route function as the person, so the same permission checks, company
wall, bells and emails apply.

| Level | Tools | How |
|---|---|---|
| 1 - your own things | `create_my_task`, `complete_task` / `reopen_task` (your own tasks only), `add_task_comment`, `add_to_my_day`, `create_note`, `teams_places` (lists, posts nothing), `add_picture` and `mark_up_picture` (get a picture ready, tell nobody), `undo_last` | Runs at once |
| 2 - reaches other people | `create_task` (assigned), `update_task`, `file_ticket`, `update_ticket`, `reply_to_ticket`, `post_to_teams`, `reply_to_review`, `reply_to_reviews` | Preview first, then a confirm code |
| 3 - many at once | `import_tasks` (50 rows a call) | The preview is the import engine's dry run, then a confirm code |

Underwriting's `underwriting_file_reading` (in `nexus_mcp_tools.py`, not a row
above) needs the same three and runs at once: it files a draft a person
reviews in Nexus, so there is nothing to preview and nothing to undo.

- **Confirm code:** signed with the server key, names the person, the tool
  and a hash of the arguments, dies in 10 minutes, used once (its claim is a
  row in `nexus_idempotency_keys`). A refused write frees it to try again.
- **Daily cap:** `NEXUS_MCP_WRITE_DAILY` records a day per person
  (default 100, UTC day; an import counts its rows).
- **Undo:** `undo_last` takes back the latest change for 15 minutes - tasks
  to the Trash, fields back, comment removed, off My Day, note to the Trash.
  A ticket, who is on it, or a ticket reply has been told to people: no undo.
  A Google review reply comes off Google, or the one before it goes back.
- **People (Neil, 12/23/2026):** `find_people` looks someone up on the People
  list by name, email, job title or department - the picker's own list
  (`/myhr/directory`): its company wall, no one who left, a guest only for
  someone who may assign work to one. `get_task` shows the collaborators beside
  the assignees. `create_task` takes `collaborators`; `update_task` takes
  `add_collaborators` and `remove_collaborators`, which change only the people
  named. Each person is an email or a name; a name that could be two people is
  refused with both, never guessed.
- **Who is on a ticket (Neil, 12/24/2026):** `file_ticket` takes `assignee`
  and `collaborators`; `update_ticket` assigns a ticket already filed, takes
  its assignee off, and adds or removes collaborators. A ticket has ONE
  assignee: when several people should handle it, the rest are collaborators.
  The rules are the ticket module's own: only the service desk assigns, a
  ticket in progress is handed on by its assignee or a manager, one awaiting
  approval is not assigned, a collaborator is staff on the People list. The
  preview asks all of them first, and says who Nexus will tell. `get_ticket`
  shows the collaborators beside the assignee. Nothing else about a ticket
  changes from here (status, priority, department, notes).
- **Marked:** comments and ticket replies end with "(via AI assistant)".
  Every write leaves an AuditLog row `nexus_mcp_did_<tool>` with the record
  id and how to undo it, never the words.
- **Never:** deleting, approvals, Time Sheets, signing, pay, HR, Passwords,
  Ask HR tickets, internal ticket notes, settings, Workflows, Act As.

- **Teams (12/15/2026, `teams_places.py`):** "send the release note to the
  operations team" from Claude Code or the Claude app. `teams_places` reads
  the channels ("Team > Channel") and chats the person is in, live from
  their own Teams with their own delegated token (the Beginning of Day
  channel scopes, the ticket chat scopes) - Teams membership is the only
  rule, nothing is stored. `post_to_teams` takes an id or exact name from
  that list (a channel name alone works when only one team has it; a
  channel always wins over a chat of the same name), labels each place
  "Channel in the <Team> team", "Group chat" or "One-on-one chat", shows
  the place and the words in the preview, and posts as the person with the
  "Sent by Nexus" line and "(via AI assistant)". No undo: delete it in
  Teams. No token = the person opens Nexus in the browser and signs in.
- **Pictures in a Teams post (12/23/2026, `mcp_pictures.py`):** the
  assistant takes the screenshot with its own tools (Nexus cannot see a
  person's screen) and saves a file. `add_picture` answers with a one-time
  upload address (15 minutes, one picture, nothing readable through it), the
  file goes there with `curl -T`, and `post_to_teams` takes the ids in
  `pictures` (4 at most) and shows them inside the message, where a paragraph
  is only "[picture 1]", else at the end. `mark_up_picture` draws on one -
  box, circle, arrow, line, highlight, number, text, hide, crop - and always
  makes a NEW picture, so one already previewed never changes. "hide" is a
  solid block in a flat image: what was under it is gone from that picture.
  Every picture is drawn again on arrival (no metadata, 700 KB each). They
  wait in `task-files/mcp-pictures/` and go once posted, or after a day at
  the person's next picture. An assistant that cannot send a file (the Claude
  phone app) cannot use this.

## Google Reviews (Neil, 12/22/2026)

"We should be able to manage reviews from within our Claude/chatgpt accounts."
Plan: https://claude.ai/artifact/X6kgu7zb5dTixzUfJWzDBh. Code:
`backend/nexus_mcp_marketing.py`.

- **The person's own Nexus access, exactly** (Neil: "only same access that they
  would have in nexus"). No setting narrows or widens it for assistants. Asked
  at every call, by Marketing's own rules: the Marketing grant (Viewer reads,
  Editor replies; an Administrator by tier) and their location groups
  (`marketing_reach`). A review outside them reads as "Review not found".
  Someone without Marketing, or with no location of theirs, is not shown the
  tools.
- **Reading:** `list_reviews`, `get_review`, `marketing_numbers` (rating,
  waiting reviews, Business Profile views and calls, Google Ads results).
- **Replying:** `reply_to_review` (one, or replacing a reply) and
  `reply_to_reviews` (10 at most, 3 stars and up, no reply yet - a 1 or 2 star
  review is answered by itself). Both are level 2: a preview, then a one-use
  code.
- **Google is read again at the preview and at the yes.** The code carries a
  print of what was shown; a review whose stars, words or reply changed since is
  not answered.
- The preview refuses a blank left in ("{phone}", "[Name]") and points out a link
  or a phone number that is not the location's.
- **No AI mark on Google.** Nexus says "Replied by Amy using Claude" on the
  review and in its History (`replied_via`, `marketing_review_actions.via`); the
  app is read from the address it returns to, never the name it gives itself.
- **Undo** for 15 minutes; a reply somebody changed since is left alone.
- **Medical listings** follow the same access. The tools tell the assistant never
  to confirm that a reviewer is or was a patient; that is guidance, not a check -
  the person reads the preview.
- **Never here:** deleting an older reply, posts, photos, the listing, ad
  changes, leads (customers' contact details).
- **Every assistant has the same access** (Neil, 12/24/2026): every tool the
  person has, by the same checks - never a list of its own. ChatGPT needs a
  Business or Enterprise/Edu workspace, on the web, where an admin adds the
  address. `NEXUS_MCP_CHATGPT=false` ends every ChatGPT connection at its next
  call.
- Dev cannot write to Google (`dev_guard.py`), so a reply is only ever posted from
  production.

**To give it to someone:** their email goes in `NEXUS_MCP_USERS` and
`NEXUS_MCP_WRITE_USERS` (staging slot too), then they connect with Can Make
Changes ticked.

## Adding a Tool

In `backend/nexus_mcp_tools.py`. Call the module's own read rule, never a
second one; return only the fields needed; add a test in `test_nexus_mcp.py`
that someone without access gets nothing. A tool that writes, or that reaches
a module in the "Never" list, needs Neil's decision first. A handler that
writes commits itself (`_call` rolls the session back after every call) and
is registered with `write=True`, so clients are told it is not read-only;
`test_one_tool_writes_and_the_list_is_the_list` names every tool that may.
A new tool reaches every assistant alike.
