---
paths:
  - "frontend/src/views/AdminConsole.jsx"
  - "frontend/src/views/Settings*.jsx"
  - "frontend/src/views/*Settings.jsx"
  - "frontend/src/views/RolesAccess.jsx"
  - "frontend/src/views/CompanyRoles.jsx"
  - "frontend/src/components/settings/**"
  - "frontend/src/components/*Settings.jsx"
  - "frontend/src/components/SaveRow.jsx"
  - "backend/scoped_settings.py"
  - "backend/email_theme.py"
  - "backend/settings_walls.py"
  - "backend/routers/*settings.py"
  - "backend/routers/branding.py"
  - "backend/leave_balances.py"
  - "backend/test_automation_setting_links.py"
  - "frontend/scripts/check-settings-paths.mjs"
---

# Settings is one tab

- **Settings is one tab (Neil, Oct 23 2026, plan
  https://claude.ai/artifact/UGtPmeFBrfU6wXhd474erx; `views/AdminConsole.jsx`).**
  Every setting has ONE scope - the organization, one company, or an
  organization default a company may override - and the screen shows it: a
  rail of SUBJECTS (`SUBJECTS`), a Scope picker ("Every company" or one
  company) and under each subject its setting GROUPS (`GROUPS`), all open -
  no accordions, nothing behind a click. With a company picked, each subject
  shows its company face (the old Company Settings tabs, spread over the
  subjects they belong to: Profile / Departments / Holiday Calendar under
  Companies, sites under Locations, Roles under People & Access, Checklists
  under Hiring & Onboarding, the policy under Workforce Analytics); subjects
  with nothing per company sit under "For every company" in the rail. The
  sub is `<subject>[:<group>][@<companyId>]`; every pre-merge key
  (`global`, `global-<category>`, `company`, `access`, `actas`) still lands
  (`resolveSub`). A new setting = one `GROUPS` entry (subject, face, scope,
  keywords, and `needs` - who may open it, exactly what its save route
  demands: the role tier, an Access Group grant, `people` for an /hr route;
  `mayOpen` is the ONE visibility rule, so never hide a group from inside
  its panel instead) + one `renderGroup` case; the panel stays the
  component its module owns - never a second copy. Panels draw controls with
  `components/settings/SettingsUI.jsx` (Neil, Oct 25 2026: "world class") -
  `SwitchRow` / `SettingRow` / `NumberBox`: title and description left,
  control right, hairline rows; a switch saves on click, typed fields save
  through the group's one `SaveRow` (see "Settings saves one way" under
  Frontend conventions); a group made of rows sets `flush: true`.
  Styles are the `.nx-set-*` rules in style.css; never hand-roll another
  switch. Settings holds what defines the shape
  of a module or a company and is changed rarely by an administrator; a
  module keeps what its managers maintain daily (Tasks > Manage, KB
  collections, Accounting's own tools stay put). Copy says "Settings >
  <subject>", never "Global Settings" / "Company Settings". A setting a company
  may override layers defaults <- tenant row <- `<key>:<company_id>` through
  `backend/scoped_settings.py` (the pay rules and time-off reasons use it;
  Shift Settings and Payroll Readiness have the same shape of their own) -
  readers resolve by the EMPLOYEE's company (`_round_min(db, email)`,
  `_break_cfg_for`, `_compute_timecard`), so a company with no override
  reads the tenant row exactly as before. The leave start date layers the
  same way (`leave_balances.cutover(db, company_id)` / `cutover_for`). ONE
  email logo chain (`email_theme.logo_for`): the recipient's company logo,
  else the module's own logo setting, else Email Appearance, else the
  wordmark - a mail with no recipient at hand keeps the theme's.
  Copy that sends someone into Settings names the subject in full
  ("Settings > Hiring & Onboarding", never "Settings > Hiring"):
  `scripts/check-settings-paths.mjs` (in `npm run lint`) reads the subjects
  from `SUBJECTS` and fails any other name. A link from the server names the
  place as the screen reads it - view `admin-console`, sub
  `<subject>[:<group>]` - and `test_automation_setting_links.py` fails an
  Automations job whose link names a subject or group Settings does not have
  (12/05/2026: all 43 opened People & Access).
- **The Settings review (Neil, 01/01/2027: "fix the rest of the items all in one
  PR").** Two habits behind most of its findings, for every new panel:
  a load that FAILED says so with Retry and shows no form - never the defaults
  or an empty list, which the next Save writes over the real values; and a save
  sends only what this person CHANGED, merged on the server under
  `scoped_settings.lock_row` / `merge_save` - never the whole copy the page
  opened with. A form's `save` answers `true` only once everything saved, or
  the prompt's Save and Leave never leaves. Where a value comes from
  (`.nx-set-badge`) is plain words, no pill.
  Decided the same day: a job role that carries Personal Financial Statements
  may be assigned by an Administrator or a People editor ("fine"); Group Manager
  stays; the Sign-In Policy is a Super Administrator's to change, since
  publishing it asks everyone in every company again - an Administrator reads
  it and who has not accepted.
