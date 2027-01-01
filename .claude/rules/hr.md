---
paths:
  - "backend/hr_*.py"
  - "backend/routers/hr*.py"
  - "backend/hire_*.py"
  - "backend/hiring_*.py"
  - "backend/test_hiring_*.py"
  - "backend/routers/hire_documents.py"
  - "backend/routers/hiring.py"
  - "backend/offer_letter.py"
  - "backend/federal_forms/**"
  - "backend/bereavement.py"
  - "backend/benefit_eligibility.py"
  - "backend/test_benefit_eligibility.py"
  - "backend/employee_handbook.py"
  - "backend/exit_statement.py"
  - "frontend/src/incidents/**"
  - "frontend/src/views/HR.jsx"
  - "frontend/src/components/settings/CompanySetup.jsx"
  - "frontend/src/components/settings/WorkSites.jsx"
  - "frontend/src/views/MyHR.jsx"
  - "backend/routers/myhr.py"
  - "frontend/src/components/hiring/**"
  - "frontend/src/components/Hiring*.jsx"
  - "frontend/src/components/Hr*.jsx"
  - "frontend/src/components/Packet*.jsx"
  - "frontend/src/components/EmployeeHandbook*.jsx"
  - "frontend/src/components/ProtectedLeaveFields.jsx"
  - "frontend/src/components/SendFederalFormMenu.jsx"
  - "frontend/src/components/TimeOffDesk.jsx"
  - "frontend/src/lib/federalForms.js"
  - "frontend/src/people/**"
  - "backend/routers/esign.py"
  - "backend/test_bereavement.py"
  - "backend/test_hr_*.py"
  - "frontend/src/components/hrChecklistBoard.css"
---

# HR

- **Federal forms (Neil, 11/02/2026, `backend/federal_forms/`,
  `docs/Federal-Forms.md`):** Form W-4, Form I-9 (Section 2 by HR) and the
  Direct Deposit Authorization are filled and signed in Nexus Sign - from
  the hiring packet (`HrPacketSetting.federal_forms`, US employees only)
  or one at a time from the person's Documents tab (HR++). ONE package:
  the official PDFs are bundled with their SHA-256, fields come from each
  PDF's own widgets (`maps/*.json`, `prepare()`), editions are pinned
  (`editions.py`: a lapsed edition REFUSES to send, HR is belled 60 days
  ahead), answers are checked by `formats.py` / `rules.py`. SSN, routing
  and account numbers are `sensitive` fields: encrypted at rest
  (`enc:` via `secret_box`), masked to every other party, never in a bell,
  email, log or on the person record, printed only into the sealed PDF,
  which is restricted (`prints_pay`, Pay & Benefits only, never an email
  attachment, every open a `viewed_final` event). This deliberately
  reverses the old "W-4 / I-9 / direct deposit live outside Nexus" notes.
  Never add E-Verify, remote examination, state forms or a second
  template path without Neil.
- HR signing order (Neil, Oct 22 2026): the company NEVER signs before the
  employee - no pre-signed or countersigned document is ever sent out. An
  offer letter is signed by the candidate only (no company signer, no Signs
  Once; HR's Verify And Send is a review, not a signature); hiring packets,
  separation packages and every other HR packet are signed by the person
  FIRST and countersigned by the company after (a Signs Once signature goes
  on only when its turn comes after the person, never at send).
  `hr_packet_docs.signing_flow` applies this to every packet, old saved
  configs included - never add an order around it.
  HR letters (`hr_letters.py`) are signed by the company signatory only and
  the employee never signs (Neil, Oct 27 2026) - a letter is the company's
  statement, not a pre-signed document sent for the employee's signature.
- **From the offer to signed paperwork (hiring review, Neil, 12/28/2026).** The
  pay a person signs is the pay People records. The review's Edit corrects the
  AMOUNT (`pay`); Pay As Written is only the letter's words, and words that say
  another figure (`hr_life_events.pay_differs`) warn on the review, are what the
  email says, and are never recorded: a flag and an "Enter Pay" bell, neither
  with an amount in it. Someone coming back gets the pay on the offer they
  signed (`_rehire_pay`), last time's kept in the history. A hiring packet the
  person has signed has no end date (`hold_for_company`): I-9 Section 2 is
  signed up to 3 business days after the start date. An envelope and its
  packet's "sent" are ONE commit (`link=` on `build_envelope`) - never mark a
  packet sent afterward. An email corrected in Nexus Sign is corrected on the
  candidate too (`reroute_from_sign`).
- **A candidate already in People (Neil, 12/28/2026, `hiring_in_people.py`):**
  matched by email, the card, the board and Add Person OFFER to mark them hired
  onto the record that exists; HR for the company confirms, nothing moves by
  itself, never a second person. A Teams interview's invite says it is recorded
  and transcribed (`hr_interviews.RECORDING_NOTICE`) - counsel reviews the words.
- **Hiring that nobody is moving is said (hiring review, Neil, 12/28/2026).**
  Hiring Steps Waiting (`hiring_stalled.py`) is the ONE daily notice: besides a
  packet's steps it names a candidate in Decision with no final call (a "Decide
  on" task completed without a Yes or No used to leave them there unseen), a call
  nobody acted on, an offer that ended, and someone already in People - never
  someone who left. "No concerns" is neither Yes nor No (`_NOT_A_VOTE`). An
  interview reminder reads the ROUNDS, on the reader's clock, a day ahead
  (`reminders.interview_reminders`); a day in hiring is Pacific or the
  organizer's (`hiring_screening.today_here`, `round_day`), never the UTC day. A
  reschedule whose new invite fails changes nothing; a Teams cancellation goes
  last, after everything that may refuse. A company may have several HR contacts
  (`hr_access.hr_contacts`) - never compare the raw field. The hire's own country
  decides the W-4 and I-9. An email says a signed copy is attached only when it
  is. The screens hide what a People viewer would be refused (`canEdit` from the
  server), never a client-side guess. A reopened candidate's screening opens
  again unless a person completed it or wrote on it (`hiring_screening.reopen`).
  The board counts answers together (`hiring_decision.waiting_counts`, the same
  count as `summary`); a recording goes through a file on disk, never memory.
- **Checklists reach everyone and have one owner (Neil, 12/21/2026,
  `hr_checklists.py`, `components/HrChecklists.jsx`).** Onboarding starts from
  Hiring AND when someone is added in People (`start_when_added`: ours, with a
  company, starting soon or started in the last 14 days); the board names
  anyone who joined in the last 90 days with none (`without_list`) and starts
  it, or an Onboarding Audit once they are settled in. A step has ONE owner:
  the department's head, the backup only when the head is not active (never
  both), HR for a department with nobody, and one Global Admin last - never
  all of them; two people share a step only when someone picks two. A step 3
  days late (`ESCALATE_DAYS`) is on the head of HR's reminder too, and HR's
  backup's when it is the head's own. An employee's own step is their
  manager's once they left, and on any exit but a resignation or retirement:
  scheduling a termination must never reach the person. Nobody who left keeps
  a step, a reminder or an open onboarding list (`close_for_leaver`, the daily
  pass). What a person does sticks: a step handed over in Tasks
  (`task_reassigned`), one unticked after Nexus ticked it (`signal_off`).
  Paper from before someone last left never ticks a rehire's steps
  (`evidence_since`). A checklist's day is Pacific, never UTC -
  and never the viewer's own: the screen's "1 day late" counts from the same
  Pacific day the server counts Overdue by (`HrChecklists.daysFromToday`,
  12/28/2026).
  HR cancels one itself (Neil, 12/24/2026: "so we don't have to go to the
  codebase"): Cancel on each row of People > Checklists and on the person's
  Checklists tab. Its tasks go to the Recycle Bin (`bin_tasks`) - never marked
  completed, which credited people with steps nobody did; steps really done
  keep theirs unless HR picks Remove Everything (a test, a duplicate, a
  mistake), and Reopen brings them back (`unbin_tasks`). One start at a time per
  person (`one_at_a_time`). The board's rows share one grid
  (`hrChecklistBoard.css`) and carry `photoUrl` themselves - the People
  directory leaves out who left.
- **Offboarding, not Exits (Neil, 12/28/2026: "Close exit is confusing ... it
  doesn't work"; `exit_statement.py`, `routers/exit_statements.py`,
  `components/OffboardingTab.jsx`).** The tab is Offboarding (the route key stays
  `hr-exits`); never "exit" in new copy. The offboarding checklist is the ONE
  list of what is left - never a second mailbox, items or final pay job beside
  it. AN OFFBOARDING FINISHES BY ITSELF: `exit_statement.standing` is the one
  rule, worked out on every read and stored nowhere, and the screen never works
  it out again. Open while a step is left (one SET UP for over 30 days after
  the last day is a follow-up and does not count; its due date says nothing), an item is out, people have no manager
  or a package waits for a signature; with no checklist, 30 days with Start
  Checklist, then Finished. Finish Now (Pay & Benefits, a note) cancels the
  steps left; Reopen brings them back. The final pay PDF is OPTIONAL (Neil) -
  the Final Pay Issued step is the one that counts - and Save As PDF prints only
  the figures on the screen (`figures`). The Separation Package shows only where
  one is set up. Ticking the mailbox step on this screen is HR saying the
  mailbox is shared and lets the license go; the same step ticked in Tasks never
  does (`mailbox_handover` `confirmed`) - an unconverted mailbox is deleted with
  its license. A manager sees the list and the steps of their own people, never
  pay, the package or notes.
- **Onboarding emails are one series (Neil, 12/24/2026, `hr_life_email.py`,
  `hr_setup_email.py`, `hr_setup_send.py`).** Offer, Paperwork, Account, First
  Day: each shows its step at the top right of the green bar (`_tracker`; every
  other HR letter leaves `step` at 0 and shows none). All are from Human
  Resources and the company, never a person (`hr_sender`: From name, sign-off,
  Reply-To the company's `HR_MAILBOX`); the offer LETTER is still signed by
  whoever Offer Comes From names. Your People names the same three everywhere,
  in this order: the manager (the primary point of contact), IT Support, then
  HR by name at the company's mailbox with no phone. The footer strip names
  nobody. GGCon only provides contractors to Greens Global, so its people get
  the Greens Global message (`SPEAKS_AS`) - only an email with a document to
  sign names GGCon. Never a tinted box with a colored bar down its side, here
  or in any HR letter. The series keeps its cards and tiles.
  Provision emails the temporary password on its own, then the username -
  never both in one email, and the password is never stored, logged or left in
  Sent Items (why that one email shows Nexus as its From name). The First Day
  email goes from 6 AM their time, once (`hr_setup_emails`), and waits for a
  manager. `test_hr_setup_email.py` and `test_hr_setup_send.py` pin it.
- **Required training by department (Neil, 12/24/2026,
  `hr_onboarding_training.py`):** the onboarding Learning Paths are the one
  list. Training, the checklist's Required Training steps (signal
  `course:<id>`, ticked when the course is passed) and the First Day email all
  read it - employees and contractors alike, new hires only, and only a
  PUBLISHED course. Change a path in Manage > Learning Paths, never a second
  list in a checklist template or an email.
- Probation (Neil, Oct 27 2026, `hr_probation.py`): JSON on the person
  (`nexus_employees.probation`); `{}` = Not Tracked. Only new employees, by
  start date: new hires (a hired candidate, or added in People with a start
  date whose end is not already past) start by themselves, and a ONE-TIME
  startup pass (`backfill_existing`, nexus_settings mark) started every
  existing employee still inside their window (start + their length not
  passed); past the window or no start date stays Not Tracked. Contractors,
  externals and guests are never tracked. The backfill sends nothing - one
  normal reminder each comes from the daily pass (`remindedFor`).
  Length = company setting (Settings > Hiring & Onboarding > Probation,
  layered through `scoped_settings`) or the person's own; end = start +
  calendar months. A manager's Confirm / Extend / End is a RECOMMENDATION;
  only HR++ (company HR contact, administrator, Full People grant) finalizes.
  Confirm / Extend send a Documents letter through Nexus Sign as a
  `probation` life event, the employee its ONLY signer (company signatory
  printed, never signed); End opens the existing Offboard flow - never a
  second separation path. Confirm ticks ON-33 via the `probation_confirmed`
  signal. The reminder (once per end date) runs in `reminders_loop`.
- **California protected leave (Neil, 12/03/2026, `bereavement.py`,
  `test_bereavement.py`):** Bereavement (Gov. Code 12945.7) and Reproductive
  Loss (12945.6) are request reasons for California employees ONLY (the
  Handbook's `employee_handbook.applies`), filed even when self-service
  requests are off, always confidential (the relative, the date of the loss
  and the note never reach the team or a bell). A request the law protects
  when filed (30 days employed, a covered relative, within 3 months of the
  loss, 5 days per loss, Reproductive Loss 20 days in 12 months) is
  ACKNOWLEDGED - no manager may decline or cancel it, Second Approval By HR
  is skipped; only HR for the person declines one (any kind, always with a
  note, through `/hr-decision`). Unpaid unless the PERSON picks their own
  Vacation or Sick hours (`pay_with`, `bereavement.draw_type`) - the US
  paid bereavement balance stays off (Neil, 11/02/2026). HR MAY ask for proof
  of a death within 30 days, never of a reproductive loss, never required,
  and Nexus never stores the document - only what HR saw (`proof_kind`).
  Nothing approves, declines or pays by itself; never a second eligibility
  rule.
- **The employee picks how personal and sick time is paid (Neil, 12/29/2026,
  `leave_balances.pay_options` / `set_pay`, `components/PayWithField.jsx`).**
  Pay With on the request form: My Sick Hours (suggested while there is some),
  My Sick Hours Then Vacation, My Vacation Hours, or Unpaid (suggested once
  sick time is gone, with a line saying so). Vacation is NEVER used by
  default - only when the person chose it and the request was approved - and
  unpaid is a request like any other: a manager still decides it. The split is
  fixed in hours when the request is filed (`pay_split`) and is what the
  approver sees and what the balance books; a request with no split (older
  ones) keeps drawing by its type. A request over New Year cannot use sick
  time - one request a year. Not for India pay, vacation or protected leave.
  Nexus still never pays a request: the hours are entered on the Time Sheet.
- **A serious health condition is the employee's own mark (Neil, 12/29/2026,
  `bereavement.FAMILY_MEDICAL`).** An OPTIONAL box for California employees,
  theirs or a family member's condition; never a question - 2 CCR
  11092(b)(4)(A) bars asking whether paid time off is for a CFRA reason. The
  manager and HR both see it and either may approve or decline it, always
  saying why ("let manager and HR also decline it but make sure HR gets a very
  clear notification"): a manager's decline, or cancel of an approved one, puts a priority notice across the
  top of HR's screen (`_tell_hr_medical`; none when HR declined it themselves).
  Always confidential, and no bell or calendar says it is medical. HR decides
  whether CFRA applies, outside Nexus - Nexus never says a request is
  protected or counts CFRA weeks.
- **Employee Handbook (Neil, 12/02/2026, `employee_handbook.py`):** Workday >
  My Documents shows ONE link, the handbook's FOLDER (never a file - a file
  link keeps opening the old handbook), to California EMPLOYEES only: "Only
  California, only employees." Never a contractor wherever they are, never an
  employee in another state or country; hourly, salaried and time-tracking
  exempt alike ("this has nothing to do with time"). Where a person works is
  the State on their People record when one is picked, else
  `work_state.resolve`; unknown = not shown. The folder is Settings > Hiring &
  Onboarding > Employee Handbook, never in code: its Egnyte PATH lists the
  files in My Documents, opened through `/myhr/egnyte-documents/file` like
  every other document there (`employee_handbook.may_read`; Pranshu,
  12/02/2026 - no new tab, no line under the name); a share link is the
  fallback and opens Egnyte in a new tab. Never widen who sees it without
  Neil. (The handbook kept in Nexus also opens for a California employee who
  signs in as a guest - Neil, 12/31/2026, `employee_handbook.sees`; this
  folder, and bereavement leave, still read `applies`.)
- **Corrective Action (Neil, 12/07/2026, `hr_incidents.py`,
  `hr_incidents_catalog.py`, `routers/hr_incidents.py`, `frontend/src/incidents/`,
  process https://claude.ai/artifact/2YCFFMizm7HVTo7X4kTAW8).** HR > Incidents.
  MANAGERS run it: the employee's manager line (or HR for the company) writes
  the incident AND picks the level on one sheet - Nexus suggests it from the
  12 months before (`suggest`: Coaching, Verbal, Written, Final, Termination
  Review; another level needs a one-line reason) - then issues the notice
  themselves. HR gets a COPY (a bell when issued and when signed or refused,
  every case in HR > Incidents, HR Notes, Void); nothing waits on HR ("it all
  doesn't have to go first to HR"). ONLY the exceptions go to HR first (Neil
  confirmed the list): an item that always holds (harassment, threats,
  fitness for duty, honesty or falsified time, a missing deposit, tenant
  data...), sick call-ins, three days of no call / no show, a yes to the
  screening question, and a Final Written Warning, a suspension or a
  termination (`HR_FIRST_LEVELS`); HR does the protected-reason check, then
  hands it back to the manager to issue; a suspension or termination also
  needs a Super Administrator. Employees only (never a contractor). The
  notice is delivered the manager's way each time: Nexus Sign (link_kind
  `corrective_action`, the employee signs FIRST, then the manager; kept out of
  the broad envelope lists like a performance review) or printed (Print and
  Download PDF any time; record Signed or Refused to Sign - a witness is
  required - and attach the scan). The notice never carries the screening
  answer, pay notes, evidence or HR's notes; HR's review is stripped from
  every response to anyone else. Pay is never priced here - a case points at
  the Time Sheet. Nothing is deleted (Void keeps every row). Six tables, RLS
  on dev and prod at release; the routes are on `auth.TEAM_ALLOWED_HR_ROUTES`
  (each checks its own reach). Counsel reviews the notice before the first
  production notice.
- **Benefit eligibility (Neil, 12/30/2026: "auto create a task for HR when an
  employee becomes eligible for vacation ... 401K ... health insurance. Should be
  an email also"; `benefit_eligibility.py`).** CALIFORNIA EMPLOYEES ONLY (Neil).
  Each date is a task for the head of HR, a bell and an email ahead of it, and
  the email once more on the day while the task is open. VACATION: the first
  year AND every later level (3 and 5 years) - QuickBooks holds a typed rate and
  never raises it; the dates and rates are the leave engine's, never a second
  rule. HEALTH: the first of the month after the 60th day, 30 hours a week
  (Employee Handbook, January 2027). 401(K): 21, a year with 1,000 hours, then
  the first day of the next plan quarter - the PLAN's entry date, which the
  handbook leaves out (Oversite 401(k) Summary Plan Description); short of the
  hours is a task to check them and another look each January 1. Where someone
  works is `employee_handbook.works_in_ca`, NEVER the identity type: several of
  our employees sign in as guests. What was asked is on the person
  (`benefit_marks`); a task HR deletes stays deleted, a corrected start date
  moves the open one, and a leaver's go to the Recycle Bin. On every work
  anniversary the PERSON is congratulated by email and bell, with their new
  vacation when it goes up; January 1 is a placeholder, never congratulated.
  Nothing here enrolls anyone or writes to QuickBooks. Days ahead and the
  switches: Settings > Emails & Reminders > HR & Compliance Reminders.
