/*
 * Repo writes read a Captain's repo list, wait on bb, then write it: two at
 * once would each act on a list the other changed. They run one at a time per
 * Captain. Kept on globalThis so a plugin reload's new instance shares it.
 */

const shared = globalThis as typeof globalThis & {
  captainWriteLocks?: Map<string, Promise<unknown>>;
};
const LOCKS = (shared.captainWriteLocks ??= new Map<string, Promise<unknown>>());

/** Run `work` alone for this Captain, after every earlier call for it settles. */
export async function withCaptainLock<T>(captainId: string, work: () => Promise<T>): Promise<T> {
  const before = LOCKS.get(captainId) ?? Promise.resolve();
  const run = before.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  LOCKS.set(captainId, tail);
  try {
    return await run;
  } finally {
    if (LOCKS.get(captainId) === tail) LOCKS.delete(captainId);
  }
}
