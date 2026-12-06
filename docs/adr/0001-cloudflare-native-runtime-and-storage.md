# ADR-0001: Cloudflare-Native TypeScript Runtime & Storage Architecture

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #2
- **Affected Subsystems:** Runtime, Storage, FinOps

---

## 1. Context and Problem Statement

Running `getzep/graphiti` locally in OrbStack (Neo4j/FalkorDB + Python FastAPI/MCP) consumes ~2 GB of RAM continuously. Hosting managed Neo4j AuraDB Professional (~$65/mo), FalkorDB Cloud ($73-$350/mo), or a 2 GiB Cloudflare Container (~$9/mo for 8 hrs/day, 6 days/week) introduces either unnecessary monthly cost or container cold-start / ephemeral-disk snapshot complexity.

## 2. Decision Drivers

- **Driver 1 (FinOps):** Achieve $0/month hosting on the Cloudflare Free Tier for personal usage (~8 hrs/day, 6 days/week), with a clean $5/month upgrade path to Workers Paid.
- **Driver 2 (Security):** Eliminate all public database ports; keep storage accessible strictly via internal Cloudflare bindings.
- **Driver 3 (Reliability & DX):** First-class SDK support for Workers, D1, Vectorize, Workflows, and Workers AI within the 10 ms Free Tier CPU budget.

## 3. Considered Options

1. **Option 1 (Chosen):** Native TypeScript port on Cloudflare Workers + D1 (SQLite + FTS5 + recursive CTEs) + 768-dim Vectorize + Workflows.
2. **Option 2:** Cloudflare Container running Python Graphiti + FalkorDB with DIY R2 snapshot sync.
3. **Option 3:** Rust (`workers-rs`) Worker + D1 + Vectorize + Workflows.

## 4. Decision Outcome

**Chosen option:** **Option 1: Native TypeScript on Cloudflare Workers + D1 + Vectorize + Workflows**, because it runs at $0/month on the Free Tier, requires zero local RAM, exposes zero public DB ports, and has first-class native bindings for all four Cloudflare primitives.

### Consequences

- **Positive:**
  - $0/month Free Tier hosting (0 MB RAM on local Mac).
  - Internal bindings only (no Bolt/Redis/SQL ports exposed).
  - Native support for D1, Vectorize, Workflows, and Workers AI with minimal CPU overhead (1-3 ms typical per request).
- **Negative / Trade-offs:**
  - Diverges from upstream Python `getzep/graphiti` codebase; requires maintaining the TypeScript port.
  - Vectorize Free Tier caps stored dimensions at 5M (~6,510 vectors at 768-dim); mitigated by live `/v1/status` 80% capacity warnings and clean $5/mo Paid upgrade.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** No direct external DB connections; all queries pass through authenticated Worker middleware.
  - **Monthly Cloud / AI Cost Impact:** $0/month Free Tier baseline ($5/month flat if upgrading to Workers Paid).

## 5. Pros and Cons of the Options

### Option 1: TypeScript Workers + D1 + Vectorize + Workflows
- **Good, because** it is 100% serverless, $0/month Free Tier, and natively supports Workflows and Vectorize without FFI workarounds.
- **Bad, because** it requires porting Graphiti's Cypher queries and extraction logic to TypeScript + SQLite.

### Option 2: Cloudflare Containers + FalkorDB + R2 Snapshots
- **Good, because** it keeps upstream Python Graphiti untouched.
- **Bad, because** it costs ~$7-$9/month (Workers Paid + 1-2 GiB RAM), has 5-12s cold starts, and risks losing unsynced writes on container crash.

### Option 3: Rust (`workers-rs`)
- **Good, because** Rust offers strong memory safety and fast compute.
- **Bad, because** `workers-rs` lacks native bindings for Vectorize and Cloudflare Workflows, and Graphiti is I/O-bound so Wasm-to-JS boundary overhead negates compute gains.

## 6. Verification & Rollback Plan

- **Verification:** Local Vitest suite (`@cloudflare/vitest-plugin` with `remoteBindings: false`) verifying D1 + injected `MockVectorize`/Workflows and CPU budget discipline.
- **Rollback / Migration:** `wrangler rollback` reverts Worker deployments in seconds; D1 exports allow migrating data back to external SQL/graph stores if ever needed.
