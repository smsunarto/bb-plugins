import {
  BRIDGE_JSON_RPC_ERRORS as errors,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  isRecord,
  modelListParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  runBridgeRequest,
  skillsConfigureParamsSchema,
  threadDiscardParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type BridgeToolCallRequest,
  type InitializeResult,
  type ProviderBridgeContext,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { z } from "zod";
import { executable, health, install, installation, listModels } from "./cli.ts";
import { toolRelay } from "./mcp.ts";
import { skillCatalog } from "./prompt.ts";
import { session } from "./session.ts";

const identity = {
  protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
  capabilities: {
    grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
    sessionRestore: true,
    threadRename: false,
    threadArchive: false,
    threadGoalClear: false,
    approvalEnforcedBy: "provider",
    steerMode: "queue",
    fork: "none",
    skills: { configure: true, reconfigure: true },
    commands: { list: false },
    mcpServers: { http: true },
  },
} satisfies InitializeResult;

type RpcId = string | number;
type Notification = { jsonrpc: "2.0"; method: string; params: object };
type Handler = (id: RpcId, params: unknown) => Promise<void>;

export function createBridge(write?: (line: string) => void) {
  const io = createBridgeIo<Notification | BridgeToolCallRequest>({ write });
  const notify = (method: string, params: object) => io.send({ jsonrpc: "2.0", method, params });
  const emit = (threadId: string, deltas: ThreadDelta[]) =>
    notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas });
  const relay = toolRelay(io.send);
  let catalog = skillCatalog([]);
  const sessions = new Map<string, ReturnType<typeof session>>();
  let startup: ProviderBridgeContext | undefined;
  let closed = false;

  async function open(
    params: z.infer<typeof threadStartParamsSchema> | z.infer<typeof threadResumeParamsSchema>,
    resumeId?: string,
    first?: z.infer<typeof threadStartParamsSchema>["input"],
  ) {
    await executable(params.options.envVars);
    if (!startup || closed) throw new Error("Nanocode bridge is not running.");
    if (sessions.has(params.threadId)) throw new Error("This Nanocode thread is already open.");
    const current = session(
      params,
      { ...startup, skills: () => catalog, relay, emit, notify },
      resumeId,
    );
    sessions.set(params.threadId, current);
    try {
      return current.announce(first);
    } catch (error) {
      sessions.delete(params.threadId);
      throw error;
    }
  }

  function lookup({ threadId, providerThreadId }: z.infer<typeof threadDiscardParamsSchema>) {
    const current = sessions.get(threadId);
    if (!current || providerThreadId !== current.providerThreadId) {
      throw Object.assign(new Error("No matching Nanocode session. Resume this thread first."), {
        code: errors.INVALID_PARAMS,
      });
    }
    return current;
  }

  function method<T>(schema: z.ZodType<T>, run: (params: T) => unknown): Handler {
    return async (id, params) => {
      const parsed = schema.safeParse(params);
      if (!parsed.success) {
        io.sendError(id, errors.INVALID_PARAMS, "Invalid bridge parameters", {
          issues: parsed.error.issues,
        });
        return;
      }
      io.sendResult(id, (await run(parsed.data)) ?? {});
    };
  }

  async function release(
    params: z.infer<typeof threadDiscardParamsSchema>,
    stop?: z.infer<typeof threadStopParamsSchema>,
  ) {
    if (!sessions.has(params.threadId)) return;
    const current = lookup(params);
    await current.stop(stop);
    if (sessions.get(params.threadId) === current) sessions.delete(params.threadId);
  }

  const handlers = new Map<string, Handler>([
    ["initialize", method(initializeParamsSchema, () => identity)],
    [
      "model/list",
      method(modelListParamsSchema, async ({ envVars }) => {
        const { command, env } = await executable(envVars);
        return listModels(command, env);
      }),
    ],
    ["provider/health", method(providerMaintenanceParamsSchema, health)],
    ["provider/installation/status", method(providerInstallationStatusParamsSchema, installation)],
    ["provider/installation/run", method(providerInstallationRunParamsSchema, install)],
    [
      "skills/configure",
      method(skillsConfigureParamsSchema, ({ roots }) => {
        catalog = skillCatalog(roots);
      }),
    ],
    ["thread/start", method(threadStartParamsSchema, (p) => open(p, undefined, p.input))],
    ["thread/resume", method(threadResumeParamsSchema, (p) => open(p, p.providerThreadId))],
    ["thread/stop", method(threadStopParamsSchema, (p) => release(p, p))],
    ["thread/discard", method(threadDiscardParamsSchema, (p) => release(p))],
    ["turn/start", method(turnStartParamsSchema, (p) => lookup(p).turn(p))],
    ["turn/steer", method(turnSteerParamsSchema, (p) => lookup(p).steer(p))],
  ]);
  const handleLine = createBridgeLineHandler({
    handleParsedMessage(value) {
      if (closed || !isRecord(value)) return;
      const { id, method, params } = value;
      if (typeof method !== "string") {
        relay.response(value);
        return;
      }
      if (typeof id !== "string" && typeof id !== "number") return;
      const handler = handlers.get(method);
      if (!handler) {
        io.sendError(id, errors.METHOD_NOT_FOUND, `Method not found: ${method}`);
        return;
      }
      runBridgeRequest({
        request: { id },
        sendError: io.sendError,
        handleRequest: () => handler(id, params),
      });
    },
  });
  function shutdown() {
    closed = true;
    for (const item of sessions.values()) void item.stop();
    sessions.clear();
  }
  return experimental_defineProviderBridge({
    start(context) {
      startup = context;
    },
    handleLine,
    onClose: shutdown,
    onSigint: shutdown,
    onSigterm: shutdown,
  });
}

export const experimental_providerBridge = createBridge();
