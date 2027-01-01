---
# Per-environment infrastructure is created and destroyed by these files.
# A diff touching them implicates this doc. harness-railway.yml also shaped
# production and preprod, but it self-deletes after the one bootstrap run, so
# naming it here would fail check-docs in every bootstrapped project.
sources:
  - .github/workflows/feature-branch-railway.yml
  - .github/workflows/feature-merge-cleanup.yml
  - .github/workflows/verify-deploy.yml
  - railway.json
---

# Railway environments

Reference for the per-environment infrastructure the harness provisions:
one PostgreSQL instance, one S3-compatible bucket, and one app service per
environment, all isolated.

## Invariants

- **Every environment is isolated.** A feature branch never touches preprod or
  production data. Its database starts empty and its bucket is a fresh fork.
- **`DATABASE_URL` is wired by Railway**, not by you. Read the variable; do
  not build a connection string.
- **Production is never seeded.** `SEED_DATA=false` is set on production by
  the harness setup workflow, and seed scripts must honour it.
- **Non-production environments are publicly loginable.** Preprod and every
  feature environment ship `SHOW_DEMO_LOGIN=true` and a seeded demo account,
  and Railway domains are public and unauthenticated. Anyone with the URL
  can sign in. That is deliberate, so a reviewer needs no credentials, and
  it makes **preprod must never hold real data** a rule rather than a
  suggestion.
- **Every environment has its own signing key.** `BETTER_AUTH_SECRET` is
  generated per environment, so a leak in a feature environment cannot forge
  sessions anywhere else.
- **Buckets cannot be moved after creation.** A feature bucket inherits its
  region from the preprod bucket it forked. Region is a create-time decision.
- **Publishing the URL of a feature environment is idempotent by content, and
  self-healing.** The step republishes whenever `.railway-url` does not name the
  domain it just resolved, so a branch that inherited a stale URL corrects
  itself; a cancelled or half-provisioned run recovers on the next trigger for
  the same branch. Do not hand-repair a Railway environment before
  re-triggering.
- **A merge to preprod does not provision.** `/to-preprod`'s push is skipped by
  the provisioning workflow, because that push ends the feature. The merge
  deletes the environment; a merge the checks refuse leaves it running.

## Deploy settings

`railway.json` holds how the app is deployed: the start command that runs the
migrations, the watch paths, the health check, the restart policy. **Edit the
file; the harness puts it on the service.** Railway read it by itself until
2027-01-01 and does not any more, and its values were never on the service,
only in the file.

| Environment | Its settings come from | Written by |
|---|---|---|
| production | `railway.json` on `main` | `verify-deploy.yml`, on every push to `main` and to `preprod` |
| preprod | `railway.json` on `preprod` | `verify-deploy.yml`, the same runs |
| feature | `railway.json` on the feature branch, over what the fork of preprod's service carried | `feature-branch-railway.yml`, on every provisioning run |

- **A value somebody set on the service by hand stays.** The run says which
  settings differ from the file, every time, until one of the two gives way:
  clear it in the Railway dashboard and the file decides, or put the same value
  in the file.
- What the run does write is a setting that is empty, one that has Railway's own
  default, and one that still holds a value `railway.json` had in an earlier
  commit.
- **Nothing is taken off production or `preprod`.** A setting you take out of the
  file, or set to `null`, stays on the service, and every run says so: somebody may
  have put it there on purpose. Clear it in the Railway dashboard when it has to go.
  After a rollback that can be a health check the older code does not answer.
- An environment the Railway project does not have is a warning, not a red run.
- `environments.<name>` in the file overrides the top level for that
  environment, as Railway did it.
- **A setting takes effect with the next deploy, and the workflow starts it**:
  when the newest deployment runs with other settings it deploys the pushed
  commit again. A push that changes a setting therefore deploys twice, first
  with the old one. Watch paths need no deploy; they count from the next push.
- The settings go to the service that builds from this repository. When there
  are several, the run says so and changes nothing: set those by hand.
- To write them at once, run "Verify Railway deploy" by hand in the Actions
  tab. It needs the secrets `RAILWAY_ACCOUNT_TOKEN` and `RAILWAY_PROJECT_ID`;
  without them the run warns and changes nothing.
- `healthcheckPath` must be a route that answers 200, or no deploy goes live.
  The starter app sets none: `/healthz` is its own, and your app may not have
  it.

**How you see that the migrations did not run.** After each deploy the
workflow asks Railway which command the serving deployment started with. When
it is not the one in `railway.json`, the commit status (`deploy/preview`,
`deploy/preprod` or `deploy/production`) is red and says so, however healthy
the site looks. When Railway does not say, the status carries "start command
not confirmed". When it was a command somebody set on the service, it carries
"the service's own start command": check that it migrates.

## Database

Every Railway environment (production, preprod, and each feature branch) gets
its own isolated PostgreSQL instance. The `DATABASE_URL` environment variable
is automatically wired to the app service via a Railway reference variable
(`${{Postgres.DATABASE_URL}}`). Your app just reads `DATABASE_URL`, so no
manual connection string configuration needed.

**Migrations:** Database migrations run automatically on deploy, in the start
command `railway.json` sets ("Deploy settings", above). It detects your ORM
(Drizzle or Prisma) and runs the appropriate migration command before starting
the app; a migration that fails stops the start, so the deploy fails with it.
Chain with `&&` or `|| exit 1` when you write your own: after a `;` the app
starts on a database that was not migrated. Each feature
environment starts with an empty database, so all migrations run from
scratch. Preprod and production only run new (pending) migrations.

**How migrations flow through branches:**

| Environment | DB state | What happens on deploy |
|---|---|---|
| Feature branch | Empty (fresh) | All migrations run from first to latest |
| Preprod | Persistent | Only new migrations from merged feature run |
| Main/Production | Persistent | Only new migrations from release run |

**Safe schema changes:** For breaking changes (renaming columns, changing
types), use the expand-and-contract pattern: add the new column alongside
the old one, migrate data, update code, then drop the old column in a
separate migration. See your database trait (`.claude/traits/`) for details.

**Migration conflicts:** When two feature branches both modify the schema,
merging them will produce a git conflict in the migration journal file.
This is intentional; resolve it manually and verify with your ORM's
generate command.

## Object Storage (Bucket)

Every Railway environment gets its own isolated S3-compatible bucket. Bucket
credentials are available as environment variables in your app service:

| Variable | Purpose |
|---|---|
| `AWS_S3_BUCKET_NAME` | Globally unique S3 bucket name |
| `AWS_ENDPOINT_URL` | S3 endpoint |
| `AWS_ACCESS_KEY_ID` | S3 access key |
| `AWS_SECRET_ACCESS_KEY` | S3 secret key |
| `AWS_DEFAULT_REGION` | S3 region (e.g., `auto`) |

Use any S3-compatible client library (AWS SDK, Bun S3, boto3, etc.) to
interact with the bucket. Railway uses virtual-hosted-style URLs, and most
libraries handle this automatically when given the base endpoint.

**Environment isolation:** Each environment's bucket is completely separate.
Feature environments get their own bucket with isolated credentials,
so you won't accidentally touch production data. A feature environment never
holds preprod's keys: copies that came along with the fork are replaced or
removed.

**When a feature environment has no storage, you hear it.** The five variables
are references to a bucket by name, and one to a bucket the environment lacks
is empty rather than an error. So every provisioning run points them at the
bucket the app on preprod refers to and checks that each has a value. If not,
the run warns, and line 2 of `.railway-url` says `storage: empty` with the
names. Look in the Railway dashboard whether that bucket is in the feature
environment. Without line 2, storage works.

**Region:** Every service in every environment (production, preprod, and
every feature branch) defaults to **EU West (Amsterdam)**; none land in a
US region. The app service and Postgres are pinned to
`europe-west4-drams3a` via the `SERVICE_REGION` env var, and the bucket
is created in `ams` via the `BUCKET_REGION` env var. Both knobs live at
the top of `.github/workflows/harness-railway.yml` (production and preprod)
and `.github/workflows/feature-branch-railway.yml` (per-feature envs).
Feature environments fork preprod, so their bucket inherits `ams` from the
preprod bucket and cannot be re-pinned per feature (a bucket cannot be moved
after creation). To use a different region, change **both** values in
**both** workflows. Existing services do not migrate automatically, and
after a `/harness-upgrade` re-check the values, since an upgrade can
reset these harness-managed workflows back to the defaults.

## Application variables set by the harness

A project scaffolded with the standard technical foundation gets these set
during bootstrap, so a fresh repository needs no Railway dashboard visit.
Which variables you get depends on the `foundation:` answer recorded in
`.harness-bootstrap` during `/setup`: a project that declined the
foundation gets only `SEED_DATA=false` on production, since the minimal
Express starter has neither Better Auth nor a seed script.

| Variable | production | preprod | feature |
|---|---|---|---|
| `BETTER_AUTH_SECRET` | generated | generated, a different value | generated on first provision |
| `SEED_DATA` | `false` | `true` | inherited from preprod, so `true` |
| `SHOW_DEMO_LOGIN` | unset | `true` | inherited from preprod, so `true` |

Secrets are generated inside GitHub Actions and masked, so they never
appear in a workflow log. To read one, open the Railway dashboard.

**These are set once, at provision time.** The bootstrap workflow deletes
itself after a successful run, so re-running it is not a way to rotate a
key, and a project provisioned before this behaviour existed keeps
whatever was set by hand. Changing a value later is a dashboard edit.

A feature environment is forked from preprod and therefore inherits preprod's
values, except for `BETTER_AUTH_SECRET`, which is replaced with a fresh
one the first time the environment is provisioned. Later pushes to the
same branch leave it alone, so a reviewer's session survives your pushes.

### A variable for one feature environment only

To try something on one feature environment alone, a flag or an
undocumented field, commit `.harness/env/<name>.env` on the feature branch,
where `<name>` is the feature name:

```
# this feature environment only
FEATURE_FLAG=on
RECALL_FIELD="undocumented: yes"
```

Every provisioning run of `feature-branch-railway.yml` sets those literals on
this environment's app service and writes only the keys whose value
differs, so an unchanged file costs no deploy; Railway redeploys the app when
one does change. The rules:

- Literals only, never a secret: the file is committed. A value is taken
  verbatim after the first `=`, less one surrounding pair of quotes.
- Keys the harness or Railway own are refused by name: `DATABASE_URL`,
  `PORT`, `BETTER_AUTH_SECRET`, `AWS_*`, `RAILWAY_*`. So is a reference
  value; references belong on preprod, where every environment inherits them.
- Removing a key from the file does not unset it; the environment keeps the
  value until it is torn down.
- Do not commit the file under a `chore(context):` subject: provisioning
  skips those pushes.
- The to-preprod workflow strips the file on the merge path, before the merge
  that deletes the environment (a review keeps both until then), and the cleanup workflow
  removes one that reached `preprod` anyway, so production and preprod never
  see it.

### Seed data

Production is the only environment where the harness sets `false`. Guard
the seed script on that value:

```js
if (process.env.SEED_DATA === "false") {
  console.log("SEED_DATA=false, skipping seed");
  process.exit(0);
}
```

The stricter `!== "true"` form looks equivalent and is not. A project
provisioned before the harness started setting `SEED_DATA=true` on preprod has
that variable unset there, and the strict form would silently stop seeding
its preprod environment. If you prefer the strict form, set `SEED_DATA=true`
on preprod in the Railway dashboard first.

## The URL of the feature environment

A PostToolUse hook (`.claude/hooks/post-push-railway-url.sh`) tries to
fetch the URL of the feature environment after every `git push`. However, hook
output is not always visible in your context. **After your final push, always
fetch that URL yourself and include it in your summary:**

```
bash .claude/scripts/get-railway-url.sh
```

That helper polls the matching `feature/<name>` branch for `.railway-url`
and prints it to stdout. The post-push hook delegates to the same script,
so re-running it is the canonical recovery path when provisioning takes
longer than the hook's ~80s budget. If you need the lower-level form
(for example from a script that already knows the feature branch name):

```
git fetch origin feature/<name> && git show origin/feature/<name>:.railway-url
```

Having the URL does not mean the deploy is live yet. To confirm the
environment is serving the pushed code, run:

```
bash .claude/scripts/verify-deploy.sh
```

It polls the URL for the `x-harness: live` and `x-harness-sha` response
headers and matches the sha against the tip of `feature/<name>` (the
Action's merge commit is what deploys, never your local HEAD), for up
to 8 minutes. It always exits 0 and prints one of three lines:

| Line | Means |
|---|---|
| `deploy-verified:` | The environment serves the expected commit |
| `deploy-equivalent:` | It serves an older commit, and no path Railway watches differs between the two, so no deploy was due |
| `deploy-pending:` | Neither. `reason=not-merged`: the Action has not merged your push yet. `reason=not-live`: it has, and the deploy is still to come. `reason=watch-paths-unseen`: whether one is due could not be seen from here |

After `/to-preprod`, `bash .claude/scripts/verify-deploy.sh preprod` waits for
the merge that carries your push and then for its deploy. For production give the
commit: `bash .claude/scripts/verify-deploy.sh production <sha>`.
Their addresses are the `production-url:` and `preprod-url:` lines of
`.harness-version`; edit them when you add a custom domain.

"Equivalent" rests on the watch paths Railway holds, never on the ones in
`railway.json`. Only a workflow has the token to ask for them, so a session
takes the answer from the commit status `verify-deploy.yml` left, and says
pending when there is none. A difference in nothing but `.harness/`,
`.harness-feature`, `.railway-url` and `.pr-description.md` needs no answer:
those are in no build.

The headers come from the app itself (starter:
`server.js` middleware; foundation: `next.config.ts` `headers()`);
**keep them when you replace the starter with your real app**, or
deploy verification degrades to "could not confirm".

The publishing step resolves the environment and its domain first, then
compares `.railway-url` against what it resolved: it does nothing when
the file already names this environment, and rewrites it when the file is
missing or names something else. Comparing content rather than merely
checking the file is there is what lets a branch that inherited a stale
URL publish its own. When the lookup fails outright (a Railway outage, a
deleted environment) the existing file is left alone and the run warns,
so a blip never costs you a working link. The deployment trigger is healed the same way:
every provisioning run repoints any trigger still targeting `preprod` at
`feature/<name>` and redeploys the app service, so a half-provisioned
environment never silently serves preprod code on the URL of the feature
environment. Concurrent pushes to the same `claude/...` branch queue instead of
cancelling, so a fresh push never interrupts in-flight provisioning.
