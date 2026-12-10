# Nexus Status

What is broken or planned in Nexus, told once by IT and shown where people
work (Neil, 12/10/2026). Plan: https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L

It replaced Known Issues: the old Help Center list was moved into Status once,
on the first read after the release (`status.known_issues_imported` mark).

## What people see

- **What's New > Status** (everyone inside the company; never an outside
  guest): the opening sentence, Happening Now, Planned, Every Module (each
  left-menu module's state in words, 90 days of marks and the share of that
  time it was up) and Past 30 Days.
- **One quiet line at the top of a module** a live post names, or a planned
  window that starts within a day. Hide puts it away until the post's next
  update.
- **The Help panel and the ticket form** list every open incident with
  **Me Too** - one press instead of a ticket, and one "Fixed" bell when it is
  resolved.
- **What's New > Latest** carries one line while anything is being worked on.
- **The red "Service is reconnecting" bar** adds what IT already knows, read
  from the copy outside Nexus (below), when the API itself is not answering.

The 90-day marks and the "up" share come from the posts themselves - nothing
measures Nexus. Only Down counts against "up"; Slow and planned work do not.

## Who posts

The `status` Access Group grant (Roles & Access, Admin & IT family):

| Level  | Can |
|--------|-----|
| Viewer | read, like everyone inside |
| Editor | post an incident or a planned window, add updates, resolve, edit; gets the Down alert |
| Full   | also remove a post made in error |

An Administrator is Full by tier, with no grant.

A **Down** incident sends ONE Teams message (from the poster's Teams, when
they have a Nexus Teams session) and ONE email to every Status Editor and
Full holder, the poster left out. Never a text message (Neil). Nothing is
resolved or changed by code.

## Release steps

1. Two new tables, `status_incidents` and `status_me_too`, are made by
   `create_all` on boot. The startup RLS sweep turns RLS on, but CHECK it on
   dev AND prod after the deploy (`get_advisors`).
2. Give the `status` grant (Editor) to whoever posts - the IT team.

## The copy outside Nexus (Visesh)

When the Nexus API is down, the app cannot ask it what is wrong. A Cloudflare
Pages Function, `frontend/functions/status-feed.js` (served at
`/status-feed` on the Nexus site), keeps the last headlines where they do not
depend on the API. It is **off** until these are set; nothing breaks while it
is off.

1. **Cloudflare (both Pages projects, production and dev):**
   - Workers & Pages > KV > Create a namespace, e.g. `nexus-status` (one for
     production, one for dev).
   - The Pages project > Settings > Bindings > Add > KV namespace: variable
     name **`NEXUS_STATUS`**, the namespace above.
   - The Pages project > Settings > Variables and Secrets > Add a **secret**
     named **`NEXUS_STATUS_SECRET`**: a long random value (for example
     `openssl rand -hex 32`). Use a different value for dev and production.
   - Redeploy (or wait for the next deploy) so the binding takes effect.
2. **Azure App Service (the API, dev and production)** > Settings >
   Environment variables:
   - `NEXUS_STATUS_MIRROR_URL` = `https://nexus.greensglobal.com/status-feed`
     (dev: `https://dev.nexus.greensglobal.com/status-feed`)
   - `NEXUS_STATUS_MIRROR_SECRET` = the same secret as that site's
     `NEXUS_STATUS_SECRET`.
3. **GitHub** > repository Settings > Secrets and variables > Actions: add
   `NEXUS_STATUS_SECRET` with the PRODUCTION value. The uptime check
   (`.github/workflows/uptime.yml`, every 10 minutes from `main`) then posts
   whether the API answered.
4. **Check it:** open `https://nexus.greensglobal.com/status-feed` - it
   answers `{"enabled": true, ...}`. Post a test incident on dev and see it
   appear under `snapshot.open` on the dev address; resolve it.

What the copy holds: titles, impact, stage, module keys, times and the
latest update's first 300 characters. Never a person, an email address or a
Me Too count. The address needs no sign-in (the API may be down), so write
titles and updates as you would for anyone in the company.

## Code

- `backend/routers/status.py` - the routes, the Fixed bell, the Down alert, the mirror.
- `backend/routers/help_center.py` - `GET /help-center/known-issues` reads Status; `PUT` answers 410.
- `frontend/src/status/` - `statusModel.js` (the shared rules), `statusStore.js` (one read),
  `StatusTab.jsx`, `StatusSheet.jsx`, `StatusNotice.jsx`, `OutsideStatus.jsx`.
- `frontend/functions/status-feed.js` - the copy outside Nexus.
- Tests: `backend/test_status.py`, `frontend/src/status/*.test.*`.
