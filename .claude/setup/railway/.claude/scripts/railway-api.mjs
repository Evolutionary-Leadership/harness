// What the Railway scripts share: one request that never trusts a single bad
// answer, finding the app service in an environment, and one way to report.
// Used by railway-settings.mjs and railway-storage.mjs, from the workflows,
// which hold RAILWAY_ACCOUNT_TOKEN and RAILWAY_PROJECT_ID. A session does not.

const API = process.env.RAILWAY_API_URL || "https://backboard.railway.com/graphql/v2";
const RETRY_MS = Number(process.env.RAILWAY_RETRY_MS ?? 5000);

// Not through `console`: a project may lint this folder with `no-console`.
export const say = (line) => void process.stdout.write(`${line}\n`);
const complain = (line) => void process.stderr.write(`${line}\n`);

// Railway could not be asked, or did not say: never an answer.
export class Unseen extends Error {}
// Railway answered, and has no environment by that name.
export class Absent extends Unseen {}
// Railway answered, and said no.
export class Refused extends Error {}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function gql(query, variables) {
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

// Railway gives the environments a page at a time, and a project with many
// feature environments has more than one. Absent is said only after the last.
async function named(project, environment) {
  let after = null;
  for (let page = 1; page <= 50; page++) {
    const { environments } = await gql(
      `query($p: String!${after ? ", $a: String" : ""}) { environments(projectId: $p${after ? ", after: $a" : ""}) { edges { node { id name } } pageInfo { hasNextPage endCursor } } }`,
      after ? { p: project, a: after } : { p: project },
    );
    // A project always has one, so none at all is no answer.
    if (!environments?.edges || (page === 1 && environments.edges.length === 0)) throw new Unseen("Railway did not say which environments the project has");
    const env = environments.edges.map((edge) => edge.node).find((node) => node.name === environment);
    if (env) return env;
    if (!environments.pageInfo?.hasNextPage) throw new Absent(`the project has no environment named '${environment}'`);
    after = environments.pageInfo.endCursor;
    if (!after) break;
  }
  throw new Unseen("Railway did not give the whole list of environments");
}

export async function locate(environment) {
  const project = process.env.RAILWAY_PROJECT_ID;
  if (!process.env.RAILWAY_ACCOUNT_TOKEN || !project) {
    throw new Unseen("RAILWAY_ACCOUNT_TOKEN or RAILWAY_PROJECT_ID is not set");
  }
  const env = await named(project, environment);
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
    throw new Unseen(`more than one service could be the app (${found.map((s) => s.serviceName).join(", ")}), and only one can be. Do it by hand in the Railway dashboard`);
  }
  return { p: project, e: env.id, s: found[0].serviceId };
}

// Run one command of a script: `--name=value` options, exit 2 on a call that
// makes no sense, 3 when Railway could not be read, 4 when it has no such
// environment, 1 when it refused a write. `failed` and `absent` are what a
// command adds for the person reading the run.
export async function runCli(script, commands, options) {
  const [name, ...rest] = process.argv.slice(2);
  const command = commands[name];
  const given = {};
  for (const arg of rest) {
    const match = arg.match(/^--([a-z-]+)=(.*)$/s);
    if (!match || !options.includes(match[1])) {
      complain(`${script}: unknown argument: ${arg}`);
      return 2;
    }
    given[match[1]] = match[2];
  }
  if (!command || command.needs.some((need) => !given[need])) {
    complain(`usage: ${script}.mjs ${Object.keys(commands).join("|")} ${options.map((o) => `[--${o}=]`).join(" ")}`);
    return 2;
  }
  try {
    return await command.run(given);
  } catch (error) {
    if (!(error instanceof Unseen) && !(error instanceof Refused)) throw error;
    complain(`${script}: ${given.environment}: ${error.message}`);
    const absent = error instanceof Absent;
    const why = (absent && command.absent?.(given)) || command.failed?.(given, error.message);
    if (why) say(why);
    if (absent) return 4;
    return error instanceof Unseen || !command.writes ? 3 : 1;
  }
}
