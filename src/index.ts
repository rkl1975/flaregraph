import { Hono } from "hono";
import type { AppEnv } from "./types/env";
import { AddEpisodeWorkflow, BuildCommunitiesWorkflow } from "./workflows/stubs";

const app = new Hono<{ Bindings: AppEnv }>();

app.get("/health", (c) => {
  return c.json({ status: "ok" }, 200);
});

export { AddEpisodeWorkflow, BuildCommunitiesWorkflow };

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<AppEnv>;
