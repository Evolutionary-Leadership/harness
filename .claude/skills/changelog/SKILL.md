---
name: changelog
description: Auto-generate or update CHANGELOG.md from merged PRs since the last release tag.
argument-hint: "[optional: version label, e.g. v1.2.0]"
allowed-tools: Bash(git *), Bash(bash .claude/scripts/*), Read, Write, Glob, Grep
---

# Generate changelog

Read merged PRs and commits since the last release tag, extract meaningful
changes, and update CHANGELOG.md.

## Steps

### 1. Determine the range

    git fetch origin preprod --tags
    LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || echo "")

If `$ARGUMENTS` is provided, use it as the version label. Otherwise, use
"Unreleased".

### 2. Gather changes

**From merged PRs** (preferred, richer descriptions):

    if [ -n "$LAST_TAG" ]; then
      SINCE=$(TZ=UTC git log -1 --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd "$LAST_TAG")
      bash .claude/scripts/github.sh pulls --state=merged --base=preprod --since="$SINCE" --json
    else
      bash .claude/scripts/github.sh pulls --state=merged --base=preprod --json
    fi

**From commits**, when that ends in `answered: 0`, or when it stops with `not
answered`. In that last case say that the pull requests could not be read, and
that the changelog rests on the commits alone:

    if [ -n "$LAST_TAG" ]; then
      git log "$LAST_TAG"..origin/preprod --oneline
    else
      git log origin/preprod --oneline -50
    fi

### 3. Categorize changes

Group changes into these categories based on PR titles, labels, and content:

- **Features**: new functionality (`feat:`, `feature`, `add`)
- **Fixes**: bug fixes (`fix:`, `bug`, `patch`)
- **Improvements**: enhancements, refactors (`improve`, `refactor`, `enhance`)
- **Breaking changes**: anything marked breaking or with major API changes
- **Other**: everything else (chores, docs, deps)

Extract the "What's new" section from PR bodies when available; these are
user-facing descriptions written by the developer.

### 4. Write CHANGELOG.md

If CHANGELOG.md exists, prepend the new section. If not, create it.

Format:

    # Changelog

    ## [v1.2.0] - 2024-03-15

    ### Features
    - Dark mode toggle (#45)
    - User avatars (#44)

    ### Fixes
    - Fix login redirect bug (#43)

    ### Improvements
    - Refactor auth middleware for clarity (#42)

    ## [v1.1.0] - 2024-03-01
    ...

Rules:
- Include PR numbers as `(#N)` references
- Keep descriptions concise (one line each)
- Use the date of the newest merged PR or today's date
- Preserve all existing changelog entries below the new section

### 5. Report

Show the user the generated changelog section and confirm it looks correct
before committing. If they want changes, edit accordingly.
