/**
 * The Changes nav's sources: each forge account's inbox and each host's
 * checkouts, as independent keyed reads. Hosts come only from
 * `pageSources`, which the server's placement table fills; nothing here lists
 * hosts any other way. A host still being read blocks nothing: its rows are
 * simply absent, and the nav says it is still reading.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useShownFailure } from "./hooks.ts";
import { describeProblem, type Problem } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import {
  filterOf,
  mergeChanges,
  type ChangeRow,
  type CheckoutProblem,
  type Filter,
  type NavRow,
  type PageSources,
  type SourceRows,
} from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { sameArray } from "../review-model.ts";

// ── Small stores shared by the sidebar and the page ────────────────────

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const ACCOUNT_KEY = "source-control:review-account";

function storedAccount(): string | null {
  try {
    return globalThis.localStorage?.getItem(ACCOUNT_KEY) ?? null;
  } catch {
    return null;
  }
}

/** The account the nav lists, or null for all of them. Kept on this device. */
const accountChoice = store<string | null>(storedAccount());

export function chooseAccount(login: string | null): void {
  accountChoice.set(login);
  try {
    if (login === null) globalThis.localStorage?.removeItem(ACCOUNT_KEY);
    else globalThis.localStorage?.setItem(ACCOUNT_KEY, login);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
}

export function useAccountChoice(): string | null {
  return useSyncExternalStore(accountChoice.subscribe, accountChoice.get, accountChoice.get);
}

const NO_HOSTS: ReadonlySet<string> = new Set();
/** Hosts the reader stopped waiting for, for this page's life. */
const stoppedHosts = store<ReadonlySet<string>>(NO_HOSTS);

export function stopHost(hostId: string): void {
  stoppedHosts.set(new Set([...stoppedHosts.get(), hostId]));
}

export function resumeHost(hostId: string): void {
  const next = new Set(stoppedHosts.get());
  next.delete(hostId);
  stoppedHosts.set(next);
}

export function useStoppedHosts(): ReadonlySet<string> {
  return useSyncExternalStore(stoppedHosts.subscribe, stoppedHosts.get, stoppedHosts.get);
}

const filterChoice = store<Filter>("all");
/** Chooses the list filter by id; an id the list no longer has chooses All. */
export const chooseFilter = (id: string) => filterChoice.set(filterOf(id));
export function useFilter(): Filter {
  return useSyncExternalStore(filterChoice.subscribe, filterChoice.get, filterChoice.get);
}

// The nav, queue and phone drawer are separate mounts of the same list. Keep a
// search when moving between them, without writing work-in-progress text to disk.
const search = store("");
export const searchChanges = search.set;

/** Only for tests: every store back to its first value. */
export function resetNavStores(): void {
  accountChoice.set(null);
  stoppedHosts.set(NO_HOSTS);
  filterChoice.set("all");
  searchChanges("");
  listShown.set(false);
}

// ── Sources ────────────────────────────────────────────────────────────

export type SourceStatus =
  /** Nothing read yet. */
  | "pending"
  | "ready"
  /** Read once; the latest attempt failed, so its rows are the last read. */
  | "stale"
  /** Never read, and failing. */
  | "failed";

export type SourceState = {
  id: string;
  /** `accounts`: a place whose read of who is signed in failed, so its accounts are unknown. */
  kind: "host" | "account" | "accounts";
  name: string;
  status: SourceStatus;
  /** The source's own problem: an account's read, or a host bb reports disconnected. */
  problem: Problem | null;
  /** A host's checkouts whose last read hit a problem; the rest of the host is current. */
  checkouts: readonly CheckoutProblem[];
  at: number | null;
};

const NO_ROWS: readonly ChangeRow[] = Object.freeze([]);
const NO_CHECKOUTS: readonly CheckoutProblem[] = Object.freeze([]);

/** Whether a source has rows, and whether its last read hit a problem. */
function statusOf(read: { at: number } | null | undefined, troubled: boolean): SourceStatus {
  if (!read && !troubled) return "pending";
  if (!read) return "failed";
  return troubled ? "stale" : "ready";
}
// A rejected RPC ends the pending state. It says nothing
// about the availability of the checkout itself, so retry the read directly.
function readFailure(detail: string | null): Problem | null {
  return detail === null ? null : { kind: "failed", site: "bb", detail };
}
class ArrayInterner<T> {
  private kept: readonly T[] = [];

  intern(next: readonly T[]): readonly T[] {
    return (this.kept = sameArray(this.kept, next));
  }
}

/** The same array as last time when every element is the same: rows keep their identity without an extra render. */
function useSameArray<T>(next: readonly T[]): readonly T[] {
  const [interner] = useState(() => new ArrayInterner<T>());
  return interner.intern(next);
}

export type ChangeSources = {
  sources: PageSources | undefined;
  sourcesError: string | null;
  sourcesFetching: boolean;
  /** Something has not answered for the first time, so rows may be missing. */
  pending: boolean;
  retrySources(): void;
  states: readonly SourceState[];
  /** Hosts the reader stopped, still known to the placement table. */
  stopped: readonly { hostId: string; name: string }[];
  rowSets: readonly (readonly ChangeRow[])[];
  /** Hosts and accounts whose Retry is still reading. */
  retrying: Pick<ReadonlySet<string>, "has">;
  /** The source's Retry: the server reads it again, then its rows are read. */
  refetch(state: SourceState): Promise<void>;
};

/** What the reader is told of an `accounts` source, and why. */
export const accountsTrouble = ({ name, problem }: SourceState) =>
  `Couldn’t read ${name}.${problem ? ` ${describeProblem(problem)}` : ""}`;

const NO_STATES: readonly SourceState[] = [];
const NO_ROW_SETS: readonly (readonly ChangeRow[])[] = [];

/** Whether this window has shown the list yet: the navigation badge waits for it. */
const listShown = store(false);

const NOTHING = () => null;
/** Distinct Changes the reader is asked to review, across the accounts. */
const askedCount = (inboxes: Record<string, SourceRows>) =>
  new Set(
    Object.values(inboxes).flatMap(({ read }) =>
      (read?.rows ?? []).flatMap((row) => (row.asked ? [row.key] : [])),
    ),
  ).size;
/**
 * Keeps the list's rows current in this window while the page is closed, so
 * opening it draws them at once and none move a moment later. Stored rows
 * only: the server reads GitHub and the checkouts on its own schedule. For a
 * component that is always on screen; returns how many Changes wait for the
 * reader's review, so a refresh that leaves the count alone redraws nothing.
 */
export function useWarmList(): number {
  const page = useRpcQuery({ contract: sourceControlContract, method: "pageSources", input: {} });
  const shown = useSyncExternalStore(listShown.subscribe, listShown.get, listShown.get);
  const logins = useMemo(() => page.data?.accounts.map(({ login }) => login) ?? [], [page.data]);
  const hostIds = useMemo(() => page.data?.hosts.map(({ hostId }) => hostId) ?? [], [page.data]);
  const inbox = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "inbox",
    keys: logins,
    enabled: logins.length > 0,
    select: askedCount,
  });
  // Held, not drawn: a checkout that moves redraws nothing here.
  useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "hostChanges",
    keys: hostIds,
    enabled: hostIds.length > 0,
    select: NOTHING,
  });
  return shown ? (inbox.data ?? 0) : 0;
}

/** The longest the list waits to draw every source's stored rows at once. */
const FIRST_ROWS_MS = 400;
/**
 * Whether the first stored rows are still on their way from bb's server, as
 * just after the browser loaded. They come in two answers a moment apart, and
 * drawing the first would move its rows when the second lands.
 */
function useFirstRows(asked: boolean, waiting: boolean): boolean {
  const [drawn, setDrawn] = useState(asked && !waiting);
  if (!drawn && asked && !waiting) setDrawn(true);
  useEffect(() => {
    if (!asked || drawn) return;
    const timer = setTimeout(() => setDrawn(true), FIRST_ROWS_MS);
    return () => clearTimeout(timer);
  }, [asked, drawn]);
  return asked && waiting && !drawn;
}

/**
 * Keeps the accounts last listed while a server that just restarted asks
 * again who is signed in, and while a place cannot say: rows on screen stay.
 */
class SettledSources {
  /** Undefined until an answer said who is signed in, nobody included. */
  private accounts: PageSources["accounts"] | undefined;

  current(next: PageSources | undefined): PageSources | undefined {
    if (!next) return next;
    const whole = !next.accountsPending && next.accountFailures.length === 0;
    const kept = whole ? undefined : this.accounts;
    const listed = new Set(kept?.map(({ login }) => login));
    const accounts = [...(kept ?? []), ...next.accounts.filter(({ login }) => !listed.has(login))];
    const accountsPending = next.accountsPending && kept === undefined;
    // A failed read that lists nobody says nothing: the next one is still a first answer.
    if (whole || (!next.accountsPending && accounts.length > 0)) this.accounts = accounts;
    return { ...next, accounts, accountsPending };
  }
}

function useSettledSources(data: PageSources | undefined): PageSources | undefined {
  const [settled] = useState(() => new SettledSources());
  return useMemo(() => settled.current(data), [settled, data]);
}

/** Whether something has not answered for the first time; what failed has. */
const anyPending = (
  sources: PageSources | undefined,
  failed: boolean,
  states: readonly SourceState[],
) =>
  (sources ? sources.accountsPending : !failed) ||
  states.some((state) => state.status === "pending");

/** Each source being retried, with the read to wait for once its Retry call ended. */
type Retrying = ReadonlyMap<string, SourceState["kind"] | null>;
const NOT_RETRYING: Retrying = new Map();
const stillRetrying = (
  retrying: Retrying,
  reads: Record<SourceState["kind"], { isFetching: boolean }>,
): Retrying => new Map([...retrying].filter(([, read]) => read === null || reads[read].isFetching));

export function useChangeSources(): ChangeSources {
  // Held open for the server, which reads more often while a list is on screen.
  useRpcQuery({ contract: sourceControlContract, method: "reviewPageOpen", input: {} });
  useEffect(() => listShown.set(true), []);
  const page = useRpcQuery({ contract: sourceControlContract, method: "pageSources", input: {} });
  const choice = useAccountChoice();
  const stopped = useStoppedHosts();
  const sources = useSettledSources(page.data);
  const accounts = sources?.accounts;
  const hosts = sources?.hosts;
  const failures = sources?.accountFailures;
  const logins = useMemo(() => {
    const all = (accounts ?? []).map((account) => account.login);
    // A chosen account that is gone falls back to all of them.
    return choice !== null && all.includes(choice) ? [choice] : all;
  }, [accounts, choice]);
  const hostIds = useMemo(
    () => (hosts ?? []).map((host) => host.hostId).filter((id) => !stopped.has(id)),
    [hosts, stopped],
  );
  const inbox = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "inbox",
    keys: logins,
    enabled: logins.length > 0,
  });
  const local = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "hostChanges",
    keys: hostIds,
    enabled: hostIds.length > 0,
  });
  // Kept through a Retry, which marks the source it reads.
  const inboxError = useShownFailure(inbox, logins.join("\n") || null, !inbox.isFetching);
  const localError = useShownFailure(local, hostIds.join("\n") || null, !local.isFetching);
  const arriving = useFirstRows(
    page.data !== undefined,
    (!inboxError && logins.some((login) => !inbox.data?.[login])) ||
      (!localError && hostIds.some((id) => !local.data?.[id])),
  );
  const rowSets = useSameArray([
    ...logins.map((login) => inbox.data?.[login]?.read?.rows ?? NO_ROWS),
    ...hostIds.map((id) => local.data?.[id]?.read?.rows ?? NO_ROWS),
  ]);
  const states = useMemo<SourceState[]>(() => {
    const name = new Map((hosts ?? []).map((host) => [host.hostId, host.name]));
    const accountFailure = readFailure(inboxError);
    const hostFailure = readFailure(localError);
    return [
      ...(failures ?? [])
        .filter((each) => each.hostId === null || !stopped.has(each.hostId))
        .map((each) => ({
          id: `accounts:${each.hostId ?? ""}`,
          kind: "accounts" as const,
          name: `GitHub accounts on ${each.name}`,
          status: "failed" as const,
          problem: each.problem,
          checkouts: NO_CHECKOUTS,
          at: null,
        })),
      ...logins.map((login) => {
        const source = inbox.data?.[login];
        const problem = source?.problem ?? accountFailure;
        return {
          id: login,
          kind: "account" as const,
          name: login,
          status: statusOf(source?.read, Boolean(problem)),
          problem,
          checkouts: NO_CHECKOUTS,
          at: source?.read?.at ?? null,
        };
      }),
      ...hostIds.map((id) => {
        const source = local.data?.[id];
        const problem = source?.problem ?? hostFailure;
        return {
          id,
          kind: "host" as const,
          name: name.get(id) ?? id,
          status: statusOf(source?.read, Boolean(problem || source?.checkouts.length)),
          problem,
          checkouts: source?.checkouts ?? NO_CHECKOUTS,
          at: source?.read?.at ?? null,
        };
      }),
    ];
  }, [failures, stopped, logins, hostIds, hosts, inbox.data, local.data, inboxError, localError]);
  const stoppedList = useMemo(
    () => (hosts ?? []).filter((host) => stopped.has(host.hostId)),
    [hosts, stopped],
  );
  const retryHost = useRpcMutation({ contract: sourceControlContract, method: "retryHost" });
  const retryAccount = useRpcMutation({ contract: sourceControlContract, method: "retryAccount" });
  const retrySignIns = useRpcMutation({ contract: sourceControlContract, method: "retrySignIns" });
  const all = {
    states,
    page,
    local,
    inbox,
    localError,
    inboxError,
    retryHost,
    retryAccount,
    retrySignIns,
  };
  const latest = useRef(all);
  useLayoutEffect(() => {
    latest.current = all;
  });
  const [retrying, setRetrying] = useState(NOT_RETRYING);
  const left = stillRetrying(retrying, { accounts: page, account: inbox, host: local });
  if (left.size < retrying.size) setRetrying(left);
  // Retry has the server read the source again, then reads what it found. It is trying until both
  // ended, also when the server's notice of new rows started that read before the call returned.
  // After a failed call to bb itself, it makes only that call again.
  const refetch = useCallback(async ({ kind, id }: SourceState) => {
    const now = () => latest.current;
    // One ask covers every place whose accounts are unknown.
    const ids =
      kind === "accounts"
        ? now().states.flatMap((state) => (state.kind === kind ? [state.id] : []))
        : [id];
    const mark = (read: typeof kind | null) =>
      setRetrying((before) => new Map([...before, ...ids.map((each) => [each, read] as const)]));
    mark(null);
    try {
      if (kind === "accounts") await now().retrySignIns.mutate({});
      else if (kind === "account" && !now().inboxError)
        await now().retryAccount.mutate({ login: id });
      else if (kind === "host" && !now().localError) await now().retryHost.mutate({ hostId: id });
    } catch {
      // The read below shows what is known now.
    }
    if (kind === "accounts") await now().page.refetch();
    else await now()[kind === "host" ? "local" : "inbox"].refetchKeys([id]);
    mark(kind);
  }, []);
  return {
    // Unknown until its rows can be drawn with it.
    sources: arriving ? undefined : sources,
    sourcesError: page.error?.message ?? null,
    sourcesFetching: page.isFetching,
    pending: anyPending(sources, page.error !== null, states),
    retrySources: () => void page.refetch(),
    states: arriving ? NO_STATES : states,
    stopped: stoppedList,
    rowSets: arriving ? NO_ROW_SETS : rowSets,
    retrying,
    refetch,
  };
}

// ── Rows with a stable identity ────────────────────────────────────────

/**
 * Merging builds new row objects. A row equal to the last merge's keeps its
 * old object, so a memoized row redraws only when what it shows changed.
 */
/** Keeps each row's object while its contents stay the same. */
class RowInterner {
  private rows = new Map<ChangeKey, { json: string; row: NavRow }>();
  private next = new Map<ChangeKey, { json: string; row: NavRow }>();

  begin(): void {
    this.next = new Map();
  }

  stable(row: NavRow): NavRow {
    const seen = this.next.get(row.key);
    if (seen) return seen.row;
    const json = JSON.stringify(row);
    const old = this.rows.get(row.key);
    const entry = old && old.json === json ? old : { json, row };
    this.next.set(row.key, entry);
    return entry.row;
  }

  end(liveKeys?: ReadonlySet<ChangeKey>): void {
    // Keep entries a filter hides while they still exist in rowSets; evict removed rows.
    for (const [key, entry] of this.rows) {
      if (!this.next.has(key) && (!liveKeys || liveKeys.has(key))) {
        this.next.set(key, entry);
      }
    }
    this.rows = this.next;
  }
}

export function useMergedChanges(rowSets: readonly (readonly ChangeRow[])[], filter: Filter) {
  const [interner] = useState(() => new RowInterner());
  return useMemo(() => {
    const merged = mergeChanges(rowSets, filter);
    const liveKeys = new Set<ChangeKey>();
    for (const set of rowSets) for (const row of set) liveKeys.add(row.key);
    interner.begin();
    const stable = (row: NavRow) => interner.stable(row);
    const shelves = merged.shelves.map((shelf) => ({
      ...shelf,
      groups: shelf.groups.map((group) =>
        "rows" in group ? { id: group.id, rows: group.rows.map(stable) } : stable(group),
      ),
    }));
    const order = merged.order.map(stable);
    interner.end(liveKeys);
    return { shelves, counts: merged.counts, order };
  }, [rowSets, filter, interner]);
}

/** Allow combinations such as "calendar @maya", "#28", or "feature/ sync". */
function matchesSearch(row: NavRow, terms: readonly string[]) {
  const text = [
    row.repo,
    row.title,
    row.branch,
    row.author && `@${row.author}`,
    row.number !== null ? `#${row.number}` : "",
    row.line,
    ...row.chips.map((chip) => chip.label),
  ]
    .join("\n")
    .toLowerCase();
  return terms.every((term) => text.includes(term));
}

/** Search the merged rows exactly once, preserving stack membership and source order. */
export function useChangeList() {
  const sources = useChangeSources();
  const filter = useFilter();
  const merged = useMergedChanges(sources.rowSets, filter);
  const query = useSyncExternalStore(search.subscribe, search.get, search.get);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!needle) return merged;
    const terms = needle.split(/\s+/);
    const order = merged.order.filter((row) => matchesSearch(row, terms));
    const keep = new Set(order);
    const shelves = merged.shelves.flatMap((shelf) => {
      const groups: typeof shelf.groups = [];
      let count = 0;
      for (const group of shelf.groups) {
        if ("rows" in group) {
          const rows = group.rows.filter((row) => keep.has(row));
          if (rows.length) groups.push({ ...group, rows });
          count += rows.length;
        } else if (keep.has(group)) {
          groups.push(group);
          count++;
        }
      }
      return count ? [{ ...shelf, count, groups }] : [];
    });
    return { order, shelves };
  }, [merged, needle]);
  return { ...visible, sources, filter, query, counts: merged.counts };
}
