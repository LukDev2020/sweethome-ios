/**
 * Free trial (services/trial.ts): 3 days from sign-up, only on the free plan.
 */

class FakeTimestamp {
  constructor(private readonly d: Date) {}
  static now() { return new FakeTimestamp(new Date()); }
  static fromDate(d: Date) { return new FakeTimestamp(d); }
  toDate() { return this.d; }
}

const mockUsers: Record<string, Record<string, unknown> | undefined> = {};
const mockSet = jest.fn().mockResolvedValue(undefined);

jest.mock("firebase-admin/firestore", () => ({ Timestamp: FakeTimestamp }));
jest.mock("firebase-admin", () => ({
  firestore: () => ({
    collection: (_name: string) => ({
      doc: (id: string) => ({
        get: () => Promise.resolve({ exists: !!mockUsers[id], data: () => mockUsers[id] }),
        set: (data: Record<string, unknown>, opts: unknown) => {
          mockUsers[id] = { ...(mockUsers[id] ?? {}), ...data };
          return mockSet(id, data, opts);
        },
      }),
    }),
  }),
}));

import { TRIAL_DAYS, trialOf, trialFor } from "../services/trial";

const DAY = 24 * 3600 * 1000;
const start = new Date("2026-12-07T10:00:00Z");
const at = (ms: number) => new Date(start.getTime() + ms);

beforeEach(() => {
  for (const k of Object.keys(mockUsers)) delete mockUsers[k];
  mockSet.mockClear();
});

describe("trialOf", () => {
  it("is 3 days", () => {
    expect(TRIAL_DAYS).toBe(3);
    const t = trialOf(start, start);
    expect(t.endsAt).toBe("2026-12-10T10:00:00.000Z");
    expect(t.days).toBe(3);
  });

  it("counts whole days left, rounded up", () => {
    expect(trialOf(start, start).daysLeft).toBe(3);
    expect(trialOf(start, at(1000)).daysLeft).toBe(3);
    expect(trialOf(start, at(DAY)).daysLeft).toBe(2);
    expect(trialOf(start, at(2 * DAY + 1)).daysLeft).toBe(1);
    expect(trialOf(start, at(3 * DAY - 1)).daysLeft).toBe(1);
  });

  it("is over at the end", () => {
    expect(trialOf(start, at(3 * DAY - 1)).expired).toBe(false);
    const over = trialOf(start, at(3 * DAY));
    expect(over.expired).toBe(true);
    expect(over.daysLeft).toBe(0);
    expect(trialOf(start, at(30 * DAY)).daysLeft).toBe(0);
  });
});

describe("trialFor", () => {
  it("uses the start saved at sign-up", async () => {
    mockUsers.u1 = { trialStartedAt: FakeTimestamp.fromDate(start) };
    const t = await trialFor("u1", "free", at(2 * DAY + 3600 * 1000));
    expect(t?.daysLeft).toBe(1);
    expect(t?.expired).toBe(false);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("starts now for an account from before the trial existed (nobody cut off)", async () => {
    mockUsers.old = { displayName: "Old", createdAt: FakeTimestamp.fromDate(at(-400 * DAY)) };
    const t = await trialFor("old", "free", start);
    expect(t?.daysLeft).toBe(3);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect((mockUsers.old?.trialStartedAt as FakeTimestamp).toDate()).toEqual(start);
  });

  it("doesn't apply to a paid plan, the review account, test bots or a missing user", async () => {
    mockUsers.paid = { trialStartedAt: FakeTimestamp.fromDate(at(-10 * DAY)) };
    expect(await trialFor("paid", "seats", start)).toBeNull();
    mockUsers.review = { trialExempt: true, trialStartedAt: FakeTimestamp.fromDate(at(-10 * DAY)) };
    expect(await trialFor("review", "free", start)).toBeNull();
    expect(await trialFor("synthbot-1", "free", start)).toBeNull();
    expect(await trialFor("nobody", "free", start)).toBeNull();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("an ended trial stays ended", async () => {
    mockUsers.u2 = { trialStartedAt: FakeTimestamp.fromDate(at(-5 * DAY)) };
    const t = await trialFor("u2", "free", start);
    expect(t?.expired).toBe(true);
    expect(t?.daysLeft).toBe(0);
  });
});
