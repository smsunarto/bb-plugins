/** Server-only. Invoke via bb.sdk.plugins.callRpc. Each success contains the
 * authoritative Linear selection. Reconcile unknown_outcome by UUID before
 * attempting another write. Follow pageInfo even on empty URL-prefix pages:
 * Linear filters the whole workspace and we return only the selected teams.
 * dataSubscribe is idempotent. Renew after reload and periodically. Implement
 * linearDataChanged({ feedEpoch, seq, changes: Change[] }) and verify the linear-agent caller.
 * A null teamId means resolve issueId locally or invalidate the workspace. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const DATA_VERSION = "1.1";
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const status = z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]);
const background = z.boolean().optional();
/** The allowance a foreground read may use when others are refused: `refresh`
 * for a refresh that ends live reads, `write` for a write's own preconditions. */
const reserve = z.enum(["refresh", "write"]).optional();
const text = z.string(),
  key = text.min(1),
  uuid = z.uuid().toLowerCase();
// Organization keys and issue identifiers can also be opaque, case-sensitive strings.
const uuidPattern = z.regexes.uuid();
export const linearId = key.overwrite((value) =>
  uuidPattern.test(value) ? value.toLowerCase() : value,
);
const workspace = z.object({ organizationId: linearId });
const team = workspace.extend({ teamId: uuid });
const target = team.extend({ issueId: uuid });
const readWorkspace = workspace.extend({ background, reserve });
const paging = {
  background,
  reserve,
  after: key.optional(),
  first: z.int().min(1).max(100).default(50),
};
const priority = z.int().min(0).max(4);
const fields = z
  .object({
    title: key,
    description: text,
    stateId: uuid,
    priority,
    delegateId: uuid.nullable(),
    parentId: uuid.nullable(),
    /** Replace all labels. Prefer addedLabelIds/removedLabelIds for edits. */
    labelIds: z.array(uuid),
    dueDate: z.iso.date().nullable(),
    sortOrder: z.number(),
  })
  .partial();
export const ref = z.object({ id: linearId });
const owned = ref.extend({ team: ref });
const stamps = { createdAt: key, updatedAt: key };
export const state = ref.extend({ position: z.number(), name: key, type: key, color: key });
const issue = owned.extend({
  ...stamps,
  subIssueSortOrder: z.number().nullable(),
  startedAt: key.nullable(),
  completedAt: key.nullable(),
  canceledAt: key.nullable(),
  archivedAt: key.nullable(),
  trashed: z.boolean().nullable(),
  identifier: key,
  number: z.number(),
  title: text,
  description: text.nullable(),
  priority,
  state,
  delegate: ref.nullable().optional(),
  parent: ref.nullable(),
  labelIds: z.array(linearId),
  dueDate: text.nullable(),
  sortOrder: z.number(),
  url: key,
});
const author = ref.extend({ name: text });
export const comment = ref.extend({
  ...stamps,
  body: text,
  issueId: linearId,
  parentId: linearId.nullable(),
  user: author.nullable(),
  externalUser: author.nullable(),
  botActor: z.object({ id: text.nullable(), type: key, name: text.nullable() }).nullable(),
});
const attachment = ref.extend({
  ...stamps,
  issue: owned,
  url: key,
  title: text,
  metadata: z.record(text, z.unknown()),
});
const page = <T extends z.ZodType>(node: T) =>
  z.object({
    nodes: z.array(node),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: key.nullable() }),
  });
export const failure = z.object({
  ok: z.literal(false),
  code: z.enum([
    "missing_grant",
    "wrong_team",
    "invalid_state_map",
    "uninstalled",
    "offline",
    "unknown_outcome",
    "rate_limited",
    "invalid",
    "expired_cursor",
    "rejected",
  ]),
  retryable: z.boolean(),
  retryAfterMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
});
function operation<I extends z.ZodType, O extends z.ZodType>(input: I, value: O) {
  return {
    input,
    output: z.discriminatedUnion("ok", [failure, z.object({ ok: z.literal(true), value })]),
  };
}
export const change = z.object({
  organizationId: linearId,
  teamId: linearId.nullable(),
  entity: z.enum(["Issue", "Comment", "Attachment", "IssueLabel"]),
  id: linearId,
  issueId: linearId.nullable().optional(),
});
export const statePage = page(state);
export const dataContract = defineRpcContract({
  dataVersion: operation(z.object({}), z.literal(DATA_VERSION)),
  dataWorkspaces: operation(
    z.object({ background }),
    z.object({
      capabilities: z.array(z.string()).optional(),
      organizations: z.array(
        ref.extend({ name: text, urlKey: text, scopes: z.array(key), appUserId: linearId }),
      ),
      projectMap: z.array(
        z.object({ workspace: key.nullable(), team: key, label: key.nullable(), projectId: key }),
      ),
    }),
  ),
  dataStateMap: operation(
    team.extend({ background, reserve }),
    z.object({
      mapRevision: key,
      states: z.array(state.extend({ status })),
      destinations: z.record(status, key),
    }),
  ),
  dataComment: operation(readWorkspace.extend({ id: uuid }), comment.extend({ issue: owned })),
  dataAttachment: operation(readWorkspace.extend({ id: uuid }), attachment),
  dataTeams: operation(
    workspace.extend(paging),
    page(ref.extend({ key, name: key, color: text.nullable() })),
  ),
  dataStates: operation(team.extend(paging), statePage),
  dataIssue: operation(team.extend({ background, reserve, id: linearId }), issue),
  dataIssues: operation(
    team.extend({
      ...paging,
      stateIds: z.array(uuid).optional(),
      priority: priority.optional(),
      labelIds: z.array(uuid).optional(),
      parentId: uuid.nullable().optional(),
      ids: z.array(uuid).optional(),
      since: z.iso.datetime({ offset: true }).optional(),
    }),
    page(issue),
  ),
  dataIssueCreate: operation(
    team.extend({ id: uuid.optional(), fields: fields.required({ title: true }) }),
    issue,
  ),
  dataIssueUpdate: operation(
    target.extend({
      fields: fields
        .extend({
          addedLabelIds: z.array(uuid).optional(),
          removedLabelIds: z.array(uuid).optional(),
        })
        .refine(
          (v) =>
            Object.keys(v).length > 0 &&
            (v.labelIds === undefined ||
              (v.addedLabelIds === undefined && v.removedLabelIds === undefined)),
        ),
    }),
    issue,
  ),
  /** Append nodes in order, including empty pages. Retry the same continuation
   * on throttling. A null continuation completes the list. Restart on expired_cursor. */
  dataComments: operation(
    target.extend({ background, continuation: uuid.optional() }),
    z.object({ nodes: z.array(comment), continuation: uuid.nullable() }),
  ),
  dataCommentCreate: operation(
    target.extend({
      id: uuid.optional(),
      body: key,
      createAsUser: key.optional(),
      displayIconUrl: z.url().optional(),
    }),
    comment,
  ),
  dataAttachments: operation(
    z.union([
      target.extend(paging).strict(),
      workspace
        .extend({
          ...paging,
          teamIds: z.array(uuid).min(1),
          urlPrefix: key,
          since: z.iso.datetime({ offset: true }).optional(),
        })
        .strict(),
    ]),
    page(attachment),
  ),
  dataAttachmentUpsert: operation(
    target.extend({
      url: z.url(),
      title: key,
      metadata: z.record(key, z.union([text, z.number(), z.boolean()])),
    }),
    attachment,
  ),
  dataAttachmentDelete: operation(target.extend({ id: uuid, url: key }), z.literal(true)),
  dataUpload: operation(
    team.extend({ filename: key, contentType: key, base64: z.base64() }),
    z.url(),
  ),
  dataDownload: operation(team.extend({ background, assetUrl: z.url() }), text),
  dataSubscribe: operation(readWorkspace, z.object({ feedEpoch: uuid })),
});
export type DataInput<K extends keyof typeof dataContract> = z.output<
  (typeof dataContract)[K]["input"]
>;
export type DataResult<K extends keyof typeof dataContract> = z.output<
  (typeof dataContract)[K]["output"]
>;

export type Change = z.output<typeof change>;
