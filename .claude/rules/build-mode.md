---
paths:
  - "backend/build_mode*.py"
  - "backend/build_preview.py"
  - "backend/routers/build_mode*.py"
  - "backend/routers/build_preview*.py"
  - "backend/routers/dev_notes.py"
  - "frontend/src/devnotes/**"
  - "tools/build_notes/**"
  - "frontend/src/tickets/pointAtIt*"
  - "frontend/src/lib/previewSignIn.js"
  - ".github/workflows/archive-assets.yml"
  - ".github/workflows/deploy-cloudflare.yml"
---

# Build Mode

- **OFF for everyone since 12/31/2026 (Neil: "de-activate build mode for now as
  no one is using it ... we may reactivate it when we go live with nexus as a
  customer facing product").** One switch, `BUILD_MODE_ON` in
  `frontend/src/devnotes/switch.js`: false hides every Build Mode screen,
  whatever a person's grant says. Nothing was deleted - the code, tables,
  Access Group and server routes stay, and the rules below hold for when it
  returns. To bring it back: flip the switch (its grant comes back to Roles & Access
  with it) and put its two Help Center entries back in `support/docsContent.js`
  (Build Mode, and Send To Claude Code under Tickets). Point At It on Create a Ticket is
  the ticket's own and stays on. Do not suggest Build Mode or add to it while
  it is off.

- **Build Mode (Neil, 11/12/2026, `docs/Build-Mode.md` section 8).** It is
  its OWN access: only an Access Group granting the `build-mode` module
  opens it - no tier does by itself, Super Administrator included, and
  never a new role. `build_mode_access_seed.apply_once` put the IT
  development team (Visesh, Pranshu, Sagar) and Neil in the "Build Mode"
  Access Group ONCE; change it in Settings, never in code. Send To Claude
  Code may start a Claude Code CLOUD session for a developer
  (`build_mode_cloud.py`, setup `docs/Build-Mode-Cloud-Setup.md`): the
  developer saves their own scheduled task's Fire URL and token once and
  the session runs on THEIR Claude subscription. This is not the AI switch
  and not a way around it: no `ANTHROPIC_API_KEY`, no Nexus credits, no
  Nexus AI feature, and the only address ever called is that developer's
  own trigger - never add another Anthropic call beside it. The trigger
  token is encrypted, never returned, never logged; one call per Send and
  no retry (a second call is a second session on the same pins); a pin
  goes to the cloud or to a terminal watcher, never both. Built the same day
  (`docs/Build-Mode.md` 8.5 - 8.10), each Neil's call: **proof on the
  pin** - a cloud session attaches the after picture and a clip
  (`cli.py clip`, `record_clip.cjs`) and the author Accepts or Reopens on
  the pin, no preview needed (`_checkable`); **Merge To Dev**
  (`build_mode_merge.py`) - Super Administrators (tier 5) only, off until
  `NEXUS_GITHUB_MERGE_TOKEN` is set, only a pin's own PR into `dev` with
  every check green, pinned to the commit that was looked at, ONE GitHub
  call never retried, the team-chat heads-up kept only when the merge went
  through, a hold to confirm - never widen who may merge and never merge to
  `main`; **everyone outside IT comes in through a TICKET**, never straight
  to Claude Code: Point At It on Create a Ticket (`tickets/pointAtIt.js`,
  the "Where:" line `build_mode_tickets.parse_where` reads back - change
  both together) and Send To Claude Code on a ticket (grant holders; ONE
  pin with its own COPIES of the pictures, so the pin's purge never takes
  ticket evidence; the ticket hears only through its activity - never a
  comment, a bell or a status change; never an Ask HR ticket); production
  builds carry **source marks** (`VITE_NX_SRC` in `deploy-cloudflare.yml`
  AND `archive-assets.yml` - the two must match); the **connector**
  (`routers/build_mode_connector.py`, `docs/Build-Mode-Connector.md`)
  reaches Build Mode pins ONLY, by Build Token, off until
  `NEXUS_BUILD_CONNECTOR=true` - never add a tool that touches anything
  else in Nexus. **Hosted previews** (11/13/2026, `build_preview.py`,
  `docs/Build-Mode.md` 8.11): a pin may carry the PR's Cloudflare Pages
  build (`*.greens-nexus-dev.pages.dev`, screen-only PRs), which always
  reaches the DEV API (`functions/api`) and signs in through the dev site's
  handoff - a single-use code plus a PKCE verifier, Build Mode grant
  checked at both ends, dev API only. Never register preview addresses in
  Entra, never point a preview at production.
