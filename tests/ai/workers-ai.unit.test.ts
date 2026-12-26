import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createSchemaDecisionProvider,
  type SchemaDecisionParams,
  YES_NO_SCHEMA,
} from "../../src/ai/decisions/shared";
import { createWorkersAiDecisionProvider } from "../../src/ai/decisions/workers-ai";
import { createWorkersAiEmbeddingProvider } from "../../src/ai/embeddings";
import { AIProviderError } from "../../src/ai/errors";
import { createWorkersAiExtractionProvider } from "../../src/ai/extraction/workers-ai";
import { requireWorkersAiBinding, runWorkersAi } from "../../src/ai/workers-ai";
import { makeMockAiBinding, makeTestEnv } from "./_fixtures";

describe("src/ai/workers-ai helpers", () => {
  it("requireWorkersAiBinding returns AI binding or throws provider_misconfigured", () => {
    const missing = makeTestEnv({ AI: undefined });
    expect(() => requireWorkersAiBinding(missing)).toThrowError(AIProviderError);
    try {
      requireWorkersAiBinding(missing);
    } catch (err) {
      expect(err).toMatchObject({
        code: "provider_misconfigured",
        provider: "workers-ai",
        message: "Workers AI binding (AI) is not configured",
      });
    }

    const nonFn = makeTestEnv({ AI: { run: "not-a-function" } as unknown as Ai });
    expect(() => requireWorkersAiBinding(nonFn)).toThrowError(AIProviderError);

    const binding = makeMockAiBinding(() => ({ ok: true }));
    expect(requireWorkersAiBinding(makeTestEnv({ AI: binding }))).toBe(binding);
  });

  it("runWorkersAi delegates to AI.run and checks binding first", async () => {
    await expect(
      runWorkersAi(makeTestEnv({ AI: undefined }), "@cf/model", { text: ["hi"] }, "embedding"),
    ).rejects.toMatchObject({
      code: "provider_misconfigured",
      provider: "workers-ai",
      message: "Workers AI binding (AI) is not configured",
    });

    const binding = makeMockAiBinding((model, input) => ({ model, input }));
    await expect(
      runWorkersAi(makeTestEnv({ AI: binding }), "@cf/model", { text: ["hi"] }, "embedding"),
    ).resolves.toEqual({ model: "@cf/model", input: { text: ["hi"] } });
  });

  it("runWorkersAi rethrows AIProviderError as-is without wrapping", async () => {
    const original = new AIProviderError("malformed_structured_output", "workers-ai", "bad json");
    const binding = makeMockAiBinding(() => {
      throw original;
    });

    await expect(
      runWorkersAi(makeTestEnv({ AI: binding }), "@cf/model", {}, "extraction"),
    ).rejects.toBe(original);
  });

  it("runWorkersAi wraps Error and non-Error failures with operation label and cause", async () => {
    const boom = new Error("upstream timeout");
    const errorBinding = makeMockAiBinding(() => {
      throw boom;
    });
    const caughtError = await runWorkersAi(
      makeTestEnv({ AI: errorBinding }),
      "@cf/model",
      {},
      "text generation",
    ).catch((err: unknown) => err);

    expect(caughtError).toBeInstanceOf(AIProviderError);
    expect(caughtError).toMatchObject({
      code: "provider_request_failed",
      provider: "workers-ai",
      message: "Workers AI text generation failed: upstream timeout",
    });
    expect((caughtError as AIProviderError).cause).toBe(boom);

    const stringBinding = makeMockAiBinding(() => {
      throw "raw failure";
    });
    const caughtString = await runWorkersAi(
      makeTestEnv({ AI: stringBinding }),
      "@cf/model",
      {},
      "decision",
    ).catch((err: unknown) => err);

    expect(caughtString).toBeInstanceOf(AIProviderError);
    expect(caughtString).toMatchObject({
      code: "provider_request_failed",
      provider: "workers-ai",
      message: "Workers AI decision failed: raw failure",
    });
    expect((caughtString as AIProviderError).cause).toBe("raw failure");
  });

  it("wires binding check and operation labels across Workers AI adapters", async () => {
    const missingEnv = makeTestEnv({ AI: undefined });
    const embeddingMissing = createWorkersAiEmbeddingProvider(missingEnv);
    await expect(embeddingMissing.embed([])).rejects.toMatchObject({
      code: "provider_misconfigured",
      provider: "workers-ai",
    });

    const okBinding = makeMockAiBinding(() => ({ data: [] }));
    const embeddingOk = createWorkersAiEmbeddingProvider(makeTestEnv({ AI: okBinding }));
    await expect(embeddingOk.embed([])).resolves.toEqual([]);
    expect(okBinding.run).not.toHaveBeenCalled();

    const failingBinding = makeMockAiBinding(() => {
      throw new Error("boom");
    });
    const failingEnv = makeTestEnv({ AI: failingBinding });

    await expect(createWorkersAiEmbeddingProvider(failingEnv).embed(["hi"])).rejects.toMatchObject({
      code: "provider_request_failed",
      message: "Workers AI embedding failed: boom",
    });
    await expect(
      createWorkersAiExtractionProvider(failingEnv).extractStructured({
        system: "sys",
        prompt: "p",
        schema: z.object({ ok: z.boolean() }),
        schemaName: "test",
      }),
    ).rejects.toMatchObject({
      code: "provider_request_failed",
      message: "Workers AI extraction failed: boom",
    });
    await expect(
      createWorkersAiExtractionProvider(failingEnv).generateText({
        system: "sys",
        prompt: "p",
      }),
    ).rejects.toMatchObject({
      code: "provider_request_failed",
      message: "Workers AI text generation failed: boom",
    });
    await expect(
      createWorkersAiDecisionProvider(failingEnv).decideYesNo({
        input: "a",
        instructions: "b",
      }),
    ).rejects.toMatchObject({
      code: "provider_request_failed",
      message: "Workers AI decision failed: boom",
    });
  });
});

describe("createSchemaDecisionProvider", () => {
  it("delegates decideYesNo and decideChoice with exact schemaName and validates results", async () => {
    const calls: Array<SchemaDecisionParams<unknown>> = [];
    async function runSchema<T>(params: SchemaDecisionParams<T>): Promise<T> {
      calls.push(params as SchemaDecisionParams<unknown>);
      if (params.schemaName === "yes_no_decision") {
        expect(params.schema).toBe(YES_NO_SCHEMA);
        return { yesProbability: 0.72 } as T;
      }
      expect(params.schemaName).toBe("choice_decision");
      return {
        choice: "merge",
        probabilities: { merge: 0.8, split: 0.2 },
      } as T;
    }

    const provider = createSchemaDecisionProvider("test-provider", "test-model", runSchema);
    expect(provider.providerName).toBe("test-provider");
    expect(provider.model).toBe("test-model");

    const yesNo = await provider.decideYesNo({
      input: "entity pair",
      instructions: "Are these equal?",
      trueCriteria: "Same entity",
      falseCriteria: "Different entities",
    });
    expect(yesNo).toEqual({ answer: true, yesProbability: 0.72, confidence: 0.72 });
    const yesNoCall = calls[0];
    expect(yesNoCall?.schemaName).toBe("yes_no_decision");
    expect(JSON.parse(yesNoCall?.user ?? "{}")).toEqual({
      instructions: "Are these equal?",
      input: "entity pair",
      trueCriteria: "Same entity",
      falseCriteria: "Different entities",
    });

    const choice = await provider.decideChoice({
      input: "entity pair",
      instructions: "Select action",
      options: { merge: "Merge", split: "Split" },
    });
    expect(choice).toEqual({
      choice: "merge",
      confidence: 0.8,
      probabilities: { merge: 0.8, split: 0.2 },
    });
    const choiceCall = calls[1];
    expect(choiceCall?.schemaName).toBe("choice_decision");
    expect(JSON.parse(choiceCall?.user ?? "{}")).toEqual({
      instructions: "Select action",
      input: "entity pair",
      options: { merge: "Merge", split: "Split" },
    });
  });

  it("rejects empty options before invoking runSchema and rejects invalid outputs", async () => {
    const spy = vi.fn();
    async function runSchema<T>(): Promise<T> {
      spy();
      return { yesProbability: 1.5 } as T;
    }
    const provider = createSchemaDecisionProvider("test-provider", "test-model", runSchema);

    await expect(
      provider.decideChoice({
        input: "x",
        instructions: "Pick one",
        options: {} as Record<string, string>,
      }),
    ).rejects.toMatchObject({
      code: "invalid_decision_output",
      provider: "test-provider",
    });
    expect(spy).not.toHaveBeenCalled();

    await expect(
      provider.decideYesNo({
        input: "x",
        instructions: "Yes or no?",
      }),
    ).rejects.toMatchObject({
      code: "invalid_decision_output",
      provider: "test-provider",
    });
  });
});
