import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const videoContract = defineRpcContract({
  checkVideo: {
    experimental_retryable: true,
    input: z.object({ rootPath: z.string().min(1), file: z.string().min(1) }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
});

export type VideoCheck = z.infer<typeof videoContract.checkVideo.output>;
