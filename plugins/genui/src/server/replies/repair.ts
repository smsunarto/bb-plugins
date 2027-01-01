// Asks the agent once to fix a reply whose UI blocks show an error. Only in
// threads whose replies a person reads (`watch`), and never about an answer to
// a repair.
//
// `repair:<thread>` holds `{asked}` while the agent answers a repair, so the
// next reply, whatever it holds, is that answer and is never repaired; then
// `{answered}`, so the same idle delivered again does nothing.
import { createHash } from "node:crypto";
import { instructionFiles } from "@bb-plugins/instructions";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { compile, formatDiagnostics } from "../../core/language";
import { mayHaveBlocks, replyBlocks, UI_ID } from "../../core/reply/reply";
import { attempt, Bb, type CallFailed } from "../bb";
import { Settings } from "../settings";
import { StoredUis } from "./stored-uis";

const instructions = instructionFiles(import.meta.url);

/** Most threads remembered, the oldest forgotten first. */
const MAX_THREADS = 10_000;

/** A repair asked about reply `asked`, or answered by reply `answered`. */
const repairState = z.union([
  z.object({ asked: z.string(), answered: z.undefined().optional() }),
  z.object({ answered: z.string(), asked: z.undefined().optional() }),
]);
type RepairState = z.infer<typeof repairState>;

/** A reply's identity for repair bookkeeping: equal texts are the same reply. */
function replyKey(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The reply's blocks that show an error or drop part of themselves, numbered
 * from 1 in reply order (apps left out), each with why: a ```ui block's compile
 * errors, or a `::ui` line the thread has no UI for. Warnings and unclosed
 * fences don't count.
 */
export const brokenBlocks = Effect.fnUntraced(function* <E>(
  text: string,
  hasUi: (id: string) => Effect.Effect<boolean, E>,
) {
  // An unclosed fence is a cut-off reply, not a broken block.
  const blocks = replyBlocks(text).filter(
    (block) => block.kind === "directive" || (block.language === "ui" && block.closed),
  );
  const errors = yield* Effect.forEach(
    blocks,
    (block): Effect.Effect<string, E> => {
      if (block.kind === "fence") {
        const { diagnostics } = compile(block.source);
        return Effect.succeed(
          formatDiagnostics(diagnostics.filter(({ severity }) => severity === "error")),
        );
      }
      // The id goes into a prompt, and a reply can quote anyone: only one of render_ui's form is repeated.
      if (!UI_ID.test(block.id))
        return Effect.succeed("This ::ui line has no id, or one render_ui never returns.");
      // What render_ui stored has passed its checks.
      return Effect.map(hasUi(block.id), (known) =>
        known ? "" : `This thread has no UI with the id "${block.id}".`,
      );
    },
    { concurrency: "unbounded" },
  );
  return errors.flatMap((error, index) =>
    error === "" ? [] : [{ block: index + 1, errors: error }],
  );
});

/** A set that forgets its oldest member past `MAX_THREADS`. */
class RecentThreads {
  private readonly threads = new Set<string>();
  has = (id: string) => this.threads.has(id);
  delete = (id: string) => this.threads.delete(id);
  add(id: string): void {
    this.threads.delete(id);
    this.threads.add(id);
    if (this.threads.size > MAX_THREADS) this.threads.delete(this.threads.values().next().value!);
  }
}

export class UiRepair extends Context.Service<
  UiRepair,
  {
    /** Whether the thread's broken UI is repaired from now on. */
    readonly watch: (threadId: string, on: boolean) => void;
    /** A turn ended with `reply` as its last text. */
    readonly replied: (threadId: string, reply: string | null) => Effect.Effect<void, CallFailed>;
  }
>()("genui/server/UiRepair") {
  static readonly layer = Layer.effect(
    UiRepair,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const settings = yield* Settings;
      const uis = yield* StoredUis;
      const watched = new RecentThreads();
      /** Threads whose stored state, read by this process (it alone writes it), has no repair pending. */
      const settledThreads = new RecentThreads();

      const keyOf = (threadId: string) => `repair:${threadId}`;
      const readState = (threadId: string) =>
        attempt(() => bb.storage.kv.get(keyOf(threadId))).pipe(
          Effect.map((stored) => repairState.safeParse(stored).data ?? null),
        );
      const writeState = (threadId: string, state: RepairState | null) =>
        attempt<unknown>(() =>
          state === null
            ? bb.storage.kv.delete(keyOf(threadId))
            : bb.storage.kv.set(keyOf(threadId), state),
        ).pipe(Effect.map(() => note(threadId, state)));
      const note = (threadId: string, state: RepairState | null) => {
        if (state?.asked === undefined) settledThreads.add(threadId);
        else settledThreads.delete(threadId);
      };

      /** Whether the thread's last turn ran to its end: a stopped or failed one is the user's call, not a broken reply. */
      const turnCompleted = (threadId: string) =>
        attempt((signal) =>
          bb.sdk.threads.events.list({
            threadId,
            order: "desc",
            limit: "1",
            types: ["turn/completed"],
            signal,
          }),
        ).pipe(
          Effect.map(
            ([latest]) => latest?.type === "turn/completed" && latest.data.status === "completed",
          ),
        );

      const ask = Effect.fnUntraced(function* (threadId: string, reply: string, text: string) {
        const broken = yield* brokenBlocks(text, (id) => uis.has(threadId, id));
        if (broken.length === 0 || !(yield* turnCompleted(threadId))) return;
        const blocks = broken.map(({ block, errors }) => `Block ${block}:\n${errors}`).join("\n");
        yield* writeState(threadId, { asked: reply });
        yield* attempt(
          () =>
            bb.sdk.threads.send({
              threadId,
              mode: "start",
              input: [
                {
                  type: "text",
                  text: instructions.read("ui-repair", { blocks }),
                  mentions: [],
                  visibility: "agent-only",
                },
              ],
            }),
          // Not asked, so the next reply is not an answer to a repair.
        ).pipe(Effect.tapError(() => writeState(threadId, null)));
      });

      return UiRepair.of({
        watch: (threadId, on) => (on ? watched.add(threadId) : void watched.delete(threadId)),
        replied: Effect.fnUntraced(function* (threadId, text) {
          if (!watched.has(threadId)) return;
          const hasBlocks = text !== null && mayHaveBlocks(text);
          // Most turns end here, before hashing or touching storage.
          if (settledThreads.has(threadId) && !hasBlocks) return;
          const reply = text === null ? null : replyKey(text);
          const state = yield* readState(threadId);
          note(threadId, state);
          if (reply !== null && (state?.asked === reply || state?.answered === reply)) return;
          if (state?.asked !== undefined)
            return yield* writeState(threadId, reply === null ? null : { answered: reply });
          if (text === null || reply === null || !hasBlocks || !(yield* settings.uiRepair)) return;
          yield* ask(threadId, reply, text).pipe(
            Effect.catch(({ message }) =>
              Effect.logWarning(`could not ask ${threadId} to repair its UI: ${message}`),
            ),
          );
        }),
      });
    }),
  );
}
