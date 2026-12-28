---
paths:
  - "frontend/src/marketing/**"
  - "frontend/src/views/Marketing.jsx"
  - "backend/marketing_*.py"
  - "backend/routers/marketing_*.py"
  - "backend/google_ads*.py"
  - "backend/gbp*.py"
  - "backend/cubby_marketing_wh.py"
---

# Marketing

- **Marketing (Neil, 12/02/2026, plan https://claude.ai/artifact/2YT3fzsgEPRKKoK2Uk4sq6):**
  there is no SEO Research tab (its old address lands on the default tab -
  `tabForSub`); Leads is Cubby's leads, read-only (Sagar, 12/03/2026,
  `marketing_leads.py`, `leads/LeadsPage.jsx`) - never sample leads. Production never shows a sample figure:
  samples appear only where `SHOW_SAMPLES` (`marketing/shared/samples.js`:
  dev and local) is true, and production shows "Connect Google" or a plain
  state instead. There is no Marketing bell: budget alerts are main-bell rows
  made server-side after the Google Ads sync, one per month, updated in place.
  "Findings" (the Marketing Analyst before) live on Insights only - rules in
  `insights/insightEngine.js` over CONNECTED sources only (Cubby, Google Ads,
  Business Profile), never a sample input and never AI wording; the lead
  rules compare this month so far with the same days of last month
  (`useLeadSummary`, `GET /marketing/insights/summary`) and stale Cubby
  leads (still New after 3+ days) are a Finding, never a bell; the line
  under the title says the period and properties they cover. "+ New" in the
  module header (`<ModuleActions>`, `shared/MarketingTabBar.jsx` `newItems`)
  holds create actions only - never Set Budget, Edit Campaign or a "Quick
  Actions" list. The 11/17 look applies: sentences, not tiles; `.mktg-card`
  is a top hairline, never a box.
