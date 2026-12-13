import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { createStore, registerTasksApi } from "./api";
import { registerCrewApi, requirePluginCaller } from "./api/crew";
import { registerAttachments } from "./attachments";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";
import { registerLifecycle } from "./lifecycle";
import { contract, type Result } from "./shared/v2-contract";
import { registerParentNotifyRedelivery } from "./steer";

const TASKS_PLUGIN_NAME = "Tasks";
export const TASKS_PLUGIN_VERSION = "0.1.2";

const tasksRpcContract = defineRpcContract({
  version: contract.version,
  ping: {
    input: z.null(),
    output: z.object({ ok: z.literal(true), version: z.string() }),
  },
});

function statusPayload() {
  return { name: TASKS_PLUGIN_NAME, version: TASKS_PLUGIN_VERSION };
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info(`${TASKS_PLUGIN_NAME} ${TASKS_PLUGIN_VERSION} loaded`);

  const settings = bb.settings.define({
    backend: {
      type: "select",
      label: "Backend",
      description:
        "Linear is unavailable in this build. Existing Tasks commands use local storage.",
      options: ["local", "linear"],
      default: "local",
    },
  });

  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerCrewApi(bb, store);
  registerAttachments(bb, store.tasks);
  registerTasksCli(bb, store, statusPayload());
  registerDelegation(bb, store);
  registerParentNotifyRedelivery(bb, store.tasks);
  registerLifecycle(bb, store);

  bb.rpc.register(tasksRpcContract, {
    async version(_input, { experimental_caller }): Promise<Result<"version">> {
      requirePluginCaller(experimental_caller, "negotiate the Tasks API");
      if ((await settings.get()).backend !== "local") {
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: "The Linear backend is unavailable in this build.",
            retryAfterMs: null,
            outcome: "no_write",
          },
        };
      }
      return { ok: true, major: 1, minor: 0, capabilities: [] };
    },
    ping(): { ok: true; version: string } {
      return { ok: true, version: TASKS_PLUGIN_VERSION };
    },
  });
}
