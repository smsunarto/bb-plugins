import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { organizationKey, type Failure } from "../shared/v2-contract";

// Only an entity lookup with missing_grant may fall back to scoped absence.
export class MissingGrant {
  readonly ok = false;
  readonly error = {
    code: "unauthorized",
    message: "Linear Tasks: unauthorized",
    retryAfterMs: null,
    outcome: "no_write",
  } as const;
}
type Code = Failure["error"]["code"];
export function fail(code: Code, retryAfterMs: number | null = null, unknown = false): never {
  throw {
    ok: false,
    error: {
      code,
      message: "Linear Tasks: " + code,
      retryAfterMs,
      outcome: unknown ? "unknown" : "no_write",
    },
  } satisfies Failure;
}
const id = z.uuid(),
  text = z.string(),
  ref = z.object({ id }),
  owned = ref.extend({ team: ref });
const stamps = { createdAt: text, updatedAt: text };
const issue = owned.extend({
  ...stamps,
  dueDate: text.nullable(),
  identifier: text,
  title: text,
  description: text.nullable(),
  priority: z.int().min(0).max(4),
  url: text,
  delegate: ref.nullable().optional(),
  parent: ref.nullable(),
  state: ref,
  sortOrder: z.number(),
  subIssueSortOrder: z.number().nullable(),
  startedAt: text.nullable(),
  completedAt: text.nullable(),
  canceledAt: text.nullable(),
  archivedAt: text.nullable(),
  trashed: z.boolean().nullable(),
});
const actor = z.object({ name: text.nullable(), id: text.nullable() }).nullable();
const comment = ref.extend({
  ...stamps,
  issueId: id,
  parentId: id.nullable(),
  body: text,
  user: actor,
  externalUser: actor,
  botActor: actor,
});
const attachment = ref.extend({
  ...stamps,
  issue: owned,
  title: text,
  url: text,
  metadata: z.record(text, z.unknown()),
});
const page = <T extends z.ZodType>(item: T) =>
  z.object({
    nodes: z.array(item),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: text.nullable() }),
  });
const status = z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]);
// Validate the fields consumed here. The conformance host checks the full v1.1 shapes.
const values = {
  dataVersion: text,
  dataWorkspaces: z.object({
    capabilities: z.array(z.string()).optional(),
    organizations: z.array(
      z.object({
        id: organizationKey,
        urlKey: text,
        name: text,
        appUserId: text.nullish().transform((value) => value ?? ""),
        scopes: z.array(text),
      }),
    ),
    projectMap: z.array(
      z.object({ projectId: text, workspace: text.nullable(), team: text, label: text.nullable() }),
    ),
  }),
  dataTeams: page(ref.extend({ key: text, name: text })),
  dataStateMap: z.object({
    mapRevision: text,
    states: z.array(ref.extend({ status, name: text })),
    destinations: z.record(status, id),
  }),
  dataIssue: issue,
  dataIssues: page(issue),
  dataIssueCreate: issue,
  dataIssueUpdate: issue,
  dataComments: z.object({ nodes: z.array(comment), continuation: id.nullable() }),
  dataComment: comment.extend({ issue: owned }),
  dataCommentCreate: comment,
  dataAttachment: attachment,
  dataUpload: z.url(),
  dataDownload: z.base64(),
  dataAttachments: page(attachment),
  dataAttachmentUpsert: attachment,
  dataAttachmentDelete: z.literal(true),
  dataSubscribe: z.object({ feedEpoch: id }),
};
export type Issue = z.infer<typeof issue>;
export type Workflow = z.infer<typeof values.dataStateMap>;
export type Attachment = z.infer<typeof attachment>;
export type Comment = z.infer<typeof comment>;
const response = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({
    ok: z.literal(false),
    code: text,
    retryable: z.boolean(),
    retryAfterMs: z
      .number()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER)
      .transform(Math.ceil)
      .nullable(),
  }),
]);
const codes: Record<string, Code> = {
  uninstalled: "unauthorized",
  wrong_team: "wrong_team",
  invalid_state_map: "invalid_state_map",
  expired_cursor: "stale_cursor",
  offline: "offline",
  rate_limited: "rate_limited",
  rejected: "invalid_response",
  invalid: "invalid_input",
  unknown_outcome: "unknown_outcome",
};
export class Data {
  // BBP-422: only an explicit non-unknown failure proves a dispatched write did not land.
  submitted = false;
  constructor(
    readonly bb: BbPluginApi,
    readonly signal: AbortSignal,
    readonly background?: boolean,
    readonly invalidateVersion?: () => void,
    /** Lets these reads pass others when calls run short (linear-agent's rate gate). */
    readonly reserve?: "refresh" | "write",
  ) {}
  /** The reads a write depends on, admitted as part of that write. */
  forWrite() {
    return new Data(this.bb, this.signal, false, this.invalidateVersion, "write");
  }
  async call<K extends keyof typeof values>(
    method: K,
    input: object,
  ): Promise<z.output<(typeof values)[K]>> {
    if (this.signal.aborted) fail("aborted");
    const write = /Create|Update|Upsert|Delete|Upload/.test(method);
    this.submitted = write;
    const result = await this.bb.sdk.plugins
      .callRpc({
        pluginId: "linear-agent",
        method,
        input: {
          ...input,
          ...(this.background === undefined ? {} : { background: this.background }),
          ...(this.reserve && !write ? { reserve: this.reserve } : {}),
        } as never,
        outputSchema: response,
        signal: this.signal,
      })
      .catch(() => {
        this.invalidateVersion?.();
        fail(write ? "unknown_outcome" : "unavailable", null, write);
      });
    this.signal.throwIfAborted();
    if (!result.ok) {
      if (result.code === "missing_grant") {
        this.submitted = false;
        throw new MissingGrant();
      }
      const code = codes[result.code];
      const unknown = write && (!code || code === "unknown_outcome");
      this.submitted = unknown;
      fail(code ?? "invalid_response", result.retryAfterMs, unknown);
    }
    const parsed = values[method].safeParse(result.value);
    if (!parsed.success) {
      this.invalidateVersion?.();
      fail(write ? "unknown_outcome" : "invalid_response", null, write);
    }
    return parsed.data as z.output<(typeof values)[K]>;
  }
  async delegateWorkspaces() {
    const workspaces = await this.call("dataWorkspaces", {});
    return workspaces.capabilities?.includes("delegate-id") ? workspaces : undefined;
  }
  async pages<K extends "dataIssues" | "dataTeams" | "dataAttachments">(
    method: K,
    input: object,
    cap = Infinity,
  ) {
    const rows: Array<z.output<(typeof values)[K]>["nodes"][number]> = [];
    const seen = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const { nodes, pageInfo } = await this.call(method, {
        ...input,
        first: 100,
        ...(after ? { after } : {}),
      });
      rows.push(...nodes);
      if (!pageInfo.hasNextPage || rows.length > cap) return rows;
      if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) fail("invalid_response");
      after = pageInfo.endCursor;
      seen.add(after);
    }
  }
}
