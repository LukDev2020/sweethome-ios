/**
 * @google-cloud/bigquery stand-in for the in-process backend: no network, no rows.
 * Bots never reach BigQuery anyway (services/bigquery.ts skips synthbot-* rows); this
 * keeps reads (latest heartbeat, evidence) and erasure jobs from calling Google.
 */
const job = {
  getQueryResults: async () => [[]],
  promise: async () => [[]],
  getMetadata: async () => [{ status: { state: "DONE" } }],
};

export class BigQuery {
  query = async () => [[]];
  createQueryJob = async () => [job];
  dataset() {
    return { table: () => ({ insert: async () => undefined }) };
  }
}
