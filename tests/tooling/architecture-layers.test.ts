/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const RAW_SRC_MODULES = import.meta.glob<string>("/src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

const RAW_TEST_MODULES = import.meta.glob<string>("/tests/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

const RAW_SCRIPT_MODULES = import.meta.glob<string>(["/scripts/**/*.ts", "/scripts/**/*.mjs"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const RAW_VITEST_CONFIG = import.meta.glob<string>("/vitest.config.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

function parsePureNodeUnitTestsFromVitestConfig(source: string): string[] {
  const cleaned = stripCommentsPreserveStrings(source);
  const match = /\bconst\s+PURE_NODE_UNIT_TESTS\s*=\s*\[([\s\S]*?)\]/.exec(cleaned);
  if (!match?.[1]) {
    throw new Error("Could not find PURE_NODE_UNIT_TESTS array in vitest.config.ts");
  }
  const entries: string[] = [];
  for (const literal of match[1].matchAll(/["']([^"']+)["']/g)) {
    if (literal[1]) {
      entries.push(literal[1]);
    }
  }
  return entries;
}

function normalizeModulePath(rawPath: string): string {
  return rawPath.replace(/^\/+/, "");
}

function stripCommentsPreserveStrings(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    // String literals: single, double, or backtick (preserve length/structure, keep safe from comment stripping)
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const cur = source[i] ?? "";
        out += cur;
        if (cur === "\\" && i + 1 < len) {
          i += 1;
          out += source[i] ?? "";
        } else if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const FROM_IMPORT_OR_EXPORT_RE =
  /(?:^|[;\r\n])\s*(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|\{[^}]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z0-9_$]+))?)\s+from\s*["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\r\n])\s*import\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(?:["']([^"']+)["']|`([^`${}]+)`)\s*(?:,|\))/g;

function extractAllImportSpecifiers(source: string): string[] {
  const cleaned = stripCommentsPreserveStrings(source);
  const specifiers = new Set<string>();

  for (const pattern of [FROM_IMPORT_OR_EXPORT_RE, SIDE_EFFECT_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null = pattern.exec(cleaned);
    while (match !== null) {
      const spec = match[1] ?? match[2];
      if (spec) {
        specifiers.add(spec);
      }
      match = pattern.exec(cleaned);
    }
  }

  return Array.from(specifiers).sort();
}

function extractRelativeImportSpecifiers(source: string): string[] {
  return extractAllImportSpecifiers(source).filter((spec) => spec.startsWith("."));
}

interface CloudflareImportViolation {
  entry: string;
  module: string;
  specifier: string;
}

function findTransitiveCloudflareImports(
  rawModules: Record<string, string>,
  entryPaths: string[],
): CloudflareImportViolation[] {
  const normalizedEntries = Object.entries(rawModules).map(
    ([path, source]) => [normalizeModulePath(path), source] as const,
  );
  const sourcesByPath = new Map<string, string>(normalizedEntries);
  const knownModules = new Set(sourcesByPath.keys());
  const violations: CloudflareImportViolation[] = [];

  for (const entry of entryPaths) {
    const visited = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || visited.has(current)) {
        continue;
      }
      visited.add(current);
      const source = sourcesByPath.get(current);
      if (source === undefined) {
        continue;
      }
      for (const spec of extractAllImportSpecifiers(source)) {
        if (spec.startsWith("cloudflare:")) {
          violations.push({ entry, module: current, specifier: spec });
        } else if (spec.startsWith(".")) {
          const resolved = resolveRelativeModulePath(current, spec, knownModules);
          if (!visited.has(resolved)) {
            queue.push(resolved);
          }
        }
      }
    }
  }

  return violations;
}

function resolveRelativeModulePath(
  importerPath: string,
  specifier: string,
  knownModules: ReadonlySet<string>,
): string {
  const parts = importerPath.split("/");
  parts.pop(); // remove filename

  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }

  const base = parts.join("/");
  const candidates = [
    base,
    base.endsWith(".js") ? `${base.slice(0, -3)}.ts` : `${base}.ts`,
    `${base}.ts`,
    `${base}/index.ts`,
  ];

  for (const candidate of candidates) {
    if (knownModules.has(candidate)) {
      return candidate;
    }
  }

  if (base.endsWith(".ts")) {
    return base;
  }
  if (base.endsWith(".js")) {
    return `${base.slice(0, -3)}.ts`;
  }
  return `${base}.ts`;
}

type DependencyGraph = Map<string, string[]>;

function buildDependencyGraph(rawModules: Record<string, string>): DependencyGraph {
  const normalizedEntries = Object.entries(rawModules).map(
    ([path, source]) => [normalizeModulePath(path), source] as const,
  );
  const knownModules = new Set(normalizedEntries.map(([path]) => path));
  const graph: DependencyGraph = new Map();

  for (const [modulePath, source] of normalizedEntries) {
    const deps = extractRelativeImportSpecifiers(source).map((spec) =>
      resolveRelativeModulePath(modulePath, spec, knownModules),
    );
    graph.set(modulePath, Array.from(new Set(deps)).sort());
  }

  return graph;
}

function findCircularImports(graph: DependencyGraph): string[][] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;

  const color = new Map<string, number>();
  for (const node of graph.keys()) {
    color.set(node, WHITE);
  }

  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  function dfs(node: string): void {
    color.set(node, GRAY);
    stack.push(node);

    for (const next of graph.get(node) ?? []) {
      const nextColor = color.get(next);
      if (nextColor === GRAY) {
        const startIdx = stack.indexOf(next);
        if (startIdx >= 0) {
          const cycle = [...stack.slice(startIdx), next];
          const key = cycle.join(" -> ");
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push(cycle);
          }
        }
      } else if (nextColor === WHITE) {
        dfs(next);
      }
    }

    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of Array.from(graph.keys()).sort()) {
    if (color.get(node) === WHITE) {
      dfs(node);
    }
  }

  return cycles;
}

function getServiceLayerRank(modulePath: string): number | null {
  if (!modulePath.startsWith("src/services/")) {
    return null;
  }
  switch (modulePath) {
    case "src/services/errors.ts":
      return 0;
    case "src/services/runtime.ts":
      return 1;
    case "src/services/groups.ts":
      return 2;
    case "src/services/graphiti.ts":
      return 4;
    default:
      // Focused domain service modules (episodes, search, synthesis, admin, clear, import)
      return 3;
  }
}

interface LayerViolation {
  from: string;
  to: string;
  rule: string;
}

function findLayerViolations(graph: DependencyGraph): LayerViolation[] {
  const violations: LayerViolation[] = [];

  for (const [from, deps] of graph.entries()) {
    const fromServiceRank = getServiceLayerRank(from);

    for (const to of deps) {
      // 1. Acyclic service layer hierarchy:
      // errors.ts (0) <- runtime.ts (1) <- groups.ts (2) <- domain modules (3) <- graphiti.ts barrel (4)
      const toServiceRank = getServiceLayerRank(to);
      if (fromServiceRank !== null && toServiceRank !== null && toServiceRank >= fromServiceRank) {
        violations.push({
          from,
          to,
          rule: `service-layer-order (rank ${fromServiceRank} cannot import rank ${toServiceRank})`,
        });
      }

      // 2. src/services/** never imports src/routes/**, src/mcp/**, or src/middleware/**
      if (
        from.startsWith("src/services/") &&
        (to.startsWith("src/routes/") ||
          to.startsWith("src/mcp/") ||
          to.startsWith("src/middleware/"))
      ) {
        violations.push({
          from,
          to,
          rule: "services-no-transport-or-middleware",
        });
      }

      // 3. src/db/**, src/auth/**, src/config/**, and src/vector/constants.ts never import
      //    src/services/**, src/routes/**, src/mcp/**, or src/middleware/**
      if (
        (from.startsWith("src/db/") ||
          from.startsWith("src/auth/") ||
          from.startsWith("src/config/") ||
          from === "src/vector/constants.ts") &&
        (to.startsWith("src/services/") ||
          to.startsWith("src/routes/") ||
          to.startsWith("src/mcp/") ||
          to.startsWith("src/middleware/"))
      ) {
        violations.push({
          from,
          to,
          rule: "foundation-no-upper-layers",
        });
      }

      // 4. src/routes/** and src/mcp/** never import src/index.ts
      if (
        (from.startsWith("src/routes/") || from.startsWith("src/mcp/")) &&
        to === "src/index.ts"
      ) {
        violations.push({
          from,
          to,
          rule: "transports-no-entrypoint",
        });
      }

      // 5. src/types/** never imports src/workflows/**
      if (from.startsWith("src/types/") && to.startsWith("src/workflows/")) {
        violations.push({
          from,
          to,
          rule: "types-no-workflows",
        });
      }

      // 6. Production vector/embedding modules never import src/vector/mock.ts
      if (
        (from === "src/vector/client.ts" || from === "src/ai/embeddings.ts") &&
        to === "src/vector/mock.ts"
      ) {
        violations.push({
          from,
          to,
          rule: "vector-client-no-mock",
        });
      }
    }
  }

  return violations;
}

describe("src/*: architecture layers & acyclic import graph", () => {
  const graph = buildDependencyGraph(RAW_SRC_MODULES);

  it("loads src/**/*.ts via Vite root-relative raw glob", () => {
    expect(graph.size).toBeGreaterThan(40);
    expect(graph.has("src/index.ts")).toBe(true);
    expect(graph.has("src/services/graphiti.ts")).toBe(true);
    expect(graph.has("src/services/errors.ts")).toBe(true);
    expect(graph.has("src/services/runtime.ts")).toBe(true);
    expect(graph.has("src/services/groups.ts")).toBe(true);
    expect(graph.has("src/services/episodes.ts")).toBe(true);
    expect(graph.has("src/services/search.ts")).toBe(true);
    expect(graph.has("src/services/synthesis.ts")).toBe(true);
    expect(graph.has("src/services/admin.ts")).toBe(true);
    expect(graph.has("src/services/clear.ts")).toBe(true);
    expect(graph.has("src/services/import.ts")).toBe(true);
  });

  it("has zero circular imports across src/**/*.ts", () => {
    const cycles = findCircularImports(graph);
    expect(cycles).toEqual([]);
  });

  it("enforces acyclic service layer order and forbidden upward layer boundaries", () => {
    const violations = findLayerViolations(graph);
    expect(violations).toEqual([]);
  });

  it("keeps src/services/graphiti.ts as a thin barrel (<80 lines) and domain modules under 550 lines", () => {
    for (const [rawPath, source] of Object.entries(RAW_SRC_MODULES)) {
      const modulePath = normalizeModulePath(rawPath);
      if (!modulePath.startsWith("src/services/")) {
        continue;
      }
      const lineCount = source.trimEnd().split("\n").length;
      if (modulePath === "src/services/graphiti.ts") {
        expect(lineCount, `${modulePath} must stay under 80 lines`).toBeLessThan(80);
      } else {
        expect(lineCount, `${modulePath} must stay under 550 lines`).toBeLessThan(550);
      }
    }
  });

  it("ignores commented imports and captures type/re-export/dynamic relative imports", () => {
    const sample = `
      // import { fake } from "./commented-out";
      /* export * from "./block-commented"; */
      import type { A } from "./alpha";
      export { b } from "./beta";
      export * from "./gamma";
      const msg = "SELECT * FROM './not-an-import'";
      type Dyn = import("./delta").D;
      const dynWithOpts = import("./epsilon", { with: { type: "json" } });
      const dynTemplate = import(\`./zeta\`);
    `;
    expect(extractRelativeImportSpecifiers(sample)).toEqual([
      "./alpha",
      "./beta",
      "./delta",
      "./epsilon",
      "./gamma",
      "./zeta",
    ]);
  });

  it("fails detection on synthetic circular imports", () => {
    const synthetic = buildDependencyGraph({
      "/src/a.ts": `import { b } from "./b"; export const a = b;`,
      "/src/b.ts": `import { c } from "./c"; export const b = c;`,
      "/src/c.ts": `import { a } from "./a"; export const c = a;`,
    });
    const cycles = findCircularImports(synthetic);
    expect(cycles.length).toBeGreaterThan(0);
    expect(cycles[0]).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/a.ts"]);
  });

  it("fails detection on synthetic services -> middleware and forbidden layer imports", () => {
    const synthetic = buildDependencyGraph({
      "/src/services/episodes.ts": `import { authMiddleware } from "../middleware/auth"; export const x = authMiddleware;`,
      "/src/services/runtime.ts": `import { listGroupsService } from "./groups"; export const y = listGroupsService;`,
      "/src/services/search.ts": `import { addMemoryService } from "./episodes"; export const z = addMemoryService;`,
      "/src/db/tenants.ts": `import { resolveServiceDeps } from "../services/runtime"; export const t = resolveServiceDeps;`,
      "/src/auth/scopes.ts": `import { authMiddleware } from "../middleware/auth"; export const s = authMiddleware;`,
      "/src/routes/core.ts": `import app from "../index"; export const r = app;`,
      "/src/types/env.ts": `import type { AddEpisodeParams } from "../workflows/add-episode"; export type E = AddEpisodeParams;`,
      "/src/vector/client.ts": `import { MockVectorize } from "./mock"; export const v = MockVectorize;`,
      "/src/ai/embeddings.ts": `import { VECTOR_DIMENSIONS } from "../vector/mock.js"; export const d = VECTOR_DIMENSIONS;`,
      "/src/middleware/auth.ts": `export const authMiddleware = () => {};`,
      "/src/services/groups.ts": `export const listGroupsService = () => {};`,
      "/src/index.ts": `export default {};`,
      "/src/workflows/add-episode.ts": `export interface AddEpisodeParams {}`,
      "/src/vector/mock.ts": `export class MockVectorize {}`,
    });

    const violations = findLayerViolations(synthetic);
    const rules = new Set(violations.map((v) => v.rule));

    expect(
      violations.some(
        (v) =>
          v.from === "src/services/episodes.ts" &&
          v.to === "src/middleware/auth.ts" &&
          v.rule === "services-no-transport-or-middleware",
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/services/runtime.ts" &&
          v.to === "src/services/groups.ts" &&
          v.rule.startsWith("service-layer-order"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/services/search.ts" &&
          v.to === "src/services/episodes.ts" &&
          v.rule.startsWith("service-layer-order"),
      ),
    ).toBe(true);
    expect(rules.has("foundation-no-upper-layers")).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/auth/scopes.ts" &&
          v.to === "src/middleware/auth.ts" &&
          v.rule === "foundation-no-upper-layers",
      ),
    ).toBe(true);
    expect(rules.has("transports-no-entrypoint")).toBe(true);
    expect(rules.has("types-no-workflows")).toBe(true);
    expect(rules.has("vector-client-no-mock")).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/ai/embeddings.ts" &&
          v.to === "src/vector/mock.ts" &&
          v.rule === "vector-client-no-mock",
      ),
    ).toBe(true);
  });

  it("keeps tests/helpers/pure.ts and all pure Node unit tests free of transitive cloudflare:* imports", () => {
    const vitestConfigSource = RAW_VITEST_CONFIG["/vitest.config.ts"];
    expect(vitestConfigSource).toBeTruthy();

    const configuredPureEntries = parsePureNodeUnitTestsFromVitestConfig(vitestConfigSource ?? "");
    expect(configuredPureEntries).toContain("tests/**/*.unit.test.ts");
    const standalonePureTests = configuredPureEntries.filter((p) => !p.includes("*"));
    expect(standalonePureTests.length).toBeGreaterThan(0);

    const combinedModules = {
      ...RAW_SRC_MODULES,
      ...RAW_TEST_MODULES,
      ...RAW_SCRIPT_MODULES,
    };
    const allTestPaths = new Set(Object.keys(RAW_TEST_MODULES).map(normalizeModulePath));
    // Vite's import.meta.glob excludes the calling module itself to prevent self-import cycles.
    const selfTestPath = "tests/tooling/architecture-layers.test.ts";
    const missingStandalone = standalonePureTests.filter(
      (p) => p !== selfTestPath && !allTestPaths.has(p),
    );
    expect(missingStandalone).toEqual([]);

    const unitTestEntries = Array.from(allTestPaths)
      .filter((p) => p.endsWith(".unit.test.ts") || standalonePureTests.includes(p))
      .sort();

    expect(unitTestEntries.length).toBeGreaterThanOrEqual(
      standalonePureTests.filter((p) => p !== selfTestPath).length,
    );

    const pureHelperGraph = buildDependencyGraph(combinedModules);
    const pureDirectDeps = pureHelperGraph.get("tests/helpers/pure.ts") ?? [];
    expect(pureDirectDeps).not.toContain("tests/helpers/auth.ts");
    expect(pureDirectDeps).not.toContain("tests/helpers/db.ts");
    expect(pureDirectDeps).not.toContain("tests/helpers/app.ts");

    const scriptMjsEntries = Object.keys(RAW_SCRIPT_MODULES)
      .map(normalizeModulePath)
      .filter((p) => p.endsWith(".mjs"))
      .sort();
    expect(scriptMjsEntries.length).toBeGreaterThan(0);

    const violations = findTransitiveCloudflareImports(combinedModules, [
      "tests/helpers/pure.ts",
      ...unitTestEntries,
      ...scriptMjsEntries,
    ]);
    expect(violations).toEqual([]);
  });

  it("detects transitive cloudflare:* imports in synthetic pure helper graphs", () => {
    const cfSpecifier = ["cloudflare", "workers"].join(":");
    const synthetic = {
      "/tests/helpers/pure.ts": `export { helper } from "./auth";`,
      "/tests/helpers/auth.ts": `import { env } from "${cfSpecifier}"; export const helper = () => env;`,
    };
    const violations = findTransitiveCloudflareImports(synthetic, ["tests/helpers/pure.ts"]);
    expect(violations).toEqual([
      {
        entry: "tests/helpers/pure.ts",
        module: "tests/helpers/auth.ts",
        specifier: cfSpecifier,
      },
    ]);
  });
});
