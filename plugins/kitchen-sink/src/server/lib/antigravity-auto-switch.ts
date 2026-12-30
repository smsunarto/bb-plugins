import {
  UnusableSignIn,
  type AccountsView,
  type AntigravityAccounts,
  type Kv,
} from "./antigravity-accounts.ts";
import {
  chooseAccount,
  forget,
  groupsToServe,
  loadSwitchState,
  recordReading,
  saveSwitchState,
  setOut,
  switchReason,
  switchView,
  usable,
  type AutoSwitchView,
  type SwitchState,
} from "./antigravity-switch-state.ts";
import { quotaNotice, type ModelGroup, type UsageReading } from "./antigravity-usage.ts";

/** A turn waits this long for its account. bb gives the whole step 5 seconds. */
const ADMIT_MS = 4_400;
/** How often a sign-in made outside bb is looked for while no Antigravity turn runs. */
const OUTSIDE_MS = 10 * 60_000;

/** A thread's latest turn. The account it started on is in the stored state. */
type Turn = { group: ModelGroup | null; running: boolean };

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
 * `chooseAccount` decides, on stored facts alone. The rest records those facts:
 * from agy's notice at the end of a turn, and from a reading each minute while
 * turns run. A turn never waits for a reading.
 */
export function createAntigravityAutoSwitch(deps: AutoSwitchDeps) {
  const { accounts, kv, threads, now } = deps;
  const turns = new Map<string, Turn>();
  /** The model group of a message bb is about to dispatch, before the thread has it on record. */
  const requested = new Map<string, ModelGroup>();
  const disposal = new AbortController();
  let reconciledAt = Number.NEGATIVE_INFINITY;

  let queue: Promise<unknown> = Promise.resolve();
  /** One decision at a time, automatic or by hand. */
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  }
  const warn = (what: string) => (error: unknown) =>
    deps.warn(`${what}: ${error instanceof Error ? error.message : "unknown error"}`);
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

  /** Put the right account in place, for running turns and one of `group`, and resolve with the active one. */
  async function settle(
    view: AccountsView,
    state: SwitchState,
    group: ModelGroup | null = null,
  ): Promise<string | null> {
    const { active: current, picked } = view;
    if (!state.enabled || view.accounts.length < 2 || current === null) return current;
    const order = view.accounts.map((account) => account.email);
    const running = [...turns.values()].map((turn) => (turn.running ? turn.group : null));
    const groups = groupsToServe(state, order, running, group, now());
    for (;;) {
      const to = chooseAccount(state, { order, picked, current }, groups, now());
      if (to === current) {
        // A pick is over once its account ran out, also when nothing better is left.
        if (picked === current && !usable(state, picked, groups, now())) await accounts.unpick();
        return current;
      }
      if (await deps.cloud()) return current;
      const before = state.last;
      state.last = { at: now(), to, reason: switchReason(state, current, to, groups, now()) };
      await saveSwitchState(kv, state);
      try {
        await accounts.use(to);
        return to;
      } catch (error) {
        state.last = before;
        const unusable = error instanceof UnusableSignIn;
        if (unusable) state.refused.push(to);
        await saveSwitchState(kv, state);
        if (!unusable) throw error;
      }
    }
  }

  /** Bring turns that started before this plugin loaded, or ended unheard, in line with bb. */
  async function followRunning(): Promise<void> {
    const before = new Map([...turns].map(([id, turn]) => [id, turn.running ? turn : null]));
    const running = new Set(await threads.running());
    const groups = new Map<string, ModelGroup | null>();
    for (const id of running) if (!before.has(id)) groups.set(id, (await latest(id)).group);
    // What started or ended while bb answered is left alone: those events are newer.
    for (const [id, turn] of before) if (turn !== null && !running.has(id)) turn.running = false;
    for (const [id, group] of groups) if (!turns.has(id)) turns.set(id, { group, running: true });
    await serial(() =>
      change((state) => {
        for (const id of Object.keys(state.turns)) if (!turns.has(id)) delete state.turns[id];
      }),
    );
  }

  /** One `agy` run for the active account, and what follows from it. */
  async function check(): Promise<void> {
    if (await deps.cloud()) return;
    const begin = await serial(async () => {
      const { view, state } = await read();
      return { account: await settle(view, state), revision: accounts.revision() };
    });
    const reading = await deps.readUsage(disposal.signal);
    await serial(async () => {
      if (disposal.signal.aborted) return;
      const { view, state } = await read();
      // Another account was signed in meanwhile, so nobody knows whose reading this is.
      if (accounts.revision() !== begin.revision || view.active !== begin.account) return;
      if (view.active === null) return;
      recordReading(state, view.active, reading, now());
      await saveSwitchState(kv, state);
      await settle(view, state);
    });
  }

  let ticking: Promise<void> | null = null;

  return {
    /** Every minute. One at a time, so at most one `agy` runs. */
    tick(): Promise<void> {
      ticking ??= (async () => {
        const { enabled } = await loadSwitchState(kv);
        if (enabled && (await accounts.saved()).accounts.length > 1) {
          await followRunning();
          if ([...turns.values()].some((turn) => turn.running)) return check();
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

    /** bb is about to start a turn, or join one, with a model of this group; null when unknown. */
    requested(threadId: string, group: ModelGroup | null): void {
      if (group === null) requested.delete(threadId);
      else requested.set(threadId, group);
    },

    /**
     * The account for a turn about to start, put in place first. A message into
     * a running turn keeps that turn's account. Null when unknown, which makes
     * bb start the thread's next turn in a new session.
     */
    async accountFor(threadId: string): Promise<string | null> {
      let turn = turns.get(threadId);
      if (turn === undefined && (await threads.isRunning(threadId).catch(() => false))) {
        turn = { group: null, running: true };
        turns.set(threadId, turn);
      }
      if (turn?.running) return (await loadSwitchState(kv)).turns[threadId] ?? null;
      const next: Turn = { group: requested.get(threadId) ?? null, running: false };
      turns.set(threadId, next);
      let late = false;
      const admitted = serial(async () => {
        next.group ??= (await latest(threadId)).group;
        const { accounts: list, selected } = await accounts.saved();
        let account: string | null = selected;
        try {
          if (list.length > 1) {
            const { view, state } = await read();
            account = await settle(view, state, next.group);
          }
        } catch (error) {
          warn("Antigravity account not checked before a turn")(error);
          account = null;
        }
        await change((state) => {
          // When bb went on without this answer, nobody knows which account the turn signed in as.
          if (late || account === null) delete state.turns[threadId];
          else state.turns[threadId] = account;
          if (next.group !== null) state.group = next.group;
        });
        return account;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          late = true;
          resolve(null);
        }, deps.admitMs ?? ADMIT_MS);
      });
      return Promise.race([admitted, timeout]).finally(() => clearTimeout(timer));
    },

    /** A turn runs: from here a message joins it. */
    async started(threadId: string): Promise<void> {
      const turn = turns.get(threadId) ?? { group: null, running: true };
      turn.running = true;
      turns.set(threadId, turn);
      requested.delete(threadId);
      turn.group ??= (await latest(threadId)).group;
    },

    /** A turn ended. Resolves once a run-out it ended on has been dealt with. */
    async ended(
      threadId: string,
      ending: { text: string | null | Promise<string | null>; failed: boolean; resume: boolean },
    ): Promise<void> {
      const turn = turns.get(threadId) ?? { group: null, running: false };
      turn.running = false;
      turns.set(threadId, turn);
      const notice = quotaNotice(await ending.text, now(), ending.failed);
      const ranOut = notice !== null && !(await deps.cloud().catch(() => true));
      const request = ranOut ? await latest(threadId) : null;
      const resume = await serial(async () => {
        // The thread's next turn has replaced this one.
        if (turns.get(threadId) !== turn) return false;
        const state = await loadSwitchState(kv);
        const account = state.turns[threadId];
        if (account === undefined) return false;
        delete state.turns[threadId];
        // A model whose quota group is unknown says nothing about either one.
        const group = turn.group ?? request?.group ?? null;
        if (request === null || group === null) {
          await saveSwitchState(kv, state);
          return false;
        }
        // agy's countdown is for one limit; a reading may know of a later one.
        const known = state.out[account]?.[group] ?? 0;
        setOut(state, account, group, Math.max(notice?.backAt ?? 0, known), now());
        await saveSwitchState(kv, state);
        const active = await settle((await read()).view, state, group);
        return (
          state.enabled &&
          active !== null &&
          active !== account &&
          usable(state, active, [group], now())
        );
      });
      if (!resume || !ending.resume || !request?.requestId) return;
      await threads
        .resume(threadId, { failed: ending.failed, requestId: request.requestId })
        .catch(warn(`Antigravity thread ${threadId} not resumed`));
    },

    gone(threadId: string): void {
      turns.delete(threadId);
      requested.delete(threadId);
    },

    /** Pick an account by hand. It is tried again whatever stood against it, and holds until it runs out. */
    pick: (email: string) =>
      serial(async () => {
        try {
          await accounts.pick(email);
        } catch (error) {
          if (error instanceof UnusableSignIn) {
            await change((state) => recordReading(state, email, { status: "signed-out" }, now()));
          }
          throw error;
        }
        await change((state) => forget(state, email));
      }),

    /** Run a sign-in. Its account counts as picked by hand. */
    signIn: (run: () => Promise<void>) =>
      serial(async () => {
        const email = await accounts.signIn(run);
        await change((state) => forget(state, email));
      }),

    remove: (email: string) =>
      serial(async () => {
        await accounts.remove(email);
        await change((state) => forget(state, email));
      }),

    reorder: (emails: readonly string[]) => serial(() => accounts.reorder(emails)),

    setEnabled: (enabled: boolean) =>
      serial(() =>
        change((state) => {
          state.enabled = enabled;
        }),
      ),

    /** The accounts as the menu shows them, after any switch that is due. */
    view: () =>
      serial(async (): Promise<AccountsView & { auto: AutoSwitchView }> => {
        const { view, state } = await read();
        const active = await settle(view, state).catch((error: unknown) => {
          warn("Antigravity account not switched")(error);
          return view.active;
        });
        return { ...view, active, auto: switchView(state, { ...view, active }, now()) };
      }),
  };
}

export type AntigravityAutoSwitch = ReturnType<typeof createAntigravityAutoSwitch>;
