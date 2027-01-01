import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";

const viewSchema = z
  .object({
    /**
     * - `checking`: nobody has answered yet.
     * - `awake`: bb can run threads there.
     * - `unreachable`: Google runs it, and bb has had no connection for minutes.
     * - `unknown`: Google can't be asked, and bb has no connection.
     */
    state: z.enum(["checking", "asleep", "waking", "awake", "sleeping", "unreachable", "unknown"]),
    /**
     * What its threads did at the last look, or null before the first one. With
     * `unread` bb couldn't say, so the machine stays on.
     */
    use: z.enum(["threads", "background", "idle", "unread"]).nullable(),
    /** When it goes to sleep if nothing runs until then. Null unless it is on and idle. */
    sleepsAt: z.number().nullable(),
    /** The last thing that went wrong and still matters. */
    problem: z
      .object({ doing: z.enum(["wake", "sleep", "check"]), message: z.string() })
      .strict()
      .nullable(),
  })
  .strict();

export type View = z.infer<typeof viewSchema>;

export const devCloudContract = defineRpcContract({
  /** Answers from what is known, and never waits for Google. */
  state: { input: z.null(), output: viewSchema },
  /** Asks Google now, and waits for the answer. */
  check: { input: z.null(), output: viewSchema },
  /** Starts it if it is asleep, and answers at once. Anything else is left as it is. */
  wake: { input: z.null(), output: viewSchema },
});

export type DevCloudContract = typeof devCloudContract;
