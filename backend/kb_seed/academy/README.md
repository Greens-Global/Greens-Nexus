# Storage Academy content

Courses are authored here as Markdown + JSON and imported as DRAFTS, except a
course whose `course.json` says `"publish": true`, which goes live the first
time a release brings it.
`python -m pytest test_kb_academy_content.py` (in `backend/`) must pass.

Nineteen courses: the six new-hire courses the plan lists in order, then the manager
courses `07-property-and-vendor-management`, `08-fundamentals-of-accounting`,
`09-intacct-fundamentals` and `10-leading-with-nexus`, then `11` to `18`, the
short courses the onboarding paths name (`hr_onboarding_training.PATHS`; about
30 minutes each, one page to keep at the end), and `19-ai-fundamentals`, which teaches
Claude and is checked against Claude every year (`docs/AI-Course-Updates.md`). None after the sixth is on the
plan; `plan.json` may list any subsequence of `kb_academy.ORDER`. A course.json may carry
`teaches` (the Nexus modules it teaches, for Keeps Up and the Help panel) and
`departments` (the department it shelves under; the Academy's by default); a
lesson's front matter may carry `teaches:` too. A new course goes in
`kb_academy.ORDER`, `MIN_READING` and `EST_MINUTES` too. After an environment's
first import, a change here reaches it through `kb_academy_seed.apply_content_once`
(it runs whenever the package digest changes): new pages and courses are
created as drafts, and courses nobody has saved since the first run take the
package's lessons whole; a course somebody saved only takes figures into its
unedited lessons. Edits made in Nexus are never overwritten.

A PUBLISHED course that is still the package's own GOES LIVE with the release
(Neil, 12/24/2026: "as nexus updates these courses should update so they stay
current"; `kb_academy_seed._publish_from_package`): a new version, its owner
belled, learners keeping the lessons they finished. A course a person edited in
Nexus keeps its draft for its author, as before, and nothing is published over
a lesson whose page is not published. Before a rewrite ships, rehearse it
against a copy of production's row (SELECT only): a course production holds in
an older package wording is listed in `kb_seed/academy_known_courses.json`, the
way Nexus Fundamentals was on 12/24/2026.

`"publish": true` (Neil, 12/24/2026: "Publish the courses don't leave them as
drafts"; `_publish_new`) also fills and publishes the empty draft the onboarding
paths made under the same title. Once only, and never over a course a person
wrote in, published or archived. Use it only when Neil asked for that course to
go live with the release.

## Add or edit a lesson
1. Put `courses/<NN>-<slug>/lessons/<NN>-<name>.md` in place. Front matter:
   `title:` (Title Case) and `summary:`. The body starts at `##` (never `#`).
2. List it in that course's `course.json` `lessons` as `{"file": "<NN>-<name>.md"}`.
   A course may run in PARTS (12/24/2026): `part: Start Here` in a lesson's front
   matter (or `"part"` on a page or checkpoint entry in `course.json`) names the
   part it sits in. The outline and the lesson list show the name once, over the
   part's first lesson; give every lesson of a course a part, or none.
3. Supported Markdown: `##`/`###`, bold, italic, bullets, `1.` lists, `- [ ]`
   checklists, tables, `---`, and callouts on their own lines:
   `> [!TIP|NOTE|WARNING|SAFETY]` then `> text` lines.

## Add a figure (11/07/2026)
A diagram drawn from data, never an image (but for `shot`, below). A fenced block in a lesson or page:

    ```figure
    {"kind": "steps", "title": "How It Goes", "items": [{"label": "First", "note": "what happens"}, {"label": "Then"}]}
    ```

Kinds and their keys (`kb_blocks.FIGURE_KINDS`, drawn by
`frontend/src/kb/components/Figure.jsx`): `steps` (items: label, note),
`timeline` (items: at, label, note, tone), `compare` (columns: name, note,
facts), `sizes` (unit, items: name, w, h, note - floors to scale, one row each with the name and note beside it, so a note may say what fits), `bars`
(unit, max, items: label, value, low, text, tone), `stats` (items: value,
label, note), `layout` (cols, rows, regions: label, note, x, y, w, h, tone),
`cycle` (items: label, note), `drawing` (draw, label, note - one line drawing, large; or draw + `callouts`: [{label, note}] to NUMBER its parts and name each in a key - the order and how many are the drawing's own, `DRAWING_MARKS` in `frontend/src/kb/components/drawings.jsx`), `drawings` (items: draw, label, note - a gallery), `icons` (items: icon, label, note, tone - things side by side with an icon each; use it where a table or a bullet list would only be scanned), `asks` (items: icon, label, note - words to use as they are, each with a Copy button) and `screen` (a REALISTIC Nexus screen drawn from data, never a real screenshot: `device` computer | phone, `module`, `sub` (the back line), `tabs` + `tab`, `actions` (header buttons), `badge` (the bell count), `parts` in order - each `{kind, ...}` with kind tiles (items: label, value) | card (title, note, rows: label, value, tone; buttons) | clock (state in | out | break, label, value, tabs, buttons) | table (columns, rows of cells) | form (title, fields: label, value, hint, kind text | select | textarea | check; buttons) | list (items: label, note, badge, tone) | banner (tone, text, buttons) | dialog or sheet (title, text, fields, buttons) | bell (text, items, buttons) | toast (text, buttons) | text (text) - a button is a string or `{label, primary}`; any part, row, item or button may carry `n` to show a numbered badge, explained in `callouts` (n, text)). A `draw` names one of `kb_blocks.DRAWING_NAMES` (RVs, boats, spaces, measuring, locks, unit types, the site's parts - fence, gate, buildings, inside a unit, the roll-up door, the hasp, the cylinder core - and the shapes of space from above; drawn by `components/drawings.jsx`). `tone` is ok | live | warn | bad; a `compare` column with tone ok or bad marks its facts with checks or crosses. `icon` names one of `kb_blocks.ICON_NAMES`; it also goes on a `steps` item (on every one of them, in place of the numbers) and on a `compare` column. Every
figure may carry a `title` and a `caption`. Put the figure right under the
heading it illustrates, and only where it says something the prose cannot
say as fast: a sequence, a ladder of days, things to scale, numbers side by
side. The content test checks a figure's words like any other copy.

### A real screenshot (12/30/2026)
Neil, for AI Fundamentals: "real screenshots ... with clear annotations on them
that anyone can follow". `shot` is for ANOTHER company's product; a Nexus
screen stays a `screen`. The picture is a `.webp` in
`frontend/public/course-shots/<course slug>/`, and the numbers are data:

    {"kind": "shot", "title": "...", "src": "/course-shots/<slug>/menu.webp", "alt": "...", "w": 352, "h": 440,
     "callouts": [{"x": 10, "y": 60, "w": 332, "h": 40, "text": "New starts a conversation."}]}

`w` and `h` are the picture's pixels and a callout is a box in those pixels,
numbered in order, so a moved button changes numbers and not artwork. The
number stands left of its box; `"at"` (top, right, bottom, in) moves it off the words. Those
files are PUBLIC: made-up names and work only, never a real person, tenant,
file or conversation. Crop to what the lesson talks about, 5 callouts or so.
`test_every_screenshot_is_there_and_its_marks_stand_on_it` checks file, size and boxes.

## The shape of a lesson (12/16/2026)
Neil: the self-storage and RV courses "still look bad from a layout and
content perspective". Every lesson in those two courses now reads one way,
and a new lesson follows it:

- `summary:` is ONE sentence, 25 words at most (it stands under the title).
- The body opens with one short paragraph and NO heading: what the lesson is
  and why it matters on the job. Never a scenario heading ("The Moment").
- 3 to 5 teaching sections with plain headings that name their subject, then
  one closing `## Key Points` (4 to 6 bullets). Six `##` at most. No
  separate "At Greens", "Common Mistakes" or "Sources" sections: a mistake is
  a sentence or one WARNING callout where it belongs, a Greens fact and a
  cited law are inline.
- At least one figure, where a picture teaches faster. Never the same facts
  as a figure AND a table. Not `stats`, `cycle`, `layout` or `screen` in
  these two courses.
- A table only when the reader looks things up in it: 3 or more rows of the
  same kind, 4 columns at most, short cells. The first column is shown bold.
- One cross-reference to another lesson at most, as a plain sentence. Two
  callouts at most.

The reader draws a lesson in one column: words, tables and figures share
both edges. A figure has no box; a callout is an icon and words between two
hairlines.

## Courses name what is on the screen (12/24/2026)
Neil: the courses must be connected to Documentation and to Nexus, and stay
current as Nexus changes. A lesson or page writes a screen name (a button, a
tab, a menu, a module) in **bold Title Case**, exactly as the app shows it.
`python -m pytest test_kb_academy_names.py` (`kb_academy_names.py`) looks for
every such name in the frontend's own source and fails on one the app no
longer has - so a pull request that renames a button also updates the lesson
that teaches it. A bold Title Case phrase that is not a screen name (a part of
a storage site, a legal term, a Cubby button) goes in `names_not_in_nexus.txt`,
one a line; a name the app does use never goes there (the test checks).
Emphasis that is not a name is written in sentence case: **yellow bar**.

## The shape of a Nexus Fundamentals lesson (12/24/2026)
Neil: the course "should teach a new employee how to succeed in nexus". Every
lesson carries `part:` (Start Here, Stay on Top of Your Day, Get Paid
Correctly, Get What You Need), a title that says what the reader will be able
to do, and a one-sentence summary. The body opens on why the lesson matters to
the reader - never a story about someone else - keeps its teaching sections,
then `## Common Mistakes` where it has them, `## Try It Now` (a short line and
a `- [ ]` list of things to do in the real Nexus) and `## Key Points`. No
`## At Greens`. Reference that a new person does not act on (the five tiers,
the marks beside a name) lives in Documentation, and the lesson points there.

## Every course has that shape (12/24/2026)
Neil: "all the courses should be great". Every course of more than one lesson
runs in parts (`part:` on each lesson, "part" on each page and checkpoint
entry), and every written lesson but the last ends with `## Try It Now` (a
short line and a `- [ ]` list of things to do at the desk, on the lot or in
Nexus) and `## Key Points`. The last written lesson is the page to keep and
has nothing to try. `docs:` names the Documentation pages a lesson teaches
from wherever one fits. `test_every_course_has_the_fundamentals_shape` holds
the package to it. The job courses (storage, Cubby, customer service,
property, accounting) keep their worked examples under `## At Greens`.

## Add a shared page
`pages/<slug>.md` with front matter `title`, `summary`, `page_type`
(policy|how_to|reference), `tags` (comma separated). A course uses it with
`{"page": "<slug>", "title": "...", "summary": "..."}`. Tag `cubby-filled`
pages may not keep a fill-in placeholder (the bracketed marker `problems()` in kb_academy.py looks for). Anything still missing is a `> [!NOTE]` "Pending:" callout, listed on pages/academy-launch-checklist.md.

## Add a question
`{"type": "single|multi|tf|order|short", "q", "options", "answer": [indexes],
"explanation", "keywords"}`. The explanation is what a person learns from a miss (Neil, 01/01/2027): one to
three plain sentences that say WHY the right answer is right, never only a slogan or "see lesson 3". `tf` options are `["True", "False"]`; `order`
options are in the RIGHT order; `short` needs keywords with no digits (numbers
are `single`). Limits: q 600, option 300, explanation 400 characters, 6
options. No `photo` questions. Checkpoints: 10 questions at most. Quiz bank:
45 or more, `drawCount` 15-40. The Hands-On Check (`delivery: in_person`) has no quiz.

Optional `"lesson"` on a checkpoint or quiz question names the lesson it
tests: the lesson's file name (`"06-punching.md"`), a page lesson's slug, or a
checkpoint's title. The loader gives every lesson a stable id
(`l_<course slug>_<NN>`, NN = its position) and turns `lesson` into the
question's `lessonId`, so a failed quiz's "Reread these" lists that lesson.
A `lesson` that names nothing in the course fails the content test.

## Fewer words (01/01/2027)
Neil, after taking AI Fundamentals: "very text heavy and not very good with icons and graphics to help break it up."
No more than two short paragraphs in a row without something to look at. A list of things is an `icons` figure,
words to copy are `asks`, a sequence is `steps` with icons, do and do not is a `compare` with tones. The words in a
figure are labels, not sentences moved into a box. `test_ai_fundamentals_is_light` holds course 19 to it.

## Copy rules
American English, Title Case titles, no em or en dashes, no ISO dates, say
"Time Sheet". A Greens number lives on the Greens by the Numbers page (`pages/greens-by-the-numbers.md`) with one dated source line; a lesson links there rather than repeating the number with a citation. Words go in `pages/academy-glossary.md`.
