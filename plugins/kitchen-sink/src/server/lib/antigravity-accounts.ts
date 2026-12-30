import { z } from "zod";
import type { Keyring } from "./keyring.ts";
import type { SavedSignIns } from "./saved-sign-ins.ts";

/**
 * agy's sign-in in the keyring (go-keyring, service `gemini`). agy reads
 * `antigravity-unified` first, and once a unified sign-in has happened
 * (`~/.gemini/antigravity-unified-session` exists) it reads only that item.
 * It accepts an older-format payload there too, so switching writes only it.
 */
export const AGY_SERVICE = "gemini";
export const UNIFIED = "antigravity-unified";
/** The pre-unified item: read to adopt an older sign-in, never written. */
export const LEGACY = "antigravity";

const KV_KEY = "antigravity-accounts";
const emailSchema = z.string().min(3).max(320);
const stateSchema = z.object({
  accounts: z.array(emailSchema).max(20),
  selected: emailSchema.nullable(),
  /** Each account's plan name as agy saved it, such as "Google AI Ultra". Not secret. */
  plans: z.record(z.string(), z.string().max(80)).optional(),
});
type State = z.output<typeof stateSchema>;

export type Kv = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};

export type AccountsView = {
  /** Saved Google accounts, in the order they were added. */
  accounts: Array<{ email: string; plan: string | null }>;
  /** The account new agy sessions sign in as, or null when agy is signed out. */
  active: string | null;
};

/**
 * The email and plan name in an agy sign-in payload (plain JSON or go-keyring's
 * base64 form). The payload is otherwise handled as an opaque string.
 */
export function signInInfo(raw: string): { email: string; plan: string | null } | null {
  let text = raw.trim();
  if (text.startsWith("go-keyring-base64:")) {
    text = Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8");
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const email = record["id_token_email"];
    if (typeof email !== "string") return null;
    const normalized = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(normalized) || normalized.length > 320) return null;
    const plan = record["tier_display_name"];
    return {
      email: normalized,
      plan: typeof plan === "string" && plan.trim() ? plan.trim().slice(0, 80) : null,
    };
  } catch {
    return null;
  }
}

type Item = { raw: string; email: string; plan: string | null };

/**
 * Saved Antigravity sign-ins on the bb server's host. Switching writes a saved
 * sign-in into agy's keyring item; new agy sessions then sign in as it. The
 * outgoing account is saved (and read back) before every overwrite, and agy's
 * items are never deleted.
 *
 * A session that started under another account still refreshes its token about
 * hourly and writes it back. `reconcile` notices that, keeps the fresher token
 * under its own account, and puts the selected one back.
 */
export function createAntigravityAccounts(deps: { keyring: Keyring; saved: SavedSignIns; kv: Kv }) {
  const { keyring, saved, kv } = deps;
  let queue: Promise<unknown> = Promise.resolve();
  /** One change at a time, across RPCs and the background check. */
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  }

  async function load(): Promise<State> {
    const parsed = stateSchema.safeParse(await kv.get(KV_KEY));
    return parsed.success ? parsed.data : { accounts: [], selected: null };
  }

  async function store(state: State, before: string): Promise<void> {
    if (JSON.stringify(state) !== before) await kv.set(KV_KEY, state);
  }

  function view(state: State, active: string | null): AccountsView {
    return {
      accounts: state.accounts.map((email) => ({ email, plan: state.plans?.[email] ?? null })),
      active,
    };
  }

  async function readItem(name: string): Promise<Item | null> {
    const raw = await keyring.read(AGY_SERVICE, name);
    const info = raw === null ? null : signInInfo(raw);
    return raw !== null && info !== null ? { raw, ...info } : null;
  }

  /** What agy signs in as: the unified item, else (before any unified sign-in) the older one. */
  async function readLive(): Promise<Item | null> {
    return (await readItem(UNIFIED)) ?? (await readItem(LEGACY));
  }

  async function keep(item: Item, state: State): Promise<void> {
    if ((await saved.read(item.email)) !== item.raw) await saved.write(item.email, item.raw);
    if (!state.accounts.includes(item.email)) state.accounts.push(item.email);
    if (item.plan !== null) state.plans = { ...state.plans, [item.email]: item.plan };
  }

  /** Write `email`'s saved sign-in into agy's item. The current one must already be kept. */
  async function apply(email: string, live: Item | null): Promise<void> {
    const value = await saved.read(email);
    if (value === null || signInInfo(value)?.email !== email) {
      throw new Error(`The saved sign-in for ${email} is missing; add the account again`);
    }
    if (live?.raw === value) return;
    await keyring.write(
      AGY_SERVICE,
      UNIFIED,
      `Password for '${UNIFIED}' on '${AGY_SERVICE}'`,
      value,
    );
  }

  /**
   * Keep the live sign-in, adopt an unknown account (first run, or a sign-in
   * made outside bb) as selected, and put the selected account back after a
   * stale session's write-back. Accounts with no saved sign-in are dropped.
   */
  async function reconcileLocked(): Promise<AccountsView> {
    const state = await load();
    const before = JSON.stringify(state);
    const live = await readLive();
    let active = live?.email ?? null;
    if (live) {
      const isNew = !state.accounts.includes(live.email);
      await keep(live, state);
      if (isNew || state.selected === null) state.selected = live.email;
    }
    const kept = await Promise.all(
      state.accounts.map(async (email) => email === active || (await saved.read(email)) !== null),
    );
    state.accounts = state.accounts.filter((_, index) => kept[index]);
    if (state.selected !== null && !state.accounts.includes(state.selected)) {
      state.selected = active;
    }
    if (live && state.selected !== null && state.selected !== live.email) {
      await apply(state.selected, live);
      active = state.selected;
    }
    await store(state, before);
    return view(state, active);
  }

  return {
    reconcile: () => exclusive(reconcileLocked),

    /** Make `email` the account new agy sessions sign in as. */
    use: (email: string) =>
      exclusive(async () => {
        const current = await reconcileLocked();
        if (!current.accounts.some((account) => account.email === email)) {
          throw new Error(`${email} is not a saved account`);
        }
        await apply(email, await readLive());
        const state = await load();
        const before = JSON.stringify(state);
        state.selected = email;
        await store(state, before);
        return view(state, email);
      }),

    /** Forget a saved account other than the active one. */
    remove: (email: string) =>
      exclusive(async () => {
        const current = await reconcileLocked();
        if (current.active === email) {
          throw new Error("Switch to another account before removing this one");
        }
        const state = await load();
        const before = JSON.stringify(state);
        state.accounts = state.accounts.filter((account) => account !== email);
        if (state.plans) delete state.plans[email];
        await store(state, before);
        await saved.remove(email);
        return view(state, current.active);
      }),

    /**
     * Run a sign-in, which writes agy's item. The current account is kept
     * first; afterwards the new account is kept and selected.
     */
    signIn: (run: () => Promise<void>) =>
      exclusive(async () => {
        await reconcileLocked();
        await run();
        const live = await readItem(UNIFIED);
        if (!live) throw new Error("Antigravity finished signing in but saved no account");
        const state = await load();
        const before = JSON.stringify(state);
        await keep(live, state);
        state.selected = live.email;
        await store(state, before);
        return view(state, live.email);
      }),
  };
}

export type AntigravityAccounts = ReturnType<typeof createAntigravityAccounts>;
