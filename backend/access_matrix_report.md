# Access matrix - who opens what

Cell = the lowest grant level that opened the route for that tier; `tier` = open with no grant; `never` = no grant opens it. Allowed = any status but 401 / 403. 1420 requests, 13.4s, 0 mismatches.

## accounting

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /accounting/saved-reports | viewer | viewer | viewer | tier | tier |
| POST /accounting/import-hub/rules | editor | editor | editor | tier | tier |
| POST /accounting/allocations/runs (consolidated: Full below Administrator, or Super; an Administrator is fail-closed (require_unlimited)) | full | full | full | never | tier |

## hr

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /hr/employees | viewer | viewer | viewer | tier | tier |
| POST /hr/employees (Manager tier team-limited, grant or not) | editor | editor | never | tier | tier |
| POST /leave-balances/recalculate (is_hr path (_hr_global)) | full | full | full | tier | tier |
| DELETE /hr/employees/e-nobody (require_owner: Super Administrator by tier) | never | never | never | never | tier |

## hr_comp

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /hr/employees/e-nobody/workers-comp (bypass_level=owner: Administrator refused; Manager tier team-limited) | viewer | viewer | never | viewer | tier |
| POST /hr/employees/e-nobody/workers-comp (Manager tier team-limited) | editor | editor | never | editor | tier |

## tasks

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /tasks | viewer | viewer | viewer | tier | tier |
| POST /tasks (Manager with any Tasks grant also creates) | editor | editor | viewer | tier | tier |
| GET /tasks/activity (Manager with any Tasks grant also) | full | full | viewer | tier | tier |
| POST /tasks/meta/custom-statuses (Manager with any Tasks grant also) | full | full | viewer | tier | tier |

## credvault

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /credvault/credentials | viewer | viewer | viewer | tier | tier |
| POST /credvault/credentials | editor | editor | editor | tier | tier |
| DELETE /credvault/credentials/c1 (someone else's credential (_can_modify)) | full | full | full | tier | tier |
| GET /credvault/logs (the activity log lists for every grant holder; filtered, not refused) | viewer | viewer | viewer | tier | tier |

## testing

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /qa/runs | viewer | viewer | viewer | tier | tier |
| POST /qa/cases | editor | editor | editor | tier | tier |
| DELETE /qa/runs/run-nobody | full | full | full | tier | tier |

## egnyte

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /egnyte/folder?path=/Shared (supervisor+ or an egnyte / hr grant (_is_privileged)) | viewer | tier | tier | tier | tier |
| POST /egnyte/fs/move | editor | tier | tier | tier | tier |
| POST /egnyte/fs/delete (require_deleter = level 2 or Full) | full | tier | tier | tier | tier |
| GET /egnyte/wiring | never | never | tier | tier | tier |

## build-mode

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /dev-notes (dev_notes._allowed: the grant alone - no tier opens Build Mode (Neil, 11/12/2026)) | viewer | viewer | viewer | viewer | viewer |
| POST /dev-notes | editor | editor | editor | editor | editor |
| PATCH /dev-notes/pin-theirs (someone else's pin: Full, or a Super Administrator with Editor) | full | full | full | full | editor |
| POST /dev-notes/purge (a Super Administrator who holds the grant) | never | never | never | never | viewer |

## employee-tracking

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /timeclock/locations | viewer | viewer | viewer | tier | tier |
| GET /timeclock/monitoring/companies (the monitoring policy) | full | full | full | tier | tier |

## documents

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /documents/library (every signed-in person; the rows are filtered) | tier | tier | tier | tier | tier |
| POST /esign/templates (also an hr:editor (not seeded here)) | editor | editor | editor | tier | tier |
| POST /esign/requests/r-nobody/void (also an hr:editor) | full | full | full | tier | tier |
| GET /esign/requests (People only - a documents Full is refused) | never | never | never | tier | tier |

## workflows

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /workflows | viewer | viewer | viewer | tier | tier |
| POST /workflows | editor | editor | editor | tier | tier |
| POST /workflows/w-nobody/reown | full | full | full | tier | tier |
| POST /workflows/settings/pause-all (GA = require_owner) | never | never | never | never | tier |

## pfs

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /pfs/profiles (bypass_level=owner: Administrator refused) | viewer | viewer | viewer | viewer | tier |
| DELETE /pfs/profiles/pfs1 | full | full | full | full | tier |

## investor-relations

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /investor-relations/funds (Supervisor floor under the grant) | never | viewer | viewer | tier | tier |
| POST /investor-relations/funds | editor | editor | tier | tier | tier |
| DELETE /investor-relations/funds/f-nobody | full | full | full | tier | tier |

## marketing

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /marketing/ads/status | viewer | viewer | viewer | tier | tier |
| PUT /marketing/ads/budgets | editor | editor | editor | tier | tier |
| PUT /marketing/ads/campaigns/facilities | full | full | full | tier | tier |
| POST /marketing/ads/oauth/start | never | never | never | tier | tier |

## external-links

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /external-links (every signed-in person) | tier | tier | tier | tier | tier |
| POST /external-links | editor | editor | tier | tier | tier |
| DELETE /external-links/1 | full | full | full | tier | tier |

## operations

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /facility-ops/settings | viewer | tier | tier | tier | tier |
| PUT /facility-ops/rates/draft | editor | editor | tier | tier | tier |
| PUT /facility-ops/settings (Super Administrator only (Neil, 12/09/2026)) | never | never | never | never | tier |
| POST /ops-budget/upload | full | full | full | tier | tier |

## workforce-scorecard

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /workforce-scorecard/report | viewer | viewer | viewer | tier | tier |
| GET /workforce-scorecard/config | never | never | never | tier | tier |

## sop

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /kb/pages (every signed-in person) | tier | tier | tier | tier | tier |
| POST /kb/pages | editor | editor | tier | tier | tier |
| POST /kb/collections | full | full | tier | tier | tier |

## bi

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /dashboards/insights | viewer | tier | tier | tier | tier |

## shifts

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /timeclock/schedule?start=2026-11-09&end=2026-11-15 | viewer | viewer | tier | tier | tier |
| POST /timeclock/schedule | editor | editor | tier | tier | tier |
| POST /timeclock/schedule/clear | full | full | tier | tier | tier |
| POST /timeclock/schedule/import | full | full | tier | tier | tier |
| POST /timeclock/shift-requests/sr-nobody/decide (Full acts as a manager inside Shifts) | full | full | tier | tier | tier |

## inventory

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /items (every signed-in person) | tier | tier | tier | tier | tier |
| POST /items | editor | editor | tier | tier | tier |
| DELETE /items/i-nobody | full | full | full | full | tier |

## property-asset

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /property-assets/workspace | viewer | viewer | viewer | tier | tier |
| POST /property-assets/changes | editor | editor | editor | tier | tier |

## it

| Route | Employee | Supervisor | Manager | Administrator | Super Admin |
|---|---|---|---|---|---|
| GET /unifi/overview | viewer | viewer | viewer | tier | tier |
