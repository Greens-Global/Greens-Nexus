#!/usr/bin/env bash
# Upload every built asset to the R2 archive (.github/workflows/archive-assets.yml,
# which says why it exists). Needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
# and BUCKET.
#
#   bash scripts/archive-assets.sh dist/assets
#
# Each file is tried ARCHIVE_TRIES times, waiting longer each time: Cloudflare
# answers a 5xx or "slow down" now and then, and one of those must not cost the
# rest. A file that still will not go is named, the others go on, and the step
# fails at the end so somebody knows. Three at a time: one by one took 20-25
# minutes, and Cloudflare allows an account 1,200 calls in 5 minutes. After ten
# files that would not go it stops: Cloudflare is down, not busy.
set -uo pipefail
DIR="${1:?the folder of built assets}"
export ARCHIVE_TRIES="${ARCHIVE_TRIES:-5}" ARCHIVE_WAIT="${ARCHIVE_WAIT:-20}" WRANGLER="${WRANGLER:-npx wrangler@4}"
: "${BUCKET:?BUCKET is not set}"
FAILED=$(mktemp); export FAILED
trap 'rm -f "$FAILED"' EXIT

put() {
  local f="$1" key ct try out
  key="assets/$(basename "$f")"
  case "$f" in
    *.js)    ct="application/javascript" ;;
    *.css)   ct="text/css" ;;
    *.svg)   ct="image/svg+xml" ;;
    *.json)  ct="application/json" ;;
    *.woff2) ct="font/woff2" ;;
    *.woff)  ct="font/woff" ;;
    *.map)   ct="application/json" ;;
    *)       ct="application/octet-stream" ;;
  esac
  for ((try = 1; try <= ARCHIVE_TRIES; try++)); do
    # The content-type MUST be stored: the Function replays it via
    # writeHttpMetadata, and a module served as text/plain is rejected by the
    # browser exactly like the HTML poison we are guarding against.
    if out=$($WRANGLER r2 object put "$BUCKET/$key" --file "$f" --content-type "$ct" \
        --cache-control "public, max-age=31536000, immutable" --remote 2>&1); then
      # The key is logged: these names must match what Pages built, and a
      # silent upload leaves no way to check that afterwards.
      echo "  $key"
      return 0
    fi
    [ "$try" -lt "$ARCHIVE_TRIES" ] && sleep $((ARCHIVE_WAIT * try))
  done
  echo "::error::not archived after $ARCHIVE_TRIES tries: $key - $(printf '%s' "$out" | grep -iE 'error|[45][0-9][0-9]' | head -1 | cut -c1-200)"
  echo "$key" >> "$FAILED"
  [ "$(wc -l < "$FAILED")" -ge 10 ] && return 255     # 255 tells xargs to stop
  return 1
}
export -f put

total=$(find "$DIR" -maxdepth 1 -type f | wc -l)
if [ "$total" -eq 0 ]; then echo "::error::no built assets in $DIR"; exit 1; fi
# The first alone: it downloads wrangler, which three at once would each do.
first=$(find "$DIR" -maxdepth 1 -type f | sort | head -1)
failed=0
put "$first" || failed=1
find "$DIR" -maxdepth 1 -type f ! -path "$first" -print0 | sort -z | xargs -0 -r -P 3 -I{} bash -c 'put "$1"' _ {} || failed=1
if [ "$failed" -ne 0 ]; then echo "some assets were not archived - run this job again"; exit 1; fi
echo "archived $total asset(s) to $BUCKET"
