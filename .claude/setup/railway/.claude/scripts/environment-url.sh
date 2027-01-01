#!/usr/bin/env bash
# The address of production or preprod, from the one place every checkout has.
#
#   environment-url.sh production|preprod
#
# It is a line in .harness-version, `production-url:` or `preprod-url:`, which
# the bootstrap writes and /harness-upgrade adds to an older project. Before
# that the only copy was the body of the bootstrap's cleanup commit on
# preprod, and a cloud session works in a shallow clone, where that commit is
# not there: a release then had no address to check production at.
#
# The commit is still the fallback. Where the clone is shallow and the line is
# missing, the history of preprod is fetched once to find it.
#
# Stdout: the URL and nothing else, exit 0. Not known: one line on stderr that
# says how to record it, exit 1. Exit 2: usage. Exit 3: here is the address,
# and Railway has no app running there. The app can be down, or the environment
# was renamed and has another address since; stderr says so, and the caller goes
# on with what it got.
set -uo pipefail

case "${1-}" in
  production) KEY=production-url; IN_HISTORY='production-url' ;;
  # A project set up before that branch got its present name has the older key.
  preprod) KEY=preprod-url; IN_HISTORY='(preprod|dev)-url' ;;
  *) echo "usage: environment-url.sh production|preprod" >&2; exit 2 ;;
esac
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" || exit 1

# The bootstrap writes `(unknown)` when Railway gave it no domain.
url_only() { tr -d '\r' | sed -nE 's#^(https?://[^[:space:]]+)[[:space:]]*$#\1#p' | head -n 1; }

# Railway's own 404, for an address where no app runs. An app that answers 404
# itself does not carry this header, and a 502 with it is an app that is there.
gone() {
  curl -sS -m 10 -o /dev/null -D - "$1" 2>/dev/null | tr -d '\r' |
    awk 'tolower($0) ~ /^http\/[0-9.]+ / { code = $2 } tolower($0) ~ /^x-railway-fallback: *true/ { own = 1 } END { exit !(own && code == 404) }'
}

URL=$(sed -n "s/^$KEY: *//p" .harness-version 2>/dev/null | tail -n 1 | url_only)
from_history() { git log "$1" --format=%B 2>/dev/null | grep -E "^$IN_HISTORY: " | sed 's/^[a-z-]*: *//' | url_only; }

if [ -z "$URL" ]; then
  REF=HEAD
  git rev-parse -q --verify refs/remotes/origin/preprod >/dev/null 2>&1 && REF=origin/preprod
  URL=$(from_history "$REF")
  if [ -z "$URL" ] && [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = true ]; then
    git fetch -q --unshallow origin "+refs/heads/preprod:refs/remotes/origin/preprod" 2>/dev/null || true
    URL=$(from_history origin/preprod)
  fi
fi

if [ -z "$URL" ]; then
  echo "environment-url: the address of $1 is not recorded. Add the line '$KEY: https://...' to .harness-version; Railway shows it on the app service, under Settings, Networking." >&2
  exit 1
fi
printf '%s\n' "$URL"
if gone "$URL"; then
  echo "environment-url: Railway has no app running at $URL. Is it down? Or was the environment renamed? Then it has another address: Railway shows it on the app service, under Settings, Networking. Write it as '$KEY: https://...' in .harness-version." >&2
  exit 3
fi
