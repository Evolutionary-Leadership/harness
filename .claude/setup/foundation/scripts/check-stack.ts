/**
 * Fails when docs/architecture/stack.md and the files it describes disagree.
 *
 *     tsx scripts/check-stack.ts          (part of `pnpm check:docs`)
 *
 * The stack document is the one place a version is written down for people;
 * package.json, .nvmrc, .postgres-version and railpack.json are where the tools
 * read it. A version changed in one and not the other used to drift silently
 * across five docs. This makes the drift a red check instead:
 *
 *   - every row of "## Packages" names an installed package at its exact version
 *   - every row of "## MCP packages" does too, when that package is installed
 *     (the MCP layer is optional), and is skipped otherwise
 *   - every installed package has a row in one of the two
 *   - "## Runtime and tooling" agrees with .nvmrc, engines.node, railpack.json,
 *     pnpm-workspace.yaml's nodeVersion (the engines floor engineStrict checks against),
 *     packageManager and .postgres-version
 *
 * The pins-below-latest table is not checked: "latest" moves every day, and its
 * rows carry the command that rechecks them instead.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type StackInput = {
  /** The text of docs/architecture/stack.md. */
  doc: string;
  /** package.json, parsed. */
  pkg: {
    packageManager?: string;
    engines?: { node?: string };
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  /** Contents of .nvmrc, .postgres-version, railpack.json and pnpm-workspace.yaml; undefined when absent. */
  nvmrc?: string;
  postgresVersion?: string;
  railpack?: { packages?: Record<string, string> };
  pnpmWorkspace?: string;
};

/** The rows of the markdown table under one `## heading`, as trimmed cells. */
function tableRows(doc: string, heading: string): string[][] {
  const marker = `\n## ${heading}\n`;
  const start = doc.indexOf(marker);
  if (start === -1) return [];
  const rest = doc.slice(start + marker.length);
  const end = rest.search(/\n## /);
  const section = end === -1 ? rest : rest.slice(0, end);
  return section
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|\s*-/.test(line))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()))
    .slice(1); // the header row
}

/** `name` in backticks, or undefined for a cell that is not a package name. */
function packageName(cell: string | undefined): string | undefined {
  return cell?.match(/^`([^`]+)`$/)?.[1];
}

/** Every disagreement between the stack document and the files, as messages. Empty means in sync. */
export function stackDrift(input: StackInput): string[] {
  const errors: string[] = [];
  const installed = { ...input.pkg.dependencies, ...input.pkg.devDependencies };
  const documented = new Set<string>();

  for (const [section, optional] of [["Packages", false], ["MCP packages", true]] as const) {
    const rows = tableRows(input.doc, section);
    if (!optional && rows.length === 0) errors.push(`stack.md has no "## ${section}" table`);
    for (const row of rows) {
      const name = packageName(row[0]);
      if (!name) continue;
      documented.add(name);
      const version = row[1];
      const actual = installed[name];
      if (actual === undefined) {
        if (!optional) errors.push(`stack.md lists ${name} ${version}, which package.json does not install`);
        continue;
      }
      if (actual !== version) errors.push(`${name}: stack.md says ${version}, package.json says ${actual}`);
    }
  }
  for (const name of Object.keys(installed)) {
    if (!documented.has(name)) errors.push(`${name} is installed but has no row in stack.md`);
  }

  const runtime = new Map(tableRows(input.doc, "Runtime and tooling").map((row) => [row[0], row[1]]));
  const node = runtime.get("Node.js");
  if (!node) {
    errors.push('stack.md has no "Node.js" row under "## Runtime and tooling"');
  } else {
    if (input.nvmrc?.trim() !== node) errors.push(`Node.js: stack.md says ${node}, .nvmrc says ${input.nvmrc?.trim() ?? "(missing)"}`);
    const range = `>=${node} <${Number(node) + 1}`;
    if (input.pkg.engines?.node !== range) {
      errors.push(`Node.js: stack.md says ${node}, so engines.node should be "${range}", not "${input.pkg.engines?.node ?? "(missing)"}"`);
    }
    const railpackNode = input.railpack?.packages?.node;
    if (railpackNode !== node) errors.push(`Node.js: stack.md says ${node}, railpack.json says ${railpackNode ?? "(missing)"}`);
    const floor = input.pnpmWorkspace?.match(/^nodeVersion:\s*(\S+)\s*$/m)?.[1];
    if (floor !== `${node}.0.0`) {
      errors.push(`Node.js: stack.md says ${node}, so pnpm-workspace.yaml's nodeVersion should be ${node}.0.0, not ${floor ?? "(missing)"}`);
    }
  }
  const pnpm = runtime.get("pnpm");
  if (!pnpm || input.pkg.packageManager !== `pnpm@${pnpm}`) {
    errors.push(`pnpm: stack.md says ${pnpm ?? "(missing)"}, packageManager says ${input.pkg.packageManager ?? "(missing)"}`);
  }
  const postgres = runtime.get("PostgreSQL");
  if (!postgres || input.postgresVersion?.trim() !== postgres) {
    errors.push(`PostgreSQL: stack.md says ${postgres ?? "(missing)"}, .postgres-version says ${input.postgresVersion?.trim() ?? "(missing)"}`);
  }

  return errors;
}

function readIfPresent(root: string, file: string): string | undefined {
  const path = join(root, file);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function main(): void {
  const root = process.cwd();
  const railpack = readIfPresent(root, "railpack.json");
  const errors = stackDrift({
    doc: readFileSync(join(root, "docs/architecture/stack.md"), "utf8"),
    pkg: JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
    nvmrc: readIfPresent(root, ".nvmrc"),
    postgresVersion: readIfPresent(root, ".postgres-version"),
    railpack: railpack === undefined ? undefined : JSON.parse(railpack),
    pnpmWorkspace: readIfPresent(root, "pnpm-workspace.yaml"),
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(`  ERROR ${error}`);
    console.error("\ndocs/architecture/stack.md is out of sync. Fix the version in both places.");
    process.exit(1);
  }
  console.log("stack: docs/architecture/stack.md matches package.json, .nvmrc, .postgres-version, railpack.json and pnpm-workspace.yaml");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
