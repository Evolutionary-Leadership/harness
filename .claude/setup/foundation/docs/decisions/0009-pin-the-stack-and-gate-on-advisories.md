# 9. Pin the stack in one document, and fail a pull request on an advisory

- **Status**: Accepted. Supersedes "Pin TypeScript and ESLint below latest" ([0002](./0002-pin-typescript-and-eslint-below-latest.md))
- **Date**: 2026-11-11
- **Amended**: 2026-12-31. `pnpm check:audit` now fails the pull request that brings
  an advisory in, by comparing with its base, and no longer every pull request after
  a disclosure. One that comes out later is an issue within the week, from
  `.github/workflows/dependency-advisories.yml`. The registry has to answer only
  when the packages change.

## Context

An audit on 2026-11-11 found the scaffold's exact pins carrying 6 critical and 24
high advisories (26 with the MCP layer), among them remote code execution in
Next.js 16.3.1 and one HTTP client's MCP messages reaching another. Nothing had
surfaced it:

- No check read advisories. A green pull request said nothing about them.
- `engines.node` was the open range `>=22.11` while a dependency
  (Testcontainers 12) already needed `>=22.22`; install only warned.
- The stack was restated in `CLAUDE.md`, the README, `docs/TESTING.md`, the setup
  skill, CI and two decision records, so no copy was the true one, and the
  PostgreSQL and Node majors lived in four files each.
- ADR 0002 recorded two pins below latest; the audit found seven.

No layer needed replacing. The fix was the pins, and the gaps that let them rot.

## Decision

- **One stack document.** [stack.md](../architecture/stack.md) names every
  runtime, tool and package with its version, and every pin below latest with its
  reason and the command that rechecks it. Other docs point to it. `pnpm
  check:docs` runs `scripts/check-stack.ts`, which fails when the document and
  `package.json`, `.nvmrc`, `.postgres-version` or `railpack.json` disagree.
- **Pins stay exact, and the ones below latest are recorded, not resolved.**
  TypeScript 6 and ESLint 9 (peer-blocked through `eslint-config-next`, as ADR
  0002 found), postgres 3, vitest 4 and dotenv 17 (majors with migrations of
  their own), pnpm 10 and Node 24 (owner decisions).
- **One file per runtime major.** Node is `.nvmrc` (CI reads it), mirrored by a
  closed `engines.node` range and Railpack's `railpack.json`. PostgreSQL is
  `.postgres-version`, which CI's service, Testcontainers and `scripts/test-db.sh`
  read. The owner chose Node 24 and PostgreSQL 18.
- **Advisories fail the pull request.** `pnpm check:audit` (`pnpm audit
  --audit-level=high`) is on the `check:` line. Moderates are documented in the
  stack document, never suppressed with overrides.
- **Install refuses an engine mismatch.** `engineStrict: true` in
  `pnpm-workspace.yaml`, where pnpm 10 documents project settings.

## Consequences

- A disclosure against a pinned package fails the first pull request after it,
  which is when the fix is cheapest. The cost: a pull request can go red for a
  reason outside its diff, and the audit step needs the registry to answer.
- A version changed in `package.json` without the stack document fails
  `check:docs`, so the document cannot rot the way the restated copies did.
- ESLint 9 is end of life and cannot leave until `eslint-config-next`'s plugins
  accept ESLint 10. That is an open owner decision (a hand-assembled flat config
  without `eslint-config-next`, or another linter), not a version bump.
- Projects scaffolded earlier do not receive this: the payload is write-once. The
  harness release note for the version that ships this record carries the upgrade
  steps, in order, on the template repository's releases page.

## Alternatives considered

- **Bump the pins and stop there.** Fixes today's audit and leaves the next one
  to be found the same way.
- **Overrides or `peerDependencyRules` to take TypeScript 7 and ESLint 10, or to
  silence advisories.** Turns a visible constraint into an invisible one; the
  lint step would break at runtime instead of at install.
- **Renovate or Dependabot for npm.** Useful for the patch stream, but it does not
  stop a merge on an advisory, and without ignore rules it proposes every blocked
  major. Proposed separately, not adopted here.
