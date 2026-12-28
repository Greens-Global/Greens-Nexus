---
paths:
  - "backend/routers/documents.py"
  - "backend/routers/doc_*.py"
  - "frontend/src/sheets/**"
  - "frontend/src/docLive/**"
  - "frontend/src/components/Document*.jsx"
  - "frontend/src/components/docRibbon/**"
  - "frontend/src/components/docComments/**"
  - "frontend/src/components/PapersLink.jsx"
  - "frontend/src/components/RecordForms.jsx"
  - "frontend/src/views/Documents.jsx"
  - "frontend/src/lib/doc*.js"
  - "frontend/src/lib/papersAbout.js"
  - "frontend/src/lib/untitled.js"
  - "backend/routers/esign.py"
  - "backend/construction_changes.py"
  - "backend/timesheet_filing.py"
  - "frontend/src/notes/collabTransport.js"
---

# Documents, Sheets and where papers are filed

- **Filing follows the record (Neil, 12/05/2026, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** A sealed Nexus Sign
  copy is filed by what it is ABOUT - ONE rule, `esign._signed_folder`: a
  folder frozen at send, then the special kinds as before (a Time Sheet's
  own folder; life events, HR letters and reviews file themselves), then a
  signed CHANGE ORDER to its job's folder (`construction_changes.signed_folder`
  = `<job folder>/Change Orders`, the job folder by
  `construction_worker.media_folder`, so a pinned property folder leads), then
  an envelope about an employee WHO SIGNED IT to that person's folder
  (`_subject_signer`), then the sender's, then the default. A folder that
  cannot be worked out falls to the next step - a paper is never filed
  nowhere and never held. The envelope panel says what it is about and opens
  it (`about` on `GET /esign/requests/{id}`, `esign._about`, by
  `record_kinds.resolve`); a signed change order opens its signed copy in
  Nexus Sign. The Documents library rows carry `aboutRefs` (record refs,
  `documents._stamp_about`: a change order's job, a document's or
  envelope's person; an HR packet row its `employeeId`; a form entry its own
  links) - each there only for someone who could open that record - and
  `lib/papersAbout.js openPapers(ref)` opens the library on the papers of one
  record ("Papers about <name>", Show All Documents); the way in is
  `components/PapersLink.jsx` (a job's Overview, a person's Documents tab, an
  asset's Forms), drawn only for someone with Documents. Form entries show ON
  the record they are linked to (`components/RecordForms.jsx` over
  `GET /forms/entries?ticket=|asset=|project=`, the ONE form reach rule;
  title, who, when and state - never the answers; nothing drawn when there
  are none; never on an Ask HR ticket). Never a second filing rule, a second
  "about" store or a per-record documents list.
- **Documents (Neil, 10/31/2026, plan https://claude.ai/artifact/VZxM4iUKKnmPfxsNvxxPdJ,
  `routers/documents.py`, `components/DocumentsBrowser.jsx`,
  `lib/documentLibrary.js`).** Four tabs: Documents (one library, `documents-browse`;
  the old Dashboard, My Documents and HR Records tabs and their subs land here),
  Templates, Nexus Sign (its own tab, unchanged - Neil's call) and PDF Tools.
  `GET /documents/library` is every document and envelope the caller may see, one
  row each, no content, and never a second access rule: documents as
  `list_documents` filters them, an envelope for its parties and sender and for HR
  readers as `/esign/requests` lists it, its people only for those who could
  already see them. HR packet rows stay behind `/hr/packet-documents`. A row
  opens beside the list (`DocumentSidePanel.jsx`). Status words live in
  `rowStatus`; the screen says Signed while Nexus Sign and the sealed PDF keep
  Fully Executed. Templates have ONE status (`_template_state`: draft, published,
  changes, archived) and ONE Publish: publishing a draft is the only step that
  makes it usable, a document is made from the published wording
  (`_released`) exactly as an HR packet prints it, and a template live since
  before this is released as it stands on first use or first edit.
  **Nothing asks for a name before it exists** (Neil, 11/11/2026): New
  Document and New Template open a blank draft in the builder at once; the
  name (and a template's category) is asked on Close in
  `docRibbon/NameOnClose.jsx`, filled in with the first line or
  "Document - MM/DD/YYYY" (`lib/untitled.js`), and a blank, unnamed draft
  that is the caller's own (`mine` on the GET) is not kept. Every way in
  (a document, a sheet, a template, a file, Word, starters, Letterheads) is a
  row of the toolbar's ONE "+ New" (Neil, 11/13/2026; the split button is
  retired).
  **On a phone** (Neil, 11/13/2026: "absolutely sucks on mobile") the
  builder is one header row - Close, the name and save state, Send and the
  Document Menu (`docRibbon/PhoneBar.jsx` `PhoneMenuSheet`: the SAME
  `docMenus` the computer's menu bar draws, never a phone copy of a command)
  - the page, and `DocPhoneBar` on the keyboard (the Notes phone bar's look:
  undo, bold, lists, alignment, a picture; Aa for styles, link, table, page
  break and All Formatting). The ribbon waits until All Formatting or a
  command that needs one of its boxes (`openOnRibbon`) opens it, then slides
  sideways (`RibbonBar scroll`) with Done. The Files tab bar and the status
  bar step aside while a document is open.

- **Sheets and live editing (Neil, 11/05/2026, `routers/documents.py`
  "Working together", `frontend/src/sheets/`, `frontend/src/docLive/`).** A
  spreadsheet is a Document of kind `sheet` (content = the workbook snapshot,
  `type: 'nexus-sheet'`) - folders, tags, the library, archive and versions
  are a document's; no templates, merge fields or Word export (it downloads
  as .xlsx / .csv in the browser). **A sheet prints, downloads as a PDF and
  goes to Nexus Sign** (Neil, 12/01/2026: "Sheets can be exported to pdf and
  signed", reversing the 11/05 "no PDF export or signing"): the PDF is made
  IN THE BROWSER, where the formula engine lives (`sheets/pdf.js`, pdf-lib,
  no server route) - letter paper, the used columns fitted to the page
  width, hidden and filtered rows left out, frozen rows repeated on every
  page, the sheet's name, tab, date and "Page 2 of 5" on each; charts are
  not drawn and the screen says so. File > Download as PDF uses the person's
  last setup (This Tab / Every Tab, Landscape / Portrait, gridlines - the
  Print panel, kept in this browser; the panel shows the first page as it
  will go out, drawn by `notes/board/pdfPage`, and its choices are
  `data-nx-noguard` - never unsaved work); File > Send For Signature and the
  library panel's Send For Signature (`docLive/sheetOut.js`, the saved copy,
  every tab) hand the PDF to the Send wizard through PDF Tools' own note
  (`ESIGN_PREFILL_PENDING`) with NO `sourceDocumentId`: the envelope is a
  snapshot and the sheet stays an editable draft - never mark a sheet final
  because a copy of it was sent. The engine is ours
  (`sheets/`, own formula engine, no new dependency); rows and columns have
  stable ids and formulas are stored by those ids, so concurrent inserts and
  deletes keep every formula pointing at the right cell. The owner (or an
  administrator) shares with Nexus People, Can Edit / Can View
  (`documents.shared_with`); a share opens the document wherever it sits; an
  editor changes title and content only. Editors type together live over the
  SAME encrypted Realtime transport Notes uses (`notes/collabTransport.js`,
  key from `GET /documents/{id}/collab`, editors only, rotated when an editor
  leaves) through ONE hook, `docLive/useLiveSession.js`; every live save
  carries `ydoc` + `yepoch` + `rev` (409 merges and resends; a save outside
  the session drops the state). Every editable draft document opens live in
  the Document Builder (`LiveDocumentGate`; `docLive/docModel.js`: pages,
  header and footer as Yjs fragments); remote typing is never saved, scanned
  for {{tokens}} or tracked as a change by the receiver. A viewer, a final
  document, a template or a failed session gets the builder as it was;
  `VITE_DOCS_LIVE=off` + a redeploy turns live Docs off. Never add a second
  live channel, a second sheet engine or a sheet store outside `documents`.

- **Sheets on a phone (Neil, 12/01/2026, `sheets/PhoneBar.jsx`,
  `docLive/SheetWorkspace.jsx`):** the same shape as the Document Builder's
  phone editor - ONE header row (Back, the name, the save state, Share and
  the Sheet Menu), the grid, and `SheetPhoneBar` on the keyboard (the Notes
  phone bar's look: undo, redo, bold, currency, percent, fill, sum, a row
  below; Aa opens italic, underline, alignment, wrap, decimals, a column and
  Format Cells). The computer's toolbar is not drawn. The menus are DATA
  (`menus` in `SheetEditor.jsx`): the computer's menu bar and the phone's
  Menu sheet (`PhoneMenuSheet` over `sheets/phoneMenus.js`) draw that ONE list - a new
  command goes in the list, never in a phone copy; the phone leaves out only
  the keyboard hints and Help. Variables and Version History sit in the
  menu's Sheet row; Full Screen is a computer's. Every bar button runs the
  editor's own command (`run`), so the bar owns no behavior. A second tap on
  the selected cell opens it for typing (a phone has no double-click). The
  bar steps aside under any dialog, the Files tab bar and the "Files" trail
  line while a sheet is open. A viewer gets the grid and no bar.
