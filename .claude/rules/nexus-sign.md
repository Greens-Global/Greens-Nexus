---
paths:
  - "frontend/src/components/ESign*.jsx"
  - "frontend/src/components/esign/**"
  - "backend/routers/esign.py"
  - "backend/esign_formats.py"
  - "frontend/src/views/PublicSign.jsx"
  - "frontend/src/components/DocumentsToSign.jsx"
  - "frontend/src/lib/printPdf.js"
---

# Nexus Sign

- **Nexus Sign: fewer steps, a fuller envelope (Neil, 12/01/2026, plan
  https://claude.ai/artifact/SrdhZmAKeoHdsiJGyXr4xR, `components/ESign.jsx`,
  `components/esign/`).** A document that arrives attached (from the Document
  Builder, the library, PDF Tools) opens the Send wizard on Recipients &
  Fields - Document stays one click back - and after Send the screen lands on
  Sent Requests with the new envelope open. The envelope panel shows the
  paper beside the trail (`esign/EnvelopeDocument.jsx` over
  `GET /esign/requests/{id}/document`): the SOURCE pages with each field's
  place, signer and signed / waiting - never a value written in a field and
  never the sealed copy, which keeps its own gates and its `downloaded` row.
  Send Again (`GET .../again`) starts a NEW envelope in the wizard from the
  same PDF, fields and people, each still open to change, for an envelope
  Nexus Sign itself sent; no access code is carried over, and an envelope
  another module sent (`link_kind`) or one made from a template is sent again
  from there. Change Expiration (`PATCH .../expiration`) is a sender's, on an
  envelope still out, today the earliest day, one `expiration_changed` row on
  the trail, nobody emailed; it never brings back an expired envelope. The
  panel's state is words in its own color, never a pill. `esign/PdfDoc.jsx`
  is the ONE page drawer - the wizard, the signing screen, the envelope panel
  and the Document Builder's Preview - never an iframe on the browser's PDF
  viewer. Preview is one toolbar row ending in Send for Signature, with one
  Export menu (PDF, DOCX, Open in Word, Save as Template), and its Print
  prints the PDF itself (`lib/printPdf.js`). The trail is never rewritten: an
  old "1 parties" row is read as "1 party" on screen only.

- **Nexus Sign: faster sending and tracking (Neil, 12/01/2026, the same
  plan, `components/esign/`).** SUGGESTED FIELDS (`suggestFields.js`): a PDF
  that arrives with no fields is read for its own Signature, By, Date, Name
  and Initials lines - plain text matching in the browser, NO AI, nothing
  uploaded - and a field is placed on each; one signature line is one
  signer's block, the first for the first signer, the next for the next
  signer added; one sentence says what was placed, with Undo. Only a label
  followed by a colon or an underline counts - never a word in a paragraph.
  SEND TO MANY (`sendMany.js`, `SendManyPanel.jsx`) is a switch on
  Recipients & Fields, not a second wizard: a list of people (typed, or
  pasted from a spreadsheet, 100 at most), the fields placed once for Each
  Person, ONE ENVELOPE A PERSON through the ordinary `POST
  /esign/requests/pdf` - each its own record and trail, so never a batch
  route that skips that route's checks. A person who could not be sent stays
  on the list with the reason; those sent leave it, so Try Again never sends
  twice. A row's note (a unit, an account) goes after the envelope's name.
  SENT REQUESTS (`sentRequests.js`): each row's own line says whose turn it
  is and for how long ("Waiting on Jordan Avery, 4 days" - from the last
  signature before them, else the send), Longest Waiting is the default
  order (kept in this browser), what is still out can be ticked and reminded
  together through the ordinary Remind, and Download CSV writes the rows on
  screen. Rows are parted by hairlines with the state as words - no card, no
  colored bar, no pill; the filter buttons stay as they are.

- **Nexus Sign follows the 11/17 design rule (Neil, 12/01/2026: "Restyle
  nexus sign to the 11/17 rule is ok").** The Send wizard, Inbox, Sent
  Requests, Drafts and the envelope panel carry no uppercase eyebrow, no
  pill around a state, no colored bar down a row or a recipient, no card
  around each template, signer or field type: labels are weight (`FL`), rows
  are parted by hairlines, a state is words on the row's own line ("Your
  turn to sign", "expires in 2 days"), the field types are an icon and a
  word. A signer's color stays where it does a job - the numbered dot and
  that person's fields on the page - and nowhere else. The step pills, the
  filter buttons and the upload box are controls and stay. Looks only: no
  step, legal wording or record changed. `ESign.restyle.test.jsx` fails an
  uppercase eyebrow or a colored side bar coming back into Nexus Sign.

- **Signing on a phone holds (phone review, 01/01/2027).** `esign/PdfDoc.jsx`
  places every page at once but draws only those near the screen, one at a
  time over every document on it (`esign/pageDrawer.js`), and a page counts as
  viewed only once it is in sight AND drawn. The signature pad's units follow
  its box, so a signature is stored in the shape it was drawn (never a fixed
  width stretched over the pad). The three typed styles are bundled script
  faces (`esign/signFonts.css`, SIL OFL) for the signature alone - Inter stays
  the app's one font. A code already sent is never lost: I Already Have a
  Code, and `lib/codeSent.js` for the tab - the signing page, the outside
  share and the activation page alike; never a code or a link's token in
  storage. A PDF shown in place anywhere goes through `components/PdfFrame.jsx`
  (a phone draws one page of a framed PDF, or none), a file that is fetched
  first opens through `lib/openFile.js`, and a text that is fetched first is
  copied through `lib/copyText.js` - a phone refuses both after an await.
