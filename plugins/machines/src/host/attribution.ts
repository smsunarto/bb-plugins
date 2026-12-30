import type { HostLoad } from "../shared/host-contract.ts";
import { LONGEST_WINDOW_MS } from "./reader.ts";

/** One process, as a scan sees it. */
export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started. A pid is used again, but not with the same start. */
  start: string;
  name: string;
  /** CPU it used itself. */
  ownMs: number;
  /** CPU of its children that ended and were waited for. 0 where the system does not tell. */
  endedMs: number;
  memory: number;
}

/** `thread:<id>` or `folder:<id>`. */
export type Claim = `thread:${string}` | `folder:${string}`;

/** What a process of bb's own, or one no thread owns, counts as. */
const BB = "bb";
const OUTSIDE = null;
type Owner = Claim | typeof BB | typeof OUTSIDE;

interface Seen {
  owner: Owner;
  ppid: number;
  ownMs: number;
  endedMs: number;
}

export interface AttributionOptions {
  /** This plugin's host worker. bb's host daemon is its parent. */
  selfPid: number;
  /**
   * Which thread or folder a process says it belongs to, or null for none. Asked once
   * per process. Undefined is "can't tell", and is asked again at the next scan.
   */
  claim: (proc: Proc) => Claim | null | undefined;
}

/** What one thread, one folder or one program uses, over all its processes. */
interface Group {
  owner: Owner;
  name: string;
  memory: number;
  processes: number;
  /** CPU since the scan before, with that of children that ended in it. */
  usedMs: number;
}

const MAX_CLAIMED = 40;
const MAX_OTHERS = 12;

/** Takes in what its parent left behind: pid 1, and the user's own service manager on Linux. */
const isManager = ({ pid, ppid, name }: Proc) => pid === 1 || (ppid === 1 && name === "systemd");
const identity = (proc: Proc) => `${proc.pid}:${proc.start}`;
/** A program that starts another in its own place keeps its pid and start, not its name. */
const program = (proc: Proc) => `${identity(proc)}:${proc.name}`;

/** `coreMs` is all the time the machine's cores had. */
function loadOf(group: Group, coreMs: number, agents: ReadonlyMap<string, number>): HostLoad {
  const { owner, name, memory, processes, usedMs } = group;
  const numbers = { cpu: coreMs > 0 ? Math.min(1, usedMs / coreMs) : 0, memory, processes };
  if (owner === OUTSIDE || owner === BB)
    return { ...numbers, owner: { kind: "other", name: owner ?? name } };
  const id = owner.slice(owner.indexOf(":") + 1);
  return owner.startsWith("thread:")
    ? { ...numbers, owner: { kind: "thread", id } }
    : { ...numbers, owner: { kind: "folder", id, agents: agents.get(owner) ?? 0 } };
}

/** Threads first, then the rest, each by whichever of CPU and memory it takes more of. */
function heaviest(loads: readonly HostLoad[]): HostLoad[] {
  const memoryOfAll = Math.max(
    1,
    loads.reduce((sum, load) => sum + load.memory, 0),
  );
  const weight = (load: HostLoad) => Math.max(load.cpu, load.memory / memoryOfAll);
  const sorted = loads.toSorted((a, b) => weight(b) - weight(a));
  return [
    ...sorted.filter((load) => load.owner.kind !== "other").slice(0, MAX_CLAIMED),
    ...sorted.filter((load) => load.owner.kind === "other").slice(0, MAX_OTHERS),
  ];
}

/**
 * The agents bb runs, by the bridge that runs them. bb's daemon starts a bridge
 * from its own program, as the leader of a group of its own. The daemon's other
 * children are its workers, which stay in its group, and terminals, which run a shell.
 */
export function agentsOf(procs: readonly Proc[], selfPid: number): Map<number, Proc[]> {
  const self = procs.find((proc) => proc.pid === selfPid);
  const bridges = new Map<number, Proc[]>();
  if (!self) return bridges;
  for (const { pid, ppid, pgid, name } of procs)
    if (ppid === self.ppid && pgid === pid && name === self.name) bridges.set(pid, []);
  for (const proc of procs) bridges.get(proc.ppid)?.push(proc);
  return bridges;
}

/**
 * Adds up what each thread's processes use.
 *
 * - What a process itself says counts most. A child that says nothing belongs to
 *   its parent's thread.
 * - A process keeps its thread when its parent ends, as a background build does.
 * - Only what bb started, and processes whose parent has ended, are asked where
 *   they belong. The person's own programs are not.
 */
export class Attribution {
  private seen = new Map<string, Seen>();
  private asked = new Map<string, Claim | null>();
  private scannedAt: number | null = null;

  private readonly options: AttributionOptions;

  constructor(options: AttributionOptions) {
    this.options = options;
  }

  /** Whether a scan at `at` can tell CPU: there is one before it, and not from long ago. */
  canCompare = (at: number) => this.scannedAt !== null && at - this.scannedAt <= LONGEST_WINDOW_MS;

  /** `at` is in milliseconds, on any clock that only goes forward. */
  update(procs: readonly Proc[], at: number, cores: number): HostLoad[] {
    const programs = new Set(procs.map(program));
    for (const key of this.asked.keys()) if (!programs.has(key)) this.asked.delete(key);
    const { owners, agents } = this.resolve(procs);
    const windowMs = this.scannedAt === null ? 0 : at - this.scannedAt;
    const next = new Map<string, Seen>();
    const groups = new Map<string, Group>();
    const groupOf = (owner: Owner, name: string) => {
      // A `bb` the person runs is a bb as well, so it shares the line of bb's own.
      const key = owner === OUTSIDE || owner === BB ? `name:${owner ?? name}` : owner;
      let group = groups.get(key);
      if (!group) {
        group = { owner, name, memory: 0, processes: 0, usedMs: 0 };
        groups.set(key, group);
      }
      return group;
    };

    const known = this.alreadyCounted(procs);
    for (const proc of procs) {
      const owner = owners.get(proc.pid) ?? OUTSIDE;
      const group = groupOf(owner, proc.name);
      group.memory += proc.memory;
      group.processes++;
      // Without an earlier scan nobody can say when the time so far was used.
      if (this.scannedAt !== null) {
        const before = this.seen.get(identity(proc));
        group.usedMs += Math.max(0, proc.ownMs - (before?.ownMs ?? 0));
        // What was left behind ends as a child of a service manager. That did not use its time.
        if (!isManager(proc)) {
          const ended = proc.endedMs - (before?.endedMs ?? 0);
          group.usedMs += Math.max(0, ended - (known.get(proc.pid) ?? 0));
        }
      }
      const { ppid, ownMs, endedMs } = proc;
      next.set(identity(proc), { owner, ppid, ownMs, endedMs });
    }

    this.seen = next;
    this.scannedAt = at;
    const loads = Array.from(groups.values(), (group) => loadOf(group, windowMs * cores, agents));
    return heaviest(loads);
  }

  /**
   * A build's short-lived children end between two scans, and the parent that
   * waited for them then carries all their time. This is the part of it that
   * earlier scans have counted, by the nearest parent that is still there.
   */
  private alreadyCounted(procs: readonly Proc[]): Map<number, number> {
    const alive = new Set(procs.map(identity));
    const before = new Map<number, { key: string; seen: Seen }>();
    for (const [key, seen] of this.seen) before.set(Number.parseInt(key, 10), { key, seen });
    const counted = new Map<number, number>();
    for (const [key, { ppid, ownMs, endedMs }] of this.seen) {
      if (alive.has(key)) continue;
      let heir = ppid;
      for (let steps = 0; steps < before.size; steps++) {
        const parent = before.get(heir);
        if (!parent || alive.has(parent.key)) break;
        heir = parent.seen.ppid;
      }
      counted.set(heir, (counted.get(heir) ?? 0) + ownMs + endedMs);
    }
    return counted;
  }

  private ask(proc: Proc): Claim | null | undefined {
    const key = program(proc);
    const known = this.asked.get(key);
    if (known !== undefined) return known;
    const claim = this.options.claim(proc);
    if (claim !== undefined) this.asked.set(key, claim);
    return claim;
  }

  private resolve(procs: readonly Proc[]) {
    const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
    const self = byPid.get(this.options.selfPid);
    const daemonPid = self?.ppid;
    /** The daemon and what started it, such as bb's launcher. All run the same program as this. */
    const bbTree = new Set<number>();
    for (let proc = self; proc && proc.name === self!.name; proc = byPid.get(proc.ppid)) {
      if (bbTree.has(proc.pid)) break;
      bbTree.add(proc.pid);
    }

    const owners = new Map<number, Owner>();
    const isOrphan = (proc: Proc) => {
      const parent = byPid.get(proc.ppid);
      return !parent || isManager(parent);
    };
    const ownerOf = (proc: Proc): Owner => {
      const found = owners.get(proc.pid);
      if (found !== undefined) return found;
      owners.set(proc.pid, OUTSIDE); // Two readings of a changing tree can hold a loop.
      const owner = this.decide(proc, { byPid, bbTree, daemonPid, self, ownerOf, isOrphan });
      owners.set(proc.pid, owner);
      return owner;
    };
    for (const proc of procs) ownerOf(proc);

    return { owners, agents: this.placeBridges(procs, owners) };
  }

  /**
   * A bridge does not say whom it serves, its agents do. Unless they all name one
   * thread, it stays bb's. Returns how many agents run in each folder.
   */
  private placeBridges(procs: readonly Proc[], owners: Map<number, Owner>): Map<string, number> {
    const agents = new Map<string, number>();
    for (const [bridge, children] of agentsOf(procs, this.options.selfPid)) {
      const served = new Set<Claim | undefined>();
      for (const child of children) {
        const owner = owners.get(child.pid)!;
        const isPlaced = owner !== BB && owner !== OUTSIDE;
        if (isPlaced) served.add(owner);
        // One that says it has no thread is a helper. One that can't tell may have another's.
        else if (this.ask(child) === undefined) served.add(undefined);
        if (isPlaced && owner.startsWith("folder:"))
          agents.set(owner, (agents.get(owner) ?? 0) + 1);
      }
      const [only] = served;
      if (served.size === 1 && only) owners.set(bridge, only);
    }
    return agents;
  }

  private decide(
    proc: Proc,
    tree: {
      byPid: Map<number, Proc>;
      bbTree: Set<number>;
      daemonPid: number | undefined;
      self: Proc | undefined;
      ownerOf: (proc: Proc) => Owner;
      isOrphan: (proc: Proc) => boolean;
    },
  ): Owner {
    if (tree.bbTree.has(proc.pid)) return BB;
    const before = this.seen.get(identity(proc))?.owner ?? OUTSIDE;
    const parentOwner = tree.isOrphan(proc) ? OUTSIDE : tree.ownerOf(tree.byPid.get(proc.ppid)!);
    if (tree.isOrphan(proc) || before !== OUTSIDE || parentOwner !== OUTSIDE) {
      const claim = this.ask(proc);
      if (claim) return claim;
    }
    // An agent's bridge can take on another thread later, so it is looked at each time.
    if (before !== OUTSIDE && before !== BB && proc.ppid !== tree.daemonPid) return before;
    if (parentOwner !== BB) return parentOwner;
    // A terminal opened in bb is the user's, not bb's: it leads its own group and runs a shell.
    const isTerminal =
      proc.ppid === tree.daemonPid && proc.pgid === proc.pid && proc.name !== tree.self?.name;
    return isTerminal ? OUTSIDE : BB;
  }
}
