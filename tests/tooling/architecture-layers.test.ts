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

const REGEX_PREFIX_KEYWORDS = new Set([
  "as",
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "satisfies",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["for", "if", "while", "with"]);

const FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIERS = [
  "MockVectorize",
  "MockVectorizeOptions",
  "MockVectorizeDetails",
  "getSharedMockVectorize",
  "resetSharedMockVectorize",
  "isLocalVectorizeStubError",
  "resolveVectorizeBinding",
  "ResolveVectorizeOptions",
  "createMockAIProviders",
  "globalTestAIProvidersHook",
  "TestAIProvidersHook",
  "setTestAIProvidersHook",
  "getTestAIProvidersHook",
  "clearJwksCache",
  "AddEpisodeHooks",
  "useMockVectorize",
  "TEST_MIGRATIONS",
  "TestD1Migration",
  "TestEnvBindings",
  "TestAppEnv",
] as const;

const FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIER_RE = new RegExp(
  `\\b(?:${FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIERS.join("|")})\\b`,
  "g",
);

const FORBIDDEN_SRC_COMMENT_STRIPPED_PATTERNS: ReadonlyArray<{
  label: string;
  pattern: RegExp;
}> = [
  { label: "TEST_MIGRATIONS", pattern: /\bTEST_MIGRATIONS\b/ },
  {
    label: 'provider mock check (provider === "mock")',
    pattern: /\bprovider\s*[!=]==?\s*["'`]mock["'`]/,
  },
];

function isIdentifierStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || (ch >= "0" && ch <= "9");
}

function tryScanRegexLiteral(source: string, start: number): number | null {
  const len = source.length;
  let i = start + 1;
  let inCharClass = false;

  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "\\") {
      i += 1;
      if (i >= len || source[i] === "\n" || source[i] === "\r") {
        return null;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      i += 1;
      while (i < len && /[A-Za-z]/.test(source[i] ?? "")) {
        i += 1;
      }
      return i;
    }
    i += 1;
  }

  return null;
}

type StripMode = "preserve-strings" | "strip-strings" | "placeholder-strings";

interface StripResult {
  code: string;
  literals: string[];
}

interface TemplateFrame {
  hasInterpolation: boolean;
  buffer: string;
}

function stripSourceWithMode(source: string, mode: StripMode): StripResult {
  const preserveStrings = mode === "preserve-strings";
  const placeholderStrings = mode === "placeholder-strings";
  const literals: string[] = [];
  let out = "";
  let i = 0;
  const len = source.length;
  let canStartRegex = true;
  let lastKeyword = "";
  let afterDot = false;
  let sawLineTerminator = false;
  let inTemplate = false;
  const parenIsControlStack: boolean[] = [];
  const templateBraceDepths: number[] = [];
  const templateFrames: TemplateFrame[] = [];

  while (i < len) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    // Inside template literal text segment (outside `${...}` interpolations)
    if (inTemplate) {
      if (ch === "\\" && i + 1 < len) {
        if (preserveStrings) {
          out += ch + next;
        } else if (placeholderStrings) {
          const top = templateFrames[templateFrames.length - 1];
          if (top && !top.hasInterpolation) {
            top.buffer += ch + next;
          }
        }
        i += 2;
        continue;
      }
      if (ch === "`") {
        if (placeholderStrings) {
          const frame = templateFrames.pop();
          if (frame && !frame.hasInterpolation) {
            const idx = literals.length;
            literals.push(frame.buffer);
            out += `\`__TPL_${idx}__\``;
          } else {
            out += ch;
          }
        } else {
          out += ch;
        }
        inTemplate = false;
        canStartRegex = false;
        lastKeyword = "";
        afterDot = false;
        sawLineTerminator = false;
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        if (placeholderStrings) {
          const top = templateFrames[templateFrames.length - 1];
          if (top && !top.hasInterpolation) {
            top.hasInterpolation = true;
            out += "`${";
          } else {
            out += "${";
          }
        } else {
          out += "${";
        }
        inTemplate = false;
        templateBraceDepths.push(0);
        canStartRegex = true;
        lastKeyword = "";
        afterDot = false;
        sawLineTerminator = false;
        i += 2;
        continue;
      }
      if (preserveStrings) {
        out += ch;
      } else if (placeholderStrings) {
        const top = templateFrames[templateFrames.length - 1];
        if (top && !top.hasInterpolation) {
          top.buffer += ch;
        }
      }
      i += 1;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      if (placeholderStrings) {
        templateFrames.push({ hasInterpolation: false, buffer: "" });
      } else {
        out += ch;
      }
      inTemplate = true;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    // Single- or double-quoted string literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let strBuffer = "";
      if (!placeholderStrings) {
        out += quote;
      }
      i += 1;
      while (i < len) {
        const cur = source[i] ?? "";
        if (cur === "\\" && i + 1 < len) {
          const escaped = cur + (source[i + 1] ?? "");
          if (preserveStrings) {
            out += escaped;
          } else if (placeholderStrings) {
            strBuffer += escaped;
          }
          i += 2;
          continue;
        }
        if (cur === quote) {
          if (placeholderStrings) {
            const idx = literals.length;
            literals.push(strBuffer);
            out += `"__STR_${idx}__"`;
          } else {
            out += quote;
          }
          i += 1;
          break;
        }
        if (preserveStrings) {
          out += cur;
        } else if (placeholderStrings) {
          strBuffer += cur;
        }
        i += 1;
      }
      canStartRegex = false;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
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

    // Block comment: preserve token separation with a space when no newline is emitted
    if (ch === "/" && next === "*") {
      i += 2;
      let hadNewline = false;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
          hadNewline = true;
          sawLineTerminator = true;
        } else if (source[i] === "\r") {
          sawLineTerminator = true;
        }
        i += 1;
      }
      if (!hadNewline) {
        out += " ";
      }
      i += 2;
      continue;
    }

    // Regex literal (when `/` starts an expression, not division)
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanRegexLiteral(source, i);
      if (regexEnd !== null) {
        out += preserveStrings ? source.slice(i, regexEnd) : "/(?:)/";
        i = regexEnd;
        canStartRegex = false;
        lastKeyword = "";
        afterDot = false;
        sawLineTerminator = false;
        continue;
      }
    }

    // Whitespace preserves token-preceding regex context
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      if (ch === "\n" || ch === "\r") {
        sawLineTerminator = true;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Identifiers and keywords
    if (isIdentifierStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentifierPart(source[end] ?? "")) {
        end += 1;
      }
      const word = source.slice(i, end);
      out += word;
      if (afterDot) {
        canStartRegex = false;
        lastKeyword = "";
        afterDot = false;
      } else {
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
        lastKeyword = word;
      }
      sawLineTerminator = false;
      i = end;
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      out += ch;
      canStartRegex = false;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    // Spread/rest operator (`...`) starts an expression, unlike member access (`.`)
    if (ch === "." && next === "." && source[i + 2] === ".") {
      out += "...";
      canStartRegex = true;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 3;
      continue;
    }

    // Inequality operators (`!==`, `!=`) precede an expression
    if (ch === "!" && next === "=") {
      if (source[i + 2] === "=") {
        out += "!==";
        i += 3;
      } else {
        out += "!=";
        i += 2;
      }
      canStartRegex = true;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      continue;
    }

    // TypeScript postfix non-null assertion (`expr!`) preserves value context (not regex prefix);
    // prefix logical NOT (`!expr`, including after a line terminator) allows a regex literal.
    if (ch === "!") {
      out += ch;
      canStartRegex = canStartRegex || sawLineTerminator;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    // Update/increment operators preserve prefix vs postfix regex context
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 2;
      continue;
    }

    if (ch === "(") {
      parenIsControlStack.push(CONTROL_PAREN_KEYWORDS.has(lastKeyword));
      out += ch;
      canStartRegex = true;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    if (ch === ")") {
      out += ch;
      canStartRegex = parenIsControlStack.pop() ?? false;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
      }
      out += ch;
      canStartRegex = true;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    if (ch === "}") {
      out += ch;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === 0
      ) {
        templateBraceDepths.pop();
        inTemplate = true;
        sawLineTerminator = false;
        i += 1;
        continue;
      }
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) - 1;
      }
      canStartRegex = true;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    if (ch === ".") {
      out += ch;
      canStartRegex = false;
      lastKeyword = "";
      afterDot = true;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    if (ch === "]") {
      out += ch;
      canStartRegex = false;
      lastKeyword = "";
      afterDot = false;
      sawLineTerminator = false;
      i += 1;
      continue;
    }

    out += ch;
    canStartRegex = true;
    lastKeyword = "";
    afterDot = false;
    sawLineTerminator = false;
    i += 1;
  }

  return { code: out, literals };
}

function stripCommentsPreserveStrings(source: string): string {
  return stripSourceWithMode(source, "preserve-strings").code;
}

function stripCommentsAndStrings(source: string): string {
  return stripSourceWithMode(source, "strip-strings").code;
}

function stripCommentsWithLiteralPlaceholders(source: string): StripResult {
  return stripSourceWithMode(source, "placeholder-strings");
}

const FROM_IMPORT_OR_EXPORT_RE =
  /(?:^|[;\r\n])\s*(?:import|export)\b\s*(?:type\b\s*)?(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|\{[^}]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z0-9_$]+))?)\s*\bfrom\b\s*"__STR_(\d+)__"/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\r\n])\s*import\b\s*"__STR_(\d+)__"/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(?:"__STR_(\d+)__"|`__TPL_(\d+)__`)\s*(?:,|\))/g;

function extractAllImportSpecifiers(source: string): string[] {
  const { code, literals } = stripCommentsWithLiteralPlaceholders(source);
  const specifiers = new Set<string>();

  for (const pattern of [FROM_IMPORT_OR_EXPORT_RE, SIDE_EFFECT_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null = pattern.exec(code);
    while (match !== null) {
      const rawIdx = match[1] ?? match[2];
      const spec = rawIdx !== undefined ? literals[Number(rawIdx)] : undefined;
      if (spec) {
        specifiers.add(spec);
      }
      match = pattern.exec(code);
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

const WORKFLOW_ENTRYPOINT_FILES = new Set([
  "src/workflows/add-episode.ts",
  "src/workflows/build-communities.ts",
  "src/workflows/reembed-graph.ts",
]);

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
      // Focused domain service modules (status, episodes, episode-delete, search, edges, synthesis, admin, dlq, clear, reembed, import)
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

      // 3. src/db/**, src/auth/**, src/config/**, src/security/**, src/observability/**,
      //    and src/vector/constants.ts never import src/services/**, src/routes/**,
      //    src/mcp/**, or src/middleware/**
      if (
        (from.startsWith("src/db/") ||
          from.startsWith("src/auth/") ||
          from.startsWith("src/config/") ||
          from.startsWith("src/security/") ||
          from.startsWith("src/observability/") ||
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

      // 6. src/**/*.ts never imports tests/** or src/vector/mock.ts
      if (from.startsWith("src/") && (to.startsWith("tests/") || to === "src/vector/mock.ts")) {
        violations.push({
          from,
          to,
          rule: "src-no-test-doubles-or-test-env",
        });
      }

      // 7. src/lib/** is a pure leaf: never imports other src/* directories or src/index.ts
      if (from.startsWith("src/lib/") && to.startsWith("src/") && !to.startsWith("src/lib/")) {
        violations.push({
          from,
          to,
          rule: "lib-is-pure-leaf",
        });
      }

      // 8. src/services/** never imports WorkflowEntrypoint files
      if (from.startsWith("src/services/") && WORKFLOW_ENTRYPOINT_FILES.has(to)) {
        violations.push({
          from,
          to,
          rule: "services-no-workflow-entrypoints",
        });
      }
    }
  }

  return violations;
}

interface SrcTestDoubleViolation {
  from: string;
  rule: "src-no-test-doubles-or-test-env";
  detail: string;
}

function findSrcTestDoubleViolations(rawModules: Record<string, string>): SrcTestDoubleViolation[] {
  const normalizedEntries = Object.entries(rawModules).map(
    ([path, source]) => [normalizeModulePath(path), source] as const,
  );
  const knownModules = new Set(normalizedEntries.map(([path]) => path));
  const violations: SrcTestDoubleViolation[] = [];

  for (const [modulePath, source] of normalizedEntries) {
    if (!modulePath.startsWith("src/") || !modulePath.endsWith(".ts")) {
      continue;
    }

    for (const spec of extractRelativeImportSpecifiers(source)) {
      const resolved = resolveRelativeModulePath(modulePath, spec, knownModules);
      if (resolved.startsWith("tests/") || resolved === "src/vector/mock.ts") {
        violations.push({
          from: modulePath,
          rule: "src-no-test-doubles-or-test-env",
          detail: `forbidden import target ${resolved} (from ${spec})`,
        });
      }
    }

    const codeOnly = stripCommentsAndStrings(source);
    FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIER_RE.lastIndex = 0;
    const seenIdentifiers = new Set<string>();
    let idMatch: RegExpExecArray | null = FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIER_RE.exec(codeOnly);
    while (idMatch !== null) {
      const identifier = idMatch[0];
      if (!seenIdentifiers.has(identifier)) {
        seenIdentifiers.add(identifier);
        violations.push({
          from: modulePath,
          rule: "src-no-test-doubles-or-test-env",
          detail: `forbidden identifier ${identifier}`,
        });
      }
      idMatch = FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIER_RE.exec(codeOnly);
    }

    const commentStripped = stripCommentsPreserveStrings(source);
    for (const { label, pattern } of FORBIDDEN_SRC_COMMENT_STRIPPED_PATTERNS) {
      if (pattern.test(commentStripped)) {
        violations.push({
          from: modulePath,
          rule: "src-no-test-doubles-or-test-env",
          detail: `forbidden pattern ${label}`,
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
    expect(graph.has("src/services/status.ts")).toBe(true);
    expect(graph.has("src/services/episodes.ts")).toBe(true);
    expect(graph.has("src/services/episode-delete.ts")).toBe(true);
    expect(graph.has("src/services/search.ts")).toBe(true);
    expect(graph.has("src/services/edges.ts")).toBe(true);
    expect(graph.has("src/services/synthesis.ts")).toBe(true);
    expect(graph.has("src/services/admin.ts")).toBe(true);
    expect(graph.has("src/services/dlq.ts")).toBe(true);
    expect(graph.has("src/services/clear.ts")).toBe(true);
    expect(graph.has("src/services/reembed.ts")).toBe(true);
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

  it("fails services-no-workflow-entrypoints on synthetic src/services/* imports of WorkflowEntrypoint files", () => {
    const synthetic = buildDependencyGraph({
      "/src/services/bad-episode.ts":
        'import { AddEpisodeWorkflow } from "../workflows/add-episode"; export const W = AddEpisodeWorkflow;',
      "/src/services/bad-communities.ts":
        'import { BuildCommunitiesWorkflow } from "../workflows/build-communities"; export const W = BuildCommunitiesWorkflow;',
      "/src/services/bad-reembed.ts":
        'import { ReembedGraphWorkflow } from "../workflows/reembed-graph"; export const W = ReembedGraphWorkflow;',
      "/src/services/ok-queue.ts":
        'import { deriveIngestWorkflowId } from "../workflows/ingest-queue"; export const f = deriveIngestWorkflowId;',
      "/src/workflows/add-episode.ts": "export class AddEpisodeWorkflow {}",
      "/src/workflows/build-communities.ts": "export class BuildCommunitiesWorkflow {}",
      "/src/workflows/reembed-graph.ts": "export class ReembedGraphWorkflow {}",
      "/src/workflows/ingest-queue.ts": "export const deriveIngestWorkflowId = () => '';",
    });

    const violations = findLayerViolations(synthetic).filter(
      (v) => v.rule === "services-no-workflow-entrypoints",
    );
    expect(violations).toEqual([
      {
        from: "src/services/bad-episode.ts",
        to: "src/workflows/add-episode.ts",
        rule: "services-no-workflow-entrypoints",
      },
      {
        from: "src/services/bad-communities.ts",
        to: "src/workflows/build-communities.ts",
        rule: "services-no-workflow-entrypoints",
      },
      {
        from: "src/services/bad-reembed.ts",
        to: "src/workflows/reembed-graph.ts",
        rule: "services-no-workflow-entrypoints",
      },
    ]);
  });

  it("enforces lib-is-pure-leaf: src/lib/** imports zero other src/* modules and zero cloudflare:* modules", () => {
    const libEntries = Object.keys(RAW_SRC_MODULES)
      .map(normalizeModulePath)
      .filter((p) => p.startsWith("src/lib/") && p.endsWith(".ts"))
      .sort();
    expect(libEntries.length).toBeGreaterThanOrEqual(4);

    const layerViolations = findLayerViolations(graph).filter((v) => v.rule === "lib-is-pure-leaf");
    expect(layerViolations).toEqual([]);

    const cfViolations = findTransitiveCloudflareImports(RAW_SRC_MODULES, libEntries);
    expect(cfViolations).toEqual([]);
  });

  it("fails lib-is-pure-leaf on synthetic src/lib/** imports of other src/* modules or cloudflare:*", () => {
    const cfSpecifier = ["cloudflare", "workers"].join(":");
    const syntheticModules: Record<string, string> = {
      "/src/lib/ok.ts": 'import { bytesToHex } from "./crypto"; export const fn = bytesToHex;',
      "/src/lib/crypto.ts": "export const bytesToHex = () => '';",
      "/src/lib/bad-auth.ts":
        'import { AuthError } from "../auth/types"; export const E = AuthError;',
      "/src/lib/bad-index.ts": 'import app from "../index"; export const a = app;',
      "/src/lib/bad-cf.ts": `import { env } from "${cfSpecifier}"; export const e = env;`,
      "/src/auth/types.ts": "export class AuthError extends Error {}",
      "/src/index.ts": "export default {};",
    };

    const syntheticGraph = buildDependencyGraph(syntheticModules);
    const layerViolations = findLayerViolations(syntheticGraph).filter(
      (v) => v.rule === "lib-is-pure-leaf",
    );
    expect(layerViolations).toEqual([
      {
        from: "src/lib/bad-auth.ts",
        to: "src/auth/types.ts",
        rule: "lib-is-pure-leaf",
      },
      {
        from: "src/lib/bad-index.ts",
        to: "src/index.ts",
        rule: "lib-is-pure-leaf",
      },
    ]);

    const cfViolations = findTransitiveCloudflareImports(syntheticModules, [
      "src/lib/ok.ts",
      "src/lib/bad-cf.ts",
    ]);
    expect(cfViolations).toEqual([
      {
        entry: "src/lib/bad-cf.ts",
        module: "src/lib/bad-cf.ts",
        specifier: cfSpecifier,
      },
    ]);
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

  it("enforces zero test doubles, test hooks, or test-env flags across all src/**/*.ts", () => {
    const violations = findSrcTestDoubleViolations(RAW_SRC_MODULES);
    expect(violations).toEqual([]);
  });

  it("handles regex literals with odd quotes when stripping comments and extracting imports", () => {
    const sample = `
      const oddSingle = /'/;
      const oddDouble = /"/;
      const oddBacktick = /\`/;
      const charClass = /[/']/g;
      const divAfterExpr = (10 + 2) / 3;
      import { helper } from "../../tests/helpers/ai";
      export const x = createMockAIProviders;
    `;
    const commentStripped = stripCommentsPreserveStrings(sample);
    expect(commentStripped).toContain('import { helper } from "../../tests/helpers/ai";');
    expect(extractRelativeImportSpecifiers(sample)).toEqual(["../../tests/helpers/ai"]);
    const codeOnly = stripCommentsAndStrings(sample);
    expect(codeOnly).toContain("createMockAIProviders");
    expect(codeOnly).not.toContain("../../tests/helpers/ai");
    expect(codeOnly).toContain("/(?:)/");
    expect(codeOnly).not.toContain("'");
    expect(codeOnly).toContain("(10 + 2) / 3");
  });

  it("handles comments, regexes, and banned identifiers inside template literal interpolations", () => {
    const open = "$" + "{";
    const sample = [
      "const safe = `MockVectorize provider === 'mock' TEST_MIGRATIONS`;",
      `const leaked = \`prefix ${open}/'/} ${open}globalTestAIProvidersHook} suffix\`;`,
      `const nested = \`a ${open} { k: \`b ${open}useMockVectorize}\` } } c\`;`,
      `const fake = \`/* not a comment */ ${open}/* comment */ TestEnvBindings}\`;`,
    ].join("\n");
    const codeOnly = stripCommentsAndStrings(sample);
    expect(codeOnly).not.toMatch(/\bMockVectorize\b/);
    expect(codeOnly).not.toContain("provider ===");
    expect(codeOnly).not.toContain("TEST_MIGRATIONS");
    expect(codeOnly).toContain("globalTestAIProvidersHook");
    expect(codeOnly).toContain("useMockVectorize");
    expect(codeOnly).toContain("TestEnvBindings");
    expect(codeOnly).not.toContain("/* comment */");
    expect(codeOnly).not.toContain("not a comment");
  });

  it("fails src-no-test-doubles-or-test-env on synthetic imports, regex-preceded violations, string patterns, and banned identifiers", () => {
    const synthetic: Record<string, string> = {
      "/src/services/episodes.ts": [
        "const re = /'/;",
        'import { createMockAIProviders } from "../../tests/helpers/ai";',
        "export const p = createMockAIProviders;",
      ].join("\n"),
      "/src/workflows/add-episode.ts": [
        "const q = /'/;",
        "export function run(env: Record<string, unknown>, hooks: AddEpisodeHooks) {",
        '  return [env["TEST_MIGRATIONS"], hooks];',
        "}",
      ].join("\n"),
      "/src/ai/embeddings.ts": [
        "const mode = { provider: 'unknown' };",
        "export const badSingle = mode.provider === 'mock';",
        "export const badBacktick = mode.provider === `mock`;",
        'export const badNotEq = mode.provider !== "mock";',
      ].join("\n"),
      "/src/middleware/auth.ts": ["const re = /'/;", "export const reset = clearJwksCache;"].join(
        "\n",
      ),
      "/src/vector/client.ts":
        'import { MockVectorize } from "./mock"; export const v = MockVectorize;',
      "/src/ai/provider.ts": "export type H = TestAIProvidersHook;",
      "/src/vector/mock.ts": "export class MockVectorize {}",
    };

    const violations = findSrcTestDoubleViolations(synthetic);
    const hasViolation = (from: string, substring: string): boolean =>
      violations.some(
        (v) =>
          v.from === from &&
          v.rule === "src-no-test-doubles-or-test-env" &&
          v.detail.includes(substring),
      );

    expect(hasViolation("src/services/episodes.ts", "tests/helpers/ai.ts")).toBe(true);
    expect(hasViolation("src/services/episodes.ts", "createMockAIProviders")).toBe(true);
    expect(hasViolation("src/workflows/add-episode.ts", "AddEpisodeHooks")).toBe(true);
    expect(hasViolation("src/workflows/add-episode.ts", "TEST_MIGRATIONS")).toBe(true);
    expect(hasViolation("src/ai/embeddings.ts", "provider mock check")).toBe(true);
    expect(hasViolation("src/middleware/auth.ts", "clearJwksCache")).toBe(true);
    expect(hasViolation("src/vector/client.ts", "src/vector/mock.ts")).toBe(true);
    expect(hasViolation("src/vector/client.ts", "MockVectorize")).toBe(true);
    expect(hasViolation("src/ai/provider.ts", "TestAIProvidersHook")).toBe(true);

    // Verify each individual provider mock operator/quote variant triggers independently
    for (const expr of [
      "provider === 'mock'",
      "provider !== 'mock'",
      'provider === "mock"',
      'provider !== "mock"',
      "provider == `mock`",
      "provider != `mock`",
    ]) {
      const single = findSrcTestDoubleViolations({
        "/src/ai/check.ts": `export const flag = ${expr};`,
      });
      expect(single.length, `expected violation for: ${expr}`).toBe(1);
    }

    // Verify every single banned identifier triggers in isolation
    for (const identifier of FORBIDDEN_SRC_TEST_DOUBLE_IDENTIFIERS) {
      const single = findSrcTestDoubleViolations({
        "/src/services/check.ts": `export const bad = ${identifier};`,
      });
      expect(
        single.some((v) => v.detail.includes(identifier)),
        `expected violation for banned identifier: ${identifier}`,
      ).toBe(true);
    }

    // Verify spread-preceded odd-quote regex and chained division after non-null assertion
    // do not hide banned identifiers
    const spreadViolations = findSrcTestDoubleViolations({
      "/src/services/spread.ts": [
        "const chars = [.../'/.source];",
        "export const leaked = createMockAIProviders;",
      ].join("\n"),
    });
    expect(spreadViolations.some((v) => v.detail.includes("createMockAIProviders"))).toBe(true);

    const nonNullDivViolations = findSrcTestDoubleViolations({
      "/src/services/non-null.ts": [
        "declare const total: number | undefined;",
        "export const ratio = total! / MockVectorize / 2;",
      ].join("\n"),
    });
    expect(nonNullDivViolations.some((v) => v.detail.includes("MockVectorize"))).toBe(true);

    // Verify block comment between `import` and `{` still triggers forbidden relative import
    const blockCommentImportViolations = findSrcTestDoubleViolations({
      "/src/services/comment-import.ts":
        'import/*sep*/{ helper } from "../../tests/helpers/ai"; export const h = helper;',
    });
    expect(blockCommentImportViolations.some((v) => v.detail.includes("tests/helpers/ai.ts"))).toBe(
      true,
    );

    // Verify comments, ordinary strings, and import-shaped text inside plain template literals
    // do not false-positive
    const clean = findSrcTestDoubleViolations({
      "/src/services/clean.ts": [
        "// MockVectorize createMockAIProviders TEST_MIGRATIONS provider === 'mock'",
        "/* clearJwksCache AddEpisodeHooks */",
        'export const doc = "MockVectorize is forbidden in production";',
        "export const sampleTemplate = `",
        'import { helper } from "../../tests/helpers/ai";',
        'const x = import("./mock");',
        "`;",
      ].join("\n"),
    });
    expect(clean).toEqual([]);
  });

  it("ignores commented imports and import-shaped template text while capturing block-commented and dynamic imports", () => {
    const sample = `
      // import { fake } from "./commented-out";
      /* export * from "./block-commented"; */
      import/*sep*/{ spaced } from "./comment-sep";
      import type { A } from "./alpha";
      export { b } from "./beta";
      export * from "./gamma";
      const msg = "SELECT * FROM './not-an-import'";
      const tpl = \`
import { notReal } from "./template-text";
const d = import("./template-dyn");
\`;
      type Dyn = import("./delta").D;
      const dynWithOpts = import("./epsilon", { with: { type: "json" } });
      const dynTemplate = import(\`./zeta\`);
    `;
    expect(extractRelativeImportSpecifiers(sample)).toEqual([
      "./alpha",
      "./beta",
      "./comment-sep",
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
      "/src/security/confirm-token.ts": `import { authMiddleware } from "../middleware/auth"; export const c = authMiddleware;`,
      "/src/observability/logger.ts": `import { resolveServiceDeps } from "../services/runtime"; export const l = resolveServiceDeps;`,
      "/src/routes/core.ts": `import app from "../index"; export const r = app;`,
      "/src/types/env.ts": `import type { AddEpisodeParams } from "../workflows/add-episode"; export type E = AddEpisodeParams;`,
      "/src/vector/client.ts": `import { MockVectorize } from "./mock"; export const v = MockVectorize;`,
      "/src/services/leak.ts": `import { helper } from "../../tests/helpers/ai"; export const h = helper;`,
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
    expect(
      violations.some(
        (v) =>
          v.from === "src/security/confirm-token.ts" &&
          v.to === "src/middleware/auth.ts" &&
          v.rule === "foundation-no-upper-layers",
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/observability/logger.ts" &&
          v.to === "src/services/runtime.ts" &&
          v.rule === "foundation-no-upper-layers",
      ),
    ).toBe(true);
    expect(rules.has("transports-no-entrypoint")).toBe(true);
    expect(rules.has("types-no-workflows")).toBe(true);
    expect(rules.has("src-no-test-doubles-or-test-env")).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/vector/client.ts" &&
          v.to === "src/vector/mock.ts" &&
          v.rule === "src-no-test-doubles-or-test-env",
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/services/leak.ts" &&
          v.to === "tests/helpers/ai.ts" &&
          v.rule === "src-no-test-doubles-or-test-env",
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.from === "src/ai/embeddings.ts" &&
          v.to === "src/vector/mock.ts" &&
          v.rule === "src-no-test-doubles-or-test-env",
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
      "/tests/helpers/auth.ts": `const q = /'/;\nimport { env } from "${cfSpecifier}"; export const helper = () => env;`,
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
