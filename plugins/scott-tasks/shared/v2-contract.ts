import { z } from "zod";

// tasks-v2.0-rc1. Requests are closed. Response objects tolerate additive fields.
const uuid = z.uuid().lowercase();
const issue = uuid.brand<"issue">();
const teamId = uuid.brand<"team">();
const state = uuid.brand<"state">();
const attachment = uuid.brand<"attachment">();
const commentId = uuid.brand<"comment">();
const text = z.string().min(1);
const threadId = text.brand<"thread">();
const revision = text.brand<"revision">();
const cursor = text.brand<"cursor">();
const time = z.iso.datetime().brand<"UTC">();
const url = z.url({ protocol: /^https$/u }).brand<"HTTPS">();
const key = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{0,6}-[1-9][0-9]*$/u)
  .brand<"key">();
const status = z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]);
const priority = z.enum(["urgent", "high", "medium", "low", "none"]);
// Linear also returns opaque workspace keys. Only UUIDs are case-insensitive.
const uuidPattern = z.regexes.uuid();
export const organizationKey = text.overwrite((value) =>
  uuidPattern.test(value) ? value.toLowerCase() : value,
);
const bound = { organizationId: organizationKey.brand<"organization">(), teamId };
const target = { ...bound, taskId: issue };
const read = { consistency: z.enum(["snapshot", "fresh"]) };
const windowArgs = { limit: z.int().min(1).max(500), cursor: cursor.optional() };
const snapshot = z.object({
  generation: text,
  revision,
  asOf: time,
  freshness: z.enum(["current", "stale"]),
  complete: z.boolean(),
});
const task = z.object({
  ...bound,
  id: issue,
  key,
  url,
  title: z.string(),
  description: z.string(),
  priority,
  stateId: state,
  status,
  parentId: issue.nullable(),
  updatedAt: time,
  statusChangedAt: time.nullable(),
});
const link = {
  id: attachment,
  threadId,
  presetName: z.string().nullable(),
  liveStatus: text,
  attachedAt: time,
  updatedAt: time,
};
const comment = z.object({
  id: commentId,
  taskId: issue,
  parentId: commentId.nullable(),
  body: z.string(),
  createdAt: time,
  updatedAt: time,
  authorName: text,
  actorId: text.nullable(),
  actorKind: z.enum(["user", "bot", "external", "unknown"]),
  source: z.object({ kind: z.literal("external"), threadId: z.null() }),
});
const projectMap = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("mapped"), teamId }),
    z.object({ kind: z.literal("ambiguous"), teamIds: z.array(teamId) }),
    z.object({ kind: z.literal("labelScoped") }),
  ])
  .nullable();
export const failure = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.enum([
      "incompatible",
      "invalid_input",
      "unauthorized",
      "scope_mismatch",
      "wrong_team",
      "not_found",
      "ambiguous",
      "invalid_state_map",
      "conflict",
      "stale_cursor",
      "warming",
      "rate_limited",
      "offline",
      "timeout",
      "aborted",
      "unavailable",
      "invalid_response",
      "unknown_outcome",
    ]),
    message: z.string(),
    retryAfterMs: z.int().nonnegative().nullable(),
    outcome: z.enum(["no_write", "unknown"]),
  }),
});
export type Failure = z.infer<typeof failure>;
export const capabilities = [
  "issue-id",
  "comment-id",
  "team-map",
  "snapshot-watch",
  "thread-pr",
  "files",
] as const;

export const optionalCapabilities = ["delegate-app"] as const;
const delegate = z.enum(["app"]).nullable();

function setOf<T extends z.ZodType>(element: T) {
  return z
    .array(element)
    .min(1)
    .max(500)
    .refine((values) => new Set(values).size === values.length);
}
function page<T extends z.ZodType>(element: T) {
  return { items: z.array(element), nextCursor: cursor.nullable(), truncated: z.boolean() };
}
function rpc<I extends z.ZodType, O extends z.ZodType>(input: I, success: O, write = false) {
  return { input, output: z.union([success, failure]), write };
}
const ok = z.literal(true);
function query<I extends z.ZodRawShape, O extends z.ZodRawShape>(input: I, output: O) {
  return rpc(z.strictObject(input), z.object({ ok, snapshot, ...output }));
}
function mutation<I extends z.ZodRawShape, O extends z.ZodRawShape>(input: I, output: O) {
  return rpc(z.strictObject({ ...target, ...input }), z.object({ ok, ...output }), true);
}

const statuses = setOf(status);
const filter = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("team"), statuses }),
  z.strictObject({ kind: z.literal("ids"), taskIds: setOf(issue), statuses }),
  z.strictObject({ kind: z.literal("children"), parentTaskId: issue }),
]);
const change = { ok, snapshot };
const workflow = z
  .object({
    ok,
    snapshot,
    mapRevision: revision,
    states: z.array(z.object({ id: state, name: text, status })),
    destinations: z.record(status, state),
  })
  .refine(({ states, destinations }) => {
    const byId = new Map(states.map((s) => [s.id, s.status]));
    return (
      byId.size === states.length && status.options.every((s) => byId.get(destinations[s]) === s)
    );
  });
const pr = z.object({
  url,
  number: z.int().positive(),
  title: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
  threadIds: z.array(threadId),
});
const detail = { ...target, ...read };
const paged = { ...detail, ...windowArgs };
export const contract = {
  version: rpc(
    z.record(z.string(), z.never()),
    z.object({
      ok,
      major: z.int().nonnegative(),
      minor: z.int().nonnegative(),
      capabilities: z.array(text),
    }),
  ),
  listTeams: query(
    { bbProjectId: text.brand<"project">(), ...windowArgs },
    {
      ...page(
        z.object({
          ...bound,
          key: z
            .string()
            .regex(/^[A-Z][A-Z0-9]{0,6}$/u)
            .brand<"teamKey">(),
          name: text,
        }),
      ),
      projectMap,
    },
  ),
  getStateMap: rpc(z.strictObject({ ...bound, ...read }), workflow),
  watchChanges: rpc(
    z.strictObject({ ...bound, since: revision.nullable(), waitMs: z.int().min(0).max(7000) }),
    z.discriminatedUnion("kind", [
      z.object({ ...change, kind: z.literal("reset") }),
      z.object({ ...change, kind: z.literal("unchanged") }),
      z.object({
        ...change,
        kind: z.literal("changed"),
        issueIds: z.array(issue).max(500),
        workflowChanged: z.boolean(),
      }),
    ]),
  ),
  getTaskByKey: query({ ...bound, ...read, taskKey: key }, { task }),
  getTask: query(detail, { task }),
  listTasks: query({ ...bound, ...windowArgs, filter }, page(task)),
  listAttachments: query(
    paged,
    page(z.object({ id: attachment, fileName: text, commentId: commentId.nullable() })),
  ),
  listTaskThreads: query(paged, page(z.object(link))),
  listTaskPullRequests: query(detail, {
    pullRequests: z.array(pr),
    unavailableThreadIds: z.array(threadId),
  }),
  crewSnapshot: query(
    { ...bound, ...windowArgs, threadIds: setOf(threadId) },
    page(z.object({ ...link, task, parentTask: task.nullable(), lastNotifyingComment: z.null() })),
  ),
  createTask: rpc(
    z.strictObject({
      ...bound,
      id: z.uuidv4().lowercase().brand<"issue">(),
      delegate: delegate.optional(),
      title: text,
      description: z.string(),
      status: z.enum(["backlog", "todo"]),
      priority,
      mapRevision: revision,
    }),
    z.object({ ok, task }),
    true,
  ),
  updateTask: rpc(
    z
      .strictObject({
        ...target,
        status: status.optional(),
        expectedStateId: state.optional(),
        mapRevision: revision.optional(),
        delegate: delegate.optional(),
      })
      .refine((i) =>
        i.status === undefined
          ? i.expectedStateId === undefined &&
            i.mapRevision === undefined &&
            i.delegate !== undefined
          : i.expectedStateId !== undefined && i.mapRevision !== undefined,
      ),
    z.object({ ok, task }),
    true,
  ),
  taskThreadsAttach: mutation(
    { threadId, presetName: z.string().nullable() },
    { threadId, attachmentId: attachment },
  ),
  taskThreadsDetach: mutation({ threadId, attachmentId: attachment }, { threadId }),
  createComment: mutation(
    { id: z.uuidv4().lowercase().brand<"comment">(), body: text },
    { comment },
  ),
  getComment: query({ ...detail, commentId }, { comment }),
  listComments: query(paged, page(comment)),
};
export type Method = keyof typeof contract;
export type Input<M extends Method> = z.infer<(typeof contract)[M]["input"]>;
export type Result<M extends Method> = z.infer<(typeof contract)[M]["output"]>;
export function wireName(method: Method) {
  return method === "version" ? method : "v2" + method.charAt(0).toUpperCase() + method.slice(1);
}
