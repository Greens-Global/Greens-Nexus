---
paths:
  - "backend/workflows/**"
  - "backend/routers/workflows.py"
  - "frontend/src/workflows/**"
  - "frontend/src/views/Workflows.jsx"
---

# Workflows

- **Workflows (Oct 28 2026, `backend/workflows/`, `frontend/src/workflows/`,
  guide `docs/Workflows.md`)** is the ONE cross-module automation engine.
  A module tells it what happened with one `workflows.emit(db, "<key>",
  subject=row, actor=..., changes=...)` line at its choke point (the service
  function, not each route; inside the transaction, never `after_commit`)
  and never builds a second queue, bus or engine; entities, events, actions
  and list sources are registered in `workflows/packs/<module>.py`, and the
  builder draws only what `GET /workflows/catalog` returns. The committed
  `workflows/catalog.lock.json` must be regenerated whenever a registration
  changes (`c.load_packs(); c.write_lock(...)`, see the guide) - the catalog
  test fails otherwise. Tasks automation rules stay the in-request engine
  for task edits and are listed under Workflows > Automations. Every action
  runs as the workflow's owner; no chaining by default (`caused_by_run`,
  depth 2 at most). Eight tables (`workflows`, `workflow_versions`,
  `workflow_events`, `workflow_runs`, `workflow_run_steps`,
  `workflow_waits`, `workflow_approvals`, `workflow_subject_marks`) need RLS
  on dev and prod - run `get_advisors` after each release.
  The integration pass (12/05/2026) added four events - `envelope.signed`
  (emitted in `esign._finalize`, never for a Time Sheet or a performance
  review), `course.completed` (`kb_training._finish`),
  `purchase_request.decided` and `reimbursement.decided` - and three
  actions that call the module's own function as the owner: Post An
  Announcement (Administrators), Assign An Item (one named free permanent
  item) and Ask For A Form (a bell that opens the form; it assigns nothing).
  Sending a Nexus Sign envelope stays NOT offered: the excluded-record
  acknowledgment and the signing order are a person's call.
  The builder's canvas (Blueprint, Neil, 10/30/2026) is a computed layout of
  the definition - `frontend/src/workflows/canvas/layout.js`; never store
  node coordinates, and the list's `shape` (`workflows/shape.py`,
  mirrored in `canvas/shape.js`) carries step kinds only.
