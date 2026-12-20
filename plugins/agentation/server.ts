// @smsunarto/bb-plugin-agentation — backend.
//
// The browser toolbar is the only writer of annotation bodies; this backend is
// the durable store, the agent-facing surface, and the change bus that pushes
// agent decisions back to every open bb window.
//
// Wire surfaces, and why each exists:
//   rpc            the toolbar content script and the review panel both talk here
//   GET /events    server-sent events, so a resolve lands in the browser at once
//   agent tools    the loop an agent actually runs (pending → fix → resolve)
//   bb agentation  the same loop for agents that prefer a shell

import { instructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { annotationDeliveryModes } from "./lib/delivery.ts";
import { wireLocalServer } from "./lib/local-server-wiring.ts";
import { countByStatus, migrations, pruneClosed } from "./lib/store.ts";
import { registerCli } from "./server/cli.ts";
import { registerThreadLifecycle } from "./server/recovery.ts";
import { registerRpc } from "./server/rpc.ts";
import { AnnotationService } from "./server/service.ts";
import { ChangeBus, registerSseRoutes } from "./server/sse.ts";
import { registerTools } from "./server/tools.ts";

export { rpcContract } from "./server/rpc.ts";

// Agent-facing text, editable in Agent Instructions → Plugin prompts.
const files = instructionFiles(import.meta.url);

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    deliveryMode: {
      type: "select",
      label: "When sending to an active thread",
      description:
        "Default follows bb's “Steer running threads on Enter” setting. Queue and Steer override it. Idle threads always start immediately.",
      options: [...annotationDeliveryModes],
      default: "Default",
    },
    defaultThread: {
      type: "string",
      label: "Default thread ID",
      description:
        "Send new feedback here automatically. Leave empty to stage it for manual delivery.",
      default: "",
    },
    retentionDays: {
      type: "string",
      label: "Days to keep resolved annotations",
      default: "7",
    },
    localServer: {
      type: "boolean",
      label: "Shared server per machine",
      description:
        "Keeps agentation-mcp serving localhost:4747 on every connected machine, for Agentation toolbars outside bb and the stdio agentation MCP entry. Needs agentation-mcp on the machine's PATH; leaves the port alone when another process already serves it.",
      default: false,
    },
  });
  const localServer = wireLocalServer(bb, async () => (await settings.get()).localServer);

  const db = bb.storage.database();
  bb.storage.migrate(db, migrations);

  const bus = new ChangeBus(bb, db);
  const service = new AnnotationService({ bb, db, bus, settings });

  registerThreadLifecycle(bb, db, bus, service);
  registerSseRoutes(bb, db, bus);
  registerRpc(bb, service);
  registerTools(bb, service, bus, files);
  registerCli(bb, service);

  // -------------------------------------------------------------------------
  // Housekeeping
  // -------------------------------------------------------------------------

  bb.background.schedule("prune", "17 4 * * *", async () => {
    const values = await settings.get();
    const days = Number.parseInt(values.retentionDays, 10);
    const removed = pruneClosed(db, Number.isFinite(days) ? days : 7);
    if (removed > 0) bb.log.info(`pruned ${removed} closed annotations`);
  });

  settings.onChange(() => {
    bus.broadcast({ type: "config", sessionId: null });
    void localServer.sync();
  });

  bb.onDispose(() => {
    localServer.dispose();
    bus.dispose();
  });

  bb.log.info(`ready — ${countByStatus(db).pending} pending annotations`);
}
