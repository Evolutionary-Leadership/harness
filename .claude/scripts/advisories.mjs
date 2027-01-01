#!/usr/bin/env node
// Known vulnerabilities in the packages this project runs: what a change adds,
// what was there already, and who hears about it.
//
//   gate [--base=<ref>]   For the check: line. Fails when this change brings in
//                         a high or critical advisory that <ref> does not have
//                         (default: the pull request's base, else preprod), or
//                         that it did not have when this branch left it.
//                         One that was there already is named and stops
//                         nothing: it is not this change's, and the weekly
//                         issue is about it. A change that leaves every
//                         lockfile alone adds nothing and asks nobody.
//   report                For the weekly workflow. Keeps ONE issue: opened when
//                         there is something, brought up to date while there
//                         is, closed when it is solved. When the check itself
//                         does not work, the issue says that. Every lockfile
//                         in the repository is looked at, not only the one at
//                         the root.
//   open                  One line about that issue for /status and
//                         /getting-started, or nothing when there is none.
//   command <chain>       The check: line as CI runs it. A chain that calls
//                         `pnpm check:audit` in a project whose script is still
//                         the one the harness wrote (every advisory fails every
//                         pull request) gets `gate` in its place. A script the
//                         project changed is the project's and stays.
//
// The package manager is recognised by its lockfile, as
// feature-branch-checks.yml does it. Exit 0: fine. 1: the change adds one, or
// the check did not work, and stderr says which. 2: usage. What the registry
// answers is data from outside: names and versions are checked for their shape
// before they are printed, and the advisory's own text is linked, not quoted.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Not through `console`: a project may lint this folder with `no-console`.
const print = (line) => void process.stdout.write(`${line}\n`);
const complain = (line) => void process.stderr.write(`${line}\n`);

const SERIOUS = ["high", "critical"];
export const LABEL = "known-vulnerability";
const MARK = "<!-- harness:known-vulnerabilities";
const FILES = ["package.json", "pnpm-workspace.yaml", ".npmrc", ".yarnrc.yml"];
const LOCKS = [["bun.lock", "bun"], ["bun.lockb", "bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"]];

class NotRead extends Error {}

export function managerOf(dir) {
  const found = LOCKS.find(([file]) => existsSync(join(dir, file)));
  return found ? { lock: found[0], name: found[1] } : null;
}

// ------------------------------------------------------- what they answer

const name = (v) => (typeof v === "string" && /^(@[\w.~-]+\/)?[\w.~-]+$/.test(v) ? v : "(unreadable name)");
const range = (v) => (typeof v === "string" && /^[\w\s.<>=|*^~&+,-]*$/.test(v) ? v.trim() : "");
const link = (v) => (typeof v === "string" && /^https:\/\/github\.com\/advisories\/GHSA(-[a-z0-9]{4}){3}$/.test(v) ? v : "");

// The version that solves it, from the range that has it.
export function solvedIn(vulnerable, patched) {
  const given = range(patched);
  if (given && given !== "<0.0.0") return given;
  const last = range(vulnerable).split("||").pop().trim();
  const below = last.match(/<\s*([\w.+-]+)$/);
  if (below) return `>=${below[1]}`;
  const upTo = last.match(/<=\s*([\w.+-]+)$/);
  return upTo ? `>${upTo[1]}` : "";
}

const finding = (pkg, a, vulnerable, patched) => ({
  package: name(pkg),
  severity: SERIOUS.includes(a.severity) ? a.severity : "low",
  url: link(a.url),
  id: link(a.url).split("/").pop() || String(a.id ?? a.source ?? ""),
  solved: solvedIn(vulnerable, patched),
});
const lines = (text) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));

// Every manager's JSON to one list. Throws on a shape that is no answer: an
// error object must never read as "nothing found".
export function read(manager, text, code) {
  let out;
  try {
    if (manager === "npm") {
      const { vulnerabilities } = JSON.parse(text);
      if (!vulnerabilities) throw new Error("no vulnerabilities in the answer");
      out = Object.entries(vulnerabilities).flatMap(([pkg, v]) => v.via.filter((x) => typeof x === "object").map((x) => finding(x.name ?? pkg, x, x.range)));
    } else if (manager === "pnpm") {
      const { advisories } = JSON.parse(text);
      if (!advisories) throw new Error("no advisories in the answer");
      out = Object.values(advisories).map((a) => finding(a.module_name, a, a.vulnerable_versions, a.patched_versions));
    } else if (manager === "yarn1") {
      const all = lines(text);
      if (!all.some((l) => l.type === "auditSummary")) throw new Error("no summary in the answer");
      out = all.filter((l) => l.type === "auditAdvisory").map(({ data: { advisory: a } }) => finding(a.module_name, a, a.vulnerable_versions, a.patched_versions));
    } else if (manager === "yarn") {
      const all = lines(text);
      if (code !== 0 && all.length === 0) throw new Error("no answer");
      out = all.map((l) => {
        if (!l.children) throw new Error("an answer in another shape");
        return finding(l.value, { severity: String(l.children.Severity).toLowerCase(), url: l.children.URL, id: l.children.ID }, l.children["Vulnerable Versions"]);
      });
    } else {
      const all = JSON.parse(text);
      if (Object.values(all).some((v) => !Array.isArray(v))) throw new Error("an answer in another shape");
      out = Object.entries(all).flatMap(([pkg, list]) => list.map((a) => finding(pkg, a, a.vulnerable_versions)));
    }
  } catch (error) {
    throw new NotRead(`${manager} audit gave no usable answer (${error.message})`);
  }
  const seen = new Map(out.filter((f) => SERIOUS.includes(f.severity)).map((f) => [`${f.package} ${f.id}`, f]));
  return [...seen.values()].sort((a, b) => a.severity.localeCompare(b.severity) || a.package.localeCompare(b.package) || a.id.localeCompare(b.id));
}

// A project can carry its own yarn. That one is run by hand, so a copy of the
// project's lockfile somewhere else is asked with the same yarn.
function yarnOf(dir) {
  try {
    const own = readFileSync(join(dir, ".yarnrc.yml"), "utf8").match(/^yarnPath:[ \t]*["']?([^"'\r\n#]+)/m)?.[1].trim();
    return own && existsSync(join(dir, own)) ? [process.execPath, resolve(dir, own)] : null;
  } catch { return null; }
}

function audit(dir, from = dir) {
  const manager = managerOf(dir);
  if (!manager) return [];
  // Where the manager is not installed, npx fetches it for this one question.
  let via = (manager.name === "yarn" && yarnOf(from)) || [manager.name];
  const run = (args) => {
    const ask = () => spawnSync(via[0], [...via.slice(1), ...args], { cwd: dir, encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 28 });
    const answer = ask();
    if (answer.error?.code !== "ENOENT" || via[0] === "npx") return answer;
    via = ["npx", "--yes", manager.name];
    return ask();
  };
  let shape = manager.name;
  let args = ["audit", "--json"];
  if (manager.name === "npm") args = ["audit", "--json", "--package-lock-only"];
  if (manager.name === "yarn") {
    if (/^1\./.test(run(["--version"]).stdout ?? "")) shape = "yarn1";
    else args = ["npm", "audit", "--all", "--recursive", "--json"];
  }
  let result;
  // A registry that does not answer once is not a finding, nor an all-clear.
  for (let attempt = 1; ; attempt++) {
    result = run(args);
    if (result.error?.code === "ENOENT") throw new NotRead(`${manager.name} is not installed here`);
    try {
      return read(shape, result.stdout ?? "", result.status);
    } catch (error) {
      if (attempt === 3) throw error;
      spawnSync("sleep", [String(attempt * Number(process.env.ADVISORIES_WAIT ?? 5))]);
    }
  }
}

// ------------------------------------------------------------------ gate

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
const show = (f) => `${f.package} (${f.severity}, ${f.solved ? `solved in ${f.solved}` : "no solution known yet"}) ${f.url}`.trim();

// Where this change left its base. Not the tip of it: what the base solved in
// the meantime is not something this change brings in.
function leftAt(ref, branch) {
  const shallow = existsSync(git("rev-parse", "--git-path", "shallow").trim());
  const head = git("rev-parse", "HEAD").trim();
  // A pull request is checked out as a merge, and its first parent is the base.
  const parents = git("cat-file", "-p", "HEAD").split("\n\n")[0].split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
  if (process.env.GITHUB_EVENT_NAME === "pull_request" && process.env.GITHUB_SHA === head && parents.length === 2) {
    if (shallow) try { git("fetch", "-q", "--depth=1", "origin", parents[0]); } catch { /* seen where it is read */ }
    return parents[0];
  }
  // A checkout of one commit does not know what came before it. The history
  // alone is small; the files come when they are asked for.
  if (shallow && branch) try { git("fetch", "-q", "--unshallow", "--filter=tree:0", "origin", `+refs/heads/${branch}:${ref}`, head); } catch { /* the tip will do */ }
  try { return git("merge-base", ref, "HEAD").trim(); } catch { return ref; }
}

function gate(base) {
  const dirs = folders();
  if (managerOf(".") && !dirs.includes(".")) dirs.unshift(".");
  if (dirs.length === 0) return print("advisories: no lockfile of npm, pnpm, yarn or bun here, so there is nothing to look up"), 0;
  const branch = base ? null : process.env.GITHUB_BASE_REF || "preprod";
  const ref = base ?? `refs/remotes/origin/${branch}`;
  if (branch) {
    // The checkout of a pull request holds one commit and no base.
    const shallow = existsSync(git("rev-parse", "--git-path", "shallow").trim());
    try { git("fetch", "-q", ...(shallow ? ["--depth=1"] : []), "origin", `+refs/heads/${branch}:${ref}`); } catch { /* seen below */ }
  }
  const files = (dir) => [managerOf(dir).lock, ...FILES].map((f) => (dir === "." ? f : `${dir}/${f}`));
  const now = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
  // Not in that commit is an answer; a commit that cannot be read is not.
  const at = (commit, file) => {
    try {
      return git("ls-tree", "--name-only", commit, "--", file).trim() ? git("show", `${commit}:${file}`) : null;
    } catch { throw new NotRead(`${file} could not be read at ${commit}`); }
  };
  const changed = (commit, list) => list.filter((dir) => files(dir).some((f) => at(commit, f) !== now(f)));

  let from = ref;
  let known = true;
  try { git("rev-parse", "-q", "--verify", `${ref}^{commit}`); } catch { known = false; }
  let mine = known ? changed(ref, dirs) : dirs;
  if (known && mine.length > 0) {
    from = leftAt(ref, branch);
    mine = changed(from, mine);
  }
  if (mine.length === 0) {
    print("advisories: this change leaves the packages as they are, so it adds none");
    return 0;
  }
  const added = [];
  const stay = [];
  for (const dir of mine) {
    const found = audit(dir).map((f) => ({ ...f, where: dir }));
    let old = [];
    if (found.length > 0 && known && at(from, files(dir)[0]) !== null) {
      const copy = mkdtempSync(join(tmpdir(), "advisories-"));
      try {
        files(dir).forEach((file, i) => {
          let text = at(from, file);
          // The copy has no .yarn folder, so nothing in it may point there.
          if (text !== null && file.endsWith(".yarnrc.yml")) text = text.replace(/^yarnPath:.*$/m, "").replace(/^plugins:[^\n]*\n(?:[ \t-][^\n]*\n?)*/m, "");
          if (text !== null) writeFileSync(join(copy, [managerOf(dir).lock, ...FILES][i]), text);
        });
        old = audit(copy, dir);
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    }
    const had = new Set(old.map((f) => `${f.package} ${f.id}`));
    for (const f of found) (had.has(`${f.package} ${f.id}`) ? stay : added).push(f);
  }
  const say = (f) => `  ${show(f)}${f.where === "." ? "" : ` in ${f.where}`}`;
  if (!known) complain(`advisories: ${ref} could not be read, so everything found counts as this change's`);
  if (stay.length > 0) print(`advisories: not from this change, and not held against it:\n${stay.map(say).join("\n")}`);
  if (added.length === 0) return print("advisories: this change adds no high or critical one"), 0;
  complain(`advisories: this change brings in:\n${added.map(say).join("\n")}`);
  return 1;
}

// ---------------------------------------------------------------- the issue

const repository = () => {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = git("remote", "get-url", "origin").trim().replace(/\/+$/, "").replace(/\.git$/, "");
  return url.split(/[:/]/).slice(-2).join("/");
};
let patience = 30_000;
function api(path, body, method) {
  const args = ["api", path, ...(method ? ["-X", method] : []), ...(body ? ["--input", "-"] : [])];
  const r = spawnSync("gh", args, { encoding: "utf8", input: body ? JSON.stringify(body) : undefined, timeout: patience, maxBuffer: 1 << 28 });
  if (r.error || r.status !== 0) throw new NotRead(`GitHub did not answer (${(r.error?.code === "ETIMEDOUT" ? "it took too long" : r.stderr || r.error?.message || "").trim().split("\n")[0]})`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}
const theIssue = (repo) =>
  api(`repos/${repo}/issues?state=open&labels=${LABEL}&per_page=100`).find((i) => !i.pull_request && i.body?.startsWith(MARK)) ?? null;

const quote = (v) => `\`${v}\``;
export function issueBody(found, pulls, broken) {
  const packages = [...new Set(found.map((f) => f.package))];
  const elsewhere = found.some((f) => (f.where ?? ".") !== ".");
  const places = (list) => [...new Set(list.map((f) => (f.where === "." ? "the root" : quote(f.where))))].join(", ");
  const worst = found.some((f) => f.severity === "critical") ? "critical" : found.length > 0 ? "high" : "none";
  const rows = packages.map((pkg) => {
    const mine = found.filter((f) => f.package === pkg);
    const solved = [...new Set(mine.map((f) => f.solved || "no solution known yet"))].map((v) => (v.startsWith("no ") ? v : quote(v))).join(", ");
    const pull = pulls.filter((p) => p.packages.includes(pkg)).map((p) => `#${p.number}`).join(", ") || "none open";
    const severity = mine.some((f) => f.severity === "critical") ? "**critical**" : "high";
    return `| ${quote(pkg)} | ${severity} | ${solved} | ${pull} | ${[...new Set(mine.map((f) => (f.url ? `[${f.id}](${f.url})` : f.id)))].join(", ")} |${elsewhere ? ` ${places(mine)} |` : ""}`;
  });
  return [
    `${MARK} worst=${worst} packages=${packages.join(",")} -->`,
    ...(broken ? [`**The weekly check did not work:** ${broken}. What is below is what the last check that did work found. Until it works again nobody hears about new ones.`, ""] : []),
    ...(found.length > 0
      ? ["These packages, in the versions this project runs, have a known vulnerability that is high or critical.", "", `| Package | Severity | Solved in | Dependabot | Advisory |${elsewhere ? " Where |" : ""}`, `|---|---|---|---|---|${elsewhere ? "---|" : ""}`, ...rows, "",
        "Update them, or merge the pull request named above. A package that came in through another one is updated by updating that one. This issue is brought up to date every week and after every merge that changes the lockfile, and closes by itself when nothing is left. It holds up no merge: a pull request is only stopped by what it adds itself."]
      : []),
  ].join("\n");
}
// What an earlier body said, so a week in which the check fails loses nothing.
const tableOf = (body) => (body.includes("| Package |") ? body.slice(body.indexOf("These packages,")) : "");

// The folders of every lockfile git knows, the root first.
function folders() {
  const all = git("ls-files", "--", ...LOCKS.flatMap(([file]) => [file, `**/${file}`])).split("\n").filter((f) => f && existsSync(f));
  return [...new Set(all.map((f) => dirname(f)))].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function report() {
  const repo = repository();
  const found = [];
  const failed = [];
  const dirs = folders();
  if (dirs.length === 0) print("::notice::No lockfile of npm, pnpm, yarn or bun here, so there are no packages to watch.");
  for (const dir of dirs) {
    try { found.push(...audit(dir).map((f) => ({ ...f, where: dir }))); } catch (error) {
      if (!(error instanceof NotRead)) throw error;
      failed.push(dir === "." ? error.message : `${error.message} in ${dir}`);
    }
  }
  const broken = failed.join("; ");
  const issue = theIssue(repo);
  if (broken) {
    const first = issue?.body.split("\n")[0] ?? `${MARK} worst=none packages= -->`;
    const body = [first, issueBody([], [], broken).split("\n").slice(1).join("\n"), issue ? tableOf(issue.body) : ""].join("\n").trimEnd();
    if (!issue) api(`repos/${repo}/issues`, { title: "The weekly check for known vulnerabilities does not work", body, labels: [LABEL] });
    else if (issue.body !== body) api(`repos/${repo}/issues/${issue.number}`, { body }, "PATCH");
    complain(`::error::${broken}. Nothing is known about this week's vulnerabilities.`);
    return 1;
  }
  if (found.length === 0) {
    if (issue) {
      api(`repos/${repo}/issues/${issue.number}/comments`, { body: "Solved: no package in the lockfile has a known high or critical vulnerability any more." });
      api(`repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" }, "PATCH");
      print(`closed #${issue.number}`);
    } else print("no high or critical advisory");
    return 0;
  }
  const packages = [...new Set(found.map((f) => f.package))];
  const pulls = [];
  for (let page = 1; page <= 5; page++) {
    const list = api(`repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
    for (const p of list) {
      if (p.user?.login !== "dependabot[bot]") continue;
      // Its title, or the lines in which Dependabot itself says what it
      // updates. The rest of the text is other people's release notes.
      const text = [p.title, ...(p.body ?? "").split("\n").filter((l) => /^(Bumps|Updates|Removes) |^\| \[/.test(l))].join("\n");
      const names = packages.filter((pkg) => new RegExp(`(^|[\\s\`\\[(])${pkg.replace(/[.*+?^$()[\]{}|\\/]/g, "\\$&")}($|[\\s\`\\]),])`, "m").test(text));
      if (names.length > 0) pulls.push({ number: p.number, packages: names });
    }
    if (list.length < 100) break;
  }
  const body = issueBody(found, pulls);
  const title = `Known vulnerabilities in ${packages.length} package${packages.length === 1 ? "" : "s"} this project runs`;
  if (!issue) {
    const made = api(`repos/${repo}/issues`, { title, body, labels: [LABEL] });
    print(`opened #${made.number}`);
  } else if (issue.body !== body || issue.title !== title) {
    api(`repos/${repo}/issues/${issue.number}`, { title, body }, "PATCH");
    // An edit reaches nobody. A comment does, so what is new gets one.
    const fresh = found.filter((f, i) => !issue.body.includes(`[${f.id}]`) && found.findIndex((g) => g.package === f.package && g.id === f.id) === i);
    if (fresh.length > 0) api(`repos/${repo}/issues/${issue.number}/comments`, { body: `New since the last check:\n\n${fresh.map((f) => `- ${quote(f.package)}: ${f.severity}, ${f.solved ? `solved in ${quote(f.solved)}` : "no solution known yet"} (${f.url || f.id})`).join("\n")}` });
    print(`brought #${issue.number} up to date`);
  } else print(`#${issue.number} still says it`);
  return 0;
}

function open() {
  let issue;
  // Somebody is waiting for this one, and it is a line in passing.
  patience = Number(process.env.ADVISORIES_PATIENCE ?? 5000);
  try { issue = theIssue(repository()); } catch (error) {
    print(`known vulnerabilities: could not be looked up here (${error.message.replace(/\s+/g, " ").slice(0, 120)})`);
    return 0;
  }
  if (!issue) return 0;
  const [, worst, list] = issue.body.match(/worst=(\w+) packages=([\w@/.,~-]*) -->/) ?? [null, "none", ""];
  const packages = list.split(",").filter(Boolean);
  const broken = issue.body.includes("The weekly check did not work") ? "the weekly check does not work" : "";
  const what = packages.length > 0 ? `${worst}, in ${packages.slice(0, 4).join(", ")}${packages.length > 4 ? ` and ${packages.length - 4} more` : ""}` : "";
  print(`known vulnerabilities: #${issue.number}: ${[what, broken].filter(Boolean).join("; ")}`);
  return 0;
}

const HARNESS_AUDIT = "pnpm audit --audit-level=high";
export function commandFor(chain, scripts) {
  if (scripts?.["check:audit"] !== HARNESS_AUDIT) return chain;
  return chain.replace(/(^|&&\s*)pnpm (?:run )?check:audit(?=\s*(&&|$))/g, "$1node .claude/scripts/advisories.mjs gate");
}
function command(chain) {
  let scripts = {};
  try { scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts; } catch { /* a project without one */ }
  const result = commandFor(chain, scripts);
  if (result !== chain) complain("advisories: running the audit in this check: line as 'what this change adds'; the weekly issue has the rest");
  print(result);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, arg] = process.argv.slice(2);
  try {
    if (what === "gate" && (!arg || arg.startsWith("--base="))) process.exitCode = gate(arg?.slice(7));
    else if (what === "report") process.exitCode = report();
    else if (what === "open") process.exitCode = open();
    else if (what === "command" && arg !== undefined) process.exitCode = command(arg);
    else {
      complain("usage: advisories.mjs gate [--base=<ref>] | report | open | command <chain>");
      process.exitCode = 2;
    }
  } catch (error) {
    if (!(error instanceof NotRead)) throw error;
    complain(`advisories: ${error.message}. Nothing is known, so this is not a pass.`);
    process.exitCode = 1;
  }
}
