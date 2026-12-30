---
paths:
  - "backend/routers/accounting_compensation.py"
  - "frontend/src/components/accounting/*ompensation*"
  - "frontend/src/components/accounting/PayHistoryImport.jsx"
  - "backend/test_accounting_compensation_pay_import.py"
---

# Accounting: Employee Compensation

- **Employee Compensation (Neil, 12/01/2026, `routers/accounting_compensation.py`,
  `components/accounting/CompensationReport.jsx`):** what a person COST is the
  Intacct ledger's (the lines carrying the employee); what they are PAID is
  the pay setup in People, read by `GET /accounting/compensation/pay` through
  Pay & Benefits' own history rule (`hr.rate_history_list`) - never a second
  history rule, never the ledger for a rate. Neil's calls: whoever opens the
  report (Accounting at Full, the identity check, no entity limit) also sees
  pay and pay history - no new grant; Annualized Base is the hourly rate x
  2,080 hours or the monthly salary x 12 (`COMP_ANNUAL_HOURS`), and a currency
  is never converted or added to another. A rate is compared only with the
  same kind of pay in the same currency (else the row says what changed).
  Pay never lands on a ledger row whose People code names somebody else
  (`withPay`). A person working here with a pay rate and nothing on the
  ledger is a row that says so. Cost Per Hour Worked, Burden %, Overtime %
  and Change From Prior Year % are worked out, so they do not drill down -
  and Cost Per Hour shows only when Time Clock has hours for every month of
  the person's in the range (`hourParts`). What is missing is said in plain
  lines above the table - no tiles. **Import Earlier Pay History** (Pay
  Changes; also needs `hr_comp` at Editor) writes `payroll_rate_history`, the
  table every Time Sheet is priced from, under ONE rule: every imported day
  is before the first day Nexus has for the person and the last imported
  rate is the one Nexus already has from then, so no priced day changes
  (`plan_pay_history`; `test_accounting_compensation_pay_import.py` walks
  the punch days). Never loosen that rule - a change from a day Nexus
  prices goes through People > Pay & Benefits.
  **The 12/17/2026 pass (Neil: "see an individual employee in a very clear
  manner ... how much of a bonus we want to give and what they've earned to
  date as well as what may have been spent on their behalf"; he approved the
  pictures).** This report is Accounting's and management's reading of a
  person; People stays HR's - the pay setup is read from it, never changed
  here. The same ledger lines are read TWO ways. Intacct's layout is
  unchanged and still ties to Intacct's own report (the Intacct Layout
  button on a person, every old column under Columns). Beside it every cost
  line has a KIND and ONE place adds the kinds up, the server's `with_totals`
  - never a screen: `paid` (wages, and FEES booked to the person, a fee paid
  through another vendor naming the vendor), `onTop` (benefits, employer
  payroll taxes, workers' comp), `support` (every other expense line carrying
  the person - fuel, materials, software) and `allIn`, the three together.
  Cash advances (63306) are SHOWN, given less repaid, never counted as cost.
  Burden % is `onTop` over gross pay - support is not burden. The employee's
  side (deductions, taxes withheld, Net Pay) is the PAYROLL JOURNAL's alone
  (`PAYROLL_JOURNALS`): read from every journal, Net Pay was 51,272 high for
  2026. Net Pay is worked out (it opens how it is made, never ledger lines),
  is "Not known" when the payroll journal carried nothing for the person -
  never a guess - and a difference from what payroll credited to Payroll
  Liability is said (`netPayGap`). LIKE FOR LIKE: a period still running is
  read through today (Pacific) and compared with the same days a year before
  (`through`). The list opens on ten columns that fit, by name; what it has
  to say is one sentence, what is missing one link, the long note How to Read
  This. A NAME opens the person on a PAGE of their own
  (`CompensationPerson.jsx`, `GET /accounting/compensation/person`), never a
  side panel: the period's cost and its three parts, Pay Today, the bonuses
  given year by year with the reason where one was added on a Time Sheet,
  Year by Year, Line by Line against the same days before, Month by Month,
  and Open With (an advance owed, vacation not taken, reimbursements waiting,
  equipment in hand - read-only, shown to whoever opens the report, no new
  grant, never counted as cost). The period figures on that page are the
  LIST'S OWN ROW, so the two never disagree; a read that answers for more
  than the one employee shows nothing (424). **Bonuses** (the view, and Work
  Out a Bonus on a person) is a SCRATCHPAD: what is typed stays in that
  browser for that person (`compensationPerson.js readBonusDraft`), is never
  saved to anybody, sent or paid, and paying a bonus stays on the Time Sheet
  - never add a save, an approval or a payment to it without Neil. A bonus's
  payroll taxes are the person's own rate in the period (none for a
  contractor or pay in another currency), and rupees are never added to
  dollars. NOT CHANGED until Charmi confirms how they are booked (Neil,
  12/17/2026): Health Insurance (Company) is still the debits on 61903 and
  the 401(k) company contribution every line on its account. The columns are
  ONE list a view (`compensationColumns.js`), the panels
  `CompensationPanels.jsx`; a new figure is a line in `compensationModel.js
  LINES` and a sum in `with_totals`.
  **Who is on the list (Neil, 12/30/2026: "Only if they left in the current
  year should it still show"; replaces hiding every leaver, 11/05/2026):**
  whoever has something in the period, a leaver included ("Left 09/03/2026"
  under the name, `leftWords`), so the period's total is everybody's. Gone -
  left, or not in People at all - AND nothing in the period is off the list
  and not counted (`paidOnlyBefore`); what they cost stays in the year
  before's total (`withPriorOf`), the sentence says how many, and Show
  Inactive Employees lists them. Someone working here still shows with
  nothing. Annualized base, a bonus's peers, the Bonuses worksheet and Pay
  Changes stay the people working here today.
