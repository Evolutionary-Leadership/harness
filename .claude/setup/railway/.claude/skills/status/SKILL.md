---
name: status
description: Show team dashboard. Active features, pending PRs, feature environment URLs, unreleased changes, and production status.
allowed-tools: Bash(git *), Bash(gh *), Read, Glob, Grep
---

# Team status dashboard

Show a concise overview of the team's current state: what's in flight, what's
pending review, and what's deployed.

## Steps

### 1. Fetch latest state

    git fetch origin --prune

### 2. Gather data

Run these commands and collect the output:

**Active feature branches:**

    git branch -r | grep 'origin/feature/' | sed 's|origin/||'

For each feature branch, check for an open PR and feature environment URL:

    gh pr list --base preprod --state open --json number,title,headRefName,reviews,statusCheckRollup --jq '.[]'

    # Get feature environment URL for each feature branch
    for branch in $(git branch -r | grep 'origin/feature/' | sed 's|origin/||'); do
      URL=$(git show "origin/$branch:.railway-url" 2>/dev/null || echo "")
      if [ -n "$URL" ]; then
        echo "$branch: $URL"
      fi
    done

**Latest release:**

    git describe --tags --abbrev=0 2>/dev/null || echo "No releases yet"

**Unreleased changes on preprod** (commits since last tag):

    LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
    if [ -n "$LAST_TAG" ]; then
      git log "$LAST_TAG"..origin/preprod --oneline
    else
      git log origin/preprod --oneline -20
    fi

### 3. Format the dashboard

Present the data as a concise, scannable dashboard:

    TEAM STATUS
    ===========

    Active features:
      feature/dark-mode        PR #45 (open, 2 approvals, checks passing)
                               Feature environment: https://feature-dark-mode-production.up.railway.app
      feature/api-caching      in progress (no PR yet)
                               Feature environment: https://feature-api-caching-production.up.railway.app

    Pending review:
      PR #45: Add dark mode toggle (feature/dark-mode -> preprod)

    Unreleased on preprod (since v1.1.0):
      - abc1234 Fix login redirect (#43)
      - def5678 Add user avatars (#44)

    Production: v1.1.0 (tagged 2024-03-15)

If there are no feature branches, PRs, or tags, say so clearly. Don't show
empty sections; skip them.

### 4. Highlight action items

If anything needs attention, call it out:
- PRs with failing checks
- PRs with no reviewers assigned
- Feature branches with no activity for 7+ days
- Large number of unreleased changes on preprod (suggest a release)
- Feature branches without a feature environment URL (environment may still be
  provisioning)
