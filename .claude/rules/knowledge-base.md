---
paths:
  - "frontend/src/kb/**"
  - "backend/kb_*.py"
  - "backend/routers/kb*.py"
  - "backend/kb_seed/**"
  - "backend/test_kb_*.py"
  - "frontend/src/support/docShotKit.jsx"
---

# Knowledge Base and Training

- **Employee Handbook (Pranshu, 12/31/2026, `backend/kb_handbook.py`,
  `frontend/src/kb/handbook/`):** ONE Knowledge Base page with a fixed id
  (`kb_employee_handbook`), stricter than every other page: California
  employees (`employee_handbook.sees`: one who signs in as a guest counts -
  Neil, 12/31/2026 - a contractor never does), HR and Super Administrators only -
  its own rule in `kb_access`, never the company wall, and never in search,
  graphs, exports or Ask Nexus for anyone else. HR writes it; any
  Super Administrator approves a change, their own included (Pranshu,
  12/31/2026); employees read the old text until then. The editor has two saves: Save (`minor`, nobody
  signs) and Save and Get Acknowledged (`major`: each California employee
  gets one email, one bell and the yellow bar, which stays up until they
  sign - the one exception to "Open closes the notice", `PriorityBar.jsx`).
  One place to sign, at the end; the signature keeps the signer's time zone
  and version, and every date shown is THEIR local date. It is written in
  the Document Builder, the editor of Documents and Templates (Pranshu:
  "the same editor") - `HandbookEditor.jsx` gives it a `kindApi` with kind
  `handbook` and the labels to leave out (`hides`); never a second handbook
  editor, and a new builder command with no place in a handbook joins
  `HIDES`. The ribbon's formatting is kept by `kb_blocks.sanitize(styled=
  True)`, for this page only; the reader (`Blocks.jsx`) and the print page
  (`to_html`) draw it, and the layout around the words is the reader's, so
  an edit can never lose it. A Word file or PDF (Load From a File, and the
  editor's Import a File) is read by `importHandbook.js` alone: structure,
  words, bold and links come in, the file's own look never does. No links to other modules inside it: the hiring packet
  may show it later. THE REPO IS PUBLIC and the handbook is confidential:
  its text is loaded from a private file in Settings - never commit it, not
  in a seed, a test or a screenshot. The Egnyte folder stays beside it.
  Neil, 12/31/2026: it is a GENERAL handbook for the State - the title
  "Employee Handbook", the subtitle "California", no company's logo on
  screen or in print. A policy's name stands over its text and the text has
  the full width (never a name column beside it); the contents mark the
  policy being read. PRINT is for HR (their own People grant), the
  principals (`performance.principal`) and Super Administrators
  (`kb_handbook.may_print`; the browser's own Print is blank for the rest).
  REVISIONS are for every reader: `kb_handbook_changes.py` compares the
  published versions policy by policy, the approver sees the same list, a
  changed policy says "Revised <date>", and a change to a published handbook
  is not sent without saying what changed.
- **Knowledge Base filing and links (Neil, 11/02/2026):** a page APPLIES TO
  many departments (`kb_documents.departments`, the original comma column,
  read through `kb_core.departments_of`; default = its collection's
  department) - it is shelved in ONE collection and shows under "Also
  Applies Here" in every other department's collection and in the
  department filter on search and `/kb/pages`. An import is filed by RULES
  with no AI (`kb_filer.py`: type from the shape of the text, departments
  and collection from names in it, tags already in use, each with a reason
  the import screen shows); with AI on, Nexus's picks win where it gave one.
  The link graph (`kb_graph.py`: See Also both ways, embeds, pages taught in
  the same course, same collection, shared departments and tags) is walked
  at read time inside the reader's wall - search's "Linked to These
  Results", Ask Nexus's extra sources (the answer step stays behind the AI
  switch) and the page rail's "Around This Page" - never a second index or
  a model-built graph. `test_kb_filing_graph.py` pins it.
- **Training due modes and escalation (Sagar, 11/03/2026, `kb_daily._due_for`,
  `run_escalations`):** an assignment rule or plan is due either WITHIN
  `due_days` of the person's start date (else today) or BY ONE DATE for
  everyone it covers (`due_date` - company-wide, department-wide), with
  `due_days` as the GRACE for someone who joins after that date (their copy
  is due that many days from their start, never a date already past). A
  rule with `new_hires_only` is the onboarding track: only people who start
  on or after the rule's own day, nobody already here. `escalate_days` on a
  rule raises a course still not done that many days after its due date to
  the person's manager (nobody = the company's HR contact), once, then
  weekly, stamping `kb_course_assignments.escalated_at` for Compliance; the
  pass runs under the `kb_daily` Automations switch. A course's
  `default_due_days` only fills a hand assignment with no date picked.
  `test_kb_training_due.py` pins all of it.
- **Learning paths and the catalog (Neil, 11/07/2026: "missing role based
  paths and departmental trainings"):** a training plan IS a learning path
  with a `kind` (onboarding | role | department | custom), ordered `stages`
  (names; each item carries its `stage` index) and `open_enrollment`
  (anyone may start it from the catalog - `POST /kb/plans/{id}/enroll`,
  source `self`, no due date; a rule or hand assignment still sets one).
  "Role path" = kind role with `audience.job_titles`; "department
  training" = kind department with `audience.departments` - the audience IS
  the targeting, never a second field. A path's New Hires Only (Neil, 12/15/2026,
  `kb_training_plans.new_hires_from`, `kb_daily._new_on_path`) narrows that
  audience to people who start on or after the day it was ticked - nobody
  already here; someone who just started is added by name. A course carries `level`
  (foundations | core | advanced) and `tags`, part of the draft until
  Publish, and shelves in the catalog by its first `departments` entry.
  `GET /kb/catalog` is the ONE list (published courses, active paths,
  `for_me` = the audience names the caller); grouping lives in
  `frontend/src/kb/training/catalogModel.js`. Training's screens are My
  Learning (`training`), Catalog (`catalog`), Compliance and, for authors,
  Courses; a path is `path:<id>`; a course opens on its Course Home
  (outline, what you learn) before the lessons. Manage > Learning Paths
  (`manage/Plans.jsx`) suggests a path for every job title and department
  in People that has none. The Academy plan is the onboarding path
  (`kb_academy_seed.apply_paths_once`, four stages). The look (Neil,
  11/07/2026: no "styling rectangles"): no tile grid, no stat boxes, no
  colored side bars, no uppercase eyebrows - a shelf is a titled list, a
  path carries its LADDER (`training/cards.jsx` `PathLadder`: one segment
  per stage, filled as the stage is done, the live accent on the stage in
  hand), a course or path opens on a title page (`kb-lead`), levels and
  kinds are words. `kb_daily._assign_course` flushes after its insert so
  two paths covering one course in a pass assign it once.
- **Figures in pages and courses (Neil, 11/07/2026: "graphics and visual
  elements, not just text"):** a `figure` block is a diagram drawn from
  DATA - `kb_blocks.FIGURE_KINDS` steps | timeline | compare | sizes | bars
  | stats | layout | cycle, drawn by `kb/components/Figure.jsx` - never an
  image file: crisp at any width, theme-aware, no storage, no license.
  Authors insert one from Add Block > Figure (the editor node keeps it and
  edits its JSON in place); the Academy package writes one as a
  ```` ```figure ```` fence (`kb_md`, rules in `kb_seed/academy/README.md`);
  `kb_blocks._clean_figure` keeps only known keys, short strings and finite
  numbers. A figure goes where it says something faster than prose (a
  sequence, a ladder of days, things to scale, numbers side by side) and
  its words pass the same content checks. `kb_academy_seed.apply_content_once`
  (11/07/2026) runs whenever the package's digest changes
  (`kb_academy.digest`, kept as the mark's value): a page or course the
  package has and the database does not is created as a draft, the
  package's lessons (new ones included) replace those of every imported
  course nobody has saved since the first run (`_untouched`: `updated_at`
  within a minute of `created_at`, never published), and only the figures
  go into an unedited lesson of a course somebody saved - DRAFTS only.
  A course typed into by hand and then put into the package the same way
  (production's Self-Storage and RV & Boat courses, 12/15/2026) is listed
  with the exact state it held (`kb_seed/academy_known_courses.json`,
  `_matches`): while it still reads so, it takes the package like one nobody
  saved. Never widen that file to a course whose typed words are not in the
  package - a person's edit would be lost at the next Publish. Pages changed
  after the 12/15/2026 refresh take their text through a refresh of their
  own (`refresh_rule_pages_once`, 12/16/2026), and a refresh that moves a
  course's page pins stamps the course again when it was still the importer's.
  AN OLDER RELEASE PUTS NOTHING BACK (12/16/2026): a production deploy
  restarts the outgoing release in the staging slot for a few seconds, and
  it wrote its own older lessons over the drafts the new release had just
  filled. The pass keeps every package digest the database took
  (`kb.academy_content_seen`) and a release carrying an EARLIER one changes
  nothing - so a wording is brought back by changing the package (a new
  digest), never by shipping an old one again. A lesson that already holds
  the package's figures is no change and makes no draft, and a draft that
  is exactly the live course was emptied once (`clear_unchanged_drafts_once`).
  SCREENS (Neil, 11/07/2026: "realistic screenshots, not real"): the
  `screen` figure kind (`kb/components/Screen.jsx`) draws a Nexus screen
  from data - device computer | phone | card, the module, tabs and header
  buttons, parts in order (tiles, card, clock, table, form, list, banner,
  dialog, sheet, bell, toast, text) and numbered callouts - in the app's
  own vocabulary, fictional names only, never an image of a real screen.
  The Nexus Fundamentals course teaches with 28 of them. The seventh
  course, Property & Vendor Management for Storage Sites (managers; not on
  the new-hire plan - `plan.json` lists a subsequence of `kb_academy.ORDER`),
  reads Asset Management, Tickets and the vendor Compliance tab the same way.
  KEEPS UP and the REFRESHER (Neil, 11/07/2026: "automatically stays current
  as the modules evolve"; a billion-dollar program): a course carries
  `teaches` (Nexus modules, matched to What's New entries' `module` through
  `kb_currency.same_module`); the daily `kb_currency.run` flags a published
  course (`review_flag`, one owner bell) when a Released entry about a taught
  module is newer than `reviewed_at`; Publish and `POST
  /kb/courses/{id}/reviewed` clear it; `GET /kb/learn?module=` feeds the Help
  panel's Learn This Screen card. `kb_refresher` is spaced repetition:
  `kb_refresher_items` (RLS on dev and prod) seeded from passed courses'
  banks, three due questions a day (`/kb/refresher/today`, `/answer`),
  the interval doubling to 60 days on a right answer and back to one on a
  wrong one; never a score, never chased; the card is `training/Refresher.jsx`
  on My Learning and the `refresher` Dashboard widget. Courses 8 to 10
  (Fundamentals of Accounting, Intacct Fundamentals at Greens, Leading With
  Nexus) are for managers; `departments` on a course.json shelves it.
  Pull nothing from the web into a course: an outside
  image has a license and teaches nothing about our sites. DRAWINGS (Neil,
  11/07/2026: "a drawing of what they look like") are the one illustration
  library: `kb/components/drawings.jsx`, line drawings by name on a 200 x
  110 canvas in one style (ink line, soft body fill, green glass, one
  accent), shown by the `drawing` and `drawings` figure kinds;
  `kb_blocks.DRAWING_NAMES` is the same list (its test keeps them equal) and
  the content test fails a name that does not exist. A new drawing goes in
  both lists; never a second illustration path or an image file. The
  library also holds the site itself (the fence, the gate, the buildings,
  inside a unit, the roll-up door, the hasp, the cylinder core) and the
  three shapes of space from above (drive-in, pull-through, angled).
  THE LESSON PAGE (Neil, 12/16/2026: the self-storage and RV courses "still
  look bad from a layout and content perspective"): a lesson is ONE reading
  column - words, tables and figures share both edges
  (`.kb-lesson-article`, `--kb-measure`) - never prose at one width and
  tables and figures at another. A figure has no box and a gallery no tinted
  tiles; a table has no tinted header; a callout in a lesson is an icon and
  words between two hairlines. `sizes` is one row a size (the floor to scale
  on the left, its name and what fits on the right). A `drawing` with
  `callouts` NUMBERS its parts and names each in a key
  (`drawings.jsx DRAWING_MARKS`: where each mark stands, in the key's order -
  a lesson may name fewer parts, never more; `drawings.test.jsx` reads the
  package). `plan-site` is a whole site from above. The lessons of those two
  courses share one shape (`kb_seed/academy/README.md` "The shape of a
  lesson"): a lead paragraph with no heading, 3 to 5 plainly named sections,
  one Key Points, a picture in every lesson, never the same facts as a
  figure and a table.

  A COURSE READS LIKE DOCUMENTATION (Neil, 12/24/2026: the courses "look
  cheap and unprofessional compared to the documentation module"): the
  course home and the lesson are built from Documentation's OWN page parts
  (`.docs-article`, `.docs-crumb`, `.docs-h2`, `.docs-lede`, `.docs-facts`,
  `.docs-gains`, `.docs-toc` in `style.css`) at Documentation's type scale
  (15 body, 18 section, 32 title) and in the brand's color - `.kb .kb-course`
  in `kb.css` only places them; never a second set of page parts, sizes or
  an accent of its own. The lesson is Documentation's three columns: the
  lesson list (one line a lesson, a check when done), the article (the path,
  the title, the summary, a facts strip - not on a phone, whose strip already
  says it), On This Page from the lesson's `headings`. Nothing in the course
  is sticky (`.viewport` never scrolls itself). The rest of the Knowledge
  Base keeps its green (Neil, 12/24/2026). A lesson may carry `part`
  (front matter `part:`, or "part" on a page or checkpoint entry in
  course.json; kept by `_norm_lessons`, sent by `_course_learner`): the
  outline and the lesson list name a part once, over its first lesson, as
  Documentation's index groups its pages. `Blocks` stamps a heading with
  `data-h` (its words as a slug) so a lesson's closing lists are dressed by
  name: Key Points as Documentation's What You Get panel, Common Mistakes as
  its Good To Know rows, Try It Now as ticked rows. THE PICTURES
  (`kb/components/Screen.jsx`) are drawn as Documentation's are
  (`support/docShotKit.jsx`): the app's own menu in its groups (My Desk,
  Work; a module from further down joins under Modules and is lit), the
  header with Quick Actions, the bell and Help, the app's sizes (12 label,
  13 body, 15 title), brand marks with a white ring beside what they name,
  the key in ringed numbers, on Documentation's mist panel - never a second
  look for a Nexus screen.

  AI FUNDAMENTALS - CLAUDE (Neil, 12/30/2026: "a newbie to claude is no longer
  a newbie"): course 19 teaches Claude in the Greens Global account. Required
  for everyone in Administration, Accounting, IT and Development, managers in
  the other departments, and principals - two paths written once, in
  production only (`hr_onboarding_training.seed_ai_paths_once`), then changed
  in Manage > Learning Paths. It shows REAL screenshots with numbered outlines
  laid over them (the `shot` figure, `public/course-shots`; public files, so
  made-up names and work only); a Nexus screen stays a drawn `screen`. It is
  checked against Claude once a year by `docs/AI-Course-Updates.md` (a yearly
  task assigned to Pranshu): a pull
  request Neil approves, never an automatic publish, and never the Anthropic
  API key.

- **Quizzes teach, certificates show (Neil, 01/01/2027: "it told me I passed
  but never showed me what I missed"; `training/Quiz.jsx`, `QuizReview.jsx`,
  `CourseFinish.jsx`, `Certificate.jsx`):** a pass opens the certificate
  itself, then What You Missed: the answer picked, the right one, why, and
  the lesson to open. A try that did not pass shows what was picked, why and
  the lesson, and the server leaves the right answer out until the course is
  passed (`kb_training._question_review`). A checkpoint always shows all of
  it. Every question carries `explain` as a full reason, never a hint. A
  checkpoint is an attempt with version `CHECKPOINT` (-1) and never counts as
  a final try; a try is graded on the version it opened on. Out of tries
  rings the manager (`kb_quiz_locked`), settled by Unlock.
- **Where a certificate goes (Neil, 01/01/2027; `backend/kb_certificate.py`):**
  the PDF is filed in the person's own Egnyte folder (employee or
  contractor), under "Training and Certificates", by `process_filing` in the
  background, in production only, behind the Automations switch
  `kb_certificate_filing`. A refusal is tried again (1, 10, 60 minutes, then
  daily for 60 days) and HR gets one notice. `may_see` is the ONE rule for
  who opens another person's certificate or training status: the person, HR,
  their managers up the line, and Administrators in their scope. The status
  stands on the person's Performance tab (`people/PersonTraining.jsx`) and in
  Training > My Team, which a manager has with no Knowledge Base grant. A
  certificate is dated by the PERSON'S own day, never UTC.
- **Revisions (Neil, 01/01/2027: "I couldn't accept my own revision"):** a
  Super Administrator approves their own change (`kb_access.self_approves`,
  never while acting as someone else); everyone else needs another person. A
  revision in review is READ ONLY to all but a reviewer (Edit Before
  Approving) and its author after Take It Back - the editor never lets
  someone type into a page whose saves would be refused. Every editor saves
  through `kb/useAutosave.js`: a refused save says so and keeps the words.
  A signature carries the version that was read.
- **Lighter lessons (Neil, 01/01/2027: "very text heavy and not very good
  with icons and graphics"):** the figure kinds `icons` (a row of marks with
  a few words) and `asks` (text to copy, with Copy), an `icon` on `steps`
  and a good / bad tone on `compare`. Icon names are one list kept twice,
  `kb_blocks.ICON_NAMES` and `kb/components/figIcons.js`. In a course, Try
  It Now, Key Points, Common Mistakes and At Greens carry their own icon
  (`SECTION_ICONS` in `Blocks.jsx`). AI Fundamentals is held to its length
  by `test_ai_fundamentals_is_light`. Motion is the block at the foot of
  `kb.css`: once, short, on the `--dur-*` / `--ease-*` tokens, and off when
  the device asks for less motion.
