import {
  UnusableSignIn,
  type AccountsView,
  type AntigravityAccounts,
  type Kv,
} from "./antigravity-accounts.ts";
import {
  chooseAccount,
  dropResets,
  forget,
  groupsToServe,
  loadSwitchState,
  recordReading,
  recordStop,
  saveSwitchState,
  switchReason,
  switchView,
  usable,
  type AutoSwitchView,
  type SwitchState,
} from "./antigravity-switch-state.ts";
import { within } from "./within.ts";
import { turnStop, type ModelGroup, type UsageReading } from "./antigravity-usage.ts";

/** A turn waits this long for its account. bb gives the whole step 5 seconds. */
const ADMIT_MS = 4_400;
/** How long a turn that got its account counts as in use without bb saying that it runs. */
const STARTING_MS = 60_000;
/** How often a sign-in made outside bb is looked for while no Antigravity turn runs. */
const OUTSIDE_MS = 10 * 60_000;

/**
 * A thread's latest turn. It is in use from the moment it gets its account until it ends,
 * or for a short while if it never runs. The account it started on is in the stored state.
 */
type Turn = { group: ModelGroup | null; inUseUntil: number };
const RUNNING = Number.POSITIVE_INFINITY;
type Ending = { text: string | null | Promise<string | null>; failed: boolean; resume: boolean };

export type AutoSwitchDeps = {
  accounts: AntigravityAccounts;
  kv: Kv;
  /** The active account's quota from one `agy` run, which ends with the signal. */
  readUsage(signal: AbortSignal): Promise<UsageReading>;
  /** Whether Google Cloud is billed. While it is, nothing here acts. */
  cloud(): Promise<boolean>;
  threads: {
    /** Antigravity threads on this machine with a turn running. */
    running(): Promise<string[]>;
    isRunning(threadId: string): Promise<boolean>;
    /** The thread's latest message: the model group it asked for, and bb's id for it. */
    latest(threadId: string): Promise<{ group: ModelGroup | null; requestId: string | null }>;
    /** Send a stopped thread on, unless anything was sent to it after `requestId`. */
    resume(threadId: string, turn: { failed: boolean; requestId: string }): Promise<void>;
  };
  now(): number;
  admitMs?: number;
  warn(message: string): void;
};

/**
 * Moves Antigravity to the next saved account when the active one runs out, and
 * back when an earlier one has quota again. It only ever chooses between saved
 * Google accounts: it reads whether Google Cloud is on and has no way to set it.
 *
 * `chooseAccount` decides, on stored facts alone. The rest records those facts: agy's words
 * at the end of a turn, and a reading each minute while turns run, which no turn waits for.
 */
export function createAntigravityAutoSwitch(deps: AutoSwitchDeps) {
  const { accounts, kv, threads, now, admitMs = ADMIT_MS } = deps;
  const turns = new Map<string, Turn>();
  const disposal = new AbortController();
  let reconciledAt = Number.NEGATIVE_INFINITY;

  let queue: Promise<unknown> = Promise.resolve();
  /** One decision at a time, automatic or by hand. */
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  }
  const warn = (what: string) => (error: unknown) => {
    deps.warn(`${what}: ${error instanceof Error ? error.message : "unknown error"}`);
    return null;
  };
  const latest = (threadId: string) =>
    threads.latest(threadId).catch(() => ({ group: null, requestId: null }));

  async function read(): Promise<{ view: AccountsView; state: SwitchState }> {
    const view = await accounts.reconcile();
    reconciledAt = now();
    return { view, state: await loadSwitchState(kv) };
  }

  async function change(edit: (state: SwitchState) => void): Promise<void> {
    const state = await loadSwitchState(kv);
    const before = JSON.stringify(state);
    edit(state);
    if (JSON.stringify(state) !== before) await saveSwitchState(kv, state);
  }

  function turnOf(threadId: string): Turn {
    const turn = turns.get(threadId) ?? { group: null, inUseUntil: 0 };
    turns.set(threadId, turn);
    return turn;
  }
  const inUse = () => [...turns.values()].filter((turn) => turn.inUseUntil > now());

  /**
   * Put the right account in place, for the turns in use and one of `group`, and
   * resolve with the active one. A caller that asked about Google Cloud passes `onPlan`.
   */
  async function settle(
    view: AccountsView,
    state: SwitchState,
    group: ModelGroup | null = null,
    onPlan = false,
  ): Promise<string | null> {
    const { active: current, picked } = view;
    if (!state.enabled || view.accounts.length < 2 || current === null) return current;
    const order = view.accounts.map((account) => account.email);
    for (;;) {
      const groups = groupsToServe(state, order, inUse(), group, now());
      const to = chooseAccount(state, { order, picked, current }, groups, now());
      // A pick is over once its account ran out, also when nothing better is left.
      const pickOver = picked === current && !usable(state, current, groups, now());
      if (to === current && !pickOver) return current;
      if (!onPlan && (await deps.cloud())) return current;
      onPlan = true;
      if (to === current) return accounts.unpick().then(() => current);
      const reason = switchReason(state, current, to, groups, now());
      try {
        await accounts.use(to);
      } catch (error) {
        if (!(error instanceof UnusableSignIn)) throw error;
        state.refused.push(to);
        await saveSwitchState(kv, state);
        continue;
      }
      state.last = { at: now(), to, reason };
      await saveSwitchState(kv, state);
      return to;
    }
  }

  /** A turn runs, so a message joins it. */
  async function started(threadId: string): Promise<void> {
    const turn = turnOf(threadId);
    turn.inUseUntil = RUNNING;
    turn.group ??= (await latest(threadId)).group;
  }

  /** Bring turns that started before this plugin loaded, or ended unheard, in line with bb. */
  async function followRunning(): Promise<void> {
    const before = new Map([...turns].map(([id, turn]) => [id, { turn, ...turn }]));
    const running = new Set(await threads.running());
    for (const id of new Set([...before.keys(), ...running])) {
      // What started or ended while bb answered is left alone: those events are newer.
      const [turn, was] = [turns.get(id), before.get(id)];
      if (turn !== was?.turn || turn?.inUseUntil !== was?.inUseUntil) continue;
      if (running.has(id)) await started(id);
      else if (turn?.inUseUntil === RUNNING) turn.inUseUntil = 0;
    }
    await serial(() =>
      change((state) => {
        for (const id of Object.keys(state.turns)) if (!turns.has(id)) delete state.turns[id];
      }),
    );
  }

  /** One `agy` run for the active account, and what follows from it. */
  async function check(): Promise<void> {
    const begin = await serial(async () => {
      if (await deps.cloud()) return null;
      const { view, state } = await read();
      const account = await settle(view, state, null, true);
      return account === null ? null : { account, revision: accounts.revision() };
    });
    if (begin === null) return;
    const reading = await deps.readUsage(disposal.signal);
    await serial(async () => {
      if (disposal.signal.aborted || (await deps.cloud())) return;
      const { view, state } = await read();
      // Another account was signed in meanwhile, so nobody knows whose reading this is.
      if (accounts.revision() !== begin.revision || view.active !== begin.account) return;
      recordReading(state, begin.account, reading, now());
      await saveSwitchState(kv, state);
      await settle(view, state, null, true);
    });
  }

  async function admit(threadId: string, group: ModelGroup | null, late: () => boolean) {
    const joins = !turns.has(threadId) && (await threads.isRunning(threadId).catch(() => false));
    if (late()) return null;
    if (joins) turnOf(threadId).inUseUntil = RUNNING;
    if (turns.get(threadId)?.inUseUntil === RUNNING) {
      return (await loadSwitchState(kv)).turns[threadId] ?? null;
    }
    const turn: Turn = { group, inUseUntil: 0 };
    turns.set(threadId, turn);
    return serial(async () => {
      if (late()) return null;
      turn.group ??= (await latest(threadId)).group;
      const { accounts: list, selected } = await accounts.saved();
      const placed = () => read().then(({ view, state }) => settle(view, state, turn.group));
      const account =
        list.length > 1
          ? await placed().catch(warn("Antigravity account not checked for a turn"))
          : selected;
      turn.inUseUntil = Math.max(turn.inUseUntil, now() + STARTING_MS);
      await change((state) => {
        if (turns.get(threadId) !== turn) return;
        // When bb went on without this answer, nobody knows which account the turn signed in as.
        if (late() || account === null) delete state.turns[threadId];
        else state.turns[threadId] = account;
        if (turn.group !== null) state.group = turn.group;
      });
      return account;
    });
  }

  /** What stood against an account ends with what the user does to it. */
  const byHand = (work: () => Promise<string>) =>
    serial(async () => {
      const email = await work();
      await change((state) => forget(state, email));
    });

  let ticking: Promise<unknown> | null = null;

  return {
    /** Every minute. One at a time, so at most one `agy` runs. */
    tick(): Promise<unknown> {
      ticking ??= (async () => {
        const { enabled } = await loadSwitchState(kv);
        if (enabled && (await accounts.saved()).accounts.length > 1) {
          await followRunning();
          if (inUse().length > 0) return check();
        }
        if (now() - reconciledAt >= OUTSIDE_MS) await serial(read);
      })()
        .catch(warn("Antigravity account check failed"))
        .finally(() => {
          ticking = null;
        });
      return ticking;
    },

    /** Ends a running `agy` and ignores its answer. */
    dispose: () => disposal.abort(),

    /**
     * The account for a turn about to start, put in place first. A message into a running turn
     * keeps that turn's account. Null when unknown: the next turn then gets a new session.
     */
    accountFor: (threadId: string, group: ModelGroup | null) =>
      within(admitMs, (late) => admit(threadId, group, late), null),

    started,

    /**
     * A turn ended. It takes its place in the queue at once, so the next turn of any
     * thread starts after a run-out has been dealt with. That one's time is limited too: an
     * ending that can't be read within half of it leaves the queue, and joins it again then.
     */
    async ended(threadId: string, ending: Ending): Promise<void> {
      const turn = turnOf(threadId);
      turn.inUseUntil = 0;
      const stopped = (async () => {
        const stop = turnStop(await ending.text, now(), ending.failed);
        if (stop === null) return null;
        const { group, requestId } = await latest(threadId);
        return { ...stop, group: turn.group ?? group, requestId };
      })().catch(warn("Antigravity turn's ending not read"));
      const inTime = within(admitMs / 2, () => stopped.then(() => true), false);
      let account: string | undefined;
      /** Resolves with the message to go on from, when another account is in place for it. */
      const dealWith = async (): Promise<string | null> => {
        const stop = await stopped;
        if (stop === null || account === undefined) return null;
        const { view, state } = await read();
        if (!state.enabled || view.accounts.length < 2 || (await deps.cloud())) return null;
        recordStop(state, account, stop, now());
        await saveSwitchState(kv, state);
        const active = await settle(view, state, stop.group, true);
        if (active === null || active === account) return null;
        return usable(state, active, [stop.group ?? state.group], now()) ? stop.requestId : null;
      };
      const dealt = await serial(async () => {
        await change((state) => {
          if (state.enabled) account = state.turns[threadId];
          delete state.turns[threadId];
        });
        // On another machine, or with switching off, there is nothing to wait for.
        return account === undefined ? null : (await inTime) && dealWith();
      });
      const requestId = dealt === false ? await stopped.then(() => serial(dealWith)) : dealt;
      if (requestId === null || !ending.resume) return;
      // The thread's next turn goes on by itself, and Google Cloud would be billed for this one.
      if ((await deps.cloud()) || turns.get(threadId) !== turn) return;
      await threads.resume(threadId, { failed: ending.failed, requestId });
    },

    gone: (threadId: string) => void turns.delete(threadId),

    /** Pick an account by hand. It is tried again whatever stood against it, and holds until it runs out. */
    pick: (email: string) =>
      byHand(async () => {
        await accounts.pick(email).catch(async (error: unknown) => {
          if (error instanceof UnusableSignIn) {
            await change((state) => recordReading(state, email, { status: "signed-out" }, now()));
          }
          throw error;
        });
        return email;
      }),

    /** Run a sign-in. Its account counts as picked by hand. */
    signIn: (run: () => Promise<void>) => byHand(() => accounts.signIn(run)),

    remove: (email: string) => byHand(() => accounts.remove(email).then(() => email)),

    reorder: (emails: readonly string[]) =>
      serial(async () => {
        await accounts.reorder(emails);
        // What follows is for the new order, not for a reset that went unused.
        await change((state) => dropResets(state, now()));
      }),

    setEnabled: (enabled: boolean) =>
      serial(() => change((state) => Object.assign(state, { enabled }))),

    /** The accounts as the menu shows them, after any switch that is due. */
    view: () =>
      serial(async (): Promise<AccountsView & { auto: AutoSwitchView }> => {
        const { view, state } = await read();
        const settled = await settle(view, state).catch(warn("Antigravity account not switched"));
        const active = settled ?? view.active;
        return { ...view, active, auto: switchView(state, { ...view, active }, now()) };
      }),
  };
}

export type AntigravityAutoSwitch = ReturnType<typeof createAntigravityAutoSwitch>;
