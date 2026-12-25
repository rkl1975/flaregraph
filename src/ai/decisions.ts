import { choice, type Fetch, noul, TypeSafeClient } from "@typesafe-ai/sdk";
import { z } from "zod";
import type { AppEnv } from "../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "./errors";
import { buildAllowedAiHosts, safeFetch } from "./ssrf";
import { parseStructuredOutput, toOpenAIJsonSchema } from "./structured-output";

export const DEFAULT_DECISION_MAX_OUTPUT_TOKENS = 256;

export interface DecideYesNoParams {
  input: string;
  instructions: string;
  trueCriteria?: string;
  falseCriteria?: string;
}

export interface YesNoDecision {
  answer: boolean;
  confidence: number;
  yesProbability: number;
}

export interface DecideChoiceParams<K extends string> {
  input: string;
  instructions: string;
  options: Record<K, string>;
}

export interface ChoiceDecision<K extends string> {
  choice: K;
  confidence: number;
  probabilities: Record<K, number>;
}

export interface RerankResult {
  index: number;
  score: number;
}

export interface DecisionProvider {
  readonly providerName: string;
  readonly model: string;
  decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision>;
  decideChoice<K extends string>(params: DecideChoiceParams<K>): Promise<ChoiceDecision<K>>;
  rerank?(query: string, documents: string[]): Promise<RerankResult[]>;
}

export interface DecisionProviderOptions {
  fetchImpl?: typeof fetch;
  allowlistedHosts?: Set<string>;
}

function unwrapAIProviderError(err: unknown): AIProviderError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (current instanceof AIProviderError) {
      return current;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

function buildYesNoDecision(yesProbability: unknown, provider: string): YesNoDecision {
  if (
    typeof yesProbability !== "number" ||
    !Number.isFinite(yesProbability) ||
    yesProbability < 0 ||
    yesProbability > 1
  ) {
    throw new AIProviderError(
      "invalid_decision_output",
      provider,
      `Invalid yesProbability from ${provider}: ${String(yesProbability)}`,
    );
  }

  return {
    answer: yesProbability >= 0.5,
    confidence: Math.max(yesProbability, 1 - yesProbability),
    yesProbability,
  };
}

function buildChoiceDecision<K extends string>(
  rawChoice: unknown,
  rawProbabilities: unknown,
  optionKeys: K[],
  provider: string,
): ChoiceDecision<K> {
  if (typeof rawChoice !== "string" || !optionKeys.includes(rawChoice as K)) {
    throw new AIProviderError(
      "invalid_decision_output",
      provider,
      `Invalid choice '${String(rawChoice)}' from ${provider}; expected one of [${optionKeys.join(", ")}]`,
    );
  }

  if (
    typeof rawProbabilities !== "object" ||
    rawProbabilities === null ||
    Array.isArray(rawProbabilities)
  ) {
    throw new AIProviderError(
      "invalid_decision_output",
      provider,
      `Invalid probabilities map from ${provider}`,
    );
  }

  const probabilities = {} as Record<K, number>;
  const probRecord = rawProbabilities as Record<string, unknown>;
  for (const key of optionKeys) {
    const val = probRecord[key];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
      throw new AIProviderError(
        "invalid_decision_output",
        provider,
        `Invalid probability for option '${key}' from ${provider}: ${String(val)}`,
      );
    }
    probabilities[key] = val;
  }

  const selected = rawChoice as K;
  return {
    choice: selected,
    confidence: probabilities[selected],
    probabilities,
  };
}

function assertNonEmptyOptions<K extends string>(
  options: Record<K, string>,
  provider: string,
): K[] {
  const keys = Object.keys(options) as K[];
  if (keys.length === 0) {
    throw new AIProviderError(
      "invalid_decision_output",
      provider,
      "decideChoice requires at least one option",
    );
  }
  return keys;
}

function buildChoiceSchema<K extends string>(optionKeys: K[]) {
  const probabilityShape: Record<string, z.ZodNumber> = {};
  for (const key of optionKeys) {
    probabilityShape[key] = z.number().min(0).max(1);
  }
  return z.object({
    choice: z.enum(optionKeys as [K, ...K[]]),
    probabilities: z.object(probabilityShape),
  });
}

const YES_NO_SCHEMA = z.object({
  yesProbability: z.number().min(0).max(1),
});

export function createJevDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.JEV_DECISION_MODEL || "jev-latest";
  const providerName = "jev";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  function createClient(): TypeSafeClient {
    const apiKey = env.TYPESAFE_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "TYPESAFE_API_KEY is not configured",
      );
    }

    const ssrfGuardedFetch: Fetch = (input, init) =>
      safeFetch(input, init, allowlistedHosts, fetchImpl, providerName);

    return new TypeSafeClient({
      apiKey,
      fetch: ssrfGuardedFetch,
      compression: false,
      retry: { maxRetries: 0 },
      logLevel: "off",
    });
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const client = createClient();
      const criteria =
        params.trueCriteria !== undefined || params.falseCriteria !== undefined
          ? {
              ...(params.trueCriteria !== undefined ? { true: params.trueCriteria } : {}),
              ...(params.falseCriteria !== undefined ? { false: params.falseCriteria } : {}),
            }
          : undefined;

      try {
        const res = await client.systemOne({
          model,
          state: { input: params.input },
          questions: {
            q: noul(params.instructions, criteria),
          },
        });
        return buildYesNoDecision(res.answers.q.noul, providerName);
      } catch (err) {
        const aiErr = unwrapAIProviderError(err);
        if (aiErr) {
          throw aiErr;
        }
        const status =
          typeof err === "object" &&
          err !== null &&
          "status" in err &&
          typeof (err as { status?: unknown }).status === "number"
            ? (err as { status: number }).status
            : undefined;
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          redactConfiguredSecretValues(
            `Jev decision failed: ${err instanceof Error ? err.message : String(err)}`,
            [env.TYPESAFE_API_KEY],
          ),
          status,
          { cause: err },
        );
      }
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const client = createClient();

      try {
        const res = await client.systemOne({
          model,
          state: { input: params.input },
          questions: {
            q: choice(params.instructions, params.options),
          },
        });
        return buildChoiceDecision(
          res.answers.q.choice,
          res.answers.q.probabilities,
          optionKeys,
          providerName,
        );
      } catch (err) {
        const aiErr = unwrapAIProviderError(err);
        if (aiErr) {
          throw aiErr;
        }
        const status =
          typeof err === "object" &&
          err !== null &&
          "status" in err &&
          typeof (err as { status?: unknown }).status === "number"
            ? (err as { status: number }).status
            : undefined;
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          redactConfiguredSecretValues(
            `Jev choice decision failed: ${err instanceof Error ? err.message : String(err)}`,
            [env.TYPESAFE_API_KEY],
          ),
          status,
          { cause: err },
        );
      }
    },
  };
}

export function createGeminiDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.GEMINI_DECISION_MODEL || "gemini-decision-2";
  const providerName = "gemini";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  async function callDecisionsApi(body: Record<string, unknown>): Promise<unknown> {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "GEMINI_API_KEY is not configured",
      );
    }

    const res = await safeFetch(
      "https://generativelanguage.googleapis.com/v1beta/decisions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
      },
      allowlistedHosts,
      fetchImpl,
      providerName,
    );

    if (!res.ok) {
      const errBody = redactConfiguredSecretValues(await res.text().catch(() => ""), [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `Gemini decisions failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    try {
      return await res.json();
    } catch (err) {
      throw new AIProviderError(
        "invalid_decision_output",
        providerName,
        "Gemini decisions returned invalid JSON",
        res.status,
        { cause: err },
      );
    }
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const criteria: Record<string, string> = {};
      if (params.trueCriteria !== undefined) {
        criteria.true_description = params.trueCriteria;
      }
      if (params.falseCriteria !== undefined) {
        criteria.false_description = params.falseCriteria;
      }

      const question: Record<string, unknown> = {
        type: "noul",
        instructions: params.instructions,
      };
      if (Object.keys(criteria).length > 0) {
        question.criteria = criteria;
      }

      const payload = await callDecisionsApi({
        model,
        input: params.input,
        questions: { q: question },
      });

      const noulScore = (payload as { answers?: { q?: { noul?: unknown } } } | null)?.answers?.q
        ?.noul;
      return buildYesNoDecision(noulScore, providerName);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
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

      const answer = (
        payload as {
          answers?: { q?: { choice?: unknown; probabilities?: unknown } };
        } | null
      )?.answers?.q;

      return buildChoiceDecision(answer?.choice, answer?.probabilities, optionKeys, providerName);
    },
  };
}

export function createOpenAIDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.OPENAI_DECISION_MODEL || "gpt-5-mini";
  const providerName = "openai";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  async function callOpenAISchema<T>(params: {
    system: string;
    user: string;
    schemaName: string;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "OPENAI_API_KEY is not configured",
      );
    }

    const res = await safeFetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: DEFAULT_DECISION_MAX_OUTPUT_TOKENS,
          messages: [
            { role: "system", content: params.system },
            { role: "user", content: params.user },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: params.schemaName,
              strict: true,
              schema: toOpenAIJsonSchema(params.schema),
            },
          },
        }),
      },
      allowlistedHosts,
      fetchImpl,
      providerName,
    );

    if (!res.ok) {
      const errBody = redactConfiguredSecretValues(await res.text().catch(() => ""), [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `OpenAI decision failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch (err) {
      throw new AIProviderError(
        "invalid_decision_output",
        providerName,
        "OpenAI decision returned invalid JSON envelope",
        res.status,
        { cause: err },
      );
    }

    const content = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)
      ?.choices?.[0]?.message?.content;

    return parseStructuredOutput(content, params.schema, providerName);
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const system = [
        "You are a calibrated binary decision classifier.",
        "Return JSON with `yesProbability` as a probability in [0, 1].",
      ].join(" ");
      const user = JSON.stringify({
        instructions: params.instructions,
        input: params.input,
        ...(params.trueCriteria !== undefined ? { trueCriteria: params.trueCriteria } : {}),
        ...(params.falseCriteria !== undefined ? { falseCriteria: params.falseCriteria } : {}),
      });

      const parsed = await callOpenAISchema({
        system,
        user,
        schemaName: "yes_no_decision",
        schema: YES_NO_SCHEMA,
      });
      return buildYesNoDecision(parsed.yesProbability, providerName);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const schema = buildChoiceSchema(optionKeys);
      const system = [
        "You are a calibrated multi-choice classifier.",
        "Return JSON with `choice` and `probabilities` mapping every option key to a probability in [0, 1].",
      ].join(" ");
      const user = JSON.stringify({
        instructions: params.instructions,
        input: params.input,
        options: params.options,
      });

      const parsed = await callOpenAISchema({
        system,
        user,
        schemaName: "choice_decision",
        schema,
      });
      return buildChoiceDecision(parsed.choice, parsed.probabilities, optionKeys, providerName);
    },
  };
}

export function createWorkersAiDecisionProvider(env: AppEnv): DecisionProvider {
  const model = env.CLOUDFLARE_AI_DECISION_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const rerankerModel = env.CLOUDFLARE_AI_RERANKER_MODEL || "@cf/baai/bge-reranker-base";
  const providerName = "workers-ai";

  async function runWorkersAiSchema<T>(params: {
    system: string;
    user: string;
    schema: z.ZodType<T>;
  }): Promise<T> {
    if (!env.AI || typeof env.AI.run !== "function") {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "Workers AI binding (AI) is not configured",
      );
    }

    let result: unknown;
    try {
      result = await env.AI.run(model as "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.user },
        ],
        temperature: 0,
        max_tokens: DEFAULT_DECISION_MAX_OUTPUT_TOKENS,
        response_format: {
          type: "json_schema",
          json_schema: toOpenAIJsonSchema(params.schema),
        },
      });
    } catch (err) {
      if (err instanceof AIProviderError) {
        throw err;
      }
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `Workers AI decision failed: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        { cause: err },
      );
    }

    const rawResponse = (result as { response?: unknown } | null | undefined)?.response;
    return parseStructuredOutput(rawResponse, params.schema, providerName);
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const system = [
        "You are a calibrated binary decision classifier.",
        "Return JSON with `yesProbability` as a probability in [0, 1].",
      ].join(" ");
      const user = JSON.stringify({
        instructions: params.instructions,
        input: params.input,
        ...(params.trueCriteria !== undefined ? { trueCriteria: params.trueCriteria } : {}),
        ...(params.falseCriteria !== undefined ? { falseCriteria: params.falseCriteria } : {}),
      });

      const parsed = await runWorkersAiSchema({
        system,
        user,
        schema: YES_NO_SCHEMA,
      });
      return buildYesNoDecision(parsed.yesProbability, providerName);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const schema = buildChoiceSchema(optionKeys);
      const system = [
        "You are a calibrated multi-choice classifier.",
        "Return JSON with `choice` and `probabilities` mapping every option key to a probability in [0, 1].",
      ].join(" ");
      const user = JSON.stringify({
        instructions: params.instructions,
        input: params.input,
        options: params.options,
      });

      const parsed = await runWorkersAiSchema({
        system,
        user,
        schema,
      });
      return buildChoiceDecision(parsed.choice, parsed.probabilities, optionKeys, providerName);
    },
    async rerank(query: string, documents: string[]): Promise<RerankResult[]> {
      if (documents.length === 0) {
        return [];
      }
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "Workers AI binding (AI) is not configured",
        );
      }

      let result: unknown;
      try {
        const runAi = env.AI.run as (
          modelName: string,
          inputs: Record<string, unknown>,
        ) => Promise<unknown>;
        result = await runAi(rerankerModel, {
          query,
          contexts: documents.map((text) => ({ text })),
        });
      } catch (err) {
        if (err instanceof AIProviderError) {
          throw err;
        }
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `Workers AI reranker failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          { cause: err },
        );
      }

      const items = (result as { response?: Array<{ id?: unknown; score?: unknown }> } | null)
        ?.response;
      if (!Array.isArray(items)) {
        throw new AIProviderError(
          "invalid_decision_output",
          providerName,
          "Workers AI reranker returned invalid response",
        );
      }

      const mapped: RerankResult[] = [];
      for (const item of items) {
        if (
          typeof item?.id === "number" &&
          Number.isInteger(item.id) &&
          typeof item?.score === "number" &&
          Number.isFinite(item.score)
        ) {
          mapped.push({ index: item.id, score: item.score });
        }
      }
      return mapped.sort((a, b) => b.score - a.score);
    },
  };
}

export function createDecisionProvider(
  providerName: string,
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const normalized = providerName.trim().toLowerCase();
  switch (normalized) {
    case "jev":
      return createJevDecisionProvider(env, options);
    case "workers-ai":
      return createWorkersAiDecisionProvider(env);
    case "gemini":
      return createGeminiDecisionProvider(env, options);
    case "openai":
      return createOpenAIDecisionProvider(env, options);
    default:
      throw new AIProviderError(
        "unsupported_provider",
        providerName,
        `Unsupported decision provider '${providerName}'`,
      );
  }
}
