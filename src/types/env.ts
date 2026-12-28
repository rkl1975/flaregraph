import type { AddEpisodeParams, BuildCommunitiesParams, ReembedGraphParams } from "./workflows";

type WidenStrings<T> = {
  [K in keyof T]: T[K] extends string ? string : T[K];
};

export interface RuntimeSecrets {
  BOOTSTRAP_ADMIN_TOKEN?: string;
  API_KEY_PEPPER?: string;
  CONFIRM_TOKEN_SECRET?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_COMPAT_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
}

/**
 * Minimal Workers Rate Limiting binding surface. Declared locally (and optional on
 * `AppEnv`) so tests can inject fakes and a missing binding fails closed at runtime.
 */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RateLimitBindings {
  ANON_RATE_LIMITER?: RateLimitBinding;
  TENANT_RATE_LIMITER?: RateLimitBinding;
}

export interface TypedWorkflowAndQueueBindings {
  INGEST_QUEUE?: Queue<AddEpisodeParams>;
  ADD_EPISODE_WORKFLOW?: Workflow<AddEpisodeParams>;
  BUILD_COMMUNITIES_WORKFLOW?: Workflow<BuildCommunitiesParams>;
  REEMBED_GRAPH_WORKFLOW?: Workflow<ReembedGraphParams>;
}

export type AppEnv = Omit<
  WidenStrings<Cloudflare.Env>,
  | "INGEST_QUEUE"
  | "ADD_EPISODE_WORKFLOW"
  | "BUILD_COMMUNITIES_WORKFLOW"
  | "REEMBED_GRAPH_WORKFLOW"
  | "ANON_RATE_LIMITER"
  | "TENANT_RATE_LIMITER"
> &
  TypedWorkflowAndQueueBindings &
  RateLimitBindings &
  RuntimeSecrets;
