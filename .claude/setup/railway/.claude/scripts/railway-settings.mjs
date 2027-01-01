#!/usr/bin/env node
// Put this project's own deploy settings on its Railway service, and tell
// what Railway really holds.
//
// Railway used to read railway.json by itself on every deploy: the start
// command that runs the migrations, the watch paths, the restart policy, the
// health check. It stops doing that on 2027-01-01, and a service created
// before then never had those values: they lived in the file and in the last
// deployment's metadata, never in the service's settings. Without a start
// command the builder falls back to `npm start`, so the site comes up on a
// database nobody migrated.
//
// railway.json stays the file a project edits. This script is what puts it on
// the service, from the workflows, because only they hold the Railway token.
//
//   apply           --environment=<name> [--ref=<git ref>] [--commit=<sha>] [--history=<git ref>]
//       Write the settings railway.json makes and read them back. **A value of
//       the project's own on the service is never overwritten**: only an empty
//       setting, Railway's default, or a value railway.json itself once held
//       is ours to change. Anything else stays, and the difference is said.
//       The same rule clears a setting the file no longer makes, or sets to
//       `null`: a release taken back must not leave its health check behind.
//       "Once held" is read from the history of --ref, and of --history, the
//       branch whose environment this one was forked from, so it needs a
//       checkout with that history. With --commit, start a deploy
//       of that commit when the newest deployment runs with other settings.
//       Exit 1 when a setting did not land.
//   watch-patterns  --environment=<name>
//       Print the watch paths Railway holds, one per line. Nothing printed
//       and exit 0 means it holds none, so every change deploys.
//   started         --environment=<name> --commit=<sha> [--ref=<git ref>] [--history=<git ref>] [--wait=<s>]
//       Did the deployment that serves start with the project's own command?
//       Exit 0 yes (or the project sets none), 10 no, 11 when it started with
//       a command of the service's own, which was left there and may not
//       migrate. Never 1: that is what a script that is missing or broken
//       exits with, and it answers nothing.
//
// Exit 3 on any command: Railway could not be read, which is never an answer.
// --ref reads railway.json from that commit instead of the working tree.
// Credentials: RAILWAY_ACCOUNT_TOKEN and RAILWAY_PROJECT_ID. No variable is
// read or printed here; the values are the ones committed in railway.json.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = process.env.RAILWAY_API_URL || "https://backboard.railway.com/graphql/v2";
const RETRY_MS = Number(process.env.RAILWAY_RETRY_MS ?? 5000);
const POLL_MS = Number(process.env.RAILWAY_POLL_MS ?? 15000);

// The settings railway.json can make, by the section that holds them. Each
// name is also the name on Railway's ServiceInstanceUpdateInput, which is why
// this is a list and not a mapping.
export const SETTINGS = {
  build: ["builder", "buildCommand", "dockerfilePath", "watchPatterns"],
  deploy: [
    "startCommand", "preDeployCommand", "healthcheckPath", "healthcheckTimeout",
    "restartPolicyType", "restartPolicyMaxRetries", "overlapSeconds", "drainingSeconds",
    "numReplicas", "cronSchedule", "sleepApplication",
  ],
};
const NUMBERS = new Set([
  "healthcheckTimeout", "restartPolicyMaxRetries", "overlapSeconds", "drainingSeconds", "numReplicas",
]);
// Never empty on a service, so these can be changed and not cleared.
const ALWAYS_SET = new Set(["builder", "restartPolicyType", "restartPolicyMaxRetries"]);
// Set by the harness itself, from SERVICE_REGION in the workflows.
const PINNED_ELSEWHERE = new Set(["region", "multiRegionConfig"]);
const ALL = [...SETTINGS.build, ...SETTINGS.deploy];

// What railway.json asks for in one environment: `environments.<name>` wins
// over the top level, as it did when Railway read the file. `ignored` names
// what the file sets and this cannot carry, so nothing is dropped in silence.
export function settingsFrom(config, environment) {
  const want = {};
  const ignored = [];
  const layers = [["", config], [`environments.${environment}.`, config?.environments?.[environment]]];
  for (const [prefix, layer] of layers) {
    for (const [section, names] of Object.entries(SETTINGS)) {
      const block = layer?.[section];
      if (block === null || typeof block !== "object" || Array.isArray(block)) continue;
      for (const [name, value] of Object.entries(block)) {
        if (!names.includes(name)) ignored.push(`${prefix}${section}.${name}`);
        else if (value !== null) want[name] = normalise(name, value);
        else if (!ALWAYS_SET.has(name)) want[name] = cleared(name);
        else delete want[name];
      }
    }
  }
  // The API has no DOCKERFILE builder: a Dockerfile is chosen by its path.
  if (want.builder === "DOCKERFILE") {
    delete want.builder;
    want.dockerfilePath ??= "Dockerfile";
  }
  return { want, ignored: [...new Set(ignored)] };
}

function normalise(name, value) {
  // The file allows one command as a string, the API takes a list; the file
  // allows seconds as a string, the API takes a number.
  if (name === "preDeployCommand" && typeof value === "string") return [value];
  if (NUMBERS.has(name) && typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
  return value;
}

const cleared = (name) => (name === "watchPatterns" ? [] : null);

export function sameSetting(a, b) {
  const plain = (v) => (v === undefined || v === null || v === "" ? null : typeof v === "string" ? v.trim() : v);
  const list = (v) => (Array.isArray(v) && v.length > 0 ? v.map(plain) : Array.isArray(v) ? null : plain(v));
  return JSON.stringify(list(a)) === JSON.stringify(list(b));
}

export function missingSettings(want, have) {
  return Object.keys(want).filter((name) => !sameSetting(want[name], have?.[name]));
}

// What Railway fills in by itself. On a service these are not a choice.
const DEFAULTS = {
  builder: ["RAILPACK", "NIXPACKS"], restartPolicyType: ["ON_FAILURE"], restartPolicyMaxRetries: [10],
  healthcheckTimeout: [300], numReplicas: [1], sleepApplication: [false],
};

// What to write, what to leave and say, given what the service has and every
// value the file ever held per setting (`past`, name -> list).
export function plan({ want, have, past }) {
  const write = {};
  const own = [];
  const free = (name) => sameSetting(have?.[name], null) || (DEFAULTS[name] ?? []).some((v) => sameSetting(v, have[name]));
  const ours = (name) => (past[name] ?? []).some((v) => sameSetting(v, have[name]));
  for (const [name, value] of Object.entries(want)) {
    if (sameSetting(value, have?.[name])) continue;
    if (free(name) || ours(name)) write[name] = value;
    else own.push(name);
  }
  for (const name of Object.keys(past)) {
    if (!(name in want) && !ALWAYS_SET.has(name) && !free(name) && ours(name)) write[name] = cleared(name);
  }
  return { write, own };
}

// A setting as one deployment ran with it, from the metadata Railway keeps of
// it: null when it ran without, undefined when the metadata does not say.
export function ranWith(deployment, name) {
  const section = SETTINGS.build.includes(name) ? "build" : "deploy";
  const blocks = [deployment?.meta?.fileServiceManifest?.[section], deployment?.meta?.serviceManifest?.[section]]
    .filter((d) => d && typeof d === "object");
  if (blocks.length === 0) return undefined;
  const value = blocks.map((block) => block[name]).find((v) => v !== undefined && v !== null && v !== "");
  return value === undefined ? null : normalise(name, value);
}
export const startedCommand = (deployment) => ranWith(deployment, "startCommand");

const COMING = new Set(["BUILDING", "DEPLOYING", "INITIALIZING", "QUEUED", "WAITING", "NEEDS_APPROVAL"]);
const SERVING = new Set(["SUCCESS", "SLEEPING"]);
const GONE = new Set(["REMOVED", "REMOVING"]);

// ---------------------------------------------------------------- Railway

class Unseen extends Error {}
class Refused extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function gql(query, variables) {
  const token = process.env.RAILWAY_ACCOUNT_TOKEN;
  let why = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await sleep(RETRY_MS);
    let body;
    try {
      const response = await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      why = `HTTP ${response.status}`;
      body = await response.json();
    } catch (error) {
      why = error.name === "TimeoutError" ? "no answer in 30s" : why || error.message;
      continue;
    }
    if (body?.errors?.length) throw new Refused(body.errors.map((e) => e.message).join("; "));
    if (body?.data) return body.data;
    why = "an answer without data";
  }
  throw new Unseen(`Railway gave no usable answer (${why})`);
}

// The app service: the one that builds from this repository. In a project with
// a second service (a cache, a worker) "not the database" is not enough to go
// by, and what is written here reaches production. The name rule is only the
// fallback for a project whose source Railway does not tell.
const NOT_THE_APP = /^postgres|(^|-)db$|storage/i;

async function locate(environment) {
  const project = process.env.RAILWAY_PROJECT_ID;
  if (!process.env.RAILWAY_ACCOUNT_TOKEN || !project) {
    throw new Unseen("RAILWAY_ACCOUNT_TOKEN or RAILWAY_PROJECT_ID is not set");
  }
  const { environments } = await gql(
    `query($p: String!) { environments(projectId: $p) { edges { node { id name } } } }`,
    { p: project },
  );
  const env = environments?.edges?.map((edge) => edge.node).find((node) => node.name === environment);
  if (!env) throw new Unseen(`the project has no environment named '${environment}'`);
  const data = await gql(
    `query($e: String!) { environment(id: $e) { serviceInstances { edges { node { serviceId serviceName source { repo } } } } } }`,
    { e: env.id },
  );
  const services = (data.environment?.serviceInstances?.edges ?? []).map((edge) => edge.node);
  const repository = (process.env.GITHUB_REPOSITORY ?? "").toLowerCase();
  const ours = services.filter((s) => repository && s.source?.repo?.toLowerCase() === repository);
  // A repository renamed since still has one service that builds from source.
  const built = services.filter((s) => s.source?.repo);
  const found = [ours, built].find((list) => list.length > 0) ?? services.filter((s) => !NOT_THE_APP.test(s.serviceName));
  if (found.length === 0) throw new Unseen("no service in this environment builds from this repository");
  if (found.length > 1) {
    throw new Unseen(`more than one service could be the app (${found.map((s) => s.serviceName).join(", ")}), and the settings of railway.json belong to one. Set them by hand in the Railway dashboard`);
  }
  return { p: project, e: env.id, s: found[0].serviceId };
}

async function readInstance({ e, s }) {
  const data = await gql(
    `query($e: String!, $s: String!) { serviceInstance(environmentId: $e, serviceId: $s) { ${ALL.join(" ")} } }`,
    { e, s },
  );
  if (!data.serviceInstance) throw new Unseen("the service has no settings in this environment");
  return data.serviceInstance;
}

async function writeSettings({ e, s }, input) {
  await gql(
    `mutation($e: String!, $s: String!, $input: ServiceInstanceUpdateInput!) {
      serviceInstanceUpdate(environmentId: $e, serviceId: $s, input: $input)
    }`,
    { e, s, input },
  );
}

async function readDeployments({ p, e, s }) {
  // SKIPPED is left out in the question and not afterwards: a push that touches
  // no watched path is skipped, and ten of those would fill the answer.
  const data = await gql(
    `query($input: DeploymentListInput!) {
      deployments(first: 20, input: $input) { edges { node { id status createdAt meta } } }
    }`,
    { input: { projectId: p, environmentId: e, serviceId: s, status: { notIn: ["SKIPPED"] } } },
  );
  if (!Array.isArray(data.deployments?.edges)) throw new Unseen("the deployments could not be read");
  return data.deployments.edges
    .map((edge) => edge.node)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// ---------------------------------------------------------------- railway.json

function readConfig(ref) {
  if (ref) {
    try {
      execFileSync("git", ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { stdio: "ignore" });
    } catch {
      // Not the same as a commit without the file: that one is an answer.
      throw new Unseen(`${ref} is not in this checkout, so its railway.json cannot be read`);
    }
  }
  const read = (name) => {
    if (!ref) return existsSync(name) ? readFileSync(name, "utf8") : null;
    try {
      return execFileSync("git", ["show", `${ref}:${name}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  };
  const text = read("railway.json");
  if (text === null) return { toml: read("railway.toml") !== null };
  try {
    return { config: JSON.parse(text) };
  } catch (error) {
    throw new Refused(`railway.json is not valid JSON (${error.message})`);
  }
}

// Every value railway.json held per setting, from the history of these refs.
// A history that is not there leaves the list short, and then a value counts
// as the project's own: said and kept, never overwritten by mistake.
const VERSIONS = 200;
const sources = ({ environment, ref, history }) =>
  [[ref ?? "HEAD", environment], ...(history ? [[history, history.split("/").pop()]] : [])];
function pastSettings(branches) {
  const past = {};
  for (const [ref, environment] of branches) {
    let shas = [];
    try {
      shas = execFileSync("git", ["log", `-n${VERSIONS}`, "--format=%H", ref, "--", "railway.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n").filter(Boolean);
    } catch {
      continue;
    }
    for (const sha of shas) {
      let config;
      try {
        config = JSON.parse(execFileSync("git", ["show", `${sha}:railway.json`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      } catch {
        continue; // deleted in that commit, or not valid then
      }
      for (const [name, value] of Object.entries(settingsFrom(config, environment).want)) {
        (past[name] ??= []).push(value);
      }
    }
  }
  return past;
}

// ---------------------------------------------------------------- commands

const say = (line) => console.log(line);

async function apply({ environment, ref, commit, history }) {
  const { config, toml } = readConfig(ref);
  if (!config) {
    say(toml
      ? `::warning::${environment}: this project keeps its deploy settings in railway.toml, which Railway stops reading on 2027-01-01 and this workflow cannot carry over. Move them to railway.json, or set them on the service by hand.`
      : `::notice::${environment}: no railway.json, so the service keeps the settings it has.`);
    return 0;
  }
  const { want, ignored } = settingsFrom(config, environment);
  const unpinned = ignored.filter((name) => !PINNED_ELSEWHERE.has(name.split(".").pop()));
  if (unpinned.length > 0) {
    say(`::warning::${environment}: railway.json sets ${unpinned.join(", ")}, which cannot be put on the service from here. Set it in the Railway dashboard.`);
  }

  const at = await locate(environment);
  const have = await readInstance(at);
  const past = pastSettings(sources({ environment, ref, history }));
  const { write, own } = plan({ want, have, past });
  if (own.length > 0) {
    say(`::warning::${environment}: the service has its own ${own.join(", ")}, different from railway.json. ${own.length === 1 ? "It was" : "They were"} left as ${own.length === 1 ? "it is" : "they are"}, and that is what deploys use. To let the file decide, clear it in the Railway dashboard and run this workflow again; to keep it, put the same value in railway.json.`);
  }
  const left = STANDING.filter((name) => !(name in want) && !(name in write) && !sameSetting(have[name], null));
  if (left.length > 0) {
    say(`::notice::${environment}: the service has ${left.join(", ")} and railway.json does not name ${left.length === 1 ? "it" : "them"}; left as it is.`);
  }

  const names = Object.keys(write);
  const refused = [];
  if (names.length > 0) {
    const pick = (list) => Object.fromEntries(list.map((name) => [name, write[name]]));
    try {
      await writeSettings(at, pick(names));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      // One value Railway will not take must not keep the start command off.
      for (const name of names) {
        try {
          await writeSettings(at, pick([name]));
        } catch (single) {
          if (!(single instanceof Refused)) throw single;
          refused.push(`${name} (${single.message})`);
        }
      }
    }
  }
  const after = names.length > 0 ? missingSettings(write, await readInstance(at)) : [];
  const landed = names.filter((name) => !after.includes(name));
  if (landed.length > 0) say(`${environment}: put ${landed.join(", ")} on the service.`);
  if (names.length === 0 && own.length === 0) say(`${environment}: the service already has every setting in railway.json (${Object.keys(want).join(", ") || "it makes none"}).`);
  if (after.length > 0) {
    say(`::error::${environment}: ${after.join(", ")} did not land on the service${refused.length ? `: ${refused.join("; ")}` : ""}. ${BY_HAND}`);
  }

  // Deploying what could not be set would change nothing, and a deploy to put a
  // value of the project's own into effect is the project's to start: until
  // then the newest one may well have run the command that migrates.
  const ruled = Object.fromEntries(Object.entries({ ...want, ...write }).filter(([name]) => !own.includes(name)));
  if (!after.includes("startCommand")) await deployIfNeeded({ at, environment, want: ruled, commit, landed });
  return after.length > 0 ? 1 : 0;
}

const BY_HAND = "Do it by hand: in the Railway dashboard open the app service in this environment, Settings, and copy from railway.json the start command (Custom Start Command), the watch paths, the health check path and the restart policy; then redeploy. Until then a deploy may run without its migrations.";

// Settings that change what a deploy does while nobody looks at the file.
const STANDING = ["startCommand", "preDeployCommand", "healthcheckPath", "cronSchedule"];

// A setting takes effect with the next deployment, and nothing else starts
// one: a push that only touches railway.json matches no watch path. So deploy
// when the newest deployment runs with something else than what was just put
// there. The commands are compared on every run: without them no migration ran.
async function deployIfNeeded({ at, environment, want, commit, landed }) {
  const commands = ["startCommand", "preDeployCommand"].filter((name) => want[name]);
  // Watch paths count from the next push on; no deploy makes them true sooner.
  const matter = [...new Set([...commands, ...landed])].filter((name) => name !== "watchPatterns");
  if (matter.length === 0) return;
  const all = await readDeployments(at);
  const newest = all.find((d) => !GONE.has(d.status));
  const wroteCommand = landed.some((name) => commands.includes(name));
  // One Railway has just created from settings that were there already.
  if (newest && COMING.has(newest.status) && landed.length === 0) return;
  const known = newest && ranWith(newest, "startCommand") !== undefined;
  if (newest && known && matter.every((name) => sameSetting(ranWith(newest, name), want[name]))) return;
  if (newest && !known && !wroteCommand) {
    say(`::warning::${environment}: Railway does not say what its newest deployment started with, so it is not confirmed that the migrations ran.`);
    return;
  }
  const lost = newest && known && commands.some((name) => !sameSetting(ranWith(newest, name), want[name]));
  if (!commit) {
    if (lost) say(`::warning::${environment}: its newest deployment did not start with the command in railway.json. The setting is on the service now and the next deploy uses it; run this workflow by hand to deploy at once.`);
    return;
  }
  // Railway's own deploy of the commit, then one of ours. A second one of ours
  // would not end differently, so it stops there. A deployment that has been
  // replaced since still counts.
  if (all.filter((d) => d.meta?.commitHash === commit).length > 1) {
    say(lost
      ? `::error::${environment}: ${commit.slice(0, 7)} was deployed again and still did not start with the command in railway.json. Look at the deployment in the Railway dashboard.`
      : `::notice::${environment}: ${commit.slice(0, 7)} was deployed twice already; ${landed.join(", ")} counts from the next deploy.`);
    return;
  }
  const data = await gql(
    `mutation($e: String!, $s: String!, $c: String!) { serviceInstanceDeployV2(environmentId: $e, serviceId: $s, commitSha: $c) }`,
    { e: at.e, s: at.s, c: commit },
  );
  say(`${environment}: started a deploy of ${commit.slice(0, 7)} with the settings in railway.json (deployment ${data.serviceInstanceDeployV2}).`);
}

async function watchPatterns({ environment }) {
  const { watchPatterns: held } = await readInstance(await locate(environment));
  for (const pattern of held ?? []) say(pattern);
  return 0;
}

const NOT_STARTED = 10;
const OWN_COMMAND = 11;

async function started({ environment, ref, commit, history, wait = 0 }) {
  const { config } = readConfig(ref);
  const command = config ? settingsFrom(config, environment).want.startCommand : undefined;
  if (!command) {
    say("start-command: none set by this project");
    return 0;
  }
  const at = await locate(environment);
  const deadline = Date.now() + Number(wait) * 1000;
  let all;
  for (;;) {
    all = await readDeployments(at);
    const newest = all.find((d) => d.meta?.commitHash === commit && !GONE.has(d.status));
    if (!newest || !COMING.has(newest.status) || Date.now() >= deadline) break;
    await sleep(POLL_MS);
  }
  const serving = all.find((d) => SERVING.has(d.status));
  const command_used = startedCommand(serving);
  if (!serving || command_used === undefined) throw new Unseen("Railway does not say which command the serving deployment started with");
  if (sameSetting(command_used, command)) {
    say("start-command: used");
    return 0;
  }
  // `apply` leaves a command of the service's own where it is, so running it
  // is no fault. Whether it migrates is not something this can see. One the
  // file held before is not the service's own: that is a write that failed.
  // The same histories as `apply` goes by, or the two would disagree.
  const before = pastSettings(sources({ environment, ref, history })).startCommand ?? [];
  if (command_used && !before.some((c) => sameSetting(c, command_used)) && sameSetting(command_used, (await readInstance(at)).startCommand)) {
    say("start-command: the service's own");
    return OWN_COMMAND;
  }
  say("start-command: missing");
  return NOT_STARTED;
}

const COMMANDS = { apply, "watch-patterns": watchPatterns, started };

async function main(argv) {
  const [name, ...rest] = argv;
  const run = COMMANDS[name];
  const options = {};
  for (const arg of rest) {
    const match = arg.match(/^--(environment|ref|commit|history|wait)=(.*)$/);
    if (!match) {
      console.error(`railway-settings: unknown argument: ${arg}`);
      return 2;
    }
    options[match[1]] = match[2];
  }
  if (!run || !options.environment || (name === "started" && !options.commit)) {
    console.error("usage: railway-settings.mjs apply|watch-patterns|started --environment=<name> [--ref=<git ref>] [--commit=<sha>] [--history=<git ref>] [--wait=<seconds>]");
    return 2;
  }
  try {
    return await run(options);
  } catch (error) {
    if (error instanceof Unseen || error instanceof Refused) {
      console.error(`railway-settings: ${options.environment}: ${error.message}`);
      if (name === "apply") {
        say(`::error::${options.environment}: the settings in railway.json were not put on the Railway service: ${error.message}. If the token was refused, renew RAILWAY_ACCOUNT_TOKEN and run this workflow again. ${BY_HAND}`);
      }
      return error instanceof Unseen || name !== "apply" ? 3 : 1;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
