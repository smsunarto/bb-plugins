import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Layer } from "effect";
import { machinesContract } from "../shared/contract.ts";
import { machinesCli } from "./lib/cli.ts";
import { createSampler } from "./lib/sampler.ts";

/** How long the first question after a start waits for bb to say which machines there are. */
const FIRST_LIST_MS = 5_000;

/** A little longer than a machine may take, so its own failure is what gets shown. */
const RETRY_MS = 17_000;

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const runtime = await makePluginRuntime(bb, Layer.empty);
  const sampler = createSampler(bb);
  bb.background.service("sampler", { start: runtime.service(sampler.service) });
  bb.rpc.register(machinesContract, {
    async overview({ detail }) {
      // An empty list would read as "no machines", which nobody knows yet.
      const until = Date.now() + FIRST_LIST_MS;
      while (!sampler.isKnown && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (!sampler.isKnown) throw new Error("bb has not listed its machines yet");
      return sampler.overview(detail);
    },
    retry: async ({ machineId }) => ({ ok: await sampler.refresh(RETRY_MS, { machineId }) }),
  });
  bb.cli.register(machinesCli(sampler));
}
