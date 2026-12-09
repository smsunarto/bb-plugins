/**
 * The plugin's RPC contract, shared by the server (rpc.ts) and the app's
 * linked-issue card. Effect-free and small: the app bundle imports it.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The tag of a thread's linked-issue reads; the server invalidates it when a session links. */
export const linkedTag = (threadId: string) => `linked:${threadId}`;

const threadInput = z.object({ threadId: z.string().min(1).max(100) });

const linkedIssue = z
  .object({
    identifier: z.string(),
    title: z.string().nullable(),
    /** `https://linear.app/<workspace>/issue/<identifier>`, built by bb, never taken from Linear. */
    url: z.string(),
  })
  .nullable();

const issueState = z.object({
  /** The issue's workflow state, or null when it could not be read yet. */
  state: z.object({ name: z.string(), type: z.string(), color: z.string() }).nullable(),
  /** The state is from an earlier read; the latest one failed. */
  stale: z.boolean(),
  error: z.string().nullable(),
});

export const contract = defineRpcContract({
  /** The Linear issue a thread's session is on, from bb's own records; null for none. */
  linkedIssue: {
    input: threadInput,
    output: linkedIssue,
    tags: (input) => [linkedTag(input.threadId)],
  },
  /** The linked issue's live workflow state, read from Linear and cached briefly. */
  issueState: {
    input: threadInput,
    output: issueState,
    tags: (input) => [linkedTag(input.threadId)],
  },
  /** `bb linear session start`: a Linear session on an existing issue for this thread. */
  startSession: {
    input: z.object({
      threadId: z.string().min(1).max(100),
      issue: z.string().min(1).max(80),
      workspace: z.string().min(1).max(80).optional(),
    }),
    output: z.discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        sessionId: z.string(),
        sessionUrl: z.string().nullable(),
        issue: z.object({ identifier: z.string(), title: z.string(), url: z.string() }),
      }),
      z.object({ ok: z.literal(false), error: z.string(), mayExist: z.boolean().optional() }),
    ]),
  },
});

export type LinkedIssue = z.infer<typeof linkedIssue>;
export type IssueStateRead = z.infer<typeof issueState>;
