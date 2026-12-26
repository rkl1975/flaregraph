# Code Health Audit: Unused Code, Protective Code, Shared Helpers, Copy-Paste (2026-12-26)

- **Baseline:** `main` @ `7d8a6ae`
- **Scope:** `src/`, `scripts/`, `tests/`, `.github/workflows/deploy.yml`
- **Type:** Read-only. No code was changed.
- **Estimates:** Every "lines saved" figure is an estimate, not a measurement.

## 1. Summary

The codebase is in good shape. There are no unused files, no unused npm dependencies, and no unused locals or parameters in TypeScript. Real dead code is small. The main cost is repeated code in the AI providers and the graph write path.

| Area | Result |
| --- | --- |
| Unused code | 26 dead types, 1 dead Python function, and a few dead branches and fields |
| Protective code | 1 block to retire after a data check, 1 dead compatibility branch, 1 undocumented alias layer. The rest should stay |
| Shared helpers | 9 worthwhile helpers. No new npm dependency needed |
| Copy-paste | `src/` 3.31%, `scripts/` 3.53%, `tests/` 2.56% duplicated lines |

### Do these first

1. **Delete the confirmed dead code** (section 2.1). Low risk.
2. **Add one HTTP helper for AI providers** (S1). It replaces six copies of security-relevant error handling.
3. **Add shared graph write helpers** (S2, S3). They replace five copies of conflict handling and eleven copies of hash-stamp SQL.
4. **Unify the episode conflict check** (S4). The copies already return different errors for the same problem.
5. **Check for legacy vector IDs, then remove that cleanup code** (P1).

### Constraint: the tenant linter limits SQL helpers

`scripts/lint-invariants.py` must be able to read tenant scoping in the SQL text. Variants were tested on a throwaway copy, using `listCommunitiesService`:

| Variant | Linter |
| --- | --- |
| Helper returns all `conditions` and `bindings` | **Rejected** |
| Literal `tenant_id = ?`, helper appends the group filter | **Rejected** |
| Literal `WHERE tenant_id = ?`, helper returns the SQL suffix | **Rejected** |
| `placeholders` comes from a helper call | Accepted |
| Literal `group_id IN (SELECT value FROM json_each(?))` | Accepted |
| Fully literal statement inside a `src/db/` helper | Accepted |

Do not add a `buildTenantGroupScope()` helper, and do not weaken the linter or grow its allowlist to allow one.

## 2. Unused code

### 2.1 Confirmed dead: delete

| ID | Location | Evidence |
| --- | --- | --- |
| U1 | 26 inferred Zod types in `src/schemas/` (listed below) | No reference in `src/`, `tests/` or `scripts/` |
| U2 | `extract_binding_names`, `scripts/invariants/wrangler_common.py:45` | Only reference is an unused import at `scripts/invariants/wrangler_local.py:18` |
| U3 | `raw_insert_sql` parameter, `scripts/invariants/sql_tenant/analyzer.py:157` | Never read. One caller, at line 402 |
| U4 | String branch in `getEdgeService` (`src/services/edges.ts:77`) and `getEpisodeEntitiesService` (`src/services/episodes.ts:341`) | REST and MCP both pass objects. No direct test caller |
| U5 | `secret` option on `ConfirmTokenGateOptions`, `src/services/runtime.ts:132` | No caller passes it |
| U6 | `existing` field on `ResolvedEntityDraft`, `src/graph/triplet-validation.ts:55,233` | Written, never read |
| U7 | `secret` field on `GeneratedApiKey`, `src/auth/keys.ts:15` | No reader found. It also exposes a secret for no reason; `rawKey` is what callers use |
| U8 | Always-true checks: `src/vector/client.ts:157,163` and `camelKey !== snakeKey` at `src/services/runtime.ts:192` | Current IDs always start with `h`, so they never equal a legacy ID. Every alias pair differs |

U1 types:

- `admin.ts`: `CreateTenantSchemaInput`, `CreateKeySchemaInput`, `ListDlqInput`, `ReplayDlqInput`, `ImportEpisodeRecord`, `ImportEntityRecord`, `ImportEpisodeEntityRecord`, `ImportEdgeRecord`
- `core.ts`: `AddMemoryInput`, `AddMemoryBatchInput`, `SearchFactsInput`, `SearchNodesInput`, `TripletEntitySchemaInput`, `TripletEdgeSchemaInput`, `AddTripletSchemaInput`, `GetEpisodesInput`, `GetEpisodeEntitiesInput`, `GetEdgeInput`, `RegisterGroupInput`, `ListGroupsInput`
- `synthesis.ts`: `ReembedGraphInput`, `BuildCommunitiesInput`, `ListCommunitiesInput`, `SummarizeSagaSchemaInput`, `GetStatusInput`
- `primitives.ts`: `EpisodeSource`

Only the types are dead. The schemas they derive from are in use.

### 2.2 Used only by tests

| Location | Recommendation |
| --- | --- |
| `DEFAULT_VECTOR_CAPACITY_WARNING_THRESHOLD`, `src/config/env.ts:7` | Remove, and assert the computed value in the test |
| `EpisodeEntityRecord` and `ConfirmTokenRecord`, `src/db/types.ts:73,120` | Keep if `db/types.ts` should mirror every table, otherwise move to test helpers |
| `toVectorId`, `src/vector/client.ts:173` | Keep. Tests need the real ID format, and a copy could drift |

### 2.3 Needless `export`

About 150 symbols are exported but used only inside their own file, such as `EDGE_VECTOR_TOP_K` and `MAX_MMR_TOKENS_PER_ITEM`. They are **not dead**. Drop `export` when touching those files. A separate sweep is low value, and types that appear in exported function signatures can reasonably stay exported.

## 3. Protective, rollback and compatibility code

### 3.1 Remove or decide

**P1. Legacy vector ID cleanup: remove after a data check.**

- **Where:** `src/vector/client.ts:81-82, 139-171, 183-234, 261-312, 453-482`, roughly 100 lines.
- **What:** Deletes old hashed and compact vector IDs whenever a record with a non-canonical UUID is written or deleted. Canonical UUIDs skip it.
- **Cost:** Extra `getByIds` lookups on those writes.
- **Why it exists:** Added in `45e2049` (#118). It protects stored data, so it is valid today.
- **Exit condition:** Confirm that no legacy IDs remain in staging and production, or clean them up once. Then delete the code and update `docs/architecture-and-design.md:92`.
- **Risk if removed early:** Stale vectors stay in the index.

**P2. String community IDs in the summarize step: delete.**

- **Where:** `src/workflows/build-communities-steps.ts:358-401`, roughly 30 lines.
- **What:** Accepts either a community ID string or a `PlannedCommunity`.
- **Why it is dead:** The pipeline only passes `PlannedCommunity`. Only tests pass strings.
- **It does not protect old in-flight workflows:** Their saved result has no `clusters` field, which the pipeline now requires at `build-communities-pipeline.ts:61`.
- **Work needed:** Move four test calls in `tests/workflows/build-communities.test.ts` to the object form.

**P3. camelCase input aliases: needs an owner decision.**

- **Where:** `normalizeCamelAliases`, `src/services/runtime.ts:178`, used by six destructive operations.
- **Problem:** The aliases (`tenantId`, `dryRun`, `confirmToken`, `groupId`, `groupIds`) are tested but not documented, and other operations do not support them.
- **Options:** Remove them as a breaking API change, or document them and share one alias map. Removal is the cleaner result if no client relies on them.

**P4. Vectorize response fallbacks: verify, then simplify.**

- **Where:** `src/vector/client.ts:291-298, 428-435, 485-505`.
- **What:** Handles both older (`ids`, `count`, `vectorsCount`) and newer (`mutationId`, `vectorCount`) response shapes.
- **Cause:** `worker-configuration.d.ts` types the binding as `VectorizeIndex`, whose details use `vectorsCount`.
- **Next step:** Record the live response shape in staging, then keep one shape in the client and the mock. Not verified in this audit.

### 3.2 Keep

| Code | Reason |
| --- | --- |
| Automatic Worker rollback, `.github/workflows/deploy.yml:362-374` | Real production safety. It does not undo D1 migrations, so migrations must stay compatible with the previous Worker version |
| `releaseDlqEntryClaim`, `src/services/dlq.ts:289-301` | Releases a claim when a replay fails |
| `gcf_` and `gcfct_` secret rules, `src/lib/secret-patterns.ts:77-96` | Documented redaction of old key formats. Cheap, and removal could leak a secret |
| `group_id = CASE ... ELSE NULL` upsert guards | Blocks concurrent cross-group writes |
| Blank `text_sha256` until vectors are written | Makes failed embeddings retry |
| Fresh workflow when an old one errored, `src/workflows/ingest-queue.ts:158-178` | Recovers from failed ingestion |
| Direct dispatch when the queue is off, `src/services/episodes.ts` | Also handles oversized messages |
| `episode_body` or `content` input | Documented public API |
| `timingSafeEqualBytes` JavaScript fallback, `src/lib/crypto.ts:88-101` | Needed by Node unit tests |

### 3.3 Feature flags

| Flag | Staging and production | Recommendation |
| --- | --- | --- |
| `FEATURE_INGEST_QUEUE` | on | Keep as a kill switch, or retire once the queue is trusted. The direct path must stay either way |
| `FEATURE_SEARCH_RERANK` | off | Set a decision date: launch or delete |
| `FEATURE_SCHEDULED_COMMUNITIES` | off | Same |
| `FEATURE_BULK_REEMBED` | off | Keep. It guards a costly admin action |
| `ENABLE_NOISE_TRIAGE` | off | Set a decision date: launch or delete |

## 4. Shared helpers to add

| ID | Helper | Replaces | Est. lines saved |
| --- | --- | --- | --- |
| S1 | `postProviderJson()` in `src/ai/http.ts` | 6 copies of fetch, redact error, size-limit and parse | 150-200 |
| S2 | `mapGroupConflict(err, message)` in `src/graph/` or `src/db/` | 5 copies of the `NOT NULL ... group_id` catch block | 30-40 |
| S3 | `entityHashStamp()` and `edgeHashStamp()` in `src/db/` | 10 of 11 `SET text_sha256 = ?` statements | 40-50 |
| S4 | `assertNoEpisodeConflict()`, shared | 4 more copies of the episode conflict check | 40-50 |
| S5 | `runWorkersAi()` in `src/ai/` | 4 copies of binding check, run and error wrap | 50-60 |
| S6 | `createSchemaDecisionProvider()` in `src/ai/decisions/shared.ts` | 2 copies of `decideYesNo` and `decideChoice` | 25-30 |
| S7 | `errorMessage(err)` in `src/lib/` | 19 copies of `err instanceof Error ? err.message : String(err)` | Clarity only |
| S8 | `entityEmbedText()` and `edgeEmbedText()` in `src/graph/text.ts` | About 13 hand-built `name\nsummary` or `name\nfact` strings | Prevents drift |
| S9 | `sqlPlaceholders(n)` in `src/db/batch.ts` | Up to 20 `map(() => "?").join(", ")` calls | Clarity only |

**S1.** Copies: `src/ai/embeddings.ts` (Gemini and OpenAI), `src/ai/decisions/gemini.ts`, `src/ai/decisions/openai.ts`, `src/ai/extraction/gemini.ts`, `src/ai/extraction/openai.ts`. Differences the helper must preserve:

- The invalid JSON code: `provider_request_failed`, `invalid_decision_output` or `malformed_structured_output`.
- The size limit: 2 MB for decisions, 4 MB for the others.
- The provider label, and which secrets are redacted.

It should also own `MAX_AI_ERROR_BODY_BYTES`, now declared in five files.

**S2.** Copies: `src/graph/triplets.ts:335-344`, `src/graph/edge-invalidation.ts:360-369`, `src/graph/entity-resolution.ts:376-385`, `src/graph/fallback-entities.ts:175-184`, `src/services/import.ts:340-349`. The import copy also matches `episodes`; use that wider pattern everywhere.

**S3.** Copies are in `triplets.ts`, `edge-invalidation.ts`, `entity-resolution.ts`, `fallback-entities.ts`, `import.ts` and `reembed-graph-pipeline.ts`. The one community stamp can stay inline. Keep the SQL literal; the linter accepts that.

**S4. The copies have drifted.** For an episode that already exists in another group:

| Location | Result |
| --- | --- |
| `src/services/episodes.ts:40`, `src/services/dlq.ts:244`, `src/workflows/ingest-queue.ts:141` | `409 episode_group_conflict` |
| `src/workflows/add-episode-steps.ts:92` and `:169` | `403 group_forbidden` |

Pick `409`, which is the documented code. Service code must still call `assertGroupAllowed` first, because the message names the other group. Put the helper below both the service and workflow layers.

**S8.** The text that is embedded must match the text that is hashed. Today `computeEntityTextSha256` and `computeEdgeTextSha256` build it separately from most callers.

### Existing helpers to use more

- **`json_each` group filter:** `src/search/` already uses it. Use it in `groups.ts`, `episodes.ts`, `synthesis.ts`, `clear.ts`, `status.ts` and `src/db/dlq.ts` instead of building placeholders. It needs one bound value instead of one per group.
- **`D1_MAX_IN_PARAMS` (90):** `edge-store.ts` and `entity-store.ts` each define their own 50, and `import-statements.ts` defines 40. Share the constant or note why they differ.
- **`resolveServiceTenantId`:** Only forwards to `resolveTargetTenantId`. Call the original and delete the wrapper.
- **Limits:** `MAX_ENTITY_LABELS`, `MAX_ENTITY_LABEL_CHARS`, `MAX_ATTRIBUTES_KEYS` and `MAX_ATTRIBUTE_STRING_CHARS` are defined in both `src/graph/text.ts:25-28` and `src/graph/extraction-schema.ts:3-6`. `src/schemas/primitives.ts` and `src/schemas/core.ts` repeat some of the same values. The 2100 year cap also exists twice.

### External libraries

| Candidate | Verdict |
| --- | --- |
| `jose` for `src/auth/cloudflare-access.ts` | **Optional.** Version 6.3.0 is already installed through the MCP SDK, but would need to become a direct dependency. It covers JWT checks, key caching, refresh cooldown and refusing redirects. The current code also caps the key response at 128 KB, which would need a custom fetch. Working, tested security code is not worth replacing just to save lines |
| Library for `src/ai/ssrf.ts` | **No.** The host allowlist is specific to this project |
| General utility library | **No.** `src/lib/` covers the need |

## 5. Copy-paste code

Section 4 covers the largest clones. The rest are below.

### 5.1 `src/`

| Location | Fix | Priority |
| --- | --- | --- |
| `src/graph/triplets.ts:227-243` and `:365-381` | Build the edge candidate once and add `assertEdgeMatches()` | Medium |
| `src/workflows/ingest-queue.ts`, both batch handlers | Local `ackRejected()` and `scheduleRetry()` helpers | Medium |
| `src/routes/_shared.ts:101-117` and `:119-140` | Shared `parseJsonObject(text)` | Medium |
| `src/db/import-statements.ts:70-94` and `:96-120` | Merge only if the SQL text, and so its allowlist hash, is unchanged | Low |
| `src/search/rerank.ts:153-192` | One pass that collects scored and unscored items | Low |
| `src/observability/redact.ts:357-365/373-381` and `:432-441/444-453` | Extract `redactQuotedValue()` and `redactEntries()` | Low |
| `src/schemas/core.ts` search schemas; `src/schemas/synthesis.ts` clear, reembed and community schemas | Share base fields. `only_active` defaults to `true` for facts and has no default for nodes; preserve that | Low |
| `src/workflows/build-communities.ts` and `reembed-graph.ts` binding checks | Shared `requireDataBindings(env)` | Low |
| `src/services/admin.ts:143-156` and `dlq.ts:200-213` | Leave. Similar shape, different records and access rules | None |
| Entity and edge batches in `src/workflows/add-episode-pipeline.ts:195-283` | Leave, or extract only the result merge. Step names must not change | None |
| Kind blocks in `src/workflows/reembed-graph-pipeline.ts` | Leave. ADR-0010 chose literal SQL per kind on purpose | None |

### 5.2 `scripts/`

| Location | Fix | Priority |
| --- | --- | --- |
| `scripts/update-deps.mjs:147-163` and `:228-247` | One `runVerification()`. The same eight commands are listed twice and could drift | Medium |
| `scripts/smoke-test.sh:105-115` and `:124-134` | One `set_positional()` function | Low |
| `dlq_pending` parsing in `heartbeat.sh:259-264` and `smoke-test.sh:235-240` | Move to `scripts/lib/http-probe-common.sh` | Low |
| JSON file loading repeated in `heartbeat.sh` and `http-probe-common.sh` | Shared `json_field()` probe helper | Low |
| `scripts/invariants/sql_tenant/ts_extract.py:68-91/704-727` and `100-113/166-179` | Shared template-literal skipper and `_extract_balanced(open, close)` | Low |
| Quote-aware scanning in `scripts/invariants/sql_tenant/lexer.py`; bracket matching in `analyzer.py` and `gh_deploy_guards.py` | Refactor only with the full invariant tests. This is a security gate, and the two bracket matchers treat double quotes differently | Low |

### 5.3 `tests/`

| Location | Fix | Priority |
| --- | --- | --- |
| `tests/graph/edge-invalidation.test.ts` | Largest hotspot. Add a `seedAliceAcme()` style fixture | Medium |
| The same setup in `edge-invalidation`, `entity-resolution`, `add-episode-edges` and `add-episode-entities` tests | `setupGraphSuite()` in `tests/workflows/fixtures.ts` | Medium |
| The same setup in five `tests/e2e/` suites | `setupE2eSuite()` in `tests/e2e/_parity-helpers.ts` | Medium |
| Fake JWT building in `tests/auth/cloudflare-access.unit.test.ts` | `makeFakeJwt(header, payload)` | Low |
| Workflow step mocks in `reembed-graph`, `build-communities` and `add-episode-entities` tests | Move to `tests/helpers/workflows.ts` | Low |

Some repetition in security tests is useful, because each case reads on its own.

## 6. Suggested pull requests

Each has one goal and can ship alone.

1. Delete dead code: U1 to U8.
2. Remove the string community branch: P2.
3. Add the AI HTTP helper: S1.
4. Add the Workers AI and decision helpers: S5, S6.
5. Add the graph conflict, hash-stamp and embed-text helpers: S2, S3, S8.
6. Unify episode conflicts: S4. This changes an error returned inside the workflow, so test it separately.
7. Use the `json_each` group filter and shared limits.
8. Share test setup.
9. Deduplicate scripts.
10. After the data check, remove legacy vector cleanup: P1.

**To stop this coming back:** add `knip` and `jscpd` to CI with a baseline. Both would be new dev dependencies and need approval.

## 7. Method and limits

- **Tools:** `tsc` with unused checks, `knip`, `vulture`, `jscpd` (45-token minimum for `src/` and `scripts/`, 60 for `tests/`), and text searches for each reported symbol.
- **Manual review:** The clones and removal candidates named above were checked in source. Some low-priority clones were judged from the clone report and partial reads.
- **Not checked:** Live staging or production data, live Vectorize responses, and real client use of camelCase aliases.
- **False positives dismissed:** Worker entry-point exports, HTTP handler methods in Python tests, and constants used only in their own file.
- **Not run:** The full test suite, because no code changed.
