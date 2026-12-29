/**
 * The Changes nav's sources: one inbox per forge account, and one list per
 * host from the placement table, never a host listing. What each read does
 * and stores; `keep-fresh.ts` says when. Checkouts are read three at a time
 * across every host.
 */
import { Effect } from "effect";
import type { Placement, Problem, WorkspaceValue } from "../core/change.ts";
import {
  accountTag,
  hostTag,
  MACHINE_ICONS_TAG,
  PAGE_SOURCES_TAG,
  threadTag,
} from "../core/ids.ts";
import {
  inboxRow,
  workspaceRows,
  type ChangeRow,
  type HostRows,
  type PageSources,
  type SourceRows,
} from "../core/review.ts";
import { CONNECTED_LOOKUP_MS } from "../core/deadlines.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { CHECKOUT_CONCURRENCY, type LocalReads } from "./local-read.ts";
import { checkoutId } from "./placement.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** How often the hosts with stored checkouts are checked against bb's machines. */
export const HOST_PRUNE_MS = 5 * 60_000;

/**
 * Every branch of a checkout as rows, from its last read and the stored pull
 * requests; `listed` keeps only branches with work, as the nav shows them.
 * A caller that already holds the checkout's read passes it as `workspace`.
 */
export function rowsOf(
  store: Store,
  placement: Pick<Placement, "hostId" | "path">,
  options: { listed?: boolean; workspace?: WorkspaceValue } = {},
): ChangeRow[] {
  const workspace = options.workspace ?? store.local(placement.hostId, placement.path).read?.value;
  if (!workspace) return [];
  return workspaceRows({
    hostId: placement.hostId,
    workspace,
    forgeOf: (key) => store.forge(key).read?.value ?? undefined,
    listed: options.listed ?? false,
  });
}

export const checkoutsOn = (store: Store, hostId: string) =>
  store.checkouts().filter((placement) => placement.hostId === hostId);

/** Those with a branch to list: every one but those whose last answer had none. */
const listed = (store: Store, checkouts: readonly Placement[]) =>
  checkouts.filter(({ hostId, path }) => store.gone(hostId, path) === null);

/**
 * A host's list from its checkouts' last reads: no read yet is pending; a
 * failed read keeps its rows. The host is offline only while bb reports it
 * disconnected, whatever a stored read last found; any other problem is its
 * checkout's alone.
 */
function hostRows(store: Store, hostId: string, connected: boolean): HostRows {
  const checkouts = listed(store, checkoutsOn(store, hostId));
  const facets = checkouts.map((placement) => store.local(placement.hostId, placement.path));
  const read = facets.flatMap((facet) => (facet.read ? [facet.read.at] : []));
  const host = checkouts[0]?.hostName ?? hostId;
  const problem: Problem | null =
    connected || checkouts.length === 0 ? null : { kind: "host-offline", host };
  // A stored offline is from before bb reconnected the host: its next read replaces it.
  const problems = problem
    ? []
    : checkouts.flatMap((placement, index) => {
        const facet = facets[index]!;
        return facet.problem && facet.problem.kind !== "host-offline"
          ? [{ path: placement.path, problem: facet.problem, at: facet.read?.at ?? null }]
          : [];
      });
  return {
    read:
      read.length === 0
        ? null
        : {
            rows: checkouts.flatMap((placement, index) => {
              const workspace = facets[index]?.read?.value;
              return workspace ? rowsOf(store, placement, { listed: true, workspace }) : [];
            }),
            at: Math.min(...read),
          },
    problem,
    checkouts: problems,
  };
}

/** How long a read of bb's machine icons may take before it is given up. */
const MACHINE_ICON_MS = 10_000;
/** How long bb's machine icons are kept before the list reads them again; a machine's kind and OS rarely change. */
const MACHINE_ICON_TTL_MS = 5 * 60_000;

export function createReviewSources(deps: {
  store: Store;
  sites: ForgeSites;
  local: LocalReads;
  share: Share;
  invalidate: (tags: readonly string[]) => void;
  now: () => number;
  /** The ids of every machine bb has, connected or not. */
  knownHosts: Effect.Effect<readonly string[], unknown>;
  /** bb's icon for each machine it has (its kind and operating system), by id. */
  machineIcons: Effect.Effect<ReadonlyMap<string, string>, unknown>;
}) {
  const { store } = deps;
  /** Accounts whose inbox was asked for, so a header can find a pull request in one. */
  const logins = new Set<string>();

  /**
   * Read one account's inbox now, keeping its last rows on failure. One at a time per account. `offline`
   * names the account's host while bb has it disconnected: that is recorded
   * and nothing is asked. `entries` is null when there was no answer; `gone`
   * are the Changes listed before and no longer.
   */
  const readInbox = (login: string, offline: string | null) =>
    Effect.gen(function* () {
      logins.add(login);
      const before = store.inbox(login).read;
      const put = (next: SourceRows) => {
        if (store.setInbox(login, next)) deps.invalidate([accountTag(login)]);
      };
      const refused = (problem: Problem) => {
        put({ read: before, problem });
        return { entries: null, gone: [], problem, pausedUntil: null };
      };
      if (offline !== null) return refused({ kind: "host-offline", host: offline });
      const answer = yield* deps.sites.inbox(login, store.checkouts()).pipe(Effect.result);
      if (answer._tag === "Failure") return refused(answer.failure.problem);
      const { entries, pausedUntil } = answer.success;
      const rows = entries.map(inboxRow);
      put({ read: { rows, at: deps.now() }, problem: null });
      const listed = new Set(rows.map((row) => row.key));
      const gone = (before?.rows ?? []).flatMap((row) => (listed.has(row.key) ? [] : [row.key]));
      return { entries, gone, problem: null, pausedUntil };
    });

  const accountsNow = () => {
    const checkouts = store.checkouts();
    return {
      accounts: deps.sites
        .cachedAccounts(checkouts)
        .map(({ login, active }) => ({ login, active })),
      accountsPending: deps.sites.accountsPending(checkouts),
      accountFailures: deps.sites.accountFailures(checkouts),
    };
  };
  /** The accounts as the page was last told, so it hears of a move whoever's read found it, and only then. */
  let told: string | null = null;
  const tellAccounts = () => {
    const now = JSON.stringify(accountsNow());
    if (told !== null && told !== now) deps.invalidate([PAGE_SOURCES_TAG]);
    told = now;
  };

  /** Ask which accounts are signed in where it was not asked lately, telling the page as each answers. */
  const probe = Effect.suspend(() =>
    deps.share(
      "probe-hosts",
      Effect.gen(function* () {
        const tell = Effect.sync(tellAccounts);
        // Again for a machine whose first checkout came meanwhile: its accounts are awaited too.
        do yield* deps.sites.probeSites(store.checkouts(), tell);
        while (deps.sites.accountsPending(store.checkouts()));
        yield* tell;
      }),
    ),
  );

  /** The list's Retry on a failed read of who is signed in. */
  const retrySignIns = Effect.suspend(() =>
    deps.sites.retryFailed(store.checkouts(), Effect.sync(tellAccounts)),
  );

  /** Ask the machines that were away or failed when last asked, telling the page what changed. */
  const probeAway = Effect.suspend(() =>
    deps.sites.probeAway(store.checkouts(), Effect.sync(tellAccounts)),
  );

  /** Forgets a machine bb removed, so it is no longer listed or asked. */
  const forgetHost = (hostId: string) => {
    deps.local.invalidateHost?.(hostId);
    const { threads, rows } = store.forgetHost(hostId, deps.now());
    if (rows > 0) deps.invalidate([PAGE_SOURCES_TAG, hostTag(hostId), ...threads.map(threadTag)]);
    return rows;
  };

  /** bb's icon for each machine, by id, from its last answer; read apart from the rows. */
  let icons: ReadonlyMap<string, string> = new Map();
  let iconsReadAt = Number.NEGATIVE_INFINITY;
  /**
   * Reads bb's machine icons again, and tells the list when one changed. A
   * failed or slow answer keeps the icons it had.
   */
  const readIcons = deps.share(
    "machine-icons",
    Effect.gen(function* () {
      iconsReadAt = deps.now();
      const next = yield* deps.machineIcons.pipe(
        Effect.timeout(MACHINE_ICON_MS),
        Effect.orElseSucceed(() => null),
      );
      if (!next) return;
      const changed =
        next.size !== icons.size || [...next].some(([id, icon]) => icons.get(id) !== icon);
      icons = next;
      if (changed) deps.invalidate([MACHINE_ICONS_TAG]);
    }),
  );

  /** The placement table's hosts, each with bb's icon for it once bb has said. */
  const checkoutHostsOf = () => {
    const hosts = new Map<
      string,
      {
        hostId: string;
        name: string;
        icon?: string;
        checkouts: { path: string; repo: string | null; unread?: true }[];
      }
    >();
    for (const each of listed(store, store.checkouts())) {
      const icon = icons.get(each.hostId);
      const host = hosts.get(each.hostId) ?? {
        hostId: each.hostId,
        name: each.hostName,
        ...(icon ? { icon } : {}),
        checkouts: [],
      };
      hosts.set(each.hostId, host);
      if (host.checkouts.some((checkout) => checkout.path === each.path)) continue;
      const { read } = store.local(each.hostId, each.path);
      const github = read?.value.github;
      host.checkouts.push({
        path: each.path,
        repo: github ? `${github.repo.owner}/${github.repo.name}` : null,
        ...(read ? {} : { unread: true }),
      });
    }
    return { hosts: [...hosts.values()] };
  };

  let pruneAttemptAt = Number.NEGATIVE_INFINITY;
  /**
   * Forgets every stored host bb no longer lists. A failed call or an empty
   * list says nothing about the machines, so then nothing is forgotten; an
   * offline machine is still listed, so it stays.
   */
  const pruneRemovedHosts = deps.share(
    "prune-hosts",
    Effect.gen(function* () {
      pruneAttemptAt = deps.now();
      const known = yield* deps.knownHosts.pipe(Effect.orElseSucceed(() => []));
      if (known.length === 0) return 0;
      const live = new Set(known);
      let rows = 0;
      const forgotten: string[] = [];
      for (const hostId of store.hostIds()) {
        if (live.has(hostId)) continue;
        rows += forgetHost(hostId);
        forgotten.push(hostId);
      }
      if (rows > 0)
        yield* Effect.logInfo(
          `Forgot ${rows} stored rows of machines bb removed: ${forgotten.join(", ")}.`,
        );
      return rows;
    }),
  );
  const pruneWhenDue = Effect.suspend(() =>
    deps.now() - pruneAttemptAt < HOST_PRUNE_MS ? Effect.void : Effect.asVoid(pruneRemovedHosts),
  );

  return {
    /**
     * The hosts the placement table has checkouts on, and the currently cached
     * accounts. Stale server and host probes refresh in the background so the
     * Review page never stalls on cold `gh auth status`.
     */
    pageSources: () =>
      Effect.gen(function* () {
        const checkouts = store.checkouts();
        tellAccounts();
        const signedIn = accountsNow();
        yield* Effect.forkDetach(probe);
        yield* Effect.forkDetach(pruneWhenDue);
        const names = new Map<string, string>();
        for (const each of listed(store, checkouts)) names.set(each.hostId, each.hostName);
        return {
          hosts: [...names].map(([hostId, name]) => ({ hostId, name })),
          ...signedIn,
        } satisfies PageSources;
      }),
    inbox(keys: readonly string[]): Record<string, SourceRows> {
      for (const login of keys) logins.add(login);
      return Object.fromEntries(keys.map((login) => [login, store.inbox(login)]));
    },
    readInbox,
    probe,
    probeAway,
    retrySignIns,
    /** The accounts known to be signed in, and where. */
    accounts: () => deps.sites.cachedAccounts(store.checkouts()),
    /**
     * The hosts the placement table has checkouts on, without asking any of
     * them, at once. Each carries bb's icon for it once bb has said: the icons
     * are read in the background when due, and the list is told when one
     * changes, so a slow machine list never holds the rows.
     */
    checkoutHosts: () =>
      Effect.gen(function* () {
        if (deps.now() - iconsReadAt >= MACHINE_ICON_TTL_MS) yield* Effect.forkDetach(readIcons);
        return checkoutHostsOf();
      }),
    hostChanges: (keys: readonly string[]) =>
      Effect.forEach(
        keys,
        (hostId) =>
          deps.local.connected(hostId).pipe(
            Effect.timeout(CONNECTED_LOOKUP_MS),
            Effect.orElseSucceed(() => true),
            Effect.map((connected) => [hostId, hostRows(store, hostId, connected)] as const),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((entries): Record<string, HostRows> => Object.fromEntries(entries))),
    /**
     * The list's Retry: read the host's checkouts that have a problem now, back-off
     * or not, as many at once as there are shared permits, so one slow checkout
     * holds up none of the others and another host's Retry still takes a permit
     * between this host's waves. A checkout whose Retry is already queued or running
     * is joined, not read again; each press picks the checkouts troubled at that moment.
     */
    retryHost: (hostId: string) =>
      Effect.suspend(() => {
        deps.local.invalidateHost?.(hostId);
        return Effect.forEach(
          listed(store, checkoutsOn(store, hostId)).filter(
            (each) => store.local(each.hostId, each.path).problem !== null,
          ),
          (each) =>
            deps.share(
              `retry-checkout:${checkoutId(each)}`,
              deps.local.withCheckoutPermit(deps.local.readCheckout(each, { retry: true })),
            ),
          { concurrency: CHECKOUT_CONCURRENCY, discard: true },
        );
      }),
    forgetHost,
    pruneRemovedHosts,
    pruneWhenDue,
    /** The pull request row any asked-for inbox holds for the Change. */
    inboxRow(key: string): ChangeRow | null {
      for (const login of logins)
        for (const row of store.inbox(login).read?.rows ?? []) if (row.key === key) return row;
      return null;
    },
  };
}
