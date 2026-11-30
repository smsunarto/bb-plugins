import { type MenuProvider, type MenuWindow, WEEK_MINUTES } from "./pool.ts";

/** One window the menu bar item may show, named as its tooltip names it. */
export interface MenuBarCandidate {
  /** Index into the account's `windows`. */
  index: number;
  /** "Session", or "Gemini session" for a window in a model group. */
  label: string;
}

/**
 * What an account's menu bar item shows: its smallest-scope limit, unless a longer
 * limit is used up. The helper decides at draw time, since a passed reset changes
 * both between snapshots: it shows a used-up window from `limits` (0% left, the latest
 * reset first), and otherwise the lowest percent left among `windows`.
 * Mirrored by `struct MenuBarPick` in native/UsageBar.swift.
 */
export interface MenuBarPick {
  windows: MenuBarCandidate[];
  /**
   * The account's longer shared limits. One that is used up stops the account whatever
   * the smallest scope says, so the item shows it instead.
   */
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

/**
 * The account's shortest shared window. Antigravity reports a session per model
 * group and does not say which group the account is using, so both sessions are
 * candidates and the item shows the lower. When the provider's smallest scope is
 * missing, the next-shortest window stands in and the tooltip says so. Per-model
 * weekly limits only divert that model's requests, so they stand in only when the
 * account reports no shared limit, and never count as a used-up longer limit.
 */
export function menuBarPick(provider: MenuProvider["id"], windows: MenuWindow[]): MenuBarPick {
  const indexed = windows.map((window, index) => ({ window, index }));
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
  });
  return {
    windows: picked.map(candidate),
    limits: limits.map(candidate),
    fallback,
  };
}
