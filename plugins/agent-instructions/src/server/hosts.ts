import type { ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { Context, Effect, Layer } from "effect";
import { hostContract, hostSignals } from "../contract/host.ts";
import { attempt, PluginApi } from "./plugin-api.ts";

export type HostClient = ExperimentalHostClient<typeof hostContract, typeof hostSignals>;

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const client: HostClient = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });
  let primary: string | null = null;
  return {
    /** Calls this plugin's code on a machine. */
    client,
    /** The machine bb's server runs on. Null while bb cannot say, and then asked again next time. */
    primaryId: Effect.suspend(() =>
      primary !== null
        ? Effect.succeed(primary)
        : attempt(() => bb.sdk.system.config()).pipe(
            Effect.map((config) => (primary = config.primaryHostId ?? null)),
            Effect.orElseSucceed(() => null),
          ),
    ),
    /** Every machine bb knows, or none when bb cannot say. */
    list: attempt(() => bb.sdk.hosts.list()).pipe(Effect.orElseSucceed(() => [])),
  };
});

export class Hosts extends Context.Service<Hosts, Effect.Success<typeof make>>()(
  "agent-instructions/server/Hosts",
) {
  static readonly layer = Layer.effect(Hosts, make);
}
