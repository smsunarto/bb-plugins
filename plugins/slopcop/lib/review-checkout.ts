import type { BbPluginApi } from "@get-bb/plugin-sdk";
import path from "node:path";
import type { z } from "zod";
import {
  checkoutResource,
  reviewCheckoutContract,
  reviewRef,
  reviewTarget,
} from "./review-checkout-contract";

/** Moves a review thread's worktree to a newer PR head; see `advanceCheckout` in host.ts. */
export type AdvanceCheckout = (
  hostId: string,
  input: z.infer<typeof reviewCheckoutContract.advance.input>,
) => Promise<void>;

export function registerReviewCheckout(bb: BbPluginApi): AdvanceCheckout {
  const host = bb.hosts.experimental_client({ contract: reviewCheckoutContract });
  bb.experimental_environments.register({
    apiVersion: 2,
    id: "slopcop-review",
    displayName: "SlopCop PR Worktree",
    description: "Review the pinned GitHub PR head, including deleted source branches.",
    icon: "GitBranch",
    // gitRemote, not projectCheckout: on a new machine projectCheckout makes core
    // clone the full repository before create runs, even when the machine image
    // already holds a clone. The host finds or partially clones one instead.
    requires: { gitRemote: true },
    inputs: reviewTarget,
    async create(context) {
      const call = { hostId: context.host.id, signal: context.signal };
      context.report.step("Finding a clone of the repository");
      const { source } = await host.call(
        "resolveSource",
        { remote: context.gitRemote, preferred: context.projectCheckout?.path ?? null },
        { ...call, timeoutMs: 600_000 },
      );
      // No setup(path) call: core runs setup after create returns, once the
      // worktree exists. bb claims the returned path when create returns and
      // fails the create if another environment holds it.
      const resource = {
        source,
        path: path.join(path.dirname(source), ".slopcop-reviews", context.pathKey),
        ref: reviewRef(context.environment.id),
      };
      context.report.step("Checking out the PR head");
      const prepared = await host.call(
        "prepare",
        { ...resource, ...context.inputs },
        { ...call, timeoutMs: 300_000 },
      );
      return {
        status: "created",
        path: prepared.path,
        ownsPath: true,
        resource,
        mergeBaseBranch: context.inputs.head,
      };
    },
    async remove(context) {
      if (!context.hostId || !context.resource) return { status: "removed" };
      const resource = checkoutResource.parse(context.resource);
      const call = { hostId: context.hostId, signal: context.signal, timeoutMs: 150_000 };
      await host.call("remove", resource, call);
      // A follow-up review advances an environment made before v2 through the
      // environment-keyed ref, so delete that one too. The worktree is gone by
      // now, so this call only deletes the ref.
      const advancedRef = context.environment ? reviewRef(context.environment.id) : resource.ref;
      if (advancedRef !== resource.ref) {
        await host.call("remove", { ...resource, ref: advancedRef }, call);
      }
      return { status: "removed" };
    },
  });
  return async (hostId, input) => {
    await host.call("advance", input, { hostId, timeoutMs: 300_000 });
  };
}
