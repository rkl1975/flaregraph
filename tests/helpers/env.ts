import type { AppEnv } from "../../src/types/env";

export interface TestD1Migration {
  name: string;
  queries: string[];
}

export interface TestEnvBindings {
  TEST_MIGRATIONS?: TestD1Migration[];
}

export type TestAppEnv = AppEnv & TestEnvBindings;
