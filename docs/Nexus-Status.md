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

## Locations, systems and jobs (Neil, 12/10/2026)

"If location has a known issue we should be able to have IT post a known
issue and communicate to all parties affected. Not just as it relates to
nexus but anything in maintenance or IT" - and "a construction manager can
post a known issue to the affected people".

A post has a **Where**:

| Where      | Who posts | Who reads it | Who is told |
|------------|-----------|--------------|-------------|
| Nexus      | Status Editors | everyone inside | the line on the modules it names; the Down alert to the grant holders |
| Locations  | Status Editors (IT and Maintenance) | everyone inside | the people who work there |
| A Job      | the job's managers (its manager list, a Manager and above in its company) and its superintendent | only those who may open the job | the job's people |

**What Is Affected** names the systems beyond Nexus - Internet, Phones,
Wi-Fi, Gate and Access, Power, Water, Heating and Cooling, Cameras and Alarm,
Lights, Doors and Locks, Computers, Printers, Email and Microsoft 365, Cubby,
Intacct, Something Else (`SYSTEMS`, the same list in `statusModel.js`).

**Tell the People Affected** (a location or job post): Status Only, Bell,
Bell and Teams, Bell and Email. The sheet shows how many it will tell - a
count, never names - before it is posted.

- **Who works at a location:** People whose allowed work sites include it
  (`routers.hr.allowed_site_ids`, the Forms and Announcements site rule) and
  the members of the shift groups at that site. Someone with no allowed
  sites is not counted - add them with **Also Tell**.
- **A job's people:** its managers, crew, executives and superintendent.
- **Also Tell:** anyone on the People list (a district manager, the property's
  manager). Never an outside guest, never a tenant, never someone who left.
- ONE bell a person a post (the bell is the phone push), rewritten in place by
  every update - never a second bell. Resolving sends ONE "Fixed" bell to
  everyone told and everyone who pressed Me Too (once each). With Teams or
  Email, the same word goes out when posted and when fixed: Teams messages
  from the poster's own Teams (no live Nexus session = no messages, and one
  bell to the poster saying so), emails from the task-notification mailbox.
- Adding a location or a person to a live post tells only the new people.
- A person told sees the post's line on every screen until they hide it or
  it is resolved.
- A location or job post is not in the module marks, the Down alert or the
  copy outside Nexus - those are about Nexus.
- On a construction job, **Post a Known Issue** (beside Edit Job) opens the
  same sheet on that job.

## Who posts

The `status` Access Group grant (Roles & Access, Admin & IT family):

| Level  | Can |
|--------|-----|
| Viewer | read, like everyone inside |
| Editor | post an incident, a location's known issue or a planned window, add updates, resolve, edit; gets the Down alert |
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
2. Give the `status` grant (Editor) to whoever posts - the IT team and the
   Maintenance team (a location's known issues). A job's managers need no grant.
3. Check that people's allowed work sites (People > Job) and the shift groups'
   work sites are filled in - they decide who hears about a location.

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
