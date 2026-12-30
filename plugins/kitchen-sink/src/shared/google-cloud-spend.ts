import { z } from "zod";

/** Kitchen Sink setting: the Cloud Billing export table, as `project.dataset.table`. */
export const GOOGLE_CLOUD_BILLING_TABLE_SETTING = "googleCloudBillingTable";

/** A BigQuery table name that is safe to quote with backticks. */
export const BILLING_TABLE_PATTERN =
  /^[a-z][a-z0-9-]{4,61}[a-z0-9]\.[A-Za-z0-9_]{1,1024}\.[A-Za-z0-9_]{1,1024}$/;

const money = z.number();
/** Gross cost and the (negative) credits applied to it, in US dollars. */
const amountsSchema = z.strictObject({ cost: money, credits: money });

export const googleCloudSpendInputSchema = z.strictObject({
  /** Skip the server's five-minute cache. */
  refresh: z.boolean().optional(),
});

export const googleCloudSpendOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("unconfigured"),
    /** `table`: the billing export setting is empty. `project`: ADC names no quota project. */
    missing: z.enum(["table", "project"]),
  }),
  z.strictObject({ status: z.literal("error"), message: z.string().min(1).max(500) }),
  z.strictObject({
    status: z.literal("ok"),
    project: z.string().min(1).max(200),
    /** "USD" (amounts are converted at Google's billing rate); null when the export has no rows this month. */
    currency: z.string().length(3).nullable(),
    today: amountsSchema,
    month: amountsSchema,
    /** Gross cost per model (or per service for non-model SKUs), largest this month first. */
    models: z
      .array(z.strictObject({ name: z.string().min(1).max(200), today: money, month: money }))
      .max(8),
    /** End of the latest usage hour in the export (ISO), or null when it has none this month. */
    billedThrough: z.string().max(40).nullable(),
    /** Vertex AI tokens used after `billedThrough`, which the export has not priced yet. */
    unbilledTokens: z
      .strictObject({
        input: z.number().int().nonnegative(),
        output: z.number().int().nonnegative(),
      })
      .nullable(),
    /** When the server read these numbers (ISO). */
    checkedAt: z.string().max(40),
  }),
]);
export type GoogleCloudSpend = z.output<typeof googleCloudSpendOutputSchema>;
