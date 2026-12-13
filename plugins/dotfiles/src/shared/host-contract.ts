import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { gitEntrySchema, taskResultSchema } from "./domain.ts";

/** The repo path as configured. The host expands a leading `~` against its own home. */
const repoPath = z.string().min(1);

const missing = z.object({ repo: z.literal("missing"), repoPath: z.string() }).strict();
const found = z
  .object({
    repo: z.literal("found"),
    repoPath: z.string(),
    skills: z.array(z.object({ path: z.string(), title: z.string() }).strict()),
  })
  .strict();

/** What the server asks of the machine that holds the dotfiles checkout. */
export const dotfilesHostContract = defineRpcContract({
  inspect: {
    experimental_retryable: true,
    input: z.object({ repoPath }).strict(),
    output: z.discriminatedUnion("repo", [
      missing,
      found
        .extend({
          /** null when git status failed, so the checkout's state is unknown, not clean. */
          branch: z.string().nullable(),
          entries: z.array(gitEntrySchema),
          /** Fixed file-list paths absent from the checkout. */
          missingPaths: z.array(z.string()),
        })
        .strict(),
    ]),
  },
  /** Canonical root and only the requested skill, without an overview or Git status. */
  resolve: {
    experimental_retryable: true,
    input: z.object({ repoPath, filePath: z.string().optional() }).strict(),
    output: z.discriminatedUnion("repo", [missing, found]),
  },
  readHead: {
    experimental_retryable: true,
    input: z.object({ repoPath, path: z.string().min(1) }).strict(),
    output: z.object({ content: z.string().nullable() }).strict(),
  },
  run: {
    input: z
      .object({
        repoPath,
        /** Shell source, run by the host's login shell. Never interpolate untrusted text into it. */
        command: z.string().min(1),
        /** Literal words after `command`, quoted by the host for the shell that runs it. */
        args: z.array(z.string()).optional(),
      })
      .strict(),
    output: taskResultSchema,
  },
});

export type RepoInspection = z.infer<typeof dotfilesHostContract.inspect.output>;
export type RepoResolution = z.infer<typeof dotfilesHostContract.resolve.output>;
