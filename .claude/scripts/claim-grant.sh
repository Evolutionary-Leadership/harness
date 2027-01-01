#!/usr/bin/env bash
# Answer the requests claim.sh pushed: the half that runs in Actions, from a
# checkout of the pushed commit, under the workflow's token (claim-grant.yml).
#
#   kind: key     the highest key given out + 1, recorded as
#                 claims/key/<KEY>.md. counters/change-key holds the last one.
#                 Without it, and once in a repository whose keys were given
#                 out before they were recorded here, the keys themselves are
#                 looked up: earlier versions started a lost counter at 1 again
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
#
# It is also what keeps the branch itself in order, because it is the one
# writer every repository has after an upgrade: a missing coordination branch
# is created, the texts on it are brought up to date, and a claim whose record
# is on preprod says so. Each happens once; a branch that is in order is not
# touched. `--upkeep` does only that (harness-bootstrap.yml).
set -uo pipefail

UPKEEP_ONLY=""
[ "${1-}" != "--upkeep" ] || UPKEEP_ONLY=1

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
if [ -n "$UPKEEP_ONLY" ]; then
  REQUESTS=()
elif [ "${#REQUESTS[@]}" -eq 0 ]; then
  say "no open request on $SESSION_BRANCH"
  exit 0
fi

SLUG=$(head -n 1 .harness-feature 2>/dev/null | tr -d '[:space:]')
[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]*$ ]] || SLUG=""
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)

WORK=$(mktemp -d "${TMPDIR:-/tmp}/claim-grant.XXXXXX")
cleanup() { git -C "$SOURCE" worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

as_bot() { git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" "$@"; }

PREPROD_NUMBERS=""
# The decision-record numbers on preprod, asked once. Without preprod the
# reader falls back to this checkout, which is the session's and may be older:
# that would reserve a number already taken. So 1 when preprod is not there.
preprod_numbers() {
  [ -z "$PREPROD_NUMBERS" ] || return 0
  git -C "$SOURCE" fetch -q --depth=1 "$REMOTE" "+refs/heads/preprod:refs/remotes/$REMOTE/preprod" 2>/dev/null || return 1
  PREPROD_NUMBERS=$(cd "$SOURCE" && bash "$HERE/coordination.sh" adr-numbers-on-preprod 2>/dev/null)
}

# A text of the branch as preprod has it. Not as this checkout has it: that is
# the session's, and sessions on an older and a newer harness would otherwise
# take turns changing it.
text_on_preprod() { git -C "$SOURCE" show "refs/remotes/$REMOTE/preprod:.claude/coordination/$1" 2>/dev/null; }

# The texts of the branch as harness versions wrote them before they carried
# their marker, by blob id. One of these is the harness's to renew; anything
# else without the marker is a text of the project's own.
WRITTEN_BEFORE="6eb8069ec5b7 1239ccc83d66 f89d04dd1307 4efcd2e8bd23 7692646e3283 ed5ec9f147fb 343237827af7 8a015b09b825 972efdc6cb6e"
MARKER="Kept current by the harness."

# upkeep: runs inside the coordination worktree. Stages what is behind and
# prints what it did; prints nothing on a branch that is in order. What it
# cannot tell it leaves, and never stands in the way of an answer.
upkeep() {
  local text path blob new="$WORK/text" texts="" landed="" heads f n slug
  git -C "$SOURCE" fetch -q --depth=1 "$REMOTE" "+refs/heads/preprod:refs/remotes/$REMOTE/preprod" 2>/dev/null || true
  for text in README.md claims/adr/README.md features/README.md; do
    if ! text_on_preprod "$text" > "$new"; then
      # preprod runs an older harness still: only a branch without the text gets
      # it from here.
      [ ! -f "$text" ] && cp "$HERE/../coordination/$text" "$new" 2>/dev/null || continue
    fi
    if [ -f "$text" ]; then
      cmp -s "$text" "$new" && continue
      blob=$(git hash-object "$text")
      grep -qF "$MARKER" "$text" || [[ " $WRITTEN_BEFORE " == *" ${blob:0:12} "* ]] || continue
    fi
    mkdir -p "$(dirname "$text")"
    cp "$new" "$text" && git add -- "$text" && texts=1
  done
  [ -z "$texts" ] || echo "texts brought up to date"

  # A claim is `landed` once its record is on preprod and nobody works on it
  # any more. One without a state line is an early one and counts as claimed. A
  # claim without the .md ending is one the readers never see.
  local -a open=()
  for f in claims/adr/[0-9][0-9][0-9][0-9] claims/adr/[0-9][0-9][0-9][0-9].md; do
    if [ "${f%.md}" = "$f" ] || grep -q '^state: claimed' "$f" || ! grep -q '^state:' "$f"; then open+=("$f"); fi
  done
  [ "${#open[@]}" -gt 0 ] && preprod_numbers || return 0
  heads=$(git -C "$SOURCE" ls-remote --heads "$REMOTE" 'refs/heads/feature/*' 2>/dev/null) || return 0
  for f in "${open[@]}"; do
    path="${f%.md}.md"
    n=$(basename "$path" .md)
    if [ "$f" != "$path" ]; then
      if [ -e "$path" ]; then git rm -q -- "$f"; landed="$landed $n"; continue; fi
      slug=$(head -n 1 "$f" | tr -d '[:space:]')
      git mv -- "$f" "$path"
      # A record keeps what it says; a bare slug becomes one.
      if [ "$slug" != "---" ]; then
        [[ "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]] || slug=none
        printf -- '---\nnumber: "%s"\ntitle: unknown\nclaimed_by: %s\nbranch: %s\nstate: claimed\n---\n' \
          "$n" "$slug" "feature/$slug" > "$path"
        git add -- "$path"
      fi
      landed="$landed $n"
    fi
    slug=$(field "$path" claimed_by)
    printf '%s\n' "$PREPROD_NUMBERS" | grep -qx "$n" || continue
    ! printf '%s\n' "$heads" | grep -q "refs/heads/feature/$slug\$" || continue
    if grep -q '^state:' "$path"; then
      sed -i 's/^state: claimed.*$/state: landed/' "$path"
    else
      awk '/^---/ && ++fence == 2 { print "state: landed" } { print }' "$path" > "$new" && cp "$new" "$path"
    fi
    git add -- "$path"
    [[ " $landed " == *" $n "* ]] || landed="$landed $n"
  done
  [ -z "$landed" ] || echo "claims brought up to date:$landed"
}

# highest_key <prefix>: the highest number ever given out under it, 0 for
# none. Every place a key leaves its mark is asked, because which of them a
# repository has depends on the harness version that minted it: work item
# titles, branches, and the subjects on preprod where a key stands as the
# harness puts it there. Never running text, where somebody may just mention
# one. In any case, since a prefix used to be taken as typed. Returns 1, with
# what it did find, when the work items cannot be read: then nobody can say
# that the next number is free.
highest_key() {
  local prefix=$1 low=${1,,} page titles all unread=""
  all=$(
    git -C "$SOURCE" ls-remote --heads "$REMOTE" 2>/dev/null | sed -nE "s#.*refs/heads/[a-z]+/$low-([0-9]{1,6})(-.*)?\$#\1#p"
    git -C "$SOURCE" fetch -q --unshallow --filter=blob:none "$REMOTE" "+refs/heads/preprod:refs/remotes/$REMOTE/preprod" 2>/dev/null \
      || git -C "$SOURCE" fetch -q "$REMOTE" "+refs/heads/preprod:refs/remotes/$REMOTE/preprod" 2>/dev/null
    git -C "$SOURCE" log --format=%s "$REMOTE/preprod" 2>/dev/null | sed -nE "s#^(|.*[(/]|[^:]*: )$prefix-([0-9]{1,6})([^0-9].*)?\$#\2#Ip"
  )
  for page in $(seq 1 30); do
    if ! titles=$(gh api "repos/${GITHUB_REPOSITORY:-}/issues?state=all&per_page=100&page=$page" --jq '.[].title' 2>"$WORK/gh.err"); then
      # A repository with its issues switched off has none to read.
      grep -q "HTTP 410" "$WORK/gh.err" || unread=1
      break
    fi
    [ -n "$titles" ] || break
    all="$all
$(printf '%s\n' "$titles" | sed -nE "s/^$prefix-([0-9]{1,6})([^0-9].*)?\$/\1/Ip")"
  done
  printf '%s\n0\n' "$all" | grep -E '^[0-9]+$' | sed 's/^0*\(.\)/\1/' | sort -n | tail -n 1
  [ -z "$unread" ]
}

# answer <request file>: runs inside the coordination worktree. Stages the
# answer and prints what it did; prints nothing when there is nothing to do.
# Returns 1 when the request cannot be answered.
answer() {
  local req=$1 kind id n key prefix found recorded title claimed slug updated age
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
      n=$(tr -d '[:space:]' < counters/change-key 2>/dev/null)
      [[ "$n" =~ ^(|0|[1-9][0-9]*)$ ]] || { say "counters/change-key is not a number; repair it by hand"; return 1; }
      if [ -z "$n" ] || ! compgen -G 'claims/key/*.md' >/dev/null; then
        if found=$(highest_key "$prefix"); then
          [ -n "$n" ] || say "no counters/change-key: continuing after $prefix-$found"
        elif [ -z "$n" ]; then
          say "there is no counter, and the work items cannot be read to see which keys were given out; nothing issued ($(head -n 1 "$WORK/gh.err" 2>/dev/null))"
          return 1
        else
          say "the work items cannot be read, so the counter ($n) is held against branches and merges only ($(head -n 1 "$WORK/gh.err" 2>/dev/null))"
        fi
        [ "$found" -le "${n:-0}" ] || n=$found
      fi
      # The keys recorded on this very branch outrank a counter that is behind.
      recorded=$( { ls claims/key 2>/dev/null; sed -n 's/^key: *//p' features/*.md /dev/null; } | sed -nE 's/^[A-Z][A-Z0-9]*-([1-9][0-9]*)(\.md)?$/\1/Ip' | sort -n | tail -n 1)
      [ "${recorded:-0}" -le "${n:-0}" ] || n=$recorded
      n=$((${n:-0} + 1))
      key="$prefix-$n"
      mkdir -p counters claims/key
      printf '%s' "$n" > counters/change-key
      printf -- '---\nkey: %s\nrequest: %s\nbranch: %s\nauthor: %s\nclaimed_at: %s\n---\n' \
        "$key" "$id" "$SESSION_BRANCH" "$(field "$req" asked_by)" "$NOW" > "claims/key/$key.md"
      git add -- counters/change-key "claims/key/$key.md"
      echo "mint $key"
      ;;
    adr)
      title=$(field "$req" title)
      preprod_numbers || { say "cannot read preprod, so the next decision-record number is not known"; return 1; }
      claimed=$(ls claims/adr 2>/dev/null)
      n=$(bash "$HERE/coordination.sh" next-adr "$PREPROD_NUMBERS" "$claimed")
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
  HEADS=$(git ls-remote --heads "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null) || { say "cannot reach $REMOTE; nothing answered"; exit 1; }
  if [ -n "$HEADS" ]; then
    git fetch -q "$REMOTE" "$BRANCH" 2>/dev/null || { say "cannot fetch $BRANCH; nothing answered"; exit 1; }
    TIP=$(git rev-parse FETCH_HEAD)
    DONE=""
  else
    # An orphan: a commit without a parent, on a tree without a file.
    TIP=$(as_bot commit-tree "$(git hash-object -w -t tree /dev/null)" -m "chore: initialise the coordination branch") || exit 1
    DONE="created $BRANCH"
  fi
  git worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true
  git worktree add -q --detach "$WORK/tree" "$TIP" >/dev/null 2>&1 || { say "cannot check out $BRANCH"; exit 1; }
  FAILED=""
  cd "$WORK/tree" || exit 1
  while IFS= read -r line; do
    [ -z "$line" ] || DONE="$DONE${DONE:+, }$line"
  done < <(upkeep)
  for req in ${REQUESTS[@]+"${REQUESTS[@]}"}; do
    line=$(answer "$req") || FAILED=1
    [ -z "$line" ] || DONE="$DONE${DONE:+, }$line"
  done
  if [ -z "$DONE" ]; then
    cd "$SOURCE" || exit 1
    if [ -n "$UPKEEP_ONLY" ]; then say "$BRANCH is in order"; else say "nothing left to answer"; fi
    [ -z "$FAILED" ]; exit
  fi
  WHY="nothing to commit"
  if as_bot commit -q -m "coordination: $DONE" ${UPKEEP_ONLY:+-m "Upkeep."} ${REQUESTS[0]:+-m "Asked on $SESSION_BRANCH."} &&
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
