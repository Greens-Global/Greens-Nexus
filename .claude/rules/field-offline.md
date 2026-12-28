---
paths:
  - "frontend/src/lib/offline/**"
  - "frontend/src/components/offline/**"
  - "frontend/public/sw.js"
  - "frontend/public/manifest.webmanifest"
  - "frontend/scripts/offline-manifest.mjs"
  - "backend/push.py"
  - "backend/routers/push.py"
  - "backend/apns.py"
  - "backend/idempotency.py"
  - "backend/announcements_publish.py"
  - "backend/routers/announcements.py"
  - "frontend/src/lib/pwa.js"
  - "frontend/src/lib/teamsLinks.js"
  - "frontend/src/lib/*Queue.js"
  - "frontend/src/components/PersonActions.jsx"
  - "frontend/src/forms/formsOffline.js"
  - "frontend/src/construction/**"
---

# Frontline reach and field offline

- **Frontline reach (Neil, 11/02/2026, from the Pebb audit):** Nexus installs
  on the phone (`public/manifest.webmanifest`, `public/sw.js` - push plus the
  offline app shell, see Field offline below) and pushes the BELL: a Web Push
  goes out for every `NexusNotification` row with a named recipient through
  the `after_insert` listener in `backend/push.py` and the leader-only
  `push_loop` (off the event loop); broadcasts never push; never add a
  second push path or push anything that is not a bell row. Push is OFF
  until `NEXUS_VAPID_PRIVATE_KEY` / `NEXUS_VAPID_PUBLIC_KEY` /
  `NEXUS_VAPID_SUBJECT` are set on the server (Neil sets Azure app settings;
  never generate or commit keys); `nexus_push_subscriptions` and
  `nexus_push_outbox` need RLS on dev and prod. People reach each other on
  Teams, never an in-app chat: every Teams link goes through
  `lib/teamsLinks.js` and the two buttons are `components/PersonActions.jsx`
  (hidden for externals and yourself). Announcements publish from
  `announcements_publish.py`'s loop (claimed once with a conditional
  UPDATE), fan out per the post's `notify` (Bell / Bell and Teams / Bell and
  Email - the bell is the push in every mode, never a second push), hide
  scheduled posts from staff, and keep images and files in the private
  `task-files` bucket (a new post uploads under `announcements/new/`, an
  edit under `announcements/<id>/`). Existing posts are stamped published by
  the migration (`notified_at = created_at`) so a release never re-bells them. The planner's scheduled
  labor line is `GET /timeclock/schedule/labor` (hours from
  `shift_attendance._paid_minutes`, rates from the payroll history by day,
  fixed pay counted not priced, managers never see pay).
- **Field offline (Neil, 11/03/2026: FULL OFFLINE for field work now -
  replaces "offline is deferred"; `docs/Offline.md`):** `public/sw.js` keeps
  the app shell (the build writes its file list - `scripts/offline-manifest.mjs`,
  `OFFLINE_SCREENS`): pages NETWORK FIRST (never stale online, the saved copy
  only with no signal), `/assets/*` cache first, the API NEVER cached; a new
  deploy takes over once its files are saved and the "new version" bar asks
  for the reload. What the field reads offline is `lib/offline/store.js`
  `readThrough(name, fetcher)` - per person (account + Act As), cleared on
  sign out, a different person and every Act As change; never show a cached
  copy to anyone else. Every field change goes through the ONE outbox
  (`lib/offline/outbox.js`, the punch-queue rules made general: an id made on
  the phone sent as the idempotency key, saved before it is sent, retry while
  unknown, park on no signal / 401 and replay on online / visible / sign-in,
  a 409 kept for Keep Mine / Use Theirs - never a silent overwrite - and any
  other 4xx Not Sent with the server's words); a kind registers in its own
  module and gets ONE loader line in `lib/offline/kinds.js`. The server side
  is `backend/idempotency.py` (the `Idempotency-Key` header, table
  `nexus_idempotency_keys`, RLS on dev and prod, 7-day purge in
  `reminders_loop`); a route with its own key keeps it (Forms' `entryKey`).
  Never add a second outbox, a second offline cache, a caching rule for the
  API in the worker, or a retry layer on top of api.js's GET retries.
  Nothing is queued under Act As. The emergency switch is the build variable
  `VITE_OFFLINE_SHELL=off` + a redeploy (the worker empties its caches and
  answers nothing, push stays; never unregister it - runbook in the guide).
  `bodQueue` / `punchQueue` keep their own (time-window) rules.
