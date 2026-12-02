// A Web Locks stand-in for tests: one origin's lock manager that a test can make forget a page, as closing the page
// does. saver.ts holds one lock per page for the page's life and takes an exclusive one to adopt drafts.

type Grant = (lock: { name: string }) => unknown;

export interface FakeLocks {
  request(name: string, a: Grant | object, b?: Grant): Promise<unknown>;
  query(): Promise<{ held: { name: string }[]; pending: never[] }>;
  /** Releases a held lock, as the browser does when the page holding it goes away. */
  release(name: string): void;
}

export function fakeLocks(): FakeLocks {
  const held = new Map<string, () => void>();
  const queue = new Map<string, Promise<void>>();
  return {
    request(name, a, b) {
      const grant = (typeof a === "function" ? a : b) as Grant;
      let release!: () => void;
      const gone = new Promise<undefined>((r) => (release = () => r(undefined)));
      const granted = (queue.get(name) ?? Promise.resolve()).then(async () => {
        held.set(name, release);
        try {
          return await Promise.race([Promise.resolve(grant({ name })), gone]);
        } finally {
          if (held.get(name) === release) held.delete(name);
        }
      });
      queue.set(
        name,
        granted.then(
          () => undefined,
          () => undefined,
        ),
      );
      return granted;
    },
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })), pending: [] }),
    release: (name) => {
      // Gone at once, as a closed page's locks are by the time any other page runs again.
      const r = held.get(name);
      held.delete(name);
      r?.();
    },
  };
}
