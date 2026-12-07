import type { BigQuery } from "@google-cloud/bigquery";

/**
 * The one BigQuery client of an instance, shared by every module (services/bigquery,
 * services/accountData, …): one auth client and one HTTP agent instead of one each.
 *
 * Built on first use, not at import: @google-cloud/bigquery is the heaviest library
 * the api function loads (~25 % of its module load time), and many instances —
 * and every trigger/scheduler that imports a module using it — never query.
 * Construction is synchronous, so concurrent first requests still share one client.
 */
let client: BigQuery | undefined;

/**
 * The local emulator with a demo project (firebase emulators:start --project demo-…)
 * has no BigQuery, and the real client would still call bigquery.googleapis.com
 * with the developer's own Google credentials. There every call succeeds and does
 * nothing, so nothing leaves the machine (load tests, e2e runs).
 */
export function isOfflineEmulator(env: NodeJS.ProcessEnv = process.env): boolean {
  const project = env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT || "";
  return env.FUNCTIONS_EMULATOR === "true" && project.startsWith("demo-") && !env.BIGQUERY_EMULATOR_HOST;
}

function offlineClient(): BigQuery {
  console.warn("[BigQuery] demo project in the emulator: BigQuery calls do nothing (no network)");
  const job = { getQueryResults: async () => [[]] };
  const table = { insert: async () => [{}] };
  return {
    dataset: () => ({ table: () => table }),
    query: async () => [[]],
    createQueryJob: async () => [job],
  } as unknown as BigQuery;
}

export function bigQueryClient(): BigQuery {
  if (!client && isOfflineEmulator()) client = offlineClient();
  if (!client) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { BigQuery: Client } = require("@google-cloud/bigquery") as typeof import("@google-cloud/bigquery");
    client = new Client();
  }
  return client;
}

/**
 * Drop-in for a module-level `new BigQuery()`: property access builds the shared
 * client on first use and forwards to it (methods stay bound to the client).
 */
export const bigquery: BigQuery = new Proxy({} as BigQuery, {
  get(_target, prop) {
    const c = bigQueryClient() as unknown as Record<PropertyKey, unknown>;
    const value = c[prop];
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
  },
});

/** Tests: forget the client so the next use builds one from the (re)mocked library. */
export function __resetBigQueryClientForTests(): void {
  client = undefined;
}
