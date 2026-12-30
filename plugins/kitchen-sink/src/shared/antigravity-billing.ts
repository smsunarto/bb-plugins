import { z } from "zod";

/**
 * The machine environment variable that makes Antigravity (`agy`) sign in with
 * gcloud Application Default Credentials, which bills the ADC quota project
 * instead of the Google AI plan's quota.
 */
export const ANTIGRAVITY_ADC_ENV = "AGY_ADC_AUTH";

/** `plan`: the signed-in Google AI plan's quota. `cloud`: the ADC Google Cloud project. */
export const antigravityBillingModeSchema = z.enum(["plan", "cloud"]);
export type AntigravityBillingMode = z.output<typeof antigravityBillingModeSchema>;

const emailSchema = z.string().min(3).max(320);

export const antigravityBillingInputSchema = z.strictObject({});
export const antigravityBillingOutputSchema = z.strictObject({
  mode: antigravityBillingModeSchema,
  /** The ADC quota project on the bb server's host; null when ADC names none. */
  quotaProject: z.string().min(1).max(200).nullable(),
  /**
   * Google accounts for the Google AI plan, saved on the bb server's host.
   * `supported` is false where its keyring can't be reached (macOS, no session bus).
   */
  accounts: z.strictObject({
    supported: z.boolean(),
    list: z.array(
      z.strictObject({
        email: emailSchema,
        /** The plan name agy saved at sign-in, such as "Google AI Ultra". */
        plan: z.string().max(80).nullable(),
        /** When this account's spent quota is back (epoch ms); null while it has some. */
        outUntil: z.number().nullable(),
        /** Antigravity refused this saved sign-in when it was last tried. */
        signInFailed: z.boolean(),
      }),
    ),
    /** The account new agy sessions sign in as; null when agy is signed out. */
    active: emailSchema.nullable(),
  }),
  /** Moving on by itself when an account runs out. It needs two saved accounts to act. */
  autoSwitch: z.strictObject({
    enabled: z.boolean(),
    /** The latest automatic switch, while the account it chose is active. */
    lastSwitch: z
      .strictObject({
        at: z.number(),
        reason: z.enum(["ran-out", "reset", "sign-in", "order"]),
      })
      .nullable(),
    /** When the first account is back (epoch ms), while none can be used. */
    allOutUntil: z.number().nullable(),
  }),
});
export type AntigravityBilling = z.output<typeof antigravityBillingOutputSchema>;

export const setAntigravityBillingInputSchema = z.strictObject({
  mode: antigravityBillingModeSchema,
  /** With `plan`: the saved account to sign new sessions in as. */
  account: emailSchema.optional(),
});

export const setAntigravityAutoSwitchInputSchema = z.strictObject({ enabled: z.boolean() });
export const setAntigravityAccountOrderInputSchema = z.strictObject({
  /** Every saved account once, first choice first. */
  emails: z.array(emailSchema).min(1),
});

export const startAntigravityLoginInputSchema = z.strictObject({});
export const startAntigravityLoginOutputSchema = z.strictObject({
  loginId: z.string().min(1).max(100),
  /** Google's sign-in page; it ends on a page showing an authorization code. */
  url: z.url().max(4096),
});
export const finishAntigravityLoginInputSchema = z.strictObject({
  loginId: z.string().min(1).max(100),
  /** The authorization code, or the whole callback URL. */
  code: z
    .string()
    .trim()
    .min(4)
    .max(4096)
    .regex(/^[^\s]+$/, "Paste the code without spaces"),
});
export const cancelAntigravityLoginInputSchema = z.strictObject({
  /** Left out, every sign-in that waits for its code stops. */
  loginId: z.string().min(1).max(100).optional(),
});
export const removeAntigravityAccountInputSchema = z.strictObject({ email: emailSchema });
