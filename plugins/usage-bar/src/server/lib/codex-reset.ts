import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Data, Effect, Semaphore } from "effect";
import { z } from "zod";
import {
  type ResetAnswer,
  type ResetReading,
  codexResetContract,
  RESET_SETTING_CHANNEL,
  resetReadingSchema,
} from "../../shared/codex-reset-contract.ts";

const FEED_URL = "https://codex-reset.com/api/forecast";
/** Reads are at least this far apart, whatever number of windows ask. */
export const READ_EVERY_MS = 5 * 60_000;
/** After a failed read, Retry may read sooner, but no sooner than this. */
export const RETRY_AFTER_MS = 10_000;
const READ_TIMEOUT_MS = 10_000;
/** The answer is about 19 kB. Past this, reading stops. */
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_LINK_LENGTH = 2_048;
/** As much of a post as the details can show. */
const MAX_SUMMARY_LENGTH = 400;
/** Storage is local. Past this, the chip goes on without the kept reading. */
const STORAGE_TIMEOUT_MS = 1_000;
const KEPT_KEY = "codex-reset";
const LINK_HOSTS = new Set(["x.com", "twitter.com", "codex-reset.com"]);

/** `reason` is ours, for the log: a site's answer or a raw error can hold anything. */
class ReadError extends Data.TaggedError("ReadError")<{ readonly reason: string }> {}

/** One line without control or direction characters, cut between whole characters. */
function plainSummary(value: string): string {
  const line = value
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter().segment(line)) {
    if (index + segment.length > MAX_SUMMARY_LENGTH) break;
    end = index + segment.length;
  }
  return line.slice(0, end).trimEnd();
}

const instant = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value));
const percent = z.number().min(0).max(100);
const feedSchema = z.object({
  updated_at: instant,
  last_reset_at: instant.nullable(),
  official_signal: z
    .object({
      summary: z.string().transform(plainSummary),
      at: instant,
      url: z.string().nullish(),
      window: z
        .object({
          target_at: instant.nullish(),
          target_kind: z.string().nullish(),
        })
        .nullish(),
    })
    .nullable(),
  // The pair the site's front page shows. The top-level `probabilities` leave out banked resets.
  reset_outlook: z.object({
    probabilities: z.object({ rounded_24h: percent, rounded_48h: percent }),
  }),
});

/** The link when the chip may open it, or null. */
export function safeLink(value: string | null | undefined): string | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const plain = url.protocol === "https:" && !url.port && !url.username && !url.password;
  const isShort = url.href.length <= MAX_LINK_LENGTH;
  return plain && isShort && LINK_HOSTS.has(url.hostname) ? url.href : null;
}

/** The feed's body as a reading. Throws when it does not have the parts the chip needs. */
export function parseForecast(body: unknown): ResetReading {
  const feed = feedSchema.parse(body);
  const signal = feed.official_signal;
  return {
    promise: signal && {
      summary: signal.summary,
      url: safeLink(signal.url),
      saidAt: signal.at,
      targetAt: signal.window?.target_at ?? null,
      isDeadline: signal.window?.target_kind === "deadline",
    },
    lastResetAt: feed.last_reset_at,
    chance24h: feed.reset_outlook.probabilities.rounded_24h,
    chance48h: feed.reset_outlook.probabilities.rounded_48h,
    updatedAt: feed.updated_at,
  };
}

/** The answer's text. Leaving the loop early cancels the rest of the body. */
async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new ReadError({ reason: "the answer is too long" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readError(cause: unknown): ReadError {
  if (cause instanceof ReadError) return cause;
  if (cause instanceof SyntaxError) return new ReadError({ reason: "the answer is not JSON" });
  if (cause instanceof z.ZodError)
    return new ReadError({ reason: "the answer lacks what the chip needs" });
  if (cause instanceof Error && cause.name === "TimeoutError")
    return new ReadError({ reason: `no answer within ${READ_TIMEOUT_MS / 1_000} seconds` });
  return new ReadError({ reason: "the site could not be reached" });
}

const keptSchema = z.object({
  reading: resetReadingSchema.nullable(),
  readAt: z.number().nullable(),
  triedAt: z.number(),
  failed: z.boolean(),
});
type Kept = z.infer<typeof keptSchema>;

export interface ForecastDeps {
  kv: Pick<BbPluginApi["storage"]["kv"], "get" | "set">;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The one reader of the site for every open window. It has no timer: a read
 * happens only when a window asks and the last attempt is 5 minutes old, so
 * with no window open the site is left alone. The last answer and the time of
 * the last attempt are stored, so a restart neither loses it nor reads early.
 */
export function createForecast({ kv, fetch = globalThis.fetch, now = Date.now }: ForecastDeps) {
  const turn = Semaphore.makeUnsafe(1);
  let kept: Kept | null | undefined;
  /** A read runs or is about to, so nobody needs to start another. */
  let isReading = false;

  const load = Effect.gen(function* () {
    if (kept !== undefined) return;
    const stored = yield* Effect.tryPromise(() => kv.get(KEPT_KEY)).pipe(
      Effect.timeout(STORAGE_TIMEOUT_MS),
      Effect.orElseSucceed(() => undefined),
    );
    kept ??= keptSchema.safeParse(stored).data ?? null;
  });

  const isDue = (retry: boolean) => {
    if (!kept) return true;
    const since = now() - kept.triedAt;
    // A negative age is a clock that was set back.
    return since < 0 || since >= (retry && kept.failed ? RETRY_AFTER_MS : READ_EVERY_MS);
  };

  const readSite = Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(FEED_URL, {
        headers: { Accept: "application/json", "User-Agent": "bb-usage-bar" },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new ReadError({ reason: `HTTP ${response.status}` });
      }
      return parseForecast(JSON.parse(await readText(response)));
    },
    catch: readError,
  });

  /** Callers that arrive during a read wait for it, then find nothing due. */
  const refresh = Effect.fnUntraced(
    function* (retry: boolean) {
      if (!isDue(retry)) return;
      isReading = true;
      const reading = yield* readSite.pipe(
        Effect.catch(({ reason }) =>
          Effect.logWarning(`usage-bar: could not read codex-reset.com: ${reason}`).pipe(
            Effect.as(null),
          ),
        ),
      );
      // From the read's end: one that timed out has used up the pause before a Retry.
      const triedAt = now();
      kept = reading
        ? { reading, readAt: triedAt, triedAt, failed: false }
        : { reading: kept?.reading ?? null, readAt: kept?.readAt ?? null, triedAt, failed: true };
      yield* Effect.tryPromise(() => kv.set(KEPT_KEY, kept)).pipe(
        Effect.timeout(STORAGE_TIMEOUT_MS),
        Effect.ignore,
      );
    },
    Effect.ensuring(Effect.sync(() => (isReading = false))),
    turn.withPermits(1),
  );

  const answer = (pending: boolean): ResetAnswer => ({
    enabled: true,
    reading: kept?.reading ?? null,
    ageMs: kept?.readAt == null ? null : Math.max(0, now() - kept.readAt),
    failed: kept?.failed ?? false,
    pending,
  });

  return {
    /**
     * Answers at once with the kept reading while a due read runs through
     * `background`, or after that read when there is none or `wait` is set.
     */
    ask: Effect.fnUntraced(function* (
      { wait, retry }: { wait: boolean; retry: boolean },
      background: (read: Effect.Effect<void>) => void,
    ) {
      yield* load;
      if (kept?.reading && !wait && isDue(retry)) {
        if (!isReading) {
          // Set here, because a fork may start after the next question.
          isReading = true;
          background(refresh(retry));
        }
        return answer(true);
      }
      yield* refresh(retry);
      return answer(false);
    }),
  };
}

type Run = {
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  fork(effect: Effect.Effect<void>): void;
};

/** The setting, and the RPC the footer chip reads. */
export function registerCodexReset(
  bb: BbPluginApi,
  runtime: Run,
  deps: Omit<ForecastDeps, "kv"> = {},
): void {
  const settings = bb.settings.define({
    codexResetChip: {
      type: "boolean",
      label: "Codex reset countdown",
      description:
        "Count down to an announced Codex reset in the sidebar footer. The chip shows only while the reset is ahead. While bb is open, the bb server reads codex-reset.com at most every 5 minutes.",
      default: true,
    },
  });
  settings.onChange(() => bb.realtime.publish(RESET_SETTING_CHANNEL, null));
  const forecast = createForecast({ kv: bb.storage.kv, ...deps });
  bb.rpc.register(codexResetContract, {
    codexReset: (input) =>
      runtime.run(
        Effect.gen(function* () {
          const { codexResetChip } = yield* Effect.promise(() => settings.get());
          if (!codexResetChip) return { enabled: false } satisfies ResetAnswer;
          return yield* forecast.ask(input, (read) => runtime.fork(read));
        }),
      ),
  });
}
