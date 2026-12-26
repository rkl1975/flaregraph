import type { AppEnv } from "../types/env";
import { AIProviderError } from "./errors";

const WORKERS_AI_PROVIDER = "workers-ai";

export function requireWorkersAiBinding(env: AppEnv): Ai {
  if (!env.AI || typeof env.AI.run !== "function") {
    throw new AIProviderError(
      "provider_misconfigured",
      WORKERS_AI_PROVIDER,
      "Workers AI binding (AI) is not configured",
    );
  }
  return env.AI;
}

export async function runWorkersAi(
  env: AppEnv,
  model: string,
  input: Record<string, unknown>,
  operation: string,
): Promise<unknown> {
  const ai = requireWorkersAiBinding(env);
  try {
    return await ai.run(model as never, input);
  } catch (err) {
    if (err instanceof AIProviderError) {
      throw err;
    }
    throw new AIProviderError(
      "provider_request_failed",
      WORKERS_AI_PROVIDER,
      `Workers AI ${operation} failed: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      { cause: err },
    );
  }
}
