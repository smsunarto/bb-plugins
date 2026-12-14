import { z } from "zod";
// Mirror Captain’s private wire schema. Verification also runs its real dry-run.
const text = z.string().regex(/\S/u);
const uuid = z.uuid().lowercase();
const key = z.string().regex(/^[A-Z][A-Z0-9]*-[1-9]\d*$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().nonnegative();
const legacy = {
  legacyProject: text,
  legacyProjectId: text.optional(),
  legacyTaskId: text,
  legacyKey: key,
  aliases: z.array(key),
};
export const manifestSchema = z.strictObject({
  version: z.literal(1),
  export: z.strictObject({
    digest,
    pages: z.array(z.strictObject({ page: count, count, digest })),
    pageCount: count.optional(),
    totalTasks: count.optional(),
    migratedCount: count.optional(),
    excludedCount: count.optional(),
  }),
  tasks: z.array(
    z.discriminatedUnion("status", [
      z.strictObject({
        ...legacy,
        status: z.literal("excluded"),
        archiveLocator: z.strictObject({ exportDigest: digest, page: count, index: count }),
      }),
      z.strictObject({
        ...legacy,
        status: z.literal("migrated"),
        organizationId: uuid,
        teamId: uuid,
        issueId: uuid,
        identifier: key.regex(/^[A-Z][A-Z0-9]{0,6}-/u),
        url: z.url({ protocol: /^https$/u }),
        comments: z.array(
          z.strictObject({
            legacyCommentId: text,
            commentId: uuid,
            origin: z.enum(["proven", "unproven"]),
          }),
        ),
        files: z.array(z.strictObject({ legacyFileId: text, attachmentId: uuid })),
      }),
    ]),
  ),
  dependencies: z.array(
    z.strictObject({
      kind: z.enum(["closed_parent", "ask", "pending_crew", "ship_work", "fallback"]),
      sourceTaskId: text,
      sourceKey: key,
      targetTaskId: text,
      targetKey: key,
      unresolved: z.boolean(),
      detail: text.optional(),
    }),
  ),
});
export type Manifest = z.infer<typeof manifestSchema>;
export const dependencySchema = manifestSchema.shape.dependencies.element;
export type Dependency = Manifest["dependencies"][number];
const str = z.string(),
  nullable = str.nullable();
const blob = z.strictObject({
  id: text,
  blobPath: text,
  sha256: digest.nullable(),
  sizeBytes: count,
  missingBlob: z.boolean(),
  oversize: z.boolean(),
});
const project = {
  projectId: text,
  projectKey: text,
  projectName: str,
  linkedBbProjectId: nullable,
};
export const taskSchema = z.strictObject({
  ...project,
  id: text,
  key,
  aliases: z.array(key),
  parentId: text.nullable(),
  status: z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]),
  title: str,
  description: str,
  priority: z.enum(["none", "urgent", "high", "medium", "low"]),
  dueDate: nullable,
  position: z.number(),
  createdAt: str,
  updatedAt: str,
  statusChangedAt: nullable,
  comments: z.array(
    z.strictObject({
      id: text,
      kind: z.enum(["user", "agent", "system"]),
      authorName: str,
      presetName: nullable,
      threadId: nullable,
      body: str,
      createdAt: str,
    }),
  ),
  attachments: z.array(blob.extend({ commentId: nullable, fileName: str, mime: str })),
  threads: z.array(
    z.strictObject({
      id: text,
      threadId: text,
      presetName: str,
      title: str,
      liveStatus: str,
      attachedAt: str,
    }),
  ),
});
export type Task = z.infer<typeof taskSchema>;
export const pageSchema = z.strictObject({
  page: count.positive(),
  tasks: z.array(taskSchema).min(1).max(500),
});
const seal = manifestSchema.shape.export
  .pick({ digest: true, pages: true })
  .extend({ pageCount: count, totalTasks: count });
export const exportMetaSchema = seal.extend({
  // Copied backups relocate with export.ndjson. Otherwise retain the source root.
  blobsDir: z.union([z.literal("blobs"), z.string().startsWith("/")]),
  projects: z.array(z.strictObject({ ...project, count })),
  blobManifest: z.array(blob),
});
export type ExportMeta = z.infer<typeof exportMetaSchema>;
export const teamSchema = z.strictObject({
  organizationId: uuid,
  teamId: uuid,
  teamKey: z.string().regex(/^[A-Z][A-Z0-9]{0,6}$/u),
});
export const teamMapSchema = z.record(text, teamSchema);
export type TeamMap = z.infer<typeof teamMapSchema>;
export const planSchema = z
  .strictObject({
    version: z.literal(1),
    export: seal,
    migrated: z.array(z.strictObject({ ...legacy, ...teamSchema.shape })),
    excluded: z.array(manifestSchema.shape.tasks.element.options[0]),
    dependencies: z.array(dependencySchema),
    archiveOnly: z.array(text),
  })
  .refine((p) => p.dependencies.every((d) => !d.unresolved), "unresolved dependencies");
export type Plan = z.infer<typeof planSchema>;
// Persist all assignments before the first mutation. On resume reconcile by UUID.
const assignment = z.strictObject({
  id: uuid,
  state: z.enum(["planned", "unknown_outcome", "confirmed"]),
});
export const checkpointSchema = z.strictObject({
  version: z.literal(1),
  exportDigest: digest,
  planDigest: digest,
  issues: z.record(
    text,
    assignment
      .extend({
        state: z.enum(["planned", "unknown_outcome", "confirmed", "quarantining", "quarantined"]),
        identifier: manifestSchema.shape.tasks.element.options[1].shape.identifier.optional(),
        url: z.url({ protocol: /^https$/u }).optional(),
      })
      .refine(
        (r) => r.state !== "confirmed" || !!(r.identifier && r.url),
        "Confirmed issue requires identifier and URL",
      ),
  ),
  comments: z.record(text, assignment),
  files: z.record(
    text,
    z
      .strictObject({
        state: z.enum(["planned", "uploaded", "unknown_outcome", "confirmed", "archived"]),
        assetUrl: z.url({ protocol: /^https$/u }).optional(),
        attachmentId: uuid.optional(),
      })
      .refine(
        (r) => r.state !== "confirmed" || !!r.attachmentId,
        "Confirmed file requires attachment ID",
      )
      .refine((r) => r.state !== "uploaded" || !!r.assetUrl, "Uploaded file requires asset URL"),
  ),
  threads: z.record(
    text,
    z
      .strictObject({
        state: z.enum(["planned", "unknown_outcome", "confirmed", "unresolvable"]),
        url: z.url({ protocol: /^https$/u }).optional(),
        attachmentId: uuid.optional(),
      })
      .refine(
        (r) => r.state !== "confirmed" || !!(r.url && r.attachmentId),
        "Confirmed thread requires URL and attachment ID",
      ),
  ),
  archiveNotes: z.record(text, assignment),
});
export type Checkpoint = z.infer<typeof checkpointSchema>;
