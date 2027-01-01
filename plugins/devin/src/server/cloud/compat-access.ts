import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CloudError } from "./connection.ts";

const owner = z.string().min(1);
const personal = "Devin Cloud requires a personal BB server with one owner.";
export const ownerContract = { input: z.null(), output: owner };

// A server-side plugin RPC acts for BB's owner. A browser, agent or another
// plugin cannot nominate an account, even on the first request after setup.
export function ownerRpc(pluginId: string) {
  return async (_: null, context: ExperimentalPluginRpcHandlerContext) => {
    const caller = context.experimental_caller;
    if (caller.kind !== "plugin" || caller.pluginId !== pluginId) throw new CloudError(personal);
    return context.experimental_user.id;
  };
}

const person = z.object({
  several: z.literal(false),
  person: z.object({ id: owner, isOwner: z.literal(true), removedAt: z.null() }),
});

export async function personalAccess(bb: BbPluginApi, signal: AbortSignal) {
  const { sdk } = bb;
  const people = "experimental_people" in sdk ? sdk.experimental_people : undefined;
  async function current() {
    signal.throwIfAborted();
    if (people !== undefined) {
      if (
        !people ||
        typeof people !== "object" ||
        !("me" in people) ||
        typeof people.me !== "function"
      )
        throw new CloudError(personal);
      const result = person.safeParse(await people.me({ signal }));
      if (!result.success) throw new CloudError(personal);
      return result.data.person.id;
    }
    // 0.52.1 predates BB sharing. Unknown server builds without a people
    // API cannot prove this property.
    const version = await sdk.system.version({ signal });
    if (version.currentVersion !== "0.52.1") throw new CloudError(personal);
    return sdk.plugins.callRpc({
      pluginId: bb.pluginId,
      method: "cloudOwner",
      input: null,
      outputSchema: owner,
      signal,
    });
  }
  const id = await current();
  let valid = true;
  function assertOwner(userId?: string) {
    signal.throwIfAborted();
    if (!valid || !id || (userId !== undefined && userId !== id)) throw new CloudError(personal);
  }
  return {
    assertOwner,
    async check() {
      assertOwner();
      if (people !== undefined) {
        try {
          assertOwner(await current());
        } catch (error) {
          valid = false;
          throw error;
        }
      }
    },
  };
}
