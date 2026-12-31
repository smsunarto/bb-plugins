/** What an RPC handler may be here: a plain answer, or an effect that gives one. */
import type { ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { captainContract } from "../../contract/rpc.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { attempt, orFail, type Work } from "../effects.ts";
import { Refusal } from "../output.ts";
import type { Captain } from "../registry.ts";

type SdkHandlers = ExperimentalPluginRpcHandlersWithContext<typeof captainContract>;
export type RpcName = keyof SdkHandlers;

/** The contract's handlers, each answering directly or with an effect. A throw is a failure. */
export type Handlers = {
  [K in RpcName]: (
    ...args: Parameters<SdkHandlers[K]>
  ) => Awaited<ReturnType<SdkHandlers[K]>> | Work<Awaited<ReturnType<SdkHandlers[K]>>>;
};

type Answer<A> = A | Work<A>;

/** Run a handler, and take a throw from it as its failure. */
export const answer = <A>(run: () => Answer<A>): Work<A> =>
  Effect.flatMap(attempt(run), (given) =>
    Effect.isEffect(given) ? (given as Work<A>) : Effect.succeed(given),
  );

/** bb shows the user a plain `Error`, so a refusal keeps only its reasons. */
export const plainRefusals = <A>(self: Work<A>): Work<A> =>
  Effect.mapError(orFail(self), (error) =>
    error instanceof Refusal ? new Error(error.message, { cause: error }) : error,
  );

/** Run a user-only RPC handler, converting `Refusal` errors to plain `Error`s. */
export const asUser = <A>(
  caller: { kind: string },
  reason: string,
  run: () => Answer<A>,
  fix = "use the Captain's banner",
): Work<A> =>
  caller.kind === "client"
    ? plainRefusals(answer(run))
    : Effect.fail(new Error(`${reason}; ${fix}`));

type Refused = { ok: false; blockers: Refusal["blockers"] };

/** Give a refusal back as an answer the form shows beside its fields. */
export const refusalAsResult = <A>(self: Work<A>): Work<A | Refused> =>
  orFail(self).pipe(
    Effect.catch((error) =>
      error instanceof Refusal
        ? Effect.succeed<Refused>({ ok: false, blockers: error.blockers })
        : Effect.fail(error),
    ),
  );

/** The live Captain an RPC names. Throws for anything else. */
export function liveCaptain(deps: Pick<CommandDeps, "registry">, captainId: string): Captain {
  const captain = deps.registry.get(captainId);
  if (captain === null) throw new Error(`${captainId} is not a live Captain`);
  return captain;
}
