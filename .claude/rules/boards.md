---
paths:
  - "frontend/src/notes/board/**"
  - "frontend/src/lib/markup.js"
  - "backend/routers/notes*.py"
  - "frontend/scripts/copy-excalidraw-assets.mjs"
  - "frontend/scripts/check-engine-imports.mjs"
  - "frontend/vitest.setup.js"
  - "frontend/scripts/check-bundle-size.mjs"
  - "frontend/src/kb/components/drawings.jsx"
  - "frontend/src/notes/collabTransport.js"
---

# Boards

- **Boards are notes** (Neil, 11/02/2026): a whiteboard is a `nexus_notes`
  row with `kind='board'`, its drawing JSON in `scene` (2 MB cap, type
  `nexus-board`, never through the HTML sanitizer), a PNG `thumb_url`, and an
  optional `source` (the task / ticket / walkthrough / file it marks up).
  Images are files in the private `task-files` bucket under
  `notes/boards/<noteId>/`, never data URLs in the scene. The engine is the
  self-hosted Excalidraw package in `frontend/src/notes/board/Board.jsx`,
  reached only through `notes/board/engine`'s `import()` and split by the
  build into its own lazy chunk - NO manual chunk for it (11/02/2026: a
  manual chunk dragged its shared dependencies in and put 3 MB on first
  paint; `scripts/check-bundle-size.mjs` now fails when the engine is in
  the entry's static graph or first paint passes 3,000 KB); its fonts are copied by
  `scripts/copy-excalidraw-assets.mjs` on build, English only, nothing from a
  CDN (the CSP is self only). Clean look by default, Sketch per board
  (`scene.js` `applyLook`). Live drawing rides the Notes encrypted transport
  (`notes/collabTransport.js`; elements in `Y.Map('elements')`, our
  `boardSync.reconcile` = newest version wins); viewers follow saves because
  `GET /collab` is editors only. "Mark Up" on any image or PDF goes through
  `lib/markup.js` (`openMarkup` -> a new board with the picture placed and
  `source` set; "Attach to <source>" posts a PNG back through the existing
  task / ticket attachment calls). A board in a note is the `boardEmbed`
  node (anchor with `data-type="boardEmbed"`, allowed by `_NoteSanitizer`).
  Never add a second drawing engine, a second markup path, or a Whiteboards
  module - boards live in Notes. jsdom cannot load the engine: tests get the
  global mock in `frontend/vitest.setup.js`. Users never see the word
  Excalidraw. **The engine is behind `notes/board/engine`** (Neil,
  11/02/2026: it must stay replaceable): `engine/index.js` is the contract
  and `loadEngine()`, `engine/excalidraw.jsx` the ONE file that imports the
  package - `scripts/check-engine-imports.mjs` (in `npm run lint`) fails any
  other; Board, the exports and the live session know only the Engine
  object. When the chunk does not load the board shows its last picture
  read-only with Retry (`engine/fallback.jsx`, never blank, never a throw to
  the boundary); every save goes to an IndexedDB draft first
  (`board/draft.js`, offered back on open with Restore / Discard, cleared
  when the save lands); `scene.js compact` runs before a save and a scene
  still over 2 MB is refused with a notice, never sent as a 413.
  **The markup bar** (Neil, 11/06/2026, `board/MarkupBar.jsx`,
  `board/markupTools.js`): an editor's short tool set (Select, Move Around,
  Pen, Highlighter, Arrow, Box, Text, Comment, Eraser, six inks, three
  widths) reaching the engine only through the adapter's `markup` member. A
  Comment is a numbered pin made of ordinary board elements
  (`customData.nexusComment`), so it saves, syncs and exports like any
  shape. ONE tool bar, the best of both: the engine's own tool strip is
  hidden everywhere and its other tools (ellipse, diamond, line, image,
  laser pointer) are under More Tools (Section - the engine's frame - is on
  the bar itself since 11/12/2026); a computer keeps the engine's
  hints and properties panel, a phone opens that panel above the dock from
  Style. Never bring back a second tool strip.
  **Running a meeting on a board** (Neil, 11/10/2026: "copy from the best of
  the best"; "comment - yes, votes - named, measure - yes"): every piece is
  ordinary board elements or the board's own live document - no new table, no
  second channel. Sticky Note is a tool (`board/stickies.js`: paper + words +
  author line, `customData.nexusSticky`; Tab writes the next one beside it;
  Sort by color / author / word into labeled columns; Make Tasks sends the
  selected stickies through `AddSeveralModal` - the import engine, never a
  loop - and links each sticky to its task). The meeting kit
  (`board/meet.js`, Run the Meeting) lives in the board's Yjs map `meet`: a
  shared timer (the starter's clock), NAMED dot votes (one map row per voter;
  each person sees only their own dots until Show Results stamps
  `customData.nexusVotes` and a "2 Votes - Ana, Bo" line), Private Writing
  (new stickies stay in the author's own tray, this browser only, until the
  host reveals them) and Bring Everyone Here (awareness `summon`; people
  follow the presenter's `view` through the adapter's `follow` member).
  Comment pins are THREADS (`board/threads.js`, `customData.nexusThread`:
  replies, Resolve / Reopen); an @mention of someone who can open the board
  sends a bell through `POST /notes/{id}/board-mentions` (one rollup per pin,
  link `notes:<id>~<pin>`) - the ONE exception to Notes' "a mention notifies
  nobody", board comments only. Measure (`board/measure.js`, More Tools):
  Set Scale over a known length, then Measure Length / Measure Area label in
  feet and inches from the nearest scale; the numbers live on the elements
  and refresh when one is moved. Ink to Shape (`board/inkShape.js`, a switch
  in the pen's tray) turns a pen stroke that reads as a line, box, circle,
  diamond or triangle into the clean shape. The Storage Site Kit (Diagram >
  Pictures) places the KB drawings (`kb/components/drawings.jsx`) as board
  images stored like any picture (`kit-<name>`). Six more templates: Retro,
  Kickoff, SWOT, Fishbone, Site Walk, Weekly Huddle.
  **Six lifts from Claude Whiteboards** (Neil, 11/12/2026: "Do all 1-6
  together"; plan https://claude.ai/artifact/VSwYrjHekNh4fhf4vUWd2k). All
  ordinary board elements and rules - no AI, no new table. SECTIONS
  (`board/sections.js`): a section is the engine's frame and the ONE way a
  board groups things - Section is on the main bar ("Section can join the
  main bar"); Sort puts each group of stickies in a named section they
  BELONG to (`frameId`; `customData.nexusSortFrame`), never under loose
  headings, and never touches a section someone drew; a new sticky lands
  fully inside the section under it (`placeInSection`). THINGS RIDE ALONG
  (`board/rideAlong.js`): a comment pin belongs to the item it was put on
  (`customData.nexusOn = { id, dx, dy }`) and moves with it, as does a
  vote's result line; `Board.jsx`'s `commit` and its `local` change hook
  both run `rideAlong`, so a new way of moving things gets it for free -
  whoever moves an item moves its riders, everyone else receives both.
  WRAP UP (`board/wrapUp.js`): the board as a Note by RULES - sections as
  headings, stickies with their authors and votes, open comment threads as
  Open Questions, tasks made as record links, the board embedded on top -
  shared with the same people as the board ("can be shared with the same
  people as the board", `wrapUpPeople`), a Record Card on the board
  (`customData.nexusWrapUp`) opening it, and pressed again it updates that
  Note. A vote still under way is private and never in it. ARRANGE
  (`board/arrange.js`): Tidy Up for any selection or a whole section, Align
  and Space Evenly - the same elements MOVED, never made again; boxes joined
  by arrows stay with Diagram > Tidy Up. TALK TO THE BOARD: `useDictation`
  (lib/voice.js) - each sentence a sticky, no button where the browser has
  no dictation. Every template opens with a title and what it is for
  (Blank and Grid stay empty); a plain process longer than
  `graph.CHAIN_WRAP` (6) boxes wraps to the next line. A sticky's words are
  found among DELETED elements too (`withStickyText`): the engine's repair
  deletes an empty text, and before 11/12/2026 that lost what was typed on
  a new sticky - the engine stand-in in the unit tests repairs nothing, so
  check sticky changes in a real browser.
  Import (the markup bar's Import button, `board/boardImport.js`): a picture
  or every page of a PDF (`pdfPage.renderPdfPages`, 40 at most) goes in
  BEHIND the drawing and LOCKED, stacked top to bottom, and the Pen comes up;
  a PDF pasted or dropped on the board comes the same way, a picture pasted
  stays the engine's own paste. Widths: Fine / Medium / Bold plus a 1-24
  custom slider (a number in the same `size` pref). Snap and Align (the
  engine's object snapping, Alt+S, Ctrl held skips it) is on by default, a
  per-person pref set through the adapter's `setStyle`.
