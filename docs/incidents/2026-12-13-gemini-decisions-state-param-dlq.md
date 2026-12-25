# Incident Report: Gemini Decisions API Payload Mismatch & Silent DLQ Backlog (2026-12-13 19:30 CST)

- **Severity:** SEV-2
- **Category:** Data/API Mishap
- **Target Repo:** `rkl1975/flaregraph`
- **Source / Trigger:** Initial release commit `d65e640` (`createGeminiDecisionProvider` in `src/ai/decisions.ts`) combined with `DEFAULT_DECISION_PROVIDER="gemini"` (`gemini-decision-1`) in production

An invalid request body in `createGeminiDecisionProvider` caused 201 production `AddEpisodeWorkflow` runs across 10 groups to fail entity and edge resolution over 6.5 days, silently accumulating in `ingestion_dlq` while newly stored episodes returned zero extracted entities or facts in search.

## What Happened

Starting at `2026-12-07 11:37:14 UTC` (`05:37:14 CST`), production `AddEpisodeWorkflow` runs invoking `createGeminiDecisionProvider` sent a Jev-shaped payload to `POST https://generativelanguage.googleapis.com/v1beta/decisions`:

````ts
// src/ai/decisions.ts (before PR #79)
const payload = await callDecisionsApi({
  model,
  state: { input: params.input }, // rejected: Unknown parameter 'state'
  questions: {
    q: {
      type: "choice",
      instructions: params.instructions,
      options: params.options, // schema requires 'criteria', not 'options'
    },
  },
});
````

The Gemini Decisions API v1beta schema (`CreateDecisionRequest` / `ChoiceQuestion`) requires top-level `input` (not `state: { input }`) and `criteria` (not `options`) on `choice` questions, so every decision call failed with `HTTP 400: {"error":{"message":"Unknown parameter 'state'.","code":"invalid_request"}}`. Existing unit tests in `tests/ai/decisions.unit.test.ts` (split from the original AI provider test file in M18) mocked `fetch` without asserting `body.input` or absence of `state`, and mirrored the wrong `options` key. Because `POST /mcp` (`add_memory`) returned `202 queued` and `/health` stayed `200 ok` with no alert on `dlq_pending`, the backlog grew silently for 6.5 days until manual querying inspection surfaced empty `entities` on recent episodes.

## Verified Impact (`flaregraph-db` remote D1 `ingestion_dlq`, `get_status`, `wrangler workflows instances describe`)

- **Outage window:** `2026-12-07 11:37:14 UTC` (`05:37:14 CST`) to `2026-12-14 01:34:14 UTC` (`2026-12-13 19:34:14 CST`), approximately 6 days 14 hours.
- **Failed workflow steps:** `201` rows failed with `AIProviderError: Gemini decisions failed (400): {"error":{"message":"Unknown parameter 'state'.","code":"invalid_request"}}` (`183` in `resolve-entities-batch-0`, `18` in `resolve-and-invalidate-edges-batch-0`), plus `1` unrelated `WorkflowInternalError` row (`202` total pending DLQ rows).
- **Affected groups (10 of 18):** `software-factory` (63), `personal` (22), `flaregraph` (22), `loadbench` (19), `tx-remote-job-radar` (16), `tokempic` (16), `shopify-gmc-feed` (15), `career-site` (14), `juiceflow` (11), `certwatch` (4).
- **Mitigation:** Merged PR #79 (`0faa5ad`) and deployed Worker Version `07e7e772-dd1b-4381-a783-a9e79a33fe76` at `2026-12-14 01:33:26 UTC` (`19:33:26 CST`). Live verification episode `ep_496019cd67e5e3eb9ce725bc54e11ac2` completed all steps in 5s (`01:33:50`-`01:33:55 UTC`).
- **Recovery:** Batch-replayed all remaining pending DLQ rows (`201/201` triggered cleanly across 41 waves of 5, `01:40:21`-`01:42:42 UTC`). `dlq_pending` dropped `202 -> 0`; indexed graph grew from `288 -> 950` entities (+662), `203 -> 1,044` edges (+841), and `3 -> 10` sagas.

## Required Fix & Rules Going Forward

1. **Match the official Gemini `/v1beta/decisions` OpenAPI schema (shipped in PR #79):** Always send top-level `input` and `ChoiceQuestion.criteria`:
   ````ts
   const payload = await callDecisionsApi({
     model,
     input: params.input,
     questions: {
       q: {
         type: "choice",
         instructions: params.instructions,
         criteria: params.options,
       },
     },
   });
   ````
2. **Verify provider wire contracts against upstream OpenAPI/docs, not sibling adapters:** Never copy request shapes between providers (Jev `state` vs Gemini `input`) without asserting the exact wire payload keys in unit tests (`tests/ai/decisions.unit.test.ts` now asserts `body.input`, `!("state" in body)`, `body.questions.q.criteria`, and `!("options" in body.questions.q)`).
3. **Alert on non-zero `dlq_pending` during smoke checks:** Add a warning or threshold check for `counts.dlq_pending > 0` in `scripts/smoke-test.sh` (or scheduled monitoring) so silent workflow failures surface on the next deploy instead of accumulating for days.

## Follow-Up Tickets

- `rkl1975/flaregraph#80` - Add DLQ backlog visibility to `smoke-test.sh` and live provider contract check (https://github.com/rkl1975/flaregraph/issues/80)

## Immunization Applied

- **Tests:** [tests/ai/decisions.unit.test.ts](../../tests/ai/decisions.unit.test.ts) (PR #79; moved/split in M18: strict assertions on `body.questions.q.criteria` and exact key sets)
- **FlareGraph Memory:** `flaregraph` (`Incident Guardrail: Gemini Decisions API Schema & DLQ Monitoring (2026-12-13)`, episode `c4a7e6b8-d959-440b-84d3-931fc7934fa9`)
