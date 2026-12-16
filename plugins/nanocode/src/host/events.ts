import {
  type DynamicTool,
  type ThreadDelta,
  type ThreadEventTokenUsageBreakdown,
  type ThreadEventTurnStatus,
  addTokenUsage,
  ZERO_TOKEN_USAGE,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import { bounded, toolActivity } from "./tools.ts";

const event = z.object({
  protocol_version: z.literal(1),
  type: z.string(),
  payload: z.looseObject({
    session_id: z.string().optional(),
    item_id: z.string().nullish(),
    text: z.string().optional(),
    message: z.string().optional(),
    usage: z.unknown().optional(),
    observational: z.boolean().optional(),
  }),
});
const count = z.number().int().nonnegative();
const usage = z.object({
  input_tokens: count,
  cached_input_tokens: count.optional(),
  cache_write_input_tokens: count.optional(),
  input_tokens_details: z
    .object({
      cached_tokens: count.optional(),
      cache_write_tokens: count.optional(),
    })
    .optional(),
  output_tokens: count,
  reasoning_output_tokens: count.optional(),
  output_tokens_details: z.object({ reasoning_tokens: count.optional() }).optional(),
  total_tokens: count,
});

function tokenCounts(value: unknown): ThreadEventTokenUsageBreakdown | undefined {
  const parsed = usage.safeParse(value);
  if (!parsed.success) return;
  const u = parsed.data;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    totalTokens: u.total_tokens,
    cachedInputTokens: u.cached_input_tokens ?? u.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteInputTokens: u.cache_write_input_tokens ?? u.input_tokens_details?.cache_write_tokens,
    reasoningOutputTokens:
      u.reasoning_output_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

export const nativeId = z.uuid();

interface StreamOptions {
  cwd: string;
  tools: ReadonlyMap<string, DynamicTool>;
  emit: (...deltas: ThreadDelta[]) => void;
  onSession: (id: string) => void;
  onUsage: (usage: ThreadEventTokenUsageBreakdown) => void;
}

// Own one decoder per CLI run. Only the public v1 event vocabulary crosses
// into bb. In particular, input.accepted echoes the entire prompt.
export function eventStream({ cwd, tools, emit, onSession, onUsage }: StreamOptions) {
  const calls = toolActivity(cwd, tools);
  let callTotal: ThreadEventTokenUsageBreakdown | undefined;
  let lastCall: ThreadEventTokenUsageBreakdown | undefined;
  let terminal: "completed" | "failed" | undefined;
  let error: string | undefined;
  let reasoning = false;
  let assistant: string | undefined;
  let invalid = false;
  let warnedAboutRetry = false;
  const closed = new Set<string>();

  function endSummary() {
    if (reasoning)
      emit({ kind: "item.textClose", channel: "reasoningSummary", key: { channel: "summary" } });
    reasoning = false;
  }
  function endMessage(text?: string) {
    if (assistant !== undefined) {
      emit({
        kind: "item.textClose",
        channel: "agentMessage",
        key: { channel: "assistant" },
        text,
      });
      if (assistant) closed.add(assistant);
      assistant = undefined;
    }
  }
  function message(payload: z.infer<typeof event>["payload"], final: boolean) {
    endSummary();
    const id = payload.item_id ?? "";
    if (id && closed.has(id)) return;
    if (assistant !== id) endMessage();
    assistant = id;
    if (final) endMessage(payload.text);
    else if (payload.text)
      emit({
        kind: "item.textDelta",
        channel: "agentMessage",
        key: { channel: "assistant" },
        text: payload.text,
      });
  }
  function finish(type: "run.completed" | "run.failed", value: unknown) {
    terminal = type === "run.completed" ? "completed" : "failed";
    // 1.0 reports turn totals on Codex, only model-call counts on Claude.
    const totals = tokenCounts(value) ?? callTotal;
    if (totals) onUsage(totals);
    if (lastCall)
      emit({ kind: "contextWindow", used: lastCall.totalTokens, estimated: true, attach: "open" });
  }
  function modelCall(value: unknown) {
    const counts = tokenCounts(value);
    if (!counts) return;
    lastCall = counts;
    callTotal = addTokenUsage(callTotal ?? ZERO_TOKEN_USAGE, counts);
  }
  function summary(text?: string) {
    if (!text) return;
    endMessage();
    reasoning = true;
    emit({
      kind: "item.textDelta",
      channel: "reasoningSummary",
      key: { channel: "summary" },
      text,
    });
  }
  function accept({ type, payload }: z.infer<typeof event>) {
    switch (type) {
      case "input.accepted": {
        const id = nativeId.safeParse(payload.session_id);
        if (id.success) onSession(id.data);
        break;
      }
      case "reasoning.summary.delta":
        summary(payload.text);
        break;
      case "assistant.delta":
      case "assistant.message":
        message(payload, type === "assistant.message");
        break;
      case "tool.call":
        endSummary();
        endMessage();
        emit(...calls.start(payload));
        break;
      case "tool.result":
        emit(...calls.finish(payload));
        break;
      case "model.compaction.completed":
        emit({ kind: "context.compacted" });
        break;
      case "model.call.completed":
        modelCall(payload.usage);
        break;
      case "model.attempt.retrying":
        if (!warnedAboutRetry) {
          emit({ kind: "provider.warning", summary: "Nanocode is retrying the model request." });
          warnedAboutRetry = true;
        }
        break;
      case "run.error":
        if (payload.observational)
          emit({ kind: "provider.warning", summary: "Nanocode reported a nonfatal error." });
        else error = payload.message ?? error;
        break;
      case "run.completed":
      case "run.failed":
        finish(type, payload.usage);
        break;
    }
  }

  return {
    line(line: string) {
      if (terminal || !line.trim()) return;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        invalid = true;
        return;
      }
      const parsed = event.safeParse(json);
      if (parsed.success) accept(parsed.data);
      else invalid = true;
    },
    overflow() {
      invalid = true;
    },
    diagnostic(line: string) {
      const id = /^session ([\da-f-]{36})$/i.exec(line)?.[1];
      if (id && nativeId.safeParse(id).success) onSession(id);
      if (line.startsWith("nanocode: ") && !line.startsWith("nanocode: computer use unavailable")) {
        error = bounded(line.slice("nanocode: ".length), 1200);
      }
    },
    failure(exitCode: number | null) {
      if (exitCode !== 0 || terminal !== "completed")
        return (
          error ??
          (invalid
            ? "Invalid Nanocode event stream. Install Nanocode 1.0 or later."
            : `Nanocode exited without completing the turn (exit ${exitCode ?? "signal"}).`)
        );
      if (invalid)
        emit({ kind: "provider.warning", summary: "Some Nanocode events could not be displayed." });
      return;
    },
    close(status: ThreadEventTurnStatus) {
      endSummary();
      endMessage();
      emit(...calls.drain(status));
    },
  };
}

export function usageMeter() {
  let total = ZERO_TOKEN_USAGE;
  return (last: ThreadEventTokenUsageBreakdown): ThreadDelta => {
    total = addTokenUsage(total, last);
    return { kind: "usage", total, last, modelContextWindow: null };
  };
}
