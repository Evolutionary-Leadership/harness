#!/usr/bin/env bash
# Answer the requests claim.sh pushed: the half that runs in Actions, from a
# checkout of the pushed commit, under the workflow's token (claim-grant.yml).
#
#   kind: key     counters/change-key + 1, recorded as claims/key/<KEY>.md
#   kind: adr     max(numbers on preprod, numbers claimed) + 1, recorded as
#                 claims/adr/<NUMBER>.md
#   kind: sweep   features/<slug>.md goes, when no feature/<slug> is left and
#                 the record is over a day old
#
# Every record carries the request's id, which is how the session finds its
# answer and why answering twice spends one number. The write is a plain git
# push, and that push is the compare-and-swap: when another writer moved the
# branch it is refused, and the numbers are worked out again from the new
# tip. Exit 1 when a request could not be answered, so it shows as a red run.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BRANCH="${COORDINATION_BRANCH:-coordination}"
REMOTE="${COORDINATION_REMOTE:-origin}"
SESSION_BRANCH="${JOB_BRANCH:-${GITHUB_REF_NAME:-$(git branch --show-current 2>/dev/null)}}"
ATTEMPTS="${CLAIM_GRANT_ATTEMPTS:-8}"
SOURCE=$(pwd)
DAY=86400

say() { echo "claim-grant: $*" >&2; }
field() { sed -n "s/^$2: *//p" "$1" 2>/dev/null | head -n 1 | tr -d '\r'; }

shopt -s nullglob
REQUESTS=("$SOURCE"/.harness/claims/*.md)
[ "${#REQUESTS[@]}" -gt 0 ] || { say "no open request on $SESSION_BRANCH"; exit 0; }

SLUG=$(head -n 1 .harness-feature 2>/dev/null | tr -d '[:space:]')
[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]*$ ]] || SLUG=""
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)

WORK=$(mktemp -d "${TMPDIR:-/tmp}/claim-grant.XXXXXX")
cleanup() { git -C "$SOURCE" worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

# answer <request file>: runs inside the coordination worktree. Stages the
# answer and prints what it did; prints nothing when there is nothing to do.
# Returns 1 when the request cannot be answered.
answer() {
  local req=$1 kind id n key prefix title on_preprod claimed slug updated age
  kind=$(field "$req" kind)
  id=$(field "$req" request)
  [[ "$id" =~ ^[0-9a-f]{16}$ ]] || { say "$(basename "$req") carries no request id"; return 1; }
  [ "$(field "$req" branch)" = "$SESSION_BRANCH" ] || { say "$(basename "$req") was not asked on $SESSION_BRANCH; left alone"; return 0; }
  if [ -d claims ] && grep -rqx "request: $id" claims; then return 0; fi
  case "$kind" in
    key)
      # The prefix the session checked and asked with, not the one in the
      # pushed .harness-version: an uncommitted edit makes them differ.
      prefix=$(field "$req" prefix)
      [[ "$prefix" =~ ^[A-Z][A-Z0-9]*$ ]] || { say "a key is asked for without a usable prefix ('$prefix')"; return 1; }
      n=0
      [ ! -f counters/change-key ] || n=$(tr -d '[:space:]' < counters/change-key)
      [[ "$n" =~ ^(0|[1-9][0-9]*)$ ]] || { say "counters/change-key is not a number; repair it by hand"; return 1; }
      n=$((n + 1))
      key="$prefix-$n"
      [ ! -e "claims/key/$key.md" ] || { say "$key is already recorded while the counter is behind it; repair counters/change-key by hand"; return 1; }
      mkdir -p counters claims/key
      printf '%s' "$n" > counters/change-key
      printf -- '---\nkey: %s\nrequest: %s\nbranch: %s\nauthor: %s\nclaimed_at: %s\n---\n' \
        "$key" "$id" "$SESSION_BRANCH" "$(field "$req" asked_by)" "$NOW" > "claims/key/$key.md"
      git add -- counters/change-key "claims/key/$key.md"
      echo "mint $key"
      ;;
    adr)
      title=$(field "$req" title)
      # Without preprod the reader falls back to this checkout, which is the
      # session's and may be older: that would reserve a number already taken.
      git -C "$SOURCE" fetch -q --depth=1 "$REMOTE" "+refs/heads/preprod:refs/remotes/$REMOTE/preprod" 2>/dev/null \
        || { say "cannot read preprod, so the next decision-record number is not known"; return 1; }
      on_preprod=$(cd "$SOURCE" && bash "$HERE/coordination.sh" adr-numbers-on-preprod 2>/dev/null)
      claimed=$(ls claims/adr 2>/dev/null)
      n=$(bash "$HERE/coordination.sh" next-adr "$on_preprod" "$claimed")
      [[ "$n" =~ ^[0-9]{4}$ ]] || { say "cannot work out the next decision-record number"; return 1; }
      mkdir -p claims/adr
      printf -- '---\nnumber: "%s"\ntitle: %s\nclaimed_by: %s\nbranch: %s\nauthor: %s\nclaimed_at: %s\nrequest: %s\nstate: claimed\n---\n' \
        "$n" "$title" "${SLUG:-none}" "${SLUG:+feature/}${SLUG:-none}" "$(field "$req" asked_by)" "$NOW" "$id" > "claims/adr/$n.md"
      git add -- "claims/adr/$n.md"
      echo "claim ADR $n"
      ;;
    sweep)
      slug=$(field "$req" slug)
      [[ "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { say "a sweep names no feature"; return 1; }
      [ -f "features/$slug.md" ] || return 0
      # The two halves of "stale", asked here rather than trusted from the
      # session: it may have read both minutes ago. An unreadable remote or
      # date keeps the record.
      local heads
      heads=$(git -C "$SOURCE" ls-remote --heads "$REMOTE" "refs/heads/feature/$slug") || return 1
      [ -z "$heads" ] || { say "feature/$slug still exists; its record stays"; return 0; }
      updated=$(date -u -d "$(field "features/$slug.md" updated_at)" +%s 2>/dev/null) || { say "features/$slug.md carries no readable date; it stays"; return 0; }
      age=$(( $(date -u +%s) - updated ))
      [ "$age" -gt "$DAY" ] || { say "features/$slug.md is younger than a day; it stays"; return 0; }
      git rm -q -- "features/$slug.md"
      echo "sweep $slug"
      ;;
    *) say "$(basename "$req") asks for '$kind', which is nothing this answers"; return 1 ;;
  esac
}

for attempt in $(seq 1 "$ATTEMPTS"); do
  git fetch -q "$REMOTE" "$BRANCH" 2>/dev/null || { say "cannot fetch $BRANCH; nothing answered"; exit 1; }
  git worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true
  git worktree add -q --detach "$WORK/tree" FETCH_HEAD >/dev/null 2>&1 || { say "cannot check out $BRANCH"; exit 1; }
  FAILED=""
  DONE=""
  cd "$WORK/tree" || exit 1
  for req in "${REQUESTS[@]}"; do
    line=$(answer "$req") || FAILED=1
    [ -z "$line" ] || DONE="$DONE${DONE:+, }$line"
  done
  if [ -z "$DONE" ]; then
    cd "$SOURCE" || exit 1
    say "nothing left to answer"
    [ -z "$FAILED" ]; exit
  fi
  if git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
      commit -q -m "coordination: $DONE" -m "Asked on $SESSION_BRANCH." &&
    WHY=$(git push -q "$REMOTE" "HEAD:refs/heads/$BRANCH" 2>&1); then
    cd "$SOURCE" || exit 1
    say "$DONE"
    [ -z "$FAILED" ]; exit
  fi
  cd "$SOURCE" || exit 1
  # Usually another writer was first; a protected branch reads differently.
  say "push to $BRANCH refused (attempt $attempt of $ATTEMPTS): $(printf '%s\n' "$WHY" | grep -v '^hint:' | sed '/^[[:space:]]*$/d' | tail -n 1)"
  sleep "$attempt"
done
say "could not write to $BRANCH after $ATTEMPTS attempts; nothing answered"
exit 1
