import type { HostLoad } from "../shared/host-contract.ts";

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
  ownMs: number;
  totalMs: number;
}

export interface AttributionOptions {
  /** This plugin's host worker. bb's host daemon is its parent. */
  selfPid: number;
  /**
   * Which thread or folder a process says it belongs to, or null for none. Asked once
   * per process. Undefined is "not known yet", and is asked again at the next scan.
   */
  claim: (proc: Proc) => Claim | null | undefined;
}

/** What one thread, one folder or one program uses, over all its processes. */
interface Group {
  owner: Owner;
  name: string;
  memory: number;
  processes: number;
  /** CPU since the scan before: of the processes themselves, and with their ended children. */
  own: number;
  total: number;
}

const MAX_CLAIMED = 40;
const MAX_OTHERS = 12;

const identity = (proc: Proc) => `${proc.pid}:${proc.start}`;
/** A program that starts another in its own place keeps its pid and start, not its name. */
const program = (proc: Proc) => `${identity(proc)}:${proc.name}`;
const totalMs = (proc: Proc) => proc.ownMs + proc.endedMs;

/** `coreMs` is all the time the machine's cores had. */
function loadOf(group: Group, coreMs: number, agents: ReadonlyMap<string, number>): HostLoad {
  const { owner, name, memory, processes, own, total } = group;
  // When something outside waited for a child, its time never comes back to the group.
  const used = owner === OUTSIDE ? own : Math.max(own, total);
  const numbers = { cpu: coreMs > 0 ? Math.min(1, used / coreMs) : 0, memory, processes };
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
 * Adds up what each thread's processes use.
 *
 * - A child belongs to its parent's thread, whatever it does with its own
 *   environment or folder.
 * - A process keeps its thread when its parent ends, as a background build does.
 * - Only bb's own children, and processes whose parent has ended, are asked
 *   where they belong. Nothing else on the machine is.
 */
export class Attribution {
  private seen = new Map<string, Seen>();
  private asked = new Map<string, Claim | null>();
  private scannedAt: number | null = null;

  private readonly options: AttributionOptions;

  constructor(options: AttributionOptions) {
    this.options = options;
  }

  /** `at` is in milliseconds, on any clock that only goes forward. */
  update(procs: readonly Proc[], at: number, cores: number): HostLoad[] {
    const programs = new Set(procs.map(program));
    for (const key of this.asked.keys()) if (!programs.has(key)) this.asked.delete(key);
    const { owners, agents } = this.resolve(procs);
    const windowMs = this.scannedAt === null ? 0 : at - this.scannedAt;
    const next = new Map<string, Seen>();
    const groups = new Map<string, Group>();
    const groupOf = (owner: Owner, name: string) => {
      const key = owner ?? `name:${name}`;
      let group = groups.get(key);
      if (!group) {
        group = { owner, name, memory: 0, processes: 0, own: 0, total: 0 };
        groups.set(key, group);
      }
      return group;
    };

    for (const proc of procs) {
      const owner = owners.get(proc.pid) ?? OUTSIDE;
      const before = this.seen.get(identity(proc));
      const group = groupOf(owner, proc.name);
      group.memory += proc.memory;
      group.processes++;
      // Without an earlier scan nobody can say when the time so far was used.
      if (this.scannedAt !== null) {
        group.own += Math.max(0, proc.ownMs - (before?.ownMs ?? 0));
        group.total += totalMs(proc) - (before?.totalMs ?? 0);
      }
      next.set(identity(proc), { owner, ownMs: proc.ownMs, totalMs: totalMs(proc) });
    }
    // A build's short-lived children end between two scans, and their parent then
    // carries their time. What was already counted of them is taken off again.
    for (const [key, { owner, totalMs: counted }] of this.seen) {
      if (owner === OUTSIDE || next.has(key)) continue;
      const group = groups.get(owner);
      if (group) group.total -= counted;
    }

    this.seen = next;
    this.scannedAt = at;
    const loads = Array.from(groups.values(), (group) => loadOf(group, windowMs * cores, agents));
    return heaviest(loads);
  }

  private ask(proc: Proc): Claim | null {
    const key = program(proc);
    const known = this.asked.get(key);
    if (known !== undefined) return known;
    const claim = this.options.claim(proc);
    if (claim !== undefined) this.asked.set(key, claim);
    return claim ?? null;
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
      // A service manager of the user's own takes in orphans the way pid 1 does.
      return !parent || parent.pid === 1 || (parent.ppid === 1 && parent.name === "systemd");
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

    // An agent's bridge does not carry the thread itself, its child does. A bridge
    // that serves several threads stays bb's.
    const agents = new Map<string, number>();
    const bridged = new Map<number, Set<Owner>>();
    for (const proc of procs) {
      const parent = byPid.get(proc.ppid);
      const owner = owners.get(proc.pid)!;
      if (parent && parent.ppid === daemonPid && owners.get(parent.pid) === BB && owner !== BB) {
        if (owner === OUTSIDE) continue;
        bridged.set(parent.pid, (bridged.get(parent.pid) ?? new Set()).add(owner));
      }
      if (proc.ppid === daemonPid && owner?.startsWith("folder:"))
        agents.set(owner, (agents.get(owner) ?? 0) + 1);
    }
    for (const [pid, threads] of bridged) {
      if (threads.size === 1) owners.set(pid, [...threads][0]!);
    }
    return { owners, agents };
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
    const before = this.seen.get(identity(proc))?.owner;
    // An agent's bridge can take on another thread later, so it is looked at each time.
    if (before && before !== BB && proc.ppid !== tree.daemonPid) return before;
    if (tree.bbTree.has(proc.pid)) return BB;
    if (tree.isOrphan(proc)) return this.ask(proc);
    const parentOwner = tree.ownerOf(tree.byPid.get(proc.ppid)!);
    if (parentOwner !== BB) return parentOwner;
    const claim = this.ask(proc);
    if (claim) return claim;
    // A terminal opened in bb is the user's, not bb's: it leads its own group and runs a shell.
    const isTerminal =
      proc.ppid === tree.daemonPid && proc.pgid === proc.pid && proc.name !== tree.self?.name;
    return isTerminal ? OUTSIDE : BB;
  }
}
