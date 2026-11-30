import { accountListSchema, type MenuAccount, poolProviders } from "../../src/server/lib/pool.ts";
import livePool from "./pool-accounts.json";

type Recorded = (typeof livePool)[number];
type RecordedWindow = Recorded["limitWindows"][number];

/** A pool account as Account Pooler sends it, with the fields the recording leaves null typed. */
export type PoolAccount = Omit<Recorded, "usageRestriction" | "limitWindows"> & {
  usageRestriction: { reason: string; resetAt: number | null } | null;
  limitWindows: (Omit<RecordedWindow, "status"> & { status: string | null })[];
};

/** One Codex window: its utilization (0..1), reset, and the pool's verdict. */
export interface CodexWindow {
  used: number;
  resetAt: number;
  status: "allowed" | "rejected" | null;
  /** "header" for `x-codex-<slot>-over-limit` verdicts; "usage" (the default) for the usage endpoint's. */
  source?: "header" | "usage";
}

/** A reset the review repros count from. */
export const RESET_T = Date.parse("2026-11-30T02:00:00Z");

/** The recorded pool with codex-2 in use and its session, weekly, status, and restriction set. */
export function codexPool(options: {
  session: CodexWindow;
  weekly: CodexWindow;
  status?: Recorded["status"];
  restriction?: PoolAccount["usageRestriction"];
}): PoolAccount[] {
  const pool: PoolAccount[] = structuredClone(livePool);
  const account = pool.find((account) => account.id === "codex-2")!;
  account.inFlight = 1;
  account.status = options.status ?? "exhausted";
  account.usageRestriction = options.restriction ?? null;
  for (const [index, window] of [options.session, options.weekly].entries())
    account.limitWindows[index] = {
      ...account.limitWindows[index]!,
      utilization: window.used,
      resetAt: window.resetAt,
      status: window.status,
      source: window.source ?? "usage",
    };
  return pool;
}

/** codex-2 from `pool` as the menu reads it at `readAt`. */
export function codexAccount(pool: PoolAccount[], readAt: number): MenuAccount {
  return poolProviders(accountListSchema.parse(pool), readAt)
    .flatMap((provider) => provider.accounts)
    .find((account) => account.id === "codex-2")!;
}
