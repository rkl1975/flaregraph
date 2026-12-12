import type { AddEpisodeParams, BuildCommunitiesParams, ReembedGraphParams } from "./workflows";

type WidenStrings<T> = {
  [K in keyof T]: T[K] extends string ? string : T[K];
};

export interface TestD1Migration {
  name: string;
  queries: string[];
}

export interface RuntimeSecrets {
  BOOTSTRAP_ADMIN_TOKEN?: string;
  API_KEY_PEPPER?: string;
  CONFIRM_TOKEN_SECRET?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_COMPAT_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
}

export interface TestEnvBindings {
  TEST_MIGRATIONS?: TestD1Migration[];
}

export interface TypedWorkflowAndQueueBindings {
  INGEST_QUEUE?: Queue<AddEpisodeParams>;
  ADD_EPISODE_WORKFLOW?: Workflow<AddEpisodeParams>;
  BUILD_COMMUNITIES_WORKFLOW?: Workflow<BuildCommunitiesParams>;
  REEMBED_GRAPH_WORKFLOW?: Workflow<ReembedGraphParams>;
}

export type AppEnv = Omit<
  WidenStrings<Cloudflare.Env>,
  "INGEST_QUEUE" | "ADD_EPISODE_WORKFLOW" | "BUILD_COMMUNITIES_WORKFLOW" | "REEMBED_GRAPH_WORKFLOW"
> &
  TypedWorkflowAndQueueBindings &
  RuntimeSecrets &
  TestEnvBindings;
