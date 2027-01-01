---
paths:
  - "frontend/src/performance/**"
  - "backend/perf*.py"
  - "backend/routers/perf*.py"
  - "backend/review_bonus.py"
  - "backend/routers/review_bonus.py"
  - "frontend/src/tickets/TicketKudos.jsx"
  - "backend/teams_p*.py"
  - "backend/routers/teams_webhook.py"
  - "frontend/src/views/TimeClock.jsx"
  - "frontend/src/views/MyHR.jsx"
  - "backend/test_perf_*.py"
---

# Performance, kudos and Workday's layout

- **Kudos on Teams (Neil, 11/12/2026, `perf_kudos_teams.py`,
  `docs/Kudos-Teams-Setup.md`):** a kudos posts as its sender to the
  company's CHANNEL (Settings > Performance > Kudos on Teams,
  `performance.kudos_teams_target`; the old chat id still resolves),
  @mentioning the recipient, and keeps its message id. Reactions and
  channel replies come back as the ONE thanks row (`perf_kudos_thanks`,
  `via='teams'`) - never a second reaction store; a Nexus thanks claps on
  the post as that person through the ticket Teams queue (`kudos_react` /
  `kudos_unreact`). Graph change notifications (`/webhooks/teams/kudos`,
  `teams_subscriptions`) and polling (`kudos_teams_loop`) call the same
  `sync_one`. Reading needs the delegated read scopes
  (`bff_session.GRAPH_KUDOS_*_READ_SCOPES`); without them it waits.
  Kudos from a closed ticket (Neil, 11/12/2026: "shouldn't be too obvious
  or people will always do it"): `tickets/TicketKudos.jsx` is ONE quiet line
  under the satisfaction stars - only for the requester, only on a resolved
  or closed ticket, only after a 4-5 star rating, only when another Nexus
  person (not an outside guest) worked it, never on an Ask HR ticket
  (`kudosOffered` is the rule). It opens the ordinary `GiveKudosModal` with
  the assignee picked; no prompt, no bell, no second kudos path.
- **Goals read in words (Neil, 12/28/2026, round 3 of the People pass).** A
  goal's status is a WORD in its color (`Goals.jsx GoalStatus`,
  `.nx-perf-word`), with "Proposed -" said before it - never a pill - and the
  goal list is rows over hairlines with no box round it, in Workday >
  Performance, on a person's page and in People > Performance alike (one
  `GoalList`). People > Performance (`PerformanceAdmin.jsx`, HR's page) is one
  white sheet whose five sections are each a title over a hairline
  (`lib.section` / `sectionHD`) - never a card with an icon chip - and the
  goal counts are ONE sentence beside the company picker whose phrases narrow
  Everyone's Goals; a count of zero is not said. It replaced the five boxed
  counts of 10/29/2026. `PerformanceTab.test.jsx` pins it.
- **Where Workday and Performance put things (Neil, 12/16/2026).** Workday >
  Overview on a computer: the face card leads the left column ("put the face
  card in the top left where Time Off is"), Time Off right under it, then My
  Equipment; My Documents sits under My Schedule at the same width ("Move My
  Documents under My Schedule"). A phone's order is `TimeClock.jsx`'s and did
  not change. Performance: Kudos is the full width of the page right under
  the score ("should be full width and under My Score so it's more
  prominent") - on a person's own page under My KPIs, where the score was
  (`MyHome`'s `under`), and on a team member's (`PersonPerformance`'s) - never
  back in the right column with My 1:1s.
- **Performance: whose, KPIs, and a page that feels like a win (Neil,
  12/21-22/2026: "not just your direct reports, although that should be
  directly at the top"; "make this feel fun and exciting and not horrible ...
  compliant but the culture of it should be good and feel like a real win").**
  WHOSE: `performance.over` is the ONE question "may this person lead that one
  here" - a goal, a KPI, a 1:1, feedback, a plan: anyone above them in the
  line (every manager, all the way down), or a PRINCIPAL for anyone on staff
  (`performance.principal`: the job title on People is Founding Principal,
  Managing Principal or Principal; never a guest). Never `is_direct_manager`
  for a new rule. It never opens PAY: a bonus line and a bonus plan keep
  `is_above` / HR. An improvement plan is read by its writer, the manager, HR
  and a principal, not the whole line. My Team (`TeamPeople.jsx`,
  `teamTree.js`, `GET /performance/people`) is one list: Direct Reports first,
  each opening to their team, then Everyone Else for a principal; Add Goal is
  on every row; a column nobody has anything in is not drawn.
  KPIS are ONE list (`perf_kpis.py`, `Kpis.jsx`) behind a goal's measure, a
  person's page and their review: Nexus's own numbers (`perf_metrics`), a
  storage site's (`site:*`, from the daily Cubby counts - percents and counts
  only) and ones entered once a month (`manual:*`). A manager, a principal or
  HR gives one to their own people; a whole ROLE is HR's or a principal's
  only. The role's scorecard (bonuses) wins over a person's target, which
  wins over a role's. The site is never guessed: Nexus suggests, whoever saves
  confirms. A goal on a site figure or an entered KPI runs from where it stood
  and is done the day it gets there; a Nexus rate is judged over its period.
  THE PAGE (`MyHome.jsx`, `perf_wins.py`): opens on what went well by RULES (no
  AI) and praises only what happened - someone on an improvement plan reads
  the facts, never "Good quarter". A goal somebody else set asks I'm In or
  Talk It Over (`asked_by` / `accepted_at` / `talk_at`; new terms ask again);
  a goal reached is stamped once, tells the manager and shows one card with
  confetti; My Wins fills itself and starts the self review. The teammate
  reads the SAME status their manager reads, in plain words without red -
  never softened into something else, never a ranking against other people.
  A reminder to somebody on a time clock waits until they are on it
  (`performance.may_remind`). A principal may write a review in the manager's
  place or add a SECOND REVIEW beside it (`PerfReview.second_reviews`) - the
  manager's rating is the official one. `test_perf_people_kpis.py` pins it.
  CHANGED AFTER THE FACT (Neil, 12/22/2026: "Set up a way to edit all actions
  in performance"; `EditLine.jsx`): a pencil on the row, edited where it is
  read. A 1:1's action item - words, whose it is, due date, or taken off - by
  whoever added it, whoever it is for, or the manager; its Task changes with
  it through the task module's own update, and stays in Tasks when the item is
  taken off. A 1:1's day and time by the manager: just this one, or it and
  every one after (length, how often and title with it). The meeting keeps
  its agenda, notes and items; Teams moves FIRST and a refusal changes
  nothing in Nexus; "every one after" ends the old Teams series the day
  before and makes a new one, so past ones stay on both calendars. One moved
  by itself keeps its place in the series (`moved_from`) - the next one never
  lands on the slot it left. A talking point and a win by whoever wrote it. A goal's progress
  update by whoever wrote it, nobody else: the note on any, the number on the
  newest only (the goal moves with it), and it says "edited". Reviews,
  feedback, kudos and started plans are records and keep their own rules.
- **Your own record, and money (Workday review, 12/31/2026).** Nobody rates,
  ends or gives their own KPI, HR included, and not through Act As
  (`performance.is_self` reads `email` and `real_email`). HR's lists of a
  cycle (the table, its rating counts, Calibrate) keep back how the CALLER was
  rated until their review is shared (`perf_reviews.kept_from`). A job role
  every company shares has one scorecard and one bonus plan, so only HR for
  every company changes them (`perf_scorecards.require_shared_role`, the KPI
  rule). Whatever changes a bonus run takes `perf_bonus._hold` first - it is
  paid once. Nobody approves or pays a run with their own bonus on it, HR
  included and not through Act As (`perf_bonus._refuse_own`); and Act As never
  reads or writes a manager's private 1:1 notes (Neil, 12/31/2026: "Stop it",
  "Hide them"). Base pay never counts a bonus, and a salary is priced day by day
  from the pay history and the start date with the Time Sheet's own rate
  helpers. A run's budget and notes go only where its money goes. A day or a
  month here is `perf_metrics.local_today()` / `performance.local_day` (a
  ticket, like a task, the person's own zone) - never `date.today()`.
