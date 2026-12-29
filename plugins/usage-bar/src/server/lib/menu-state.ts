import { READING_ANTIGRAVITY } from "./antigravity.ts";
import {
  type AccountExtras,
  ENDPOINT_FIELDS,
  type ExtrasUpdate,
  NO_EXTRAS,
  REFUSED_EXTRAS,
} from "./extras.ts";
import type { MenuAccount, MenuProvider, MenuSnapshot } from "./pool.ts";
import { menuBarPick } from "./smallest-scope.ts";
import type { Source } from "./sources.ts";

/** A kept field expires after six 5-minute passes in a row that did not answer it. */
const KEPT_MS = 30 * 60_000;

/** One account's extras. `readAt` is when an endpoint last answered each field. */
interface Observed {
  value: Partial<AccountExtras>;
  readAt: Partial<Record<(typeof ENDPOINT_FIELDS)[number], number>>;
}

/** Keeps each field the update left unread until it is refused or expires. */
function observe(kept: Observed | undefined, update: ExtrasUpdate, now: number): Observed {
  const { refused = [], ...fields } = update;
  const value = { ...kept?.value, ...fields };
  const readAt = { ...kept?.readAt };
  for (const field of ENDPOINT_FIELDS) {
    if (fields[field] !== undefined) readAt[field] = now;
    else if (refused.includes(field) || now - (readAt[field] ?? now) >= KEPT_MS) {
      delete value[field];
      // The notice came with the reset credits.
      if (field === "resetCredits") value.resetNotice = fields.resetNotice ?? null;
    }
  }
  return { value, readAt };
}

/** The providers a source covers, before the first one answers which have accounts. */
const UNREAD: MenuProvider[] = [
  { id: "codex", name: "Codex", accounts: [] },
  { id: "claude", name: "Claude", accounts: [] },
];

/** Whether each provider last had an account. A provider that never answered is missing. */
export type LastHad = Partial<Record<MenuProvider["id"], boolean>>;

/** Names what an ended read left unknown. Web resets stand in for Claude's own. */
function extrasError(value: Partial<AccountExtras>): string | null {
  const unread = [
    ...(value.resetCredits === undefined && !value.webResetCredits ? ["limit resets"] : []),
    ...(value.extraUsage === undefined ? ["extra usage"] : []),
  ];
  return unread.length > 0 ? `Couldn't read ${unread.join(" or ")}` : null;
}

/**
 * Own account-scoped observations and serialize background/manual extras refreshes.
 * `lastHad` is what an earlier run learned, and `remember` hears each change to it.
 */
export function createMenuState(
  signal: AbortSignal,
  changed: () => void,
  now = Date.now,
  lastHad: LastHad = {},
  remember: (lastHad: LastHad) => void = () => {},
) {
  let source: Source | null = null;
  /** Read from its own CLI, so a Codex or Claude failure never hides or resets it. */
  let antigravity: MenuProvider | null = READING_ANTIGRAVITY;
  let identity = "";
  let generation = 0;
  let error: string | null = null;
  let at: number | null = null;
  let running: Promise<void> | null = null;
  let queued = false;
  let publication = 0;
  let forcedPublication: Promise<void> | null = null;
  /** Accounts whose extras read has ended at least once, even if it learned nothing. */
  const extras = new Map<string, Observed>();
  let announcing = false;
  /** Extras that land in the same turn go out in one menu. */
  const announce = () => {
    if (announcing) return;
    announcing = true;
    queueMicrotask(() => {
      announcing = false;
      if (!signal.aborted) changed();
    });
  };
  /** A provider sent without accounts has not answered, so it changes nothing. */
  const learn = (ids: MenuProvider["id"][], providers: MenuProvider[]) => {
    const next = { ...lastHad };
    for (const id of ids) {
      const provider = providers.find((candidate) => candidate.id === id);
      if (provider?.accounts.length !== 0) next[id] = provider !== undefined;
    }
    if (ids.every((id) => next[id] === lastHad[id])) return;
    lastHad = next;
    remember(next);
  };
  const accountExtras = (account: MenuAccount) => {
    if (account.status === "disabled") return NO_EXTRAS;
    const value = extras.get(account.id)?.value;
    if (!value) return { ...NO_EXTRAS, extrasReading: true as const };
    const failure = extrasError(value);
    return { ...NO_EXTRAS, ...value, ...(failure !== null && { extrasError: failure }) };
  };
  const state = {
    publish(read: () => Promise<Source>, force = false): Promise<void> {
      // Opening a menu or polling cannot supersede an explicit Refresh.
      if (forcedPublication) return forcedPublication;
      const version = ++publication;
      const request = (async () => {
        try {
          const next = await read();
          if (signal.aborted || version !== publication) return;
          state.setSource(next);
        } catch {
          if (signal.aborted || version !== publication) return;
          state.failed();
        }
        if (force) await state.refresh(true);
        else void state.refresh();
      })();
      if (!force) return request;
      forcedPublication = request.finally(() => {
        forcedPublication = null;
      });
      return forcedPublication;
    },
    get source() {
      return source;
    },
    /** Antigravity has no extras, so it skips the account-scoped extras state. */
    setAntigravity(next: MenuProvider | null) {
      learn(["antigravity"], next ? [next] : []);
      if (next === antigravity) return;
      antigravity = next;
      changed();
    },
    snapshot(): MenuSnapshot {
      const providers: MenuProvider[] =
        source?.providers ??
        (error === null ? UNREAD.map((provider) => ({ ...provider, reading: true })) : UNREAD);
      return {
        error,
        providers: [...providers, ...(antigravity ? [antigravity] : [])]
          // Without a reading, only a provider that may have an account gets an item.
          .filter(({ id, accounts }) => accounts.length > 0 || lastHad[id] !== false)
          .map((provider) => {
            // Extras are keyed by source account id, which an Antigravity id could collide with.
            const own = provider === antigravity;
            return Object.assign({}, provider, {
              error: provider.error ?? (own ? null : error),
              accounts: provider.accounts.map((account) =>
                Object.assign({}, account, own ? NO_EXTRAS : accountExtras(account), {
                  menuBar: menuBarPick(provider.id, account.windows),
                }),
              ),
            });
          }),
      };
    },
    setSource(next: Source) {
      const key = JSON.stringify([
        next.kind,
        // A provider that could not be read has no accounts, so it changes no other's extras.
        next.providers
          .filter((provider) => provider.accounts.length > 0)
          .map((provider) => [
            provider.id,
            provider.accounts.map((account) => [
              account.id,
              account.identity,
              account.status === "disabled",
            ]),
          ]),
      ]);
      if (key !== identity) {
        identity = key;
        generation++;
        extras.clear();
        at = null;
        if (running) queued = true;
      }
      source = next;
      error = null;
      learn(["codex", "claude"], next.providers);
      changed();
    },
    failed() {
      error = source ? "Couldn't refresh usage. Showing the last reading." : "Couldn't read usage.";
      changed();
    },
    refresh(force = false): Promise<void> {
      if (signal.aborted || !source) return Promise.resolve();
      if (running) {
        if (force) queued = true;
        return running;
      }
      if (!force && at !== null && now() - at < 300_000) return Promise.resolve();
      running = (async () => {
        try {
          let fresh = force;
          do {
            queued = false;
            const current = source!;
            const version = generation;
            let readExtras: ReturnType<Source["extras"]>;
            try {
              readExtras = current.extras(fresh);
            } catch {
              readExtras = async () => REFUSED_EXTRAS;
            }
            await Promise.all(
              current.providers.flatMap((provider) =>
                provider.accounts
                  .filter((account) => account.status !== "disabled")
                  .map(async (account) => {
                    let result: ExtrasUpdate;
                    try {
                      result = await readExtras(provider.id, account.id);
                    } catch {
                      result = REFUSED_EXTRAS;
                    }
                    if (signal.aborted || version !== generation) return;
                    const before = JSON.stringify(accountExtras(account));
                    extras.set(account.id, observe(extras.get(account.id), result, now()));
                    // A slow account must not hold back this one.
                    if (JSON.stringify(accountExtras(account)) !== before) announce();
                  }),
              ),
            );
            // Align with the reader caches, which start when observations finish.
            at = now();
            fresh = queued;
          } while (queued && !signal.aborted);
        } finally {
          // Clear in the same turn as the loop finishes. A later microtask must
          // start a new pass instead of queuing work onto a completed operation.
          running = null;
        }
      })();
      return running;
    },
  };
  return state;
}
