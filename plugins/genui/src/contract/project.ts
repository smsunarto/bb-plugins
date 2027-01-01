// The project components' answers on the wire (Changes, Commits, Threads,
// Environments, Plugins). core/ declares the types, since the text version and
// the renderers read them; schemaFor keeps these schemas the same.
import * as z from "zod";
import { PLUGIN_STATUS_LABEL, type PluginStatus } from "../core/components/evidence/plugins";
import {
  KIND_LABEL,
  type EnvironmentDetailResult,
  type EnvironmentKind,
} from "../core/components/manage/environments";
import {
  CHANGE_LABEL,
  PR_STATE_LABEL,
  RUNNING,
  type ChangeKind,
  type ChangesResult,
  type ChangesView,
  type CommitsResult,
  type CommitsView,
  type EnvironmentsResult,
  type PatchesResult,
  type PluginsResult,
  type ProjectFailure,
  type PullRequestState,
  type ThreadDisplayStatus,
  type ThreadsResult,
} from "../core/components/project/project";
import { schemaFor } from "./schema";

/** The keys of a label table, whose type already holds every member of the union. */
const keysOf = <Key extends string>(table: Readonly<Record<Key, unknown>>) =>
  z.enum(Object.keys(table) as [Key, ...Key[]]) as unknown as z.ZodType<Key, Key>;

const failureSchema = z.strictObject({
  ok: z.literal(false),
  reason: z.enum([
    "no-thread",
    "not-found",
    "no-environment",
    "not-git",
    "pending",
    "unavailable",
    "invalid",
  ]),
  message: z.string(),
});
schemaFor<ProjectFailure>()(failureSchema);

// ── Changes ─────────────────────────────────────────────────────────────────

const changedFileSchema = z.strictObject({
  path: z.string(),
  previousPath: z.string().nullable(),
  kind: keysOf<ChangeKind>(CHANGE_LABEL),
  additions: z.number(),
  deletions: z.number(),
  untracked: z.boolean(),
  diff: z.enum(["inline", "on-demand", "too-large", "binary"]),
});

const patchSchema = z.strictObject({
  path: z.string(),
  patch: z.string(),
  truncated: z.boolean(),
});

const scopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("branch"),
    branch: z.string().nullable(),
    head: z.string().nullable(),
    base: z.string(),
    onBase: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("uncommitted"),
    branch: z.string().nullable(),
    unborn: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("commit"),
    sha: z.string(),
    subject: z.string().nullable(),
  }),
]);

const changesView = z.strictObject({
  ok: z.literal(true),
  scope: scopeSchema,
  files: z.array(changedFileSchema),
  totalFiles: z.number(),
  filter: z.array(z.string()).nullable(),
  listTruncated: z.boolean(),
  patches: z.array(patchSchema),
  livePatches: z.boolean(),
  takenAt: z.number(),
  stored: z.boolean(),
});
/** Also what a kept snapshot is read back with. */
export const changesViewSchema = schemaFor<ChangesView>()(changesView);
export const changesResultSchema = schemaFor<ChangesResult>()(
  z.discriminatedUnion("ok", [changesView, failureSchema]),
);
export const patchesResultSchema = schemaFor<PatchesResult>()(
  z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), patches: z.array(patchSchema) }),
    failureSchema,
  ]),
);

// ── Commits ─────────────────────────────────────────────────────────────────

const commitsView = z.strictObject({
  ok: z.literal(true),
  branch: z.string().nullable(),
  checkout: z.enum(["branch", "detached", "unborn"]),
  head: z.string().nullable(),
  base: z.string(),
  onBase: z.boolean(),
  ahead: z.number().nullable(),
  behind: z.number().nullable(),
  commits: z.array(
    z.strictObject({
      sha: z.string(),
      shortSha: z.string(),
      subject: z.string(),
      author: z.string(),
      authoredAt: z.number(),
    }),
  ),
  commitsTruncated: z.boolean(),
  takenAt: z.number(),
  stored: z.boolean(),
});
export const commitsViewSchema = schemaFor<CommitsView>()(commitsView);
export const commitsResultSchema = schemaFor<CommitsResult>()(
  z.discriminatedUnion("ok", [commitsView, failureSchema]),
);

// ── Threads ─────────────────────────────────────────────────────────────────

const threadStatusSchema = keysOf<ThreadDisplayStatus>(RUNNING);

const threadSchema = z.discriminatedUnion("found", [
  z.strictObject({
    found: z.literal(true),
    id: z.string(),
    title: z.string(),
    status: threadStatusSchema,
    needsInput: z.boolean(),
    archived: z.boolean(),
    provider: z.strictObject({
      id: z.string(),
      name: z.string().nullable(),
      logoUrl: z.string().nullable(),
    }),
    project: z.strictObject({ id: z.string(), name: z.string().nullable() }).nullable(),
    model: z.string().nullable(),
    reasoning: z.string().nullable(),
    updatedAt: z.number(),
    lastMessage: z.strictObject({ text: z.string(), truncated: z.boolean() }).nullable(),
    pending: z
      .strictObject({
        kind: z.enum(["question", "approval", "plan", "request"]),
        action: z.string(),
        text: z.string().nullable(),
        code: z.boolean(),
        options: z.array(z.string()),
        more: z.number(),
        since: z.number(),
      })
      .nullable(),
    runningWorkers: z.number(),
  }),
  z.strictObject({ found: z.literal(false), id: z.string() }),
]);

export const threadsResultSchema = schemaFor<ThreadsResult>()(
  z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      mode: z.enum(["subthreads", "ids"]),
      threads: z.array(threadSchema),
      truncated: z.boolean(),
      fetchedAt: z.number(),
    }),
    failureSchema,
  ]),
);

// ── Environments ────────────────────────────────────────────────────────────

const forgeReadSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unknown") }),
  z.strictObject({ state: z.literal("unread") }),
  z.strictObject({ state: z.literal("read"), at: z.number() }),
  z.strictObject({
    state: z.literal("failed"),
    at: z.number().nullable(),
    problem: z.string(),
  }),
  z.strictObject({ state: z.literal("unsupported") }),
]);

const environmentPullSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    pullRequest: z
      .strictObject({
        number: z.number(),
        title: z.string(),
        url: z.string(),
        state: keysOf<PullRequestState>(PR_STATE_LABEL),
      })
      .nullable(),
    line: z.string(),
    tone: z.enum(["neutral", "warning", "error", "success", "merged"]),
    forge: forgeReadSchema,
  }),
  z.strictObject({ ok: z.literal(false), message: z.string() }),
]);

const checkoutSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    branch: z.string().nullable(),
    checkout: z.enum(["branch", "detached", "unborn", "unknown"]),
    head: z.string().nullable(),
    defaultBranch: z.string(),
    base: z.string(),
    onBase: z.boolean(),
    ahead: z.number().nullable(),
    behind: z.number().nullable(),
    uncommitted: z.strictObject({
      files: z.number(),
      additions: z.number(),
      deletions: z.number(),
      complete: z.boolean(),
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(["missing", "gone", "not-git", "unavailable"]),
    message: z.string(),
    path: z.string().nullable(),
  }),
]);

const environmentDetailSchema = z.strictObject({
  ok: z.literal(true),
  id: z.string(),
  checkout: checkoutSchema,
  pull: environmentPullSchema.nullable(),
  threadIds: z.array(z.string()),
  fetchedAt: z.number(),
});

export const environmentDetailResultSchema = schemaFor<EnvironmentDetailResult>()(
  z.discriminatedUnion("ok", [
    environmentDetailSchema,
    z.strictObject({
      ok: z.literal(false),
      reason: z.enum(["not-found", "invalid", "unavailable"]),
      message: z.string(),
    }),
  ]),
);

export const environmentsResultSchema = schemaFor<EnvironmentsResult>()(
  z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      environments: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string().nullable(),
          kind: keysOf<EnvironmentKind>(KIND_LABEL),
          provider: z.string().nullable(),
          path: z.string().nullable(),
          branch: z.string().nullable(),
          defaultBranch: z.string().nullable(),
          base: z.string().nullable(),
          git: z.boolean(),
          life: z.enum(["ready", "creating", "error", "retiring", "destroyed", "host-gone"]),
          current: z.boolean(),
          threads: z.array(
            z.strictObject({
              id: z.string(),
              title: z.string(),
              status: threadStatusSchema,
              needsInput: z.boolean(),
              archived: z.boolean(),
              subthread: z.boolean(),
              activeAt: z.number(),
            }),
          ),
          threadCounts: z.strictObject({
            total: z.number(),
            live: z.number(),
            running: z.number(),
            needsInput: z.number(),
          }),
          activeAt: z.number().nullable(),
          updatedAt: z.number(),
          detail: environmentDetailSchema.nullable(),
        }),
      ),
      threadsTruncated: z.boolean(),
      fetchedAt: z.number(),
    }),
    failureSchema,
  ]),
);

// ── Plugins ─────────────────────────────────────────────────────────────────

export const pluginsResultSchema = schemaFor<PluginsResult>()(
  z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      plugins: z.array(
        z.discriminatedUnion("found", [
          z.strictObject({
            found: z.literal(true),
            id: z.string(),
            name: z.string(),
            version: z.string().nullable(),
            icon: z.string().nullable(),
            source: z.string(),
            sourceNotice: z.string().nullable(),
            status: keysOf<PluginStatus>(PLUGIN_STATUS_LABEL),
            statusDetail: z.string().nullable(),
          }),
          z.strictObject({ found: z.literal(false), id: z.string() }),
        ]),
      ),
      fetchedAt: z.number(),
    }),
    failureSchema,
  ]),
);
