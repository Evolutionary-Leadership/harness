#!/usr/bin/env node
// Build the file plan for /harness-upgrade.
//
// The skill resolves a target version and shallow-clones that tag from the
// public template repo. This script answers the only question left: given
// that tree, this repo, and a variant, what should be written, created,
// deleted, skipped and never touched.
//
// It exists as a script rather than as prose in the skill because three of
// its rules are contracts a downstream user relies on and prose cannot
// prove:
//
//   1. Write-once files are never overwritten and never resurrected.
//   2. One-shot setup and bootstrap machinery is never written back into a
//      configured repo. A restored spine would sit armed in a repo that
//      must never run it again.
//   3. A downstream project's own README, LICENSE and NOTICE survive.
//      The published tree carries the template's copies at those same
//      paths. README is refused outright; LICENSE and NOTICE are
//      write-once, so a project that never received them still can.
//
// Path classification is derived from the path alone, matching the
// categorisation table in the upstream migrations/README.md (forge
// decision record 0025). Nothing here
// reads a migration file, and nothing compares variant strings: the
// variant selects a layer, and the layer is a directory.
//
// Usage:
//   harness-upgrade-plan.mjs --target <dir> --local <dir> --variant <v>
//                            [--previous <dir>] [--pretty] [--verbose]
//                            [--replace-commands]
//
//   --target    a checkout of the version being upgraded to
//   --local     the repository being upgraded
//   --variant   harness-plain | harness-railway
//   --previous  a checkout of the version currently installed. Optional.
//               Deletions are only ever proposed when it is supplied,
//               because without it a file that is absent from the target
//               is indistinguishable from a file the user wrote.
//
//   --verbose   include the full per-path `blocked` list. Off by default:
//               it runs to well over a hundred entries on a real tree and
//               `blockedSummary` is what a caller renders.
//   --replace-commands
//               the one mode that writes: apply the plan's `replaceCommands`
//               to the local .claude/settings.json and print what moved,
//               instead of printing a plan. Safe to run twice.
//
// The plan also carries `hazards`: things about THIS repository, read from
// its own stamp, that an upgrade would otherwise carry past in silence. They
// are not file operations and nothing here fixes them; they exist so the
// skill can stop and ask before it applies anything.
//
// Every entry's `source` is a path RELATIVE to the target tree, and the
// plan carries `targetRoot` once. An absolute mktemp path inlined into a
// hundred entries makes the output unreadable and impossible to diff
// between two runs, and the only thing a caller does with a source is join
// it back onto the root it already passed in.
//
// Prints a JSON plan on stdout. Exit 0 on success (an empty plan is a
// success), 1 when --replace-commands cannot read the local settings, 2 on a
// usage error, 3 when the target is not a rendered harness tree.

import { readdirSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

// The railway delta ships inside the published tree at this prefix, with
// every file stored at its final repo-relative path. Applying the overlay
// is therefore a prefix strip, not a translation table.
const RAILWAY_LAYER = join(".claude", "setup", "railway");

// Never written into a configured repository, in any class, under any
// circumstance.
//
// The first three are the one-shot /setup machinery, which deletes itself
// when it has run. The next two are workflows that remove themselves after
// a single use. The sentinels are their triggers. The last is the template
// repository's own README, which the published tree carries at exactly the
// path a downstream project uses for its own. LICENSE and NOTICE sit in
// the write-once set below rather than here, because a project that never
// received them should still be able to.
const BLOCKED_PREFIXES = [
  join(".claude", "setup") + sep,
  join(".claude", "skills", "setup") + sep,
];

const BLOCKED_FILES = new Set([
  join(".claude", "scripts", "setup.sh"),
  join(".github", "workflows", "harness-preflight.yml"),
  join(".github", "workflows", "harness-railway.yml"),
  ".harness-bootstrap",
  ".harness-preflight",
  "README.md",
]);

// Managed, but never brought back. `/setup` removes the CLAUDE.md snippet where
// it installs a whole CLAUDE.md, so where it is missing it is missing on
// purpose. Every upgrade offered it again.
const NEVER_RECREATED = new Set(["claude-md-snippet.md"]);

// Write-once. Created when missing, never overwritten, and never recreated
// once the user has deleted them. Evaluated per file, so a partial docs
// tree is completed rather than replaced.
//
// server.js, package.json and .gitignore are the app scaffold; docs/ and
// scripts/ are the documentation scaffold and its checker. LICENSE and
// NOTICE are here rather than in the blocklist because a scaffold that
// never received them should still get them, while one that has adapted
// them must keep its own.
const STARTER_PREFIXES = [`docs${sep}`, `scripts${sep}`];

// Harness-managed files that sit inside a starter prefix, so they must be
// named to escape it.
//
// `scripts/` is write-once because the documentation checker that lives
// there is a scaffold a project adapts. The spec loop is the opposite: it
// is machinery the harness maintains on the project's behalf, so a fix to
// the judge, the gate or the anchor checker has to reach every scaffold
// that carries one. Write-once would leave a project running the version
// of the judge it happened to scaffold with, forever, with nobody able to
// see that it had.
//
// This is a list rather than a prefix on purpose. A `scripts/spec/`
// directory would classify by shape and would then quietly claim any file
// a project later put there; naming the files means the harness owns
// exactly what it ships and nothing else under `scripts/`.
//
// `strip-em-dash.sh` is the same case: the em-dash hook's companion, which
// cleans generated text before the hook sees it. A project never adapts it,
// and a fix to it has to reach every scaffold the hook guards.
//
// The loop's other files need no entry: `.claude/scripts/` and
// `.claude/skills/` are managed trees that no starter prefix reaches, so
// the shared client, the judge prompt and the conflict protocol are
// already managed. That is the same decision, reached by the default.
const MANAGED_FILES = new Set([
  join("scripts", "check-spec.mjs"),
  join("scripts", "gate-run.mjs"),
  join("scripts", "judge-plan.mjs"),
  join("scripts", "retrieval.mjs"),
  join("scripts", "spec-test-claims.mjs"),
  join("scripts", "strip-em-dash.sh"),
]);

const STARTER_FILES = new Set([
  "server.js",
  "package.json",
  ".gitignore",
  "LICENSE",
  "NOTICE",
]);

// Configuration a project is expected to extend. Upstream ships defaults,
// the project adds to them, and replacing the file wholesale silently
// discards that: an added Dependabot ecosystem, a tuned deploy config, a
// hook the project registered itself. These are the "config" scope of the
// upstream categorisation table, and they are reported separately so the
// skill merges them instead of copying over them.
const CONFIG_FILES = new Set([
  join(".claude", "settings.json"),
  join(".github", "dependabot.yml"),
  "railway.json",
  ".env.example",
]);

// Amended in place rather than replaced: only its version line moves, so
// every other field a downstream repo carries survives the upgrade.
const STAMP = ".harness-version";

// The variant names in use before 0.4.4. A repo stamped that long ago
// still carries one, and it names the same two layers under a different
// spelling. The old skill compared these against migration metadata
// literally, so every later change classified as "does not apply" and the
// oldest repos silently got "nothing to do". Normalising here is what
// turns that silent no-op into a real plan.
const RETIRED_VARIANTS = new Map([
  ["harness-claude-github", "harness-plain"],
  ["harness-claude-github-railway", "harness-railway"],
]);

export function normaliseVariant(variant) {
  return RETIRED_VARIANTS.get(variant) ?? variant;
}

// Directories the harness owns outright. A deletion is only ever proposed
// for a path under one of these, so a retired harness file can be retired
// while a file the user added elsewhere is never touched.
const MANAGED_TREES = [
  join(".github", "workflows") + sep,
  join(".claude", "hooks") + sep,
  join(".claude", "skills") + sep,
  join(".claude", "scripts") + sep,
  join(".claude", "agents") + sep,
];

// Which blocklist entry refused a path. Returned so the plan can group a
// whole refused payload under one line instead of listing every file in it.
export function blockingRule(path) {
  if (BLOCKED_FILES.has(path)) return path;
  return BLOCKED_PREFIXES.find((prefix) => path.startsWith(prefix)) ?? null;
}

export function isBlocked(path) {
  return blockingRule(path) !== null;
}

export function isStarter(path) {
  if (MANAGED_FILES.has(path)) return false;
  return (
    STARTER_FILES.has(path) ||
    STARTER_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

export function inManagedTree(path) {
  return MANAGED_TREES.some((prefix) => path.startsWith(prefix));
}

// The three classes plus the stamp. Order matters: the blocklist wins over
// everything, so a path that is both blocked and starter-shaped (a docs
// file inside a quarantine, say) is still refused. MANAGED_FILES is read
// inside isStarter for the same reason, one rung lower: it lifts a path
// out of a starter prefix and can never lift one out of the blocklist.
export function classify(path) {
  if (isBlocked(path)) return "blocked";
  if (path === STAMP) return "stamp";
  if (CONFIG_FILES.has(path)) return "config";
  if (isStarter(path)) return "starter";
  return "managed";
}

// Walk a tree into a map of repo-relative path to absolute source file.
// .git is skipped because a checkout carries one and it is never content.
function walk(root) {
  const found = new Map();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const path = relative(root, absolute);
      if (entry.name === ".git") continue;
      // isFile() is false for a symlink, so symlinks in the published tree
      // are skipped rather than followed. No template file is one today,
      // and refusing to plan a link out of a downloaded tree is the safe
      // default if one ever appears.
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else if (entry.isFile()) {
        found.set(path, absolute);
      }
    }
  }
  return found;
}

// The published tree composed for one variant. The root is the plain
// layout; for railway the quarantine is overlaid on top of it, and the
// overlay wins on a colliding path.
//
// The quarantine is deliberately NOT skipped while walking the root. Its
// paths are caught by the blocklist instead, so they are reported as
// refused rather than silently unreachable, and the guarantee survives
// someone later changing how the walk works.
export function composeLayers(targetRoot, variant) {
  const composed = walk(targetRoot);
  if (variant !== "harness-railway") return composed;

  const overlayRoot = join(targetRoot, RAILWAY_LAYER);
  if (!existsSync(overlayRoot)) return composed;
  for (const [path, absolute] of walk(overlayRoot)) {
    composed.set(path, absolute);
  }
  return composed;
}

function sameContent(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

// configDelta against two files on disk. A file that cannot be read is the
// same refusal to judge as a format that cannot be parsed.
function readDelta(path, targetFile, localFile) {
  try {
    return configDelta(path, readFileSync(targetFile, "utf8"), readFileSync(localFile, "utf8"));
  } catch {
    return null;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// A tree is only safe to plan against if it is a RENDERED scaffold, not
// the repo that authors one.
//
// Nothing upstream guarantees this: `repo:` is user configuration, and a
// stale one points at the authoring repo. An external user gets a 404 and
// stops, but anyone who can read the authoring repo instead gets a
// plausible and badly wrong plan, proposing to write that repo's CLAUDE.md,
// VERSION, CHANGELOG.md and publishing workflows into their project.
//
// The authoring repo is recognised by carrying the template cell it
// renders from. A rendered scaffold never does.
export function assertRenderedTree(root) {
  if (existsSync(join(root, "templates", "harness"))) {
    throw new Error(
      "the target tree carries templates/harness/, so it is the repo that authors the harness rather than a rendered scaffold. Planning against it would write authoring files into this project. Check the repo: line in .harness-version, which should name the published template repo.",
    );
  }
  if (!existsSync(join(root, ".claude", "HARNESS.md"))) {
    throw new Error(
      "the target tree has no .claude/HARNESS.md, so it does not look like a harness release. Check the repo: line in .harness-version and the tag being targeted.",
    );
  }
}

// One `key: value` line out of a stamp, last occurrence wins, trimmed.
//
// This is the cell's third parser of `.harness-version`, and deliberately so:
// the other two ship with the spec loop's scripts, which a dormant scaffold
// never receives, and the planner must stay importable with no dependency on
// anything but itself.
function readStampKey(text, key) {
  let value = null;
  for (const line of text.split("\n")) {
    const match = line.match(new RegExp(`^${key}: *(.*)$`));
    if (match) value = match[1].trim();
  }
  return value;
}

// Things about the repository being upgraded that would otherwise pass in
// silence. Pure: it reads the stamp's text and nothing else.
//
// `spec-loop-armed-without-product`. `spec_product:` is the switch for the
// whole spec loop: with no key, `check-spec.mjs` prints one line and exits 0
// before it reads a credential or walks the tree. That is correct for a
// repository that never connected a specification, and catastrophic for one
// that DID: its `check:` line still runs the checker, the anchor gate stops
// enforcing, and the build stays green. A gate that reports success because
// it stopped looking is the worst shape a failure can take, and an upgrade is
// the moment the shape changes under the repository.
//
// The two spellings are both the same arming: the `check:spec` script a
// connected project adds, and the checker invoked by path. A false positive
// here costs one question with both fixes in it; a false negative costs a
// gate nobody knows has stopped.
export function hazardsFromStamp(text) {
  const hazards = [];
  const check = readStampKey(text, "check") ?? "";
  const product = readStampKey(text, "spec_product") ?? "";
  const armed = check.includes("check:spec") || check.includes("check-spec.mjs");
  if (armed && product === "") {
    hazards.push({
      id: "spec-loop-armed-without-product",
      summary:
        "this repository's check: line runs check:spec, but .harness-version carries no spec_product: key. From this version on, the checker prints `spec loop not connected` and exits 0 before it looks at anything, so the anchor gate stops enforcing and nothing goes red.",
      fix: "Add `spec_product: <slug>` to .harness-version, naming the Spec Universe product this repository's specification lives under. If the loop is meant to be dormant, drop `check:spec` from the `check:` line instead, so the stamp stops claiming a gate that is not running.",
    });
  }
  return hazards;
}

function readHazards(localRoot) {
  try {
    return hazardsFromStamp(readFileSync(join(localRoot, STAMP), "utf8"));
  } catch {
    // No stamp, or one that cannot be read. The skill has already stopped on
    // a missing stamp by the time it gets here, and a planner that threw
    // would turn a missing file into a failed plan.
    return [];
  }
}

// Every leaf key path of a parsed object, dotted. An array is a leaf: what
// is being asked is which SETTINGS exist, and a list is one setting whose
// value the project chose.
function keyPaths(value, prefix = "") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  const out = [];
  for (const [k, v] of Object.entries(value)) {
    out.push(...keyPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return out.length > 0 ? out : prefix ? [prefix] : [];
}

// A config file parsed into a plain object, or null when the format cannot
// be read exactly. Null is a refusal to judge, not an empty answer: the
// caller keeps the entry a plain merge rather than claiming anything.
//
// JSON is parsed. Dotenv becomes an object of its variable names, so one
// walk serves both. YAML deliberately is NOT read, though
// .github/dependabot.yml is the one YAML config the cell ships: a
// zero-dependency indentation scan cannot tell a SECOND `updates:` entry
// from a repeat of the first, so it would report "the target introduces
// nothing" for a target that introduces a whole new ecosystem.
function configValue(path, text) {
  if (path.endsWith(".json")) {
    try {
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  // .env.example is the only dotenv config the cell ships, but the prefix
  // covers a project that carries a sibling under the same class.
  const name = path.split(/[\\/]/).pop();
  if (name.startsWith(".env")) {
    const keys = {};
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (match) keys[match[1]] = "";
    }
    return keys;
  }
  return null;
}

// The keys a config file sets, or null when it cannot be read exactly.
// scripts/check-dogfood.mjs imports this so the forge's own gate and a
// downstream upgrade compare the same thing.
export function configKeys(path, text) {
  const value = configValue(path, text);
  return value === null ? null : new Set(keyPaths(value));
}

// Every hook command in a settings object, with where it hangs.
function hookHandlers(settings) {
  const out = [];
  for (const [event, entries] of Object.entries(settings?.hooks ?? {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const handler of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        if (typeof handler?.command === "string") out.push({ event, entry, handler });
      }
    }
  }
  return out;
}

// What a hook command runs, with its spelling taken out: quotes, a leading
// `bash`, CLAUDE_PROJECT_DIR and a leading `./`.
export function commandKey(command) {
  return command
    .replace(/["']/g, "")
    .replace(/^\s*bash\s+/, "")
    .replace(/\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR(?::?-[^}]*)?\})\//g, "")
    .replace(/(^|\s)\.\//g, "$1");
}

// The harness's own hook commands this project carries in another spelling
// than the target's, as { from, to }.
//
// These are the one value a merge replaces. A respelled command is the
// harness correcting itself (a relative path that stopped resolving after a
// `cd`), so adding it beside the old one keeps the fault and wires the hook
// twice. Which commands are the harness's is read off the target rather than
// kept in a table, so the next respelling needs no edit here; a hook the
// target does not ship is never matched.
function commandsToReplace(target, local) {
  const current = new Map(hookHandlers(target).map(({ handler }) => [commandKey(handler.command), handler.command]));
  const found = new Map();
  for (const { handler } of hookHandlers(local)) {
    const to = current.get(commandKey(handler.command));
    if (to !== undefined && to !== handler.command) found.set(handler.command, to);
  }
  return [...found].map(([from, to]) => ({ from, to }));
}

// A copy of the settings with each `from` replaced by its `to` in place.
// Where that leaves one matcher running the same command twice, because an
// earlier upgrade had put the new spelling beside the old, the first stays,
// where the project had it, with whatever the project set on either.
function withCommandsReplaced(settings, replacements) {
  const out = structuredClone(settings);
  const renamed = new Map(replacements.map(({ from, to }) => [from, to]));
  const ours = new Set(renamed.values());
  const seen = new Map();
  const doubled = new Set();
  for (const { event, entry, handler } of hookHandlers(out)) {
    if (renamed.has(handler.command)) handler.command = renamed.get(handler.command);
    if (!ours.has(handler.command)) continue;
    const key = JSON.stringify([event, entry.matcher, handler.if, handler.command]);
    const first = seen.get(key);
    if (first === undefined) seen.set(key, handler);
    else {
      Object.assign(first, { ...handler, ...first });
      doubled.add(handler);
    }
  }
  if (doubled.size === 0) return out;
  for (const [event, entries] of Object.entries(out.hooks)) {
    if (!Array.isArray(entries)) continue;
    out.hooks[event] = entries.filter((entry) => {
      if (!Array.isArray(entry?.hooks) || !entry.hooks.some((h) => doubled.has(h))) return true;
      entry.hooks = entry.hooks.filter((h) => !doubled.has(h));
      return entry.hooks.length > 0;
    });
  }
  return out;
}

// The same replacement on a settings file's text, or null when there is
// nothing to replace or either side cannot be read. The text is edited in
// place, so the file keeps its own layout, and written out again only when a
// doubled entry has to go. scripts/check-dogfood.mjs imports this so the forge
// fixes itself the way an upgrade fixes a project.
export function replaceCommandsIn(path, targetText, localText) {
  const target = configValue(path, targetText);
  const local = configValue(path, localText);
  if (target === null || local === null) return null;
  const replacements = commandsToReplace(target, local);
  if (replacements.length === 0) return null;
  const replaced = withCommandsReplaced(local, replacements);
  const inPlace = replacements.reduce((text, { from, to }) => text.replaceAll(JSON.stringify(from), () => JSON.stringify(to)), localText);
  if (JSON.stringify(configValue(path, inPlace)) === JSON.stringify(replaced)) return { replacements, text: inPlace };
  const indent = localText.match(/^[ \t]+(?=")/m)?.[0] ?? "  ";
  const end = localText.endsWith("\n") ? "\n" : "";
  return { replacements, text: JSON.stringify(replaced, null, indent) + end };
}

// The part of a hook entry the local list does not have. An entry is a
// matcher plus the hooks it runs, and a project adds its own hooks to the
// harness's matchers, so comparing entries whole would offer every hook of a
// shared matcher again. A handler counts as present only when the local one
// also carries every field the target sets: a field the harness added is
// still reported.
function missingHooks(entry, local) {
  const wired = local.filter((e) => e?.matcher === entry.matcher && Array.isArray(e.hooks)).flatMap((e) => e.hooks);
  const hooks = entry.hooks.filter((h) =>
    !wired.some((w) =>
      typeof h.command === "string"
        ? w?.command === h.command && w.if === h.if && Object.keys(h).every((k) => k in w)
        : JSON.stringify(w) === JSON.stringify(h)));
  return hooks.length > 0 ? [{ ...entry, hooks }] : [];
}

// Key paths where the target sets a list carrying entries the local list
// does not. An array is a leaf to `keyPaths`, because a list is one
// setting whose value a project chooses, and for `railway.json`'s
// `watchPatterns` that is exactly right. It is exactly WRONG for
// `.claude/settings.json`, where the harness accumulates hooks and
// permissions INTO a list and a new entry is a new behaviour the project
// must receive. Neither shape can be told from the other by inspection, so
// this reports the difference instead of ruling on it, and the caller makes
// it a third outcome rather than folding it into either of the first two.
//
// Membership is by serialised element, so reordering a list is not an
// addition. A key the local side lacks entirely is a new KEY and is left to
// `keyPaths`.
function newListPaths(target, local, prefix = "") {
  return Object.keys(newListEntries(target, local, prefix));
}

// The same walk, keeping WHAT is missing: key path to the target's entries
// the local list lacks, in the target's order. `newLists` says which lists
// differ; this says by how much, so the skill can render the entries and, for
// the lists the harness owns (`permissions.allow` in `.claude/settings.json`),
// add them beside the project's own without rewriting a single one of those.
function newListEntries(target, local, prefix = "") {
  if (Array.isArray(target)) {
    if (!Array.isArray(local)) return {};
    const have = new Set(local.map((entry) => JSON.stringify(entry)));
    const missing = target
      .filter((entry) => !have.has(JSON.stringify(entry)))
      .flatMap((entry) => (Array.isArray(entry?.hooks) ? missingHooks(entry, local) : [entry]));
    return missing.length > 0 ? { [prefix]: missing } : {};
  }
  if (target === null || typeof target !== "object") return {};
  if (local === null || typeof local !== "object" || Array.isArray(local)) return {};
  const out = {};
  for (const [k, v] of Object.entries(target)) {
    if (!(k in local)) continue;
    Object.assign(out, newListEntries(v, local[k], prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

// What a merge of the target's config into the local one would actually
// bring. `null` means the question could not be answered.
//
// This exists because "config to merge" had exactly one model of a
// divergence: the same file with different additions. A project can also
// have SUPERSEDED the template's default outright. railway.json (whose
// values the Railway workflows put on the live service) is the
// case: the cell ships the generic scaffold default (`node server.js`,
// npm, a Prisma migrate line) and a real project ships pnpm, drizzle and
// its own start command. The target introduces no key the project lacks,
// so there is nothing to add, and a literal reading of "add what the
// target introduced" ships a broken production deploy naming a server.js
// the same plan already reports as deleted by the user.
//
// Two fields rather than one, because "no key is missing" is NOT the same
// claim as "nothing is missing". Saying "expect no change" about a file
// that quietly gained a hook is the single error this detection must never
// make, and `newLists` is what keeps the two apart.
//
// The lists are compared as they stand once `replaceCommands` is applied, so
// a respelled command is reported as a replacement and never also as an
// entry to add.
export function configDelta(path, targetText, localText) {
  const target = configValue(path, targetText);
  const found = configValue(path, localText);
  if (target === null || found === null) return null;
  const replaceCommands = commandsToReplace(target, found);
  const local = replaceCommands.length > 0 ? withCommandsReplaced(found, replaceCommands) : found;
  const targetKeys = keyPaths(target);
  // A target that sets nothing readable proves nothing: an empty set is
  // trivially contained in anything, and reading "the project already has
  // everything" out of "I found no key" is the same false claim by another
  // route.
  if (targetKeys.length === 0) return null;
  const localKeys = new Set(keyPaths(local));
  return {
    newKeys: targetKeys.filter((k) => !localKeys.has(k)).sort(),
    newLists: newListPaths(target, local).sort(),
    newEntries: newListEntries(target, local),
    replaceCommands,
  };
}

// Build the plan. `previous` is optional; without it no deletion is ever
// proposed, because a file absent from the target cannot be told apart
// from a file the user wrote.
export function buildPlan({ targetRoot, localRoot, variant, previousRoot }) {
  assertRenderedTree(targetRoot);
  if (previousRoot) assertRenderedTree(previousRoot);
  variant = normaliseVariant(variant);
  const plan = {
    variant,
    targetRoot,
    update: [],
    create: [],
    delete: [],
    skipped: [],
    blocked: [],
    stamp: null,
    blockedSummary: [],
    deletionsDetected: Boolean(previousRoot),
    hazards: readHazards(localRoot),
  };

  const target = composeLayers(targetRoot, variant);

  // The installed version's tree, when it was available. It is what makes
  // "the user deleted this" distinguishable from "this was never
  // installed", which the write-once contract turns on.
  const previous = previousRoot ? composeLayers(previousRoot, variant) : null;

  for (const path of [...target.keys()].sort()) {
    const absolute = target.get(path);
    // Relative to the target root, which the plan carries once. A caller
    // joins it back on; the railway overlay's own prefix survives the
    // relativisation, so an entry still says which layer it came from.
    const source = relative(targetRoot, absolute);
    const local = join(localRoot, path);
    const present = isFile(local);

    switch (classify(path)) {
      case "blocked":
        plan.blocked.push({ path, rule: blockingRule(path) });
        break;

      case "stamp":
        // Never replaced wholesale. The skill rewrites one line.
        plan.stamp = { path, action: "amend-version-line" };
        break;

      case "starter":
        // Write-once cuts both ways: never overwritten, and never
        // recreated once the user has removed it. Both halves are the
        // contract (upstream migrations/README.md, decision record 0001),
        // and only the second needs the previous tree to see.
        if (present) {
          plan.skipped.push({ path, reason: "write-once, already present" });
        } else if (previous?.has(path)) {
          plan.skipped.push({ path, reason: "write-once, removed by the user" });
        } else if (previous) {
          plan.create.push({ path, source, class: "starter" });
        } else {
          // No previous tree, so a file the user deleted looks exactly
          // like one that was never installed. Offer it, and say that the
          // distinction could not be made rather than implying it was.
          plan.create.push({ path, source, class: "starter", unverified: true });
        }
        break;

      case "config":
        // Never a straight copy. Missing is a plain create; present and
        // different is a merge the skill has to perform by hand, and
        // saying so is what stops the project's own entries being
        // silently dropped.
        //
        // There are four shapes of difference, not one, and the entry
        // names which:
        //
        //   merge: true          the target sets keys this project lacks.
        //                        `newKeys` says which, and `newLists` any
        //                        list it also extends.
        //   merge: "values-only" no key is missing, but a list the target
        //                        sets carries entries this one does not
        //                        (`newLists`). Whether to take them depends
        //                        on whether the harness owns that list, so
        //                        it is put to the user rather than ruled on.
        //   merge: "replace"     nothing is absent, but this project runs
        //                        the harness's own hook commands in an older
        //                        spelling. `replaceCommands` says which, and
        //                        rides along with the first two as well.
        //   merge: "superseded"  nothing the target sets is absent here.
        //                        The merge would change nothing, and the
        //                        difference is values this project chose.
        //
        // All four stay in `update` rather than being dropped, because a
        // template default that has diverged is worth seeing; what changes
        // is how the skill renders it. Every string is truthy, so a caller
        // still testing `merge` for truthiness cannot read one as a copy.
        if (!present) {
          plan.create.push({ path, source, class: "config" });
        } else if (!sameContent(absolute, local)) {
          const delta = readDelta(path, absolute, local);
          const entry = { path, source, class: "config", merge: true };
          if (delta && delta.newKeys.length === 0 && delta.newLists.length === 0) {
            entry.merge = delta.replaceCommands.length > 0 ? "replace" : "superseded";
          } else if (delta && delta.newKeys.length === 0) {
            entry.merge = "values-only";
            entry.newLists = delta.newLists;
            entry.newEntries = delta.newEntries;
          } else if (delta) {
            entry.newKeys = delta.newKeys;
            if (delta.newLists.length > 0) {
              entry.newLists = delta.newLists;
              entry.newEntries = delta.newEntries;
            }
          }
          if (delta?.replaceCommands.length > 0) entry.replaceCommands = delta.replaceCommands;
          plan.update.push(entry);
        }
        break;

      default:
        if (!present && NEVER_RECREATED.has(path)) {
          plan.skipped.push({ path, reason: "removed on purpose, by /setup or by the project" });
        } else if (!present) {
          plan.create.push({ path, source, class: "managed" });
        } else if (!sameContent(absolute, local)) {
          plan.update.push({ path, source, class: "managed" });
        }
        break;
    }
  }

  if (previous) {
    // A path the installed version shipped, the target no longer ships,
    // and that sits in a tree the harness owns outright. Anything else,
    // including a skill the user added themselves, is left alone.
    for (const path of [...previous.keys()].sort()) {
      if (target.has(path)) continue;
      if (classify(path) !== "managed") continue;
      if (!inManagedTree(path)) continue;
      if (!isFile(join(localRoot, path))) continue;
      plan.delete.push({ path, reason: "retired by the harness" });
    }
  }

  // The refused set is dominated by the setup payloads, which run to
  // hundreds of files. Group it so the skill can report one line per rule
  // rather than an unreadable wall, while the per-path list stays available
  // for anything that needs to prove a specific path was refused.
  plan.blockedSummary = [...plan.blocked
    .reduce((acc, entry) => acc.set(entry.rule, (acc.get(entry.rule) ?? 0) + 1), new Map())]
    .map(([rule, count]) => ({ rule, count }))
    .sort((a, b) => a.rule.localeCompare(b.rule));

  return plan;
}

// `--replace-commands`: do in the local tree what the plan's
// `replaceCommands` says, and report it one command per line. A settings file
// that cannot be read throws: "nothing to replace" would be a false all-clear.
function applyReplacements(plan, localRoot) {
  const lines = [];
  const settings = join(localRoot, ".claude", "settings.json");
  if (isFile(settings) && configValue(settings, readFileSync(settings, "utf8")) === null) {
    throw new Error(".claude/settings.json could not be read as JSON, so nothing was replaced. Replace the harness's old hook commands in it by hand.");
  }
  for (const { path, source } of plan.update.filter((e) => e.replaceCommands)) {
    const local = join(localRoot, path);
    const { replacements, text } = replaceCommandsIn(path, readFileSync(join(plan.targetRoot, source), "utf8"), readFileSync(local, "utf8"));
    writeFileSync(local, text);
    for (const { from, to } of replacements) lines.push(`${path}: ${from} -> ${to}`);
  }
  return `${lines.length > 0 ? lines.join("\n") : "nothing to replace: no hook command here is an older spelling of the harness's own"}\n`;
}

function parseArgs(argv) {
  const args = { pretty: false, verbose: false, replaceCommands: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--pretty") {
      args.pretty = true;
      continue;
    }
    if (flag === "--verbose") {
      args.verbose = true;
      continue;
    }
    if (flag === "--replace-commands") {
      args.replaceCommands = true;
      continue;
    }
    // Reject an unknown flag before asking for its value, so a typo
    // reports the typo rather than a confusing "needs a value".
    const takesValue = {
      "--target": "targetRoot",
      "--local": "localRoot",
      "--variant": "variant",
      "--previous": "previousRoot",
    };
    if (!(flag in takesValue)) throw new Error(`unknown option ${flag}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    args[takesValue[flag]] = value;
  }
  return args;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  for (const required of ["targetRoot", "localRoot", "variant"]) {
    if (!args[required]) {
      process.stderr.write("usage: harness-upgrade-plan.mjs --target <dir> --local <dir> --variant <v> [--previous <dir>] [--pretty] [--verbose] [--replace-commands]\n");
      return 2;
    }
  }
  // buildPlan normalises too; this is the CLI's own rejection of a name
  // that maps to no layer, which buildPlan deliberately does not make.
  const variant = normaliseVariant(args.variant);
  if (variant !== "harness-plain" && variant !== "harness-railway") {
    process.stderr.write(`unknown variant ${args.variant}; expected harness-plain or harness-railway\n`);
    return 2;
  }
  let plan;
  try {
    plan = buildPlan(args);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 3;
  }
  if (args.replaceCommands) {
    try {
      process.stdout.write(applyReplacements(plan, args.localRoot));
      return 0;
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
  }
  // The refused set runs to well over a hundred entries on a real tree,
  // dominated by the setup payloads, and the caller renders the grouped
  // summary rather than the list. Emitting both by default would put
  // thousands of tokens of noise in front of whoever reads this.
  const emitted = args.verbose ? plan : { ...plan, blocked: undefined };
  process.stdout.write(JSON.stringify(emitted, null, args.pretty ? 2 : 0) + "\n");
  return 0;
}

// Importable for tests, runnable as a script.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
