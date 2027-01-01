import { expect, test } from "vite-plus/test";
import { createMenuState } from "../src/server/lib/menu-state.ts";
import type { Source } from "../src/server/lib/sources.ts";
import type { MenuProvider } from "../src/server/lib/pool.ts";
import { type ExtrasUpdate, NO_EXTRAS, REFUSED_EXTRAS } from "../src/server/lib/extras.ts";
const balance = (value: number): ExtrasUpdate => ({
  resetCredits: null,
  extraUsage: { kind: "balance", balance: value },
});
function source(
  email: string,
  extras: (provider: MenuProvider["id"], id: string, fresh?: boolean) => Promise<ExtrasUpdate>,
  status: "ready" | "disabled" = "ready",
): Source {
  return {
    kind: "pool",
    extras: (fresh) => (provider, id) => extras(provider, id, fresh),
    providers: [
      {
        id: "codex",
        name: "Codex",
        accounts: [
          {
            id: "same-id",
            identity: email,
            plan: null,
            status,
            current: true,
            lastUsedAt: null,
            observedAt: 1,
            heldUntil: null,
            error: null,
            inFlight: 0,
            windows: [
              { label: "Session", usedPercent: 25, resetAt: null, windowMinutes: 300, model: null },
            ],
          },
        ],
      },
    ],
  };
}
const shown = (state: ReturnType<typeof createMenuState>) =>
  state.snapshot().providers[0]!.accounts[0]!;

test("extras that failed with nothing kept say so, and a missing token does not", async () => {
  let next: ExtrasUpdate = {};
  const state = createMenuState(new AbortController().signal, () => {});
  state.setSource(source("a@example.com", async () => next));
  const errorAfter = async (update: ExtrasUpdate) => {
    next = update;
    await state.refresh(true);
    return shown(state).extrasError ?? null;
  };
  const both = "Couldn't read limit resets or extra usage";
  expect(await errorAfter({})).toBe(both);
  // No token: nothing was asked, so the section hides.
  expect(await errorAfter(NO_EXTRAS)).toBeNull();
  // A kept reading outlives a network failure, but not a refusal.
  const { extraUsage } = balance(7);
  expect(await errorAfter({ extraUsage, refused: ["resetCredits"] })).toBe(
    "Couldn't read limit resets",
  );
  expect(await errorAfter(balance(7))).toBeNull();
  expect(await errorAfter({})).toBeNull();
  expect(shown(state).extraUsage).toEqual({ kind: "balance", balance: 7 });
  expect(await errorAfter(REFUSED_EXTRAS)).toBe(both);
  expect(shown(state).extraUsage).toBeNull();
  // Claude's web page can answer for the resets its own endpoint refused.
  const webResetCredits = { count: 1, expiry: null, freshUntil: 1 };
  expect(await errorAfter({ ...REFUSED_EXTRAS, webResetCredits })).toBe(
    "Couldn't read extra usage",
  );
});
