---
paths:
  - "frontend/src/people/**"
  - "frontend/src/directory/**"
  - "frontend/src/components/orgchart/**"
  - "frontend/src/components/Person*.jsx"
  - "frontend/src/components/AwayHint.jsx"
  - "frontend/src/components/LocalTimeHint.jsx"
  - "frontend/src/components/Offboard*.jsx"
  - "frontend/src/components/PeopleReports.jsx"
  - "frontend/src/views/HR.jsx"
  - "backend/routers/hr_microsoft.py"
  - "backend/routers/hr_companies.py"
  - "backend/routers/hr_pay.py"
  - "backend/routers/hr_hiring.py"
  - "backend/routers/hr_mailbox_export.py"
  - "frontend/src/components/settings/CompanySetup.jsx"
  - "frontend/src/components/settings/WorkSites.jsx"
  - "frontend/src/views/Directory.jsx"
  - "backend/person_*.py"
  - "backend/leaver_*.py"
  - "backend/routers/person_holds.py"
  - "backend/routers/hr.py"
  - "backend/routers/hr_handover.py"
  - "backend/routers/myhr.py"
  - "backend/routers/directory.py"
  - "backend/people_guard.py"
  - "backend/phone_*.py"
  - "frontend/src/lib/phone.js"
  - "frontend/src/components/PhoneField.jsx"
  - "frontend/src/lib/appearancePrefs.js"
  - "frontend/src/asset/lib/managerPeople.js"
  - "frontend/src/components/MyProfileModal.jsx"
---

# People, the org chart and One Person

- **Where People's code is (12/30/2026: `views/HR.jsx` and `routers/hr.py` were
  4,800 and 8,000 lines).** The screen: `views/HR.jsx` is the module's tabs and
  the list; a person's record is `people/PersonRecord.jsx`, the chart
  `people/OrgChartTab.jsx`, Hiring `components/hiring/HiringTab.jsx`, a company
  and the work sites `components/settings/CompanySetup.jsx` / `WorkSites.jsx`,
  what they share `people/recordBits.js` / `recordUi.jsx`. The server:
  `routers/hr.py` keeps the access rules, the person, documents and Offboard;
  `hr_microsoft`, `hr_companies`, `hr_holidays`, `hr_pay`, `hr_hiring` and
  `hr_mailbox_export` add their routes to its router. Import from `routers.hr`,
  never from one of those. A new route goes in its section's file.
- **Contact Directory** (`routers/directory.py`, Oct 2026): contact fields
  only, never `hr._serialize`; availability (off / leave / holiday / punch /
  shift) is computed per call in `_availability`, the roster is cached per
  company-wall key. Teams presence dots need the `Presence.Read.All`
  APPLICATION permission with admin consent on the Entra app
  (`docs/Teams-Presence-Setup.md`); until then `/directory/presence` answers
  `enabled: false` and the UI shows no dots - never treat that as an error.
  ITS LOOK (Neil, 12/29/2026, with pictures): a shift or Teams state, Lead and
  Backup, and the filters are WORDS in their own color (`AVAILABILITY_META.ink`),
  never pills; people on a card are a photo and a name; Manage lists what is
  missing in plain columns.
- **Ask HR on People (Neil, 12/29/2026)** is ONE line over the list - how many are
  open, who asked (a name opens the request), how many are unassigned, Open HR
  Desk. Nothing open = nothing drawn; never over a person's page, never a box.
  Offboard's labels are plain words and its choices plain rows, no panels.
- **One Person (Neil, 12/05/2026, `backend/person_holds.py`,
  `components/PersonHolds.jsx`, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** What Nexus has handed
  a person is ONE list, each row from its own module: direct reports, the
  settings that name them (the 11/14 `roles_held`), open tasks, tickets
  ASSIGNED to them (never an Ask HR ticket, never the ones they raised),
  assigned training, items, the assets that name them Asset Manager
  (`equipment_reminders.asset_manager_email`, the row's own answer), live
  construction jobs, workflows that run as them, Knowledge Base pages they
  own and access groups. A new kind of thing a person can hold registers a
  `@holds` there - never a second "what does this person have" query. A row
  is a count in words and a way in; a thing is NAMED only where the reader
  could open it in its own module (a job behind the wall is counted, not
  named; a private asset is not there). Never in it: logins, pay. Read by the
  person, HR for them and their manager line (`may_read`; anyone else gets
  "not found"), on the person record's Job tab and in Offboard's review -
  the same component, so the two never disagree; a source that fails is
  named ("Couldn't load Tickets"). Nothing changes by itself: Offboard's
  Remove From Access Groups is an Administrator's press and hold, one group
  at a time through Roles & Access's own route and checks, never a job role
  (Change Role), never under Act As. The away line
  (`components/AwayHint.jsx`, `GET /person-holds/away`) sits under a task's
  and a ticket's assignee beside the local-time line: approved whole-day time
  off or leave over the due date (today when there is none), the DATES only -
  never the type or the note - muted, never a block. An asset's PM / Asset
  Manager stays a typed name; the contact beside it carries the person's
  email once someone presses Confirm It Is Them or picks from People
  (`asset/lib/managerPeople.js`, `ContactCell`, the bulk Set Asset Manager) -
  the match is offered, never applied by itself. A name that opens a person's
  card is `components/PersonLink.jsx` (plain words unless People knows the
  email). A ticket's property shows "Also open here" from the tickets already
  in hand (`alsoOpenHere`) - never a new read.
- **Offboarding handover backstop is a setting** (12/05/2026,
  `routers/hr_handover.py`, Settings > Hiring & Onboarding > Offboarding
  Handover): a leaver's open work goes to the person named on the Offboard
  form, else their supervisor, else the person picked there
  (`task_projects.handover_fallback`, nexus_settings
  `offboarding.handover_fallback`); the address in the code
  (`HANDOVER_FALLBACK_EMAIL`) is only the default and the last resort when
  the picked person has left. Only someone on the People list who works here
  can be picked. Never write another person's address into a rule - make it
  a setting.
- **A person's time zone and working hours** (11/13/2026, `person_zone.py`):
  `nexus_employees.time_zone` / `work_start` / `work_end`, set by the person
  under My Profile > Date & Time (`PUT /myhr/profile`); every "what is this
  person's zone" reader prefers the stored zone and infers as before when it
  is blank. `components/LocalTimeHint.jsx` says "It is 9:40 PM for Priya"
  under an assignee outside their hours - a quiet line, never a warning.
  Dark Mode and Theme follow the account (`lib/appearancePrefs.js`, profile
  prefs `appearance`; localStorage still paints first).
- **People is a register, and a person is a page (Neil, 12/27/2026: "Still
  seems messy ... get this really really right", then "Yes build round 1, go
  with all your recommendations"; `people/PeopleRegister.jsx`,
  `people/registerModel.js` the ONE set of rules, `views/HR.jsx`).** On a
  computer the People tab is one row a person across the whole page, everyone
  on one scroll - never the 330px strip of twelve names beside the record
  again: name and job title, department, company, reports to, location,
  started, and Status in WORDS only when something is going on
  (`stateWords`: "Probation ends 01/09/2027", "Leaving 01/15/2027",
  "Paperwork not done", a checklist's "3 of 12, 2 late" - red, amber or the
  live accent only when it needs someone; nothing is said about someone with
  nothing going on). No dot, no pill, no capital "EXTERNAL" tag (it is said in
  the row's own line: "Family, external"). A heading sorts its column (kept in
  this browser) and a narrow page drops columns by name. The first line is
  search, Company (only with more than one), Department, then "..." (Export as
  CSV, Records Audit, Removed People) and + New. THE SENTENCE IS THE FILTER
  (`sentenceCounts`): each phrase narrows the list, counted over what the
  search and the pickers leave, pressed again it lets go, and a phrase at zero
  is not said - it replaced the Worker Type and Status boxes, the Current /
  Inactive tabs and the nine-count summary; never add a filter box back. The
  probation lenses (Neil, Oct 29 2026) are said after "on probation" once it
  is pressed. A PERSON OPENS ON A PAGE OF THEIR OWN with an address
  (`/hr/hr-p:<id>`, `personSub`): the header's Back line returns to the list
  where it was left, and the arrows beside the name (J / K) walk the list in
  the order it was sorted, keeping the tab. Everything in People opens a
  person through `openPerson(id, tab)` - never `setSelectedId` followed by a
  sub change. On that page: no Active pill (a state is said only when it is
  not the ordinary one), Actions is the GREEN button (Neil, 12/28/2026: "the
  actions button should be green on the page here" - round 1 had made it a
  quiet outline; do not make it quiet again), what is not on file is ONE line a section (`ReadFacts`
  in `OverviewTab.jsx`), and More Details, Probation and Role History are
  drawn only when they hold something. A phone shows the same (round 4, below).
  `registerModel.test.js` and `HR.register.test.jsx` pin it.
- **A person's tabs, round 2 (Neil, 12/27/2026).** ALL NINE TABS ALWAYS SHOW
  ("tab shouldn't show only when it holds something. It should always
  show") - never hide Work Logs, Assets or Checklists when empty. A tab moves
  into Overview's language one at a time, as Neil approves each: a title over
  a hairline (`people/shared.jsx TabHead`), facts as a label over its value
  with what is missing in ONE line (`ReadFacts`), no capital labels, pills or
  boxes. PAY ("Pay changes are good go ahead", `PayTab.jsx`) says the pay as
  a person would ("$24.50 an hour", cents when there are any); Pay History
  is three columns (Pay, From, Changed By); the rules behind the pay stand
  beside it (overtime rule, work state, full day hours, time tracking, the
  meal waiver as a fact; Workers' Comp one line with How This Works a click
  away); the paystub upload row opens from Upload. TIME & SCHEDULING
  (`TimeTab.jsx`) leads with Where They Work - ONE three-way switch
  (`Choice`: On-Site, Remote, Hybrid) and one sentence for the mode picked,
  their locations as plain rows - then Schedule (the switch, usual hours and
  shift teams together, one way into Shifts) and Time Clock, with Time Off
  beside them; Mark Out is a plain button. Assets carries the same heading,
  and the person's Performance tab does not repeat its own name.
  DOCUMENTS (Neil, 12/28/2026: "Yes"): the FILES lead under one Documents
  title whose line ends in See Their Papers, Send Federal Form and Upload
  (Upload opens one row that names its boxes); a file is its name with its
  kind, size and day in words, Delete (press and hold) quiet until the row
  is touched; Certifications under them; Right to Work and Consents stand
  BESIDE the files (`ComplianceTab.jsx`) - one "Nothing on file yet" line
  each while empty, the consents as two sentences, the same six fields and
  three tick boxes on Edit. ACCESS (`AccessTab.jsx`, the same screen
  Settings > Roles & Access opens): the tier and each level are WORDS, never
  a pill; same content, order and controls. Looks only: nothing stored and
  nobody's reach changed. `tabsRoundTwo.test.jsx` and `AccessTab.test.jsx`
  pin it.
- **One white sheet on the gray page (Neil, 12/28/2026: "I liked how in the
  previous version of people the background was more white ... The text
  popped better and the gray was reserved for the background kind of to
  create dimensionality").** The People list and a person's page each stand
  on ONE white sheet (`.nx-sheet` in style.css: the card color and the
  Dashboard cards' soft shadow) over the gray page - never text straight on
  the gray, and never a card per section: inside the sheet sections stay
  titles over hairlines. On the list the search, the pickers and the sentence
  stay on the page above the sheet. The same sheet carries the People tabs
  that are rows or facts - Tools, Analytics, Checklists, Incidents - as Offboarding
  already was; Reports' table is a white surface of its own, and the chart,
  Hiring's board, Time and Performance keep theirs until their own pass.
  Phones keep their white card. `lib/whiteSheet.test.js` pins it.
- **People on a phone is the same People (round 4, Neil 12/28/2026: "I'm
  good with that").** The phone's list is the computer's: search, then the
  SAME sentence (a phrase narrows the list) and the SAME rows (name, job, what
  is going on in words) on one white sheet - never the Directory card, the
  four filter boxes, the Current / Inactive tabs, an Active pill a row or a
  paged table again. Company, Department and the More Details field sit
  behind ONE Filter button (`pickers` in `views/HR.jsx`, one definition for
  both), and the "..." menu (Export as CSV, Records Audit, Removed People) is
  there too. A person opens on the same page as the computer's with ONE way
  back (All People) and no pill for the ordinary state. `HR.phone.test.jsx`
  pins it.
- **No icons on the People module's tabs (Neil, 12/28/2026: "I don't think we
  need the icons for people and hiring and time especially on mobile it looks
  tacky").** People, Time, Hiring and the rest are words - on a phone's tab
  strip, in the header and in More. The switch inside Time Off has none
  either. The People dropdown's own menu rows keep theirs, like every menu.
- **A person's tabs have room (Neil, 12/28/2026: "I don't like how tightly
  the tab titles are ... space this out reasonably").** On a computer the
  space beside each tab name follows the room the row has (`.pr-tab` in
  style.css, a container query): 14px a side where all nine fit, closing to
  the old 7px on a narrow window so the nine still fit wherever they did, and
  the first tab starts at the page's edge in line with the name. Never a fixed
  wide gap that pushes Documents off a laptop. Phones keep their size.
- **Provision only creates; an account that exists is linked (Neil,
  12/28/2026: "why does provision button come up if they are already
  provisioned?").** Provision makes a NEW Microsoft 365 account, once. The
  button used to stand on every record not LINKED to an account - guests and
  people whose account was made in the Microsoft admin center included - and
  three of its four production runs ended in "already exists". Now the
  person's page asks the server what Microsoft holds
  (`GET /hr/employees/{id}/m365-account`, `backend/m365_link.py`,
  `people/MicrosoftAccount.jsx`): nothing at the address = Provision; a
  person's account = "Link Microsoft Account"; a guest, an outside record,
  someone who left or someone already linked = no button. Provision itself
  refuses a guest or a leaver and looks the address up BEFORE it records a
  run, answering 409 with the way to link. A LINK IS ALWAYS A PERSON'S PRESS
  after a question that says what the first sync will move each way - never
  automatic: linking starts the two-way contact sync of title, department,
  phones and address, which is why the automatic link of 12/28/2026 was taken
  out the same day (Pranshu), and Neil settled it the same day: "Keep it as a
  press." Never link on add, on save or in a background pass. Nexus
  does not show or change licenses on an existing account (Neil: no proposal
  for that) - that stays in the Microsoft admin center.
  `test_m365_link.py` and `MicrosoftAccount.test.jsx` pin it.
- **The other People tabs, round 3 (Neil, 12/28/2026).** ONE sub-tab switch
  in the module: the segmented `.wk-seg` (Offboarding, Analytics, Tools, and now
  Hiring's Pipeline / Openings and Reports' three reports) - never a green
  button pair or outlined pills. Incidents keeps its queue tabs (they work
  like the Tickets desk's: a plain count, red when late). OFFBOARDING (it was Exits) is in
  `hr.md`.
  REPORTS has Title Case headings over a hairline on the white sheet, the
  filters and Download CSV unchanged. INCIDENTS says its sentence and + New on
  one line under the tabs. Analytics' note is a quiet line, never a boxed
  strip. HIRING'S BOARD IS LEFT AS IT IS ("Ok" to changing only its switch):
  the stage columns, the Hired / Rejected tiles and the card's one chip are
  the board Neil approved 11/14/2026 and reviewed 12/28/2026 - a new look for
  it is his to ask for. Checklists, Tools and the Organizational Chart were
  not changed. `tabsRoundThree.test.jsx` pins it.
- **Work Logs says what was closed that day (Neil, 12/27/2026: "on top of
  their standard message show the tasks and tickets closed on that day ...
  simply and in a good summary"; `backend/work_day.py`, read by `GET
  /hr/employees/{id}/bod` as `closed`; `WorkLogsSection` in `views/HR.jsx`).**
  Under a day's two posts: Closed That Day - tickets, then tasks, by name
  (five, then Show All), the count in words beside the date, and the range
  added up on the first line. A TASK is the person's when THEY ticked it
  (its own "completed" activity line - never every assignee, so a Cubby
  team's task counts for its finisher), on the day it was on THEIR clock,
  only while it is still completed; a TICKET when they are its assignee and
  it is resolved or closed. A thing is NAMED only where the reader could
  open it (`_openable_tasks`, the ticket list's `ListScope`) - the rest are
  counted; an Ask HR ticket is never there, not even counted. A day with
  work closed and no message is on the list and says so. A read that fails
  says so and keeps the posts. Tasks and tickets only - another kind of
  work is Neil's call. `test_work_day.py` and `WorkLogs.test.jsx` pin it.
- **Locations are picked in one go (Neil, 12/28/2026: "make that a multi-select
  dropdown so we don't have to keep selecting"; `components/LocationsPicker.jsx`).**
  ONE picker for a person's locations, on Time & Scheduling and in the offer: it
  stays open, searches name and address, has Select All, and on the profile
  saves ONCE when it closes - never a list that shuts after each pick, never a
  save per tick. None picked still means any company location.
- **Other numbers (Neil, 12/24/2026, `person_phones.py`,
  `people/OtherPhones.jsx`):** beyond Mobile Phone (sign-in codes and texts go
  there, never to another) and Work Phone (`office_phone`, the one Outlook
  shows), a person may have up to ten (`nexus_employees.other_phones`), each
  with a kind and Everyone / HR Only (Home and Personal Mobile start as
  HR Only). HR edits them on the record, the person in Workday. `shared()` is
  the one rule for everybody else - an HR Only number never reaches the
  Contact Directory, an export or a manager's team view.
- **Organizational Chart: who is on it (Neil, 12/24/2026, `OrgChartTab` in
  `views/HR.jsx`, `components/orgchart/tree.js`).** A principal with no manager
  (`isTop`, the server's `performance.PRINCIPAL_TITLES`) stands at the top, team
  or not; No Manager lists only people who are NOT on the chart. External users
  never clutter it: a card says "4 external" and opens just theirs, and the
  External Users button opens the one list where any of them is placed (pick or
  drag); "Show everyone on the chart" there is the old all-at-once view. Their
  number never re-sorts the chart. The Contact Directory's chart stays staff
  only.
- **What a People grant does not reach (Neil, 12/29/2026, `people_guard.py`, the
  People review).** Two shared refusals, never a second copy in a route.
  `refuse_above`: status, Account Type, Offboard and a mailbox export are never
  done to someone ABOVE your own tier, never to an Administrator or a Super
  Administrator unless you are a Super Administrator, and never to yourself
  (Neil: "Keep the mailbox rule" - someone at your own tier is allowed). So is a
  WORK EMAIL already on file (`refuse_email_change`, 01/01/2027): the tier and the
  groups follow the address (`move_access_to_email`), so any route that moves them
  asks first. The profile save keeps Change Status's rules, and someone who left
  comes back only through Change Status.
  Account Type also needs an Administrator. `refuse_acting`: pay, a person's own
  documents and Ask HR, changes to their own record, Provision and linking a
  Microsoft account are refused under Act As, as Passwords is. The screens show
  a viewer no control the server would refuse.
- **ID and bank numbers (Neil, 12/29/2026, `person_secrets.py`).** The National
  ID and each bank account number are encrypted where they are kept. A screen
  gets the last four only (`nationalIdLast4`, `numberLast4`); the whole number is
  sent on a press of Show, one at a time, and every Show is recorded. Right to
  Work's document number is kept the same way (`docNumberLast4`, 01/01/2027: the
  document can be the National ID). Never send,
  log, bell or email the whole number, never a second reader of the raw column.
- **The directory sync lists; it never links or deletes (Neil, 12/29/2026).** It
  answers `canLink` and `notPeople`, and a person settles each on that person's
  page. A row linked to a shared mailbox or a room is skipped by every push.
  Every Microsoft 365 write (sign-in, sessions, licenses, names) is behind
  `_entra_writes_enabled`, Provision included: dev shares production's tenant.
- **An account or a name in two places (People review, 01/01/2027).** A Microsoft
  account somebody still works on (`leaver_cleanup.account_in_use`) is never
  blocked, renamed or released for an older record of theirs; a rehire's sign-in
  is turned back on once the hire is saved (`hr.open_account_again`), and HR is
  told when it was not. "My record" is `person_lookup.own_record` - the row that
  works here, never `.first()` on the address. A department's name is text on
  people, candidates, openings and job roles: `_carry_department` moves them all.
  A manager's copy of a company is its name (`_team_entity`).
- **Pay on file locks as one (Neil, 12/29/2026).** The amount, Pay Basis, Pay
  Frequency and Currency change only through Change Pay, on the screen and on the
  route. A salary is said by its period ("$3,000 every two weeks").
- **A manager's copy of a person (Neil, 12/29/2026, `_team_view`)** keeps the
  emergency contact and drops the date of birth, home address, personal email, HR
  notes and the reasons in the status history. The page never calls a withheld
  field "not on file".
- **Remove From Nexus ends access (Neil, 12/29/2026):** it ends their sessions and
  the next sign-in is refused, as for someone who left. Restoring lets them in.
- **An offboarding finishes on its retry (12/29/2026).** A step that failed after
  they became Left runs again on the next pass, and each step that did not happen
  is said on the record - never only printed. The handover goes to someone on the
  People list who works here.
- **One phone number (Neil, 12/29/2026: "Standardize telephone numbers everywhere
  where they kind of auto format nicely as you're typing them").** Typed in
  `components/PhoneField.jsx` (its one-box form in a table cell), shown by
  `lib/phone.js formatPhone`, stored by `phone_format.standard`: "+1 (555)
  123-4567", "+91 98765 43210". No code means US unless the record says India;
  what is not plainly a number stays as typed. The country box says US or IN,
  never the whole name, India always second (Neil, 12/31/2026). `phone_tidy.py` rewrote the stored
  ones once and leaves a number whose country is in doubt. Compare with
  `same_number`, never the strings. As typed on purpose: a Google listing, a login
  in Passwords. Copies of another system (Cubby, Intacct) are only shown this way.
  A number starting with "+" keeps its apostrophe in a CSV (Neil).
- **The chart stays put (12/29/2026):** a move saved on the Organizational Chart
  never opens that person's page, and people who report to each other are drawn.
