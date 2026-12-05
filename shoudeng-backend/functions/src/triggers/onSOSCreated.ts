import { onDocumentCreated } from "firebase-functions/v2/firestore";
import * as admin from "firebase-admin";
import { initialEscalationFields, startEscalation } from "../services/escalation";
import { SOS_SECRETS } from "../config/params";

/**
 * Firestore trigger (2nd gen): a new SOS event starts the escalation state machine
 * (see services/escalation.ts). It runs what is due at once — hop 1 (the on-duty
 * guardians) and the crew alert — and enqueues one Cloud Task per later step at
 * triggeredAt + offset (runEscalationStep, src/tasks/index.ts). It never sleeps
 * waiting for a step: an instance is busy for seconds per SOS, not minutes.
 *
 * The advanceEscalations scheduler is the backstop for anything a task or this
 * trigger missed (crash, failed enqueue). Step and target claims make a
 * re-delivered trigger harmless; retry stays off (the backstop retries instead).
 */
export const onSOSCreated = onDocumentCreated(
  {
    document: "sos_events/{sosId}",
    timeoutSeconds: 540,
    memory: "512MiB",
    retry: false,
    secrets: SOS_SECRETS,
  },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;
    const sosId = event.params.sosId;
    const data = snapshot.data();
    console.log(`[Escalation] SOS ${sosId} created for person ${data.protectedPersonId}`);

    const triggeredAt: admin.firestore.Timestamp = data.triggeredAt ?? admin.firestore.Timestamp.now();
    // Documents created by older clients/paths may lack the state-machine fields
    if (data.escalationNextStep === undefined) {
      const init = initialEscalationFields(triggeredAt);
      await snapshot.ref.update({
        escalationNextStep: init.escalationNextStep,
        escalationNextAt: init.escalationNextAt,
        escalationLeaseUntil: null,
        escalationSent: data.escalationSent ?? {},
      });
    }

    await startEscalation(sosId, triggeredAt.toMillis());
  }
);
