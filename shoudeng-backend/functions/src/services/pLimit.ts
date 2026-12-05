/**
 * At most `n` promises running at once (a tiny p-limit, no dependency). Used for
 * SOS fan-out: every guardian is sent to in parallel, but one SOS never opens
 * dozens of APNs / Firestore requests at the same moment.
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

/** `items.map(fn)` with at most `n` in flight; results keep the input order. */
export async function mapLimit<T, R>(items: readonly T[], n: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const limit = pLimit(n);
  return Promise.all(items.map((item, i) => limit(() => fn(item, i))));
}
