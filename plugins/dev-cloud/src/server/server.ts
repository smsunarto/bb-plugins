import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Layer, Schedule } from "effect";
import * as z from "zod";
import { devCloudContract } from "../shared/contract.ts";
import { DevCloud } from "./dev-cloud.ts";
import { Gcloud } from "./gcloud.ts";

/** The plugin on a Google Cloud of choice, for tests. */
export const devCloudPlugin = (gcloud: Layer.Layer<Gcloud>) => async (bb: BbPluginApi) => {
  const settings = bb.settings.define({
    hostId: {
      type: "string",
      label: "Machine ID",
      description: "The cloud machine’s ID in bb, from `bb machine list`.",
      experimental_schema: z.string().regex(/^host_\w+$/, "A machine ID begins with host_"),
      default: "host_9uckh2hkn7",
    },
    idleMinutes: {
      type: "number",
      label: "Minutes until it sleeps",
      description: "How long no thread has run on it before it is shut down.",
      // Up to 12 hours, so the time it goes to sleep needs no date.
      experimental_schema: z.number().int().min(1).max(720),
      default: 60,
    },
  });
  const layer = DevCloud.layer(bb, () => settings.get()).pipe(Layer.provide(gcloud));
  const runtime = await makePluginRuntime(bb, layer);

  bb.background.service("sleep-timer", {
    start: runtime.service(
      DevCloud.use((devCloud) => devCloud.tick).pipe(
        // Whatever can't be read now leaves the machine on, and is read again in a minute.
        Effect.catch(({ message }) => Effect.logWarning(`Skipped a look: ${message}`)),
        Effect.repeat(Schedule.spaced("1 minute")),
      ),
    ),
  });
  // Also counts a run that is over, archived or deleted before the next look.
  bb.events.on("thread.active", ({ thread }) =>
    runtime.run(DevCloud.use((devCloud) => devCloud.threadStarted(thread.environmentId))),
  );
  bb.rpc.register(devCloudContract, {
    state: () => runtime.run(DevCloud.use((devCloud) => devCloud.view)),
    check: () => runtime.run(DevCloud.use((devCloud) => devCloud.check)),
    wake: () => runtime.run(DevCloud.use((devCloud) => devCloud.wake)),
  });
};

export default devCloudPlugin(Gcloud.layer);
