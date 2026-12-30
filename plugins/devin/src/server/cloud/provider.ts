import {
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginProviderDeclaration,
} from "@get-bb/plugin-sdk";
import { CLOUD_PROVIDER_ID, STATUS_TAG, sessionTag } from "../../shared/cloud.ts";
import { DEVIN_PROVIDER_ID } from "../../shared/devin.ts";
import { Api } from "./api.ts";
import { Acp, CloudError } from "./connection.ts";
import { CloudSync, describeError } from "./sync.ts";
import { identity, openJournal } from "./store.ts";
import { sessionId } from "./metadata.ts";
import {
  supportsSync,
  type Bridge,
  type Host,
  type Identity,
  type Launch,
  type Network,
  type Turn,
} from "./types.ts";

const model = {
  id: "devin-default",
  displayName: "Devin Cloud",
  description: "Uses the session’s model in Devin.",
  isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Workspace default" }],
  defaultReasoningEffort: "medium",
} as const;
const setup = "Add a personal access token in Settings → Devin to connect Devin Cloud.";
const models = { models: [model] };
export function networkFor(token: string, signal: AbortSignal): Network {
  const api = new Api(token, signal);
  return { api, open: (handler, closed) => Acp.open(token, signal, handler, closed) };
}

function supportsExternalSessions(providers: BbPluginApi["providers"]) {
  return (
    "experimental_supportsExternalSessions" in providers &&
    providers.experimental_supportsExternalSessions === true
  );
}

function requireOwner(host: Host | undefined, userId?: string) {
  if (!host || !supportsSync(host))
    throw new CloudError("The Devin Cloud bridge is unavailable. Reconnect before trying again.");
  host.externalSessions.assertOwner(userId);
}

function ownerRpc(getHost: () => Host | undefined) {
  return function restricted<T, R>(handler: (input: T) => Promise<R>) {
    return (input: T, context: { experimental_user: { id: string } }) => {
      const id = context.experimental_user?.id;
      if (!id) throw new CloudError("Missing BB account for this Devin Cloud request.");
      requireOwner(getHost(), id);
      return handler(input);
    };
  };
}

export function cloudProvider(bb: BbPluginApi, connect = networkFor) {
  const settings = bb.settings.define({
    cloudToken: {
      type: "string",
      secret: true,
      label: "Devin personal access token",
      description:
        "Enable sync on a personal BB server. Use a cog_ token with session, archive and automation permissions.",
    },
    cloudOrganization: {
      type: "string",
      label: "Devin workspace ID",
      description: "Optional org- identifier. Leave blank to use the default session workspace.",
      default: "",
    },
    cloudSessionIds: {
      type: "string",
      label: "Limit sync to sessions",
      description:
        "Optional comma-separated devin- IDs for testing on a fresh connection. Disables new Cloud work.",
      default: "",
    },
  });
  const supported = supportsExternalSessions(bb.providers);
  const store = openJournal(bb.storage.database());
  let engine: CloudSync | undefined;
  let host: Host | undefined;
  let lifetime: AbortController | undefined;
  let issue: string | null = supported ? setup : "Update BB to enable native Devin Cloud sync.";
  let configured = false;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | undefined;
  const notify = (threadId?: string) =>
    bb.rpc.experimental_invalidate(threadId ? [sessionTag(threadId)] : [STATUS_TAG]);
  const restricted = ownerRpc(() => host);
  function current() {
    if (!engine) throw new CloudError(issue ?? setup);
    return engine;
  }
  function status() {
    return {
      supported,
      configured,
      online: false,
      lastSync: 0,
      partial: false,
      issue,
      projectId: null,
      ...engine?.summary(),
      notices: engine?.archives.notices() ?? [],
      serverTime: Date.now(),
    };
  }
  function stop() {
    clearTimeout(reconnect);
    lifetime?.abort();
    lifetime = undefined;
    loading = undefined;
    engine = undefined;
  }
  function begin() {
    if (loading) return loading;
    const target = host;
    if (!target || !supportsSync(target)) return Promise.resolve();
    stop();
    const controller = new AbortController();
    lifetime = controller;
    const { signal } = controller;
    loading = (async () => {
      target.externalSessions.assertOwner();
      const config = await settings.get();
      if (signal.aborted) return;
      const token = config.cloudToken?.trim() ?? "";
      configured = !!token;
      if (!configured) {
        issue = setup;
        return;
      }
      const raw = config.cloudSessionIds.trim();
      const filter = raw
        ? new Set(raw.split(",").map((id) => sessionId.parse(id.trim())))
        : undefined;
      issue = "Connecting to Devin Cloud…";
      notify();
      const network = connect(token, signal);
      const who = await network.api.identify(config.cloudOrganization);
      if (signal.aborted) return;
      const sync = new CloudSync({ host: target, store, who, network, signal, notify, filter });
      engine = sync;
      issue = null;
      void sync.start();
    })()
      .catch((error) => {
        if (signal.aborted) return;
        issue = describeError(error);
        if (!(error instanceof CloudError && [401, 403].includes(error.code ?? 0))) {
          reconnect = setTimeout(() => void begin(), 60000);
          reconnect.unref?.();
        }
      })
      .finally(() => {
        if (signal.aborted) return;
        loading = undefined;
        target.modelsChanged();
        notify();
      });
    return loading;
  }
  settings.onChange(() => {
    stop();
    void begin();
  });
  const refresh = async () => {
    if (!engine) await begin();
    if (engine) await engine.sync(true);
    return status();
  };
  async function action(input: { operationId: string; action: "undo" | "dismiss" | "retry" }) {
    const sync = current();
    if (input.action === "undo") sync.archives.undo(input.operationId);
    else if (input.action === "dismiss") sync.archives.dismiss(input.operationId);
    else {
      const op = store.archives().find((a) => a.id === input.operationId);
      const row = op && store.get(op.root);
      if (!row || !op || !["failed", "conflict"].includes(op.phase))
        throw new CloudError("This operation is no longer pending.");
      await sync.archives.settle(identity(row));
    }
    return null;
  }
  function factory(bridgeHost: Host) {
    host = bridgeHost;
    const externalSessions = {
      pickerParentId: DEVIN_PROVIDER_ID,
      prepare: (args: Launch) => current().prepare(args),
      checkSend: (params: Identity & { input: Turn["input"] }) => current().checkSend(params),
      archive: (ref: Identity) => current().archives.settle(ref),
      unarchive: (ref: Identity) => current().archives.reopen(ref),
    };
    const bridge: Bridge & { externalSessions: typeof externalSessions } = {
      externalSessions,
      async listModels() {
        return engine?.connected ? models : { models: [] };
      },
      async threadStart() {
        throw new CloudError("Devin Cloud requires an existing session binding.");
      },
      async threadResume(params) {
        return current().resume(params);
      },
      turnStart: (params) => current().send(params),
      turnSteer: (params) => current().send(params),
      async threadStop(params) {
        await current().stop(params);
        return {};
      },
      async recoverThreads({ threads }) {
        await begin();
        return { inFlight: (await engine?.recover(threads)) ?? [] };
      },
      dispose() {
        if (host === bridgeHost) {
          host = undefined;
          stop();
        }
      },
    };
    return bridge;
  }
  const declaration = {
    id: CLOUD_PROVIDER_ID,
    displayName: "Devin",
    family: "acp",
    icon: "./assets/icon.svg",
    strings: {
      signInHint: setup,
      expiredHint: setup,
      installUrl: "https://docs.devin.ai/api-reference/personal-access-tokens",
    },
    experimental_placement: "server",
    experimental_serverBridge: factory,
    models: { fallback: [model] },
    maintenance: { health: false, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["accept-edits"],
      reasoningLevels: ["medium"],
    },
    reasoningLevels: [{ id: "medium", label: "Default" }],
    composerActions: [],
    completedTurnDisplay: "flat",
  } satisfies PluginProviderDeclaration;
  const cli = defineCli({
    name: "devin",
    summary: "Inspect and refresh the server connection to Devin Cloud",
    commands: {
      status: cliCommand({
        summary: "Show sync health, project and pending archives",
        async run() {
          if (supported) requireOwner(host);
          return { exitCode: 0, stdout: JSON.stringify(status()), stderr: "" };
        },
      }),
      sync: cliCommand({
        summary: "Refresh eligible sessions and retry the connection",
        async run() {
          requireOwner(host);
          const info = await refresh();
          return { exitCode: info.online ? 0 : 1, stdout: JSON.stringify(info), stderr: "" };
        },
      }),
      undo: cliCommand({
        summary: "Cancel a queued Cloud archive before its deadline",
        options: {
          operation: {
            type: "string",
            description: "Operation ID from bb devin status",
            required: true,
          },
        },
        async run({ options }) {
          requireOwner(host);
          await action({ operationId: options.operation, action: "undo" });
          return { exitCode: 0, stdout: "Cancelled", stderr: "" };
        },
      }),
    },
  });
  const readStatus = async () => status();
  return {
    declaration,
    cli,
    supported,
    forget: (threadId: string) => engine?.forget(threadId),
    rpc: {
      cloudStatus: supported ? restricted(readStatus) : readStatus,
      refreshCloud: restricted(refresh),
      synchronized: restricted(
        async ({ threadId }: { threadId: string }) => engine?.view(threadId) ?? null,
      ),
      resolveArchive: restricted(action),
      acknowledgeDelivery: restricted(async ({ threadId }: { threadId: string }) => {
        if (!current().view(threadId)) throw new CloudError("No matching session.");
        store.abandon(threadId);
        notify(threadId);
        return null;
      }),
    },
  };
}
