import { type MenuAccount, type MenuProvider, type MenuWindow, WEEK_MINUTES } from "./pool.ts";

/** One window the menu bar item may show, named as its tooltip names it. */
export interface MenuBarCandidate {
  /** Index into the account's `windows`. */
  index: number;
  /** "Session", or "Gemini session" for a window in a model group. */
  label: string;
  /** The name in "Codex weekly limit reached": "weekly", "Gemini weekly", or a CLI name. */
  limitLabel: string;
}

/**
 * The windows an account's menu bar item chooses from. The helper chooses at draw
 * time with `menuBarShown`'s rule, since a passed reset changes the choice between
 * snapshots. Mirrored by `struct MenuBarPick` in native/UsageBar.swift.
 */
export interface MenuBarPick {
  /** The smallest scope. */
  windows: MenuBarCandidate[];
  /** The account's longer shared limits, which show only once used up. */
  limits: MenuBarCandidate[];
  /** Tooltip line saying the item shows a longer window. Null when it shows the smallest scope. */
  fallback: string | null;
}

/** Each provider's shortest limit window. Claude enforces no session limit. */
const SMALLEST_SCOPE: Record<MenuProvider["id"], { minutes: number; name: string }> = {
  codex: { minutes: 300, name: "session" },
  claude: { minutes: WEEK_MINUTES, name: "weekly" },
  antigravity: { minutes: 300, name: "session" },
};

/** "Claude/GPT" + "Session" → "Claude/GPT session"; a window of unknown length keeps its CLI name. */
function tooltipLabel(window: MenuWindow): string {
  if (!window.group) return window.label;
  const label =
    window.windowMinutes === null
      ? window.label
      : window.label.charAt(0).toLowerCase() + window.label.slice(1);
  return `${window.group} ${label}`;
}

/** "Monthly Limit Remaining" → "Monthly", so it reads "… Monthly limit reached". */
function limitLabel(window: MenuWindow): string {
  const label = tooltipLabel(window);
  if (window.group || window.windowMinutes === null)
    return label.replace(/\s+limit(?:\s+remaining)?$/iu, "");
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * The account's shortest shared window. Antigravity reports a session per model
 * group and does not say which group the account is using, so both sessions are
 * candidates and the item shows the lower. When the provider's smallest scope is
 * missing, the next-shortest window stands in and the tooltip says so. Per-model
 * weekly limits only divert that model's requests, so they stand in only when the
 * account reports no shared limit, and never count as a used-up longer limit. A limit
 * the provider says does not currently apply is no candidate.
 */
export function menuBarPick(provider: MenuProvider["id"], windows: MenuWindow[]): MenuBarPick {
  const indexed = windows.flatMap((window, index) =>
    window.inactive === true ? [] : [{ window, index }],
  );
  const shared = indexed.filter(({ window }) => window.model === null);
  const pool = shared.length > 0 ? shared : indexed;
  const length = ({ window }: { window: MenuWindow }) =>
    window.windowMinutes ?? Number.POSITIVE_INFINITY;
  const shortest = Math.min(...pool.map(length));
  const picked = pool.filter((entry) => length(entry) === shortest);
  const limits = pool.filter((entry) => length(entry) > shortest);
  const scope = SMALLEST_SCOPE[provider];
  const fallback =
    picked.length > 0 && (shared.length === 0 || shortest > scope.minutes)
      ? `No ${scope.name} reading, so this shows the next-shortest limit`
      : null;
  const candidate = ({ window, index }: { window: MenuWindow; index: number }) => ({
    index,
    label: tooltipLabel(window),
    limitLabel: limitLabel(window),
  });
  return {
    windows: picked.map(candidate),
    limits: limits.map(candidate),
    fallback,
  };
}

/** What the menu bar item draws, and whether the account is stopped. */
export interface MenuBarShown {
  /** The window drawn. Null when the pool stops the account without naming a window. */
  candidate: MenuBarCandidate | null;
  exhausted: boolean;
  /** Why the account stops, after the provider name: "weekly limit reached", "account used up". */
  reached: string | null;
  /** When the used-up limit resets, if known. */
  resetAt: number | null;
}

/** A window whose reset has passed reads full until the next reading. */
export function remainingAt(window: MenuWindow, now: number): number {
  if (window.resetAt !== null && window.resetAt <= now) return 100;
  return Math.max(0, Math.min(100, 100 - window.usedPercent));
}

/** A known reset beats none, then the later reset, then the longer window. */
function stopsLonger(left: MenuWindow, right: MenuWindow): boolean {
  const reset = (window: MenuWindow) => window.resetAt ?? Number.NEGATIVE_INFINITY;
  if (reset(left) !== reset(right)) return reset(left) > reset(right);
  const length = (window: MenuWindow) => window.windowMinutes ?? Number.POSITIVE_INFINITY;
  return length(left) > length(right);
}

interface Entry {
  candidate: MenuBarCandidate;
  window: MenuWindow;
}

function stoppedBy({ candidate, window }: Entry): MenuBarShown {
  return {
    candidate,
    exhausted: true,
    reached: `${candidate.limitLabel} limit reached`,
    resetAt: window.resetAt,
  };
}

/** Why an account the pool reports exhausted stops, or null once a reset may have lifted that. */
function poolStop(
  account: Pick<MenuAccount, "statusUntil" | "restriction">,
  unreset: Entry[],
  now: number,
): MenuBarShown | null {
  const restriction = account.restriction;
  if (restriction != null && (restriction.resetAt === null || now < restriction.resetAt))
    return {
      candidate: null,
      exhausted: true,
      reached: restriction.reached ?? "account used up",
      resetAt: restriction.resetAt,
    };
  if (account.statusUntil != null && now >= account.statusUntil) return null;
  // No reset has passed since the read, so the unreset windows are those the pool judged.
  const refused = unreset.filter(({ window }) => window.rejected === true);
  return refused.length === 1
    ? stoppedBy(refused[0]!)
    : { candidate: null, exhausted: true, reached: "account used up", resetAt: null };
}

/**
 * What the account's menu bar item shows at `now`. Mirrored by
 * `Account.menuBarWindow(at:)` in native/UsageBar.swift.
 *
 * - A used-up window wins, the smallest scope included: 0% left, or a limit the
 *   provider reports blocked. Of several, the one that holds the account longest
 *   shows: the latest reset first. Any Antigravity group's counts, since agy does not
 *   say which group the account is using.
 * - An account the pool reports exhausted names its restriction first ("spend limit
 *   reached"), as the pool's `blockingResetAt` does. A restriction holds until its own
 *   reset, or until the next read when it has none.
 * - Otherwise an exhausted account names the window the pool refused, when only one
 *   is refused, and else nothing: "account used up". Codex's usage endpoint refuses
 *   every window at once, so several refused windows name no limit. This holds until
 *   `statusUntil`, the first reset after the read, since that reset may have lifted it.
 * - A passed reset reads full, so the item recovers on its own between snapshots.
 * - Otherwise the item shows the lowest percent left in the smallest scope.
 *
 * The helper draws a stopped account as 0% in orange, with "<Provider> <reached>".
 */
export function menuBarShown(
  account: Pick<MenuAccount, "status" | "statusUntil" | "restriction" | "windows"> & {
    menuBar: MenuBarPick;
  },
  now: number,
): MenuBarShown | null {
  const resolve = (candidates: MenuBarCandidate[]) =>
    candidates.flatMap((candidate) => {
      const window = account.windows[candidate.index];
      return window === undefined ? [] : [{ candidate, window }];
    });
  const smallest = resolve(account.menuBar.windows);
  const all = [...smallest, ...resolve(account.menuBar.limits)];
  const unreset = all.filter(({ window }) => window.resetAt === null || window.resetAt > now);
  const usedUp = unreset
    .filter(({ window }) => window.blocked === true || remainingAt(window, now) <= 0)
    .reduce<Entry | null>(
      (best, entry) => (best === null || stopsLonger(entry.window, best.window) ? entry : best),
      null,
    );
  if (usedUp !== null) return stoppedBy(usedUp);
  const stop = account.status === "exhausted" ? poolStop(account, unreset, now) : null;
  if (stop !== null) return stop;
  const shown = smallest.reduce<Entry | null>(
    (best, entry) =>
      best === null || remainingAt(entry.window, now) < remainingAt(best.window, now)
        ? entry
        : best,
    null,
  );
  return shown === null
    ? null
    : { candidate: shown.candidate, exhausted: false, reached: null, resetAt: null };
}
