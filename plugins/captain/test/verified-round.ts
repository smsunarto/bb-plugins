import { Effect } from "effect";
import type { verifyRound } from "../src/server/rounds.ts";

/** Stands in for `verifyRound` in tests of what comes after a passed Review; `rounds.test.ts` drives the gate itself. */
export const verifiedRound: typeof verifyRound = () =>
  Effect.succeed({ classified: undefined, commit: () => Effect.succeed(undefined) });
