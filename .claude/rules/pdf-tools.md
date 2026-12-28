---
paths:
  - "frontend/public/pdf-editor-app/**"
  - "frontend/src/views/pdfTools/**"
  - "frontend/src/views/PdfEditorModule.jsx"
  - "frontend/src/components/PdfEditor.jsx"
  - "frontend/src/components/PdfTemplateSheet.jsx"
  - "backend/routers/pdf_tools.py"
  - "backend/pdf_templates.py"
  - "frontend/src/lib/pdfToolsHandoff.js"
  - "e2e/tests/pdf-tools*"
  - "backend/test_pdf_templates.py"
---

# PDF Tools and PDF templates

- **PDF Tools (Neil, 11/02/2026, `frontend/public/pdf-editor-app/`,
  `views/PdfEditorModule.jsx`, `views/pdfTools/`, `routers/pdf_tools.py`).** A
  static engine in a same-origin iframe, under Documents > PDF Tools. The shell
  reaches it ONLY through `nexus-bridge.js` (postMessage both ways, origin and
  source checked), which reaches the engine ONLY through `window.__pdfEngine`
  and its `pdf-engine:*` events. Every save and export goes through the engine's
  one save layer and `_verifyOutput`: bytes that do not open are never offered,
  and a redaction really removes the content from every output. A test of
  redaction must inflate every stream and decode hex strings - pdf-lib writes
  text as `<...> Tj`, so a plain search of the file finds nothing and proves
  nothing. Egnyte keeps old versions, so a redacted file never goes back in one
  click: Save Back opens the dialog and its warning. Nothing is uploaded to a
  third party, no CDN (the CSP is self only), no AI path. Each open, save, send,
  redact, protect and export writes one Audit Log row through
  `POST /pdf-tools/events` (name, page count and places only, never the file).
  On a touch screen (Neil, 11/13/2026: "You can't drop") the start is no
  drop box: Choose a File, then tiles for Take a Photo (the camera hands the
  picture to `#fileInput`, so it opens as a PDF the ordinary way), Egnyte and
  Documents (`nexus-bridge.js` mountLanding puts them in that row) - and the
  phone drops the PDF Tools title card. The computer keeps the drop box.
  Unsaved work: `setInlineDirty` for navigate() and `usePopGuard` for Back and
  Forward, which App's popstate listener asks first (`runPopGuard`) - never a
  second popstate listener, because Chrome runs a window's listeners in the
  order they were added, capture or not, and jsdom does not. Engine tests are
  `e2e/tests/pdf-tools.spec.mjs` (their own CI job, real browser, real files).
  The 12/16/2026 review (Neil: "Do it all as one big PR"; review
  https://claude.ai/artifact/9ZfWsn7kwajuBtizfDFDuZ): a form is filled ON THE
  PAGE, one box over each field (`_fill`, `_renderFormFill`), never a list of
  field names - a Save pressed before Done writes the answers first and the
  page tools wait (`_guardStructural`). Edit Text and Whiteout PAINT OVER the
  old words and say so (the tool note, and a question at Save); only Redact
  removes. Every page tool takes ONE undo step and gives it back when it fails
  (`pushDocSnapshot` / `_abandonSnapshot`); a page's own history is reseeded
  whenever its markups move (`_reseedUndo`). One page-range reader
  (`_pageRangeProblem` + `parsePageRange`). A dialog that must refuse an answer
  stays open and says why (`_toolModal`'s `check`). The engine tells the bridge
  what happened (`pdf-engine:opened`, `pdf-engine:asking`) - the bridge never
  guesses from clicks. The six signature styles are fonts in
  `pdf-editor-app/fonts/` with their licenses beside them, never a system font
  alone and never a web font. The engine's look follows the 11/17 rule
  (`pdfTools/pdfToolsLook.test.js` fails capitals as decoration, an orange
  Save, an arrow in a button's name, a native confirm). Each fix has a test in
  section 15 of the engine spec.
  The measuring pass (Neil, 12/16/2026: "Now do the measuring tools pass"):
  a measurement is ONE thing - its line or outline, its label, its arc or
  circle, its leader and its cutouts go on the page together
  (`_addMeasureParts`), move together (`_followStart` / `_followStep`), and
  are one Undo; a new one cannot be grabbed while a measuring tool is armed.
  An area's figure is worked out from what is DRAWN (the outline less its
  cutouts, `_cutoutAreaPx`), never from a number kept at the time, so moving,
  resizing or deleting either one keeps it right. Every change of scale -
  Set Scale, Calibrate, the scale a file carries - goes through
  `_applyScaleChange`, which asks ONCE and counts every sheet it will touch;
  each sheet keeps its own scale and a measurement is judged against its own
  sheet's. A count numbers from 1 per group per sheet and a marker goes
  exactly where it is clicked. A label that is hidden is left out of the
  saved file too. Store Scale in This Page is gone (every scale change
  already keeps the sheet's scale, and it wrote nothing to the file). Each fix has a test in section 16 of the engine spec.

- **PDF templates (Pranshu, 12/18/2026, `backend/pdf_templates.py`,
  `components/PdfTemplateSheet.jsx`).** A PDF form (a W-4, a vendor form)
  becomes a Documents template WITHOUT being retyped: Fields And Template in
  PDF Tools (or Save > Save As Template) hands the engine's built PDF to the
  field sheet, and the template's content is
  `{type: 'nexus-pdf', file: {path, name, pages}, fields: [...]}` - the file
  kept byte for byte (the format cannot break) and the boxes placed on it, in
  page fractions exactly as Nexus Sign's own fields. A box is a signer's
  field (text, a number or a date through the text box's `format`, checkbox,
  dropdown, choice, signature, initials, name, date signed; `role` is the
  signer key a signature block would name, `employee` = the person) or a
  Variable (`type: 'merge'`, any template variable). `pdf_templates.py` is
  the ONE reader of the shape: `signature_roles`, `content_tokens`,
  `render_document` and `build_envelope` ask it, so a PDF template is picked
  in an HR packet like any other, its variables follow the packet's Filled
  By choices, one nothing fills becomes the person's text box (FillBox), and
  the envelope carries the stored file itself. Saving is publishing (from
  PDF Tools and from Edit Fields under Templates). The file path is the
  SERVER's record only (`own_path`: what `store()` wrote, nothing else in
  the bucket) - a template PATCH keeps the stored file, and a Document never
  takes `nexus-pdf` content from a client (it would name any stored file).
  A checkbox on a form that draws its own box carries `mark: 'x'` (an X when
  ticked, nothing when not); every other envelope still prints `[x]` / `[ ]`.
  Nobody types a document from a PDF template (409) and it has no Word
  export. Not built: sending one by itself from Nexus Sign.
  `test_pdf_templates.py` pins it.
