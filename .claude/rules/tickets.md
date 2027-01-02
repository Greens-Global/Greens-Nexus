---
paths:
  - "frontend/src/tickets/**"
  - "frontend/src/views/Tickets.jsx"
  - "backend/ticket_*.py"
  - "backend/ticket_move_cases.json"
  - "backend/routers/ticket*.py"
  - "backend/hr_tickets.py"
  - "backend/routers/ask_hr.py"
  - "backend/test_ticket_*.py"
  - "frontend/src/tasks/TasksContext*"
---

# Tickets

- **A ticket's maintenance cost is the desk's** (Neil, 12/06/2026:
  "Maintenance cost should not be on the ticket for all"; `routers/tickets.py`
  `_sees_cost`, `test_ticket_cost_privacy.py`): `ticket_to_dict` never
  carries it; `_desk_side` fills it only for whoever reads the ticket's
  internal notes (the desk) and its assignee, and the Activity line that
  names the figure (`maintenance_changed`) follows the same rule. Never its
  requester, a watcher, a pending approver or an outside guest. The vendor's
  NAME stays on the ticket. A route that hands one ticket back uses
  `_dict_for`. Asset Management (the desk and the asset's managers) and the
  vendor's Work tab keep their own rules.
- **Live tickets and kept replies** (11/13/2026): a ticket change pings
  `task_events` with `kind="ticket"` and nothing else (`ticket_events.py`,
  SessionLocal hooks in `database.py`, after commit, in a thread, one a
  second per worker); `TasksContext` routes the ping by `kind` - a ticket
  ping refetches tickets, a task ping never does. The 60 s poll stays as the
  fallback. An unsent ticket reply is a draft (`tickets/ticketDrafts.js`
  over the task draft store: per person, words only, 7 days, cleared on
  send) - closing the drawer keeps it.
- **The Tickets desk is queues, not tiles** (Neil, 10/31/2026): the main
  page's tabs (`tickets/queues.js`, in this order: Mine, Unassigned, Needs
  Reply, Due Soon, Waiting, All Open, Done, then To Route / To Approve /
  Preventive when non-empty (Preventive, 11/03/2026: the live tickets a
  preventive schedule filed, its count the overdue ones in red when any),
  then the person's saved views, then Raised by Me, then "+ View")
  are filter presets over the tickets TasksContext holds, counted over the
  WHOLE workspace (no count pill on Done, All Open or Raised by Me).
  Only Mine, Unassigned, Needs Reply and All Open stand as tabs, in that
  order, and the desk OPENS on Mine (Neil, 12/05/2026 - it replaces his
  11/06/2026 order, which led with Needs Reply; four tabs because the bar
  was "too cluttered"); the rest, in the order above, sit in ONE "Other
  Queues" dropdown, and Save View is in the ... menu (no "+ View" tab). A
  tab's count is a plain number, red only when something in it is late -
  never a pill. Create is the last control in the toolbar.
  The bar, calmer (Neil, 11/13/2026): Reports is the header's LAST tab (a
  place, not a way to show the queue; a queue tab returns to List or Board,
  whichever was on screen); the toolbar is search and Filters on the left,
  then View (List / Board, the side pane, Group By, columns), ... (saved
  views, Export) and Create on the right - no List / Board / Reports
  switch. On Reports Filters, the range (This Week ... Custom), Export CSV
  and Create stand on that one line (12/09/2026). Phones unchanged. The
  server's `needsReply` flag on every `GET /task-tickets` row (`_needs_reply`
  in routers/tickets.py) decides Needs Reply; the client copy in queues.js
  is only a fallback for a row that arrived without the flag and must stay
  identical to `_needs_reply`. The row's Next Clock
  (`ticketMeta.nextClock`) is the ONE SLA wording on the list - red only
  when overdue. The side pane (a row opens beside the list, ↑ ↓ Enter and
  Previous / Next step the queue) is a per-person layout stored with the
  list's columns (`useTableValue('tickets-v3', 'layout')`), desktop List
  view only; phones, the Board, Reports and Support keep the popup drawer.
- **Tickets: whose move is it (Neil, 12/05/2026, plan
  https://claude.ai/artifact/CRsnsLqUareskwDQJKTinx).** ONE derived rule,
  `tickets/move.js` `moveOf` - no new status, nothing stored: a live ticket
  is Your Move (the desk owes an answer - the server's `needsReply` - or it
  was reopened, or a waiting ticket's follow-up day has come), In Progress,
  or Waiting (Waiting for User / Vendor, On Hold, an approval pending). Mine
  and Unassigned read as people and sentences grouped by it
  (`tickets/MoveList.jsx`: the requester's face, the reason in the row's own
  line, the Next Clock words, three quiet buttons on hover; the 11/17 look -
  hairlines, no card, no pill; "Show This Queue as a Table" under View keeps
  the table), the ticket's header line says it, the phone rows and My Work
  on the Dashboard read it. Never write a second "does this need me" test:
  add a case to `moveOf`. The server reads it in ONE place, the assign
  picker's count (`routers.tickets._is_their_move`); both run
  `backend/ticket_move_cases.json` (`test_ticket_move_parity.py`,
  `move.parity.test.js`) - change the rule, add the case, change both.
  Neil's five calls: (1) Mine leads and is where the desk lands (someone off
  the desk with nothing assigned lands on Raised by Me - `landingQueue`);
  (2) a ticket has no Done button - every field saves at once, with Undo;
  (3) **a waiting ticket comes back**: `task_tickets.follow_up_at`
  (`ticket_followup.py`) - two business days out at 9:00 AM on the ticket
  company's clock unless a person picks another day; when it comes the
  ticket is Your Move again and its assignee gets ONE bell; leaving the
  waiting states by any path clears it (`ticket_sla.set_status`). NOTHING
  is ever closed, resolved or reopened by code. Tickets already waiting
  got a day once, without a bell (`backfill_once`); (4) **a requester's
  reply rings the main bell and the phone** with its first words, and a
  ticket taken or handed away tells whoever had it - one
  `nexus_notifications` row per kind, ticket and person, rewritten in place
  (`ticket_bells.upsert`), never for an Ask HR ticket (it refuses one
  itself); these three bells do not read the per-person ticket notification
  preferences; (5) the popup stays the default, the side pane one click
  away. Unread is per person: `task_ticket_seen` (RLS on dev and prod), the
  caller's own `seenAt` on every row, stamped by `POST /task-tickets/{id}/seen`,
  never under Act As. Assign shows who is carrying what and who is away
  (`GET /task-tickets/assignees/load`, the caller's own list scope, dates
  only for time off) and takes one optional hand-off note - desk-side like
  an internal note, never shown to the requester. `GET
  /task-tickets/{id}/context` is the requester's other open tickets and
  Solved Before by RULES (the same stored help topic, no AI), every row one
  the caller's own list would show. A row's quick actions and Nudge OPEN
  the ticket ready to act (Nudge fills a draft) - nothing is sent in one
  click from the list. The keys (R, N, E, T, A, /, ?) go through
  `useListKeys.listOwnsKey`; `TicketKeysSheet.jsx` is the one list of them.
  Reports follows the 11/17 rule: a sentence and plain rows
  (`ticketReportRange.reportWords`), sections as titles over hairlines -
  never bring the tiles back.
  The ticket itself, on a computer, is the conversation (`TicketDrawer.jsx`):
  one thread (`TicketThread.jsx`: the request, replies and events, a "New
  since you last looked" line) over ONE reply box (`TicketComposer.jsx`:
  Reply / Internal Note / Resolve; Send keeps the ticket open, Send and Wait
  sends and sets Waiting for User), the details in a column beside it
  (`TicketDetails.jsx`), every other action under "...". No tabs, no footer
  row, no second reply box; a resolution is written in the reply box, never
  a popup. The phone keeps its card (`TicketPhoneCard.jsx`) with the same
  sentence under the subject and Send and Wait under its reply box.
  A note's words and a reply's words are TWO drafts in the one kept draft
  (`ticketDrafts.toLane`: `body` is the side on screen, `other` the side
  that is not): the switch SWAPS them and never carries a note across, on
  the computer and the phone alike, so a note for the desk cannot go out to
  the requester; Reply and Resolve share theirs. The ticket's own Assignee
  field is the list's `AssignPicker` (the load, the hand-off note,
  Unassign) - never a plain people picker there. The requester's "N tickets
  this year" line opens them in place from the list already held.
  `tickets.restyle.test.js` fails an uppercase label or a colored bar in
  any ticket screen.
  **An address typed in a reply is not a mention** (Neil, 12/16/2026:
  "Fix that issue too then in tickets"; `routers.tickets._mention_reaches`,
  `test_ticket_mentions.py`): the editor makes a mailto link of every email
  address typed, and a mention puts its person on the ticket and tells
  them. A mention reaches someone already on the ticket, or a member of
  staff on the Nexus People list - the people the reply box offers after
  "@", the same test an emailed reply passes. Anyone else (a vendor's
  address, a person who left, a guest not on the ticket) stays a plain
  link: nobody is added and nobody is told.
  **A collaborator is staff on the People list** (Neil, 12/16/2026: "Fix
  the Collaborators field too"; `routers.tickets.require_collaborators`,
  `test_ticket_collaborators.py`): the same test, asked by the server
  wherever a person names collaborators - a new ticket (`_clean_intake`),
  an edit (`update_ticket`, an Ask HR ticket too) and a walkthrough. Only a
  NEWLY added name is asked about, so a ticket that already carries someone
  still saves and they can still be taken off; you may always add yourself.
  One name that is not staff refuses the save (a 400) - nothing is dropped
  silently. A ticket made from a task leaves the task's outside
  collaborators behind (`CreateTicketModal`). Names the server adds itself
  (the filer, a mention, Follow on a property) keep their own rules.
  **A REQUESTER may be external** (Neil, 12/31/2026: "we should be able to
  open a ticket for someone else even if they are an external user";
  `_valid_requester`, `test_ticket_on_behalf.py`): New Ticket offers guests
  and externals under Requester, marked "External", to whoever the directory shows them to
  (`myhr.may_see_externals`: managers, an Editor in Tasks or Tickets) -
  Collaborators stay staff. A requester with no
  company files under the filer's.
  **A ticket and a task are drawn from the same parts** (Neil, 12/31/2026: "it
  should feel cohesive and intelligently similar and familiar"). The ticket's
  details column on a computer is the task sheet's: its rows (`Prop`) and people
  (`PeopleCell`) from `tasks/taskSheet/TaskFields.jsx`, its dropdowns
  (`MenuSelect cell`), its CSS (`taskSheet.css`), in its order - Assignee, Due,
  Priority, Status, Collaborators; `ReadCell` is the same cell when it cannot be
  changed. Create a Ticket and the phone use New Task's `PersonSelect` and
  `PersonMultiSelect`. Never a people picker or a field row of the ticket's own.
  A long value wraps in this column; nothing is cut short.
- **The ticket review (Neil, 12/31/2026: "Fix all these issues in one big PR").**
  **Only Tickets access works the desk** (Neil: "yes"; `ticket_roles.py`,
  `tickets_access_only_once`): a Tasks grant alone no longer opens every
  ticket. Everyone still raises and follows their own, and an ASSIGNEE works
  their ticket with no grant at all (`_may_patch_ticket`).
  **"It is still broken" on a Resolved ticket is owed an answer** (Neil:
  "yes"): a requester's public reply later than `resolved_at` is Needs Reply
  and Your Move (`_needs_reply`, `moveOf`) and holds the auto-close. It stays
  Resolved - nothing is ever reopened by code; a Closed ticket is never owed.
  **An edit is held to what filing accepts** (`_clean_patch`,
  `_guard_patch_people`, `test_ticket_edit_rules.py`): a real status, type and
  priority, our storage for images, an assignee on the People list, never an
  assignee picked by the requester, and stars only from the requester, on
  somebody else's finished work. `resolved_at` is the server's, and closing
  a resolved ticket never moves it.
  **A reply needs only being on the ticket**; everything else needs the desk,
  the requester or the assignee. **An internal note from someone who may not
  write one is a 403, never a public reply.**
  **A file follows its note** (`task_attachments.internal`, `ticket_files.py`):
  a note's pictures and a repair's invoice are hidden from whoever may not
  read internal notes. A new place that lists a ticket's files asks
  `ticket_files.desk_side`.
  **Undo of an assignment** is `POST /task-tickets/{id}/undo-assign`, never a
  second save: owner and status go back together, quietly, for 10 minutes.
  **Nobody approves their own request**, an Administrator included; an
  approved or rejected request mails its requester.
  **Ask HR is never opened through Act As**, whichever screen or route asks:
  `ticket_confidential.may_read` / `may_work` answer no.
  **Ticket settings save only what changed**: `helpTopicsFor` (the changed
  departments), `agentEmailsByCompany` by company (an empty list clears one),
  so two managers never undo each other. **Default CC** is one copy an event,
  never on an Ask HR ticket.
