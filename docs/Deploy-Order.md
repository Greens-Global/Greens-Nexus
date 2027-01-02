# Server Deploys Go in Order

Neil, 12/28/2026. That evening a build for one merge hung for 21 minutes
downloading the code from GitHub. The merge after it went live, and then the
hung one finished and put the older version back on dev.

The rule, for the two server deploys (dev and production):

1. **One at a time.** The next deploy waits. None is dropped for a later one and
   none is cut off half way. Builds still run side by side, so a build that hangs
   holds nobody up, and it is stopped after 15 minutes.
2. **Never backwards.** Just before it goes, a deploy asks the server which commit
   it runs and skips itself when that one is newer and already holds its changes.
   Newer means LIVE, never "waiting": a newer one that then failed to build would
   leave nothing deployed.
3. **By hand always goes.** A deploy somebody starts or re-runs is never stopped.
4. **When it cannot tell, it goes** and leaves a yellow warning on the run. A
   broken check never holds a fix back.
5. **The server says what it runs.** `GET /version` carries `commit`. The dev
   deploy ends only when the server says the new one; production only warns,
   because its own health check already decided the release.

Code: `backend/deploy_order.py`, `backend/test_deploy_order.py`, and the two
workflows `dev_greens-nexus-api-dev.yml` and `main_greens-nexus-api.yml`.

## Rolling Back

GitHub > Actions > the deploy of the version you want > Re-run All Jobs. It goes
live even though it is older. Production can also swap the staging slot back:
see the last comments in `main_greens-nexus-api.yml`. The next merge goes forward
from there as usual.

## Settings on Both Copies

Production has two copies of the server, and a release swaps them. A setting goes
with the copy it was saved on, so one saved on a single copy is gone after the next
release and back after the one that follows. That turned iPhone notifications off on
01/01/2027. Each production release now copies two kinds from production to the other
copy before it swaps: the password vault key, and the iPhone push settings
(`backend/slot_settings.py`, `backend/test_slot_settings.py`).

Any other setting added in Azure goes on BOTH: the production app, and its staging
slot.

## Not Covered

The website deploys by itself through Cloudflare. A skipped deploy shows green
with a note that says which version was live.
