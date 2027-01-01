// Test-instance entry only. Captain calls the real registered Tasks RPCs.
// Only the downstream Linear data and BB thread lookups use deterministic fixtures.
import assert from "node:assert/strict";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  collectEvidence,
  selectTasksClient,
  type TasksClientV2,
} from "../../captain/src/server/tasks-v2";
import {
  dataContract,
  type DataInput,
  type DataResult,
} from "../../linear-agent/src/server/data-contract";
import {
  fixtures,
  appUrl,
  sample,
  states,
  list,
  watch,
  ok,
  page,
  file,
  issue,
  comment,
  taskId,
  teamId,
  denied,
  type Key,
} from "./fixtures";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const app = { id: "bot", name: "App" };
const user = { id: "person", name: "Human" };
const external = { id: "ext", name: "Guest" };
const children = [id(40), id(41)];
const actors = [
  { user: app, botActor: { type: "app", name: "Bot", id: null } },
  { user: app, externalUser: external },
  { user, externalUser: external },
  { user },
  {},
];
function data() {
  const { replies, links } = fixtures();
  const issues: Extract<DataResult<"dataIssues">, { ok: true }>["value"]["nodes"] = [
    issue,
    ...children.map((key, i) => ({
      ...issue,
      id: key,
      identifier: "OPS-" + (i + 2),
      parent: { id: taskId },
    })),
  ];
  const comments: Extract<DataResult<"dataComments">, { ok: true }>["value"]["nodes"] = actors.map(
    (actor, i) => ({
      ...comment,
      ...actor,
      id: id(50 + i),
      parentId: i === 0 ? null : id(50),
    }),
  );
  const files = [
    { ...file, id: id(61), metadata: {} },
    { ...file, id: id(62), metadata: { bbCommentId: id(51) } },
  ];
  replies.dataIssues = ({ ids }: DataInput<"dataIssues">) =>
    ok(page(issues.filter((i) => !ids || ids.includes(i.id))));
  replies.dataIssue = ({ id }: DataInput<"dataIssue">) => {
    const row = issues.find((i) => i.id === id || i.identifier === id);
    return row ? ok(row) : denied("missing_grant");
  };
  replies.dataIssueCreate = ({ id, fields }: DataInput<"dataIssueCreate">) => {
    const row = {
      ...issue,
      id: id!,
      title: fields.title,
      identifier: "OPS-4",
      state: states.find((s) => s.id === fields.stateId)!,
    };
    issues.push(row);
    return ok(row);
  };
  replies.dataIssueUpdate = ({ issueId, fields }: DataInput<"dataIssueUpdate">) => {
    const index = issues.findIndex((i) => i.id === issueId);
    const row = { ...issues[index], state: states.find((s) => s.id === fields.stateId)! };
    issues[index] = row;
    return ok(row);
  };
  replies.dataComments = () => ok({ nodes: comments, continuation: null });
  replies.dataCommentCreate = ({ id, body, issueId }: DataInput<"dataCommentCreate">) => {
    const row = { ...comment, id: id!, body, issueId, user: app };
    comments.push(row);
    return ok(row);
  };
  replies.dataComment = ({ id }: DataInput<"dataComment">) => {
    const row = comments.find((c) => c.id === id);
    return row ? ok({ ...row, issue }) : denied("missing_grant");
  };
  replies.dataAttachments = (args: DataInput<"dataAttachments">) =>
    ok(page("issueId" in args ? [...files, ...links] : links));
  replies.dataAttachmentUpsert = ({ url, metadata, title }: DataInput<"dataAttachmentUpsert">) => {
    const row = {
      ...file,
      url,
      metadata: { bbKind: String(metadata.bbKind), bbThreadId: String(metadata.bbThreadId) },
      title,
      id: id(70),
    };
    links.push(row);
    return ok(row);
  };
  replies.dataAttachmentDelete = ({ id, url }: DataInput<"dataAttachmentDelete">) => {
    const i = links.findIndex((l) => l.id === id && l.url === url);
    if (i < 0) return denied("missing_grant");
    links.splice(i, 1);
    return ok(true);
  };
  return replies;
}
function unwrap<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}
async function filtering(c: TasksClientV2) {
  assert.deepEqual(unwrap(await c.listTeams(list)).projectMap, { kind: "mapped", teamId });
  assert.equal(unwrap(await c.getStateMap(sample("getStateMap"))).mapRevision, "r1");
  assert.equal(unwrap(await c.watchChanges(watch)).kind, "reset");
  assert.equal(unwrap(await c.getTaskByKey(sample("getTaskByKey"))).task.id, taskId);
  const args = sample("listTasks", {
    limit: 1,
    filter: { kind: "children", parentTaskId: taskId },
  });
  const all = unwrap(await collectEvidence((cursor) => c.listTasks({ ...args, cursor })));
  assert.deepEqual(
    all.items.map((t) => t.id),
    children,
  );
  for (const filter of [
    { kind: "team", statuses: ["done"] },
    { kind: "ids", taskIds: [taskId], statuses: ["done"] },
  ]) {
    assert.deepEqual(unwrap(await c.listTasks(sample("listTasks", { filter }))).items, []);
  }
  const crew = unwrap(await c.crewSnapshot(sample("crewSnapshot")));
  assert.deepEqual(
    crew.items.map((t) => t.threadId),
    ["thr_a"],
  );
  const prs = unwrap(await c.listTaskPullRequests(sample("listTaskPullRequests")));
  assert(prs.unavailableThreadIds.some((t) => t === "thr_a"));
  const files = unwrap(
    await collectEvidence((cursor) =>
      c.listAttachments(sample("listAttachments", { limit: 1, cursor })),
    ),
  );
  assert.deepEqual(
    files.items.map((f) => [f.id, f.commentId]),
    [
      [id(61), null],
      [id(62), id(51)],
    ],
  );
}
async function mutations(c: TasksClientV2) {
  const taskId = id(80);
  const created = unwrap(await c.createTask(sample("createTask", { id: taskId })));
  assert.equal(created.task.id, taskId);
  const read = () => c.getTask(sample("getTask", { taskId }));
  assert.equal(unwrap(await read()).task.title, "Check logs");
  const update = sample("updateTask", { taskId, status: "done", expectedStateId: states[1].id });
  assert.equal(unwrap(await c.updateTask(update)).task.stateId, states[4].id);
  assert.equal(unwrap(await read()).task.status, "done");
  const conflict = await c.updateTask(update);
  assert(
    !conflict.ok && conflict.error.code === "conflict" && conflict.error.outcome === "no_write",
  );
  const missing = await c.getTask(sample("getTask", { taskId: id(99) }));
  assert(!missing.ok && missing.error.code === "not_found");
  const threadId = "thr_new";
  const threads = async () =>
    unwrap(await c.listTaskThreads(sample("listTaskThreads"))).items.map((t) => t.threadId);
  const before = await threads();
  const { attachmentId } = unwrap(
    await c.taskThreadsAttach(sample("taskThreadsAttach", { threadId })),
  );
  assert.equal(attachmentId, id(70));
  assert((await threads()).some((t) => t === threadId));
  const mismatch = await c.taskThreadsDetach(sample("taskThreadsDetach", { attachmentId }));
  assert(
    !mismatch.ok &&
      mismatch.error.code === "scope_mismatch" &&
      mismatch.error.outcome === "no_write",
  );
  unwrap(await c.taskThreadsDetach(sample("taskThreadsDetach", { threadId, attachmentId })));
  assert.deepEqual(await threads(), before);
}
async function attribution(c: TasksClientV2) {
  const read = (cursor?: string) => c.listComments(sample("listComments", { limit: 1, cursor }));
  const first = unwrap(await read());
  assert(first.nextCursor);
  const post = sample("createComment", { id: id(90), body: "Round trip" });
  const created = unwrap(await c.createComment(post)).comment;
  assert.equal(created.actorKind, "bot");
  assert.equal(created.actorId, app.id);
  const saved = unwrap(await c.getComment(sample("getComment", { commentId: post.id }))).comment;
  assert.deepEqual(saved, created);
  assert.equal(saved.body, post.body);
  const stale = await read(first.nextCursor);
  assert(!stale.ok && stale.error.code === "stale_cursor");
  let starts = 0;
  const evidence = unwrap(
    await collectEvidence((cursor) => {
      if (!cursor && ++starts === 1) return Promise.resolve(first);
      return read(cursor);
    }),
  );
  assert.equal(starts, 2);
  assert.deepEqual(
    evidence.items.map((row) => [row.actorKind, row.actorId]),
    [
      ["bot", null],
      ["bot", "bot"],
      ["external", "ext"],
      ["user", "person"],
      ["unknown", null],
      ["bot", "bot"],
    ],
  );
  assert.equal(evidence.items[1].parentId, id(50));
  assert.equal(evidence.items.at(-1)?.id, post.id);
}
async function probe(bb: BbPluginApi) {
  // Captain's client calls Linear Agent, which serves this contract too. Check it on Tasks.
  const { callRpc } = bb.sdk.plugins;
  const plugins = {
    callRpc: ((args) => callRpc({ ...args, pluginId: "scott-tasks" })) as typeof callRpc,
  };
  const client = selectTasksClient(
    { sdk: { plugins } } as unknown as Parameters<typeof selectTasksClient>[0],
    "v2",
  );
  assert.equal(unwrap(await client.version({})).major, 2);
  await filtering(client);
  await mutations(client);
  await attribution(client);
  return {
    exitCode: 0,
    stdout:
      "18 RPCs passed including filtering, evidence restart, attribution, mutations and refusals",
  };
}
export function isolated(bb: BbPluginApi): BbPluginApi {
  const replies = data();
  const overrides: Partial<BbPluginApi> = {
    server: { ...bb.server, experimental_appUrl: appUrl },
    cli: {
      ...bb.cli,
      register(spec) {
        return bb.cli.register({
          ...spec,
          run(argv, ctx) {
            return argv[0] === "conformance" ? probe(bb) : spec.run(argv, ctx);
          },
        });
      },
    },
    sdk: {
      ...bb.sdk,
      threads: {
        ...bb.sdk.threads,
        get: async ({ threadId }) => ({ id: threadId, projectId: "p", status: "idle" }) as never,
      },
      plugins: {
        ...bb.sdk.plugins,
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          if (pluginId !== "linear-agent") throw Error("No external services during conformance");
          const key = method as Key;
          const args = dataContract[key].input.parse(input);
          const handler = replies[key];
          const reply = typeof handler === "function" ? handler(args) : handler;
          return outputSchema.parse(dataContract[key].output.parse(reply));
        },
      },
    },
  };
  // Inherits instead of copying: a copy reads every getter, and one throws for outside plugins.
  return Object.create(bb, Object.getOwnPropertyDescriptors(overrides));
}
