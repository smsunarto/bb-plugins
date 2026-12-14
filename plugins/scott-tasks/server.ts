import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { createStore, registerTasksApi } from "./api";
import { registerCrewApi } from "./api/crew";
import { registerAttachments } from "./attachments";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";
import { registerLifecycle } from "./lifecycle";
import { registerV2 } from "./v2";
import { registerParentNotifyRedelivery } from "./steer";

const TASKS_PLUGIN_NAME = "Tasks";
export const TASKS_PLUGIN_VERSION = "0.1.2";

const tasksRpcContract = defineRpcContract({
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
        "Local (default) serves Tasks v1. Linear enables the stateless v2 backend for CLI and RPC. Legacy v1 RPCs stay local.",
      options: ["local", "linear"],
      default: "local",
    },
  });

  const setBackend = registerV2(bb);
  settings.onChange((next) => setBackend(next.backend === "linear"));
  setBackend((await settings.get()).backend === "linear");
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerCrewApi(bb, store);
  registerAttachments(bb, store.tasks);
  registerTasksCli(bb, store, statusPayload(), setBackend.current);
  registerDelegation(bb, store);
  registerParentNotifyRedelivery(bb, store.tasks);
  registerLifecycle(bb, store);

  bb.rpc.register(tasksRpcContract, {
    ping(): { ok: true; version: string } {
      return { ok: true, version: TASKS_PLUGIN_VERSION };
    },
  });
}
