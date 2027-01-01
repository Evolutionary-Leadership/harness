#!/usr/bin/env bash
# The questions the skills put to GitHub, over REST, with an answer that can be
# told from no answer.
#
# `gh pr`, `gh issue` and `gh repo` use GraphQL, which a cloud session refuses,
# and a refusal that is thrown away looks exactly like an empty list: a skill
# then says "no open pull requests" about a repository with eleven. So every
# list here ends in a line that counts what was answered, and a question that
# was not answered is exit 1 and says so. "None" may be reported only on
# `answered: 0`.
#
#   github.sh repo
#       owner/name, from the origin remote. For the `gh api repos/O/R/...`
#       forms in .claude/GITHUB.md.
#   github.sh pulls [--state=open|merged] [--base=<branch>] [--author=<login>]
#                   [--since=<ISO date>] [--checks] [--json]
#       One line per pull request, newest first: `#12 feature/x: Title`.
#       --author=dependabot finds Dependabot's. --since is about when it was
#       merged. --checks adds approvals and the state of its checks. --json
#       prints one object per line instead: number, title, body, labels, head,
#       merged_at.
set -uo pipefail

usage() { sed -n '/^#   github.sh repo/,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//' >&2; exit 2; }
unanswered() { echo "github: not answered: $* Do not report this as none; .claude/GITHUB.md has the other routes." >&2; exit 1; }

repo() {
  local url
  url=$(git remote get-url origin 2>/dev/null) || unanswered "this checkout has no origin remote."
  url=${url%/}
  url=${url%.git}
  printf '%s\n' "$url" | tr ':' '/' | awk -F/ 'NF >= 2 { print $(NF-1) "/" $NF }'
}

ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT
# gh prints what GitHub said about an error where an answer goes, so nothing is
# passed on before it is known to be one.
ask() {
  local answer
  command -v gh >/dev/null 2>&1 || unanswered "gh is not installed here."
  answer=$(gh api "$@" 2>"$ERR") || unanswered "$(head -n 1 "$ERR")"
  printf '%s\n' "$answer"
}

pulls() {
  local state=open base="" author="" since="" checks="" json="" arg query page out count=0 n head sha title line all="" capped="" r
  for arg in "$@"; do
    case "$arg" in
      --state=open | --state=merged) state=${arg#*=} ;;
      --base=*) base=${arg#*=} ;;
      --author=*) author=${arg#*=} ;;
      --since=*) since=${arg#*=} ;;
      --checks) checks=1 ;;
      --json) json=1 ;;
      *) usage ;;
    esac
  done
  [ "$author" != dependabot ] || author='dependabot[bot]'
  r=$(repo) || exit 1
  query="per_page=100${base:+&base=$base}"
  if [ "$state" = open ]; then query="$query&state=open"; else query="$query&state=closed&sort=updated&direction=desc"; fi
  # Values reach jq through the environment, never through the program text, and
  # the jq is gh's own: a machine need not have one.
  export GH_AUTHOR=$author GH_SINCE=$since GH_STATE=$state GH_JSON=$json
  for ((page = 1; page <= 11; page++)); do
    [ "$page" -le 10 ] || { capped=" (the newest 1000 looked at)"; break; }
    out=$(ask "repos/$r/pulls?$query&page=$page" --jq '
      (["page", (length | tostring)] | join(" ")),
      (.[] | select(env.GH_STATE == "open" or .merged_at != null)
           | select(env.GH_AUTHOR == "" or .user.login == env.GH_AUTHOR)
           | select(env.GH_SINCE == "" or ((.merged_at // "") >= env.GH_SINCE))
           | if env.GH_JSON != "" then {number, title, body, labels: [.labels[].name], head: .head.ref, sha: .head.sha, merged_at} | tojson
             else [(.number | tostring), .head.ref, .head.sha, (.title | gsub("[\n\r\t]"; " "))] | join("\t") end)') || exit 1
    all="$all$(printf '%s\n' "$out" | tail -n +2)"$'\n'
    [ "$(printf '%s\n' "$out" | head -n 1)" = "page 100" ] || break
  done
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    count=$((count + 1))
    if [ -n "$json" ]; then printf '%s\n' "$line"; continue; fi
    IFS=$'\t' read -r n head sha title <<< "$line"
    printf '#%s %s: %s' "$n" "$head" "$title"
    if [ -n "$checks" ]; then
      printf ' [%s approvals, checks: %s]' \
        "$( (ask "repos/$r/pulls/$n/reviews?per_page=100" --jq '[.[] | select(.state == "APPROVED") | .user.login] | unique | length') || echo unknown)" \
        "$( (ask "repos/$r/commits/$sha/check-runs?per_page=100" --jq '
          [.check_runs[] | .conclusion // .status] | if length == 0 then "none"
          elif any(.[]; . == "failure" or . == "timed_out" or . == "cancelled") then "red"
          elif all(.[]; . == "success" or . == "skipped" or . == "neutral") then "green" else "running" end') || echo unknown)"
    fi
    echo
  done <<< "$all"
  echo "answered: $count$capped"
}

case "${1-}" in
  repo) repo ;;
  pulls) shift; pulls "$@" ;;
  *) usage ;;
esac
