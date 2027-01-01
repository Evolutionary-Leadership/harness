#!/usr/bin/env bash
# Which prefix this repository gives its change keys, and what is missing when
# that is not known. /feature asks this before it mints; nothing else reads
# the lines and decides.
#
#   change-prefix.sh check
#       Exit 0: `prefix: MYPR` on stdout, with a `note:` line per thing worth
#               saying. Mint.
#       Exit 1: stop, mint nothing. Stderr says what is wrong and every way
#               out of it.
#       Exit 3: nobody chose a prefix yet. Stdout is the question, for a
#               person, once: `set` records the answer. Never invent one: a
#               key minted under the wrong prefix cannot be taken back.
#
#   change-prefix.sh set <PREFIX> [--no-registry]
#       Add `change-prefix:` to .harness-version, and `registry: off` with it
#       when the prefix is the repository's own. A prefix from the registry is
#       looked up first, because a typing error would be for good. Only adds:
#       a line that says something else is a refusal (exit 1). It commits
#       nothing.
#
#   change-prefix.sh prefix
#       The prefix as it is used, or nothing. For claim.sh: one reader.
#
# An answer lives on the branch of the session that asked until that merges. So
# where there is no line yet, `check` first looks which prefix the coordination
# branch already gives out keys under, and records that one instead of asking
# again: two answers would be two series in one repository.
#
# What .harness-version may hold, and what that means:
#
#   change-prefix:   registry: off   Meaning
#   yes              yes             An own prefix. Used as it is
#   yes              no              The registry's prefix. Asked there when
#                                    REGISTRY_URL and REGISTRY_TOKEN are set,
#                                    and used as it is when they are not
#   no               yes             No registry, and the prefix still to choose
#   no               no              Both still to choose
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" || exit 1
STAMP=.harness-version
SHAPE='^[A-Z][A-Z0-9]*$'

stop() { printf '%s\n' "$@" >&2; exit 1; }
# The last line that says something. An empty one, left from a template, does
# not take an answer back.
value() { sed -n "s/^$1:[[:space:]]*//p" "$STAMP" | tr -d '\r' | sed 's/[[:space:]]*$//' | grep . | tail -n 1; }
# A key is written in capitals, and earlier versions took a prefix as typed.
prefix_value() { value change-prefix | tr '[:lower:]' '[:upper:]'; }
registry_value() {
  local v
  v=$(value registry | tr '[:upper:]' '[:lower:]')
  case "$v" in no | none | false) v=off ;; esac
  printf '%s' "$v"
}
has_registry() { ! [[ "${REGISTRY_URL:-}" =~ ^[[:space:]]*$ ]] && ! [[ "${REGISTRY_TOKEN:-}" =~ ^[[:space:]]*$ ]]; }
unknown_prefix() {
  stop "change-prefix: the System Registry knows no system with the prefix $1, so $2. Two ways out, each one line in $STAMP:" \
    "  change-prefix: <PREFIX>   when this system is registered: the prefix the registry issued for it" \
    "  registry: off             when it is not: $1 is then this repository's own prefix"
}

[ -f "$STAMP" ] || stop "change-prefix: there is no $STAMP here, so this is not a repository the harness runs in"

check() {
  local prefix registry system body code
  prefix=$(prefix_value)
  registry=$(registry_value)
  system=$(value system-key)

  if [ -z "$prefix" ]; then
    local used
    git fetch -q origin "+refs/heads/coordination:refs/remotes/origin/coordination" 2>/dev/null || true
    used=$(git ls-tree --name-only refs/remotes/origin/coordination claims/key/ 2>/dev/null \
      | sed -nE 's#^claims/key/([A-Z][A-Z0-9]*)-[0-9]+\.md$#\1#p' | sort -u)
    if [[ "$used" =~ $SHAPE ]]; then
      prefix=$used
      add_line "change-prefix: $prefix"
      echo "note: another session already gives out keys under $prefix here, so that is recorded in $STAMP; commit it. When the System Registry did not issue it, add the line registry: off"
    fi
  fi

  if [ -z "$prefix" ]; then
    if [ -n "$registry" ] && [ "$registry" != off ]; then
      cat <<'TXT'
ask: registry
This repository has no prefix for its change keys yet, and says that it uses the System Registry. Which prefix did the registry issue for this system? Every change gets a key under it, MYPR-1, MYPR-2, and it is for good.
record: bash .claude/scripts/change-prefix.sh set <PREFIX>
TXT
    elif [ "$registry" = off ]; then
      cat <<'TXT'
ask: own
This repository works without the System Registry and has no prefix for its change keys yet. Which one should it use? Capitals and digits, starting with a letter: MYPR gives MYPR-1, MYPR-2. It is for good, so choose one that no other repository of yours uses.
record: bash .claude/scripts/change-prefix.sh set <PREFIX> --no-registry
TXT
    else
      cat <<'TXT'
ask: registry-or-own
This repository has no prefix for its change keys yet. Every change gets a key under it, MYPR-1, MYPR-2, and it is for good. Which applies?
option: the System Registry issued a prefix for this system. Which one?
record: bash .claude/scripts/change-prefix.sh set <PREFIX>
option: this repository works without the registry and gets a prefix of its own. Capitals and digits, starting with a letter, and one that no other repository of yours uses. Which one?
record: bash .claude/scripts/change-prefix.sh set <PREFIX> --no-registry
TXT
    fi
    exit 3
  fi

  [[ "$prefix" =~ $SHAPE ]] || stop \
    "change-prefix: '$prefix' in $STAMP builds no change key. A prefix is capitals and digits and starts with a letter, such as MYPR." \
    "Correct the change-prefix: line. Nothing was minted."

  # A variable that is not set is a repository without a registry, which is
  # normal: said every time, it would teach people to skip the one time it
  # matters.
  if [ "$registry" = off ] || ! has_registry; then
    echo "prefix: $prefix"
    exit 0
  fi

  body=$(bash "$HERE/registry.sh" prefix "$prefix" 2>/dev/null)
  code=$?
  case "$code" in
    0) ;;
    1 | 2) unknown_prefix "$prefix" "nothing was minted" ;;
    # The prefix was right when it was written and cannot have become less
    # so, and an outage says nothing about it.
    *)
      echo "prefix: $prefix"
      case "$code" in
        4) echo "note: the System Registry refused REGISTRY_TOKEN, so the prefix was not checked" ;;
        *) echo "note: the System Registry could not be reached, so the prefix was not checked" ;;
      esac
      exit 0 ;;
  esac

  if [ -n "$system" ] && [[ "$body" != *"$system"* ]]; then
    stop "change-prefix: the System Registry gives $prefix to another system than system-key: $system in $STAMP, so nothing was minted. One of the two lines is wrong. The registry says:" "$body"
  fi
  echo "prefix: $prefix"
  [ -n "$system" ] || echo "note: the System Registry knows this prefix. Offer to add its permanent key as a system-key: line, and never write it unasked: $body"
}

add_line() {
  # A last line without its newline would swallow the first one added.
  [ -z "$(tail -c 1 "$STAMP")" ] || echo >> "$STAMP"
  printf '%s\n' "$1" >> "$STAMP"
}

set_prefix() {
  local prefix=${1-} own="" now line code
  [ "${2-}" != "--no-registry" ] || own=1
  if [ -z "$prefix" ] || { [ -n "${2-}" ] && [ -z "$own" ]; }; then usage; fi
  prefix=${prefix^^}
  [[ "$prefix" =~ $SHAPE ]] || stop "change-prefix: '$1' builds no change key. Capitals and digits, starting with a letter, such as MYPR. Nothing was written."
  now=$(prefix_value)
  [ -z "$now" ] || [ "$now" = "$prefix" ] || stop "change-prefix: $STAMP already says $now, and keys may have been given out under it. Nothing was written."
  line=$(registry_value)
  [ -z "$own" ] || [ -z "$line" ] || [ "$line" = off ] || stop "change-prefix: $STAMP says registry: $line, which contradicts a prefix of its own. Nothing was written."
  if [ -z "$own" ] && [ "$line" != off ] && has_registry; then
    bash "$HERE/registry.sh" prefix "$prefix" >/dev/null 2>&1
    code=$?
    [ "$code" -ne 1 ] && [ "$code" -ne 2 ] || unknown_prefix "$prefix" "nothing was written"
  fi
  [ -n "$now" ] || sed -i '/^change-prefix:[[:space:]]*$/d' "$STAMP"
  [ -n "$now" ] || add_line "change-prefix: $prefix"
  [ -z "$own" ] || [ "$line" = off ] || add_line "registry: off"
  echo "prefix: $prefix"
}

usage() { echo "usage: change-prefix.sh check | set <PREFIX> [--no-registry] | prefix" >&2; exit 2; }

case "${1-}" in
  check) check ;;
  set) shift; set_prefix "$@" ;;
  prefix) prefix_value ;;
  *) usage ;;
esac
