# Glossary

Domain vocabulary. One row per term, each pointing at the file or ADR that
defines it. A term belongs here as soon as it appears in a type name, a table
name, or a conversation where two people could mean different things by it.

Rules:

- The **canonical home** column is the single place the term is defined. This
  file points there; it does not duplicate the definition.
- If a term has a different meaning in the UI than in the database, that is
  two rows, not one sentence with a "but".
- Keep terms alphabetical. The ordering is a grep anchor.
- Deprecated terms stay listed with their replacement, because old code and
  old sessions still use them.

## Terms

| Term | Means | Canonical home |
|---|---|---|
| _(add your first domain term here)_ | | |

## Deprecated

| Old term | Use instead | Retired |
|---|---|---|
| "Preview environment", "preview" | "Feature environment" (Dutch: "feature omgeving"): the environment of one feature branch, beside production and preprod. A few names that scripts read keep the old spelling: the flag `--preview=`, the `preview:` line of `.harness-feature`, the status `deploy/preview` | 2026-12-23 |
