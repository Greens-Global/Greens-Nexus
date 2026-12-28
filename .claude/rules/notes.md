---
paths:
  - "frontend/src/notes/**"
  - "backend/routers/notes*.py"
  - "backend/routers/meeting*.py"
  - "backend/meeting_highlights.py"
  - "backend/note_media.py"
  - "frontend/src/lib/voice.js"
  - "frontend/functions/ml/**"
---

# Notes and Meeting Notes

- **Notes (Neil, Oct 29-31 2026, `routers/notes.py`, `frontend/src/notes/`).**
  Dashboard > Notes (the page), Quick Note (the slide-over from Quick Actions'
  New Note, or `quickNoteKeys()` - Ctrl+Alt+N / Ctrl+Cmd+N) and the
  dashboard's Notes widget read and write the same rows (`nexus_notes`,
  `nexus_note_versions`, `nexus_note_presence` - each needs RLS on dev and prod). A
  note is private to its owner and the Nexus People it is shared with
  (404, never 403, to anyone else); a mention notifies nobody. Saves carry
  the rev they were read with (409 = Keep Mine / Use Theirs); editors
  co-type live over an ENCRYPTED Realtime channel (the module docstring has
  the rules). Voice notes, videos and dictation (`lib/voice.js`,
  `notes/noteMedia.jsx`) work on the web and the phone alike: on the web
  they sit, named, on the toolbar's SECOND line (Pranshu, 11/29/2026: the
  formatting is one line above them, its less-used tools under More
  Formatting when the pane is narrower than the whole line) - never scrolled
  out of sight - and in the "/" menu; on a phone they ride
  the bar above the keyboard. Dictation is the browser's own speech
  recognition (no AI, no key); a browser without it shows no microphone.
  Make a Task works on the page and in Quick Note. A new editor feature goes
  in BOTH the web toolbar and the phone bar (`NoteEditor.jsx`).
  The page starts things from ONE "+ New" (Neil, 11/12/2026,
  `notes/NewMenu.jsx`: Note, Board, Note From a Template..., Import a
  File...) - never a second create button in the bar. Today's day in the
  list carries a gentle green wash and keeps its place in the current month
  even before anything is written in it; every other day is plain.

- **Meeting Notes (Neil, 11/12/2026, `routers/meetings.py`,
  `frontend/src/notes/meetings/`, `docs/Meeting-Notes.md`).** A Teams
  meeting's notes are a Notes note (source kind `meeting`, one
  `nexus_meeting_notes` row per person per occurrence, RLS on dev and prod)
  made from the person's own calendar. Teams transcribes; Nexus LINKS, never
  copies: the transcript is read through Graph when opened (15 minutes in
  memory), the recording is reached through the meeting chat - never write
  either to the database or storage. The join link and transcript are only
  for the invite's people, whoever the note is shared with; externals and
  Act As are refused. A line written during the meeting carries `data-at`
  (Unix seconds, `meetings/meetingClock.js`, in every Notes schema) - keep
  it in the sanitizer. Graph lookups reuse `routers/meeting_files.py`. A
  summary is AI, behind the switch.
  Phase 2: highlights (action items / decisions / questions) are RULES in
  `meeting_highlights.py`, computed per read, never stored; Last Time reads
  the series' previous note (`series_id`) and its open tasks through
  record_links' task walls; the Transcript Ready bell is OPT-IN per person
  (`meeting_notes.alerts:<email>`) and its pass (`meeting_ready_loop`) asks
  Teams for the transcript LIST only, never the words, and bells once.
  WHO HAS IT: the `meeting_notes.access` nexus_settings row (per database)
  - `"everyone": true` on dev and prod since 11/12/2026 (Neil: "Open it to
  everyone now"), after a testers-only start; `meetings.may_use` reads it,
  never a code default. Set `"everyone": false` to go back to the listed
  `emails` only.
  Phase 3 (Neil, 11/12/2026): meetings outside Teams are transcribed ON THE
  DEVICE - Whisper in a Web Worker (`notes/meetings/capture/`), the
  browser's own speech service only as the fallback. This is NOT the
  Anthropic key and spends nothing (Neil chose it); never move it to a
  server or a paid API. The text lives in `nexus_meeting_transcripts` (RLS
  on dev and prod) - words only, NEVER the audio; every session needs the
  consent box (refused without it, who and when kept). The runtime and model
  come only through `functions/ml/[[path]].js` (pinned versions, runtime
  SHA-256 checked, listed files only) - never a CDN in the page, never a
  `blob:` script (`env.useWasmCache = false`). The consent question sets
  `backToClose={false}`: over the phone's note sheet, taking its Back entry
  off closed the note.
