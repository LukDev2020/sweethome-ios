import { alertCrewOfSOS } from "../services/crew";
import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import { initialEscalationFields, runEscalationInline } from "../services/escalation";
import { SOS_SECRETS } from "../config/params";

/**
 * Firestore trigger: a new SOS event starts the escalation state machine
 * (see services/escalation.ts). The steps run inline while this instance is
 * alive; the advanceEscalations scheduler takes over for anything still due
 * after the budget, after a crash, or when this trigger is re-delivered —
 * step claims make re-delivery harmless.
 */
export const onSOSCreated = functions
  .runWith({ timeoutSeconds: 300, memory: "512MB", secrets: SOS_SECRETS })
  .firestore.document("sos_events/{sosId}")
  .onCreate(async (snapshot, context) => {
    const sosId = context.params.sosId;
    const data = snapshot.data();
    console.log(`[Escalation] SOS ${sosId} created for person ${data.protectedPersonId}`);

    // Documents created by older clients/paths may lack the state-machine fields
    if (data.escalationNextStep === undefined) {
      const init = initialEscalationFields(data.triggeredAt ?? admin.firestore.Timestamp.now());
      await snapshot.ref.update({
        escalationNextStep: init.escalationNextStep,
        escalationNextAt: init.escalationNextAt,
        escalationLeaseUntil: null,
        escalationSent: data.escalationSent ?? {},
      });
    }

    // A rider's crew mates are alerted straight away (nearest first), at the same
    // time as the guardians' first alert — the crew lookup must not delay hop 1.
    // A crew failure is logged, never allowed to stop the guardian escalation.
    await Promise.all([
      alertCrewOfSOS(sosId, data).catch((e) => console.error(`[Escalation] crew alert for ${sosId} failed`, e)),
      // Leave headroom under the 300 s function timeout
      runEscalationInline(sosId, 270_000),
    ]);
  });
