---
paths:
  - "backend/routers/markets.py"
  - "frontend/src/lib/marketRates.js"
  - "frontend/src/dashboard/**/*arket*"
  - "frontend/src/underwriting/**/*apital*"
  - "frontend/src/components/accounting/Loan*.jsx"
  - "frontend/src/components/accounting/loan*.js"
---

# Markets & Rates

## Markets & Rates

**Today's US rates and the stock indexes are ONE read (Neil, 12/21/2026,
`backend/routers/markets.py`, `frontend/src/lib/marketRates.js`): `GET
/markets`.** The Dashboard's Markets & Rates widget (everyone signed in may add
it - the data is public; never placed on a board by itself), Underwriting (the
Capital tab's lines, four rule figures, the package's "Rates on" line) and
Accounting > Loans ("variable rates under today's SOFR", the refinance line)
all read it through `readMarkets` / `useMarketRates` - never a second fetch of
a rate. Rates are the New York Fed, the Treasury and Freddie Mac; the indexes are the
last close from the St. Louis Fed's FRED, a day behind and said so - all free,
no key (Neil, 12/21/2026: "I want a free solution nothing chargeable": never a
paid market data feed or key). FRED stalls a User-Agent it does not know, so
its read sends httpx's own. It must never
fail (Neil: "bulletproof and doesn't fail ever"): sources read at once with
short timeouts, each keeping its last good value for a day, one read at a time
per worker, a failed source left alone for five minutes, every number checked
on the server (`rate`) and again in the browser (`cleanMarkets`), and the route
always answers 200. A new source is one `SOURCES` row with a parser that raises
on anything it does not recognize. Read only: nothing is stored but the
Refinance Spread (Settings > Accounting, `accounting.refi_spread_pct`, default
2.00%, Accounting Full or an Administrator).
