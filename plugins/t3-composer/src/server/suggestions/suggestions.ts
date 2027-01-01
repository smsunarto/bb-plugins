import { Context, Deferred, Effect, Latch, Layer, Predicate, Schema } from "effect";
import { PROMPT_SUGGESTIONS_TAG, promptSuggestionTag } from "../../contract/prompt-suggestion";
import { Bb } from "../bb";
import {
  isEligiblePromptSuggestionThread,
  SuggestionBoard,
  type SuggestionRun,
  type ThreadSuggestions,
} from "./board";
import {
  createClaudeCliGenerator,
  type PromptSuggestionGenerator,
  SuggestionFailed,
} from "./generator";
import { buildPromptSuggestionTranscript, fetchPromptSuggestionTurn } from "./transcript";

const MAX_CACHED_SUGGESTIONS = 200;
const DEFAULT_REQUEST_FRESHNESS_MS = 10_000;
const SDK_FETCH_TIMEOUT_MS = 5_000;

/** What tests replace. */
export interface PromptSuggestionsOptions {
  readonly generator?: PromptSuggestionGenerator;
  readonly maxCacheSize?: number;
  readonly requestFreshnessMs?: number;
  readonly now?: () => number;
}

/** bb did not answer a read, so the thread has no suggestion until a composer asks again. */
class ThreadUnread extends Schema.TaggedError<ThreadUnread>()("ThreadUnread", {
  message: Schema.String,
}) {}

const reason = (error: unknown) => (Predicate.isError(error) ? error.message : String(error));

/**
 * Suggests the next message in the threads people have open. At most one Claude process runs on the
 * whole server, and the next starts only once the last one has exited, stopped early or not.
 */
export class PromptSuggestions extends Context.Service<PromptSuggestions, ThreadSuggestions>()(
  "t3-composer/server/PromptSuggestions",
) {
  static readonly layer = (enabled: boolean, options: PromptSuggestionsOptions = {}) =>
    Layer.effect(
      PromptSuggestions,
      Effect.gen(function* () {
        const bb = yield* Bb;
        const generator = options.generator ?? createClaudeCliGenerator();
        const waiting = Latch.makeUnsafe();
        const board = new SuggestionBoard({
          enabled,
          maxThreads: options.maxCacheSize ?? MAX_CACHED_SUGGESTIONS,
          freshnessMs: options.requestFreshnessMs ?? DEFAULT_REQUEST_FRESHNESS_MS,
          now: options.now ?? (() => Date.now()),
          invalidate: (threadId) =>
            bb.rpc.experimental_invalidate([
              threadId === null ? PROMPT_SUGGESTIONS_TAG : promptSuggestionTag(threadId),
            ]),
          wake: () => waiting.openUnsafe(),
        });

        /** A read from bb, which is given up when it takes too long. */
        const fromBb = <A, E>(what: string, read: Effect.Effect<A, E>) =>
          read.pipe(
            Effect.timeout(SDK_FETCH_TIMEOUT_MS),
            Effect.mapError(
              (error) => new ThreadUnread({ message: `failed to ${what}: ${reason(error)}` }),
            ),
          );
        const threads = bb.sdk.threads;
        const ask = <A>(call: (signal: AbortSignal) => Promise<A>) =>
          Effect.tryPromise({ try: (signal) => call(signal), catch: (error) => error });

        const warn = (threadId: string, message: string) =>
          Effect.logWarning(`prompt-suggestion: ${message} (thread=${threadId})`);

        const lastReply = (threadId: string) => {
          const known = board.reply(threadId);
          if (known !== null) return Effect.succeed(known);
          return fromBb(
            "read thread output",
            ask((signal) => threads.output({ threadId, signal })),
          ).pipe(
            Effect.map(({ output }) => board.rememberReply(threadId, output)),
            Effect.catch(({ message }) => Effect.as(warn(threadId, message), null)),
          );
        };

        const evaluate = Effect.fnUntraced(
          function* (run: SuggestionRun) {
            const { threadId } = run;
            const thread = yield* fromBb(
              "load thread",
              ask((signal) => threads.get({ threadId, signal })),
            );
            if (!isEligiblePromptSuggestionThread(thread)) return board.nothingToSuggest(run);
            const turn = yield* fromBb(
              "read thread events",
              fetchPromptSuggestionTurn(
                (args) => ask((signal) => threads.events.list({ ...args, signal })),
                threadId,
              ),
            );
            if (turn === null) return board.nothingToSuggest(run);
            if (board.alreadyAsked(run, turn.turnKey)) return;
            const transcript = buildPromptSuggestionTranscript(turn, yield* lastReply(threadId));
            if (transcript === null) return board.nothingToSuggest(run);

            board.asking(run, transcript);
            const text = yield* generator.generate(transcript).pipe(
              Effect.catchDefect((defect) =>
                Effect.fail(
                  new SuggestionFailed({ message: `generator threw: ${reason(defect)}` }),
                ),
              ),
              Effect.catch(({ message }) => Effect.as(warn(threadId, message), null)),
            );
            board.answered(run, transcript.turnKey, text);
          },
          (evaluation, { threadId }) =>
            evaluation.pipe(
              Effect.catchTag("ThreadUnread", ({ message }) => warn(threadId, message)),
            ),
        );

        yield* Effect.gen(function* () {
          while (true) {
            waiting.closeUnsafe();
            const run = board.next();
            if (run === null) yield* waiting.await;
            // Losing the race interrupts the evaluation, which waits for Claude to exit.
            else yield* Effect.raceFirst(evaluate(run), Deferred.await(run.stopped));
          }
        }).pipe(Effect.forkScoped);

        return PromptSuggestions.of(board);
      }),
    );
}
