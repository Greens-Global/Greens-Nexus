# The Move to Azure West US

Visesh, 12/29/2026. The databases are in California (Supabase us-west-1); the
servers were in Azure West US 2, about 27 ms away for every statement. In Azure
West US it is about 3 ms.

| Server | What it is now |
| --- | --- |
| `greens-nexus-api-west` (West US) | **Production.** Every release, every background job |
| `greens-nexus-api` (West US 2) | The old address: only a forwarder |
| `greens-accounting-west` (West US) | The accounting app Nexus asks (`ACCOUNTING_BASE_URL`) |
| `greens-accounting` (West US 2) | Answers accounting.greensglobal.com until its DNS record moves |
| `greens-nexus-api-dev` (West US 2) | The dev API, unchanged |

## The Old Address

Emailed links, webhooks, OAuth and MCP sign-ins, and installed desktop agents
call `greens-nexus-api-ejfxdjcbevfxb2ht.westus2-01.azurewebsites.net`. It passes
every request to production (`infra/old-address-forwarder/main.py`): no database,
no jobs, no memory between requests. `NEXUS_API_BASE` stays on it on purpose:
Google, Egnyte, Outlook and MCP have that address registered.

- Never release the API to `greens-nexus-api`.
- `NEXUS_FORWARDER_SECRET` (production) and `FORWARD_SECRET` (the forwarder) are
  the same value; it lets `backend/client_ip.py` see the real caller.
- To change the forwarder: zip its two files and `az webapp deploy` them to
  `greens-nexus-api`.

## Background Jobs

`NEXUS_BACKGROUND_JOBS` is `on` for production and `off` on its staging slot
(both marked as slot settings), so a slot being warmed never runs a job.

## Going Back

Website: revert the `PROD_ORIGIN` change in `frontend/functions/api` and
`careers`. That works only while the old server still holds the full API.
