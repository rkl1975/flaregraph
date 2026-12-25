import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAIProviders } from "../../src/ai/provider";
import { makeMockAiBinding, makeTestEnv } from "./_fixtures";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/ai/decisions: DecisionProvider adapters (jev, workers-ai, gemini, openai)", () => {
  it("supports jev via TypeSafeClient (compression: false, SSRF-guarded fetch, noul & choice)", async () => {
    const env = makeTestEnv();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.typesafe.ai/v1/systemone");
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${env.TYPESAFE_API_KEY}`);
      expect(headers.get("content-encoding")).toBeNull();

      const body = JSON.parse(String(init?.body)) as {
        model: string;
        questions: { q: { type: string } };
      };
      expect(body.model).toBe("jev-latest");

      if (body.questions.q.type === "noul") {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: { q: { type: "noul", noul: 0.88 } },
            usage: { input_tokens: 10, output_tokens: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            q: {
              type: "choice",
              choice: "merge",
              confidence: 0.91,
              probabilities: { merge: 0.91, create_new: 0.09 },
            },
          },
          usage: { input_tokens: 10, output_tokens: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const bundle = resolveAIProviders(env, {
      decisionProvider: "jev",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "Alice Smith / Alice S.",
      instructions: "Do these refer to the same person?",
      trueCriteria: "Same entity",
      falseCriteria: "Different entities",
    });
    expect(yesNo).toEqual({
      answer: true,
      yesProbability: 0.88,
      confidence: 0.88,
    });

    const choiceRes = await bundle.decision.decideChoice({
      input: "Alice Smith / Alice S.",
      instructions: "Pick resolution action",
      options: {
        merge: "Merge into existing entity",
        create_new: "Create separate entity",
      },
    });
    expect(choiceRes).toEqual({
      choice: "merge",
      confidence: 0.91,
      probabilities: { merge: 0.91, create_new: 0.09 },
    });

    // Redirect on jev endpoint must propagate ssrf_redirect_blocked
    const redirectFetch = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.test" } }),
    );
    const redirectBundle = resolveAIProviders(env, {
      decisionProvider: "jev",
      fetchImpl: redirectFetch,
    });
    await expect(
      redirectBundle.decision.decideYesNo({
        input: "x",
        instructions: "y",
      }),
    ).rejects.toMatchObject({
      code: "ssrf_redirect_blocked",
      provider: "jev",
    });
  });

  it("supports workers-ai decideYesNo and decideChoice", async () => {
    const aiBinding = makeMockAiBinding((_model, input) => {
      const userStr = String(
        (input.messages as Array<{ role: string; content: string }>)[1]?.content ?? "",
      );
      if (userStr.includes('"options"')) {
        return {
          response: JSON.stringify({
            choice: "keep",
            probabilities: { keep: 0.77, invalidate: 0.23 },
          }),
        };
      }
      return {
        response: JSON.stringify({ yesProbability: 0.2 }),
      };
    });

    const bundle = resolveAIProviders(makeTestEnv({ AI: aiBinding }), {
      decisionProvider: "workers-ai",
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "Fact A vs Fact B",
      instructions: "Does Fact A contradict Fact B?",
    });
    expect(yesNo.answer).toBe(false);
    expect(yesNo.yesProbability).toBe(0.2);
    expect(yesNo.confidence).toBeCloseTo(0.8, 6);

    const choiceRes = await bundle.decision.decideChoice({
      input: "Fact A vs Fact B",
      instructions: "Choose action",
      options: { keep: "Keep both", invalidate: "Invalidate old" },
    });
    expect(choiceRes).toEqual({
      choice: "keep",
      confidence: 0.77,
      probabilities: { keep: 0.77, invalidate: 0.23 },
    });
  });

  it("wraps Jev SDK errors uniformly with status and secret redaction", async () => {
    const env = makeTestEnv({ TYPESAFE_API_KEY: "jev-test-secret-value-999" });
    const failingFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { message: `bad key ${env.TYPESAFE_API_KEY}` },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    });
    const bundle = resolveAIProviders(env, {
      decisionProvider: "jev",
      fetchImpl: failingFetch,
    });

    for (const [fn, expectedPrefix] of [
      [() => bundle.decision.decideYesNo({ input: "a", instructions: "b" }), "Jev decision failed"],
      [
        () =>
          bundle.decision.decideChoice({
            input: "a",
            instructions: "b",
            options: { x: "X", y: "Y" },
          }),
        "Jev choice decision failed",
      ],
    ] as const) {
      let caught: unknown;
      try {
        await fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({
        name: "AIProviderError",
        code: "provider_request_failed",
        provider: "jev",
        status: 401,
      });
      const message = (caught as Error).message;
      expect(message).toContain(expectedPrefix);
      expect(message).not.toContain(env.TYPESAFE_API_KEY);
    }
  });

  it("supports gemini /v1beta/decisions (x-goog-api-key, type noul & choice)", async () => {
    const env = makeTestEnv();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      expect(urlStr).not.toContain("?key=");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe(env.GEMINI_API_KEY);

      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input: string;
        state?: unknown;
        questions: {
          q: {
            type: string;
            instructions: string;
            criteria?: Record<string, string>;
            options?: Record<string, string>;
          };
        };
      };
      // Enforce exact CreateDecisionRequest top-level keys (blocks Jev 'state' regression)
      expect(Object.keys(body).sort()).toEqual(["input", "model", "questions"]);
      expect(body.model).toBe("gemini-decision-2");
      expect(body.input).toBe("x");
      expect("state" in body).toBe(false);

      if (body.questions.q.type === "noul") {
        expect(Object.keys(body.questions.q).sort()).toEqual(["criteria", "instructions", "type"]);
        expect(body.questions.q.criteria).toEqual({
          true_description: "Contradicts",
          false_description: "Compatible",
        });
        return new Response(
          JSON.stringify({
            answers: { q: { type: "noul", noul: 0.93, confidence: 0.93 } },
          }),
          { status: 200 },
        );
      }

      expect(body.questions.q.type).toBe("choice");
      // Enforce exact ChoiceQuestion keys (blocks 'options' regression)
      expect(Object.keys(body.questions.q).sort()).toEqual(["criteria", "instructions", "type"]);
      expect(body.questions.q.criteria).toEqual({ a: "Opt A", b: "Opt B" });
      expect("options" in body.questions.q).toBe(false);
      return new Response(
        JSON.stringify({
          answers: {
            q: {
              type: "choice",
              choice: "b",
              confidence: 0.81,
              probabilities: { a: 0.19, b: 0.81 },
            },
          },
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(env, {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "x",
      instructions: "Check contradiction",
      trueCriteria: "Contradicts",
      falseCriteria: "Compatible",
    });
    expect(yesNo).toEqual({ answer: true, yesProbability: 0.93, confidence: 0.93 });

    const choiceRes = await bundle.decision.decideChoice({
      input: "x",
      instructions: "Pick one",
      options: { a: "Opt A", b: "Opt B" },
    });
    expect(choiceRes).toEqual({
      choice: "b",
      confidence: 0.81,
      probabilities: { a: 0.19, b: 0.81 },
    });
  });

  it("accepts exact 0 and 1 noul probabilities from gemini-decision-2", async () => {
    const scores = [0, 1];
    let call = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const score = scores[call++];
      return new Response(
        JSON.stringify({
          answers: { q: { type: "noul", noul: score, confidence: 1 } },
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    await expect(
      bundle.decision.decideYesNo({ input: "x", instructions: "Check false" }),
    ).resolves.toEqual({ answer: false, yesProbability: 0, confidence: 1 });
    await expect(
      bundle.decision.decideYesNo({ input: "x", instructions: "Check true" }),
    ).resolves.toEqual({ answer: true, yesProbability: 1, confidence: 1 });
  });

  it("propagates Gemini /v1beta/decisions HTTP 400 schema rejections as AIProviderError", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { message: "Unknown parameter 'state'.", code: "invalid_request" },
        }),
        { status: 400 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    await expect(
      bundle.decision.decideYesNo({
        input: "Entity A vs Entity B",
        instructions: "Are these the same entity?",
      }),
    ).rejects.toMatchObject({
      name: "AIProviderError",
      code: "provider_request_failed",
      provider: "gemini",
      status: 400,
    });
  });

  it("supports openai strict json_schema decideYesNo and decideChoice", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      const body = JSON.parse(String(init?.body)) as {
        temperature?: number;
        max_tokens?: number;
        max_completion_tokens?: number;
        response_format: { json_schema: { name: string; strict: boolean } };
      };
      expect(body.max_completion_tokens).toBe(1024);
      expect(body.max_tokens).toBeUndefined();
      expect(body.temperature).toBeUndefined();
      expect(body.response_format.json_schema.strict).toBe(true);

      if (body.response_format.json_schema.name === "yes_no_decision") {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ yesProbability: 0.35 }) } }],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  choice: "merge",
                  probabilities: { merge: 0.84, split: 0.16 },
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "openai",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "A vs B",
      instructions: "Same?",
    });
    expect(yesNo).toEqual({ answer: false, yesProbability: 0.35, confidence: 0.65 });

    const choiceRes = await bundle.decision.decideChoice({
      input: "A vs B",
      instructions: "Merge or split?",
      options: { merge: "Merge", split: "Split" },
    });
    expect(choiceRes).toEqual({
      choice: "merge",
      confidence: 0.84,
      probabilities: { merge: 0.84, split: 0.16 },
    });
  });
});
