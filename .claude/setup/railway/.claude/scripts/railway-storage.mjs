#!/usr/bin/env node
// Wire an environment's app to its own object storage, and say whether that
// worked.
//
// The five AWS_* variables of the app are references to a bucket by name, and
// Railway resolves them per environment. A reference to a bucket that is not
// in the environment resolves to nothing: the variable exists, is empty, and
// no call fails. The workflow used to make the name up from the project's and
// report success, so a project whose bucket is called anything else had
// feature environments without storage, and heard so from its app on preprod.
//
//   wire --environment=<name> [--source=<name>] [--bucket=<name>]
//       Point the five variables at the bucket the app in <source> refers to
//       (--bucket, or <project>-storage, when it refers to none), write only
//       what differs, and check that all five have a value here.
//
// The last line on stdout is the answer:
//   storage: ok              all five have a value of this environment's own
//   storage: empty <names>   these have none
//   storage: unused          the app in <source> has no storage either
// Exit 0 for ok and unused, 1 for empty, 3 (or 4, when it has no environment by
// that name) without an answer line when Railway
// could not be read or refused something: then nothing is known.
//
// **An environment never gets another one's keys.** A fork copies literal
// values, so a source that holds its keys as literals would share them; those
// copies are replaced or removed here, and a reference that turns out to
// resolve to the source's own bucket is removed too. Everything is written
// without a deploy first, looked at, and only then deployed, so the app never
// starts on keys that are taken away again. Values are compared in memory and
// never printed: every line names variables, or a bucket.
//
// A storage service the project runs itself (references to a service and not to
// one of the project's buckets) is its own business: its references are carried
// over word for word, and nothing about it is judged but whether each variable
// has a value. Every fork has its own copy of such a service, with the same
// password in it.
import { pathToFileURL } from "node:url";
import { Refused, Unseen, gql, locate, runCli, sleep } from "./railway-api.mjs";

const POLL_MS = Number(process.env.RAILWAY_POLL_MS ?? 5000);
// A fork's bucket can take a moment to get its credentials.
const LOOKS = 7;

// The app's variable, and what the bucket calls it.
export const STORAGE = {
  AWS_S3_BUCKET_NAME: "BUCKET",
  AWS_ENDPOINT_URL: "ENDPOINT",
  AWS_ACCESS_KEY_ID: "ACCESS_KEY_ID",
  AWS_SECRET_ACCESS_KEY: "SECRET_ACCESS_KEY",
  AWS_DEFAULT_REGION: "REGION",
};
const KEYS = Object.keys(STORAGE);
// The ones that tell two buckets apart; endpoint and region are the same for
// every bucket in a project.
const OWN = ["AWS_S3_BUCKET_NAME", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];

// A value with a reference anywhere in it is not a literal.
const refers = (value) => typeof value === "string" && value.includes("${{");
const REFERENCE = /^\s*\$\{\{\s*(.+?)\s*\.\s*[A-Za-z0-9_]+\s*\}\}\s*$/;
export const bucketIn = (value) => (typeof value === "string" ? value.match(REFERENCE)?.[1] ?? null : null);
const reference = (bucket, property) => "$" + `{{${bucket}.${property}}}`;

const say = (line) => console.log(line);

async function readVariables({ p, e, s }, unrendered) {
  const data = await gql(
    `query($p: String!, $e: String!, $s: String!, $u: Boolean) {
      variables(projectId: $p, environmentId: $e, serviceId: $s, unrendered: $u)
    }`,
    { p, e, s, u: unrendered },
  );
  if (data.variables === null || typeof data.variables !== "object") throw new Unseen("the variables could not be read");
  return data.variables;
}

async function writeVariables({ p, e, s }, variables) {
  await gql(
    `mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
    { input: { projectId: p, environmentId: e, serviceId: s, variables, skipDeploys: true } },
  );
}

async function deleteVariable({ p, e, s }, name) {
  await gql(
    `mutation($input: VariableDeleteInput!) { variableDelete(input: $input) }`,
    { input: { projectId: p, environmentId: e, serviceId: s, name } },
  );
}

// Variables count from the next deployment, and the writes above start none.
async function redeploy({ e, s }, environment) {
  try {
    await gql(`mutation($e: String!, $s: String!) { serviceInstanceRedeploy(environmentId: $e, serviceId: $s) }`, { e, s });
  } catch (error) {
    if (!(error instanceof Unseen) && !(error instanceof Refused)) throw error;
    say(`::warning::${environment}: the app was not started again (${error.message}), so the storage variables count from its next deploy.`);
  }
}

async function projectBuckets(p) {
  const { project } = await gql(
    `query($p: String!) { project(id: $p) { name buckets { edges { node { name } } } } }`,
    { p },
  );
  return { name: project?.name ?? "", buckets: (project?.buckets?.edges ?? []).map((edge) => edge.node.name) };
}

// What to write: the source's own references, word for word, where it has them.
async function wanted({ p, from, bucket }) {
  let raw = {};
  let unread = "";
  try {
    raw = await readVariables(from, true);
  } catch (error) {
    if (!(error instanceof Unseen) && !(error instanceof Refused)) throw error;
    unread = error.message;
    say(`::warning::The storage references of the source environment could not be read (${unread}); falling back to the bucket's usual name.`);
  }
  const { name, buckets } = await projectBuckets(p);
  const all = (bucketName) => Object.fromEntries(KEYS.map((key) => [key, reference(bucketName, STORAGE[key])]));
  const named = KEYS.map((key) => bucketIn(raw[key])).find((found) => found && buckets.includes(found));
  if (named) {
    // The endpoint and the region are no keys: a literal there was chosen.
    const want = Object.fromEntries(KEYS.map((key) =>
      [key, refers(raw[key]) || (raw[key] && !OWN.includes(key)) ? raw[key] : reference(named, STORAGE[key])]));
    return { source: `the bucket ${named}`, ours: true, want };
  }
  const elsewhere = KEYS.filter((key) => refers(raw[key]));
  if (elsewhere.length > 0) {
    return { source: "what its references name", ours: false, want: Object.fromEntries(elsewhere.map((key) => [key, raw[key]])) };
  }
  const usual = bucket || `${name}-storage`;
  if (buckets.includes(usual)) return { source: `the bucket ${usual}`, ours: true, want: all(usual) };
  // Not read is not the same as not there.
  if (unread) throw new Unseen(`what storage the app uses could not be read (${unread}), and the project has no bucket named ${usual}`);
  return { source: null, ours: true, want: {}, usual, unused: !bucket && KEYS.every((key) => !raw[key]) };
}

async function wire({ environment, source = environment, bucket }) {
  const at = await locate(environment);
  const from = source === environment ? at : await locate(source);
  const shared = source !== environment;
  const plan = await wanted({ p: at.p, from, bucket });
  if (plan.unused) {
    say(`${environment}: ${source} has no storage variables and the project no bucket named ${plan.usual}; nothing to wire.`);
    say("storage: unused");
    return 0;
  }

  let have;
  try {
    have = await readVariables(at, true);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    // Without the raw text a value that is there counts as set here, so only
    // an empty one or a copy of the source's is written.
    have = await readVariables(at, false);
  }
  const theirs = shared ? await readVariables(from, false) : {};
  // A literal that equals the source's value is the fork's copy of it. Any
  // other literal was set here by hand and stays, and when one of the keys was,
  // the five are a set of somebody's own.
  const literal = (key) => Boolean(have[key]) && !refers(have[key]);
  const copied = (key) => shared && literal(key) && have[key] === theirs[key];
  const mine = (key) => literal(key) && !copied(key);
  const byHand = OWN.some(mine);
  const change = byHand
    ? {}
    : Object.fromEntries(Object.entries(plan.want).filter(([key, value]) => !mine(key) && have[key] !== value));
  let changed = false;
  if (Object.keys(change).length > 0) {
    await writeVariables(at, change);
    changed = true;
    say(`${environment}: pointed ${Object.keys(change).join(", ")} at ${plan.source}.`);
  }
  for (const key of OWN) {
    if (plan.ours && !plan.want[key] && copied(key)) {
      await deleteVariable(at, key);
      changed = true;
      say(`::warning::${environment}: removed ${key}, a copy of the one in ${source}.`);
    }
  }

  let values = {};
  let empty = KEYS;
  for (let look = 1; look <= (plan.source ? LOOKS : 1); look++) {
    if (look > 1) await sleep(POLL_MS);
    values = await readVariables(at, false);
    empty = KEYS.filter((key) => !values[key]);
    if (empty.length === 0) break;
  }

  if (shared && plan.ours && !byHand && OWN.some((key) => values[key] && values[key] === theirs[key])) {
    // What was there before may be running, so it goes and the app starts
    // again. What was only written just now never ran, and is emptied without
    // a deploy: this comes back on every run while the project is set up so.
    const running = KEYS.filter((key) => have[key] && !mine(key));
    const written = KEYS.filter((key) => !have[key] && plan.want[key]);
    for (const key of running) await deleteVariable(at, key);
    if (written.length > 0) await writeVariables(at, Object.fromEntries(written.map((key) => [key, ""])));
    if (running.length > 0) await redeploy(at, environment);
    say(`::error::${environment}: its storage variables resolved to the bucket of ${source} itself, so they were removed. This environment has no storage.`);
    say(`storage: empty ${KEYS.filter((key) => !mine(key)).join(" ")}`);
    return 1;
  }
  if (changed) await redeploy(at, environment);
  if (empty.length === 0) {
    say("storage: ok");
    return 0;
  }
  say(plan.source
    ? `::warning::${environment}: ${empty.join(", ")} ${empty.length === 1 ? "is" : "are"} empty. The app refers to ${plan.source}, which gives this environment nothing, so storage does not work here.`
    : `::warning::${environment}: ${source} refers to no bucket and the project has none named ${plan.usual}, so storage does not work here.`);
  say(`storage: empty ${empty.join(" ")}`);
  return 1;
}

const COMMANDS = {
  wire: {
    run: wire,
    needs: ["environment"],
    failed: ({ environment }, why) => `::warning::${environment}: its storage could not be wired or checked (${why}), so it is not known to work, nor that it holds no keys of another environment. If the token was refused, renew RAILWAY_ACCOUNT_TOKEN; the next run tries again.`,
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli("railway-storage", COMMANDS, ["environment", "source", "bucket"]);
}
