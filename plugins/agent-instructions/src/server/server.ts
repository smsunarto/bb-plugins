import { defineCli, type BbPluginApi, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import { Effect, Option } from "effect";
import { contract } from "../contract/contract.ts";
import { resolveDevinDir } from "../files/devin-links.ts";
// workaround:agent-instructions/codex-file-citations begin
import { withCodexFileCitations } from "./codex-file-citations.ts";
// workaround:agent-instructions/codex-file-citations end
import { add } from "./command/add.ts";
import { catalogCommand } from "./command/catalog.ts";
import { editCommands } from "./command/edit.ts";
import { list } from "./command/list.ts";
import { pathCommand } from "./command/path.ts";
import { preview } from "./command/preview.ts";
import { publishCommand } from "./command/publish.ts";
import { remove } from "./command/remove.ts";
import { syncCommand } from "./command/sync.ts";
import { Followups } from "./followups.ts";
import { surfaced } from "./plugin-api.ts";
import { DevinPublisher } from "./publish/devin.ts";
import { Publisher } from "./publish/publisher.ts";
import { RemovedTargets } from "./removed-targets.ts";
import { READS, rpcMethods, type RpcMethods } from "./rpc.ts";
import { pluginServices, type Run } from "./services.ts";
import { Sessions } from "./sessions.ts";
import { SourceStore } from "./source/store.ts";
import { MirrorSync } from "./sync/mirror-sync.ts";

/** The longest unloading waits for running publishes, syncs and disk work, together. */
const DISPOSE_DEADLINE_MS = 3_000;

type Options = { disposeDeadlineMs?: number; devinDir?: string | null };

/**
 * The server entry, with its dispose deadline and Devin config directory as
 * parameters so tests need not wait out the real one or touch a real machine's.
 */
export function createPlugin({ disposeDeadlineMs = DISPOSE_DEADLINE_MS, devinDir }: Options = {}) {
  return async (bb: BbPluginApi): Promise<void> => {
    let unloading = false;
    let close = async () => {};

    // bb awaits this before it drops the instance, with no deadline of its own. It comes before
    // anything is awaited, because bb also discards instances that are still loading.
    bb.onDispose(async () => {
      unloading = true;
      const closed = Effect.promise(close).pipe(Effect.timeoutOption(disposeDeadlineMs));
      if (Option.isNone(await Effect.runPromise(closed)))
        bb.log.warn(
          "dispose: the plugin was still busy at the deadline; letting it finish on its own",
        );
    });

    try {
      await start(bb, {
        devinDir: resolveDevinDir({ devinDir }),
        // Leaves time to interrupt what is still running after it.
        graceMs: (disposeDeadlineMs * 2) / 3,
        onClose: (closing) => (close = closing),
        isUnloading: () => unloading,
      });
    } catch (error) {
      if (!unloading) throw error;
    }
  };
}

export default createPlugin();

/**
 * Stops everything that writes on its own. A publish left running would keep
 * writing the user tier from this instance's old catalog after the next
 * instance has published.
 */
const stopWork = Effect.gen(function* () {
  const store = yield* SourceStore;
  const publisher = yield* Publisher;
  const devin = yield* DevinPublisher;
  const sync = yield* MirrorSync;
  yield* Effect.all([store.unwatch, publisher.stop, devin.stop, sync.stop], {
    concurrency: "unbounded",
    discard: true,
  });
});

async function start(
  bb: BbPluginApi,
  {
    devinDir,
    graceMs,
    onClose,
    isUnloading,
  }: {
    devinDir: string | null;
    graceMs: number;
    onClose: (close: () => Promise<void>) => void;
    isUnloading: () => boolean;
  },
): Promise<void> {
  let closeRuntime = async () => {};
  onClose(() => closeRuntime());
  const runtime = await makePluginRuntime(
    { log: bb.log, onDispose: (hook) => (closeRuntime = async () => hook()) },
    pluginServices(bb, { devinDir, graceMs }),
    { drainMs: graceMs },
  );
  onClose(async () => {
    // The runtime takes no new calls once it is closing, and waits for this one.
    const stopped = runtime.run(stopWork);
    await Promise.all([stopped, closeRuntime()]);
  });
  const run: Run = (effect) => runtime.run(surfaced(effect));

  const methods: RpcMethods = await run(rpcMethods);
  const handler =
    (name: string, method: unknown) =>
    (input: unknown, { experimental_signal }: { experimental_signal: AbortSignal }) => {
      const answer = typeof method === "function" ? method(input) : method;
      return runtime.run(surfaced(answer), READS.has(name) ? experimental_signal : undefined);
    };
  bb.rpc.register(
    contract,
    Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [name, handler(name, method)]),
    ) as PluginRpcHandlers<typeof contract>,
  );

  bb.cli.register(
    defineCli({
      name: "agent-instructions",
      summary:
        "Manage global cross-project BB instructions, scoped rules, and shared skills (put repo-specific skills in <repo>/.agents/skills/<name>/, not here)",
      commands: {
        path: pathCommand(run),
        sync: syncCommand(run),
        list: list(run),
        add: add(run),
        remove: remove(run),
        preview: preview(run),
        catalog: catalogCommand(run),
        publish: publishCommand(run),
        ...editCommands(run),
      },
    }),
  );

  bb.background.service("mirror-sync", {
    start: runtime.service(Effect.flatMap(MirrorSync, (sync) => sync.service)),
  });

  bb.events.on("experimental_host.deleted", ({ host }) =>
    runtime.fork(
      Effect.gen(function* () {
        yield* (yield* RemovedTargets).hostRemoved(host);
        yield* (yield* MirrorSync).forget(host.id);
      }),
    ),
  );

  const store = await run(SourceStore);
  await run(store.load);
  if (isUnloading()) return;
  if (store.source.blocked() === null) {
    runtime.fork(Effect.flatMap(Followups, (followups) => followups.publishAll));
    runtime.fork(Effect.flatMap(RemovedTargets, (removed) => removed.check));
  }

  const sessions = await run(Sessions);
  // `configure`, unlike `contributeInstructions`, sees the host, provider,
  // and model a thread resolves with, which is what rules match on.
  bb.agents.configure((session) => {
    let instructions = sessions.resolve(session.thread.id, session);
    // workaround:agent-instructions/codex-file-citations begin
    instructions = withCodexFileCitations(instructions, session.provider.id);
    // workaround:agent-instructions/codex-file-citations end
    return { tools: [], skills: [], ...(instructions === null ? {} : { instructions }) };
  });
}
