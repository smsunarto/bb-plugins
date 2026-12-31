import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { cloudStatusTags, sessionTags } from "../../shared/cloud.ts";
const thread = z.strictObject({ threadId: z.string().min(1) });
const notice = z.object({
  operationId: z.string(),
  deadline: z.number(),
  threadId: z.string(),
  notice: z.string(),
  phase: z.enum(["waiting", "sending", "uncertain", "failed", "conflict"]),
  error: z.string().nullable(),
});
export type Notice = z.infer<typeof notice>;
const status = z.object({
  supported: z.boolean(),
  mode: z.enum(["native", "compat", "cli"]).optional(),
  configured: z.boolean(),
  online: z.boolean(),
  lastSync: z.number(),
  projectId: z.string().nullable(),
  issue: z.string().nullable(),
  partial: z.boolean(),
  notices: z.array(notice),
  serverTime: z.number(),
});
const session = z.object({
  sessionId: z.string(),
  archived: z.boolean(),
  state: z.string(),
  access: z.enum(["draft", "eligible", "assigned-away", "unverified", "revoked"]),
  readOnly: z.boolean(),
  syncedAt: z.number(),
  incomplete: z.boolean(),
  repos: z.array(z.string()),
  prs: z.array(z.string()),
  background: z.number(),
  deliveryUncertain: z.boolean(),
  issue: z.string().nullable(),
});
export const cloudContract = defineRpcContract({
  cloudStatus: { input: z.null(), output: status, tags: cloudStatusTags },
  synchronized: { input: thread, output: session.nullable(), tags: sessionTags },
  refreshCloud: { input: z.null(), output: status },
  resolveArchive: {
    input: z.strictObject({
      action: z.enum(["undo", "dismiss", "retry"]),
      operationId: z.string().min(1),
    }),
    output: z.null(),
  },
  acknowledgeDelivery: { input: thread, output: z.null() },
});
