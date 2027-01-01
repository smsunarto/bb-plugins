import { contract, type Method, type Input } from "../../src/server/issues/contract.ts";
import samples from "./methods.json" with { type: "json" };
import type { dataContract } from "../../src/server/data-contract.ts";
export const sample = <M extends Method>(m: M, extra: object = {}): Input<M> =>
  contract[m].input.parse({ ...samples.find((s) => s.method === m)?.input, ...extra }) as Input<M>;
export const { organizationId, teamId, taskId } = sample("getTask");
export const scope = { organizationId, teamId };
export const watch = sample("watchChanges", { ...scope, since: null, waitMs: 0 });
export const list = sample("listTeams", { bbProjectId: "p", limit: 10 });
export const workflow = contract.getStateMap.output.parse(samples[0]!.output);
if (!workflow.ok) throw Error();
export const states = workflow.states.map((s, position) => ({
  ...s,
  position,
  color: "red",
  type: s.status as string,
}));
export const map = { ...workflow, states };
export const stamps = { createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" };
export const issue = {
  ...stamps,
  id: taskId,
  team: { id: teamId },
  identifier: "OPS-1",
  number: 1,
  title: "task",
  description: null,
  priority: 0,
  parent: null,
  labelIds: [],
  state: states[1]!,
  sortOrder: 0,
  subIssueSortOrder: null,
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
  trashed: false,
  dueDate: null,
  url: "https://linear.app/test",
};
export const comment = {
  ...stamps,
  id: sample("getComment").commentId,
  issueId: taskId,
  parentId: null,
  body: "Hi",
  user: null,
  externalUser: null,
  botActor: null,
};
export const appUrl = "https://bb.example.org";
export function link(threadId: string, id: string = crypto.randomUUID()) {
  return {
    ...stamps,
    id,
    title: "link",
    url: appUrl + "/projects/p/threads/" + threadId,
    metadata: { bbKind: "thread", bbThreadId: threadId },
    issue,
  };
}
export const file = { ...link("file"), metadata: { bbCommentId: comment.id } };
export const page = (nodes: unknown[], endCursor: string | null = null) => ({
  nodes,
  pageInfo: { endCursor, hasNextPage: !!endCursor },
});
export const ok = (value: unknown) => ({ ok: true, value });
export const denied = (code: string) => ({ ok: false, code, retryAfterMs: null, retryable: false });
export const epoch = crypto.randomUUID();
export const team = { id: teamId, name: "Ops", key: "OPS", color: null };
export const mapping = { workspace: null, team: "OPS", projectId: "p", label: null };
export const discovery = {
  capabilities: ["delegate-id"],
  organizations: [
    { id: organizationId, name: "org", urlKey: "org", appUserId: "bot", scopes: ["read", "write"] },
  ],
  projectMap: [mapping],
};
export type Key = keyof typeof dataContract;
function issueWrite({ fields }: { fields: { delegateId?: string | null } }) {
  const { delegateId } = fields;
  return ok(
    delegateId === undefined
      ? issue
      : { ...issue, delegate: delegateId === null ? null : { id: delegateId } },
  );
}
export function fixtures() {
  const replies: Partial<Record<Key, unknown>> = {
    dataVersion: ok("1.1"),
    dataWorkspaces: ok(discovery),
    dataTeams: ok(page([team])),
    dataSubscribe: ok({ feedEpoch: epoch }),
    dataStateMap: ok(map),
    dataIssue: ok(issue),
    dataIssues: ok(page([issue])),
    dataIssueCreate: issueWrite,
    dataIssueUpdate: issueWrite,
    dataAttachmentUpsert: ok(link("thr_a", sample("taskThreadsDetach").attachmentId)),
    dataAttachmentDelete: ok(true),
    dataComment: ok({ ...comment, issue }),
    dataCommentCreate: ok(comment),
    dataComments: ok({ nodes: [comment], continuation: null }),
  };
  const links = [link("other"), link("thr_a", sample("taskThreadsDetach").attachmentId)];
  return { replies, links };
}
