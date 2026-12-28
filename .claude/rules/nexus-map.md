---
paths:
  - "frontend/scripts/nexus-map/**"
  - "frontend/src/nexusMap/**"
  - "backend/nexus_map*"
  - "backend/routers/nexus_map.py"
  - ".github/workflows/nexus-map-note.yml"
  - "frontend/src/lib/changelogPlaces.js"
  - "frontend/vite.config.js"
---

# The Nexus Map

- **The Nexus Map (Neil, 12/09/2026, plan
  https://claude.ai/artifact/UzreP78WktssPAv7TMBEv3; `frontend/scripts/nexus-map/`,
  `frontend/src/nexusMap/`).** What's New > Map is a picture of THIS copy of
  Nexus that draws itself: every build reads the code (`read.mjs`: the screens
  `App.jsx` routes to, who imports what, the addresses in `api.js`, the
  server's routes, tables and Automations jobs - rules, NO AI) and writes
  `/nexus-map.json` (`plugin.mjs`, in `vite.config.js`), so dev redraws on
  every merge, production on every release and a pull request's preview shows
  its own. The screen joins that file with the left menu (`Sidebar` NAV - the
  map's names and headings are the menu's), What's New's place list
  (`lib/changelogPlaces.js`) and the updates the page already holds (Changed
  Lately) - never a second sitemap, never a hand-kept drawing, never a stored
  coordinate (`layout.js` works every place out from the width). The file is
  PUBLIC (it ships with the site): module keys, counts, plain names of outside
  systems and Automations job labels only - never a table name, a server
  address or a server file name (`reader.test.js` fails one). Kept by hand,
  and only these: one plain sentence per module (`nexusMap/about.js` - a new
  left-menu module with none fails the test, so it gets its sentence in the
  PR that adds it) and the reader's small tables (`config.mjs`: which folder
  or server file family is whose, which view folds into which module, the
  outside systems and where the code reaches them, `JOB_HOMES`). A reader that
  throws never fails a build (the tab says the map is not here). Not for an
  outside guest (it names every module). Open <Module> shows only for someone
  the left menu would let in. The 11/17 look: a circle, a name and one quiet
  line; hairlines under headings; a dimmed node is dimmed by COLOR, never
  opacity (it must still hide the lines behind it).
  Three more, each Neil's call (12/09/2026: "Add open pull requests to the
  map / Server side detail for IT / And a map note posted on each pull").
  **Being Built** is a third view beside Connections and Changed Lately: the
  modules with a pull request open on GitHub, in the live accent (work in
  progress), each row a link to the pull request. `GET /nexus-map/pulls`
  (`backend/nexus_map.py`) reads GitHub with the token What's New already
  uses (`changelog_prs`) - never a second token or setting - one list call
  every two minutes per worker and a pull request's files once per head
  commit; no token = `enabled: false` and the view is simply not offered,
  never an error. For everyone inside the company (titles, author names, the
  link), never an outside guest, never an email address. **Under the Hood**
  is the IT team's section on a picked module or outside system: its server
  files and their routes, tables, jobs, screen folders and the evidence
  behind each line. It is the reader's PRIVATE output
  (`scripts/nexus-map/detail.mjs`), written into the server's own package
  by both API deploy workflows (`backend/nexus_map_detail.json`, gitignored,
  `continue-on-error` - a reader that throws never fails a deploy) and
  handed out by `GET /nexus-map/detail` only to an Administrator and above
  or a Build Mode grant holder (`nexus_map.may_see_detail`). The public file
  still never carries any of it, and it is never committed. A server shipped
  without the file shows no section. **The map note** is ONE comment on each
  pull request into `dev` or `main` (`.github/workflows/nexus-map-note.yml`,
  `scripts/nexus-map/note.mjs`): the modules the pull request touches and
  what would change on the map (a module, a connection, an outside system,
  routes, kinds of records, jobs), rewritten in place on every push and found
  by its `<!-- nexus-map-note -->` mark. It is a note, never a required
  check, and its token is given only to the posting step. Which module a
  FILE belongs to is ONE rule in two languages - `scripts/nexus-map/homes.mjs`
  `homeOf` and `nexus_map.home_of` - and both run
  `backend/nexus_map_home_cases.json`: change the rule, add the case, change
  both. The reader's tables stay in `config.mjs`; the server never keeps a
  copy of them (it reads the `homes` table out of the detail file).
  **Round 2 (Neil, 12/09/2026: "Build it", plan
  https://claude.ai/artifact/8VAedKnexrTivHk6dUpdcZ, PR #1411) - for people
  who are not engineers.** It supersedes the three views above: Changed
  Lately and Being Built are ONE view, **Changes** (`show=changes`; the old
  words still land on it) - being built (open pull requests, the live
  accent), testing (merged to `dev`, not on `main`: `testing` on `GET
  /nexus-map/pulls`, from GitHub's compare in the same two-minute read, a
  merged pull request's files asked once; without it, the updates still on
  the dev site) and live (updates in production, by `stageOf`), with one
  strip of the three counts. Testing is a dashed ring in the brand color and
  live a filled one - orange stays "being built" only, and copy never names
  the brand color. The top sentence is words (modules, pages, one server and
  one database, the outside systems most used); routes, records, lines and
  tests live in Behind It and How to Read This Map's foot. A tie keeps its
  DIRECTION: the reader writes `ab` / `ba` on each link (`HOW_ORDER`: what a
  gets from b), the panel says **Gets From** / **Gives To** in the words of
  what the giving module keeps (`about.js KEEPS`, one phrase per module,
  enforced by `reader.test.js` like `ABOUT`), and a picked module draws its
  six strongest flows each way with arrowheads (`LINES_EACH_WAY`). At rest
  one sentence says what most of Nexus leans on (`leansOn`, flows weighed);
  what is DRAWN at rest is the 12/16/2026 rule below (it replaces "nothing
  is drawn at rest"). An update made from a change is
  stamped when What's New publishes it (`nexus_map.stamp` in
  `generate_changelog_from_commits`): `mapModules` (its files through
  `home_of`, no extra GitHub call) and `mapChanges` (the map note's own
  lines, read back from the hidden `<!-- nexus-map-data {...} -->` line
  `note.mjs` ends the comment with - keep the two in step);
  `backfill_updates` stamps 10 older ones (last 90 days) a run, and a map
  that cannot be read never stops a publish. Every update has **See on the
  Map** (`?tab=map&update=<id>`: its modules lit, at most four that lean on
  each outlined) and "On the Map: ..." lines; the panel lists **How the Map
  Changed**. **Follow <Module>** saves `map:<key>` among What's New's
  follows (`changelog_reach._matches` matches it against `mapModules`).
  Every term is explained where it appears (`Term.jsx` over `about.js
  GLOSSARY`, placed on the page so a panel cannot cut it off); the map has a
  List view (`MapList.jsx`, `as=list`; a phone opens on it); a module's tabs
  open from its Pages; and **Take the Tour** is a LOCAL tour
  (`nexusMap/tour.js`, offered once a browser) run by What's New's
  `TourHost`, which takes a whole tour in the event and records nothing for
  one marked `local`.
  **The wheel (Neil, 12/16/2026: "still gimmicky and not graphically sexy.
  Let's get it really good and clear"; he approved the pictures).** On a
  computer (760px of map and up) the map is a WHEEL (`layout.js layoutWheel`,
  `wheelCurve`): the left menu's groups down two arcs with names on the
  outside, Under Every Module as a short list in the middle, the outside
  systems in rows beneath - still worked out from the width alone. A tie is
  a curve INSIDE the wheel, so no line runs through a name. At rest every
  module tie is drawn FAINT with no arrowhead (`.nxmap-line.is-rest`); a pick
  or hover draws that module's flows strong, with arrowheads, as before. The
  map has the whole width: the side panel is there only for a picked module
  or when How to Read This Map (the legend line under the map) is pressed,
  and on a computer that panel is the guide alone. What is changing (Being
  Built Now, Testing on the Dev Site, How the Map Changed, Changed Lately)
  is listed UNDER the map in Changes (`MapPanel.jsx ChangeLists`), never in
  Connections. The tools are the first line under the tabs, ending in the
  module's buttons. A phone keeps its columns, List view and sheet.
