/**
 * The app ↔ server contract. `changeForThread` is a keyed read the app holds
 * through bb's tagged query hooks; it serves stored state and never calls a
 * host. The server refreshes rows only while a surface watches them.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  checkoutWorkKeySchema,
  checkoutWorkSchema,
  changeThreadsTag,
  checkoutThreadsTag,
  checkoutWorkTag,
  parsePathChangeKey,
} from "../core/checkout-work.ts";
import { MAX_FIX_CHECKS, newThreadRequestSchema } from "../core/fix-checks.ts";
import { mergePolicySchema } from "../core/merge.ts";
import { BASE_HISTORY_MAX, baseHistorySchema, commitIdSchema } from "../core/history.ts";
import {
  checksValueSchema,
  facetSchema,
  forgeActionSchema,
  forgeResultSchema,
  patchesSchema,
  patchSourceSchema,
  problemSchema,
  revisionSchema,
  threadChangeSchema,
  vcsActionSchema,
  vcsResultSchema,
} from "../core/change.ts";
import { shipTargetSchema, shipModeSchema, threadStatusSchema } from "../core/status.ts";
import {
  baseBranchSchema,
  checkoutFilesSchema,
  checkoutPatchesSchema,
  checkoutPatchFilesSchema,
  checkoutStatusSchema,
  checkoutTargetSchema,
} from "../core/checkout-reads.ts";
import { landedSchema, landedTargetSchema, prRefSchema, prWatchViewSchema } from "../core/watch.ts";
import { guideViewSchema } from "../core/guide.ts";
import {
  changeDetailSchema,
  commitsResultSchema,
  filesResultSchema,
  pageSourcesSchema,
  reviewRevisionSchema,
  hostRowsSchema,
  sourceRowsSchema,
} from "../core/review.ts";
import { stackSummarySchema } from "../core/stack-summary.ts";
import {
  agentTargetSchema,
  batchInputSchema,
  batchViewSchema,
  changeReviewSchema,
  conversationResultSchema,
  draftInputSchema,
  draftSchema,
  traySchema,
} from "../core/items.ts";
import {
  accountTag,
  askTag,
  changeKeySchema,
  changeTag,
  checksTag,
  hostTag,
  MACHINE_ICONS_TAG,
  PAGE_SOURCES_TAG,
  guideTag,
  reviewTag,
  stackSummaryTag,
  threadTag,
  type ChangeKey,
  prWatchTag,
} from "../core/ids.ts";

export const MAX_THREAD_KEYS = 200;

const threadIdSchema = z.string().min(1).max(128);
const environmentIdSchema = z.string().min(1).max(128);

/** A read's value, or the problem that stopped it. */
const readOf = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value }).strict(),
    z.object({ ok: z.literal(false), problem: problemSchema }).strict(),
  ]);

const askResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), threadId: z.string() }).strict(),
  z.object({ ok: z.literal(false), message: z.string() }).strict(),
]);

export const sourceControlContract = defineRpcContract({
  changeForThread: {
    experimental_description:
      "Each thread's Change, keyed by thread id: its checkout's branch state from the checkout host and its GitHub pull request, each with when it was last read and any current problem.",
    input: z.object({ keys: z.array(threadIdSchema).min(1).max(MAX_THREAD_KEYS) }).strict(),
    output: z.record(z.string(), threadChangeSchema),
    keyTags: (key: string) => [threadTag(key)],
  },
  statusForThread: {
    experimental_description:
      "Each thread's Change as one list row, keyed by thread id: its pull request (number, title, url, state), a status line, attention chips and a tone, derived exactly as Source Control's own surfaces derive them. Small enough for a row per thread.",
    input: z.object({ keys: z.array(threadIdSchema).min(1).max(MAX_THREAD_KEYS) }).strict(),
    output: z.record(z.string(), threadStatusSchema),
    keyTags: (key: string) => [threadTag(key)],
  },
  refreshThread: {
    experimental_description:
      "Read the thread's checkout and pull request again now, and resolve once its row is current. `reprobe` (an explicit user retry) first forgets which GitHub accounts each site has; background refreshes leave it off. `at` is a card's `workAtCheckout` key, to read the checkout it names instead.",
    input: z
      .object({
        threadId: threadIdSchema,
        reprobe: z.boolean().optional(),
        at: checkoutWorkKeySchema.optional(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** File patches from the thread's checkout. A commit's never change; uncommitted ones refresh with the thread. */
  patches: {
    input: z.object({ threadId: threadIdSchema, source: patchSourceSchema }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value: patchesSchema }).strict(),
      z.object({ ok: z.literal(false), problem: problemSchema }).strict(),
    ]),
    tags: (input: { threadId: string; source: { kind: string } }) =>
      input.source.kind === "uncommitted" ? [threadTag(input.threadId)] : [],
  },
  checkoutStatus: {
    experimental_description:
      "An environment's checkout as plain git sees it now: what is checked out, the default branch, its uncommitted files and line counts, and its commits and ahead/behind against `base` (null: the default branch). For other plugins; read on each call, never stored.",
    input: z
      .object({ environmentId: environmentIdSchema, base: baseBranchSchema.nullable() })
      .strict(),
    output: readOf(checkoutStatusSchema),
  },
  checkoutFiles: {
    experimental_description:
      "An environment's changed files for `target` (uncommitted work, the branch since `base` including uncommitted work, or one commit), with line counts and the first files' patches. For other plugins.",
    input: z.object({ environmentId: environmentIdSchema, target: checkoutTargetSchema }).strict(),
    output: readOf(checkoutFilesSchema),
  },
  checkoutPatches: {
    experimental_description:
      "Patches of up to 25 of `target`'s changed files in an environment's checkout, each named with its old path when renamed. For other plugins.",
    input: z
      .object({
        environmentId: environmentIdSchema,
        target: checkoutTargetSchema,
        files: checkoutPatchFilesSchema,
      })
      .strict(),
    output: readOf(checkoutPatchesSchema),
  },
  /** The target's commits under the common base `from`, newest first. Immutable per base, so never tagged. */
  baseHistory: {
    input: z
      .object({
        threadId: threadIdSchema,
        from: commitIdSchema,
        limit: z.number().int().min(1).max(BASE_HISTORY_MAX),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value: baseHistorySchema }).strict(),
      z.object({ ok: z.literal(false), problem: problemSchema }).strict(),
    ]),
  },
  vcsAction: {
    experimental_description:
      "Push, pull or land on the thread's checkout, only if it is still at `expected`. Returns `conflict` and changes nothing otherwise. Never retried.",
    input: z
      .object({ threadId: threadIdSchema, action: vcsActionSchema, expected: revisionSchema })
      .strict(),
    output: vcsResultSchema,
  },
  checksForChange: {
    experimental_description:
      "Each Change's checks on its pull request's head, keyed by ChangeKey: every check run and commit status with its outcome and link.",
    input: z.object({ keys: z.array(changeKeySchema).min(1).max(MAX_THREAD_KEYS) }).strict(),
    output: z.record(z.string(), facetSchema(checksValueSchema)),
    keyTags: (key: string) => [checksTag(key as ChangeKey)],
  },
  forgeAction: {
    experimental_description:
      "Mark the thread's pull request draft or ready for review, close it, or merge it, only while it is still #`expected.number` at `expected.head` (and, for a merge, still targets `action.base` and the thread is still on the Change `expected.key`). Returns `conflict` and changes nothing otherwise; already so returns `upToDate`. A merge is never retried: a failed answer may mean it is unknown, so read the pull request again.",
    input: z
      .object({
        threadId: threadIdSchema,
        action: forgeActionSchema,
        expected: z
          .object({
            number: z.number().int().positive(),
            head: z.string().min(1),
            /** The Change the reader confirmed; a merge requires it to still be the thread's. */
            key: changeKeySchema.optional(),
          })
          .strict(),
      })
      .strict(),
    output: forgeResultSchema,
  },
  reviewPageOpen: {
    experimental_description:
      "Says nothing. While watched, a Review page is open, so its sources are read more often than in the background.",
    input: z.object({}).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  pageSources: {
    experimental_description:
      "What the review page lists from: the hosts the placement table has checkouts on, and the GitHub accounts the bb server can read with.",
    input: z.object({}).strict(),
    output: pageSourcesSchema,
    tags: () => [PAGE_SOURCES_TAG],
  },
  inbox: {
    experimental_description:
      "Each account's open pull requests on GitHub, keyed by login: the ones it opened and the ones it is asked to review, as list rows. Kept fresh in the background.",
    input: z.object({ keys: z.array(z.string().min(1).max(100)).min(1).max(20) }).strict(),
    output: z.record(z.string(), sourceRowsSchema),
    keyTags: (key: string) => [accountTag(key)],
  },
  /**
   * The hosts the placement table has checkouts on, from the table alone: no
   * host is asked. Each checkout's GitHub repository (`owner/name`) is from
   * its last read; null before one (`unread`), or off GitHub. `icon` is bb's icon for
   * the machine (its kind and operating system) for `experimental_Icon`,
   * absent until bb has said; it is read apart from the rows, so the rows
   * never wait for it, and an older server sends none.
   */
  checkoutHosts: {
    input: z.object({}).strict(),
    output: z
      .object({
        hosts: z.array(
          z
            .object({
              hostId: z.string(),
              name: z.string(),
              icon: z.string().optional(),
              checkouts: z.array(
                z
                  .object({
                    path: z.string(),
                    repo: z.string().nullable(),
                    unread: z.literal(true).optional(),
                  })
                  .strict(),
              ),
            })
            .strict(),
        ),
      })
      .strict(),
    tags: () => [PAGE_SOURCES_TAG, MACHINE_ICONS_TAG],
  },
  retryHost: {
    experimental_description:
      "Read every checkout on the host whose last read hit a problem again now, slow ones included, and resolve once the reads end. The list's Retry.",
    input: z.object({ hostId: z.string().min(1).max(128) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  retrySignIns: {
    experimental_description:
      "Ask again now who is signed in to GitHub wherever that read last failed, and resolve once each place answered. The list's Retry.",
    input: z.object({}).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  retryAccount: {
    experimental_description:
      "Read the account's pull requests from GitHub again now, whatever its back-off, and resolve once the read ends. Under a rate limit GitHub is not asked. The list's Retry.",
    input: z.object({ login: z.string().min(1).max(128) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  hostChanges: {
    experimental_description:
      "Each host's Changes, keyed by host id: the branches of every checkout the placement table has on it, as list rows from their last read. Kept fresh in the background.",
    input: z.object({ keys: z.array(z.string().min(1).max(128)).min(1).max(50) }).strict(),
    output: z.record(z.string(), hostRowsSchema),
    keyTags: (key: string) => [hostTag(key)],
  },
  changeDetail: {
    experimental_description:
      "Each Change's review header and rail, keyed by ChangeKey: its pull request, size, the revision its files are read at, and its stack.",
    input: z
      .object({
        keys: z.array(changeKeySchema).min(1).max(20),
        // A PR link checks its number against GitHub before opening the branch Review.
        prNumber: z.number().int().positive().optional(),
        threadId: threadIdSchema.optional(),
      })
      .strict()
      .refine(({ keys, prNumber }) => prNumber === undefined || keys.length === 1),
    output: z.record(z.string(), changeDetailSchema),
    keyTags: (key: string) => [changeTag(key as ChangeKey), checksTag(key as ChangeKey)],
  },
  /** Stack-wide per-branch category counts, viewed progress, findings, drafts, and guide status. */
  stackSummary: {
    input: z.object({ key: changeKeySchema }).strict(),
    output: stackSummarySchema.nullable(),
    tags: (input: { key: string }) => [
      changeTag(input.key as ChangeKey),
      stackSummaryTag(input.key as ChangeKey),
    ],
  },
  /**
   * Read the Change's checkout and pull request now, for a review's Try again:
   * its listed checkout, or the checkout a path Change names. Readers of
   * `changeDetail` are told when what they show moved.
   */
  refreshChange: {
    input: z.object({ key: changeKeySchema }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** A Change's files at one revision. Immutable per revision, so never tagged. */
  changeFiles: {
    input: z.object({ key: changeKeySchema, revision: reviewRevisionSchema }).strict(),
    output: filesResultSchema,
  },
  /** File patches of a Change at one revision, for the files near the viewport. Immutable. */
  changePatches: {
    input: z
      .object({
        key: changeKeySchema,
        revision: reviewRevisionSchema,
        paths: z.array(z.string()).min(1).max(40),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value: patchesSchema }).strict(),
      z.object({ ok: z.literal(false), problem: problemSchema }).strict(),
    ]),
  },
  /** A Change's commits at one revision, newest first. Immutable. */
  changeCommits: {
    input: z.object({ key: changeKeySchema, revision: reviewRevisionSchema }).strict(),
    output: commitsResultSchema,
  },
  changeForgeAction: {
    experimental_description:
      "Mark a Change's pull request draft or ready for review, close it, or merge it, only while it is still #`expected.number` at `expected.head` (and, for a merge, still targets `action.base`). Returns `conflict` and changes nothing otherwise. A merge is never retried.",
    input: z
      .object({
        key: changeKeySchema,
        action: forgeActionSchema,
        expected: z
          .object({ number: z.number().int().positive(), head: z.string().min(1) })
          .strict(),
      })
      .strict(),
    output: forgeResultSchema,
  },
  mergePolicy: {
    experimental_description:
      "What merging a Change's pull request #`number` needs, read fresh from GitHub as the account that would merge it: its state, head, base, GitHub's merge state, whether that account may merge, and the merge methods the repository allows.",
    input: z.object({ key: changeKeySchema, number: z.number().int().positive() }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), policy: mergePolicySchema }).strict(),
      z.object({ ok: z.literal(false), problem: problemSchema }).strict(),
    ]),
  },
  reviewForChange: {
    experimental_description:
      "Each Change's review, keyed by ChangeKey: its GitHub review comments and reader comments as items with one id each, the reader's unsent line comments, and which items are checked.",
    input: z.object({ keys: z.array(changeKeySchema).min(1).max(20) }).strict(),
    output: z.record(z.string(), changeReviewSchema),
    keyTags: (key: string) => [reviewTag(key as ChangeKey)],
  },
  /** Saves a line comment. Idempotent on the draft's client-minted id: a second save edits it. */
  saveDraft: {
    input: z.object({ key: changeKeySchema, draft: draftInputSchema }).strict(),
    output: z.object({ ok: z.literal(true), draft: draftSchema }).strict(),
  },
  /** Deletes a draft; deleting one already gone is fine. */
  deleteDraft: {
    input: z.object({ key: changeKeySchema, id: z.string().min(1).max(128) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** Checks or unchecks items. Convergent. */
  setSelected: {
    input: z
      .object({
        key: changeKeySchema,
        ids: z.array(z.string().min(1).max(512)).min(1).max(500),
        selected: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** Dismisses a stored review item: it leaves the items, their count and the selection. Convergent. */
  dismissItem: {
    input: z.object({ key: changeKeySchema, id: z.string().min(1).max(512) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** The send tray's destination and target, kept per Change. */
  setTray: {
    input: z.object({ key: changeKeySchema, tray: traySchema }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** Threads an agent batch can go to: those on the Change's branch first. Read on demand. */
  agentTargets: {
    input: z
      .object({
        key: changeKeySchema,
        // The thread whose side panel shows the review: a branch named by its path has no thread of
        // its own, so this one answers.
        opener: threadIdSchema.optional(),
      })
      .strict(),
    output: z.object({ targets: z.array(agentTargetSchema).max(50) }).strict(),
    // Targets move as threads arrive at the branch's checkout, or a path Change's, or leave it.
    tags: (input: { key: string }) => {
      const key = input.key as ChangeKey;
      const path = parsePathChangeKey(key);
      return [
        changeTag(key),
        changeThreadsTag(key),
        ...(path ? [checkoutThreadsTag(path.hostId, path.path)] : []),
      ];
    },
  },
  /**
   * Sends checked items and drafts to an agent thread or as one GitHub
   * review. Keyed on the client's batch id: sending an id again returns the
   * stored outcome and sends nothing more; a queued or failed one is retried.
   */
  sendBatch: {
    experimental_description:
      "Send a Change's checked review items and unsent line comments to an agent thread, or post them as one GitHub review pinned to the reviewed head. The batch id is the client's: repeating it never sends twice.",
    input: z.object({ key: changeKeySchema, batch: batchInputSchema }).strict(),
    output: batchViewSchema,
  },
  /** Stops the agent thread a sent batch went to. */
  stopAgent: {
    input: z.object({ key: changeKeySchema, batchId: z.string().min(1).max(128) }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
  },
  /**
   * Each Change's guide and viewed marks, keyed by ChangeKey. Stored state
   * only: reading it never starts a guide run.
   */
  guideForChange: {
    experimental_description:
      "Each Change's reading guide, keyed by ChangeKey: the agent-written groups and notes with the head they were written for, the guide run's state, and the files marked viewed at their blobs. Reading never starts a run.",
    input: z.object({ keys: z.array(changeKeySchema).min(1).max(20) }).strict(),
    output: z.record(z.string(), guideViewSchema),
    keyTags: (key: string) => [guideTag(key as ChangeKey)],
  },
  /**
   * The review page opened the Change: starts its one guide run if it has
   * none yet. Every other surface reads `guideForChange` only.
   */
  openGuide: {
    input: z.object({ key: changeKeySchema }).strict(),
    output: guideViewSchema,
  },
  /**
   * Each Change's Ask thread, keyed by ChangeKey: null until the first
   * question forks one. Stored state only.
   */
  askForChange: {
    experimental_description:
      "Each Change's Ask thread id, keyed by ChangeKey: the hidden thread the review page's Ask agent panel talks to, or null before the first question.",
    input: z.object({ keys: z.array(changeKeySchema).min(1).max(20) }).strict(),
    output: z.record(z.string(), z.object({ threadId: z.string().nullable() }).strict()),
    keyTags: (key: string) => [askTag(key as ChangeKey)],
  },
  /**
   * A question about the Change. The first one forks the Change's owning
   * thread (hidden) and stores it as the Change's Ask thread; later ones are
   * sent to that thread. Concurrent first questions fork once.
   */
  ask: {
    input: z
      .object({
        key: changeKeySchema,
        text: z.string().trim().min(1).max(20_000),
        path: z.string().min(1).max(4096).optional(),
        line: z.number().int().positive().optional(),
        /** The line is numbered before the change (a removed line). */
        old: z.boolean().optional(),
      })
      .strict(),
    output: askResultSchema,
  },
  /** "Open as full thread": unhides the Change's Ask thread. */
  openAskAsThread: {
    input: z.object({ key: changeKeySchema }).strict(),
    output: askResultSchema,
  },
  /**
   * An old `::code-review` card's target as a Change, keyed by
   * `pr:<owner>/<repo>#<n>` or `branch:<legacy branch id>`.
   */
  legacyChange: {
    input: z
      .object({
        keys: z.array(z.string().min(1).max(300)).min(1).max(25),
        /** With a thread, read GitHub only on the server and that thread’s host. */
        threadId: threadIdSchema.optional(),
      })
      .strict(),
    output: z.record(
      z.string(),
      z
        .object({
          key: changeKeySchema.nullable(),
          /** Why there is no Change, when `key` is null. */
          problem: z.string().nullable(),
        })
        .strict(),
    ),
    keyTags: (key: string) => [`legacy:${key}`],
  },
  /** What a landed card lists, as GitHub reports it now. */
  landedCard: {
    /** A card an agent wrote by hand names no account: it is read as `threadId`'s host can. */
    input: landedTargetSchema
      .extend({
        account: landedTargetSchema.shape.account.nullable(),
        threadId: threadIdSchema.optional(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), landed: landedSchema }).strict(),
      z.object({ ok: z.literal(false), message: z.string(), away: z.boolean() }).strict(),
    ]),
  },
  /**
   * Create PR on a branch of the thread's checkout, at the head the reader
   * saw: a visible child thread writes the description and opens it with
   * the checkout's driver. Returns the child already running for the branch
   * when there is one.
   */
  createPullRequest: {
    experimental_description:
      "Create PR for `branch` of the thread's checkout, only while the branch is still at `head`: starts a visible child thread that reads the branch, writes the title and description, and opens the pull request with Git and gh. Returns the child already running for that branch instead of starting another.",
    input: z
      .object({
        threadId: threadIdSchema,
        branch: z.string().min(1),
        head: z.string().min(4),
      })
      .strict(),
    output: askResultSchema,
  },
  /** Ship all on a grouped card: asks the thread's agent to ship every Change on it. Merges nothing. */
  shipGroup: {
    experimental_description:
      "Ship all on a grouped Source Control card: sends the thread one message naming each Change on the card (its branch or pull request, and the head the card showed) for its agent to ship with the repository's workflow. Merges nothing and changes no review state.",
    input: z
      .object({
        threadId: threadIdSchema,
        changes: z
          .array(z.object({ key: changeKeySchema, revision: z.string().nullable() }).strict())
          .min(1)
          .max(25),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
  },
  /** Create PR or Ship to main on a thread's card or strip: asks the thread's agent to open a PR or land on main. Merges nothing itself. */
  shipThread: {
    experimental_description:
      'Create PR or Ship to main on a thread\'s Source Control card or strip: requires `expected` with the displayed hostId, path, branch and head. Rejects changed or ineligible work before sending the thread one message naming its checkout, its branch and pull request if it has them, and how many files are uncommitted. `mode: "create-pr"` asks the agent to push and open a pull request without merging or archiving; `mode: "ship-to-main"` (default) asks the agent to land the work on the default branch and leave the thread open, with a Merged card whose button settles it. Merges nothing and changes no review state.',
    input: z
      .object({
        threadId: threadIdSchema,
        /** The `workAtCheckout` key of the card, when it names another checkout or branch. */
        at: checkoutWorkKeySchema.optional(),
        /** Whether to open a pull request (`create-pr`) or land on the default branch (`ship-to-main`). */
        mode: shipModeSchema.optional(),
        expected: shipTargetSchema,
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
  },
  /**
   * Work an agent's card names by path or branch, keyed by `checkoutWorkKey`:
   * that branch as a thread's row is shaped, read on the thread's own host.
   */
  workAtCheckout: {
    input: z.object({ keys: z.array(checkoutWorkKeySchema).min(1).max(20) }).strict(),
    output: z.record(z.string(), checkoutWorkSchema),
    keyTags: (key: string) => [checkoutWorkTag(key)],
  },
  /** The Create PR children still around for the thread's checkout, and whether each still runs. */
  publishRequests: {
    input: z.object({ threadId: threadIdSchema }).strict(),
    output: z
      .object({
        requests: z.array(
          z.object({ branch: z.string(), threadId: z.string(), running: z.boolean() }).strict(),
        ),
      })
      .strict(),
  },
  /** The pull requests the thread's agent watches, for the composer banner. */
  /** Keyed by thread id, so a thread switched back to reads nothing until its watches change. */
  prWatches: {
    input: z.object({ keys: z.array(threadIdSchema).min(1).max(20) }).strict(),
    output: z.record(
      z.string(),
      z.object({ watches: z.array(prWatchViewSchema).max(20) }).strict(),
    ),
    keyTags: (key: string) => [prWatchTag(key)],
  },
  /** Unwatch: stops the thread's watch of `ref`. The agent is not told. */
  stopPrWatch: {
    experimental_description:
      "Stop the thread's watch of pull request `ref`, as the banner's Unwatch does. The thread's agent is not told. Returns whether there was a watch.",
    input: z.object({ threadId: threadIdSchema, ref: prRefSchema }).strict(),
    output: z.object({ stopped: z.boolean() }).strict(),
  },
  /** "Ask agent to fix" on a checkout a tool is missing from: a thread on that host to install it. */
  askToFix: {
    input: z.object({ threadId: threadIdSchema }).strict(),
    output: askResultSchema,
  },
  /** Writes the guide again for the Change's current head: "Regenerate guide" and "Try again". */
  rewriteGuide: {
    experimental_description:
      "Start a new guide run for the Change's current head, replacing the stored guide when it lands. Returns the run already writing when there is one.",
    input: z.object({ key: changeKeySchema }).strict(),
    output: guideViewSchema,
  },
  /** Marks one file viewed or not at its blob. Convergent. */
  setViewed: {
    input: z
      .object({
        key: changeKeySchema,
        path: z.string().min(1).max(4096),
        blob: z.string().min(1).max(64),
        viewed: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** Marks a group of files viewed or not at their blobs in one transaction. Convergent. */
  setViewedBatch: {
    input: z
      .object({
        key: changeKeySchema,
        marks: z
          .array(
            z
              .object({
                path: z.string().min(1).max(4096),
                blob: z.string().min(1).max(64),
              })
              .strict(),
          )
          .min(1)
          .max(3000),
        viewed: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** The pull request's conversation, read on demand while the tab shows it. */
  changeConversation: {
    input: z.object({ key: changeKeySchema }).strict(),
    output: conversationResultSchema,
    tags: (input: { key: string }) => [changeTag(input.key as ChangeKey)],
  },
  fixChecksPrompt: {
    experimental_description:
      "The prompt a new thread opens with to fix the Change's failing checks `checks` (ids `workflow:name`) on pull request head `head`: each check with the end of its Actions log (up to three logs), and the bb project and new worktree to start it in. Fails without reading when the checks bb has are not on `head`.",
    input: z
      .object({
        key: changeKeySchema,
        head: z.string().min(1),
        checks: z.array(z.string().min(1)).min(1).max(MAX_FIX_CHECKS),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z
        .object({
          ok: z.literal(true),
          prompt: z.string(),
          projectId: z.string().nullable(),
          environment: z
            .object({
              type: z.literal("host"),
              hostId: z.string().optional(),
              workspace: z
                .object({
                  type: z.literal("managed-worktree"),
                  baseBranch: z.object({ kind: z.literal("default") }).strict(),
                })
                .strict(),
            })
            .strict()
            .nullable(),
        })
        .strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
  },
  /** Starts the thread the reader composed to fix failing checks. Never retried: a retry could start a second thread. */
  startFix: {
    input: z
      .object({ key: changeKeySchema, head: z.string().min(1), request: newThreadRequestSchema })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), threadId: z.string() }).strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
  },
  /**
   * Where to open another checkout of the repository, read when the reader
   * asks: a visible thread in that checkout's ready bb environment, or why
   * there is none. Starts nothing and claims nothing.
   */
  checkoutChat: {
    input: z.object({ hostId: z.string().min(1), path: z.string().min(1) }).strict(),
    output: z.discriminatedUnion("state", [
      z
        .object({
          state: z.literal("ready"),
          projectId: z.string(),
          environmentId: z.string(),
          hostId: z.string(),
          threadId: z.string(),
        })
        .strict(),
      z.object({ state: z.literal("unavailable"), reason: z.string() }).strict(),
    ]),
  },
});
