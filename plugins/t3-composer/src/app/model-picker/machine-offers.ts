import {
  visibleProviderChoices,
  type CatalogProvider,
  type CatalogRouting,
} from "../../core/catalog";
import { routingKey } from "../../core/catalog-routing";

const NO_PROVIDERS: readonly CatalogProvider[] = [];
/** At most this many machines' records, least recently used dropped first, unless mounted. */
const MAX_MACHINES = 32;

/** When a read started, against other reads and against the last change of what machines offer. */
export interface ReadTurn {
  seq: number;
  epoch: number;
}

/**
 * Which providers one machine offers, as bb's own picker lists them: providers disabled in
 * Settings left out, the rest in Settings' order. One record per machine, from its latest read,
 * shared by every provider's tab on it, and never borrowed from another machine.
 */
interface MachineRecord {
  routing: CatalogRouting;
  latest: ReadTurn;
  modelRevision: number;
  providers: readonly CatalogProvider[];
  /** The provider the latest read asked for, which the server lists even when it is hidden. */
  readProvider: string;
  /**
   * The server adds a read's own provider to its list when that one is enabled but otherwise
   * hidden (`includeRequestedRegisteredProvider`), so a read vouches for its own provider only
   * to a composer on that provider. Another provider's read in the epoch vouches for it to all.
   */
  requested: Map<string, { epoch: number; entry: CatalogProvider }>;
  /** Providers listed by a read of another provider, with that read's epoch. */
  vouched: Map<string, number>;
  /** What each selected provider's composer is offered, kept so a list keeps its reference. */
  views: Map<string, readonly CatalogProvider[]>;
}

const NEVER: ReadTurn = { seq: -1, epoch: -1 };

const newRecord = (routing: CatalogRouting): MachineRecord => ({
  routing,
  latest: NEVER,
  modelRevision: 0,
  providers: NO_PROVIDERS,
  readProvider: "",
  requested: new Map(),
  vouched: new Map(),
  views: new Map(),
});

/** What a read changed in its machine's record. */
interface Stored {
  changed: boolean;
  /** Providers that joined a list read before. */
  joined: ReadonlySet<string>;
}

// workaround:devin-external-sessions
// The same relationship must hold before and after the first catalog read.
function compatibilityParent(id: string) {
  return id === "devin-cloud" ? "devin" : undefined;
}

function withPickerParent(provider: CatalogProvider): CatalogProvider {
  if (provider.pickerParentId) return provider;
  const parent = compatibilityParent(provider.id);
  return parent ? { ...provider, pickerParentId: parent } : provider;
}

/** The providers every machine this window has read offers. */
export class MachineOffers {
  /** Insertion order is recency: `store` moves a record to the end. */
  readonly #records = new Map<string, MachineRecord>();
  /**
   * Raised by every change that can change which providers a machine offers. A read that started
   * before the latest raise is not fresh.
   */
  #epoch = 0;
  /** Orders reads by when they started, so a slow older read cannot replace a newer list. */
  #seq = 0;

  get size(): number {
    return this.#records.size;
  }

  startRead(): ReadTurn {
    this.#seq += 1;
    return { seq: this.#seq, epoch: this.#epoch };
  }

  /** Whether what machines offer may have changed since a read started. */
  isOutdated(turn: ReadTurn): boolean {
    return turn.epoch !== this.#epoch;
  }

  /** Makes every machine's record stale until a read started after this answers. */
  outdate(): void {
    this.#epoch += 1;
  }

  /**
   * Whether a read started since the machine's providers last changed has answered. Until then a
   * provider may have been disabled, so none is offered.
   */
  isKnown(routing: CatalogRouting): boolean {
    return this.#records.get(routingKey(routing))?.latest.epoch === this.#epoch;
  }

  /** Changes with what `isKnown` and `list` answer for a machine, and with its stale models. */
  revision(routing: CatalogRouting): string {
    const route = routingKey(routing);
    return `${route}|${this.#epoch}|${this.#records.get(route)?.modelRevision ?? 0}`;
  }

  /** Group membership belongs to the provider, independent of which machine listed it. */
  parentOf(providerId: string | undefined): string | undefined {
    if (!providerId) return undefined;
    for (const { providers } of this.#records.values()) {
      const provider = providers.find((entry) => entry.id === providerId);
      if (provider) return provider.pickerParentId;
    }
    // The popup reads saved preferences synchronously, even on a cold start with no catalog.
    return compatibilityParent(providerId);
  }

  /**
   * The providers the machine last listed to a composer on `selected`, in Settings' order. They
   * are only for show until `isKnown`. A provider the server listed only because a read asked for
   * it reaches only a composer on that provider (see `MachineRecord.requested`).
   */
  list(
    routing: CatalogRouting,
    selected: string | null,
    hasModels: (providerId: string) => boolean,
  ): readonly CatalogProvider[] {
    const record = this.#records.get(routingKey(routing));
    if (!record) return NO_PROVIDERS;
    const view = selected ?? "";
    const cached = record.views.get(view);
    if (cached) return cached;
    const { epoch } = record.latest;
    const shared = record.providers.filter(
      ({ id }) => id !== record.readProvider || id === selected || record.vouched.get(id) === epoch,
    );
    const requested = selected ? record.requested.get(selected) : undefined;
    const offered =
      requested?.epoch === epoch && !shared.some(({ id }) => id === selected)
        ? [...shared, requested.entry]
        : shared.length === record.providers.length
          ? record.providers
          : shared;
    // T3 commits a provider only through a model. Keep the server model
    // reachable on a new draft even when the checkout has no local models.
    const visible = visibleProviderChoices(offered, selected, hasModels);
    record.views.set(view, visible);
    return visible;
  }

  /** The machine's providers as last read, whether a composer is offered them or not. */
  listed(routing: CatalogRouting): readonly CatalogProvider[] {
    return this.#records.get(routingKey(routing))?.providers ?? NO_PROVIDERS;
  }

  /** The machines `onHost` names. */
  machines(onHost: (routing: CatalogRouting) => boolean): CatalogRouting[] {
    return [...this.#records.values()].map(({ routing }) => routing).filter(onHost);
  }

  /** Stores the providers a read lists, unless a newer read already answered. */
  store(
    routing: CatalogRouting,
    providerId: string,
    turn: ReadTurn,
    rawListed: readonly CatalogProvider[],
  ): Stored {
    const listed = rawListed.map(withPickerParent);
    const route = routingKey(routing);
    const record = this.#records.get(route) ?? newRecord(routing);
    this.#records.delete(route);
    this.#records.set(route, record);
    const requestedChanged = storeRequested(record, providerId, turn, listed);
    const vouchedChanged = storeVouched(record, providerId, turn, listed);
    // An older read than the one shown vouches only as above.
    const latest =
      turn.seq < record.latest.seq ? null : storeLatest(record, providerId, turn, listed);
    const changed = requestedChanged || vouchedChanged || latest?.changed === true;
    if (changed) record.views.clear();
    return { changed, joined: latest?.joined ?? new Set() };
  }

  /** Drops the least recently used machines beyond the cap, and returns their routing keys. */
  trim(isMounted: (route: string) => boolean): string[] {
    const dropped: string[] = [];
    // The last one was just stored.
    for (const route of [...this.#records.keys()].slice(0, -1)) {
      if (this.#records.size <= MAX_MACHINES) break;
      if (isMounted(route)) continue;
      this.#records.delete(route);
      dropped.push(route);
    }
    return dropped;
  }

  /** The models of `providerId` changed, which decides whether its variant takes its place. */
  noteModels(routing: CatalogRouting, providerId: string): void {
    const record = this.#records.get(routingKey(routing));
    if (record?.providers.some((entry) => entry.pickerParentId === providerId))
      record.views.clear();
  }

  /** Has an open picker read the machine's models again. */
  noteStaleModels(routing: CatalogRouting): void {
    const record = this.#records.get(routingKey(routing));
    if (record) record.modelRevision += 1;
  }

  /** Forgets which providers older reads vouched for; true when that changed anything. */
  forgetVouched(onHost: (routing: CatalogRouting) => boolean): boolean {
    let changed = false;
    for (const record of this.#records.values()) {
      if (!onHost(record.routing) || record.vouched.size === 0) continue;
      record.vouched.clear();
      record.views.clear();
      changed = true;
    }
    return changed;
  }
}

/** Stores whether a read listed its own provider; true when that changed what is offered. */
function storeRequested(
  record: MachineRecord,
  providerId: string,
  { epoch }: ReadTurn,
  listed: readonly CatalogProvider[],
): boolean {
  const own = listed.find((entry) => entry.id === providerId);
  const stored = record.requested.get(providerId);
  const changed =
    stored?.epoch !== (own ? epoch : undefined) ||
    JSON.stringify(stored?.entry) !== JSON.stringify(own);
  if (own) record.requested.set(providerId, { epoch, entry: own });
  else record.requested.delete(providerId);
  return changed;
}

/** Notes the providers a read lists besides its own; true when that vouched for a new one. */
function storeVouched(
  record: MachineRecord,
  providerId: string,
  { epoch }: ReadTurn,
  listed: readonly CatalogProvider[],
): boolean {
  let changed = false;
  for (const { id } of listed) {
    if (id === providerId || (record.vouched.get(id) ?? -1) >= epoch) continue;
    record.vouched.set(id, epoch);
    changed = true;
  }
  return changed;
}

/** Makes a read the machine's latest. */
function storeLatest(
  record: MachineRecord,
  providerId: string,
  turn: ReadTurn,
  listed: readonly CatalogProvider[],
): Stored {
  const isFirst = record.latest === NEVER;
  const before = record.providers;
  let changed = record.latest.epoch !== turn.epoch || record.readProvider !== providerId;
  record.latest = turn;
  record.readProvider = providerId;
  // A provider's readiness or name can change with the same ids, so compare the whole list.
  if (isFirst || JSON.stringify(before) !== JSON.stringify(listed)) {
    record.providers = listed;
    changed = true;
  }
  const had = new Set(before.map(({ id }) => id));
  const joined = isFirst ? [] : listed.map(({ id }) => id).filter((id) => !had.has(id));
  return { changed, joined: new Set(joined) };
}
