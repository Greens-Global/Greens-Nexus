# Build Mode (Oct 24 2026)

Build Mode is a developer tool inside Nexus. A Super Administrator (or anyone whose
Access Group grants the `build-mode` module) turns it on from the profile menu
(top right), pins comments and markup onto any element of the live app, edits
text and styles in place, records screen and voice, and sends the collected
pins to Claude Code running in their own VS Code terminal. Claude Code fixes
them, opens a PR, writes progress and the PR back onto the pins; when the PR
merges to dev the pin turns into "Fixed - Verify" and the author accepts or
reopens it where the bug was.

GitHub Issues as a dispatch target is a LATER setting: the field is reserved
(`dispatchTarget`), the server refuses `github` with 400 for now.

Naming in copy: the feature is "Build Mode"; one captured item is a "Pin"; a
group collected together is a "Build Session". Identifiers: `dev_notes`,
`/dev-notes`, module id `build-mode`.

Everything user-facing follows CLAUDE.md: Title Case titles / buttons / status
labels, sentence-case body copy, American English, MM/DD/YYYY and 12-hour
times (`frontend/src/lib/datetime.js` on the frontend, `task_due.us_date` on
the backend), plain hyphens never em dashes.

Pieces:

- backend `routers/dev_notes.py` (this document's sections 1, 2, 4), models
  `DevNote`, `DevNoteSession`, `DevNoteToken` at the end of `models.py`;
- frontend `frontend/src/devnotes/` (section 6);
- the watcher, the CLI and the `/build-notes` skill under `tools/build_notes/`
  and `.claude/skills/build-notes/` (section 5).

---------------------------------------------------------------------------
## 1. Access

(Changed 11/12/2026 - Build Mode is its own grant and no tier opens it by
itself; section 8.1 is the rule now. The paragraphs below are the Oct 24 design.)

`backend/routers/dev_notes.py` gate, used by every endpoint:

    allowed = auth.is_global_admin(user, db) or _module_level(email, "build-mode", db) >= viewer

Implemented as the dependency `require_build_mode`, which returns the user or
raises 403 "Build Mode is not enabled for you". Administrators do NOT get it
by role alone (the bypass is Super Administrator group membership or the grant - the
same idea as `act_as.py`'s `act-as` grant). The frontend adds
`{ id: 'build-mode', label: 'Build Mode' }` to the MODULES catalog in
`frontend/src/contexts/RoleContext.jsx` so Access Groups can grant it. The UI
shows the menu item only when `GET /dev-notes/enabled` returns
`enabled: true` - the server is the one source of truth; the frontend never
decides access itself.

CLI access: a Build Token (section 5). The dependency
`require_build_mode_or_token` accepts a normal signed-in user OR
`Authorization: Bearer nxbn_...`; a token resolves to its owner's email and
the SAME access check runs on every call (a person removed from the group
loses the token's power immediately). An unknown, expired or revoked token is
401; a valid token whose owner lost access is 403.

---------------------------------------------------------------------------
## 2. Data model (`backend/models.py`, at the end)

### `dev_notes` (model `DevNote`) - one Pin

| column | type | notes |
|---|---|---|
| id | String pk | uuid4 str |
| session_id | String default '' | FK-ish to dev_note_sessions.id ('' = no session yet) |
| number | Integer default 0 | pin number shown on screen, per session (1, 2, 3...) |
| kind | String default 'bug' | bug \| change \| question \| edit |
| priority | String default 'normal' | blocking \| normal \| nice |
| status | String default 'open' | see state machine |
| comment | Text default '' | the author's comment (markdown-ish plain text) |
| thread | JSON default list | [{id, by, at, kind: 'comment'\|'claude'\|'progress'\|'system', text, image_url}] |
| route | String default '' | activeView (e.g. 'tasks') |
| sub | String default '' | activeSub (e.g. 'home') |
| url | String default '' | window.location.href at capture |
| build_id | String default '' | import.meta.env.VITE_BUILD_ID of the capturing tab |
| viewport | JSON default dict | {w, h, dpr, ua, phone: bool, theme: 'light'\|'dark'} |
| target | JSON default dict | section 3 |
| markup | JSON default dict | section 3 |
| edit | JSON default dict | section 3 (Edit In Place diff) |
| screenshot_url | String default '' | cropped element shot WITH markup burned in (PNG) |
| page_shot_url | String default '' | full viewport shot WITH markup (PNG) |
| video_url | String default '' | webm |
| contact_sheet_url | String default '' | PNG grid of keyframes from the recording |
| transcript | Text default '' | speech-to-text of the recording / voice note |
| attachments | JSON default list | [url] pasted images and "after" shots |
| console_log | JSON default list | [{level, text, at}] ring buffer since mode on (max 50) |
| network_log | JSON default list | [{method, path, status, ms, at}] (max 30) |
| dispatch_target | String default 'local' | local \| github (github refused with 400 for now) |
| dispatched_at | String default '' | iso |
| progress | String default '' | latest one-line progress from Claude Code |
| progress_at | String default '' | |
| branch | String default '' | |
| pr_url | String default '' | |
| pr_number | Integer default 0 | |
| github_issue | Integer default 0 | reserved |
| fixed_build_id | String default '' | merge commit sha of the PR that fixed it |
| fixed_at | String default '' | |
| verified_by | String default '' | |
| verified_at | String default '' | |
| reopen_count | Integer default 0 | |
| created_by | String default '' | email, lower |
| created_at | String default '' | iso UTC |
| updated_at | String default '' | iso UTC |
| actions | JSON default list | the last 30 user actions before the pin: [{t, type: click\|input\|nav\|key\|scroll, label, selector, value (masked by the client), view, sub}] |
| state | JSON default dict | the target's React props/state snapshot (size-capped by the client) |
| verification | JSON default dict | written by the CLI (`POST /cli/verify/{id}`): {repro: {script, before, after}, styleCheck: {passed, checks: [{prop, expected, actual, ok}]}, visual: {beforeUrl, afterUrl}, at} |
| purge_at | String default '' | set when the pin reaches done or dismissed (now + 30 days); media is purged after it |

`target` may also carry `source: {file, line, col}` (passed through). A
`network_log` entry may carry `requestBody` and `responseBody` strings
(masked by the client); the server caps every string inside an entry at
2 KB. `console_log` keeps the last 50 entries, `network_log` the last 30,
`actions` the last 30.

Screens Build Mode never captures: `BLOCKED_ROUTES = ("pfs", "credvault")`
in the router. `GET /enabled` returns them as `blockedRoutes` so the client
refuses to capture there, and `POST /` answers 400 "Build Mode is off on
this screen" for a pin whose `route` is one of them.

### `dev_note_sessions` (model `DevNoteSession`) - one Build Session

| column | type | notes |
|---|---|---|
| id | String pk | |
| title | String default '' | e.g. "Tasks Home polish 10/24" (auto "Build Session MM/DD/YYYY h:mm AM" when blank; the time is UTC - rename it from the Sessions tab) |
| status | String default 'collecting' | collecting \| sent \| building \| pr_open \| fixed \| done |
| created_by | String default '' | |
| created_at, updated_at, dispatched_at | String default '' | |
| branch, pr_url | String default '' | |
| pr_number | Integer default 0 | |
| note_count | Integer default 0 | maintained on write |

A user has at most ONE `collecting` session at a time; new pins join it
(created on first pin; on Postgres the creation takes a per-author advisory
lock, and a duplicate that slips through is folded into the oldest). Dispatch
moves it to `sent`. Pins created after that start a new collecting session.
A session that was never dispatched (`dispatchedAt` '') stays `collecting`
whatever its pins do - dismissing its only pin does not close it.

Size caps on input (413 naming the field): each JSON object field (`state`,
`target`, `markup`, `edit`, `viewport`, `verification`) 64 KB serialized;
`comment` and `transcript` 20 KB.

### `dev_note_tokens` (model `DevNoteToken`)

| column | type | notes |
|---|---|---|
| id | String pk | |
| email | String | owner |
| label | String default '' | e.g. "Neil's MacBook" |
| token_hash | String | sha256 hex of the full token; the token itself is never stored |
| created_at, expires_at, last_used_at, revoked_at | String default '' | |

Token format: `nxbn_` + 43 urlsafe chars (`secrets.token_urlsafe(32)`),
expires 30 days after minting, shown ONCE in the mint response.
`last_used_at` is rewritten at most once a minute (the watcher polls every
~25 s).

### Per-user settings
Stored as a `NexusSetting` row, key `dev_notes:<email>`, value JSON:
`{"sendInstantly": false, "dispatchTarget": "local", "pinsOnLoad": true}`.

New tables: `create_all` creates them; `_enable_rls_everywhere` in `main.py`
turns RLS on at startup. Still: the release runs `get_advisors` on dev and
prod. No ALTER lines are needed for brand-new tables; a column added after
the first release goes in BOTH migration lists in `main.py`.

### Status state machine (Pin)

    open ──(dispatch)──> dispatched ──(cli claim)──> building
    building ──(cli reply --needs-input)──> needs_input ──(author replies)──> building
    building ──(cli complete)──> pr_open ──(GitHub PR merged to dev; webhook)──> fixed
    fixed ──(author accepts)──> done
    fixed ──(author reopens)──> open   (reopen_count+1; dispatched at once if sendInstantly)
    any (not done) ──(author)──> dismissed ──(author)──> open
    question: building ──(cli reply with --answered)──> done (no PR)

An illegal transition is a 409 whose detail names the pin and its status.

Session status follows its pins: sent when dispatched; building when any pin
is building or waiting on an answer; pr_open when complete is called; fixed on
merge; done when every pin is done or dismissed.

---------------------------------------------------------------------------
## 3. JSON shapes the frontend writes (and the CLI brief prints)

### target
```json
{
  "selector": "main > div.tasks-home > section:nth-of-type(2) > button.secondary-btn",
  "tag": "button", "id": "", "classes": ["secondary-btn"],
  "attrs": {"data-tour": "...", "aria-label": "...", "role": "...", "name": "...", "type": "..."},
  "text": "Mark All Read",              // visible text, trimmed, max 300 chars
  "rect": {"x": 812, "y": 240, "w": 120, "h": 32, "pageX": 812, "pageY": 1040},
  "mode": "element" | "region",          // region = dragged rectangle, selector = deepest common ancestor
  "headings": ["Tasks", "Home", "Updates"],   // nearest h1..h4 / section titles up the tree, top-down
  "breadcrumb": "Tasks > Home",
  "html": "<button class=...>...</button>",   // outerHTML of the target, max 4000 chars, scripts stripped
  "components": ["TasksHome", "UpdatesCard", "UpdateRow"],  // React fiber chain, nearest last; [] when minified away
  "record": {"ids": ["t_8f21"], "keys": ["data-task-id"], "queryKeys": [["tasks","home"]]}  // what data the element shows, best effort
}
```

### markup
```json
{
  "base": "page",                       // coordinates are viewport CSS px at capture; also saved relative to target.rect in "rel"
  "items": [
    {"type": "rect",      "x": 800, "y": 230, "w": 140, "h": 50, "color": "#ef4444", "width": 3},
    {"type": "arrow",     "x1": 700, "y1": 300, "x2": 810, "y2": 250, "color": "#ef4444", "width": 3},
    {"type": "path",      "points": [[x, y], ...], "color": "#3b82f6", "width": 3},
    {"type": "highlight", "x": 0, "y": 0, "w": 0, "h": 0, "color": "#facc15"},
    {"type": "text",      "x": 0, "y": 0, "text": "move this up", "color": "#111827", "size": 16},
    {"type": "redact",    "x": 0, "y": 0, "w": 0, "h": 0}   // blurred in BOTH screenshots before upload, never stored as pixels
  ],
  "rel": {"ox": 812, "oy": 240}         // target.rect origin at capture - lets pins re-render after layout shifts
}
```

### edit (Edit In Place)
```json
{
  "text":   {"before": "Mark all read", "after": "Mark All Read"},
  "styles": [{"prop": "padding", "before": "8px 12px", "after": "12px 16px"},
             {"prop": "color", "before": "rgb(107,114,128)", "after": "rgb(17,24,39)"}],
  "note":   "auto-generated sentence: Change the text from 'Mark all read' to 'Mark All Read'; padding 8px 12px -> 12px 16px."
}
```

### thread entry
```json
{"id": "uuid", "by": "neil@greensglobal.com" | "claude", "at": "iso", "kind": "comment"|"claude"|"progress"|"system", "text": "...", "imageUrl": ""}
```
(stored as `image_url`, serialized camelCase like everything else; the API
accepts `imageUrl` or `image_url` on input.)

### Files
Browser uploads go straight to Supabase Storage, bucket `qa-evidence` (already
PRIVATE and in both PROTECTED_BUCKETS lists), path
`dev-notes/<noteId>/<kind>-<timestamp>.<ext>` with `kind` in
screenshot | page | video | sheet | paste | before | after. The note stores the
canonical `.../object/public/qa-evidence/...` URL (api.js rewrites to the
viewer automatically). The server accepts ONLY URLs inside that bucket and
prefix (`_valid_media_url`), everything else -> 400. The CLI gets short-lived
signed URLs from the server (section 4) - never a public URL.

---------------------------------------------------------------------------
## 4. HTTP API (`prefix="/dev-notes"`, tags=["Build Mode"])

All responses are camelCase (`_serialize(note)`); requests may send camelCase
or snake_case for the note fields (both accepted, stored snake). The
collection lives at `/dev-notes` (no trailing slash, like every other router
and `api.js`); `/dev-notes/` answers with a 307 to it.

### Signed-in user (require_build_mode)
| method | path | body / query | returns |
|---|---|---|---|
| GET | /enabled | | `{enabled: bool, settings: {...}, blockedRoutes: [...]}` - returns `{enabled: false}` for anyone else, NEVER 403 (the menu asks this for everyone) |
| GET | /settings | | settings JSON |
| PUT | /settings | `{sendInstantly?, dispatchTarget?, pinsOnLoad?}` | settings; `dispatchTarget: "github"` -> 400 "GitHub dispatch is not available yet" |
| POST | / | note fields (kind, priority, comment, route, sub, url, buildId, viewport, target, markup, edit, screenshotUrl, pageShotUrl, videoUrl, contactSheetUrl, transcript, attachments, consoleLog, networkLog, actions, state) | 201 note. Joins/creates the author's collecting session, assigns `number`. If settings.sendInstantly -> status `dispatched`, session `sent`, dispatchedAt set. 400 on a blocked route. |
| GET | / | `?status=&sessionId=&route=&mine=1&limit=` (default newest 500, excludes dismissed unless `status=dismissed`) | `[note]` - also accepts a Build Token (the CLI's `list`) |
| GET | /pins | `?route=&sub=` | pins to draw on that screen: every note for the route whose status is not done/dismissed (fixed included), from EVERY author (the team sees each other's pins) |
| GET | /{id} | | note - also accepts a Build Token |
| GET | /stats | | `{pins: {total, open, building, prOpen, fixed, done, dismissed}, medianPinToPrHours, reopenRate, firstClaimHitRate, days: 90}` over the last 90 days. `open` includes dispatched, `building` includes needs_input; medianPinToPrHours = pin created -> its "PR #n Open" entry; reopenRate = share of pins that reached fixed and were reopened; firstClaimHitRate is a cheap proxy: share of completed pins whose first progress line after the claim started with "Found " (the skill posts "Found <file>" when it locates the code) and that were never reopened. `null` where there is nothing to divide by. |
| POST | /purge | | Super Administrator only: runs `purge_media(db)` (below), returns `{purged: n}` |
| PATCH | /{id} | `{comment?, kind?, priority?, markup?, edit?, status?}` where status may be only `dismissed` or `open` (reopen from dismissed) | note. Author or Super Administrator only. |
| POST | /{id}/thread | `{text, imageUrl?}` | note. Adds a `comment` entry by the user; if status was `needs_input` -> `building` (Claude is waiting on this). |
| POST | /{id}/verify | `{accepted: bool, comment?}` | note. Only from `fixed` (else 409): accepted -> `done` (verifiedBy/At); else -> `open`, reopenCount+1, thread system entry "Reopened", dispatched at once if sendInstantly. |
| POST | /dispatch | `{noteIds?: [], sessionId?: string, title?: string}` (neither = the caller's collecting session) | `{session, notes}`. Marks pins `dispatched`, session `sent`. Pins must be `open` (else 409); nothing to send -> 400. |
| GET | /sessions | `?status=&mine=1&limit=` | `[session]` newest first |
| PATCH | /sessions/{id} | `{title}` | session |
| POST | /tokens | `{label}` | 201 `{id, token, label, expiresAt}` - token shown once |
| GET | /tokens | | `[{id, email, label, createdAt, expiresAt, lastUsedAt, revokedAt}]` (own tokens; Super Administrator sees all) |
| DELETE | /tokens/{id} | | 204 (sets revokedAt) |

### CLI (require_build_mode_or_token) - under `/dev-notes/cli`
| method | path | body / query | returns |
|---|---|---|---|
| GET | /cli/wait | `?timeout=25` (0..50) | `{notes: [note], sessions: [session]}` for every pin in `dispatched`, plus pins in `needs_input` or `building` whose thread's last entry is a human comment (Claude was waiting and the author answered). Returns at once when non-empty, else polls the DB every 2 s in a thread up to `timeout`, then returns empty lists. `async def`; never a sync sleep on the loop. |
| POST | /cli/claim | `{noteIds: []}` | `{notes: [note + media], sessions: [session], skipped: [{id, number, status, reason}]}` where `media = {screenshot, pageShot, video, contactSheet, attachments: [], beforeShots: [], afterShots: []}` are absolute SIGNED URLs valid 1 h (`routers/files.py`'s `_sign`; fetched with no auth header; '' when storage cannot sign) and `sessions` are the claimed pins' Build Sessions (id, title, status, ...). Per pin: eligible pins (dispatched, needs_input, building) go to `building`, the rest are listed in `skipped` with a reason; 404 only when NO id exists, 409 only when NONE is eligible. Session -> building. The first pick-up (from dispatched) sets `progress` to "Picked up by Claude Code"; a re-claim keeps Claude's last progress line. Every claim makes sure a "Picked up by Claude Code" `progress` entry is the last thread entry, which is what takes an answered pin out of `/cli/wait`. |
| POST | /cli/verify/{id} | `{repro?: {script, before: failing\|passing\|skipped, after: failing\|passing\|skipped}, styleCheck?: {passed: bool, checks: [{prop, expected, actual, ok}]}, visual?: {beforeUrl, afterUrl}}` | note. Merges into `verification` (plus `at`), appends a `system` entry summarizing it ("Repro: failing -> passing. Style check passed 3/3. Before and after shots attached."). Visual URLs must be qa-evidence dev-notes URLs (use `/cli/attach` first). Empty body -> 400. |
| POST | /cli/progress/{id} | `{text}` | note. Sets `progress`, `progressAt`, appends a `progress` thread entry. One line. |
| POST | /cli/reply/{id} | `{text, needsInput?: bool, answered?: bool, imageUrl?}` | note. Appends a `claude` entry; `needsInput` -> status `needs_input` and a bell to the author; `answered` (questions) -> `done`. |
| POST | /cli/attach/{id} | multipart `file` (+ form `kind` = after \| before \| paste), <= 8 MB, png/jpg/webp | `{url}` - the server uploads to `qa-evidence/dev-notes/<id>/<kind>-<ts>.<ext>` with the service key and appends the url to `attachments`; kind after also adds a `claude` thread entry "After:" with the image; kind before adds no entry (it is the verify shot, listed under `beforeShots`). |
| POST | /cli/complete | `{noteIds: [], prUrl, prNumber, branch, summary?}` | `{notes, session, sessions, skipped: [{id, number, status, reason}]}`. Per pin like claim: eligible pins (building, needs_input) -> `pr_open` with the PR fields on pins and session, thread system entry "PR #n Open", a bell to the session author; the rest are listed in `skipped`; 404 only when NO id exists, 409 only when NONE is eligible. |
| GET | /cli/whoami | | `{email, tokenLabel}` - the watcher's health check (`tokenLabel` is '' for a signed-in user) |

### GitHub webhook hook (`routers/github_webhook.py`)
On a pull request `closed` with `merged == true` into `dev`: pins with
`pr_number == number` and status `pr_open` -> `fixed`, `fixedBuildId =
merge_commit_sha`, `fixedAt`, thread system entry "Merged To Dev", a bell to
each pin's author ("Pin #n Fixed - Verify"), session `fixed`. One function,
`dev_notes.mark_fixed_for_pr(db, pr_number, merge_sha)`, called from the
webhook in a thread; it never raises.

### Bells (server-side only, `NexusNotification`)
- `dev_note_reply`: "Claude Replied On Pin #n" (needs_input), recipient = author
- `dev_note_fixed`: "Pin #n Fixed - Verify", recipient = author
- `dev_note_pr`: "PR #n Open For Build Session '<title>'", recipient = session author
One bell per pin per event, updated in place (same `ref_id`: the pin id, or
the session id for `dev_note_pr`) - never spam.

### Rate limiting (`middleware_hardening.py`)
- `/dev-notes/tokens` is in `SENSITIVE_PREFIXES` (credential-minting).
- `/dev-notes/cli/wait` is called every ~25 s by the watcher - within the
  default per-bearer budget; nothing to add. It is NOT exempt.

### Retention
A pin that reaches `done` or `dismissed` gets `purge_at` = now + 30 days
(cleared again if it is reopened). `dev_notes.purge_media(db)` deletes the
storage objects of every pin past its purge date (service key, the same
client `/cli/attach` uploads with), blanks the media URL columns, empties
`attachments` and the verification shots, and appends ONE `system` entry
"Media Purged" (never a second one on a later run). A delete storage refuses
keeps its URL and the purge date for the next run; once nothing is left the
purge date is blanked so the row is never selected again.
`purge_media_loop` runs it once a day (first run 10 minutes after startup)
on the deployed API only - the leader's job set plus `is_deployed_worker()`,
since it deletes live storage; a laptop never runs it. The work happens in a
thread (`asyncio.to_thread`), never on the event loop. A run that deleted
something writes one `dev_note_purge` audit row by "build-mode-purge"
(role "system"); a quiet day writes nothing. `POST /dev-notes/purge`
(Super Administrator) still runs it on demand.

### Audit
Every create, dispatch, claim, CLI verify, accept, reopen, token mint,
token revoke and purge writes an `audit_logs` row (`resource_type`
"dev-notes", action `dev_note_create` / `dev_note_dispatch` /
`dev_note_claim` / `dev_note_verify` / `dev_note_accept` /
`dev_note_reopen` / `dev_note_token_mint` / `dev_note_token_revoke` /
`dev_note_purge`), filed under Settings & Admin (`audit_modules.py` maps
"dev-notes" there). The `AuditMiddleware` still records the HTTP calls
themselves as it does for every router.

---------------------------------------------------------------------------
## 5. Build Token + watcher + skill

- Token file: `~/.config/nexus/build-notes.token` (0600), or env
  `NEXUS_BUILD_TOKEN`. API base: env `NEXUS_API_BASE`, else the dev API
  (the frontend's production env config in the repo names it), `--api` flag
  to override (e.g. http://localhost:8000).
- `tools/build_notes/watch.py` (stdlib only): prints "Build Mode - waiting for
  pins (Ctrl+C to stop)", long-polls `GET /cli/wait`, and when pins arrive
  runs `claude "/build-notes <noteId> <noteId> ..."` in the SAME terminal with
  cwd = repo root (so this terminal becomes the Claude Code session), then
  goes back to waiting when Claude exits. Flags: `--once`, `--api URL`,
  `--no-claude` (print the ids and exit), `--claude-args "..."` passthrough.
  `tools/build_notes/watch.sh` uses `backend/.venv/bin/python` when present,
  else `python3`.
- `.vscode/` is gitignored; a developer adds this task locally
  (`.vscode/tasks.json`):

```json
{ "label": "Nexus: Build Notes Watcher", "type": "shell", "command": "tools/build_notes/watch.sh", "problemMatcher": [], "presentation": { "reveal": "always", "panel": "dedicated" } }
```

- `tools/build_notes/cli.py` (stdlib only) subcommands:
  `whoami`, `list [--status]`, `claim <ids...> [--out DIR]` (claims, downloads
  every media file to DIR default `~/.cache/nexus-build-notes/<id>/`, prints
  ONE markdown brief per pin: kind, priority, author, route/sub/url, build id,
  viewport, the comment, the thread, the target block (selector, text,
  headings, components, record ids), the markup described in words, the edit
  diff, the transcript, the console and network logs, and the local paths of
  screenshot / page shot / contact sheet / video),
  `progress <id> "text"`, `reply <id> "text" [--needs-input] [--answered] [--image PATH]`,
  `after <id> --image PATH`, `complete <ids...> --pr URL --branch NAME [--summary ...]`.
- `.claude/skills/build-notes/SKILL.md` (user-invocable, `/build-notes [ids]`):
  the procedure Claude Code follows - claim, read every screenshot with the
  Read tool, post progress at each stage, find the code (route -> view file
  via the view registry in `frontend/src/App.jsx`; grep the captured text and
  component names), one branch per Build Session named
  `build/<session-slug>-MMDD` from fresh `origin/dev`, fix pins in priority
  order (blocking, normal, nice), reply `--needs-input` and STOP on that pin
  when something is ambiguous, run `ruff check backend/`, `npm run build`,
  `npm run lint`, `npx vitest run`, a `/code-review` pass, open ONE PR whose
  body is a checklist of the pins ("Pin #n - <kind> - <summary>" with a link
  `https://<nexus>/dev-notes?pin=<id>`), call `complete`, then take an
  "after" screenshot of the same route on the local dev server with the
  playwright-cli skill when it is available and attach it with `after`.
  NEVER merge the PR (Neil merges). Never paste screenshot contents of
  people's data into the PR body.

### The loop, in words
1. Turn Build Mode on, pin what is wrong, Send To Claude Code (or Send
   Instantly). Pins are `dispatched`, the session is `sent`.
2. The watcher in your terminal sees them on `/cli/wait` and starts Claude
   Code with `/build-notes <ids>`. Claude claims them (`building`), posts
   progress, asks on the pin when it needs you (`needs_input` - you get a
   bell "Claude Replied On Pin #n"; answer in the thread and the watcher
   starts Claude again), opens one PR and completes (`pr_open` - bell "PR #n
   Open For Build Session '...'").
3. You merge the PR to dev. The GitHub webhook marks the pins `fixed`
   ("Pin #n Fixed - Verify"). Open the screen: Accept makes it `done`,
   Reopen makes it `open` again (reopen count +1, sent again at once when
   Send Instantly is on).

Status words on screen: Open, Dispatched, Building, Needs Input, PR Open,
Fixed - Verify, Done, Dismissed.

### Post To Teams, Browse and Save Report (Oct 26 2026)

- **Post To Teams** (`backend/build_mode_chat.py`, `POST /dev-notes/
  teams-post`): its own button in the Queue, independent of Send To Claude
  Code - nothing is dispatched and the pins stay open (each gets a "Posted
  To Teams - <chat>" entry). The person's OWN chats (groups and 1:1s,
  through `/timeclock/my-chats`, MSAL as the fallback); the first Post opens
  the list and picking a chat posts, the ▾ changes the chat; the pick is
  remembered in their Build Mode settings (`teamsChatId` / `teamsChatName`).
  ONE card for their open pins on every screen (or one session's, with
  `sessionId`) on the ticket Teams queue (`ticket_teams_message`, kind
  `build_mode`, `ticket_id` = session id): pins grouped by module with kind,
  comment, Where line, link, and each pin's marked-up element shot inline as
  Graph `hostedContents` (never the full-page shot; a shot that cannot be
  read is dropped, the card still goes). Posted AS THE PERSON with their
  delegated token - the scopes feature requests already use, nothing new to
  consent. No chat = 400 "Pick a Teams chat first". The pin stays the
  record; the chat only points at it. (Posting on Send To Claude Code, and
  Claude's "needs your answer" / "fixed" posts, are on hold with the
  own-Claude-Code work in PR #786 and `feat/build-mode-own-terminal`.)
- **Browse** tool (B, first on the strip): the overlay stops taking clicks
  so the person can move to another module, open a record or a tab with the
  mode still on; Pin brings the overlay back. The strip shows one plain
  sentence saying what a click does now, the hover label says `"Mark All
  Read" button` instead of a selector, and the composer's line reads "You
  picked ... in Tasks > Home" (the component and source stamp stay in its
  tooltip and on the pin).
- **Save Report** (Sessions tab, `GET /sessions/{id}/report`, author or
  admin): one self-contained HTML file - every pin grouped by module with
  kind, priority, status, comment, Where line and the marked-up shot embedded
  as base64 - that opens anywhere with no login.

### Your own Claude Code (Oct 26 2026)

Pranshu: with Neil's, Visesh's and my watchers all running, a pin I send
must start MY Claude Code in MY VS Code terminal - nobody else's.

- `dev_notes.dispatched_by` (model + both migration lists): who sent the
  pin (`_dispatch_notes(by=...)` - the Send click, Send Instantly, a reopen,
  a released pin's author). `/cli/wait` returns only pins whose sender is
  the token's owner (`dispatched_by`, or the author for rows sent before the
  column existed - `sent_by`), answered pins included; `/cli/claim` skips
  the rest with "Pin #n was sent to <Name>'s Claude Code, not yours".
- `GET /dev-notes/claude-connection` -> `{connected, lastSeen, apiBase}`:
  connected = one of the caller's live Build Tokens was used in the last
  150 s (`CONNECTED_SEC`; the watcher asks every ~25 s). The shell checks
  it every 15 s (`store.claude`).
- Connected: the Queue says so and offers Send To Claude Code. Not
  connected: no Send - **Connect Claude Code First**, and the card **Connect
  My Claude Code** mints a token and shows one line for a VS Code terminal
  (`tools/build_notes/connect.py <token> --api <this Nexus's API>` - the
  page's own API address, the server's public one only in cookie mode). The
  composer then offers Save Pin only. See `tools/build_notes/README.md`.

### The simple strip (Oct 26 2026)

For people who are not technical (Pranshu: "make it as easy as that"):

- The strip is simple by default: **Browse** (B), **Comment** (the Pin
  tool, P), **Draw ›** (unfolds Edit, the markup tools, Undo and Color in
  place - the freehand tool is now "Pen", D), **Record** (V), **Talk** (M),
  **Done (n)** and Off. A markup tool picked by its key shows while it is
  the tool. Settings > **Show All Tools** (per browser,
  `nexus:build-mode:all-tools`, `store.setAllTools`) brings back the whole
  strip (Hide Pins, Queue) for the dev team; `SIMPLE_TOOLS` in `meta.js`.
- **Done (n)** counts YOUR open, unheld comments on every screen
  (`GET /dev-notes?status=open&mine=1`, refreshed on every save and when the
  panel closes); its tooltip says where they are ("Tasks 2 · Tickets 1");
  it opens the Queue.
- The Queue says the same by module (`bm-by-module`) and has **Save
  Report** for the session your comments collect in, next to Post To Teams
  and Send To Claude Code.
- The composer puts the words first: the comment box, Hold To Talk and
  Record; **More Options** (folded, its summary shows the current choice)
  holds Kind and Priority. Kind follows the words (`guessKind`: a question
  mark or question words = Question; "can we", "please add", "would be
  nice", "instead of"... = Change; else Bug) until the person picks one
  there (`kindSet` on the draft). An Edit pin keeps kind Edit.
- **Send to Claude Code is ON (Oct 27 2026, the team's call)**, with each pin
  going to its sender's own Claude Code (below). ONE switch turns it off again,
  `CLAUDE_SEND_ON = false` in `frontend/src/devnotes/meta.js` and
  `backend/routers/dev_notes.py`. Off: the composer has one **Save** (Ctrl+Enter
  too) that never dispatches, the Queue has no Send To Claude Code and no
  **Settings** tab, and the server reads a stored Send Instantly as off. Done
  opens the Queue with **Post To Teams** as the main button - the chat list
  opens straight away when none is picked. Turning Send to Claude back on
  brings ALL of it back, the Settings tab included: flip both switches.
- **Record** asks With Audio / Without Audio in the composer and the pick
  starts it; **Mic On / Mic Off** switches the voice while it records (the
  live transcript follows the mic). The recording carries one Web Audio track
  from the start, silent until the mic is plugged in
  (`micSwitch` in `lib/screenRecorder.js`, `setRecordingMic`) - a
  MediaRecorder's tracks are fixed once it starts.
- A box (Rect) finished with no comment open opens the composer on it
  (Pranshu, Oct 27): the box's area is the pick (`mode: 'region'`) and the
  box stays on the comment (`addMarkup` in `BuildModeApp.jsx`). With a
  comment already open, a box is markup on that comment, as before; the
  other drawing tools never open the composer.

---------------------------------------------------------------------------
## 6. Frontend - `frontend/src/devnotes/`

Mounted in `App.jsx` next to the other shell widgets:
`<WidgetBoundary name="build-mode" resetKey={widgetKey}><BuildMode view={activeView} sub={activeSub} /></WidgetBoundary>`
Renders nothing until `GET /dev-notes/enabled` is true (asked once per
session, cached) AND the mode is on. Profile menu (`TopHeader.jsx`): a
"Build Mode" item between Profile and What's New, only when enabled; toggles
the mode; a header chip "Build Mode" shows while on (click = off; Esc = off
when no composer is open). Hotkey: Ctrl+Shift+. (Cmd on Mac) toggles. The
mode state lives in `sessionStorage` (`nexus:build-mode`), drafts in
`localStorage` (`nexus:build-mode:drafts`) until sent.

Pieces (one file each, all under `frontend/src/devnotes/`):
- `BuildMode.jsx` root; `store.js` (tiny external store + hook);
- `Overlay.jsx` - full-viewport layer (z-index above modals), crosshair,
  hover outline, click = element, drag = region, long-press on phones;
  tools strip (floating, draggable, bottom center on desktop / top on
  phones): Pin (P), Edit (E), Rect (R), Arrow (A), Draw (D), Highlight (H),
  Text (T), Redact (X), Video (V), Voice (M), Undo (Cmd/Ctrl+Z), Color,
  Queue (Q), Done/Off (Esc);
- `Markup.jsx` - the canvas for rect/arrow/path/highlight/text/redact;
- `Pins.jsx` - renders existing pins for the current route (from `/pins`)
  anchored to their element by selector (fallback: saved rect), numbered,
  colored by status (open slate, dispatched/building blue + pulse,
  needs_input amber, pr_open violet, fixed green "Fixed - Verify", done
  faded), author initials, click opens the thread; Accept / Reopen on fixed;
  "Fix Deploying..." while `fixedBuildId` differs from the running build id
  (`useBuildVersion` / `/version.json`);
- `Composer.jsx` - the card anchored to the pick: kind pills (Bug / Change /
  Question / Edit), priority (Blocking / Normal / Nice To Have), comment
  box with Ctrl+V paste ("or press Ctrl+V to paste a screenshot" hint),
  hold-to-talk mic button (SpeechRecognition -> appends to the comment),
  Record (screen + mic through `lib/screenRecorder.js`, transcript live,
  contact sheet every 3 s), the "Looks like ..." line (components /
  headings / route), Save Pin / Save And Send (when not sendInstantly);
- `EditInPlace.jsx` - contentEditable text edit on the element + a small
  style panel (padding, margin, font size, color, background, radius,
  gap) with live preview; Save produces `edit` + the auto sentence; Cancel
  restores; the element is always restored on mode off;
- `Panel.jsx` - the side sheet (60vw, min-height 60vh, max-height 85vh,
  body scrolls, `nx-fill` on the list; phones full-screen): tabs Queue /
  Sessions / Settings. Queue: pins grouped by session with status labels
  (`components/StatusLabel.jsx` soft labels), thumbnail, video, thread,
  PR link, Dismiss / Reopen; "Send To Claude Code" (dispatches the
  collecting session; disabled with a hint when empty); Sessions: list with
  PR links and status; Settings: Send Instantly switch, Where Claude Code Runs
  (In The Cloud / On My Computer - "Dispatch Target" until 11/12/2026; GitHub
  Issue shown disabled "Coming later"), Pins On Load
  switch, Build Tokens (make with label, copy once, revoke) and the watcher
  one-liner to paste in VS Code;
- `lib/capture.js` (selector, text, headings, html, fiber components via the
  `__reactFiber$` key, record ids from `data-*` and the React Query cache
  through `window.__nexusQueryClient` if exposed - else skip);
- `lib/screenshot.js` - since Oct 26 2026 a pin's picture needs NO prompt:
  `grabAreaFrame` draws the area around the pinned element (the element
  plus `AREA_PAD` = 96px, clamped to the viewport) from a copy of the DOM
  with `modern-screenshot` (SVG foreignObject, so every CSS feature
  renders; `restoreScrollPosition` on, or a scrolled list is drawn from its
  top). Only the area is copied: the copy starts at the smallest ancestor
  holding it, leaves out everything below / right of it (`beyond`) and the
  leading rows of one-column lists that end above it (`pruneAbove`; the
  list's copy gets their height as top padding, `padCopy`), because copying
  is reading every element's computed style - the whole Tickets screen
  takes the browser 7 s, the area about 3 s. That picture gives the
  element shot (with 96px of context) and no full-page shot. The
  `getDisplayMedia` tab stream (one per mode-on, `preferCurrentTab`) is
  now opt-in - Settings > Higher Quality Screenshots, per browser
  (`nexus:build-mode:tab-capture`) - and gives both shots, as before;
  video still asks for it. Markup is burned in and redact rectangles and
  sensitive fields are blacked out BEFORE upload in both cases. No picture
  within 8 s = the pin saves without one;
- `lib/recorder.js` (screenRecorder + SpeechRecognition + contact sheet);
- `lib/buffers.js` (console ring buffer by wrapping console.error/warn and
  window 'error'/'unhandledrejection' while on; network buffer subscribed
  to the `api.js` export `onApiRequest(listener)`);
- `lib/upload.js` (qa-evidence `dev-notes/<id>/`, `cacheControl: '31536000'`);
- `lib/hotkeys.js`.
- `api.js`: `devNotesEnabled, devNotesSettings, devNotesSaveSettings,
  devNotesCreate, devNotesList, devNotesPins, devNotesGet, devNotesPatch,
  devNotesThread, devNotesVerify, devNotesDispatch, devNotesSessions,
  devNotesSessionPatch, devNotesTokens, devNotesTokenCreate,
  devNotesTokenRevoke`; v2 (section 7) adds `devNotesRelease`,
  `devNotesPreviewVerdict` and `devNotesOwnerOf`.
- Deep link: `/dev-notes?pin=<id>` (from bells and PR bodies) opens the
  app on the pin's route with Build Mode on and that pin's thread open.
  Bells of type `dev_note_*` navigate there.
- The whole module is lazy (`React.lazy`) so nothing ships on first paint
  for people without access. The Testing module's `stepRecorder.js` is NOT
  reused (it hard-navigates to /testing on stop); `screenRecorder.js` is.

---------------------------------------------------------------------------
## 7. v2 (Oct 24 2026) - ownership, Ready To Check, regression tests

Three additions on top of sections 1-6; everything above still holds.

### 7.1 New `dev_notes` columns

The table was already live, so each column is in the model AND has an
`ALTER TABLE dev_notes ADD COLUMN ...` line in BOTH of `main.py`'s migration
lists (SQLite and Postgres).

| column | type | notes |
|---|---|---|
| owner_email | String '' | set by the SERVER on create from `target.source.file` (`code_owners.owner_of`); a client value is ignored |
| owner_name | String '' | e.g. "Visesh" |
| owner_released_by | String '' | email of who released a held pin to Claude Code |
| owner_released_at | String '' | iso |
| preview | JSON dict | `{url, branch, prNumber, host, commit, startedAt}` written by the CLI, plus `verdictCommit` (the commit the verdict was given against) once there is a verdict; `{}` when none |
| preview_verdict | String '' | '' \| accepted \| reopened |
| preview_verdict_at | String '' | iso |
| regression_case_id | String '' | QaTestCase id once promoted (equals the pin id) |

Serialized camelCase (`ownerEmail, ownerName, ownerReleasedBy,
ownerReleasedAt, preview, previewVerdict, previewVerdictAt,
regressionCaseId`) plus computed fields on every note:

- `held: bool` - owner set, owner != `createdBy`, not released;
- `readyToCheck: bool` - status `pr_open`, `preview.url` set and
  `previewVerdict` != accepted;
- per caller: `canRelease: bool` - held, and the caller is the owner or a
  Super Administrator; `canVerdict: bool` - `readyToCheck` or status `fixed`, and
  the caller is the author or a Super Administrator. The Super Administrator check runs
  once per request (`_viewer`), never once per pin; the `/cli/wait` poll
  carries no caller, so both are false there.

`GET /dev-notes/enabled` also answers `isGlobalAdmin: bool`.

### 7.2 Ownership routing

**Nobody owns any files since 11/13/2026** (Neil: "Remove those limitations
permanently") - `OWNERS` is empty, so no pin is held and `owners --check`
always passes. The mechanism below is kept, and still tested on a sample list.

`backend/code_owners.py` is the machine-readable copy of the CLAUDE.md File
Ownership table (change both together). Stdlib only, no app imports -
`tools/build_notes/` loads it by file path. `OWNERS = [{name, email, paths}]`
(a path ending in `/` = the whole folder); `normalize(path)` turns a source
stamp (`src/...`, `./src/...`, an absolute checkout path - cut at whichever
of `/frontend/`, `/backend/`, `/src/` appears LAST - a `:line:col` suffix)
into a repo path (`frontend/src/...`), backend paths unchanged;
`owner_of(path)` -> `{name, email}` or None; `foreign_files(paths, me_email)`
-> `[{path, name, email}]` for files owned by someone else.

- Create: the owner of `target.source.file` is stored on the pin. When the
  owner is not the author the pin is **held**: a `dev_note_owner` bell to the
  owner, title "Pin #n On Your Area", body "<Author> pinned <route> (<file>).
  It waits for you - release it to Claude Code or handle it yourself." (plus
  "Ask a Super Administrator for the Build Mode grant if the link does not open."
  when the owner has no Build Mode access), action `{view: dev-notes, sub:
  pin:<id>}`. A held pin is never dispatched by Send Instantly.
- `POST /dev-notes/dispatch` sends only unheld pins and answers `held: [{id,
  number, ownerName}]` for the ones it left. Held open pins left in a session
  that is now sent are MOVED to their author's collecting session (created
  when needed, titled "<title of the session they left> (Held)", at most 120
  characters and never "(Held) (Held)" - not the server's UTC auto title) as
  its next number, with the entry "Moved to Build Session '<title>' as Pin
  #m" - so the sent session can finish and they stay
  sendable; `held` carries their new numbers. 400 when nothing unheld is
  left; the detail names the held ones: "No open pins to send - Pin #2 waits
  for Visesh" (several joined with "; ").
- `PATCH /dev-notes/{id}` `{release: true}` - the owner or a Super Administrator
  only (403 otherwise; the author cannot release it): sets
  `ownerReleasedBy/At`, thread system entry "Released To Claude Code by
  <name>", audit `dev_note_release`. From then on it is an ordinary pin of
  its AUTHOR's: still open in a session that is no longer collecting, it
  moves to the author's collecting session (same "Moved to Build Session"
  entry); when the AUTHOR's settings say Send Instantly it is dispatched at
  once, exactly as `create_note` sends an instant pin (the releaser's own
  setting does not matter). Releasing an already-released pin is a no-op
  (200); a pin that was never held is 409. Other fields in the same body
  still need the author.
- `/cli/claim` skips a held pin with reason "Pin #n waits for <Owner> - it
  is in their area" (409 with that detail when it is the only pin).
- `GET /dev-notes/enabled` adds `owners: [{name, email, paths}]`;
  `GET /dev-notes/owners` (Build Mode user or Build Token) returns
  `{owners: [...]}` for the CLI when it cannot load the file.
- `GET /dev-notes/owner-of?path=<stamp file>` (Build Mode user) ->
  `{owner: {name, email} | null, held: bool}` - `held` = there is an owner
  and it is not the caller. The composer asks this instead of keeping its own
  copy of `normalize()` (`api.js` `devNotesOwnerOf`).

### 7.3 Ready To Check (local preview before merge)

After `complete`, the skill runs `tools/build_notes/preview.py start` (the
PR branch's own frontend on :5174 and backend on :8090, a copy of the local
SQLite, never a shared database) and posts each pin's preview.

- `POST /dev-notes/cli/preview/{id}` (Build Token or user) `{url, branch,
  prNumber, host, commit?}` -> note. Only for `pr_open` pins (409
  otherwise). `url` must be `http://localhost:<port>/...` or
  `http://127.0.0.1:<port>/...` (parsed, so a userinfo trick like
  `http://localhost:@evil.example` is refused too) - 400 otherwise. `commit`
  (optional) is the branch head the preview runs, a git sha (7-64 hex, 400
  otherwise). Stores `preview = {url, branch, prNumber, host, commit,
  startedAt}`; the first post after a `complete` adds the system entry
  "Ready To Check - runs on <host>"; a restarted preview replaces the object
  with no second entry. When the posted commit differs from the one this pin
  stored, every Accept on that PR is reset (below); otherwise any Accept on
  the PR recorded against a different commit is reset. Audit
  `dev_note_preview`. Status stays `pr_open`; the status label on screen is
  "Ready To Check" while `readyToCheck`.
- `DELETE /dev-notes/cli/preview/{id}` (Build Token or user) -> 204, called
  by `preview.py` when it stops or replaces a running preview: `preview`
  becomes `{}` (so `readyToCheck` is false - the link would be dead); an
  accepted verdict is kept (that pin was already checked) together with its
  commit - `preview` becomes `{verdictCommit}` - so a later commit change on
  the PR still resets that Accept (still no url: never Ready To Check); a pin
  that was Ready To Check gets the system entry "Preview stopped - it comes
  back when Claude Code restarts it". Idempotent: a pin with no running
  preview (no url) gets 204 and nothing changes. 404 for an unknown pin. Audit `dev_note_preview`
  (`stopped: true`).
- `POST /dev-notes/{id}/preview-verdict` (author or Super Administrator) `{accepted:
  bool, comment?}` -> note. 409 unless `readyToCheck`; 400 without
  `accepted`. The verdict records the commit it was given against
  (`preview.verdictCommit`). Audit `dev_note_preview_verdict`
  (`api.js` `devNotesPreviewVerdict`).
  - Accept: `previewVerdict` accepted, `previewVerdictAt`, `verifiedBy/At`,
    system entry "Checked On The Preview" (": <comment>" when given), then
    the regression promotion as a DRAFT (7.4). Status stays `pr_open`.
  - Reopen: comment required (400 "Say what is still wrong - a comment is
    required to reopen"); counts as a reopen like the post-merge one
    (`reopenCount` + 1, `progress` / `progressAt` cleared); `previewVerdict`
    reopened, system entry "Reopened On The Preview", then the comment as a
    human `comment` entry LAST, status -> `building` - so `/cli/wait` returns
    it and the watcher relaunches Claude Code, which re-claims, fixes on the
    SAME branch, pushes, calls `complete` again and restarts the preview.
- `POST /cli/complete` clears `preview`, `previewVerdict` and
  `previewVerdictAt` on every pin it completes (a new round), and - the
  branch changed - resets an accepted verdict on EVERY other `pr_open` pin
  of that PR number.
- Reset of an Accept (branch changed): `previewVerdict` / `previewVerdictAt`
  / `verifiedBy` / `verifiedAt` cleared and the entry "The branch changed
  after you checked it - check it again on the preview"; the pin is Ready To
  Check again.
- Merge (`mark_fixed_for_pr`): a pin whose `previewVerdict` is accepted goes
  straight to `done` (purge date set) with the entry "Merged To Dev - checked
  on the preview before merge", its draft regression case turns active
  ("Added To The Regression Suite") and NO `dev_note_fixed` bell; every other
  `pr_open` pin goes to `fixed` as before. A pin on that PR that was being
  reworked (`building` / `needs_input`) keeps its status, loses `prNumber`,
  `prUrl`, `branch`, `preview` and `previewVerdict`, gets the entry "PR #n
  merged while this pin was being reworked - the rework comes in a new PR"
  (placed before the author's comment when that comment is last, so the pin
  stays in `/cli/wait`) and a `dev_note_rework` bell to its author ("Pin #n
  Needs A New PR"). The skill then opens a new branch and PR for it.
- CORS: no new origin. The preview frontend runs on :5174, which every
  branch's `_CORS_ORIGINS` has listed since 06/18/2026 (the Knowledge Base
  workspace), so a preview of a branch cut before v2 still reaches its own
  backend on 8090. A :5180 origin added here would only exist on branches
  cut after this release (found in the live test, 10/24/2026).

State machine additions:

    pr_open ──(cli preview)──> pr_open + readyToCheck
    pr_open + readyToCheck ──(cli preview stopped: DELETE)──> pr_open (until the preview restarts)
    pr_open (readyToCheck) ──(author accepts)──> pr_open, previewVerdict accepted ──(merge)──> done
    pr_open, accepted ──(branch changed: complete on the PR / preview on a new commit)──> pr_open + readyToCheck
    pr_open (readyToCheck) ──(author reopens with a comment)──> building ──(complete)──> pr_open
    building / needs_input on PR n ──(PR n merges)──> same status, no PR (rework comes in a new PR)

### 7.4 Accepted bugs become regression tests

`POST /cli/verify/{id}` `repro` gains `kind`: `e2e` (a Playwright spec in the
repo's e2e format, titled `[<pin id>] Pin #n - ...`) or `python` (the old
form; the default when omitted; anything else is 400). The script cap is 20 KB.

On either Accept (preview Accept or the post-merge `/verify` Accept) of a
**bug** pin whose `verification.repro` has kind `e2e`, before `failing`,
after `passing` and a script containing `[<pin id>]`
(`dev_notes.promote_regression`, run AFTER the verdict is committed, so it
never raises into the request; idempotent - an active or archived case is
left alone, a draft is refreshed):

- Testing module on (`routers.qa._ENABLED`, env `NEXUS_QA_MODULE`): upsert
  `QaTestCase` with `id` = the pin id, `module` from the route
  (inventory / itemmanagement -> Item Management, property-asset -> Asset
  Management, hr -> People, myhr -> My HR, timeclock -> Time Clock,
  dashboard / bi -> Dashboards, documents / esign -> Documents (E-Sign),
  else Other), `feature` = route (+ " > " + sub), `title` = "Pin #n -
  <comment, first 80 chars>", `steps` = the pin's action labels ("Click Mark
  All Read", "Fill Search", "Open ...", "Press ...", "Scroll ..."),
  `expected` = "Fixed by PR #<pr>: <the summary given to complete>",
  `priority` blocking -> High, normal -> Medium, nice -> Low, `case_type`
  Regression, `source` build-mode, `e2e_spec` = the script, `created_by` =
  the author; sets `regressionCaseId`, audit `dev_note_regression`.
  `status`: a preview Accept comes BEFORE the merge, so the case is `draft`
  (entry "Regression test ready - it joins the suite when the PR merges")
  and `mark_fixed_for_pr` turns it `active` when the PR merges (entry "Added
  To The Regression Suite"); a closed, unmerged PR leaves it a draft. The
  post-merge `/verify` Accept writes it `active` straight away ("Added To The
  Regression Suite"). The nightly `qa-e2e` workflow runs only active cases
  (`/qa/e2e-specs`).
- Testing module off: no row; system entry "Regression test not added - the
  Testing module is off on this deployment" (once).

### 7.5 Summary of v2 API additions

| method | path | who | body -> result |
|---|---|---|---|
| GET | /enabled | signed in | adds `owners`, `isGlobalAdmin` |
| GET | /owners | Build Mode user or token | `{owners: [{name, email, paths}]}` |
| GET | /owner-of?path= | Build Mode user | `{owner: {name, email} \| null, held}` (`devNotesOwnerOf`) |
| PATCH | /{id} | owner or Super Administrator | `{release: true}` -> note (`devNotesRelease`) |
| POST | /dispatch | Build Mode | response adds `held: [{id, number, ownerName}]` (numbers after any move) |
| POST | /{id}/preview-verdict | author or Super Administrator | `{accepted, comment?}` -> note (`devNotesPreviewVerdict`) |
| POST | /cli/preview/{id} | token or user | `{url, branch, prNumber, host, commit?}` -> note |
| DELETE | /cli/preview/{id} | token or user | 204; preview cleared, an accepted verdict kept |
| POST | /cli/complete | token or user | as before; also clears preview + previewVerdict, resets the PR's other Accepts |
| POST | /cli/verify/{id} | token or user | `repro.kind` e2e \| python |

Every note also carries `held`, `readyToCheck`, `canRelease`, `canVerdict`.

New bells: `dev_note_owner` ("Pin #n On Your Area", recipient = the owner)
and `dev_note_rework` ("Pin #n Needs A New PR", recipient = the author),
`ref_id` = the pin. New audit actions: `dev_note_release`,
`dev_note_preview`, `dev_note_preview_verdict`, `dev_note_regression`.

---------------------------------------------------------------------------
## 8. Claude Code in the cloud, and access as its own grant (Neil, 11/12/2026)

Setup for a developer: `docs/Build-Mode-Cloud-Setup.md`. Code:
`backend/build_mode_cloud.py`, `frontend/src/devnotes/ConnectCloud.jsx`, the
skill's section 14.

### 8.1 Access (replaces section 1's rule)

    allowed = _module_level(email, "build-mode", db) >= viewer

Only an Access Group that grants the `build-mode` module opens Build Mode.
No tier does by itself, Super Administrator included (Neil: "granted as a
separate access through roles but no new role"). `build_mode_access_seed.
apply_once` (mark `build_mode.access_set_2026_11_12`, run with the every-boot
seeds) makes ONE Access Group named "Build Mode" - not a job role, no tier,
shared by every company - with Neil, Visesh, Pranshu and Sagar in it; a
group that already grants the module is left alone. After that, who has
Build Mode is changed in Settings > People & Access, never in code. A Super
Administrator's extra powers INSIDE Build Mode (release any held pin, see
every token) are unchanged.

### 8.2 The trigger

A developer's Claude Code scheduled task has an API trigger: a Fire URL and
a token. `PUT /dev-notes/cloud {fireUrl, token}` keeps them in a
`NexusSetting` row `dev_notes_cloud:<email>`: `{routineId, token (secret_box
encrypted), savedAt, lastStartedAt, lastError}`. The token is in no
response, no audit row and no log. The Fire URL must match
`https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire` exactly
(400 otherwise), so a saved token is never posted anywhere else. Saving
calls nothing (a test call would start a real session) and sets the
person's `dispatchTarget` to `cloud`.

| method | path | body -> result |
| --- | --- | --- |
| GET | /cloud | `{connected, task: "...<last 6 of the id>", savedAt, lastStartedAt, lastError, target}` |
| PUT | /cloud | `{fireUrl, token}` -> the same, `target: "cloud"`; audit `dev_note_cloud_connect` |
| DELETE | /cloud | 204; trigger deleted, `dispatchTarget` back to `local`; audit `dev_note_cloud_disconnect` |
| POST | /cloud/start | `{noteIds?}` -> `{cloud, notes}`: starts Claude Code for the caller's pins that wait for it (sent, or answered), moving terminal pins to the cloud. 400 not connected / nothing waiting; 409 when one of them was started less than `CLOUD_RESTART_SEC` (120 s) ago |
| GET | /claude-connection | adds `terminal` (a live watcher) and `cloud` (trigger saved AND the target is cloud); `connected` = either |
| PUT | /settings | `dispatchTarget` may be `local` or `cloud` (`cloud` needs a saved trigger) |

`/dev-notes/cloud` is in `SENSITIVE_PREFIXES` (it takes a credential).

### 8.3 Starting a session

`_dispatch_notes` stamps each pin's `dispatch_target` with the sender's
target at send time. `_cloud_start(db, notes, by)` runs AFTER the commit
that made the pins wait for Claude and posts ONE request for them:

    POST <Fire URL>   Authorization: Bearer <token>
    {"text": "Build Mode pins to work: <id> <id>\nNexus API: <address>\nSent by: <email>"}

No retry: the endpoint has no idempotency key, so a second call is a second
session on the same pins. On 200 the session link (only when it starts with
`https://claude.ai/code/`) is kept on each pin and its Build Session
(`claude_session_url`, serialized `claudeSessionUrl`) and `progress` becomes
"Claude Code is starting in the cloud"; audit `dev_note_cloud_start`. On
anything else the pins stay `dispatched`, `progress` becomes "Claude Code
did not start: <reason>", the reason is kept as the trigger's `lastError`,
and the caller's answer carries `cloud: {started: false, error}`.

It is called from: `POST /dispatch` (the answer gains `cloud`), `POST /`
with Send Instantly, a release that sends at once, a post-merge Reopen that
sends at once, and `POST /{id}/thread` when the pin was `needs_input` (the
author's answer). A comment on a pin Claude is still working starts nothing.
No thread entry is added: an answered pin's last entry must stay the
author's comment (the brief reads it).

`/cli/wait` never returns a pin whose `dispatch_target` is `cloud`, so a
terminal watcher that is also running cannot pick it up. The cloud session
works the pin through the same `/cli/*` routes with the sender's Build
Token; `/cli/claim`'s "sent to <Name>'s Claude Code, not yours" rule is
unchanged.

### 8.4 Build Tokens renew

A token expires `TOKEN_DAYS` (30) after its LAST use, not after minting:
`_resolve_token` moves `expires_at` whenever it stamps `last_used_at` (at
most once a minute). A connected Claude Code never needs a new token; an
idle one still dies.

### 8.5 Proof on the pin (11/12/2026)

A cloud session has no computer to run a preview on, so the author checks
the fix from what Claude Code attached to the pin:

- **Proof** = `verification.visual.afterUrl` (the after picture from
  `/cli/verify` or `/cli/attach` kind `after`) or `verification.visual.clipUrl`
  (a WebM / MP4 from `/cli/attach` kind `clip`, 25 MB at most, sniffed by its
  first bytes; `tools/build_notes/record_clip.cjs` records one, `cli.py clip`
  sends it). Both live in the private `qa-evidence` bucket like every other
  pin file.
- `_checkable(n)`: PR Open, not accepted yet, and a preview url OR proof. The
  serializer sends `checkable`; `readyToCheck` keeps meaning "a preview
  runs". The screen shows Ready To Check for either (`meta.js isReady`) and
  the Accept / Reopen buttons whenever `canVerdict`.
- `POST /dev-notes/{id}/preview-verdict` takes a verdict on a checkable pin.
  The thread says where it was judged: "Checked On The Preview" or "Checked
  From The Proof On The Pin". Accept = the merge closes the pin as Done with
  no second check, exactly as before. Reopen needs a note, sends the pin
  back to Building, clears the refused pictures and clip (the files stay in
  the pin's history) and, for a pin that went to the cloud, starts a new
  session on it.
- A later `/cli/verify` keeps a clip that was attached before it.

### 8.6 Merge To Dev (Neil, 11/12/2026)

`build_mode_merge.py` + `GET / POST /dev-notes/{id}/merge`. A Super
Administrator (tier level 5 - not a Global Admin group, and never while
acting as someone) merges the pull request recorded on a PR Open pin into
`dev` from the pin, and the house heads-up goes to the team chat by the same
click.

- OFF until the server carries `NEXUS_GITHUB_MERGE_TOKEN`: a fine-grained
  GitHub token for this repository only, Pull requests and Contents: Read
  and write. Only Neil or Visesh sets it (an Azure app setting). The
  read-only `GITHUB_TOKEN` is never used to merge. Without it `canMerge` is
  false and the button is not drawn.
- The look (`GET`) reads the PR and every check on its head commit and
  lists each reason it may not go: closed, a draft, not into `dev`, a fork,
  conflicts, branch rules, a failed or running check, no checks at all, and
  - Nexus's own - no team chat picked. The chat is the merger's saved Build
  Mode chat (the one Post To Teams remembers).
- The merge (`POST`, body `headSha`) runs the look again, refuses a branch
  that moved since the person looked, queues the heads-up in the same
  transaction, calls GitHub ONCE (a merge commit, `sha` pinned) and keeps
  the heads-up only when GitHub merged. Then `mark_fixed_for_pr` runs at
  once (the webhook finding nothing left is fine): a pin checked before the
  merge is Done, the rest go to Fixed - Verify.
- On the screen it is a hold (`dialog.confirm(..., { hold: true })`,
  `HOLD_MAJOR_MS`) that names the PR, the pins, and the chat.
- One audit row, `dev_note_merge_to_dev`.

### 8.7 The Team tab and one pull request (11/12/2026)

- **Team** (the panel's second tab, `TeamTab` in `Panel.jsx`, helpers in
  `meta.js`): "Waiting On You" on top - a question from Claude Code on your
  pin, a fix to check, a fixed pin to verify on dev, a pin held for your
  area, a checked pull request you may merge (`pinAsks`, from the server's
  `canVerdict` / `canRelease` / `canMerge` flags only) - then everyone's
  pins with a Person and a State filter. It reads the pins the panel already
  loaded; nothing new on the server.
- **One pull request**: `GET /cli/whoami` now also returns `openPr` - the
  sender's newest pull request with a pin of theirs still PR Open
  (`_open_pr`), or `{}`. With Collect Fixes Into One PR on, a cloud session
  adds its work to that pull request instead of opening another (the skill's
  section 14, step 13). A merge clears it; the next Send opens its own.

### 8.8 Everyone through tickets (Neil, 11/12/2026)

People outside the IT development team never get Build Mode. They file a
ticket, and the ticket is good enough to build from:

- **Point At It** (`frontend/src/tickets/pointAtIt.js`, the button under
  the description on Create a Ticket, computers only): the form steps aside
  exactly as it does for a screen recording (draft stashed, Browse First to
  walk to another screen), the person clicks the thing that is wrong, and
  the form returns with a picture of it attached (the thing outlined,
  sensitive fields blacked out by Build Mode's own rule) and ONE line at
  the end of the description:
  `Where: Tasks > Home (/tasks/home) - button "Add Task" [src/tasks/Home.jsx:120]`.
  The bracket is there only when the build carries source marks. No grant,
  no pin, nothing of Build Mode's is written.
- **Source marks on production**: `deploy-cloudflare.yml` and
  `archive-assets.yml` build with `VITE_NX_SRC=handlers` (the two must
  build the same files). Production pages then carry `data-nx-src` on
  elements with a handler or an aria / role attribute, and
  `/nx-src-files.json` lists the source file paths. Remove the variable from
  both workflows to take them off again.
- **Send To Claude Code** on a ticket (`TicketBuildAction.jsx` in the
  drawer's footer, Build Mode grant holders only; `POST
  /dev-notes/from-ticket/{id}`, `build_mode_tickets.py`): ONE pin in the
  caller's Build Session - the ticket's words, the route and source read
  back from the Where line (`parse_where`; the two files must agree), and
  COPIES of up to four of the ticket's pictures in the pin's own folder, so
  the pin's 30-day purge can never delete ticket evidence. The pin keeps
  `ticket_id` / `ticket_code`. One live pin per ticket. An Ask HR ticket
  reads as not found.
- The ticket hears about it only through its activity (`log_activity`,
  type `build_mode`): "Sent to Claude Code as Build Mode Pin #n" and, when
  the PR merges, "The fix merged to dev (PR #n, ...)". Never a comment,
  never a bell or an email to the requester, never a status change - the
  desk resolves the ticket.

### 8.9 The connector (Neil, 11/12/2026: "Build Mode only")

`routers/build_mode_connector.py` - one MCP endpoint, `POST
/build-connector/mcp` (Streamable HTTP, plain JSON answers, no stream, no
session), so a developer's own Claude can read and work THEIR pins without
the CLI. Setup and the exact command: `docs/Build-Mode-Connector.md`.

- OFF until the server carries `NEXUS_BUILD_CONNECTOR=true` (404 otherwise).
- The caller is a Build Token (`require_build_token`); no browser session,
  no anonymous tool. A token reaches only the pins its owner sent.
- Six tools, each a Build Mode `/cli/*` function: `my_pins`, `get_pin`,
  `claim_pins`, `post_progress`, `reply`, `complete`. Nothing else in Nexus
  is reachable - `test_build_mode_connector.py` pins that the file imports
  one model (`DevNote`) and makes no outbound call. Pictures and evidence
  stay with `cli.py`.
- Not a Nexus AI feature: Claude calls Nexus; Nexus calls nothing.

### 8.10 The terminal tools on Windows (11/12/2026)

`tools/build_notes/stack.py` is the one place that knows the platform:
`venv_python` (`Scripts/python.exe`), `node_bin` and `exe` (`.cmd` shims for
vite / npm / npx), a new process group instead of a session, `tasklist` for
"is it alive" (never `os.kill(pid, 0)`, which terminates a process on
Windows), PowerShell for a command line, `taskkill /T` then `/F` to stop a
tree. `WindowsStackTest` pins the shapes with Windows simulated - a real run
of `preview.py` and `run_e2e.py` on a Windows laptop is still owed.

### 8.11 Hosted previews (11/13/2026)

Cloudflare Pages already builds every pushed branch of the dev project at
its own address: `https://<8 characters>.greens-nexus-dev.pages.dev` for one
commit (the "Preview URL" of the PR's **Cloudflare Pages** check) and
`https://<branch>.greens-nexus-dev.pages.dev` for the branch. A pin can now
carry that address, so the author opens the fix from any computer or phone.

- **The pin.** `POST /dev-notes/cli/preview/{id}` (and `cli.py preview
  --url`) also takes a hosted preview (`build_preview.preview_url_ok`: https,
  one label, our suffix, no port or user). The pin keeps `hosted: true`, names
  no computer, and says "Ready To Check - open the preview from any computer
  or phone"; the screen shows Open Preview and that it uses the dev site's
  data. The commit rules are the local preview's: a new commit's address
  replaces the old one and an Accept given on the old commit no longer counts.
- **Who records it.** A cloud session (the skill's section 14, step 10), after
  `complete`, for a PR that changes only `frontend/` - it reads the commit's
  Preview URL off the Cloudflare Pages check. A PR that changes `backend/`
  gets no hosted preview (the dev API would not have the change); its
  pictures and clip stay the check.
- **The backend it talks to.** `functions/api` sends every
  `*.greens-nexus-dev.pages.dev` host (and the bare project address) to the
  DEV API, whatever `API_ORIGIN` says - a preview runs code nobody has
  reviewed yet and never reaches production.
- **Signing in** (`build_preview.py`, `routers/build_preview_auth.py`,
  `frontend/src/lib/previewSignIn.js`). Microsoft returns only to registered
  addresses, so a preview borrows the dev site's sign-in, OAuth-with-PKCE
  style: the preview keeps a random verifier in its tab and goes to
  `dev.nexus.greensglobal.com/api/auth/preview-handoff?to=&next=&challenge=`;
  the dev site (signing in first when needed) checks the Build Mode grant and
  that `to` is a preview Nexus RECORDED on a live pin (PR open, its hosted
  `preview.url`; `build_preview.recorded_pins`) - not just any address under
  our suffix, since every pushed branch gets one. The GET hands out nothing:
  it ASKS (12/09/2026, security review, Neil approved the click) - "Sign In
  to This Preview?", the preview address, its pin / PR / branch, who will be
  signed in, Sign In to Preview and Cancel (no-store, no Referer, never
  framed). Only the button's POST, carrying the dev session's CSRF value in a
  hidden field (`/auth/` is outside the CSRF guard, so the route checks it
  itself), keeps a single-use 60-second code
  (`external_login_codes`, purpose `preview`, hashed with the challenge,
  `channel` = the preview origin) and returns to `<preview><next>#nx_preview=<code>`
  - in the fragment, so no server log sees it. The preview POSTs the code and
  verifier to its own `/api/auth/preview-claim`; the request's Origin must BE
  the code's preview (no Origin = refused), the preview must still be on a
  live pin, the grant is checked again, the code is spent, and an ordinary
  session cookie is set on the preview's address. A branch alias
  (`<branch>.greens-nexus-dev.pages.dev`) signs in only if that is the address
  recorded on the pin - aliases are not derived from branch names (two
  branches can share one). The session has no Microsoft tokens behind it (a preview cannot
  post to Teams as you) and is otherwise the person's dev session. Both
  routes are in `SENSITIVE_PREFIXES` and audited (`build_preview_handoff`,
  `build_preview_sign_in`).
- **On only on the dev API**: `NEXUS_APP_URL` is the dev site, or
  `NEXUS_PREVIEW_HOST_SUFFIX` names a suffix; `off` turns it off anywhere.
  Production answers the handoff with 404.
- **On the page**: a preview is cookie mode (`bffAuth.js`), starts the sign-in
  by itself once a minute at most (`autoPreviewSignIn`), never primes MSAL,
  and shows a quiet "Preview - what you save here saves to the dev site" mark.
- **Not proven yet**: a real sign-in round on a real preview (the cloud
  session that built this could not reach either site), and that the dev
  Pages project's Preview environment carries the same build variables as
  dev (Supabase URL and key for uploads; `NEXUS_EDGE_SECRET` for visitor
  addresses). Pages > greens-nexus-dev > Settings > Variables, Preview tab.
