#!/usr/bin/env bash
# What somebody starting work here should hear in passing: at most one line per
# subject, and nothing where there is nothing to say.
#
#   - a newer version of the harness, and whether something in between asks for
#     work by hand ("Breaking" in its release notes);
#   - hooks of the harness that .claude/settings.json still wires as an older
#     version did, which an upgrade does not change (harness-hooks.mjs);
#   - an open issue about known vulnerabilities (advisories.mjs).
#
# /feature, /status and /getting-started run it. A script and not a hook,
# because in a session with several repositories the hooks of most of them do
# not run. It holds nothing up: it always ends well, the three questions are
# asked at the same time, each with a limit of a few seconds, and the version
# line is simply not there when it could not be found out. The vulnerabilities
# line says when it could not be, because silence there would read as "none".
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" || exit 0
value() { sed -n "s/^$1:[[:space:]]*//p" .harness-version 2>/dev/null | tr -d '\r' | tail -n 1 | tr -d '[:space:]'; }

# `timeout`, also where there is none (macOS).
limit() {
  local seconds=$1 pid dog code
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$seconds" "$@"
    return
  fi
  "$@" &
  pid=$!
  (sleep "$seconds"; kill "$pid") >/dev/null 2>&1 &
  dog=$!
  wait "$pid"
  code=$?
  kill "$dog" 2>/dev/null
  return "$code"
}

newer_harness() {
  local now repo url tags last dir notes breaking v
  now=$(value version)
  repo=$(value repo)
  [[ "$now" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$repo" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || return 0
  url="${HARNESS_TEMPLATE_URL:-https://github.com/$repo}"
  tags=$(GIT_TERMINAL_PROMPT=0 limit 4 git ls-remote --tags --refs "$url" 2>/dev/null) || return 0
  last=$(printf '%s\n' "$tags" | sed -nE 's#.*refs/tags/v([0-9]+\.[0-9]+\.[0-9]+)$#\1#p' | sort -V | tail -n 1)
  [ -n "$last" ] && [ "$last" != "$now" ] || return 0
  [ "$(printf '%s\n%s\n' "$now" "$last" | sort -V | tail -n 1)" = "$last" ] || return 0

  # The release notes travel in the published tree. Not being able to read them
  # is said, since "nothing breaking" would be a guess.
  notes="what it asks of you could not be looked up"
  dir=$(mktemp -d)
  if GIT_TERMINAL_PROMPT=0 limit 4 git clone -q --depth=1 --filter=blob:none --no-checkout -b "v$last" "$url" "$dir/t" 2>/dev/null &&
    git -C "$dir/t" sparse-checkout set --no-cone '/.claude/setup/release-notes/*' 2>/dev/null &&
    GIT_TERMINAL_PROMPT=0 limit 3 git -C "$dir/t" checkout -q 2>/dev/null && [ -d "$dir/t/.claude/setup/release-notes" ]; then
    breaking=""
    for v in $(cd "$dir/t/.claude/setup/release-notes" && ls -- *.md 2>/dev/null | sed -nE 's/^([0-9]+\.[0-9]+\.[0-9]+)\.md$/\1/p' | sort -V); do
      [ "$v" != "$now" ] && [ "$(printf '%s\n%s\n' "$now" "$v" | sort -V | tail -n 1)" = "$v" ] || continue
      ! grep -q '^### Breaking' "$dir/t/.claude/setup/release-notes/$v.md" || breaking="$breaking${breaking:+, }$v"
    done
    notes="nothing under Breaking"
    [ -z "$breaking" ] || notes="something under Breaking in $breaking"
  fi
  rm -rf "$dir"
  echo "harness: $last is out and this repository runs $now ($notes). /harness-upgrade brings it here."
}

SAID=$(mktemp -d)
trap 'rm -rf "$SAID"' EXIT
newer_harness >"$SAID/1" 2>/dev/null &
limit 5 node "$HERE/harness-hooks.mjs" check >"$SAID/2" 2>/dev/null &
# This one gives up by itself after five seconds, and says so.
limit 9 node "$HERE/advisories.mjs" open >"$SAID/3" 2>/dev/null &
wait
cat "$SAID/1" "$SAID/2" "$SAID/3"
exit 0
