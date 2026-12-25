import { describe, expect, it } from "vitest";
import {
  createMockDecisionProvider,
  createMockEmbeddingProvider,
  createMockExtractionProvider,
  createRecordingStep,
  createStubAddEpisodeWorkflow,
  createStubBuildCommunitiesWorkflow,
  createStubReembedGraphWorkflow,
  createStubWorkflowBindings,
  createTestAIProviders,
  DEFAULT_TEST_NOW_ISO,
  MockVectorize,
  makeApiKeyAuth,
  makeBasisVector,
  makeBootstrapAuth,
  makeDeterministicVector,
  makeWeightedVector,
  VECTOR_DIMENSIONS,
} from "./pure";

describe("tests/helpers/pure: pure Node test fixtures", () => {
  it("provides deterministic 768-dim unit vectors, mock AI providers, and workflow stubs", async () => {
    const basis = makeBasisVector(3);
    expect(basis).toHaveLength(VECTOR_DIMENSIONS);
    expect(basis[3]).toBeCloseTo(1, 6);

    const weighted = makeWeightedVector({ 0: 3, 1: 4 });
    expect(weighted).toHaveLength(VECTOR_DIMENSIONS);
    expect(weighted[0]).toBeCloseTo(0.6, 6);
    expect(weighted[1]).toBeCloseTo(0.8, 6);

    const detA = makeDeterministicVector("flaregraph");
    const detB = makeDeterministicVector("flaregraph");
    const detNum = makeDeterministicVector(42);
    expect(detA).toEqual(detB);
    expect(detA).toHaveLength(VECTOR_DIMENSIONS);
    expect(detNum[42]).toBeCloseTo(1, 6);

    const embedder = createMockEmbeddingProvider();
    const extractor = createMockExtractionProvider();
    const decider = createMockDecisionProvider({
      defaultYesNo: { answer: true, confidence: 0.9, yesProbability: 0.9 },
    });
    const ai = createTestAIProviders({
      embedding: embedder,
      extraction: extractor,
      decision: decider,
    });

    const vectors = await ai.embedding.embed(["hello"]);
    expect(vectors[0]).toHaveLength(VECTOR_DIMENSIONS);
    expect(embedder.calls).toEqual([["hello"]]);

    // Prototype property names must not collide with Object.prototype in vector lookup maps
    const mappedEmbedder = createMockEmbeddingProvider({
      vectors: { hello: makeBasisVector(5) },
    });
    const protoVectors = await mappedEmbedder.embed(["hello", "constructor", "toString"]);
    expect(protoVectors[0]?.[5]).toBeCloseTo(1, 6);
    expect(protoVectors[1]).toHaveLength(VECTOR_DIMENSIONS);
    expect(protoVectors[2]).toHaveLength(VECTOR_DIMENSIONS);

    const decision = await ai.decision.decideYesNo({
      input: "test",
      instructions: "test",
    });
    expect(decision.answer).toBe(true);
    expect(decider.yesNoCalls).toHaveLength(1);

    const { step, stepNames } = createRecordingStep();
    const stepOut = await step.do("step-a", async () => ({ ok: true }));
    expect(stepOut).toEqual({ ok: true });
    expect(stepNames).toEqual(["step-a"]);

    const epWf = createStubAddEpisodeWorkflow();
    const commWf = createStubBuildCommunitiesWorkflow();
    const reembedWf = createStubReembedGraphWorkflow();
    await epWf.workflow.create({
      params: {
        tenantId: "t1",
        groupId: "g1",
        episodeUuid: "e1",
        name: "n",
        source: "text",
        content: "c",
        referenceTime: DEFAULT_TEST_NOW_ISO,
      },
    });
    await commWf.workflow.create({ params: { tenantId: "t1", groupId: "g1" } });
    await reembedWf.workflow.create({ params: { tenantId: "t1", groupId: "g1" } });
    expect(epWf.calls).toHaveLength(1);
    expect(commWf.calls).toHaveLength(1);
    expect(reembedWf.calls).toHaveLength(1);

    const bundle = createStubWorkflowBindings();
    await bundle.envBindings.BUILD_COMMUNITIES_WORKFLOW.create({
      params: { tenantId: "t1", groupId: "g1" },
    });
    expect(bundle.buildCommunities.calls).toHaveLength(1);
    bundle.resetAll();
    expect(bundle.buildCommunities.calls).toHaveLength(0);

    expect(new MockVectorize()).toBeInstanceOf(MockVectorize);
  });

  it("constructs synthetic api_key and bootstrap auth contexts", () => {
    const auth = makeApiKeyAuth({ tenantId: "t-app", scopes: ["read", "write"] });
    expect(auth.kind).toBe("api_key");
    expect(makeBootstrapAuth().kind).toBe("bootstrap");
  });
});
