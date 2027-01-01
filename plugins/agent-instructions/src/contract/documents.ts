import { z } from "zod";
import { MAX_TEXT_BYTES } from "../core/document-paths.ts";

export const sourceSchema = z
  .object({
    projectId: z.string().min(1),
    sourceId: z.string().min(1),
    hostId: z.string().min(1),
    rootPath: z.string().min(1),
  })
  .strict();
export type DocumentSource = z.infer<typeof sourceSchema>;
export const fileSchema = sourceSchema.extend({ path: z.string().min(1).max(2048) });
export type DocumentFile = z.infer<typeof fileSchema>;

export const metadataSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      sources: z.array(
        z.object({
          id: z.string(),
          hostId: z.string(),
          rootPath: z.string(),
          hostName: z.string(),
          connected: z.boolean(),
          isDefault: z.boolean(),
        }),
      ),
    }),
  ),
});
export type DocumentMetadata = z.infer<typeof metadataSchema>;

/** Plain method definitions; `host.ts` beside this file combines them with the mirror methods. */
export const documentHostMethods = {
  inspectPath: {
    experimental_retryable: true,
    input: z
      .object({ rootPath: z.string(), path: z.string(), readOnlyLinks: z.boolean().optional() })
      .strict(),
    output: z
      .object({
        rootPath: z.string(),
        exists: z.boolean(),
        resolvedPath: z.string().optional(),
        linked: z.boolean().optional(),
      })
      .strict(),
  },
};

export const documentContracts = {
  documentSources: { input: z.null(), output: metadataSchema },
  documentFiles: {
    input: sourceSchema.extend({ query: z.string().max(200).optional() }),
    output: z.object({
      files: z.array(z.string()),
      /** Listed root instruction files that do not exist yet. */
      missing: z.array(z.string()).default([]),
      truncated: z.boolean(),
      warnings: z.array(z.string()),
    }),
  },
  readDocument: {
    input: fileSchema,
    output: z.object({
      content: z.string(),
      sha256: z.string().nullable(),
      readOnly: z.string().nullable(),
    }),
  },
  saveDocument: {
    input: fileSchema.extend({
      content: z.string().max(MAX_TEXT_BYTES),
      expectedSha256: z.string().nullable(),
    }),
    output: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), sha256: z.string() }),
      z.object({ outcome: z.literal("conflict") }),
    ]),
  },
};

export type StoredDocument = z.infer<typeof documentContracts.readDocument.output>;
