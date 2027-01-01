# coordination

<!-- Kept current by the harness. Remove this line to keep a text of your own. -->

This branch carries no code. It is never merged into `main` or `preprod`,
and it shares no history with them.

## The one rule

**This branch carries only what exists nowhere else.**

A claimed but unwritten ADR number exists nowhere else. The touched-set
of a branch that has not merged exists nowhere else. The moment
something lands there is a pull request, a commit and a tag, and GitHub
owns it from then on: this branch must not keep a second copy.

That rule answers every "could this live here too" question. If the
fact is derivable from GitHub, it does not belong here.

## Layout

| Directory | Holds |
|---|---|
| `claims/adr/` | One file per reserved ADR number |
| `claims/key/` | One file per change key, naming who asked for it |
| `counters/change-key` | The last change key issued, one bare integer. When it is lost, the next key continues after the highest one ever given out |
| `features/` | One file per in-flight feature: what it is going to touch |

## Reading and writing it

Everything here is advisory. No workflow reads this branch to block
anything, and no session should ever stall because it is missing or
unreachable.

Read it without checking it out:

    git fetch origin coordination
    git show origin/coordination:claims/adr/0023.md

A session never writes it. It asks with a commit on its own branch
(`.claude/scripts/claim.sh`, `journey.sh`), and a workflow writes the
answer here. The workflow's push is the compare-and-swap that makes a
reservation safe: refused when another writer was first, then worked
out again from the new tip.
