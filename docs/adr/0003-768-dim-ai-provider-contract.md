# ADR-0003: 768-Dim Cross-Provider AI & Embedding Adapter Contract

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #12
- **Affected Subsystems:** AI Adapters, Vectorize Index, Hybrid Search

---

## 1. Context and Problem Statement

`graphiti-cf` must support both 100% Cloudflare Workers AI ($0/month within 10,000 Neurons/day) and external AI providers (Gemini API and OpenAI API) for LLM extraction and embeddings. Cloudflare Vectorize requires a fixed vector dimension at index creation time; choosing mismatched dimensions across providers would force destructive index rebuilds when switching providers.

## 2. Decision Drivers

- **Driver 1 (Provider Portability):** Switch between Workers AI, Gemini, and OpenAI without recreating the Vectorize index.
- **Driver 2 (FinOps):** Default to Workers AI Free Tier (10,000 Neurons/day) while allowing per-tenant or per-deployment opt-in to Gemini or OpenAI.
- **Driver 3 (Security):** Prevent SSRF on outbound external AI requests and enforce strict structured JSON outputs.

## 3. Considered Options

1. **Option 1 (Chosen):** Standardize on a **768-dimension cosine Vectorize index** paired with a pluggable `AIProvider` interface supporting Workers AI (`@cf/baai/bge-base-en-v1.5`), Gemini (`gemini-embedding-001` with `outputDimensionality: 768`), and OpenAI (`text-embedding-3-small` with `dimensions: 768`).
2. **Option 2:** Standardize on 384 dimensions (doubles Vectorize Free Tier vector count to ~13k, but limits native Gemini embedding compatibility).
3. **Option 3:** Standardize on 1,536 dimensions (halves Free Tier capacity to ~3,255 vectors and excludes Workers AI BGE models).

## 4. Decision Outcome

**Chosen option:** **Option 1: 768-Dimension Cross-Provider Contract**, because all three target providers natively support 768-dim embeddings, giving full portability while fitting ~6,510 vectors in Vectorize's 5M stored-dimension Free Tier.

### Consequences

- **Positive:**
  - Seamless switching between Workers AI, Gemini, and OpenAI without re-creating Vectorize.
  - Minimum-spend Free Tier default: `@cf/meta/llama-3.1-8b-instruct-fp8-fast` (~25-35 Neurons/episode with single-pass extraction = ~280+ episodes/day inside 10,000 Neurons/day) + `@cf/baai/bge-base-en-v1.5` (768-dim, inputs truncated to <= 512 tokens, batched <= 100/call, SHA-256 text cache to skip re-embedding unchanged entities/facts).
  - Compact Vectorize IDs (`<sha256_16hex(tenant_id)>:<k>:<uuid_32hex>` = 51 bytes, guaranteed <= 64-byte Vectorize limit) with `tenant_id`/`group_id` <= 64 UTF-8 bytes.
  - SSRF allowlist enforces `redirect: "manual"`, rejects IPv4/IPv6 private/loopback/ULA/mapped ranges, and sends `GEMINI_API_KEY` strictly via `x-goog-api-key` header (never URL query param).
- **Negative / Trade-offs:**
  - Switching embedding models on an already-populated graph requires re-embedding existing vectors for optimal cosine alignment; automated bulk re-embedding is explicitly deferred to post-v1 (v1 supports re-import via `/v1/admin/import`).
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** External API keys stored only as encrypted Worker secrets (`wrangler secret put`).
  - **Monthly Cloud / AI Cost Impact:** $0/month on Workers AI Free Tier; pay-as-you-go if external Gemini/OpenAI providers are configured.

## 5. Pros and Cons of the Options

### Option 1: 768-Dim Standardized Index
- **Good, because** Workers AI, Gemini, and OpenAI all produce 768-dim vectors cleanly.
- **Bad, because** it holds ~6,510 vectors on Free Tier instead of ~13,000 at 384-dim.

### Option 2: 384-Dim Index
- **Good, because** it maximizes Free Tier vector count (~13,000 vectors).
- **Bad, because** cross-provider quality and compatibility with Gemini embeddings is weaker than 768-dim.

### Option 3: 1,536-Dim Index
- **Good, because** it matches OpenAI's default dimension.
- **Bad, because** it cuts Free Tier capacity in half and cannot use Workers AI BGE models.

## 6. Verification & Rollback Plan

- **Verification:** Mocked `AIProvider` contract tests validating 768-dim length enforcement, JSON schema parsing, and SSRF URL rejection.
- **Rollback / Migration:** Provider selection is controlled by environment variables / tenant config; switching back requires only a config update.
