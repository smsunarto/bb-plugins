// SlopCop — configurable GitHub issue and PR rules that dispatch BB agents.
//
// Flow: a watcher polls each watched repo with `gh`, detects the
// draft -> ready-for-review edge, matches PRs against enabled rules, and spawns
// a review thread per match. When that thread goes idle, SlopCop verifies the
// outcome against GitHub itself rather than trusting the agent's transcript.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import { Layer } from "effect";
import { createSlopCopCli } from "./lib/cli";
import { registerFeedback } from "./lib/feedback";
import { createWatcher } from "./lib/poller";
import { createReconciler } from "./lib/reconcile";
import { registerReviewCheckout } from "./lib/review-checkout";
import { createRpcHandlers, createSourceControlHandlers } from "./lib/rpc";
import { createServerContext, rpcContract } from "./lib/server-context";
import { sourceControlRpcContract } from "./lib/source-control-contract";

export { rpcContract };
export { FAILURE_EVENT_LIMIT, FAILURE_EVENT_TYPES, latestErrorDetail } from "./lib/reconcile";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const advanceCheckout = registerReviewCheckout(bb);
  const runtime = await makePluginRuntime(bb, Layer.empty);
  const ctx = createServerContext(bb, runtime, advanceCheckout);
  const reconciler = createReconciler(ctx);

  reconciler.registerThreadEvents();
  bb.background.service("watcher", { start: runtime.service(createWatcher(ctx, reconciler)) });

  bb.rpc.register(rpcContract, createRpcHandlers(ctx));
  registerFeedback(ctx);
  // A separate registration, so only these two methods are discoverable.
  bb.rpc.register(sourceControlRpcContract, createSourceControlHandlers(ctx), {
    experimental_discoverable: true,
    experimental_description:
      "SlopCop's GitHub review state for one pull request, with a re-run of its review, for Source Control's Review rail.",
  });
  bb.cli.register(createSlopCopCli(ctx));

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
