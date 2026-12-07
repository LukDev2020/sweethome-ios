import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { fanOutOrgAlert } from "../services/orgAlerts";
import { PUSH_SECRETS } from "../config/params";

/**
 * org_alerts/{alertId} created by POST /v1/org/alert → push every member and
 * create their roll-call entries (services/orgAlerts.ts). Idempotent, so it is
 * retried on failure; a run is bounded by the 9-minute trigger limit (thousands of
 * members per run; a run that times out is retried and resumes where it stopped).
 */
export const fanOutOrgAlertOnCreate = onDocumentCreated(
  { document: "org_alerts/{alertId}", retry: true, timeoutSeconds: 540, memory: "512MiB", secrets: PUSH_SECRETS },
  async (event) => {
    await fanOutOrgAlert(event.params.alertId);
  }
);
