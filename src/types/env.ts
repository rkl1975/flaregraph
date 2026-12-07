import type { AddEpisodeParams } from "../workflows/add-episode";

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
  FEATURE_INGEST_QUEUE?: string;
  INGEST_QUEUE?: Queue<AddEpisodeParams>;
  TEST_MIGRATIONS?: TestD1Migration[];
}

export type AppEnv = WidenStrings<Cloudflare.Env> & RuntimeSecrets;
