import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  type SessionStatus,
  annotationRoutingSchema,
  annotationSchema,
  annotationStatuses,
  bbContextSchema,
  sanitizeJson,
  sessionSchema,
  sessionSummarySchema,
  storedAnnotationSchema,
} from "../lib/afs.ts";
import { type AnnotationService, configSchema } from "./service.ts";

export const rpcContract = defineRpcContract({
  // --- toolbar content script -------------------------------------------
  openSession: {
    experimental_description:
      "Open or reuse the annotation session for one bb page and return its annotations, cursor, and toolbar config.",
    input: z
      .object({
        url: z.string(),
        route: z.string(),
        title: z.string().nullable(),
        threadId: z.string().nullable(),
        projectId: z.string().nullable(),
      })
      .strict(),
    output: z.object({
      session: sessionSchema,
      annotations: z.array(storedAnnotationSchema),
      cursor: z.number().int(),
      config: configSchema,
    }),
  },
  pushAnnotations: {
    experimental_description:
      "Upsert and delete annotations captured by the toolbar on one session.",
    input: z
      .object({
        sessionId: z.string(),
        upserts: z.array(z.object({ annotation: annotationSchema, bb: bbContextSchema })),
        deletedIds: z.array(z.string()),
        includeAnnotations: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      cursor: z.number().int(),
      annotations: z.array(storedAnnotationSchema).optional(),
    }),
  },
  pullSession: {
    experimental_description:
      "Return a session's config, and its annotations only when the cursor moved past the caller's.",
    input: z.object({ sessionId: z.string(), cursor: z.number().int() }).strict(),
    output: z.object({
      cursor: z.number().int(),
      changed: z.boolean(),
      annotations: z.array(storedAnnotationSchema).optional(),
      config: configSchema,
    }),
  },
  clearSessionAnnotations: {
    experimental_description: "Delete every annotation on one session.",
    input: z.object({ sessionId: z.string() }).strict(),
    output: z.object({ cursor: z.number().int(), removed: z.number().int() }),
  },
  listStagedAnnotations: {
    experimental_description:
      "List annotations waiting for a thread, with the titles of threads they came from.",
    input: z.null(),
    output: z.object({
      annotations: z.array(storedAnnotationSchema),
      threadTitles: z.record(z.string(), z.string()),
    }),
  },
  resolveThreadTitles: {
    experimental_description:
      "Display titles for threads the review panel names; unreadable threads are omitted.",
    input: z.object({ threadIds: z.array(z.string().min(1)).max(100) }).strict(),
    output: z.object({ threadTitles: z.record(z.string(), z.string()) }),
  },
  discardStagedAnnotations: {
    experimental_description: "Dismiss staged annotations so they leave the composer banner.",
    input: z.object({ annotationIds: z.array(z.string()).min(1) }).strict(),
    output: z.object({
      outcome: z.enum(["discarded", "stale"]),
      discardedIds: z.array(z.string()),
      remainingCount: z.number().int(),
      message: z.string(),
    }),
  },
  sendStagedAnnotations: {
    experimental_description: "Assign staged annotations to a thread and send them as a message.",
    input: z
      .object({
        annotationIds: z.array(z.string()).min(1),
        threadId: z.string().min(1),
      })
      .strict(),
    output: z.object({
      outcome: z.enum(["sent", "stale"]),
      sentIds: z.array(z.string()),
      remainingCount: z.number().int(),
      message: z.string(),
    }),
  },
  restageAnnotation: {
    experimental_description: "Return an assigned annotation to staging.",
    input: z.object({ annotationId: z.string() }).strict(),
    output: z.object({ routing: annotationRoutingSchema.nullable() }),
  },

  // --- review panel ------------------------------------------------------
  getConfig: {
    experimental_description: "Read the toolbar config and annotation counts by status.",
    input: z.null(),
    output: z.object({
      config: configSchema,
      counts: z.object({
        pending: z.number().int(),
        acknowledged: z.number().int(),
        resolved: z.number().int(),
        dismissed: z.number().int(),
        total: z.number().int(),
      }),
    }),
  },
  setToolbarEnabled: {
    experimental_description: "Show or hide the annotation toolbar in every bb window.",
    input: z.object({ enabled: z.boolean() }).strict(),
    output: z.object({ toolbarEnabled: z.boolean() }),
  },
  listSessions: {
    experimental_description: "List annotated pages, optionally only active ones.",
    input: z.object({ status: z.enum(["active"]).nullable() }).strict(),
    output: z.object({ sessions: z.array(sessionSummarySchema) }),
  },
  listAnnotations: {
    experimental_description:
      "List annotations filtered by session, status, or owning plugin, with their thread routing.",
    input: z
      .object({
        sessionId: z.string().nullable(),
        statuses: z.array(z.enum(annotationStatuses)).nullable(),
        pluginId: z.string().nullable(),
      })
      .strict(),
    output: z.object({
      annotations: z.array(storedAnnotationSchema),
      routings: z.record(z.string(), annotationRoutingSchema),
    }),
  },
  mutateAnnotation: {
    experimental_description:
      "Acknowledge, resolve, dismiss, reopen, or delete one annotation as the human.",
    input: z
      .object({
        annotationId: z.string(),
        action: z.enum(["acknowledge", "resolve", "dismiss", "reopen", "delete"]),
        note: z.string().nullable(),
      })
      .strict(),
    output: z.object({
      annotation: storedAnnotationSchema.nullable(),
      deleted: z.boolean(),
    }),
  },
  replyToAnnotation: {
    experimental_description:
      "Post a human reply on an assigned annotation and forward it to its thread.",
    input: z.object({ annotationId: z.string(), message: z.string().min(1) }).strict(),
    output: z.object({ annotation: storedAnnotationSchema.nullable() }),
  },
});

function applyHumanMutation(
  service: AnnotationService,
  input: {
    annotationId: string;
    action: "acknowledge" | "resolve" | "dismiss" | "reopen" | "delete";
    note: string | null;
  },
) {
  if (input.action === "delete") {
    return { annotation: null, deleted: service.deleteAnnotation(input.annotationId).deleted };
  }
  const annotation =
    input.action === "acknowledge"
      ? service.acknowledge(input.annotationId, { by: "human", note: input.note })
      : input.action === "resolve"
        ? service.resolve(input.annotationId, { by: "human", summary: input.note })
        : input.action === "dismiss"
          ? service.dismiss(input.annotationId, { by: "human", reason: input.note })
          : service.reopen(input.annotationId, { by: "human", note: input.note });
  return sanitizeJson({ annotation, deleted: false });
}

export function registerRpc(bb: BbPluginApi, service: AnnotationService): void {
  bb.rpc.register(
    rpcContract,
    {
      async openSession(input) {
        return sanitizeJson(await service.openSession(input));
      },

      async pushAnnotations(input) {
        return sanitizeJson(await service.pushAnnotations(input));
      },

      async pullSession(input) {
        const result = await service.pullSession(input);
        return result.changed ? sanitizeJson(result) : result;
      },

      clearSessionAnnotations(input) {
        return service.clearSession(input.sessionId);
      },

      async listStagedAnnotations() {
        const annotations = service.listStaged();
        return sanitizeJson({
          annotations,
          threadTitles: await service.resolveThreadTitles(annotations),
        });
      },

      async resolveThreadTitles(input) {
        return { threadTitles: await service.resolveThreadTitlesById(input.threadIds) };
      },

      discardStagedAnnotations(input) {
        return service.discardStaged(input.annotationIds);
      },

      async sendStagedAnnotations(input) {
        return sanitizeJson(await service.sendStagedToThread(input.annotationIds, input.threadId));
      },

      restageAnnotation(input) {
        return sanitizeJson({ routing: service.restage(input.annotationId) });
      },

      async getConfig() {
        return { config: await service.readConfig(), counts: service.getCounts() };
      },

      async setToolbarEnabled(input) {
        await service.setToolbarEnabled(input.enabled);
        return { toolbarEnabled: input.enabled };
      },

      listSessions(input) {
        return sanitizeJson({
          sessions: service.listSessions((input.status as SessionStatus | null) ?? undefined),
        });
      },

      listAnnotations(input) {
        const annotations = service.listAnnotations({
          sessionId: input.sessionId ?? undefined,
          statuses: input.statuses ?? undefined,
          pluginId: input.pluginId ?? undefined,
        });

        return sanitizeJson({
          annotations,
          routings: service.listRoutings(annotations.map((annotation) => annotation.id)),
        });
      },

      mutateAnnotation(input) {
        return applyHumanMutation(service, input);
      },

      async replyToAnnotation(input) {
        return sanitizeJson({
          annotation: await service.replyAsHuman(input.annotationId, input.message),
        });
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Annotation store behind the Agentation toolbar, review panel, and composer banner.",
    },
  );
}
