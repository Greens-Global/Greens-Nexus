---
paths:
  - "frontend/src/tasks/Changelog*"
  - "frontend/src/builders/**"
  - "frontend/src/release/**"
  - "frontend/src/components/Dev*.jsx"
  - "frontend/src/lib/devSite.js"
  - "frontend/src/lib/devTab.js"
  - "frontend/src/lib/changelog*.js"
  - "frontend/src/lib/whatsNewAccess.js"
  - "backend/changelog_*.py"
  - "backend/routers/changelog_*.py"
  - "backend/routers/builders.py"
  - "backend/routers/release_readiness.py"
  - "backend/release_readiness.py"
  - "backend/feature_request*.py"
  - "frontend/scripts/builders/**"
---

# What's New, Builders, the dev site's marks and feature requests

- **What's New is in the top bar (Neil, 12/16/2026: "What's new doesn't have
  it's navigation in the top navigation bar"; "Give this UI and UX a full
  pass"; `tasks/ChangelogView.jsx`).** On a computer the header carries the
  tabs - Latest, Timeline, Map, Status, and for those who manage updates
  Manage LAST with the waiting count as a plain number (it replaces Pranshu's
  10/16/2026 "Manage is a button", which a phone keeps) - and the page never
  repeats "What's New". Every tab's first line ends in Follow and ONE "+ New"
  (Update, Feature Request, Incident, Known Issue, Planned Window - each row
  only for someone who may make it; a reader gets New Feature Request);
  Status has no "+ New" of its own. LATEST is a front page
  (`LatestRegister`), not cards: the week in one sentence whose phrases
  narrow the list ("12 updates this week - 7 bug fixes, 3 new features"),
  then - set apart from the sentence, beside the module's buttons - ONE Show
  switch: All Updates, For You, and "2 New" (since your last visit) when
  there is any (Neil, 12/16/2026: "easy to get lost as they just follow the
  text"). A choice between ways to see the list is drawn as a control (`Seg`,
  the Tasks module's segmented switch), never as words running on from the
  line; Group by is the same switch, and what the list is narrowed to is
  named beside the list's title, each with its own way out. Then The Week's
  Biggest Changes (three at most, by rule - `headlinesOf`: new features
  first, then the most files changed, never a copy to production), then
  Every Update. Neil's second pass (12/16/2026: "it should say who the
  developer was", "put the PR number on it", "it should start with what the
  change is", then "too busy ... simplicity and clarity"): ONE UPDATE IS ONE
  ROW that STARTS with its kind (`KindWord`) - the kind is the only color on
  the row - then the title and one line of what it is, then where it landed,
  who built it (`Builders`) and the PR number (opens GitHub), each one quiet
  line. Never bring back on a row: the change list, "Also <modules>", the
  time, a column headings row, bars in the side lists. The list is cut by
  Day (the default), Kind, Place or Developer (`sectionsOf`, kept in this
  browser); a group of 9 or more opens on 6 with Show N More. The page reads
  as parts: a part's name is large with a wide gap over it, a day sits over
  a darker rule, rows are parted by the faintest line, and the side column
  stands behind a line of its own. Beside the list (under it when there is
  no room): Last 14 Days (a small column chart whose days jump to that day),
  Who Built It (a name narrows the list to theirs), Where the Work Went (a
  place narrows the list) and Coming Next (the Map's open pull requests into
  `dev`, never for a guest) - each a name and a number. A row says in WORDS
  what a card said with chips (Breaking Change, an issue's state, Going
  Away, the version, "Action Required: ..." in red) and opens the update,
  where the change list, reactions and comments live. WHO BUILT IT IS PEOPLE
  ONLY (Neil, 12/16/2026: "People only ... everyone uses Claude"): the
  assistant GitHub lists as a co-author is never a developer on an update -
  ONE rule on the server, `changelog_prs.people_only` (when an update is
  drafted and whenever one is read), so Latest, the Timeline and the opened
  update all say the same. WHERE an update landed is `placeOf`; when its
  words name no place it is the module most of its files are in
  (`mapModules`), and only then Across Nexus (Neil, 12/16/2026). Timeline is one filter line with the
  rest under More Filters and one count ("3 of 5 updates"). Manage's
  numbers are one sentence, never tiles. STATUS keeps every module's row
  with its 90-day marks - Neil, 12/16/2026: "the graphical UI looks better
  and more professional" - never fold the quiet modules away. Phones keep
  their cards and their own header (a follow-up). Tests that need the phone
  layout call `changelogTestWindow.onPhone()`.
- **Dev is told apart, and the release stays on GitHub (Neil, 12/21/2026,
  `components/DevBar.jsx`, `lib/devTab.js`, `release/ReleaseTab.jsx`,
  `release_readiness.py`).** On the dev site only (the SERVER says,
  `lib/devSite.js`): the blue Development Environment bar - never a close
  button (Neil) - with the updates not in production, the alerts dev held back
  in the last 7 days (Administrators) and Open in Production (a phone gets one
  thin line - Neil: "I don't want it so big" - whose name opens the same facts,
  `components/DevSheet.jsx`); and the browser
  tab reads "DEV · Nexus" with a blue icon. How many updates are on `dev` and
  not on `main` is ONE count, `testingTotal` on `GET /nexus-map/pulls` - the
  bar, What's New > Latest (Coming Next) and Release read it, never a second
  one. What's New > Release (Super Administrators, `GET /whats-new/release`)
  says whether dev is ready: the checks on dev, production fixes missing from
  dev, new database tables, what is waiting and who built it. It READS only: a
  part GitHub would not answer is named and is never "ready". A person merges
  the release on GitHub - never add a "sync to production" button, a merge to
  `main` or a token that can write to it (the dev site is the thing being
  tested), and never a copy of production into dev on demand (it would wipe
  testing under way).
- **What's New > Builders (Neil, 12/16/2026: "Administrators", "its own" tab,
  keep Written With Claude; `builders/BuildersTab.jsx`,
  `routers/builders.py`).** Who built Nexus: share of the code in Nexus
  today (git blame), lines added, commits and pull requests (All Time / 90 /
  30 days), Written With Claude, the last 12 weeks and who built each module.
  Its own tab before Manage, for Administrators and Super Administrators only
  (`GET /whats-new/builders`, a 403 for anyone else, never a guest). Counted
  by both API deploys (`frontend/scripts/builders/count.mjs`, full history,
  the pull requests' authors through the workflow's own token) into
  `backend/builders_stats.json` - gitignored, never in the website, and a
  count that fails never fails a deploy. Claude's own commits are credited to
  whoever opened the pull request they shipped in. A new developer is one
  line in `count.mjs PEOPLE` and one in `changelog_prs.GITHUB_PEOPLE`. The
  11/17 look: sentences and a register, no tiles, pills or medals.

- **Feature requests are tickets** (Oct 23 2026, `feature_requests.py`): a
  request from What's New is filed as a `feature_request` ticket through
  `tickets.file_ticket`, and every such ticket (whatever door) gets a What's
  New status card (`changelog_feedback.ticket_id`). The card's comments ARE
  the ticket thread (`/task-changelog/requests/{id}/comments` ->
  `post_ticket_comment`) - never store request comments anywhere else. Each
  new request is posted to the "Nexus - Feedback and Bugs" Teams chat via the
  ticket Teams queue (`kind='feedback_chat'`), as the requester if they are in
  the chat, else the assignee, else `NEXUS_FEEDBACK_CHAT_POSTERS`.
  ONE status story: the request status (What's New Manage) leads and
  `push_status_to_ticket` moves the ticket (Shipped = Resolved, Declined =
  Closed, the rest Open / In Progress; no ticket email for it - the What's
  New bell is the notice); a ticket resolved / closed / reopened by ANY path
  moves the request via the before_flush hook in `feature_request_sync.py`
  (wired in `database.py`) - do not add per-route sync calls.
