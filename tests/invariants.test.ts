/// <reference types="vite/client" />

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import ciWorkflowRaw from "../.github/workflows/ci.yml?raw";
import deployWorkflowRaw from "../.github/workflows/deploy.yml?raw";
import gitignoreRaw from "../.gitignore?raw";
import packageJson from "../package.json";
import type { AppEnv } from "../src/types/env.js";
import wranglerJsoncRaw from "../wrangler.jsonc?raw";

function stripJsonc(raw: string): string {
  let noComments = "";
  let i = 0;
  let inString = false;

  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        noComments += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
    } else if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
    } else if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < raw.length) {
        if (raw[i] === "*" && raw[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        if (raw[i] === "\n") {
          noComments += "\n";
        }
        i += 1;
      }
      if (!closed) {
        throw new Error("Unterminated block comment in JSONC");
      }
    } else {
      noComments += ch;
      i += 1;
    }
  }

  let cleaned = "";
  i = 0;
  inString = false;
  while (i < noComments.length) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < noComments.length) {
        cleaned += noComments[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      i += 1;
    } else if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j] ?? "")) {
        j += 1;
      }
      const next = noComments[j];
      if (next === "}" || next === "]") {
        i += 1;
        continue;
      }
      cleaned += ch;
      i += 1;
    } else {
      cleaned += ch;
      i += 1;
    }
  }

  return cleaned;
}

interface WranglerEnvConfig {
  workers_dev?: boolean;
  vars?: Record<string, string>;
  d1_databases?: Array<{ binding: string }>;
  vectorize?: Array<{ binding: string }>;
  ai?: { binding?: string };
  workflows?: Array<{ name: string; binding: string; class_name: string }>;
}

interface WranglerConfig extends WranglerEnvConfig {
  env?: Record<string, WranglerEnvConfig>;
}

function validateAccessWorkersDevLock(config: WranglerConfig): string[] {
  const errors: string[] = [];
  if (config.vars?.CF_ACCESS_ENABLED === "true" && config.workers_dev !== false) {
    errors.push("Top-level CF_ACCESS_ENABLED=true requires workers_dev=false");
  }
  for (const [envName, envCfg] of Object.entries(config.env ?? {})) {
    if (envCfg.vars?.CF_ACCESS_ENABLED === "true" && envCfg.workers_dev !== false) {
      errors.push(`env.${envName} CF_ACCESS_ENABLED=true requires workers_dev=false`);
    }
  }
  return errors;
}

function validateStagingParity(config: WranglerConfig): string[] {
  const errors: string[] = [];
  const staging = config.env?.staging;
  if (!staging) {
    return ["Missing env.staging"];
  }

  const topVarKeys = Object.keys(config.vars ?? {}).sort();
  const stgVarKeys = Object.keys(staging.vars ?? {}).sort();
  if (JSON.stringify(topVarKeys) !== JSON.stringify(stgVarKeys)) {
    errors.push("vars keys mismatch between top-level and env.staging");
  }

  const topD1 = (config.d1_databases ?? []).map((b) => b.binding).sort();
  const stgD1 = (staging.d1_databases ?? []).map((b) => b.binding).sort();
  if (topD1.length === 0 || JSON.stringify(topD1) !== JSON.stringify(stgD1)) {
    errors.push("d1_databases binding mismatch");
  }

  const topVec = (config.vectorize ?? []).map((b) => b.binding).sort();
  const stgVec = (staging.vectorize ?? []).map((b) => b.binding).sort();
  if (topVec.length === 0 || JSON.stringify(topVec) !== JSON.stringify(stgVec)) {
    errors.push("vectorize binding mismatch");
  }

  if (!config.ai?.binding || config.ai.binding !== staging.ai?.binding) {
    errors.push("ai.binding mismatch");
  }

  const topWfs = new Map((config.workflows ?? []).map((w) => [w.binding, w]));
  const stgWfs = new Map((staging.workflows ?? []).map((w) => [w.binding, w]));
  if (
    topWfs.size === 0 ||
    JSON.stringify([...topWfs.keys()].sort()) !== JSON.stringify([...stgWfs.keys()].sort())
  ) {
    errors.push("workflows binding mismatch");
  } else {
    for (const [binding, topWf] of topWfs.entries()) {
      const stgWf = stgWfs.get(binding);
      if (!stgWf || stgWf.class_name !== topWf.class_name) {
        errors.push(`workflow ${binding} class_name mismatch`);
      } else if (stgWf.name !== `${topWf.name}-staging`) {
        errors.push(`workflow ${binding} staging name mismatch`);
      }
    }
  }

  return errors;
}

describe("Repository invariants", () => {
  it("strips JSONC comments and trailing commas without corrupting URLs", () => {
    const sample = `{
      // line comment
      "url": "https://generativelanguage.googleapis.com/v1beta", /* block comment */
      "note": "/* keep inside string */ // keep",
      "arr": [1, 2,],
    }`;
    const parsed = JSON.parse(stripJsonc(sample)) as {
      url: string;
      note: string;
      arr: number[];
    };
    expect(parsed.url).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(parsed.note).toBe("/* keep inside string */ // keep");
    expect(parsed.arr).toEqual([1, 2]);
  });

  it("enforces wrangler.jsonc staging parity and CF Access workers_dev lock", () => {
    const wrangler = JSON.parse(stripJsonc(wranglerJsoncRaw)) as WranglerConfig;
    expect(validateAccessWorkersDevLock(wrangler)).toEqual([]);
    expect(validateStagingParity(wrangler)).toEqual([]);

    const brokenAccess: WranglerConfig = {
      ...wrangler,
      workers_dev: true,
      vars: { ...wrangler.vars, CF_ACCESS_ENABLED: "true" },
    };
    expect(validateAccessWorkersDevLock(brokenAccess)).toHaveLength(1);

    const brokenParity: WranglerConfig = {
      ...wrangler,
      env: {
        staging: {
          ...wrangler.env?.staging,
          vars: { ...wrangler.env?.staging?.vars, EXTRA_VAR: "1" },
        },
      },
    };
    expect(validateStagingParity(brokenParity)).toHaveLength(1);
  });

  it("enforces .gitignore required patterns", () => {
    const entries = new Set(
      gitignoreRaw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#")),
    );
    for (const required of ["*spec*.md", "SPEC.md", ".dev.vars", ".env", "*.jsonl", "logs/"]) {
      expect(entries.has(required)).toBe(true);
    }
  });

  it("enforces pinned GitHub Actions SHAs, permissions, and absence of run-gemini-cli", () => {
    for (const workflow of [ciWorkflowRaw, deployWorkflowRaw]) {
      expect(workflow.toLowerCase()).not.toContain("run-gemini-cli");
      expect(workflow).toMatch(/^permissions:/m);
      expect(workflow).not.toMatch(/permissions:\s*write-all/);

      const usesMatches = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*([^\s#]+)/gm)];
      expect(usesMatches.length).toBeGreaterThan(0);
      for (const match of usesMatches) {
        expect(match[1]).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it("keeps Node DB drivers out of runtime dependencies and exposes invariants script", () => {
    expect(packageJson.scripts.invariants).toBe("python3 scripts/lint-invariants.py");
    const runtimeDeps = Object.keys(packageJson.dependencies ?? {});
    expect(runtimeDeps).not.toContain("neo4j-driver");
    expect(runtimeDeps).not.toContain("ioredis");
    expect(runtimeDeps).not.toContain("falkordb");
  });

  it("ensures loaded D1 migrations never use datetime('now'), INSERT OR REPLACE, or WITHOUT ROWID", () => {
    const appEnv = env as unknown as AppEnv;
    const migrations = appEnv.TEST_MIGRATIONS ?? [];
    for (const migration of migrations) {
      const sql = migration.queries.join("\n");
      expect(sql).not.toMatch(/\bdatetime\s*\(\s*['"]now['"]\s*\)/i);
      expect(sql).not.toMatch(/\bINSERT\s+OR\s+REPLACE\b/i);
      expect(sql).not.toMatch(/\bWITHOUT\s+ROWID\b/i);
    }
  });
});
