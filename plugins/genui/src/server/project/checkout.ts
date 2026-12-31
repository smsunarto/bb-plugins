// A thread environment's checkout and pull request, both read through Source
// Control: the checkout through its plain-git reads (`checkoutStatus`,
// `checkoutFiles`, `checkoutPatches`), so bb's bundled Git plugin can stay
// disabled, and the pull request through `statusForThread`, as Source
// Control last read it for the threads on that checkout. The schemas copy
// only the fields this plugin reads; zod drops the rest.
import type { JsonValue } from "@get-bb/plugin-sdk";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import {
  MAX_STATUS_KEYS,
  parseThreadStatuses,
  type ThreadStatus,
} from "../../core/components/project/sourceControl";
import { attempt, Bb, type CallFailed } from "../bb";

const problemSchema = z.object({
  kind: z.string(),
  host: z.string().optional(),
  detail: z.string().optional(),
});

/** Why Source Control couldn't read the checkout. */
export type CheckoutProblem = z.infer<typeof problemSchema>;

function answered<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), problem: problemSchema }),
  ]);
}

const headSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("branch"), name: z.string(), sha: z.string() }),
  z.object({ kind: z.literal("detached"), sha: z.string() }),
  z.object({ kind: z.literal("unborn"), name: z.string().nullable() }),
]);

/** What is checked out. */
export type CheckoutHead = z.infer<typeof headSchema>;

const statusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("missing") }),
  z.object({ state: z.literal("not-git") }),
  z.object({
    state: z.literal("read"),
    head: headSchema,
    defaultBranch: z.string().nullable(),
    base: z.string().nullable(),
    uncommitted: z.object({ files: z.number(), additions: z.number(), deletions: z.number() }),
    mergeBase: z
      .object({
        ahead: z.number(),
        behind: z.number(),
        // Newest first.
        commits: z.array(
          z.object({
            sha: z.string(),
            subject: z.string(),
            author: z.string(),
            authoredAt: z.number(),
          }),
        ),
      })
      .nullable(),
  }),
]);

/** A checkout Source Control could read. */
export type CheckoutRead = Extract<z.infer<typeof statusSchema>, { state: "read" }>;

/** What a diff compares, as Source Control names it. */
export type CheckoutTarget =
  | { readonly kind: "uncommitted" }
  | { readonly kind: "branch"; readonly base: string }
  | { readonly kind: "commit"; readonly sha: string };

const patchSchema = z.object({ path: z.string(), patch: z.string(), truncated: z.boolean() });

const fileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  kind: z.enum(["added", "modified", "deleted", "renamed", "copied"]),
  additions: z.number(),
  deletions: z.number(),
  binary: z.boolean(),
  untracked: z.boolean(),
});

/** One changed file, as `checkoutFiles` lists it. */
export type CheckoutFile = z.infer<typeof fileSchema>;

const filesSchema = z.object({
  files: z.array(fileSchema),
  truncated: z.boolean(),
  patches: z.array(patchSchema),
});
const patchesSchema = z.object({ patches: z.array(patchSchema) });

/** What Source Control answers: what was asked for, or why it couldn't read the checkout. */
export type CheckoutAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problem: CheckoutProblem };

/** Most files one `patches` call takes. */
export const PATCH_BATCH = 25;

/** Source Control's reads. Each fails only when the plugin can't be called at all. */
export class SourceControl extends Context.Service<
  SourceControl,
  {
    /** The checkout measured against `base`; null measures against its default branch. */
    readonly status: (
      environmentId: string,
      base: string | null,
    ) => Effect.Effect<CheckoutAnswer<z.infer<typeof statusSchema>>, CallFailed>;
    readonly files: (
      environmentId: string,
      target: CheckoutTarget,
    ) => Effect.Effect<CheckoutAnswer<z.infer<typeof filesSchema>>, CallFailed>;
    readonly patches: (
      environmentId: string,
      target: CheckoutTarget,
      files: readonly Pick<CheckoutFile, "path" | "previousPath">[],
    ) => Effect.Effect<CheckoutAnswer<z.infer<typeof patchesSchema>>, CallFailed>;
    /**
     * Each thread's row as `statusForThread` gives it, keyed by thread id: its
     * pull request, status line and tone, from Source Control's store, so
     * asking never reads a host or GitHub. Rows that don't parse are left out.
     */
    readonly threadStatuses: (
      threadIds: readonly string[],
    ) => Effect.Effect<Readonly<Record<string, ThreadStatus>>, CallFailed>;
  }
>()("genui/server/SourceControl") {
  static readonly layer = Layer.effect(
    SourceControl,
    Effect.map(Bb, (bb) => {
      const call = <T>(method: string, input: JsonValue, outputSchema: z.ZodType<T>) =>
        attempt((signal) =>
          bb.sdk.plugins.callRpc({
            pluginId: "source-control",
            method,
            input,
            outputSchema,
            signal,
          }),
        );
      return SourceControl.of({
        status: (environmentId, base) =>
          call("checkoutStatus", { environmentId, base }, answered(statusSchema)),
        files: (environmentId, target) =>
          call("checkoutFiles", { environmentId, target }, answered(filesSchema)),
        patches: (environmentId, target, files) =>
          call(
            "checkoutPatches",
            {
              environmentId,
              target,
              files: files.map(({ path, previousPath }) => ({ path, previousPath })),
            },
            answered(patchesSchema),
          ),
        threadStatuses: (threadIds) =>
          threadIds.length === 0
            ? Effect.succeed({})
            : Effect.map(
                call(
                  "statusForThread",
                  { keys: [...new Set(threadIds)].slice(0, MAX_STATUS_KEYS) },
                  z.record(z.string(), z.unknown()),
                ),
                parseThreadStatuses,
              ),
      });
    }),
  );
}
