import * as admin from "firebase-admin";
import { DEFAULT_LINK_PERMISSIONS } from "./guardianList";
import { sameSyntheticWorld } from "./synthetic";

/**
 * What one guardian may see of one person, decided when the data leaves the server
 * (response, export), never from a snapshot taken when the link was made: when the
 * person switches a permission off, the guardian loses that data at once.
 *
 * Each capability is one switch on guardian_links/{guardian}_{person}.permissions.
 * A missing (or non-boolean) value means the default in DEFAULT_LINK_PERMISSIONS:
 * location and battery on, health, phone activity and emergency audio off. So
 * health and audio are opt-in: only an explicit `true` grants them.
 *
 * The person's own access never goes through here.
 */
export type Capability = "location" | "battery" | "health" | "phoneActivity" | "audio";

type PermissionField = keyof typeof DEFAULT_LINK_PERMISSIONS;

const FIELD: Record<Capability, PermissionField> = {
  location: "canSeeLocation",
  battery: "canSeeBattery",
  health: "canSeeHealth",
  phoneActivity: "canSeePhoneActivity",
  audio: "canHearEmergencyAudio",
};

export interface GuardianAccess {
  /** An active link, within one world (bots only see bots) */
  active: boolean;
  /** The link document, when it exists */
  link: FirebaseFirestore.DocumentData | undefined;
  can(cap: Capability): boolean;
}

/** The permission a link grants (pure; for callers that already read the link). */
export function linkAllows(link: FirebaseFirestore.DocumentData | undefined, cap: Capability): boolean {
  if (link?.status !== "active") return false;
  const field = FIELD[cap];
  const v = (link.permissions as Record<string, unknown> | undefined)?.[field];
  return typeof v === "boolean" ? v : DEFAULT_LINK_PERMISSIONS[field];
}

/** A person id that can safely name a document (no path separators, bounded). */
function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && !id.includes("/");
}

const NONE: GuardianAccess = { active: false, link: undefined, can: () => false };

/**
 * The guardian's access to the person: one read of their link. Not a guardian of
 * them (no link, revoked, other world, or the same uid) = nothing allowed.
 */
export async function guardianAccess(guardianId: string, personId: unknown): Promise<GuardianAccess> {
  if (!validId(guardianId) || !validId(personId) || guardianId === personId) return NONE;
  const link = (await admin.firestore().collection("guardian_links").doc(`${guardianId}_${personId}`).get()).data();
  const active = link?.status === "active" && sameSyntheticWorld(guardianId, personId);
  return {
    active,
    link,
    can: (cap: Capability) => active && linkAllows(link, cap),
  };
}
