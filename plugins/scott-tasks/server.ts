import { LocalMode } from "./local-mode";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { createStore, registerTasksApi, type TasksApiStore } from "./api";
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
        "Local (default) serves Tasks v1. Linear enables the stateless v2 backend for CLI and RPC. Legacy v1 storage is disabled in Linear mode.",
      options: ["local", "linear"],
      default: "local",
    },
  });

  const setBackend = registerV2(bb);
  const local = new LocalMode(false);
  let db: TasksApiStore | undefined;
  function switchBackend(linear: boolean) {
    if (!linear) db ??= createStore(bb);
    setBackend(linear);
    local.set(!linear);
  }
  settings.onChange((next) => switchBackend(next.backend === "linear"));
  switchBackend((await settings.get()).backend === "linear");
  bb.onDispose(() => local.set(false));
  // Keep a stable identity for attachment helpers. Refuse legacy entry points
  // and late callbacks at the store boundary even after a local → Linear switch.
  function activeStore() {
    if (!local.enabled || !db) throw new Error("Local Tasks storage is disabled");
    return db;
  }
  const store: TasksApiStore = {
    tasks: new Proxy({} as TasksApiStore["tasks"], {
      get: (_, key) => Reflect.get(activeStore().tasks, key),
    }),
    transaction: (operation) => activeStore().transaction(operation),
  };
  registerTasksApi(bb, store);
  registerCrewApi(bb, store);
  registerAttachments(bb, store.tasks, { local });
  registerTasksCli(bb, store, statusPayload(), setBackend.current);
  registerDelegation(bb, store);
  registerParentNotifyRedelivery(bb, store.tasks, local);
  registerLifecycle(bb, store, local);
  // The skill teaches the local commands, which the Linear backend refuses.
  bb.agents.configure(() => ({ tools: [], skills: local.enabled ? ["tasks"] : [] }));

  bb.rpc.register(tasksRpcContract, {
    ping(): { ok: true; version: string } {
      return { ok: true, version: TASKS_PLUGIN_VERSION };
    },
  });
}
