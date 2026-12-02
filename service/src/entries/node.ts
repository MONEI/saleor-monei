import { createTable, ensureLocalTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { createNodeServer } from "./http.ts";

if (import.meta.main) {
  const env = readEnv();
  const table = createTable(env);
  if (env.STAGE === "local" && env.DYNAMODB_ENDPOINT) {
    await ensureLocalTable(table);
  }
  createNodeServer(env, table).listen(env.PORT, "0.0.0.0");
}
