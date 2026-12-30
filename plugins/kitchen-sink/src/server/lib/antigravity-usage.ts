import { z } from "zod";
import { agyBinary, runAgy } from "./antigravity-cli.ts";

/** agy's two quota groups. Each has its own 5-hour and weekly limit, shared by the group's models. */
export type ModelGroup = "gemini" | "claude-gpt";

export type UsageReading =
  /** Per group, when its spent limits are back, or null while it has quota. Left out when unknown. */
  | { status: "ok"; spentUntil: Partial<Record<ModelGroup, number | null>> }
  /** agy answered that the sign-in it holds doesn't work. */
  | { status: "signed-out" }
  /** Offline, timed out, or an answer this doesn't understand: says nothing about quota. */
  | { status: "unknown" };

const MINUTE = 60_000;
const WINDOW_MS: Record<string, number> = {
  "5h": 5 * 60 * MINUTE,
  daily: 24 * 60 * MINUTE,
  weekly: 7 * 24 * 60 * MINUTE,
};
/** With this share left or less, a limit counts as spent: agy already refuses turns there. */
const SPENT = 0.01;
/** The limits agy gives every group. */
const LIMITS = ["5h", "weekly"];
/** agy answers in 2 to 9 seconds, and took 17 on a busy machine. */
const TIMEOUT_MS = 40_000;
/** What agy prints when its sign-in is missing or refused. */
const SIGNED_OUT = /please sign in|authentication required/i;

const usageSchema = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(
        z.object({
          name: z.string(),
          buckets: z
            .array(
              z.object({
                window: z.string().optional(),
                remaining_fraction: z.number().min(0).max(1).optional(),
                reset_time: z.string().optional(),
                // While a group's weekly limit is spent, its 5-hour limit "does not currently apply".
                disabled: z.boolean().optional(),
              }),
            )
            .optional(),
        }),
      ),
    }),
  }),
});

/** The group a model id or agy's group name belongs to; null for one this doesn't know. */
export function modelGroup(name: string): ModelGroup | null {
  if (/claude|gpt|opus|sonnet|haiku/i.test(name)) return "claude-gpt";
  // `acp-default` is agy's own default model, a Gemini one.
  return /gemini|orchestrator|^acp-default$/i.test(name) ? "gemini" : null;
}

export function parseUsage(body: unknown, now: number): UsageReading {
  const parsed = usageSchema.safeParse(body);
  if (!parsed.success) return { status: "unknown" };
  const spentUntil: Partial<Record<ModelGroup, number | null>> = {};
  for (const { name, buckets = [] } of parsed.data.command.data.groups) {
    const group = modelGroup(name);
    if (group === null) continue;
    const applicable = buckets.filter(({ disabled }) => !disabled);
    // A bucket without a fraction has no known quota, which isn't "none left".
    const spent = applicable.filter(({ remaining_fraction: left = 1 }) => left <= SPENT);
    if (spent.length > 0) {
      const resets = spent.map(({ window = "", reset_time = "" }) => {
        // agy sends no reset, or the Unix epoch, for a limit without a scheduled one.
        const reset = Date.parse(reset_time);
        return reset > 0 ? reset : now + (WINDOW_MS[window] ?? WINDOW_MS["weekly"]!);
      });
      spentUntil[group] = Math.max(...resets);
    } else if (
      // One spent limit is enough to be out. Having quota left takes an answer about every limit.
      applicable.length > 0 &&
      applicable.every((bucket) => bucket.remaining_fraction !== undefined) &&
      LIMITS.every((limit) => buckets.some((bucket) => bucket.window === limit))
    ) {
      spentUntil[group] = null;
    }
  }
  return Object.keys(spentUntil).length > 0 ? { status: "ok", spentUntil } : { status: "unknown" };
}

/**
 * agy's own `usage` command for the account it is signed in as. It prints what
 * `agy -p /usage --output-format json` does, without starting a conversation or
 * spending quota; an agy too old for it refuses the argument, where the prompt
 * form would send "/usage" to the model.
 */
export async function readAgyUsage(
  options: {
    signal?: AbortSignal;
    binary?: () => string | null;
    timeoutMs?: number;
    now?: () => number;
  } = {},
): Promise<UsageReading> {
  const binary = (options.binary ?? agyBinary)();
  if (binary === null || options.signal?.aborted) return { status: "unknown" };
  let stdout = "";
  let stderr = "";
  let signedOut = false;
  const agy = runAgy(binary, ["usage", "--json"], {
    onOutput(stream, chunk) {
      if (stream === "stdout") {
        if (stdout.length < 1_048_576) stdout += chunk;
        return;
      }
      // stderr can carry a sign-in link: matched here, never logged or kept.
      stderr = (stderr + chunk).slice(-4096);
      if (!SIGNED_OUT.test(stderr)) return;
      // agy may go on to wait for a sign-in.
      signedOut = true;
      agy.stop();
    },
  });
  const timer = setTimeout(agy.stop, options.timeoutMs ?? TIMEOUT_MS);
  options.signal?.addEventListener("abort", agy.stop, { once: true });
  await agy.done;
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", agy.stop);
  if (signedOut) return { status: "signed-out" };
  try {
    return parseUsage(JSON.parse(stdout), (options.now ?? Date.now)());
  } catch {
    return { status: "unknown" };
  }
}

/**
 * How agy ends a turn its account has no quota for: the turn completes normally
 * with this as the last line, after whatever it had already written.
 */
const NOTICE =
  /(?:^|\n)⚠\uFE0F? Individual quota reached\.[^\n]*?(?: Resets in (?:(\d{1,4})d)?(?:(\d{1,4})h)?(?:(\d{1,4})m)?(?:(\d{1,4})s)?\.)?$/u;
/** The same refusal when agy reports it as an error instead. */
const QUOTA_ERROR = /Individual quota reached|RESOURCE_EXHAUSTED|exhausted your (?:quota|capacity)/;

/**
 * Why a turn's account stopped it: its sign-in was refused, or it ran out, with
 * when its quota is back. Null for any other ending. A countdown agy wouldn't
 * write counts as none.
 */
export function turnStop(
  text: string | null,
  now: number,
  failed: boolean,
): { signedOut: boolean; backAt: number | null } | null {
  const ending = text?.trimEnd() ?? "";
  const match = NOTICE.exec(ending);
  if (!match) {
    if (!failed) return null;
    if (QUOTA_ERROR.test(ending)) return { signedOut: false, backAt: null };
    return SIGNED_OUT.test(ending) ? { signedOut: true, backAt: null } : null;
  }
  const [days, hours, minutes, seconds] = match.slice(1, 5).map((part) => Number(part ?? 0));
  const ms = (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000;
  return { signedOut: false, backAt: ms > 0 ? now + ms : null };
}
