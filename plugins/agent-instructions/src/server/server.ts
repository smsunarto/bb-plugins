import { defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
// workaround:agent-instructions/codex-file-citations begin
import { withCodexFileCitations } from "./codex-file-citations.ts";
// workaround:agent-instructions/codex-file-citations end
import { catalogContracts } from "../catalog/contract.ts";
import { openPublisher, PublishStopped } from "../catalog/publish.ts";
import {
  composeDevinAgentsMd,
  publishDevin,
  resolveDevinDir,
  type DevinPublishReport,
} from "../devin/publish.ts";
import { settlesWithin } from "../shared/deadline.ts";
import { catalogHandlers } from "../catalog/rpc.ts";
import { documentContracts } from "../documents/model.ts";
import { documentHandlers } from "../documents/server.ts";
import { hostContract, hostSignals } from "../host-contract.ts";
import { duplicateContracts } from "../duplicates/model.ts";
import { duplicateHandlers } from "../duplicates/server.ts";
import { mcpContracts } from "../mcp/contract.ts";
import { openMcp } from "../mcp/server.ts";
import { previewContracts } from "../preview/preview.ts";
import { previewHandlers } from "../preview/server.ts";
import { projectContracts } from "../projects/model.ts";
import { projectHandlers } from "../projects/server.ts";
import { promptContract, promptHandlers } from "../prompts/server/server.ts";
import { openSourceStore } from "../source/store.ts";
import { openSyncManager } from "../sync/manager.ts";
import { add } from "./command/add.ts";
import { catalogCommand } from "./command/catalog.ts";
import { editCommands } from "./command/edit.ts";
import { list } from "./command/list.ts";
import { pathCommand } from "./command/path.ts";
import { preview } from "./command/preview.ts";
import { publishCommand, publishFindings } from "./command/publish.ts";
import { remove } from "./command/remove.ts";
import { syncCommand } from "./command/sync.ts";
import type { AgentInstructionsContext } from "./lib/context.ts";
import { openRemovedTargets } from "./lib/removed-targets.ts";
import { changeRule, changeRuleContract } from "./rpc/change-rule.ts";
import { models, modelsContract } from "./rpc/models.ts";
import { rules, rulesContract } from "./rpc/rules.ts";
import { saveRules, saveRulesContract } from "./rpc/save-rules.ts";
import { targets, targetsContract } from "./rpc/targets.ts";

export const contract = defineRpcContract({
  ...documentContracts,
  ...catalogContracts,
  ...previewContracts,
  ...duplicateContracts,
  ...projectContracts,
  ...mcpContracts,
  plugins: promptContract.plugins,
  file: promptContract.file,
  save: promptContract.save,
  rules: rulesContract,
  saveRules: saveRulesContract,
  changeRule: changeRuleContract,
  targets: targetsContract,
  models: modelsContract,
});

/** The longest dispose waits for a running publish and the store's disk work, together. */
const DISPOSE_DEADLINE_MS = 3_000;

/**
 * The server entry, with its dispose deadline and Devin config directory as
 * parameters so tests need not wait out the real one or touch a real machine's.
 */
export function createPlugin(
  options: { disposeDeadlineMs?: number; devinDir?: string | null } = {},
) {
  const disposeDeadlineMs = options.disposeDeadlineMs ?? DISPOSE_DEADLINE_MS;
  return (bb: BbPluginApi) => startPlugin(bb, disposeDeadlineMs, options.devinDir);
}

export default createPlugin();

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function startPlugin(
  bb: BbPluginApi,
  disposeDeadlineMs: number,
  devinDirOption?: string | null,
): Promise<void> {
  const store = openSourceStore(bb);
  const host = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });
  const publisher = openPublisher(bb, store);
  const sync = openSyncManager({ bb, store, host });

  const devinDispose = new AbortController();
  let cachedPrimaryHostId: string | null = null;
  async function primaryHostId(): Promise<string | null> {
    if (cachedPrimaryHostId !== null) return cachedPrimaryHostId;
    try {
      const cfg = await bb.sdk.system.config();
      // A transient null is not cached, so the next publish asks again.
      if (cfg.primaryHostId) cachedPrimaryHostId = cfg.primaryHostId;
      return cfg.primaryHostId ?? null;
    } catch {
      return null;
    }
  }

  const devinDir = resolveDevinDir({ devinDir: devinDirOption });
  async function publishDevinNow(): Promise<DevinPublishReport> {
    // With no Devin config to write, the catalog is never even read for it.
    if (devinDir === null || devinDispose.signal.aborted || store.blocked() !== null) {
      return { status: "skipped", reason: "disabled", devinDir: null };
    }
    const report = await publishDevin({
      sourceSkillsDir: join(store.sourceDir, "skills"),
      ownDir: join(store.pluginDir, "devin"),
      devinDir,
      agentsMd: composeDevinAgentsMd(store.docs(), store.rulesState().rules, await primaryHostId()),
      skills: store.publishable().map((s) => s.name),
      signal: devinDispose.signal,
    });
    if (report.status === "synced" && report.conflicts.length > 0) {
      bb.log.warn(
        `devin sync: left alone entries this plugin did not make: ${report.conflicts.join(", ")}`,
      );
    }
    return report;
  }

  const ctx: AgentInstructionsContext = Object.freeze({
    bb,
    store,
    host,
    publisher,
    sync,
    publishDevin: publishDevinNow,
    primaryHostId,
  });

  const prompts = promptHandlers(bb);
  const catalogRpc = catalogHandlers(ctx);
  const documents = documentHandlers(bb);
  const removedTargets = openRemovedTargets(bb, store);

  bb.rpc.register(contract, {
    ...documents,
    ...catalogRpc,
    ...previewHandlers(bb, store, documents.readDocument),
    ...duplicateHandlers(bb, store, documents, catalogRpc.changeCatalog),
    ...projectHandlers(bb, documents.readDocument),
    ...openMcp(bb),
    plugins: prompts.plugins,
    file: prompts.file,
    save: prompts.save,
    rules: () => rules(ctx),
    saveRules: (input) => saveRules(ctx, input),
    changeRule: (input) => changeRule(ctx, input),
    // A project leaves no event, so opening the page is when a removed one is noticed.
    targets: () => {
      void removedTargets.check();
      return targets(ctx);
    },
    models: (input) => models(ctx, input),
  });

  bb.cli.register(
    defineCli({
      name: "agent-instructions",
      summary:
        "Manage global cross-project BB instructions, scoped rules, and shared skills (put repo-specific skills in <repo>/.agents/skills/<name>/, not here)",
      commands: {
        path: pathCommand(ctx),
        sync: syncCommand(ctx),
        list: list(ctx),
        add: add(ctx),
        remove: remove(ctx),
        preview: preview(ctx),
        catalog: catalogCommand(ctx),
        publish: publishCommand(ctx),
        ...editCommands(ctx, catalogRpc),
      },
    }),
  );

  function publishInBackground(): void {
    void publisher
      .run()
      .then((report) => publishFindings(report, store.rulesState().rules))
      .then(
        ({ problems, warnings }) =>
          [...problems, ...warnings].forEach((finding) => bb.log.warn(`publish: ${finding}`)),
        (error: unknown) => {
          // Dispose stopped it on purpose; the next instance publishes.
          if (error instanceof PublishStopped) return;
          bb.log.error(`publishing the catalog failed: ${(error as Error).message}`);
        },
      );
  }

  let activeDevinPublish: Promise<unknown> | null = null;
  function publishDevinInBackground(): void {
    const run = publishDevinNow().catch((error: unknown) => {
      // Dispose stopped it on purpose; the next instance publishes.
      if (!isAbortError(error)) {
        bb.log.warn(`devin sync: publishing failed: ${(error as Error).message}`);
      }
    });
    activeDevinPublish = run;
    void run.then(() => {
      if (activeDevinPublish === run) activeDevinPublish = null;
      return undefined;
    });
  }

  let localSyncTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleLocalMirrorSync(): void {
    if (localSyncTimer) clearTimeout(localSyncTimer);
    localSyncTimer = setTimeout(() => {
      localSyncTimer = null;
      void sync.syncAllConnected();
    }, 1_500);
    localSyncTimer.unref?.();
  }

  const unsubChange = store.onChange((event) => {
    if (event.catalogChanged || event.rulesChanged) {
      bb.realtime.publish("sourceChanged", {
        revision: event.revision,
        rulesRevision: event.rulesRevision,
      });
    }
    // Nothing publishes or mirror-syncs while the source guard blocks boot (enforced in publisher & sync too).
    if (store.blocked() !== null) return;
    if (event.catalogChanged || event.rulesChanged) {
      publishDevinInBackground();
    }
    // Disk edits and remote sync pulls must republish immediately; local UI/CLI writes
    // already await publishCatalog/publishWithin, though rules/doc edits still notify clients.
    if (event.reason !== "local" && event.catalogChanged) {
      publishInBackground();
    }
    if (event.catalogChanged || event.rulesChanged || event.manifestChanged) {
      if (event.reason === "local") {
        // Debounce rapid local autosaves (e.g. Rules typing every 500ms) before fanning out over the network.
        scheduleLocalMirrorSync();
      } else {
        void sync.syncAllConnected({ excludeHostId: event.originHostId });
      }
    }
  });

  // bb awaits this before it drops the instance, on reload, disable, and update,
  // with no deadline of its own. A publish left running would keep writing the
  // user tier from this instance's old snapshot after the next instance has
  // published, so dispose stops it, but never waits longer than `disposeDeadlineMs`.
  bb.onDispose(async () => {
    const deadline = Date.now() + disposeDeadlineMs;
    devinDispose.abort();
    if (localSyncTimer) {
      clearTimeout(localSyncTimer);
      localSyncTimer = null;
    }
    unsubChange();
    sync.dispose();
    await publisher.stop(Math.max(0, deadline - Date.now()));
    store.dispose();
    if (
      activeDevinPublish !== null &&
      !(await settlesWithin(activeDevinPublish, Math.max(0, deadline - Date.now())))
    )
      bb.log.warn("dispose: the Devin publish was still running at the deadline; letting it go");
    // A candidate bb discards mid-load is disposed while `store.load()` still holds the store.
    if (!(await settlesWithin(store.idle(), Math.max(0, deadline - Date.now()))))
      bb.log.warn("dispose: the source store was still busy at the deadline; letting it go");
  });

  await store.load();
  // Skip watching and publishing while the source guard blocks boot.
  if (store.blocked() === null) {
    store.startWatch();
    publishInBackground();
    publishDevinInBackground();
    void removedTargets.check();
  }

  // `configure`, unlike `contributeInstructions`, sees the host, provider,
  // and model a thread resolves with, which is what rules match on.
  bb.agents.configure((session) => {
    let instructions = store.resolve(session.thread.id, session);
    // workaround:agent-instructions/codex-file-citations begin
    instructions = withCodexFileCitations(instructions, session.provider.id);
    // workaround:agent-instructions/codex-file-citations end
    return { tools: [], skills: [], ...(instructions === null ? {} : { instructions }) };
  });
}
