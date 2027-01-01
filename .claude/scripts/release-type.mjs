#!/usr/bin/env node
// Which kind of release does this range call for? Used by /release step 2.
//
//   release-type.mjs <last tag> <ref> [--current=<version>]
//
// The type follows from how commits are written, the convention the harness's
// own skills use:
//
//   breaking   `!` before the colon (`feat!:`, `fix(api)!:`), a line starting
//              `BREAKING CHANGE:` in the body, or a new migration that drops a
//              column or a table
//   feature    a subject starting `feat:` or `feat(scope):`
//   the rest   everything else
//
//              from 1.0       below 1.0
//   breaking   major          minor
//   feature    minor          minor
//   the rest   patch          patch
//
// Below 1.0 a breaking change is a minor, as semantic versioning leaves room
// for: 1.0 says "this is stable now", and that is a person's decision, never
// something to arrive at because a commit had an exclamation mark.
//
// It used to be a search for words, `remove` among them, and the harness puts
// a commit named "chore: remove signal files" in every merge. So every release
// had a hit: always `major` from 1.0 on, and `minor` could not be proposed.
// The words are still worth a person's eye, so an unmarked commit that carries
// one is printed as `look:`. It never moves the proposal.
//
// Exit 0 with the proposal, exit 2 when the range cannot be read: no commits
// to judge is not the same as nothing worth more than a patch. A cloud session
// works in a shallow clone, where a long range ends at the cut and looks
// complete, so the rest is fetched once, and a range that is still cut is not
// judged.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Not through `console`: a project may lint this folder with `no-console`.
const print = (line) => void process.stdout.write(`${line}\n`);
const complain = (line) => void process.stderr.write(`${line}\n`);

// The commits the harness itself writes. They carry no change of the project,
// so they are no reason for anything and not worth anyone's look.
const OWN = [
  /^chore\((context|journey|claim)\):/,
  /^chore: (remove|clean up) .*(signal files?|feature context|coordination record|bootstrap|preflight)/i,
  /^chore: (initiali[sz]e|re-?trigger|trigger|set feature name|retire feature context|release v?\d)/i,
  /^chore: (add|update) (the )?[a-z ]+ URL$/i,
  /^chore: (record|harness preflight|ADR claim|configure harness|stamp)/i,
  /^(release|journey|coordination|merge|back-?merge): ?/i,
  /^Merge (pull request|branch|remote-tracking branch|commit) /,
  /^docs: update documentation to match codebase$/,
];
export const isOwn = (subject) => OWN.some((pattern) => pattern.test(subject));

const BREAKING_SUBJECT = /^[a-z]+(\([^)]*\))?!:/i;
const BREAKING_BODY = /^BREAKING[ -]CHANGE:/m;
const FEATURE = /^feat(\([^)]*\))?!?:/i;
const LOOK = /\b(drop|remove|retire|rename|break)(s|ed|d|ing)?\b/i;
const DROPS = /\bDROP\s+(COLUMN|TABLE)\b/i;

// commits: [{ sha, subject, body }], migrations: [{ path, text }]
export function judge({ commits, migrations = [], current }) {
  const breaking = [];
  const features = [];
  const look = [];
  for (const { sha, subject, body = "" } of commits) {
    if (isOwn(subject)) continue;
    const line = `${sha.slice(0, 7)} ${subject}`;
    if (BREAKING_SUBJECT.test(subject) || BREAKING_BODY.test(body)) breaking.push(line);
    else {
      if (FEATURE.test(subject)) features.push(line);
      if (LOOK.test(subject)) look.push(line);
    }
  }
  for (const { path, text } of migrations) {
    const hit = text.split("\n").find((l) => DROPS.test(l));
    if (hit) breaking.push(`${path}: ${hit.trim()}`);
  }
  const stable = Number(String(current).replace(/^v/, "").split(".")[0]) >= 1;
  let type = "patch";
  if (breaking.length > 0) type = stable ? "major" : "minor";
  else if (features.length > 0) type = "minor";
  return { type, breaking, features, look };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

// Does the range hold a commit whose parents this clone does not have?
function cutShort(range) {
  let edge;
  try { edge = readFileSync(git("rev-parse", "--git-path", "shallow").trim(), "utf8").split("\n").filter(Boolean); } catch { return false; }
  const edges = new Set(edge);
  return git("rev-list", range).split("\n").some((sha) => edges.has(sha));
}

function readRange(from, to) {
  // No release yet: /release passes v0.0.0, which is no tag, and everything on
  // the branch is new.
  let known = true;
  try { git("rev-parse", "-q", "--verify", `${from}^{commit}`); } catch { known = false; }
  if (!known && from !== "v0.0.0") throw new Error(`${from} is not in this checkout`);
  const range = known ? `${from}..${to}` : to;
  if (cutShort(range)) {
    try { git("fetch", "-q", "--unshallow", "origin"); } catch { /* judged below */ }
    if (cutShort(range)) throw new Error("this clone is shallow and the range runs past its edge; run git fetch --unshallow");
  }
  const commits = git("log", "--format=%H%x1f%s%x1f%b%x1e", range)
    .split("\x1e").map((r) => r.replace(/^\n/, "")).filter(Boolean)
    .map((r) => { const [sha, subject, body] = r.split("\x1f"); return { sha, subject, body }; });
  const base = known ? from : git("hash-object", "-t", "tree", "/dev/null").trim();
  const added = git("diff", "--name-only", "--diff-filter=A", base, to, "--", "migrations", "drizzle", "prisma/migrations")
    .split("\n").filter((p) => p.endsWith(".sql"));
  return { commits, migrations: added.map((path) => ({ path, text: git("show", `${to}:${path}`) })) };
}

function main(argv) {
  const [from, to] = argv.filter((a) => !a.startsWith("--"));
  const current = argv.find((a) => a.startsWith("--current="))?.slice(10) || from;
  if (!from || !to) {
    complain("usage: release-type.mjs <last tag> <ref> [--current=<version>]");
    return 2;
  }
  let range;
  try {
    range = readRange(from, to);
  } catch (error) {
    complain(`release-type: the range ${from}..${to} cannot be read (${String(error.stderr || error.message).trim().split("\n")[0]}), so there is nothing to propose from`);
    return 2;
  }
  const { type, breaking, features, look } = judge({ ...range, current });
  print(`proposal: ${type}`);
  for (const line of breaking) print(`breaking: ${line}`);
  for (const line of features) print(`feature: ${line}`);
  for (const line of look) print(`look: ${line}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
