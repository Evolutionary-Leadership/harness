#!/usr/bin/env bash
set -euo pipefail

# Verify that a Railway environment is serving the code that was just
# pushed, not merely answering HTTP.
#
# The app bakes RAILWAY_GIT_COMMIT_SHA into the x-harness-sha response
# header (starter: server.js middleware; foundation: next.config.ts
# headers()). The sha that DEPLOYS is the tip of feature/<name>: the
# GitHub Action merges the claude/ push into the feature branch, so the
# deployed commit is that merge commit, never the local HEAD. This
# script therefore compares the served header against the freshly
# fetched feature-branch tip, re-fetching every attempt in case the
# merge lands mid-poll.
#
# That tip counts only once it contains what this session pushed. Until the
# Action has merged the push, the tip is the previous one, which is of course
# live already: comparing against it says "verified" about the wrong code.
#
# Usage:
#   .claude/scripts/verify-deploy.sh                      # feature flow: derive branch, resolve URL
#   .claude/scripts/verify-deploy.sh preprod              # after /to-preprod: the merge that carries
#                                                         # what this session pushed
#   .claude/scripts/verify-deploy.sh production <sha>     # its URL comes from environment-url.sh
#   .claude/scripts/verify-deploy.sh preprod <sha>
#   .claude/scripts/verify-deploy.sh <url> <sha> [<env>]  # explicit target; <env> is the Railway
#                                                         # environment: production, preprod, or
#                                                         # a feature name
#
# Output (stdout, stable lines for the calling skill):
#   deploy-verified: <url> sha=<short>
#   deploy-equivalent: <url> serving=<short> expected=<short>
#   deploy-pending: <url> serving=<short|none> reason=<word>
#       not-merged          the Action has not merged this session's push yet,
#                           into the feature branch or, for preprod, into that
#       not-live            merged, and the environment serves an older commit
#       watch-paths-unseen  as not-live, but whether a deploy is due at all
#                           cannot be seen from here
# Progress goes to stderr. Exit 0 with every verdict, so callers never
# hard-fail. Exit 2, and no verdict, when the call names nothing to check: a
# sha without an address used to fall back to the feature environment and
# report on that.
#
# EQUIVALENCE. Railway rebuilds only when a changed path matches a watch path
# of the service. A change confined to .claude/ or docs/ matches none of them,
# so the environment goes on serving the previous commit and a sha compare
# waits forever for a deploy that will never happen. That is not a pending
# deploy: the running build is the build the expected commit would produce. So
# when the served commit and the expected one differ in NO watched path, this
# reports deploy-equivalent instead of polling out, and the caller may treat
# it as verified.
#
# The watch paths are the ones RAILWAY holds, never the ones in railway.json:
# Railway does not read that file any more, so it says what somebody wanted
# and not what happens. Two ways to know them, and no third:
#
#   1. Ask Railway (railway-settings.mjs), where its token is: in Actions.
#   2. In a session, which has no token, take over the answer of the one that
#      asked: verify-deploy.yml leaves it as the commit status
#      deploy/<environment> on the expected commit.
#
# When neither answers, the verdict is deploy-pending with
# reason=watch-paths-unseen. It is never equivalence. One difference needs no
# watch paths at all: the harness's own state (.harness/ and its signal files)
# is in no build, whatever Railway watches. A push of a feature context moves
# the tip and provisions nothing, so no workflow leaves a status on it. A change to railway.json
# alone is equivalent like any other unwatched file: it alters no build, and
# whether the running deployment started with the right command is asked of
# the deployment itself (railway-settings.mjs started, in verify-deploy.yml).
#
# Equivalence is a claim about two commits producing the same build. It is
# never a way to skip the check: no answer, no served sha, no watch paths, or
# a commit git cannot resolve all stay pending.

# x 15s = 8 minutes; a first push provisions a whole environment. Both are
# overridable so the poll can be exercised in a test without waiting it out.
ATTEMPTS="${VERIFY_DEPLOY_ATTEMPTS:-32}"
INTERVAL="${VERIFY_DEPLOY_INTERVAL:-15}"

URL="${1:-}"
EXPECTED="${2:-}"
ENVIRONMENT="${3:-}"
# The branch whose tip should be live, when no sha was given.
FEATURE_BRANCH=""

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
# The feature name and every path below are read from the root of the checkout.
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)"

if [[ -z "$URL" && -n "$EXPECTED" ]]; then
  echo "verify-deploy: a sha ($EXPECTED) but no address to check it at. Name the environment (production or preprod) or pass its URL." >&2
  exit 2
fi
if [[ "$URL" == production || "$URL" == preprod ]]; then
  ENVIRONMENT="$URL"
  if [[ -z "$EXPECTED" && "$ENVIRONMENT" == production ]]; then
    echo "verify-deploy: $ENVIRONMENT needs the sha that should be live." >&2
    exit 2
  fi
  FOUND=0
  URL=$(bash "$SCRIPT_DIR/environment-url.sh" "$ENVIRONMENT") || FOUND=$?
  # 3: an address where Railway has nothing running, already said on stderr. It
  # is still the one to check, and then it is not live.
  if [[ "$FOUND" != 0 && "$FOUND" != 3 ]]; then
    echo "verify-deploy: the address of $ENVIRONMENT is not known here, so nothing was checked." >&2
    exit 2
  fi
fi

# What this session pushed: the newest commit the Action merges. It ignores a
# push of nothing but these paths, so such a commit travels only with the next
# one. The remote-tracking ref says what was pushed, also after the Action
# deleted the branch on GitHub. A `git fetch --prune` takes that ref away; then
# the remote is asked, and a branch that is gone there too was merged or never
# pushed, so there is nothing to wait for. Said, because HEAD may hold more.
pushed_commit() {
  local tip
  tip=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null) \
    || tip=$(git ls-remote --heads origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
  if [[ -z "$tip" ]]; then
    echo "verify-deploy: $BRANCH is not on GitHub, so this is about what was merged before. Commits that were never pushed are not in it." >&2
    return 0
  fi
  git log -1 --format=%H "$tip" -- ':/' ':(top,exclude).harness/journey' \
    ':(top,exclude).harness/claims' ':(top,exclude).pr-description.md' 2>/dev/null || true
}

PUSHED=""
BRANCH=$(git branch --show-current 2>/dev/null || echo "")
if [[ -n "$URL" && -z "$EXPECTED" ]]; then
  if [[ "$ENVIRONMENT" != preprod ]]; then
    echo "verify-deploy: an address but no sha that should be live there." >&2
    exit 2
  fi
  FEATURE_BRANCH=preprod
  [[ "$BRANCH" == claude/* ]] && PUSHED=$(pushed_commit)
elif [[ -z "$URL" ]]; then
  if [[ ! "$BRANCH" == claude/* ]]; then
    echo "Not on a claude/ branch and no URL argument given." >&2
    echo "Usage: $0 [<url> <sha> [<environment>]]" >&2
    exit 0
  fi
  FEATURE_NAME=$(bash "$SCRIPT_DIR/resolve-feature-name.sh" "$BRANCH")
  FEATURE_BRANCH="feature/$FEATURE_NAME"
  ENVIRONMENT="$FEATURE_NAME"
  PUSHED=$(pushed_commit)
  URL=$(bash "$SCRIPT_DIR/get-railway-url.sh" "$FEATURE_BRANCH" --wait)
  if [[ -z "$URL" ]]; then
    echo "deploy-pending: (no-url) serving=none reason=not-live"
    exit 0
  fi
fi

expected_sha() {
  if [[ -n "$EXPECTED" ]]; then
    echo "$EXPECTED"
    return
  fi
  # Spelled out: a single-branch clone tracks no other branch by itself.
  git fetch -q origin "+refs/heads/$FEATURE_BRANCH:refs/remotes/origin/$FEATURE_BRANCH" 2>/dev/null || true
  git rev-parse -q --verify "refs/remotes/origin/$FEATURE_BRANCH" 2>/dev/null || echo ""
}

# Does the feature branch carry this session's push? Always true for an
# explicit target, where the caller named the commit.
merged() {
  [[ -z "$PUSHED" ]] || git merge-base --is-ancestor "$PUSHED" "$1" 2>/dev/null
}

# Prefix-tolerant compare: either side may be the short form.
sha_match() {
  local a="$1" b="$2"
  [[ -n "$a" && -n "$b" ]] || return 1
  [[ "$a" == "$b"* || "$b" == "$a"* ]]
}

# The watch paths Railway holds for this environment, one per line. Non-zero
# when they cannot be seen from here; nothing printed means it holds none.
railway_watch_patterns() {
  [[ -n "$ENVIRONMENT" && -n "${RAILWAY_ACCOUNT_TOKEN:-}" && -n "${RAILWAY_PROJECT_ID:-}" ]] || return 1
  node "$SCRIPT_DIR/railway-settings.mjs" watch-patterns --environment="$ENVIRONMENT"
}

# What verify-deploy.yml, which does hold the token, said about the expected
# commit: the description of its commit status when that status is a success.
# Prints nothing while it is still looking, and nothing when it cannot be read.
status_verdict() {
  local context repo
  [[ -n "$ENVIRONMENT" ]] || return 0
  command -v gh >/dev/null 2>&1 || return 0
  case "$ENVIRONMENT" in
    production | preprod) context="deploy/$ENVIRONMENT" ;;
    *) context="deploy/preview" ;;
  esac
  repo=$(git remote get-url origin 2>/dev/null | sed -e 's#/*$##' -e 's#\.git$##' | tr ':' '/' \
    | awk -F/ 'NF >= 2 { print $(NF-1) "/" $NF }')
  [[ "$repo" == */* ]] || return 0
  gh api "repos/$repo/commits/$1/status" \
    --jq ".statuses[] | select(.context == \"$context\" and .state == \"success\") | .description" 2>/dev/null \
    | head -n1 || true
}

# A commit git cannot resolve cannot be diffed. Try one fetch (the feature
# branch too, since its merge commit is what a feature environment serves),
# then give up.
both_here() {
  local sha
  for sha in "$1" "$2"; do
    if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
      git fetch -q origin main preprod ${FEATURE_BRANCH:+"$FEATURE_BRANCH"} 2>/dev/null || true
      git cat-file -e "$sha^{commit}" 2>/dev/null || return 1
    fi
  done
}

# Do two commits differ in nothing but the harness's own state? Non-zero when
# they differ in more, and when that cannot be told.
only_harness_state() {
  local rest
  both_here "$1" "$2" || return 1
  rest=$(git diff --name-only "$1" "$2" -- ':/' ':(top,exclude).harness' ':(top,exclude).harness-feature' \
    ':(top,exclude).railway-url' ':(top,exclude).pr-description.md' \
    ':(top,exclude).release-description.md' 2>/dev/null) || return 1
  [[ -z "$rest" ]]
}

# Every path that differs between two commits, filtered to the watch paths
# given as the third argument, one per line. Prints nothing when the two
# builds are equivalent; prints the offending paths otherwise. Returns
# non-zero when the question cannot be answered, which is never equivalence.
watched_diff() {
  local got="$1" want="$2" pattern
  local -a patterns=()
  while IFS= read -r pattern; do
    [[ -z "$pattern" ]] || patterns+=("$pattern")
  done <<< "$3"
  # No watch paths means every change rebuilds: never equivalent.
  [[ ${#patterns[@]} -gt 0 ]] || return 1
  both_here "$got" "$want" || return 1

  # Railway matches the way .gitignore does; git's :(glob) does not. Spelled
  # out here, and where the two could differ, as more watched, never less:
  # a pattern without a slash matches at any depth, and a pattern that names a
  # folder covers what is in it.
  local -a spec=()
  local plain
  for pattern in "${patterns[@]}"; do
    # A negation would reach git as a literal path and silently WIDEN
    # equivalence, which is the one direction this must never fail in.
    [[ "$pattern" == !* ]] && return 1
    plain="${pattern#/}"
    plain="${plain%/}"
    [[ -n "$plain" ]] || return 1
    spec+=(":(glob)$plain" ":(glob)$plain/**")
    [[ "$pattern" == /* || "$plain" == */* ]] || spec+=(":(glob)**/$plain" ":(glob)**/$plain/**")
  done

  git diff --name-only "$got" "$want" -- "${spec[@]}" 2>/dev/null || return 1
}

SEEN="none"
REASON="not-live"
# The watch paths are asked for when first needed and kept: they do not change
# while this polls, and a Railway that hangs must not stretch the poll. Two
# tries in all.
ASKS=0
PATTERNS=""
PATTERNS_KNOWN=false
for i in $(seq 1 "$ATTEMPTS"); do
  WANT=$(expected_sha)
  HDRS=$(curl -sfI --max-time 10 "$URL" 2>/dev/null || true)
  if [[ -n "$HDRS" ]] && echo "$HDRS" | grep -qi '^x-harness: live'; then
    GOT=$(echo "$HDRS" | grep -i '^x-harness-sha:' | awk '{print $2}' | tr -d '\r' || true)
    [[ -n "$GOT" ]] && SEEN="$GOT"
  fi
  REASON="not-live"
  if ! merged "$WANT"; then
    REASON="not-merged"
  elif [[ -n "$HDRS" ]] && echo "$HDRS" | grep -qi '^x-harness: live'; then
    if sha_match "$GOT" "$WANT"; then
      echo "deploy-verified: $URL sha=${GOT:0:7}"
      exit 0
    fi
    if [[ -n "$GOT" && -n "$WANT" ]]; then
      if only_harness_state "$GOT" "$WANT"; then
        echo "deploy-equivalent: $URL serving=${GOT:0:7} expected=${WANT:0:7}"
        exit 0
      fi
      if [[ "$PATTERNS_KNOWN" == false ]] && (( ASKS < 2 )); then
        ASKS=$((ASKS + 1))
        if PATTERNS=$(railway_watch_patterns); then PATTERNS_KNOWN=true; fi
      fi
      if [[ "$PATTERNS_KNOWN" == true ]]; then
        if DIFFERS=$(watched_diff "$GOT" "$WANT" "$PATTERNS") && [[ -z "$DIFFERS" ]]; then
          echo "deploy-equivalent: $URL serving=${GOT:0:7} expected=${WANT:0:7}"
          exit 0
        fi
      else
        REASON="watch-paths-unseen"
        if [[ "$(status_verdict "$WANT")" == deploy-equivalent:* ]]; then
          echo "deploy-equivalent: $URL serving=${GOT:0:7} expected=${WANT:0:7}"
          exit 0
        fi
      fi
    fi
  fi
  if (( i % 4 == 0 )); then
    echo "Still waiting for the deploy ($(( i * INTERVAL ))s elapsed; serving: ${SEEN:0:7}; $REASON)..." >&2
  fi
  if (( i < ATTEMPTS )); then sleep "$INTERVAL"; fi
done

echo "deploy-pending: $URL serving=${SEEN:0:7} reason=$REASON"
exit 0
