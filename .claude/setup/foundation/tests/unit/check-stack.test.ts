import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stackDrift, type StackInput } from "../../scripts/check-stack";

/**
 * The stack-drift checker, against small documents and against the real one.
 *
 * The real-files case is the guard that matters day to day (it is what
 * `pnpm check:docs` runs too); the small cases pin down what counts as drift.
 */

const DOC = `# Stack

## Runtime and tooling

| Tool | Version | Source of truth |
|---|---|---|
| Node.js | 24 | x |
| pnpm | 10.34.9 | x |
| PostgreSQL | 18 | x |

## Packages

| Package | Version | Role |
|---|---|---|
| \`next\` | 16.4.6 | x |
| \`typescript\` | 6.0.3 | x |

## MCP packages

| Package | Version | Role |
|---|---|---|
| \`@modelcontextprotocol/server\` | 2.4.0 | x |

## Pins below latest

| Pin | Latest | Why | Recheck |
|---|---|---|---|
| \`typescript\` 6.0.3 | 7.0.2 | x | x |
`;

function input(overrides: Partial<StackInput> = {}, pkg: Partial<StackInput["pkg"]> = {}): StackInput {
  return {
    doc: DOC,
    pkg: {
      packageManager: "pnpm@10.34.9",
      engines: { node: ">=24 <25" },
      dependencies: { next: "16.4.6" },
      devDependencies: { typescript: "6.0.3" },
      ...pkg,
    },
    nvmrc: "24\n",
    postgresVersion: "18\n",
    railpack: { packages: { node: "24" } },
    pnpmWorkspace: "engineStrict: true\nnodeVersion: 24.0.0\n",
    ...overrides,
  };
}

describe("stackDrift", () => {
  it("is empty when the document and the files agree, and skips an absent MCP package", () => {
    expect(stackDrift(input())).toEqual([]);
  });

  it("checks an MCP package's version when it is installed", () => {
    const errors = stackDrift(input({}, { dependencies: { next: "16.4.6", "@modelcontextprotocol/server": "2.3.0" } }));
    expect(errors).toEqual(["@modelcontextprotocol/server: stack.md says 2.4.0, package.json says 2.3.0"]);
  });

  it("reports a version that differs between the document and package.json", () => {
    const errors = stackDrift(input({}, { dependencies: { next: "16.4.7" } }));
    expect(errors).toEqual(["next: stack.md says 16.4.6, package.json says 16.4.7"]);
  });

  it("reports an installed package the document does not list", () => {
    const errors = stackDrift(input({}, { dependencies: { next: "16.4.6", zod: "4.6.7" } }));
    expect(errors).toEqual(["zod is installed but has no row in stack.md"]);
  });

  it("reports a listed package that is not installed", () => {
    const errors = stackDrift(input({}, { devDependencies: {} }));
    expect(errors).toEqual(["stack.md lists typescript 6.0.3, which package.json does not install"]);
  });

  it("reports Node, pnpm and PostgreSQL drift in every file that carries them", () => {
    const errors = stackDrift(
      input(
        { nvmrc: "22", postgresVersion: "16", railpack: { packages: { node: "22" } }, pnpmWorkspace: "nodeVersion: 22.11.0\n" },
        { engines: { node: ">=22.11" }, packageManager: "pnpm@10.33.0" },
      ),
    );
    expect(errors).toEqual([
      "Node.js: stack.md says 24, .nvmrc says 22",
      'Node.js: stack.md says 24, so engines.node should be ">=24 <25", not ">=22.11"',
      "Node.js: stack.md says 24, railpack.json says 22",
      "Node.js: stack.md says 24, so pnpm-workspace.yaml's nodeVersion should be 24.0.0, not 22.11.0",
      "pnpm: stack.md says 10.34.9, packageManager says pnpm@10.33.0",
      "PostgreSQL: stack.md says 18, .postgres-version says 16",
    ]);
  });

  it("finds the real stack document in sync with the real files", () => {
    const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    const errors = stackDrift({
      doc: read("docs/architecture/stack.md"),
      pkg: JSON.parse(read("package.json")),
      nvmrc: read(".nvmrc"),
      postgresVersion: read(".postgres-version"),
      railpack: JSON.parse(read("railpack.json")),
      pnpmWorkspace: read("pnpm-workspace.yaml"),
    });
    expect(errors).toEqual([]);
  });
});
