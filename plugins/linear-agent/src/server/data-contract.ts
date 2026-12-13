/** Server-only. Invoke via bb.sdk.plugins.callRpc. Each success contains the
 * authoritative Linear selection. Reconcile unknown_outcome by UUID before
 * attempting another write. Follow pageInfo even on empty URL-prefix pages:
 * Linear filters the whole workspace and we return only the selected team.
 * dataSubscribe is idempotent. Renew after reload and periodically. Implement
 * linearDataChanged({ changes: Change[] }) and verify the linear-agent caller.
 * A null teamId means resolve issueId locally or invalidate the workspace. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const text = z.string(),
  key = text.min(1),
  uuid = z.uuid();
const workspace = z.object({ organizationId: key });
const team = workspace.extend({ teamId: uuid });
const target = team.extend({ issueId: uuid });
const paging = { after: key.optional(), first: z.int().min(1).max(100).default(50) };
const priority = z.int().min(0).max(4);
const fields = z
  .object({
    title: key,
    description: text,
    stateId: uuid,
    priority,
    parentId: uuid.nullable(),
    /** Replace all labels. Prefer addedLabelIds/removedLabelIds for edits. */
    labelIds: z.array(uuid),
    dueDate: z.iso.date().nullable(),
    sortOrder: z.number(),
  })
  .partial();
const ref = z.object({ id: key });
const owned = ref.extend({ team: ref });
const stamps = { createdAt: key, updatedAt: key };
const state = ref.extend({ name: key, type: key, color: key });
const issue = owned.extend({
  ...stamps,
  identifier: key,
  number: z.number(),
  title: text,
  description: text.nullable(),
  priority,
  state,
  parent: ref.nullable(),
  labelIds: z.array(key),
  dueDate: text.nullable(),
  sortOrder: z.number(),
  url: key,
});
const author = ref.extend({ name: text });
export const comment = ref.extend({
  ...stamps,
  body: text,
  issueId: key,
  parentId: text.nullable(),
  user: author.nullable(),
  externalUser: author.nullable(),
  botActor: z.object({ name: text.nullable() }).nullable(),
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
    "uninstalled",
    "offline",
    "unknown_outcome",
    "rate_limited",
    "invalid",
    "expired_cursor",
    "rejected",
  ]),
  retryable: z.boolean(),
  retryAfterMs: z.number().nullable(),
});
function operation<I extends z.ZodType, O extends z.ZodType>(input: I, value: O) {
  return {
    input,
    output: z.discriminatedUnion("ok", [failure, z.object({ ok: z.literal(true), value })]),
  };
}
export const change = z.object({
  organizationId: key,
  teamId: key.nullable(),
  entity: z.enum(["Issue", "Comment", "Attachment", "IssueLabel"]),
  id: key,
  issueId: key.nullable().optional(),
});
export const dataContract = defineRpcContract({
  dataTeams: operation(
    workspace.extend(paging),
    page(ref.extend({ key, name: key, color: text.nullable() })),
  ),
  dataStates: operation(team.extend(paging), page(state)),
  dataIssue: operation(team.extend({ id: key }), issue),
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
    target.extend({ continuation: uuid.optional() }),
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
      team
        .extend({ ...paging, urlPrefix: key, since: z.iso.datetime({ offset: true }).optional() })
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
  dataDownload: operation(team.extend({ assetUrl: z.url() }), text),
  dataSubscribe: operation(workspace, z.literal(true)),
});
export type DataInput<K extends keyof typeof dataContract> = z.output<
  (typeof dataContract)[K]["input"]
>;
export type DataResult<K extends keyof typeof dataContract> = z.output<
  (typeof dataContract)[K]["output"]
>;

export type Change = z.output<typeof change>;
