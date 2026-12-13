/**
 * Inputs for the probes: plausible values by field name (to get past validation and
 * reach the authorization check) and family A's ids by what a field names.
 */
import { A, WorldIds } from "./world";

const ID_FIELDS_PERSON = /^(personId|userId|protectedPersonId|protectedId|memberId|otherId|targetId|uid|ownerId)$/;
const ID_FIELDS_GUARDIAN = /^(guardianId)$/;

/** Family A's ids a field or path param could name */
export function aIdsFor(name: string, ids: WorldIds): string[] {
  if (ID_FIELDS_PERSON.test(name)) return [A.person];
  if (ID_FIELDS_GUARDIAN.test(name)) return [A.guardian];
  const pick = (...v: (string | undefined)[]) => v.filter((x): x is string => !!x);
  switch (name) {
    case "tripId": return pick(ids.tripId);
    case "postId": return pick(ids.postId);
    case "sosId": case "sosEventId": return pick(ids.sosId);
    case "reportId": return pick(ids.reportId);
    case "token": return pick(ids.shareToken);
    case "code": return pick(ids.inviteCode, ids.crewCode);
    case "inviteId": return pick(ids.inviteId);
    case "id": return pick(ids.visitId, ids.itineraryId, ids.safeZoneId, ids.safetyCheckId, ids.recordingId, ids.tripId, ids.sosId, ids.postId);
    case "recordingId": return pick(ids.recordingId);
    case "checkId": return pick(ids.safetyCheckId);
    default: return [];
  }
}

export function isIdField(name: string): boolean {
  return ID_FIELDS_PERSON.test(name) || ID_FIELDS_GUARDIAN.test(name) || /Id$|^id$|^token$|^code$/.test(name);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Something a validator would accept for a field of this name */
export function plausible(name: string): unknown {
  const n = name.toLowerCase();
  const now = Date.now();
  if (/^(latitude|lat)$/.test(n)) return 10.5;
  if (/^(longitude|lng|lon)$/.test(n)) return 20.5;
  if (/deadline|eta|^to$|until|expires/.test(n)) return iso(now + 3_600_000);
  if (/(time|at|date|^from$|before|since)$/.test(n)) return iso(now - 3_600_000);
  if (/^(enabled|paused|accept|silent|onshift|hidden|parked|organdonor|sharewithcrew|sharewithguardians|recordplaces|includ\w*)$/.test(n)) return true;
  if (/minutes|duration|limit|maxpoints|radius|accuracy|level|attempts|seq|segment|weight|height|grace|every|hour/.test(n)) return 5;
  if (/^(points|visits|reports|records|sightings|members|slots|times|mediaurls|allergies|medications|conditions|keywords|parts)$/.test(n)) return [];
  if (/countrycode/.test(n)) return "CA";
  if (/^(lang|locale|language)$/.test(n)) return "en";
  if (/^(role)$/.test(n)) return "guardian";
  if (/^(kind|type|mode|action|triggermethod|response|resolution|endedvia|platform|environment|senderrole|severity|source)$/.test(n)) return "manual";
  if (/phone/.test(n)) return "+14165550999";
  if (/email/.test(n)) return "probe@example.com";
  return "ZQXP probe";
}
