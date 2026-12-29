import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** What the chip knows from codex-reset.com. Times are epoch milliseconds. */
export const resetReadingSchema = z.strictObject({
  /** A post by OpenAI's Codex lead that promises a reset. */
  promise: z
    .strictObject({
      summary: z.string(),
      /** Null when the feed's link is not to a site the chip may open. */
      url: z.string().nullable(),
      saidAt: z.number(),
      /** Null when the post names no time. */
      targetAt: z.number().nullable(),
      /** The reset is promised by the target rather than at it. */
      isDeadline: z.boolean(),
    })
    .nullable(),
  lastResetAt: z.number().nullable(),
  /** Percent chance of a reset, as the site's front page shows it. */
  chance24h: z.number(),
  chance48h: z.number(),
  /** When the site last updated these figures. */
  updatedAt: z.number(),
});
export type ResetReading = z.infer<typeof resetReadingSchema>;

const answerSchema = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    enabled: z.literal(true),
    /** Null until the site has answered once. */
    reading: resetReadingSchema.nullable(),
    /** The reading's age, so a window needs no clock in step with the server's. */
    ageMs: z.number().nullable(),
    /** The latest attempt to read the site failed. */
    failed: z.boolean(),
    /** A newer read has started; ask again with `wait` for it. */
    pending: z.boolean(),
  }),
]);
export type ResetAnswer = z.infer<typeof answerSchema>;

/** Signals that the setting changed. */
export const RESET_SETTING_CHANNEL = "codex-reset-setting";

/** The app imports only this file's types, so its bundle carries no zod. */
export const codexResetContract = defineRpcContract({
  codexReset: {
    experimental_description:
      "The next announced Codex reset, the chance of one, and the last one, from codex-reset.com. The server reads the site at most every 5 minutes, and only when asked.",
    input: z.strictObject({
      /** Wait for a read that is due or running, instead of answering with the kept one. */
      wait: z.boolean(),
      /** The person pressed Retry after a failed read. */
      retry: z.boolean(),
    }),
    output: answerSchema,
  },
});
export type CodexResetContract = typeof codexResetContract;
