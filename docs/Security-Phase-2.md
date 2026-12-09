# Security Phase 2 - Settings Changes (Visesh)

From the 12/09/2026 security review (Neil). These are settings in GitHub, Azure,
Cloudflare and Supabase - no code. The code fixes ship separately; where a step
must wait for a deploy, it says so. Tick each box and note the date.

## 1. GitHub - stop any branch from reading production secrets

Today every secret is a repository secret, so anyone who can push a branch can add
a workflow that prints them - including `SUPABASE_PROD_SERVICE_KEY`, which bypasses
every database protection.

- [ ] Settings > Environments: create `production` (deployment branches: `main` only,
      required reviewers: Neil + Visesh) and `development` (branches: `dev` only).
- [ ] Move these secrets from repository secrets into `production`:
      `SUPABASE_PROD_SERVICE_KEY`, `CLOUDFLARE_API_TOKEN`, `NEXUS_AGENT_PUBLISH_KEY`,
      the Azure deploy credentials, and any other prod key. Dev-only keys go to
      `development`. Then delete the repository-level copies.
- [ ] The workflows now name `environment: production` where they use prod secrets
      (agent release). For the Azure backend deploy (`main_greens-nexus-api.yml`),
      add `environment: production` to the deploy job AND, in Azure, change the
      federated credential's subject to `repo:Greens-Global/Greens-Nexus:environment:production`
      in the same sitting - otherwise the deploy cannot log in.
- [ ] Branch protection on `main` and `dev`: PR required, at least one review, status
      checks required, no force push, and include administrators. Add a CODEOWNERS
      entry so changes under `.github/` need Visesh or Neil.
- [ ] Settings > Actions > General: "Require approval for all outside collaborators",
      and workflow permissions default to "Read repository contents".
- [ ] Rotate every secret that was repository-wide (assume it could have been read):
      Supabase prod service key, Cloudflare API token, agent publish key, agent enroll key.

## 2. Azure App Service - only Cloudflare may reach the API

The API at `*.azurewebsites.net` answers anyone directly, which skips Cloudflare's
WAF and size limits and lets callers choose their own client IP in some logs.

- [ ] Set `NEXUS_EDGE_SECRET` on both API apps (prod and dev) and the same value on the
      Cloudflare Pages Production environment. Do NOT put it in the Pages Preview
      environment (branch previews run code from any branch).
- [ ] Networking > Access restrictions: allow only Cloudflare's published IP ranges
      (https://www.cloudflare.com/ips/) plus the GitHub/Azure deploy path, deny all
      else. Keep the SCM (Kudu) site restricted too. Test `/health` through the
      site before and after.
- [ ] Confirm `NEXUS_SKIP_AUTH` is not set and `WEBSITE_SITE_NAME` is present on
      both apps (the app refuses to start with skip-auth on Azure).
- [ ] Confirm App Service logs / Application Insights do not capture request bodies
      or the `Authorization` header.

## 3. Supabase - storage policies (AFTER the signed-uploads code is live)

The app currently uploads evidence files with the public anon key, so storage
allows anonymous inserts into private buckets. Once the signed-upload change is
deployed to dev and verified, then prod:

- [ ] Run on dev, then prod:
      `select policyname, cmd, roles, qual, with_check from pg_policies where schemaname='storage' and tablename='objects';`
- [ ] Drop every policy that grants `anon` INSERT or SELECT on a private bucket
      (`checkout-photos`, `item-photos`, `return-photos`, `ticket-evidence`,
      `qa-evidence`, `task-files`, `ir-documents`, `construction-media`,
      `asset-files`, `hr-docs`). Keep `document-images` public read only.
      Exact statements: `docs/Security-Storage-Policies.md`.
- [ ] Check `anon_read_notifications` does not exist (an old script made it
      `USING (true)`). Drop it if it does.
- [ ] Run `get_advisors` (security) on both projects and clear any table without RLS.
- [ ] Rotate the anon key only if anon storage writes are confirmed gone (it is
      public by design; rotation is optional).

## 4. Desktop agent - code signing (needs a key)

The updater now refuses an update with no checksum or from another host, but the
checksum comes from our own API, so a stolen publish key could still ship a bad
update. Close it with a signature:

- [ ] Get a code-signing certificate (Authenticode) or create an Ed25519 key pair
      kept only in the `production` environment. The steps to wire it in are in the
      desktop agent docs (signing TODO).
- [ ] Rotate `NEXUS_AGENT_PUBLISH_KEY` and `NEXUS_AGENT_ENROLL_KEY` after the new
      agent version is rolled out.
- [ ] Build the Windows service in `desktop-agent/service` (its token handoff, which
      passes `NEXUS_AGENT_TOKEN` to the agent, was written but never compiled here)
      and test on a real PC: a fresh install, a reinstall over an existing one (it
      must send the PC's current token - a reinstall without it is now refused with
      a 403), and an update. Only then publish the bundle and upload the new
      `install.ps1`.
- [ ] Confirm `SUPABASE_URL` is set on the dev and prod API apps: `/agent/release`
      now accepts only a bundle in the `agent-dist` bucket on that host, so a
      missing value refuses every agent release.
- [ ] The `production` environment's deployment rule must allow the `agent-v*`
      tags as well as `main` (the agent release runs from those tags).

## 5. Cloudflare

- [ ] Use separate R2 buckets for dev and prod archived assets (`R2_ASSET_BUCKET`),
      so dev chunks can never be served from the prod site.
- [ ] Turn on the WAF managed ruleset and Bot Fight Mode for nexus.greensglobal.com;
      add a rate-limit rule for `/api/external-auth/*`, `/api/esign/public/*`,
      `/api/vault-share/*`, `/api/careers/apply/*` (the app's own limits are per worker).
- [ ] After the headers change deploys: `curl -I https://nexus.greensglobal.com/careers/x/y`
      and `/api/health` and confirm `X-Content-Type-Options`, `Referrer-Policy` and,
      for HTML, `Content-Security-Policy` are present.

- [ ] Before ANY change to the API or Supabase host names (a new `VITE_API_BASE`,
      a new Supabase project), add the host to `frontend/public/_headers` and the
      careers CSP (`functions/careers`) FIRST - the CSP now names exact hosts, so
      an unlisted one is blocked on the live site.

## 6. The release itself (12/09/2026 security branch)

- [ ] Take a database backup of prod right before the deploy. On first boot the
      release encrypts bank / ID / PAN fields, Nexus Sign link tokens and access
      codes, and re-keys every sign-in session to a hash (each pass is marked
      done once, skips a row it cannot convert and logs only the row id). Nobody
      has to sign in again.
- [ ] Do not change `NEXUS_VAULT_KEY` during the release. To rotate it later, put
      the new key first in `NEXUS_VAULT_KEYS` (comma-separated, newest first) and
      keep the old one there until every row has been re-saved.
- [ ] New columns (added on boot, no new tables, so no RLS step):
      `hr_sign_parties.token_hash`, `hr_sign_requests.verify_token_hash`,
      `vault_otp_sessions.session_key`.
- [ ] `/docs` and `/openapi.json` are now off on Azure. Set `NEXUS_API_DOCS=true`
      on dev only if someone needs them.
- [ ] Deploy to dev first and check, in a real browser: sign in and out (sign-out
      is now a POST); an upload in Tasks, Tickets and Asset Management (signed
      uploads); a Daily Briefing Approve link (it now opens Approvals after
      sign-in); Act As someone with a module you lack (a lock and a clear
      message); the Build Mode preview sign-in (a confirm page, then the preview).
- [ ] Only after uploads are confirmed on dev, then prod, run section 3's storage
      SQL. Running it earlier breaks every upload.

## 7. Code follow-ups not done in this round

- [ ] PDF Tools still ships pdf.js 6.0.227 (`frontend/public/pdf-editor-app/libs/pdf.min.js`
      and `pdf.worker.min.js`), which has known advisories. Copy the 6.5.438 legacy
      build over them (6.5 adds renderer and quickjs files) and run the PDF Tools
      Playwright job (`e2e/tests/pdf-tools.spec.mjs`) - it needs a real browser.
- [ ] `/files/view` checks the owning module's rule for `ir-documents` and incident
      evidence only. These buckets still open to any signed-in employee who has the
      URL: `task-files` (except incidents), `ticket-evidence`, `asset-files`,
      `construction-media`, `checkout-photos`, `item-photos`, `return-photos`,
      `qa-evidence`. Each needs its module's read rule.
- [ ] The Passwords department-head code window (`vault_head.py`) is still per
      person, not per sign-in session like the rest.
- [ ] `PUT /dev-notes/cloud` (saving a Claude Code trigger token) is not refused
      under Act As.
- [ ] The automatic change log (`audit_capture.py`) can still record a PAN in plain
      text.
- [ ] Six dev-only advisories remain in the vitest 2 chain (needs vitest 5).

## 8. After everything ships

- [ ] Run `get_advisors` on dev and prod.
- [ ] Book the external penetration test against dev with production-like settings,
      and share this file and the review with the testers.
