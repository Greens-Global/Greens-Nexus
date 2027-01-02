---
paths:
  - "frontend/src/credvault/**"
  - "frontend/src/views/CredentialVault.jsx"
  - "frontend/src/views/PublicVaultShare.jsx"
  - "backend/routers/credvault.py"
  - "backend/routers/vault_share.py"
  - "backend/vault_*.py"
  - "frontend/src/lib/approvalActions.js"
---

# Passwords

- **Passwords is a Dashboard tab and ONE list (Neil, 11/18/2026, plan
  https://claude.ai/artifact/3vdxK7zcuFPeiKkVvKc1xu; `frontend/src/credvault/`):**
  the module that was Credentials (Credential Vault before 10/28/2026) left
  the left menu and is the Dashboard's last tab - Home, Approvals, Notes,
  Links, Passwords. The stored grant, the view id and every server name stay
  `credvault` / `vault_*`; the address reads /passwords and /credentials,
  /credvault and every bell still land (`lib/routes.js passwordsSub`). The tab
  shows only for administrators and holders of the grant, which is still
  given on purpose and never part of a default bundle (Neil, Oct 14 2026).
  The screen is a search box, one sentence and one row per login
  (`LoginList.jsx`): search IS the filter (every word typed is looked for
  across name, username, site, department, location, company, type, tier,
  owner and state - the exceptions are Department and Company, below); the sentence IS the menu
  (its phrases are the old collections; a phrase at zero is not shown); one
  button a row (Open, or Copy with no site; User / Password / Code on hover,
  and always on a touch screen); a state is words on the row's own line; a
  login opens as a sheet from the right, never a side pane; Personal is a
  locked section of the same list, never a tab, reached by the sentence's
  last phrase, Personal Vault (Pranshu, 12/03/2026: it was a fold at the
  list's foot nobody found) - pressing it shows that section alone and
  asks to unlock at once.
  Activity, Trash, Export for an Audit (who can open what, health by
  department, what rotates next - the old Overview's numbers), Select
  Several and the sorts are under "..."; never bring back tabs, stat tiles
  or the on-screen health table. A request for a login is decided in
  Dashboard > Approvals - Approve asks for the vault's code there
  (`lib/approvalActions.js` PREFLIGHT, `credvault/vaultCode.jsx`); the vault
  has no Approvals tab. Two things follow the module to its new home and
  must keep doing so: an outside guest has no Dashboard, so for a guest the
  `credvault` view still renders by itself with its own Requests sheet
  (`views/CredentialVault.jsx`, the NAV item's `dashTab`); and Build Mode
  captures nothing on the tab (`dev_notes._blocked`, `BuildModeApp`). People
  see "Passwords" for the place and "login" for one entry - never
  "Credentials" or "vault" in new copy (the Personal Vault keeps its name).
  Security rules from the 12/01/2026 pass (Neil): Passwords refuses Act As
  (`credvault._not_acting`, and the Approvals source lists nothing under it) -
  a person's logins are their own; every Personal route, the list included,
  is behind the unlock; Approve asks for the same code and step-up as Share;
  the words for a request's length come from the server (`duration_label`),
  never the requester; every code we send is counted atomically per try and
  capped at 10 an hour; a code never rides in a bell (bells are phone
  pushes); a guest from outside the company lists only the logins open to
  them; every copied secret goes through the screen's `clip()` (wiped after
  30 seconds, retried when Nexus gets the focus back).
  **Department stands on the first line** (Neil, 12/18/2026: "make the UI easy
  to filter the departments at the top it's weird to hide it all in the ..."):
  one Department picker after the search box (`LoginList.jsx` `data-dept-pick`,
  `vaultModel.deptCounts`), every department in sight with its count, the SAME
  pick as a department offered under the search; not on Personal or the Trash,
  not with one department. Company stands beside it only while the logins in
  sight are at two or more companies (`data-company-pick`,
  `vaultModel.companyCounts`; a login open to every company counts in each),
  and the two picks hold together (`picksOf` / `withPick`: one pick per kind).
  These two are the only pickers - never add another. The list OPENS on the
  person's own department when they can open a login in it, else All
  Departments; Administrators and Super Administrators open on All; the last
  pick in this browser wins (`vaultModel.defaultDept`, kept per person under
  `nexus:vault-dept`); a link to a login or a phrase leaves the list whole; a
  search inside a pick says how many more are elsewhere, with Show All.
  **Ankush's feedback (12/08/2026, built inside the rules above - no filter
  dropdown, no rail, no tiles):** search stays the one filter, and while you
  type it offers the departments, companies, owners, locations, types and
  tiers that match with their counts; a pick narrows to EXACTLY that value
  and is named beside the sentence with Clear (`vaultModel.suggestFacets` /
  `inFacet`; sorted by Department the list is one titled group per
  department, and a heading does the same pick). The register names the
  Company when more than one is in sight. A tick box on every row a person
  may edit (hover or focus on a computer; "..." > Select Several on a touch
  screen) brings a bar fixed to the bottom of the window - Edit and Move to
  Trash. Edit is `BulkEdit.jsx` > `POST /credvault/credentials/bulk-update`:
  every field starts as "Leave As It Is", Company / Department REPLACE each
  login's company and department rows (people and Access Groups stay), and
  every login goes through the single edit's own `_apply_update` - never a
  second edit path. `+ New` says Company Login / Personal Login with
  "password" in each line, and the add form asks for six things (Name,
  Username, Password, Link, Company, Department) with the rest under More
  Options. **Own department only** (`credvault._dept_reach`): an
  Administrator, a Super Administrator and a Full grant file a login under
  any department; everyone else only under their own or one they head - an
  edit keeps what the login already has. A department is read by NAME (Neil,
  12/18/2026): the same department at any company that has one, inside the
  caller's company scope, is theirs too (Priyanka, GGCon > Accounting, files
  Greens Global logins under Greens Global > Accounting), and a company row is never a
  restricted person's to add. The department head's code still applies on
  top. **The audit export sends itself** (`vault_monthly.py`,
  `credvault.monthly_audit`, switch `credvault_monthly`): on the first daily
  run of a month, everyone who manages Passwords gets last month's file by
  email and a bell with the counts (added, changed, moved to the trash,
  deleted) - one file per company wall, never a Personal Vault row, never a
  password; a month is the company's own Pacific month; the mark
  (`vault_monthly_audit`) moves BEFORE anything is sent, so a crash loses a
  month's mail rather than sending it twice. `GET /credvault/summary` is the
  same counts for Activity and the manual export's Summary sheet.
  **The Personal Vault is encrypted in the browser** (Neil, 12/01/2026: "Yes,
  with a recovery key"; `credvault/personalCrypto.js`, WebCrypto only): a
  random AES-GCM vault key per person, wrapped by the Personal Vault password
  and by a one-time recovery key (PBKDF2-SHA256, 600,000 rounds, each split by
  HKDF into the wrapping key and a separate VERIFIER - the server checks only
  the verifier, stored hashed, and hands out the password-wrapped key after
  it matches). Each entry is ONE blob of the whole entry; the server stores
  salts, wrapped keys and blobs (`vault_personal_auth.vault_keys` /
  `recovery_hash`, `vault_personal_credentials.blob`) and can read none of it.
  The recovery key is shown once and nothing saves until "I saved my recovery
  key" is ticked. Forgot the password: the recovery key re-wraps the same key
  under a new password; without it, after the SMS / email code, the person can
  only START OVER (hold to confirm) - every entry deleted. Nobody, a Super
  Administrator included, can read or recover it. An entry still under the old
  server key converts on the person's first unlock (`GET` / `POST
  /credvault/personal/convert`, all or nothing, ids kept). The key lives in
  memory only (never local / session storage or IndexedDB) and is forgotten
  on lock. Never add a server-side decrypt path for a converted entry, never
  send the password or the wrapping key to the server, never log a blob, key,
  salt or verifier.
  **Passkey unlock** (12/03/2026, Pranshu): a passkey's WebAuthn PRF output
  takes the place of PBKDF2 - HKDF splits it into a wrapping key and a
  verifier exactly like the password, and the SAME vault key is wrapped once
  more per passkey (`vault_personal_auth.passkeys`: id, PRF salt, wrapped
  key, verifier hash). The server hands that wrapped key out only after its
  verifier matches and never checks a WebAuthn signature (the verifier IS the
  proof). Adding one needs the PASSWORD's verifier too, so a stolen session
  cannot plant one; a new vault (start over) and a new password through the
  recovery key both empty the list (a passkey planted by whoever knew the old
  password must not outlive the reset). Offered once per browser after a password unlock (the
  raw key bytes are wiped right after); Personal > Passkeys lists, adds and
  removes. Never an OTP unlock - a code cannot open a vault the server
  cannot read.
- **"Copied" is said only when it was (phone review, 01/01/2027).** Every copy
  goes through the screen's `clip()`, which hands the clipboard the fetch
  itself in the tap (`lib/copyText.js`) and returns whether it took. Refused -
  an iPhone after the code step - `NextTap.jsx` offers Tap to Copy, or the
  site as a link, never the password on screen; the words, the log and the
  30-second wipe follow the real copy.
