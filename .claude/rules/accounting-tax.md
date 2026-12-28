---
paths:
  - "frontend/src/components/accounting/tax/**"
  - "backend/routers/accounting_tax_*.py"
  - "backend/tax_*.py"
  - "backend/test_tax_forms.py"
---

# Accounting: Tax Returns

- **Tax Returns (Neil, 12/22/2026, `components/accounting/tax/`,
  `routers/accounting_tax_returns.py`): our books on the lines of each
  company's return, to project a year and to check the CPA.** It replaced the
  eight draft tax reports (their links land here). Reports > Tax Returns,
  `tax-returns:<year>:<entity>`. Our figures are NEVER stored: the ledger is
  read live and laid on the form by ONE engine (`engine.js buildReturn`), a
  form is one data file (`forms/*.json`: Form 1065 with the December 2025 Form
  8825, 1120-S, 1120, CA 568 for a single-owner LLC), an account's line is by
  account NUMBER (`accountMap.js`, from the workpapers behind the filed 2025
  returns) unless a person changed it (`accounting_tax_lines`: this company's
  row, then every company's). A new form or line = the JSON file and
  `backend/tax_forms.py` together (`test_tax_forms.py`). What a company files
  and on which book is `accounting_tax_profiles` (seeded once from its 2025
  return, then changed on the screen); a company with no book set shows no
  figures - never guess one. The CPA's PDF is read IN THE BROWSER
  (`readReturn.js`, rules, no AI) and is never uploaded or kept - a return
  carries Social Security numbers, and the server refuses text that looks like
  one; only the line amounts a person saw are saved, with their notes and
  typed estimates (`accounting_tax_returns`, rev guarded, both tables RLS).
  Why a line differs (`explain`) and what to ask (`checks.js`) are rules, and
  each is a question for the CPA - never a verdict or a change to a figure. A
  projection is the closed months as posted plus, for each month left, what is
  already posted or the same month last year (`project.js`). The page reads
  like the form (`tax.css`): number, dots, figure, a quiet check when the CPA
  agrees, words only where a line differs. Round two (Neil, 12/23/2026: "make this functional and amazing"):
  the running year's list says where EVERY company is heading (each read by
  month, four at a time, `readRunning`, laid by `projectReturn`), never "so
  far". Add CPA Returns takes every PDF at once (`manySheets.jsx`): whose it is
  is the name at the head of most of its pages (`companyOf`), its form, year and
  book are on the paper, a person looks and saves, and each goes through the
  single return's own save - still nothing uploaded. Worth Asking opens every
  open question in one place to copy; nothing is sent. The books are read once a
  company and year; the map, a typed figure and a form line are worked out in
  the browser. A typed "rest of the year" is KEPT as the line's whole year, so a
  month closing never counts it twice. Only years with whole books are offered
  (`yearsOf`: six companies' Intacct books begin January 2024). `netGap` is the
  one answer to "how far is net income", null when a return does not say - never
  a guess. A new layout of the CPA's PDF is a made-up case in `tax.test.js`,
  never a real return in the repository. Personal returns (Form 1040) are
  not here yet - Neil's phase two. Nothing is written to Intacct, sent or
  filed.
