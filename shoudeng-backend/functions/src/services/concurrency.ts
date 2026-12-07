/**
 * Small helpers for request paths that fan out: bounded parallelism and a bounded
 * per-instance cache. An instance serves many requests at once (gen 2, concurrency
 * ~80), so unbounded Promise.all over a list, or an unbounded Map, scales with the
 * worst caller rather than the average one.
 */

/**
 * `fn` over every item with at most `limit` running at once; results keep the
 * input order. A rejection rejects the whole call (like Promise.all) — callers that
 * must not fail on one item catch inside `fn`.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * At most `n` promises running at once (a tiny p-limit, no dependency). For fan-out
 * that is not a plain map over a list, e.g. SOS delivery: every guardian is sent to
 * in parallel, but one SOS never opens dozens of APNs / Firestore requests at once.
 */
export function pLimit(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(n));
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        // fn() may throw synchronously: still release the slot
        Promise.resolve().then(fn).then(resolve, reject).finally(next);
      };
      if (active < max) run();
      else queue.push(run);
    });
}

/**
 * A per-instance cache with a time to live and a size cap (oldest entries go first:
 * a Map iterates in insertion order and every set re-inserts).
 */
export class TtlCache<V> {
  private readonly map = new Map<string, { at: number; value: V }>();
  constructor(private readonly ttlMs: number, private readonly maxEntries = 5000) {}

  get(key: string, now = Date.now()): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (now - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V, now = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { at: now, value });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }

  delete(key: string): void { this.map.delete(key); }
  clear(): void { this.map.clear(); }
  get size(): number { return this.map.size; }
}

/**
 * One in-flight load per key on this instance: concurrent misses for the same key
 * share the first caller's promise instead of each calling upstream.
 */
export function singleFlight<V>(): (key: string, load: () => Promise<V>) => Promise<V> {
  const inflight = new Map<string, Promise<V>>();
  return (key, load) => {
    const running = inflight.get(key);
    if (running) return running;
    const p = load().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
}
