import {
  experimental_fileReadPresentation as fileRead,
  experimental_searchPresentation as search,
  experimental_toolPresentation as tool,
  experimental_webFetchPresentation as webFetch,
  experimental_webSearchPresentation as webSearch,
  isRecord,
  type DeltaFileChange,
  type DeltaItemShape,
  type DeltaPresentation,
  type DynamicTool,
  type ThreadDelta,
  type ThreadEventTurnStatus,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";

const maxOutput = 32_768;
export function bounded(text: string, max = maxOutput) {
  return text.length <= max
    ? text
    : text.slice(0, max / 2) + "\n… output truncated …\n" + text.slice(-max / 2);
}

function preview(value: unknown) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxOutput) return value;
  return bounded(serialized);
}

const callSchema = z.object({
  tool: z.string().min(1),
  call_id: z.string().min(1),
  arguments: z.unknown(),
});
const resultSchema = z.object({
  call_id: z.string().min(1),
  status: z.string(),
  duration_ns: z.number().nonnegative().optional(),
  result: z.unknown().optional(),
  structured_result: z.unknown().optional(),
});

type Activity = { item: DeltaItemShape; presentation?: DeltaPresentation };

function patchKind(header: string): DeltaFileChange["kind"] {
  if (header === "Add") return "add";
  if (header === "Delete") return "delete";
  return "update";
}

// Nanocode reports the freeform patch as a string and only a human-readable
// receipt on success. Let BB show the proposed changes while the tool runs.
function patchActivity(input: string): Activity | undefined {
  if (input.length > maxOutput) return;
  const lines = input.trim().split(/\r?\n/);
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return;
  const changes: DeltaFileChange[] = [];
  let current: DeltaFileChange | undefined;
  let body: string[] = [];
  for (const line of lines) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header?.[1] && header[2]) {
      if (current && body.length) current.diff = body.join("\n");
      current = {
        path: header[2],
        kind: patchKind(header[1]),
      };
      changes.push(current);
      body = [];
    } else if (!current) return;
    else if (line.startsWith("*** Move to: ")) current.movePath = line.slice(13);
    else if (line !== "*** End of File") body.push(line);
  }
  if (!current) return;
  if (body.length) current.diff = body.join("\n");
  return { item: { type: "fileChange", changes } };
}

function fileActivity(
  name: string,
  args: Record<string, unknown>,
  path: unknown,
): Activity | undefined {
  if ((name === "Read" || name === "read_file") && typeof path === "string" && path) {
    return { item: { type: "fileRead", path }, presentation: fileRead(path) };
  }
  if ((name === "Grep" || name === "Glob") && typeof args.pattern === "string") {
    const mode = name === "Grep" ? "content" : "path";
    return {
      item: {
        type: "search",
        mode,
        query: args.pattern,
        path: typeof path === "string" ? path : undefined,
      },
      presentation: search({ mode, query: args.pattern }),
    };
  }
  if (name === "view_image" && typeof path === "string")
    return { item: { type: "imageView", path } };
  if ((name === "Edit" || name === "Write") && typeof path === "string") {
    const oldText = typeof args.old_string === "string" ? bounded(args.old_string) : undefined;
    const content = args.new_string ?? args.content;
    const newText = typeof content === "string" ? bounded(content) : undefined;
    return { item: { type: "fileChange", changes: [{ path, kind: "update", oldText, newText }] } };
  }
  return;
}

function webActivity(name: string, args: Record<string, unknown>): Activity | undefined {
  if (name === "WebSearch" && typeof args.query === "string" && args.query) {
    return {
      item: { type: "webSearch", queries: [args.query] },
      presentation: webSearch(args.query),
    };
  }
  if (name === "WebFetch" && typeof args.url === "string") {
    return {
      item: { type: "webFetch", url: args.url, pattern: null },
      presentation: webFetch(args.url),
    };
  }
  return;
}

function present(
  name: string,
  input: unknown,
  cwd: string,
  tools: ReadonlyMap<string, DynamicTool>,
): Activity {
  const args = isRecord(input) ? input : {};
  if (name === "apply_patch" && typeof input === "string") {
    const patch = patchActivity(input);
    if (patch) return patch;
  }
  const command = args.cmd ?? args.command;
  if (
    (name === "exec_command" || name === "Bash" || name === "run_command") &&
    typeof command === "string"
  ) {
    return {
      item: {
        type: "command",
        command: bounded(command),
        cwd: typeof args.workdir === "string" ? args.workdir : cwd,
      },
    };
  }
  const path = args.file_path ?? args.path;
  const activity = fileActivity(name, args, path) ?? webActivity(name, args);
  if (activity) return activity;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const server = mcp?.[1];
  const label = mcp?.[2] || name;
  const registered = server === "bb" ? tools.get(label) : undefined;
  return {
    item: { type: "tool", tool: label, server, args: preview(input) },
    presentation: registered?.presentation ?? tool(label),
  };
}

export function toolActivity(cwd: string, tools: ReadonlyMap<string, DynamicTool>) {
  const pending = new Map<string, Activity>();
  function close(
    id: string,
    status: ThreadEventTurnStatus,
    result?: z.infer<typeof resultSchema>,
  ): ThreadDelta[] {
    const activity = pending.get(id);
    if (!activity) return [];
    pending.delete(id);
    let { item } = activity;
    const durationMs =
      result?.duration_ns === undefined ? undefined : Math.round(result.duration_ns / 1e6);
    const structured = result?.structured_result;
    const detail = isRecord(structured) ? structured : {};
    const exitCode = typeof detail.exit_code === "number" ? detail.exit_code : undefined;
    const text = typeof result?.result === "string" ? bounded(result.result) : undefined;
    if (exitCode !== undefined && exitCode !== 0) status = "failed";
    if (item.type === "command") {
      const aggregatedOutput = typeof detail.output === "string" ? bounded(detail.output) : text;
      item = { ...item, aggregatedOutput, exitCode, durationMs };
    } else if (item.type === "tool") {
      item = {
        ...item,
        result: preview(result?.result),
        error: status === "failed" ? text : undefined,
        durationMs,
      };
    }
    return [
      {
        kind: "item.close",
        key: { providerItemId: id },
        item,
        status,
        presentation: activity.presentation,
        resultText: status === "failed" ? text : undefined,
      },
    ];
  }
  return {
    start(payload: unknown): ThreadDelta[] {
      const call = callSchema.safeParse(payload);
      if (!call.success) return [];
      const { call_id: id, tool: name, arguments: input } = call.data;
      if (pending.has(id) || id.includes("\u001f")) return [];
      const activity = present(name, input, cwd, tools);
      pending.set(id, activity);
      return [{ kind: "item.open", key: { providerItemId: id }, ...activity }];
    },
    finish(payload: unknown) {
      const result = resultSchema.safeParse(payload);
      if (!result.success) return [];
      const { call_id: id, status } = result.data;
      return close(
        id,
        status === "completed" ? "completed" : status === "cancelled" ? "interrupted" : "failed",
        result.data,
      );
    },
    drain(status: ThreadEventTurnStatus) {
      return [...pending.keys()].flatMap((id) =>
        close(id, status === "interrupted" ? status : "failed"),
      );
    },
  };
}
