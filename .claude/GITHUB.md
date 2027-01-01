# GitHub from a session

The skills name the act ("comment on the work item"), not the tool, because
the tool differs per session. This is the one place that says how each act is
done. Whoever started the session decides which routes are open: a user who
rules out connectors has ruled out the last column.

| Route | When it works |
|---|---|
| `git` | Always, for reading any branch and for pushing this session's own `claude/` branch. A cloud session is refused every other push |
| `gh api` (REST) | On a machine, and in a cloud session for most acts below. Try it first |
| `gh issue`, `gh pr`, `gh repo` and the like | On a machine only. A cloud session refuses them, because they use GraphQL, so no skill uses them |
| GitHub MCP tools | Where a connector supplies them. Their prefix is the connector's name, so find one by its ending: `mcp__github__issue_read` in one session is `mcp__<other name>__issue_read` in the next |

**A refusal is an answer about a route, not about the act.** Try the next
route. When none works, say which act is left undone and what would open a
route. Never report it as done, and never invent the answer it would have
given.

**An empty list and a refused question must not look the same.** `bash
.claude/scripts/github.sh pulls` lists pull requests and ends in `answered: <n>`;
without that line nothing was answered. Say "none" only on an answer.

`O/R` below is the owner and name of this repository: what `github.sh repo`
prints. Write them out, because `gh api`'s own
`{owner}/{repo}` cannot be resolved behind a cloud session's git proxy. Put a
longer text in a file and pass it with `-F body=@<file>`.

| Act | `gh api` | MCP ending |
|---|---|---|
| Read an issue, its comments | `gh api repos/O/R/issues/N`, `.../issues/N/comments` | `issue_read` |
| Find issues | `gh api -X GET search/issues -f q='repo:O/R is:issue <words>'` | `search_issues` |
| Create an issue | `gh api -X POST repos/O/R/issues -f title='...' -F body=@F` | `issue_write` |
| Rewrite an issue's title or body | `gh api -X PATCH repos/O/R/issues/N -F body=@F` | `issue_write` |
| Close an issue | `gh api -X PATCH repos/O/R/issues/N -f state=closed -f state_reason=completed` (or `not_planned`) | `issue_write` |
| Add, remove a label | `gh api -X POST repos/O/R/issues/N/labels -f 'labels[]=pursue'`, `gh api -X DELETE repos/O/R/issues/N/labels/pursue` | `issue_write` |
| Comment on an issue or pull request | `gh api -X POST repos/O/R/issues/N/comments -F body=@F` | `add_issue_comment` |
| Make an issue a sub-issue | `gh api -X POST repos/O/R/issues/<parent>/sub_issues -F sub_issue_id=<the child's id, not its number>` | `sub_issue_write` |
| List pull requests | `github.sh pulls [--state=merged] [--base=preprod] [--author=dependabot] [--checks] [--json]` | `list_pull_requests` |
| Read, merge a pull request | `gh api repos/O/R/pulls/N`, `gh api -X PUT repos/O/R/pulls/N/merge -f merge_method=merge` | `pull_request_read`, `merge_pull_request` |
| Read the statuses, the checks of a commit | `gh api repos/O/R/commits/<sha>/status`, `.../commits/<sha>/check-runs` | none |
| Read a workflow run, its log | `gh api repos/O/R/actions/runs/<id>/jobs`, `gh api repos/O/R/actions/jobs/<id>/logs` | `actions_get`, `get_job_logs` |
| Start a workflow by hand | `gh api -X POST repos/O/R/actions/workflows/<file>/dispatches -f ref=preprod -f 'inputs[name]=value'` | `actions_run_trigger` |

Two things no longer need any of this: a change key, a decision-record number
or the sweep of a stale record (`.claude/scripts/claim.sh`), and a journey
position (`.claude/scripts/journey.sh`). Both ask with a push of the session's
own branch, and a workflow writes.

One act has no `gh api` form in a cloud session: `/release`'s commit to
`preprod`, when git is refused, goes through the MCP tool ending in
`push_files` or not at all. `/release` step 9 has the rules, and stands down
when there is none.
