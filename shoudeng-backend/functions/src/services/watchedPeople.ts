import * as admin from "firebase-admin";

/**
 * Everyone someone is actively looking after, whatever their account role:
 * a guardian can be watched back, and someone who joined through an invite keeps
 * their original role.
 *
 * The scheduled checks no longer walk this list (they read only what is due, see
 * services/dueAt.ts); it serves one-off tools such as scripts/backfill-due-at.js,
 * and is paged so it never holds every link at once.
 */
export interface WatchedPerson {
  id: string;
  displayName: string;
  createdAt: admin.firestore.Timestamp | null;
}

/** Ids of watched people, a page of active guardian links at a time (an id may repeat across pages). */
export async function* watchedPersonIdPages(pageSize = 1000): AsyncGenerator<string[]> {
  const db = admin.firestore();
  let after: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection("guardian_links")
      .where("status", "==", "active")
      .orderBy(admin.firestore.FieldPath.documentId())
      .select("protectedPersonId")
      .limit(pageSize);
    if (after) q = q.startAfter(after);
    const page = await q.get();
    const ids = [...new Set(page.docs
      .map((d) => d.get("protectedPersonId"))
      .filter((v): v is string => typeof v === "string" && v.length > 0))];
    if (ids.length) yield ids;
    if (page.size < pageSize) return;
    after = page.docs[page.docs.length - 1];
  }
}

export async function watchedPeople(): Promise<WatchedPerson[]> {
  const db = admin.firestore();
  const seen = new Set<string>();
  for await (const ids of watchedPersonIdPages()) ids.forEach((id) => seen.add(id));
  const ids = [...seen];
  const people: WatchedPerson[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const snaps = await db.getAll(...ids.slice(i, i + 100).map((id) => db.collection("users").doc(id)));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const data = snap.data() ?? {};
      people.push({ id: snap.id, displayName: (data.displayName as string) ?? "", createdAt: data.createdAt ?? null });
    }
  }
  return people;
}
