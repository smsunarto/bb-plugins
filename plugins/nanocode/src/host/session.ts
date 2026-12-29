import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BRIDGE_JSON_RPC_ERRORS as errors,
  experimental_BridgeRecoveryError as RecoveryError,
  type BridgeExecutionOptions,
  type DynamicTool,
  type PromptInput,
  type ThreadDelta,
  type threadResumeParamsSchema,
  type threadStartParamsSchema,
  type threadStopParamsSchema,
  type turnStartParamsSchema,
  type turnSteerParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  defaultModel,
  defaultPreferences,
  sessionOptions,
  type Preferences,
} from "../shared/models.ts";
import { familyFor } from "../shared/pool.ts";
import { execArgs, failure, resolveCli } from "./cli.ts";
import { splitGateway } from "./connections.ts";
import { eventStream, nativeId, usageMeter } from "./events.ts";
import type { toolRelay } from "./mcp.ts";
import { poolClient } from "./pool.ts";
import { execute } from "./process.ts";
import { prompt, type Catalog } from "./prompt.ts";

type Start = z.infer<typeof threadStartParamsSchema>;
type Resume = z.infer<typeof threadResumeParamsSchema>;
type Turn = z.infer<typeof turnStartParamsSchema>;
type Steer = z.infer<typeof turnSteerParamsSchema>;
type Stop = z.infer<typeof threadStopParamsSchema>;
interface Request {
  input: PromptInput[];
  options: BridgeExecutionOptions;
  clientRequestId?: string;
}
interface ActiveTurn {
  key: string;
  controller: AbortController;
  pending: Request[];
  done: Promise<void>;
}
interface Services {
  dataDir: string;
  tempDir: string;
  relay: ReturnType<typeof toolRelay>;
  skills: () => Catalog;
  emit: (threadId: string, deltas: ThreadDelta[]) => void;
  notify: (method: string, params: object) => void;
}

// bb asks for an identity before the first prompt. Nanocode issues its own
// id during that prompt. Keep just their binding in the private session home.
const binding = z.object({
  threadId: z.string(),
  prefs: z.object({
    orchestration: z.enum(["code-mode", "direct"]),
    delegation: z.enum(["solo", "subagents"]),
  }),
  native: z
    .object({
      id: nativeId,
      model: z.string(),
      instructions: z.string(),
      skills: z.string(),
    })
    .optional(),
});

function preferences(current: Preferences, options: BridgeExecutionOptions) {
  const { orchestration, delegation } = options.sessionOptions ?? {};
  return {
    orchestration:
      orchestration === "direct" || orchestration === "code-mode"
        ? orchestration
        : current.orchestration,
    delegation:
      delegation === "subagents" || delegation === "solo" ? delegation : current.delegation,
  };
}

function validateOptions(options: BridgeExecutionOptions) {
  if (options.permissionMode !== "full" || options.promptMode === "plan") {
    throw new Error("Nanocode exec requires Full access and does not enforce plan mode.");
  }
  if (options.model?.startsWith("tempo/"))
    throw new Error("Tempo billing is disabled for Nanocode in BB.");
}

function readBinding(path: string, threadId: string) {
  try {
    const state = binding.parse(JSON.parse(readFileSync(path, "utf8")));
    if (threadId === state.threadId) return state;
  } catch {
    // Never silently bind another thread or start over if the store is gone.
  }
  throw Object.assign(new Error("No saved Nanocode session for this BB thread on this machine."), {
    code: errors.SESSION_NOT_RESTORABLE,
  });
}

export function session(args: Start | Resume, services: Services, resumeId?: string) {
  validateOptions(args.options);
  const { threadId, cwd } = args;
  const providerThreadId = resumeId === undefined ? randomUUID() : z.uuid().parse(resumeId);
  const home = join(services.dataDir, providerThreadId);
  const file = join(home, "binding.json");
  const state: z.infer<typeof binding> =
    resumeId === undefined
      ? { threadId, prefs: preferences(defaultPreferences, args.options) }
      : readBinding(file, threadId);
  const save = () => {
    const tmp = file + "." + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  };
  if (!resumeId) {
    mkdirSync(home, { mode: 0o700 });
    save();
  }
  const blocked = new Set(args.disallowedTools);
  const tools = new Map<string, DynamicTool>();
  for (const tool of args.dynamicTools ?? []) {
    if (!blocked.has(tool.name)) tools.set(tool.name, tool);
  }
  const ctx = { home, threadId, providerThreadId, tools, ...splitGateway(args.mcpServers) };
  const usage = usageMeter();
  let active: ActiveTurn | undefined;
  let stopping = false;

  // A named turn has no implicit current turn in bb's assembler. Every
  // turn-scoped item must use the same key that steers and stops target.
  function emit(...deltas: ThreadDelta[]) {
    if (!deltas.length) return;
    const providerTurnId = active?.key;
    for (const delta of deltas) {
      switch (delta.kind) {
        case "input.accepted":
        case "item.open":
        case "item.close":
        case "item.textDelta":
        case "item.textClose":
        case "provider.error":
        case "context.compacted":
        case "contextWindow":
        case "usage":
          delta.providerTurnId = providerTurnId;
          break;
      }
    }
    services.emit(threadId, deltas);
  }

  function check(request: Request) {
    validateOptions(request.options);
    const selected = request.options.model;
    if (state.native && selected && state.native.model !== selected) {
      throw new Error(
        `Nanocode 1.0 keeps this session on ${state.native.model}. Select it to continue, or start a new thread with ${selected}.`,
      );
    }
  }

  function modelFor(options: BridgeExecutionOptions) {
    // BB normally supplies the model from its host catalog. Always pass
    // one explicitly so an ambient NANOCODE_MODEL cannot change billing.
    return options.model ?? state.native?.model ?? args.options.model ?? defaultModel;
  }

  async function run(request: Request, signal: AbortSignal) {
    check(request);
    const skills = services.skills();
    const { options } = request;
    const {
      command,
      env,
      home: userHome,
      access,
    } = await resolveCli(options.envVars ?? args.options.envVars);
    signal.throwIfAborted();
    if (!command) throw new Error("Nanocode is no longer installed on this machine.");
    const selected = modelFor(options);
    const prefs = preferences(state.prefs, options);
    const instructions = options.instructions ?? args.options.instructions ?? "";
    const digest = createHash("sha256").update(instructions).digest("hex");
    const contents = prompt(request.input, skills, services.tempDir);
    const text = [
      state.native?.instructions !== digest && instructions,
      state.native?.skills !== skills.digest && skills.text,
      contents.text,
    ]
      .filter(Boolean)
      .join("\n\n");
    let id: string | undefined;
    const stream = eventStream({
      cwd,
      tools,
      emit,
      onSession(value) {
        id = value;
      },
      onUsage(last) {
        emit(usage(last));
      },
    });
    let cleanup: (() => Promise<void>) | undefined;
    let endpointHome: string | undefined;
    let completed = false;
    try {
      if (Buffer.byteLength(text) > 10 * 1024 * 1024)
        throw new Error("Nanocode accepts up to 10 MiB of text. Attach larger content as a file.");
      const pool = poolClient({
        options,
        dataDir: services.dataDir,
        model: selected,
        env,
        threadId,
        signal,
      });
      cleanup = await services.relay.prepare(
        ctx,
        services.tempDir,
        env.NANOCODE_HOME || join(userHome, ".nanocode"),
        access,
        pool,
      );
      if (pool) {
        // 1.0 remembers custom endpoints in NANOCODE_HOME even with
        // --home. Keep only the latter (conversation state) durable.
        endpointHome = mkdtempSync(join(services.tempDir, "nanocode-pool-"));
        env.NANOCODE_HOME = endpointHome;
      }
      signal.throwIfAborted();
      emit({
        kind: "extension.state",
        extensionKind: "bb/session-options",
        payload: { options: sessionOptions(selected, prefs) },
      });
      const code = await execute({
        command,
        env,
        cwd,
        threadId,
        signal,
        stream,
        prompt: text,
        args: execArgs(home, { ...options, model: selected }, prefs, state.native?.id),
      });
      signal.throwIfAborted();
      const error = stream.failure(code);
      if (error) throw new Error(error);
      if (!id || (state.native && state.native.id !== id))
        throw new Error("Nanocode did not confirm the expected session ID.");
      state.native = {
        id,
        model: selected,
        instructions: digest,
        skills: skills.digest,
      };
      state.prefs = prefs;
      save();
      completed = true;
    } finally {
      stream.close(signal.aborted ? "interrupted" : completed ? "completed" : "failed");
      contents.cleanup();
      try {
        await cleanup?.();
      } finally {
        if (endpointHome) rmSync(endpointHome, { recursive: true, force: true });
      }
    }
  }

  async function drain(turn: ActiveTurn) {
    const signal = turn.controller.signal;
    let error: string | undefined;
    let pooled = false;
    try {
      while (!signal.aborted && turn.pending.length) {
        const request = turn.pending.shift();
        if (request) {
          pooled =
            request.options.providerOptions?.accountPool === true &&
            !!familyFor(modelFor(request.options));
          await run(request, signal);
        }
      }
    } catch (reason) {
      if (!signal.aborted) {
        const issue = failure(
          reason instanceof Error ? reason.message : "Nanocode failed.",
          pooled,
        );
        error = issue.message;
        if (issue.kind)
          services.notify("provider/recovery", { threadId, ...issue, retryable: false });
        emit({ kind: "provider.error", message: error, settlesTurn: false });
      }
    } finally {
      if (turn.pending.length)
        emit({
          kind: "provider.warning",
          summary: "The turn ended before Nanocode could process the queued follow-up.",
        });
      active = undefined;
      emit({
        kind: "turn.boundary",
        providerTurnId: turn.key,
        status: signal.aborted ? "interrupted" : error ? "failed" : "completed",
        error: error ? { message: error } : undefined,
      });
    }
  }

  function start(request: Request) {
    if (active || stopping) throw new Error("This Nanocode session is busy.");
    check(request);
    const key = request.clientRequestId ?? randomUUID();
    const turn: ActiveTurn = {
      key,
      controller: new AbortController(),
      pending: [request],
      done: Promise.resolve(),
    };
    active = turn;
    const opening: ThreadDelta[] = [{ kind: "turn.open", providerTurnId: key }];
    if (request.clientRequestId)
      opening.push({ kind: "input.accepted", clientRequestId: request.clientRequestId });
    emit(...opening);
    turn.done = drain(turn);
  }

  return {
    providerThreadId,
    announce(input?: PromptInput[]) {
      services.notify("thread/identity", { threadId, providerThreadId });
      emit({ kind: "session.reset" });
      if (input?.length) start({ input, options: args.options });
      return { providerThreadId, sessionRestorable: true };
    },
    turn(request: Turn) {
      start(request);
    },
    steer(request: Steer) {
      if (!active || active.key !== request.expectedTurnId || stopping) {
        const message = "The Nanocode turn has already ended.";
        throw new RecoveryError({
          message,
          code: errors.NO_ACTIVE_TURN,
          recovery: { kind: "staleTurn", message, retryable: false },
        });
      }
      check(request);
      if (active.pending.length >= 16) throw new Error("Nanocode's follow-up queue is full.");
      active.pending.push(request);
      emit({
        kind: "input.accepted",
        clientRequestId: request.clientRequestId,
      });
    },
    async stop(request?: Stop) {
      if (active && request?.intent === "release")
        throw new Error("Cannot release a running Nanocode turn.");
      if (active && request?.activeTurnId && request.activeTurnId !== active.key) {
        throw Object.assign(new Error("This Nanocode turn has already ended."), {
          code: errors.NO_ACTIVE_TURN,
        });
      }
      stopping = true;
      ctx.connections?.close();
      if (active) {
        active.controller.abort();
        await active.done;
      }
    },
  };
}
