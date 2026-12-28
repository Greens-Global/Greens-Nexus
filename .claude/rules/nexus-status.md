---
paths:
  - "backend/routers/status.py"
  - "frontend/src/status/**"
  - "frontend/functions/status-feed.js"
  - "backend/routers/help_center.py"
  - "frontend/src/support/**"
---

# Nexus Status

- **Nexus Status (Neil, 12/10/2026, `routers/status.py`, `frontend/src/status/`,
  `docs/Nexus-Status.md`, plan https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L).**
  What is broken or planned, told once by IT: What's New > Status (everyone
  inside; never a guest), one quiet line on a module a live post names, the
  Help panel and the ticket form with Me Too (one "Fixed" bell per person,
  rows locked), a line on What's New > Latest. It REPLACED Known Issues (moved
  in once; `PUT /help-center/known-issues` answers 410) - never a second
  "known issues" list. The modules are the left menu's (`statusModel.COMPONENTS`
  from `Sidebar` NAV). The `status` grant posts (Editor) and removes (Full);
  an Administrator is Full by tier. A Down incident sends ONE Teams message and
  ONE email to the grant holders - never a text message (Neil). The 90-day
  marks come from the posts, never from measuring; nothing is resolved by
  code. Neil, the same day: a post may be about LOCATIONS (work sites; Status
  Editors - IT and Maintenance) or ONE CONSTRUCTION JOB (its managers and
  superintendent; read only by those who may open the job), name the systems
  out (internet, phones, a gate, power...) and TELL THE PEOPLE AFFECTED
  (`routers/status.audience`: the site's people by allowed work sites and its
  shift groups, or the job's people, plus Also Tell - never a guest or a
  tenant): one bell a person rewritten in place, one "Fixed" word, Teams or
  email when picked. Never a second announcement path for an outage. The copy outside Nexus (`functions/status-feed.js`, KV `NEXUS_STATUS`
  + secret, the API's `NEXUS_STATUS_MIRROR_*`, the uptime probe) is headlines
  only - never a person, an email or a count - and feeds the red reconnecting
  bar; off until Visesh sets it up.
