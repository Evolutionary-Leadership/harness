#!/usr/bin/env bash
# Ask for a number that must be unique across every session: a change key, or
# a decision-record number. Also asks for a stale touched-set record to go.
#
# The registers live on the coordination branch, and a session cannot write
# there by any route it can rely on. In a cloud session the git proxy refuses
# a push outside the session's own claude/ branch and the API proxy refuses
# every contents write, while the GitHub MCP tools carry another name in each
# environment or are absent. The one write every session has is a push of its
# own branch, so that is what this uses: the request is a small file under
# .harness/claims/, committed and pushed, and claim-grant.yml answers it on
# coordination under the workflow's token (claim-grant.sh). One call, the
# same inside a sandbox and out of it, 20 to 60 seconds.
#
# The request leaves the branch again as soon as it is answered, so nothing
# of it reaches a pull request and nobody can pick the answer up twice. The
# path is ignored by the check and
# feature-merge workflows: a push that carries only a request starts the
# grant and nothing else.
set -uo pipefail

BRANCH="${COORDINATION_BRANCH:-coordination}"
REMOTE="${COORDINATION_REMOTE:-origin}"
DIR=".harness/claims"
# A runner usually answers within half a minute. The wait is bounded, and
# shorter than the two minutes a tool call gets by default. Running the command
# again after no answer picks the same request up, so a slow one costs no
# second number.
WAIT="${CLAIM_WAIT_SECONDS:-100}"
POLL="${CLAIM_POLL_SECONDS:-5}"

usage() {
  cat >&2 <<'USAGE'
usage: claim.sh <command>

  key               Print a new change key, <PREFIX>-<n>, on stdout. The
                    prefix is the change-prefix: line of .harness-version.
  adr "<title>"     Print the reserved decision-record number, four digits.
  sweep <slug>...   Ask for features/<slug>.md to be removed. Not waited for:
                    the grant refuses while feature/<slug> exists or the
                    record is younger than a day.

Exit 0: the number is on stdout and nothing else is; it is yours, and running
the command again asks for another. Exit 1: no number was issued, one line on
stderr says why, the caller must not make one up, and running it again asks
the same question. Exit 2: usage.
USAGE
}

fail() { echo "claim: $*" >&2; exit 1; }

field() { sed -n "s/^$2: *//p" "$1" 2>/dev/null | head -n 1 | tr -d '\r'; }

# Commit the claims directory alone, whatever else is staged, as whoever the
# session is (the identity fallback journey.sh uses).
commit_claims() {
  local -a ident=()
  if ! git var GIT_AUTHOR_IDENT >/dev/null 2>&1 || ! git var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
    ident=(-c user.name=Claude -c user.email=noreply@anthropic.com)
  fi
  git ${ident[@]+"${ident[@]}"} commit -q -m "$1" -- "$DIR" >/dev/null 2>&1
}

# The record that answers request <id>, as a path on coordination. The refspec
# is spelled out because a single-branch clone tracks no other branch.
FETCH_FAILED=""
answer_path() {
  if git fetch -q "$REMOTE" "+refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH" 2>/dev/null; then
    FETCH_FAILED=""
  else
    FETCH_FAILED=1
    return 0
  fi
  ANSWER=$(git grep -l "^request: $1\$" "$REMOTE/$BRANCH" -- claims/ 2>/dev/null \
    | sed "s|^$REMOTE/$BRANCH:||" | head -n 1)
}

SESSION=""
on_session_branch() {
  cd "$(git rev-parse --show-toplevel 2>/dev/null)" || fail "not inside a git repository"
  SESSION=$(git branch --show-current 2>/dev/null)
  case "$SESSION" in
    claude/*) ;;
    *) fail "on '${SESSION:-no branch}', not on a claude/ branch: claim-grant.yml answers claude/ pushes only" ;;
  esac
}

push_session() { git push -q -u "$REMOTE" "HEAD:refs/heads/$SESSION" >/dev/null 2>&1; }

random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# write_request <file> <kind> <id> [<extra line>]
write_request() {
  mkdir -p "$DIR"
  {
    printf -- '---\nkind: %s\nrequest: %s\nbranch: %s\n' "$2" "$3" "$SESSION"
    [ -z "${4-}" ] || printf '%s\n' "$4"
    # The nonce makes asking again a change, and so a push that starts a run.
    printf 'asked_at: %s\nasked_by: %s\nnonce: %s\n---\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      "$(git config user.email 2>/dev/null || echo noreply@anthropic.com)" \
      "$(random 4)"
  } > "$1"
  git add -f -- "$1" || fail "cannot stage $1"
}

# request <kind> <extra line>: write or reuse the request, push it, wait for
# the answer, and print the number.
request() {
  local kind=$1 extra=$2 file="" id deadline f number
  on_session_branch

  # An open request of the same kind, asked on this same branch, is this one
  # asked before: its answer was late. One that leaked here from another
  # branch is somebody else's, and taking its answer would give two changes
  # one key.
  for f in "$DIR"/*.md; do
    [ -f "$f" ] && [ "$(field "$f" kind)" = "$kind" ] || continue
    [ "$(field "$f" branch)" = "$SESSION" ] || continue
    grep -qxF -- "$extra" "$f" || continue
    file=$f
    break
  done
  ANSWER=""
  if [ -n "$file" ]; then
    id=$(field "$file" request)
    answer_path "$id"
  else
    id=$(random 8)
    file="$DIR/$id.md"
  fi

  if [ -z "$ANSWER" ]; then
    write_request "$file" "$kind" "$id" "$extra"
    commit_claims "chore(claim): ask for ${kind/adr/a decision-record number}" || fail "cannot commit the request"
    push_session || fail "the push of $SESSION failed, so nothing was asked; no number was issued"
    deadline=$((SECONDS + WAIT))
    while :; do
      answer_path "$id"
      [ -z "$ANSWER" ] || break
      if [ "$SECONDS" -ge "$deadline" ]; then
        [ -z "$FETCH_FAILED" ] || fail "asked, but $BRANCH cannot be fetched from $REMOTE, so no answer can be read and no number was issued"
        fail "no answer in ${WAIT}s, so no number was issued. Look at the 'Answer a claim' run for this push; the same command asks again without spending a second number"
      fi
      sleep "$POLL"
    done
  fi

  # Pushed at once: while the branch on the remote still held the request, a
  # session starting over from there would be handed this same number.
  number=$(basename "$ANSWER" .md)
  git rm -q -f -- "$file" >/dev/null 2>&1 && commit_claims "chore(claim): $number answers the request" && push_session \
    || echo "claim: $number is yours, but its request could not be taken off $SESSION; push the branch before anything else asks" >&2
  printf '%s\n' "$number"
}

# sweep <slug>...: one push for all of them, because a second push would
# replace the first one's run while it waits in the queue.
sweep() {
  local slug id
  local -a files=()
  on_session_branch
  for slug in "$@"; do
    id=$(random 8)
    files+=("$DIR/$id.md")
    write_request "$DIR/$id.md" sweep "$id" "slug: $slug"
  done
  commit_claims "chore(claim): ask for sweep" || fail "cannot commit the request"
  push_session || fail "the push of $SESSION failed, so no sweep was asked for"
  # The grant reads the pushed commit, so the files have done their work.
  git rm -q -f -- "${files[@]}" >/dev/null 2>&1 && commit_claims "chore(claim): the sweep is asked for"
}

case "${1-}" in
  key)
    PREFIX=$(sed -n 's/^change-prefix: *//p' "$(git rev-parse --show-toplevel 2>/dev/null)/.harness-version" 2>/dev/null | tail -n 1 | tr -d '[:space:]')
    [[ "$PREFIX" =~ ^[A-Z][A-Z0-9]*$ ]] || fail "no usable change-prefix: line in .harness-version (found '${PREFIX}'); no key was issued"
    request key "prefix: $PREFIX"
    ;;
  adr)
    # One line, no control characters: it becomes a front-matter value.
    TITLE=$(printf '%s' "${2-}" | tr '\n\r\t' '   ' | tr -d '\000-\037')
    [ -n "${TITLE// /}" ] || { usage; exit 2; }
    request adr "title: $TITLE"
    ;;
  sweep)
    shift
    [ "$#" -gt 0 ] || { usage; exit 2; }
    for SLUG in "$@"; do
      [[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { usage; exit 2; }
    done
    sweep "$@"
    ;;
  -h | --help | help) usage; exit 0 ;;
  *) usage; exit 2 ;;
esac
