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
  accounts: z.array(emailSchema),
  selected: emailSchema.nullable(),
  /** The account picked by hand, in the menu or by a sign-in outside bb, until it runs out. */
  picked: emailSchema.nullable().default(null),
  /** Each account's plan name as agy saved it, such as "Google AI Ultra". Not secret. */
  plans: z.record(z.string(), z.string().max(80)).optional(),
});
type State = z.output<typeof stateSchema>;

export type Kv = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};

export type AccountsView = {
  /** Saved Google accounts, in the user's order; a new one goes last. */
  accounts: Array<{ email: string; plan: string | null }>;
  /** The account new agy sessions sign in as, or null when agy is signed out. */
  active: string | null;
  /** The account picked by hand, while that pick holds. */
  picked: string | null;
};

/** The payload's JSON text, from plain JSON or go-keyring's base64 form. */
function payloadText(raw: string): string {
  const text = raw.trim();
  return text.startsWith("go-keyring-base64:")
    ? Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8")
    : text;
}

const hasRefreshToken = (raw: string) => /"refresh_token"\s*:\s*"[^"]/.test(payloadText(raw));

/**
 * The email and plan name in an agy sign-in payload. The payload is otherwise
 * handled as an opaque string.
 */
export function signInInfo(raw: string): { email: string; plan: string | null } | null {
  try {
    const parsed: unknown = JSON.parse(payloadText(raw));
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

/** A saved sign-in that is missing or damaged, so its account can't be used. */
export class UnusableSignIn extends Error {
  override name = "UnusableSignIn";
  constructor() {
    super("The account's saved sign-in is missing or damaged; add the account again");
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
export function createAntigravityAccounts(deps: {
  keyring: Keyring;
  saved: SavedSignIns;
  kv: Kv;
  /** Whether Google Cloud is billed. While it is, agy's item only changes by hand. */
  cloud(): Promise<boolean>;
}) {
  const { keyring, saved, kv } = deps;
  /** Counts writes to agy's item, so a reader can tell that the account changed under it. */
  let revision = 0;
  let queue: Promise<unknown> = Promise.resolve();
  /** One change at a time, across RPCs and the background check. */
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  }

  async function load(): Promise<State> {
    const parsed = stateSchema.safeParse(await kv.get(KV_KEY));
    return parsed.success ? parsed.data : { accounts: [], selected: null, picked: null };
  }

  async function store(state: State, before: string): Promise<void> {
    if (JSON.stringify(state) !== before) await kv.set(KV_KEY, state);
  }

  function view(state: State, active: string | null): AccountsView {
    return {
      accounts: state.accounts.map((email) => ({ email, plan: state.plans?.[email] ?? null })),
      active,
      picked: state.picked,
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
    const before = await saved.read(item.email);
    // agy can leave its item without a refresh token after a refused sign-in. That never replaces one.
    const worse = before !== null && hasRefreshToken(before) && !hasRefreshToken(item.raw);
    if (before !== item.raw && !worse) await saved.write(item.email, item.raw);
    if (!state.accounts.includes(item.email)) state.accounts.push(item.email);
    if (item.plan !== null) state.plans = { ...state.plans, [item.email]: item.plan };
  }

  /** Write `email`'s saved sign-in into agy's item. The current one must already be kept. */
  async function apply(email: string, live: Item | null): Promise<void> {
    const value = await saved.read(email);
    if (value === null || signInInfo(value)?.email !== email) throw new UnusableSignIn();
    if (live?.raw === value) return;
    revision++;
    await keyring.write(
      AGY_SERVICE,
      UNIFIED,
      `Password for '${UNIFIED}' on '${AGY_SERVICE}'`,
      value,
    );
  }

  /**
   * Keep the live sign-in, and take an unknown account (first run, or a sign-in
   * made outside bb) as selected. Accounts with no saved sign-in are dropped.
   */
  async function keepLive(): Promise<{ state: State; live: Item | null }> {
    const state = await load();
    const before = JSON.stringify(state);
    const live = await readLive();
    if (live) {
      const isNew = !state.accounts.includes(live.email);
      await keep(live, state);
      if (isNew && state.selected !== null) state.picked = live.email;
      if (isNew || state.selected === null) state.selected = live.email;
    }
    const kept = await Promise.all(
      state.accounts.map(
        async (email) => email === live?.email || (await saved.read(email)) !== null,
      ),
    );
    state.accounts = state.accounts.filter((_, index) => kept[index]);
    const known = (email: string | null) => email !== null && state.accounts.includes(email);
    if (!known(state.picked)) state.picked = null;
    if (!known(state.selected)) state.selected = live?.email ?? null;
    await store(state, before);
    return { state, live };
  }

  /** `keepLive`, then put the selected account back after a stale session's write-back. */
  async function reconcileLocked(): Promise<AccountsView> {
    const { state, live } = await keepLive();
    const { selected } = state;
    if (!live || selected === null || selected === live.email) {
      return view(state, live?.email ?? null);
    }
    if (await deps.cloud()) return view(state, live.email);
    try {
      await apply(selected, live);
      return view(state, selected);
    } catch (error) {
      if (!(error instanceof UnusableSignIn)) throw error;
      const before = JSON.stringify(state);
      state.selected = live.email;
      await store(state, before);
      return view(state, live.email);
    }
  }

  /** Make `email` the account new agy sessions sign in as. */
  const select = (email: string, byHand: boolean) =>
    exclusive(async () => {
      const { state, live } = await keepLive();
      if (!state.accounts.includes(email)) throw new Error("That is not a saved account");
      await apply(email, live);
      const before = JSON.stringify(state);
      state.selected = email;
      if (byHand) state.picked = email;
      else if (state.picked !== email) state.picked = null;
      await store(state, before);
    });

  return {
    reconcile: () => exclusive(reconcileLocked),

    revision: () => revision,

    /** What is stored, without a look at the keyring. */
    saved: (): Promise<Pick<State, "accounts" | "selected">> => load(),

    /** Store a new order: every saved account, once. */
    reorder: (emails: readonly string[]) =>
      exclusive(async () => {
        const { state } = await keepLive();
        const before = JSON.stringify(state);
        if (JSON.stringify([...emails].sort()) !== JSON.stringify([...state.accounts].sort())) {
          throw new Error("The new order must name every saved account once");
        }
        state.accounts = [...emails];
        await store(state, before);
      }),

    /** An automatic choice. It ends a pick of another account. */
    use: (email: string) => select(email, false),

    pick: (email: string) => select(email, true),

    /** The picked account ran out. */
    unpick: () =>
      exclusive(async () => {
        const state = await load();
        await store({ ...state, picked: null }, JSON.stringify(state));
      }),

    /** Forget a saved account other than the active one. */
    remove: (email: string) =>
      exclusive(async () => {
        const { state, live } = await keepLive();
        if (live?.email === email || state.selected === email) {
          throw new Error("Switch to another account before removing this one");
        }
        const before = JSON.stringify(state);
        state.accounts = state.accounts.filter((account) => account !== email);
        if (state.picked === email) state.picked = null;
        if (state.plans) delete state.plans[email];
        await store(state, before);
        await saved.remove(email);
      }),

    /**
     * Run a sign-in, which writes agy's item, and resolve with its account. The
     * current account is kept first; afterwards the new one is kept and picked.
     */
    signIn: (run: () => Promise<void>) =>
      exclusive(async () => {
        await keepLive();
        revision++;
        await run();
        const live = await readItem(UNIFIED);
        if (!live) throw new Error("Antigravity finished signing in but saved no account");
        const state = await load();
        const before = JSON.stringify(state);
        await keep(live, state);
        state.selected = live.email;
        state.picked = live.email;
        await store(state, before);
        return live.email;
      }),
  };
}

export type AntigravityAccounts = ReturnType<typeof createAntigravityAccounts>;
