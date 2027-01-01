import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { CLOUD_PROVIDER_ID } from "../../shared/cloud.ts";
import { personalAccess } from "./compat-access.ts";
import { compatibilityArchive } from "./compat-archive.ts";
import { bindings, cloudThread, isBootstrap } from "./compat-binding.ts";
import { compatibilityHistory } from "./compat-history.ts";
import { compatInteractions } from "./compat-interactions.ts";
import { compatLinks } from "./compat-links.ts";
import { replayJournal } from "./compat-replay.ts";
import { CloudError } from "./connection.ts";
import { promptText } from "./live.ts";
import { identity, type Journal } from "./store.ts";
import { describeError, type CloudSync } from "./sync.ts";
import type { CloudHost, ExternalHost, Host, Identity, Turn } from "./types.ts";

type Access = Awaited<ReturnType<typeof personalAccess>>;

// workaround:devin-external-sessions
// An older BB thread has a regular provider identity. Even after an upgrade,
// core's external session port owns only the identities it created itself.
export function compatibility(bb: BbPluginApi, store: Journal, current: () => CloudSync) {
  const db = bb.storage.database();
  const links = compatLinks(db);
  const ledger = replayJournal(db);
  const pinned = store.connection()?.compatibility === 1;
  let active: ReturnType<typeof adapt> | undefined;

  function adapt(
    bridge: Host,
    signal: AbortSignal,
    importProject: string | undefined,
    access: Access,
    native?: ExternalHost,
  ) {
    const link = bindings(bb, bridge, links, signal);
    const history = compatibilityHistory(bb, bridge, links, store, signal);
    const archive = compatibilityArchive(bb, store, current, signal);
    function core(threadId: string) {
      return native && !links.byThread(threadId) ? native : undefined;
    }
    const externalSessions: ExternalHost = {
      compatibility: !native,
      assertOwner: access.assertOwner,
      project(args) {
        if (native && !pinned) return native.project(args);
        if (args.projectId && importProject && args.projectId !== importProject)
          throw new CloudError("Restore the original import project before syncing.");
        return args.projectId ?? importProject ?? "proj_personal";
      },
      async checkProject(id) {
        await access.check();
        if (native && !pinned) return;
        try {
          const project = await bb.sdk.projects.get({ projectId: id, signal });
          if (project.id === id) return;
        } catch {
          signal.throwIfAborted();
        }
        throw new CloudError("Restore the Devin Cloud import project and retry.");
      },
      bind: (input) => (native ? native.bind(input) : link.bind(input)),
      reflect: (input) => (core(input.threadId) ?? archive).reflect(input),
      revoke: (input) => (core(input.threadId) ?? archive).revoke(input),
      replay: (input) => (core(input.threadId) ?? history).replay(input),
    };
    if (native && !pinned) {
      return {
        host: { ...bridge, externalSessions: native },
        link,
        history,
        archive,
        access,
        native,
      };
    }
    const host: CloudHost = {
      ...bridge,
      externalSessions,
      emit(threadId, deltas) {
        access.assertOwner();
        if (core(threadId)) bridge.emit(threadId, deltas);
        else history.emit(threadId, deltas);
      },
      requestInteraction: native
        ? bridge.requestInteraction.bind(bridge)
        : compatInteractions(bb, bridge),
    };
    return { host, link, history, archive, access, native };
  }

  function session() {
    if (!active) throw new CloudError("Connect Devin Cloud in Settings → Devin before sending.");
    active.access.assertOwner();
    return active;
  }

  function gate(ctx: MessageDispatchHookContext) {
    const { thread, input } = ctx;
    const adapter = session();
    if (adapter.native && !links.byThread(thread.id)) return;
    if (thread.archivedAt !== null || adapter.archive.busy(thread.id))
      throw new CloudError("Wait for the archive change to finish before sending.");
    if (adapter.history.busy(thread.id))
      throw new CloudError("Wait for history to finish syncing.");
    const row = store.forThread(thread.id);
    if (row) {
      current().checkSend({ ...identity(row), input: [...input.blocks] });
      return;
    }
    if (!current().connected) throw new CloudError("Devin Cloud is offline.");
    if (ctx.originPluginId === bb.pluginId && isBootstrap(input.blocks)) return;
    if (links.byThread(thread.id))
      throw new CloudError("Wait for BB to finish linking this session.");
    promptText([...input.blocks]);
  }

  function onArchive(threadId: string, archivedAt: number | null) {
    if (!active || !links.byThread(threadId)) return undefined;
    return active.archive.change(threadId, archivedAt);
  }

  return {
    register(native: boolean) {
      if (native && !pinned) return;
      bb.experimental_hooks.on("message.dispatch", (ctx) => {
        if (ctx.thread.providerId === CLOUD_PROVIDER_ID) {
          try {
            gate(ctx);
          } catch (error) {
            return { action: "reject", message: describeError(error) };
          }
        }
        return { action: "proceed" };
      });
      bb.events.on("thread.archived", ({ thread }) => {
        return thread.providerId === CLOUD_PROVIDER_ID
          ? onArchive(thread.id, thread.archivedAt)
          : undefined;
      });
      bb.events.on("thread.unarchived", ({ thread }) => {
        return thread.providerId === CLOUD_PROVIDER_ID ? onArchive(thread.id, null) : undefined;
      });
    },
    async connect(bridge: Host, signal: AbortSignal, project?: string, native?: ExternalHost) {
      const access = native
        ? {
            assertOwner: (userId?: string) => native.assertOwner(userId),
            async check() {
              native.assertOwner();
            },
          }
        : await personalAccess(bb, signal);
      signal.throwIfAborted();
      access.assertOwner();
      active = adapt(bridge, signal, project, access, native);
      signal.addEventListener(
        "abort",
        () => {
          active = undefined;
        },
        { once: true },
      );
      return active.host;
    },
    async start(threadId: string) {
      const adapter = session();
      await adapter.access.check();
      return adapter.link.start(threadId, (args) => current().prepare(args));
    },
    async send(params: Turn) {
      const adapter = session();
      if (!adapter.native && adapter.link.consume(params)) return;
      await adapter.access.check();
      await current().send(params);
    },
    async stop(ref: Identity) {
      const adapter = session();
      if (!adapter.native || (pinned && links.byThread(ref.threadId))) {
        if (adapter.archive.busy(ref.threadId) || current().archives.held(ref.providerThreadId))
          return;
        const thread = await cloudThread(bb, ref.threadId);
        if (thread.archivedAt !== null || adapter.archive.busy(ref.threadId)) return;
      }
      await adapter.access.check();
      await current().stop(ref);
    },
    forget(threadId: string) {
      links.forget(threadId);
      ledger.forget(threadId);
    },
  };
}
