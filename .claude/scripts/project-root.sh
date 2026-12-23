#!/usr/bin/env bash
# Print the project root, for a hook that may be running from anywhere.
#
# Usage: project-root.sh [<folder>]   (default: $PWD)
#
# <folder> is what the question is about: the session's current folder, or the
# folder of the file a hook is judging. A `cd` moves the first, so it says
# nothing by itself about where the project is. In order:
#
#   1. CLAUDE_PROJECT_DIR, the folder the session started in. Claude Code
#      sets it for every hook.
#   2. <folder>, where the variable is absent: a script run by hand or by a
#      workflow.
#
# One exception. The variable does not move when a session enters a git
# worktree or another project, and the files, the branch and the release
# authority are then that one's. So a <folder> inside a different checkout
# that carries the harness itself makes that checkout the root.
set -uo pipefail

AT=${1:-$PWD}
ROOT=${CLAUDE_PROJECT_DIR:-$AT}

checkout() { git -C "$1" rev-parse --show-toplevel 2>/dev/null; }

if [ "$AT" != "$ROOT" ]; then
  HERE=$(checkout "$AT")
  if [ -n "$HERE" ] && [ -f "$HERE/.claude/HARNESS.md" ] && [ "$HERE" != "$(checkout "$ROOT")" ]; then
    ROOT=$HERE
  fi
fi

printf '%s\n' "$ROOT"
