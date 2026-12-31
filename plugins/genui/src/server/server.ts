// bb-plugin-genui backend: binds bb's tools, calls, commands and events to the
// services that answer them (services.ts). docs/architecture.md maps them.
import { videoPlayerResponse } from "@bb-plugins/video-player";
import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { rpcContract } from "../contract/rpc";
import { registerCli } from "./cli";
import { AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_WEB_OFF } from "./instructions";
import { UiRepair } from "./replies/repair";
import { StoredUis } from "./replies/stored-uis";
import { UsageCounts } from "./replies/usage";
import { rpcHandlers } from "./rpc";
import { SharedSelections } from "./selections";
import { services } from "./services";
import { Settings } from "./settings";
import { registerTools, TOOLS } from "./tools";

/**
 * Origin plugins whose root threads a person reads: none is bb's own New
 * thread page, `side-chat` is bb's side chats, and `t3-composer` is T3
 * Composer's New thread popup. bb records which plugin started a thread, not
 * whether a person asked for it.
 */
const PERSON_ORIGIN_PLUGIN_IDS: ReadonlySet<string | null> = new Set([
  null,
  "side-chat",
  "t3-composer",
]);

export default async function plugin(bb: BbPluginApi) {
  const runtime = await makePluginRuntime(bb, services(bb));
  const { run } = runtime;
  // What bb asks for without waiting is read from the services directly.
  const { settings, selections, repair, storedUis, usage } = await run(
    Effect.all({
      settings: Settings,
      selections: SharedSelections,
      repair: UiRepair,
      storedUis: StoredUis,
      usage: UsageCounts,
    }),
  );

  registerTools(bb, runtime);
  registerCli(bb, runtime);
  bb.rpc.register(
    rpcContract,
    rpcHandlers(runtime, (tags) => bb.rpc.experimental_invalidate(tags)),
  );
  bb.http.route("GET", "/video-player.js", (context) => videoPlayerResponse(context.req.raw));

  bb.agents.configure((context) => {
    // Only sessions whose replies a person reads in chat: not threads another
    // agent spawned (their reply goes back to that agent) and not threads a
    // plugin runs (workflows, automations). A thread whose metadata names a
    // person as its audience always counts: Captain marks its Captains, and
    // `bb genui ask` the subthreads it opens to try a prompt.
    const forPerson =
      context.pluginMetadata.audience === "person" ||
      (context.thread.parentThreadId === null &&
        PERSON_ORIGIN_PLUGIN_IDS.has(context.origin.pluginId));
    // A `bb genui ask` trial keeps its reply as written: a repair would skew what it measures.
    repair.watch(context.thread.id, forPerson && context.pluginMetadata.trial !== true);
    if (!forPerson) return { tools: [], skills: [] };
    return {
      tools: TOOLS,
      skills: [],
      instructions: settings.webLookupsNow() ? AGENT_INSTRUCTIONS : AGENT_INSTRUCTIONS_WEB_OFF,
    };
  });

  bb.events.on("thread.created", ({ thread }) => run(storedUis.inherit(thread)));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
    run(repair.replied(thread.id, lastAssistantText)),
  );
  bb.events.on("thread.archived", ({ thread }) => selections.clear(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    selections.clear(thread.id);
    return run(Effect.andThen(usage.forget(thread.id), storedUis.release(thread)));
  });

  runtime.fork(
    storedUis.sweep.pipe(
      Effect.catch(({ message }) =>
        Effect.logWarning(`could not catch up on threads made or deleted meanwhile: ${message}`),
      ),
    ),
  );
}
