#!/usr/bin/env bash
# Is PAT_TOKEN there, and does GitHub still take it? The first step of every
# workflow that pushes or opens a pull request with it.
#
#   GH_TOKEN=... GITHUB_REPOSITORY=owner/name pat-token.sh "<what to do after>"
#
# Without this an expired token read as something else: the push was refused,
# the workflow took that for a race, tried five times and named the wrong
# cause. A token lives for a year at most, so every project meets this.
#
# Exit 1 with an ::error:: when it is missing, refused (expired or revoked), or
# does not reach this repository. Exit 0 when GitHub takes it, with a
# ::warning:: in its last two weeks. Exit 0 too when GitHub did not answer: that
# says nothing about the token, and the real call after this one will tell.
set -uo pipefail

AFTER=${1:-"Then start this workflow again."}
WHERE="Settings > Secrets and variables > Actions > PAT_TOKEN"
NEEDS="A fine-grained token for this repository with Contents, Pull requests and Workflows: read and write, and Secrets too while /setup sets up Railway (a classic one: 'repo' and 'workflow')"

if [ -z "${GH_TOKEN:-}" ]; then
  echo "::error::PAT_TOKEN is missing or empty in repo secrets. Every project needs it, with or without Railway: what the built-in GITHUB_TOKEN pushes or merges starts no other workflow."
  echo "::error::Fix: $WHERE. $NEEDS. $AFTER"
  exit 1
fi

HEAD=$(curl -sS -m 20 -D - -o /dev/null -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
  "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:-}" 2>/dev/null | tr -d '\r')
CODE=$(printf '%s\n' "$HEAD" | sed -nE 's#^HTTP/[0-9.]+ ([0-9]{3}).*#\1#p' | tail -n 1)

case "$CODE" in
  401)
    echo "::error::PAT_TOKEN is no longer valid: GitHub refuses it, so it has expired or was revoked. Nothing is wrong with your change."
    echo "::error::Fix: make a new token at https://github.com/settings/personal-access-tokens and put it in $WHERE. $NEEDS. $AFTER"
    exit 1 ;;
  404)
    echo "::error::PAT_TOKEN does not reach this repository. The token is valid, but ${GITHUB_REPOSITORY:-this repository} is not among the repositories it was made for."
    echo "::error::Fix: add it to the token at https://github.com/settings/personal-access-tokens (an organisation can also still have to approve the token there), or make a new one and put it in $WHERE. $NEEDS. $AFTER"
    exit 1 ;;
  403)
    if printf '%s\n' "$HEAD" | grep -qi '^x-github-sso:'; then
      echo "::error::PAT_TOKEN is not authorised for this organisation: it asks for single sign-on, and GitHub refuses the token until somebody authorises it."
      echo "::error::Fix: open https://github.com/settings/tokens, choose Configure SSO at the token, and authorise the organisation. $AFTER"
      exit 1
    fi
    printf '%s\n' "$HEAD" | grep -qiE '^(x-ratelimit-remaining: *0$|retry-after:)' ||
      echo "::warning::GitHub answered 403 when asked about PAT_TOKEN. If the next step is refused, look at the token first: $WHERE. $NEEDS."
    echo "PAT_TOKEN could not be checked (GitHub answered 403); going on."
    exit 0 ;;
  2??) ;;
  *)
    echo "PAT_TOKEN could not be checked (GitHub answered ${CODE:-nothing}); going on."
    exit 0 ;;
esac

# GitHub names the last day of a token that has one: 2027-03-01 09:30:00 UTC.
ENDS=$(printf '%s\n' "$HEAD" | sed -nE 's/^github-authentication-token-expiration: *([0-9]{4}-[0-9]{2}-[0-9]{2}).*/\1/Ip' | tail -n 1)
if [ -n "$ENDS" ] && END=$(date -u -d "$ENDS" +%s 2>/dev/null); then
  DAYS=$(( (END - $(date -u +%s)) / 86400 ))
  [ "$DAYS" -gt 14 ] || echo "::warning::PAT_TOKEN expires on $ENDS. Renew it before then at https://github.com/settings/personal-access-tokens and put it in $WHERE; after that day no merge and no release runs."
fi
echo "PAT_TOKEN is good${ENDS:+ until $ENDS}."
