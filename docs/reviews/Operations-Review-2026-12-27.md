# Operations Review - 12/27/2026

Asked for by Neil: a full pass on Operations - the look, how it works, and a full code review.

**What was read:** about 42,000 lines (screens, server, tests), every screen on a computer and the main ones on a phone, and production (read only).
"Seen in production" means the case was measured in the live data on 12/27/2026. "Proven" means it was reproduced in a scratch copy with made-up data. "Read" means it follows from the code but was not run.
Neil's answers, 12/27/2026: the look is a go; combine the Rate Management pages once Miranda has checked the list (`Rate-Management-Pages.md`); a facility access rule limits everything in Operations. Neil, the same day: "First do the fixes and then we will merge". **Everything in A, B and D, and C1 to C9, is now fixed in the same pull request;** what is left is listed at the end. Production had no batches, rate changes, schedules or access rules, so nothing already saved had to be corrected.

## How Operations is used today (production)

- The Cubby copy is healthy: 1,338 good syncs since 12/10, 24 failed, 3 partial. Five facilities, 2,725 units.
- StorTrack brings 33 competitors' rates in every day.
- Nothing is saved yet in: ECRI rent-change batches, proposed street rates, pushes to Cubby, scheduled reports, saved report-builder reports, facility access rules. So the money findings below have not hurt anyone yet - and should be fixed before the first batch goes out.
- No budget has been loaded for any site, so Ops Budget has nothing to compare with.
- Rental income stops after August 2026: Hummingbird ended and nothing from Cubby fills that figure.
- The three CubeSmart stores (Austin, Georgetown, Sachse) have no report uploaded.

## A. Fix before anyone uses Rent Changes or Push - fixed

| # | What goes wrong | Checked | Where |
|---|---|---|---|
| A1 | **Printing the letters late skips the notice check.** A batch for 12/01 printed on 11/24 goes to Cubby with 7 days of notice instead of 30. | Proven | `ops_revenue_reconcile.py:269`, `routers/ops_revenue.py:1182` |
| A2 | **"Hold rent increases for this tenant" does nothing.** The tenant still lands in the next batch. | Proven | `ops_revenue.py:250`, `TenantHistory.jsx:140` |
| A3 | **Approve & Push sends whatever the draft says now,** not what the approver saw. If someone retypes it, the new figure goes live. | Proven | `CmaReview.jsx:193`, `routers/ops_cma.py:1177` |
| A4 | **Preview one strategy, save another.** Changing the choice while the preview loads saves the new choice under the old figures. | Proven | `Revenue.jsx:278` |
| A5 | **Switching facility can show one facility's tenants or batches under another's name.** A failed load says "No rent changes" instead of an error. | Proven | `Revenue.jsx:700` |
| A6 | **Revert says Reverted while Cubby still has the new rate,** then the 7-day rule blocks putting it back. | Proven | `routers/ops_cma.py:1512` |
| A7 | **Entering the rate in Cubby first, as the screen says to, makes Mark Entered fail** and leaves no record. | Proven | `ops_rate_mgmt.py:185`, `CmaReview.jsx:257` |
| A8 | **The "over 10% needs the Owner" rule looks at the web rate only.** A standard rate typed as $300 instead of $114 passes - and the standard rate is the ceiling for tenant increases. | Proven | `ops_cma.py:269` |
| A9 | **`POST /facility-ops/rates/entered` skips every approval rule.** No screen uses it. Remove it. | Proven | `routers/ops_rates.py:302` |
| A10 | Canceling a batch forgets rents already typed into Cubby, so the tenant can go straight into a second one. | Proven | `ops_revenue.py:63` |
| A11 | A tenant Cubby says is moving out still gets an increase letter. | Proven | `ops_revenue.py:66` |
| A12 | A street rate whose push got no answer can be sent again at once from the server. | Proven | `routers/ops_cma.py:1361` |
| A13 | After a push times out the row still reads Pending. | Proven | `Revenue.jsx:398` |
| A14 | Two bells (rents that do not match, a failed rate push) are never settled. | Read | `ops_revenue_reconcile.py:388`, `ops_cma.py:1705` |

No cents-for-dollars mistake and no way for one rent increase to be sent twice was found.

## B. Numbers that are wrong or missing on screen - fixed

| # | What goes wrong | Checked | Where |
|---|---|---|---|
| B1 | **A figure clicked on the Overview can open a different facility and a different period,** because the Overview keeps its own choice. **Fixed with the look.** | Proven | `FacilityOperations.jsx:389` |
| B2 | **Past-Due Balance Over Time is blank for everyone looking at all properties:** it waits for the CubeSmart stores, which have no history. 75 saved days are hidden. **Fixed with the look.** | Seen in production's setup | `model.js pastDueTrend` |
| B3 | **A former tenant's debt shows on the current tenant.** Today: 2 rented units, $1,122.02. Another $910.01 on 3 empty units is missing from the Rent Roll. | Seen in production | `ops_reports.py:508`, `cubby.py:671` |
| B4 | **Cubby tasks with the same title, day and unit collapse into one,** and the others never reach Nexus Tasks. Today 1 at Valley Center (Cubby 21 open, Nexus 20); every stored task has the wrong id. | Seen in production | `cubby_sync.py:506` |
| B5 | **Tenants Under Street Rate stops at 40 a facility and does not say so.** Escondido has 446, Valley Center 86, Temecula 56. The export is cut too. | Seen in production | `cubby.py:417` |
| B6 | **Occupancy is worked out three ways.** Valley Center reads 61.2% in Reports (mailboxes counted), 83.4% in Portfolio and 87.0% on the Overview (measured on the dev data). The Unit Types tables are **fixed with the look**; Reports and Portfolio are not. | Seen in dev data | `ops_reports.py:150`, `ops_portfolio.py:77` |
| B7 | **Payment Detail's total adds declined, failed and refunded payments.** Production holds $161,846 of payments that were declined, failed or refunded. | Proven | `ops_reports.py:711` |
| B8 | Receipts by Tax Category counts a payment once per tax line. | Proven | `ops_reports.py:998` |
| B9 | General Ledger totals stop at 20,000 lines - a two-month run of all sites is already cut. | Read | `ops_reports.py:917` |
| B10 | Leads are dated by UTC: 63 of 454 are on the wrong day, 1 in the wrong month. | Seen in production | `ops_reports.py:486`, `ops_budget_cubby.py:203` |
| B11 | "Coverage" is blank for every tenant with their own policy. | Proven | `ops_reports.py:1793` |
| B12 | A unit rented for a future date shows as Off Market with no name (1 at Temecula today). | Seen in production | `cubby.py:209` |
| B13 | Ops Budget compares part of a month with a whole month's plan. | Read | `OpsBudget.jsx:421` |
| B14 | Autopay counts the CubeSmart stores' tenants once a report is uploaded. **Fixed with the look.** | Proven | `OpsTabs.jsx` |

## C. Market rates - C1 to C9 fixed

| # | What goes wrong | Checked | Where |
|---|---|---|---|
| C1 | Climate-controlled units are compared with ordinary ones when our unit name does not say "climate" (Escondido 10 x 10). | Proven | `ops_market.py:123`, `ops_cma.py:193` |
| C2 | When a competitor lists one size at two prices, the newest row wins and a false price move can be reported. | Proven | `ops_stortrack.py:253` |
| C3 | Typing one promotion on the CMA page wipes that competitor's admin fee and insurance, and makes an old rate look like today's. | Proven | `CmaMatrix.jsx:92` |
| C4 | Trends reports a market move when a competitor is only newly added. | Proven | `ops_insights.py:409` |
| C5 | A slow answer for the last facility replaces the one picked. **Fixed with the look** (Portfolio and Ops Budget too). | Proven | `RateManagement.jsx:35`, `PricingInsights.jsx:474` |
| C6 | Review & Push says "Nothing proposed" when Cubby cannot be read. | Proven | `routers/ops_cma.py:716` |
| C7 | Refresh Websites reports success when nothing was read. | Proven | `CmaOverview.jsx:231` |
| C8 | A Viewer can remove a competitor or record a rate. | Proven | `routers/facility_ops.py:220` |
| C9 | A spreadsheet import ties a size to only the first of our unit types that size. | Proven | `ops_cma.py:409` |
| C10 | Three pages suggest three different rates for the same unit type. | Read | CMA Overview, Standard Rates, Market |
| C11 | Our web rate is compared with competitors' in-store rate. The like-for-like version is built but switched off (Neil, 11/29). | Read | `ops_rate_mgmt.py:141` |

## D. Safety and reliability - fixed

| # | What goes wrong | Checked | Where |
|---|---|---|---|
| D1 | **An empty but "successful" answer from Cubby wipes a facility to 0 units and saves that day's history as zeros.** Has not happened: no zero day in 75. | Proven | `cubby_sync.py:281, 566` |
| D2 | **Scheduled reports keep going to people who left.** | Proven | `ops_report_schedules.py`, `ops_report_builder.py` |
| D3 | **Facility access rules narrow only tenant details.** Settings reads as if they narrow the whole module. Neil, 12/27/2026: they should limit everything. | Proven | Reports, Summary, Rates, Rent Changes |
| D4 | The maintenance layer on the Site Map ignores a person's property limits. | Proven | `facility_maintenance_map.py:60` |
| D5 | Opening a saved builder report and pressing Update can change it to every facility. | Read | `ReportBuilder.jsx:200` |
| D6 | With a CubeSmart store in the list, or a State picked, a report fails or widens to every facility. | Read | `ReportRunDialog.jsx:18` |
| D7 | Fixing a failed schedule skips that week; a new monthly builder schedule sends at once. | Proven | `routers/ops_reports.py:451` |
| D8 | Large numbers in CSV files turn into 1.23457e+06. | Proven | `ops_report_builder.py:509` |
| D9 | Slow pages: the Overview's place line asked 228 questions of the database for 12 facilities; the batch list asks 81 for 40 batches. | Proven | `place_view.py:430`, `routers/ops_revenue.py` |
| D10 | A server restart in the middle of a sync stops syncing for 30 minutes (39 such runs since 12/01). | Seen in production | `cubby_sync.py:67` |
| D11 | The Customer Map job calls Cubby every 15 seconds while Cubby is down. | Read | `ops_customer_geo.py:224` |

## E. The look and how it works

**Done with the look:** one filter line, one choice of properties and period for every tab, sentences in place of tiles, sections with a hairline in place of boxes, Needs Attention first and by facility, full-width lists, quiet table buttons, plain words in place of pills, green in place of blue and orange, a shorter phone.

**Still to do:**

1. **Rate Management has 12 pages; about 5 would do.** CMA (with Competitive Pricing), Rates (CMA Overview with Standard Rates), History (with Trends), Review & Push, Insights (with Revenue at Risk and Discounts). Comp Set opens from CMA; ECRI moves under ECRI Management. Old links keep working.
2. **Portfolio is half empty:** revenue, allowances and net revenue are dashes for every site, and it says no Ops budget exists.
3. **The CMA Overview table has 19 columns,** with the proposal at the far right. The unit type now stays in sight.
4. **Approve & Push was one click** on live prices, with everything ticked. It is press and hold now.
5. **Find a Unit or Tenant is a dead end:** it stops at 12 with no word and only opens Cubby.
6. Exceptions has read "Coming Soon" under Monthly Required since October.

## What is left

1. **Rate Management down to 5 pages**, once Miranda has checked `Rate-Management-Pages.md`. C10 (three pages, three suggested rates) is her first question there.
2. **C11, web rate against web rate:** built, switched off by Neil on 11/29/2026. His call.
3. **The monthly dollar effect** of a street rate counts occupied units (Miranda's briefing) on the CMA and vacant units in the log. Ask her which.
4. **Section E, 2 to 6**, except the hold on Approve & Push, which is done.
5. The Site Map still draws a unit leased from a later day as off market, without the name.
6. `ops_specials.py` reads "First Month Free, 6 month minimum" as six free months. It is not switched on; fix it before Pricing Review is.
7. Rental income stops after August 2026: nothing from Cubby fills it yet.
