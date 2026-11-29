// Agent tools.
//
// Names mirror the upstream agentation MCP server, so prompts and skills
// written for it work unchanged against a bb thread — with no MCP process to
// configure, because bb hands these to whichever provider the thread runs.

import type { InstructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { renderAnnotations } from "../lib/markdown.ts";
import type { AnnotationService } from "./service.ts";
import { type ChangeBus, sleep } from "./sse.ts";

async function watchAnnotations(
  service: AnnotationService,
  bus: ChangeBus,
  input: {
    sessionId?: string;
    batchWindowSeconds?: number;
    timeoutSeconds?: number;
  },
  signal: AbortSignal | undefined,
): Promise<string> {
  const batchWindowMs = (input.batchWindowSeconds ?? 10) * 1000;
  const timeoutMs = (input.timeoutSeconds ?? 120) * 1000;
  const startCursor = service.currentCursor();

  const fresh = () =>
    service.listPending({
      sessionId: input.sessionId,
      sinceSeq: startCursor,
    });

  const appeared = await bus.waitForChange(timeoutMs, signal, () => fresh().length > 0);
  if (!appeared) {
    return "No new annotations before the timeout. Call agentation_watch_annotations again to keep waiting.";
  }

  if (batchWindowMs > 0) {
    await sleep(batchWindowMs, signal);
  }

  const batch = fresh();
  return renderAnnotations(batch, {
    title: `${batch.length} new annotation${batch.length === 1 ? "" : "s"}`,
    sessions: service.listSessions(),
  });
}

export function registerTools(
  bb: BbPluginApi,
  service: AnnotationService,
  bus: ChangeBus,
  files: InstructionFiles,
): void {
  bb.agents.registerTool({
    name: "agentation_list_sessions",
    ...files.tool("agentation_list_sessions"),
    presentation: {
      label: {
        pending: "Listing annotation sessions",
        completed: "Listed annotation sessions",
      },
    },
    parameters: z.object({}),
    execute() {
      const sessions = service.listSessions();
      if (sessions.length === 0) return "No annotation sessions yet.";
      return sessions
        .map(
          (session) =>
            `${session.id}  ${session.route}  pending=${session.counts.pending} acknowledged=${session.counts.acknowledged} resolved=${session.counts.resolved}`,
        )
        .join("\n");
    },
  });

  bb.agents.registerTool({
    name: "agentation_get_session",
    ...files.tool("agentation_get_session"),
    presentation: {
      label: {
        pending: "Reading annotation session",
        completed: "Read annotation session",
      },
    },
    parameters: z.object({ sessionId: z.string() }),
    execute({ sessionId }) {
      const session = service.getSession(sessionId);
      if (!session) return `No session ${sessionId}.`;
      return renderAnnotations(service.listAnnotations({ sessionId }), {
        title: `Session ${sessionId}`,
        sessions: [session],
      });
    },
  });

  bb.agents.registerTool({
    name: "agentation_get_pending",
    ...files.tool("agentation_get_pending"),
    presentation: {
      label: {
        pending: "Reading pending annotations",
        completed: "Read pending annotations",
      },
    },
    parameters: z.object({ sessionId: z.string() }),
    execute({ sessionId }) {
      const session = service.getSession(sessionId);
      return renderAnnotations(service.listPending({ sessionId }), {
        title: `Open annotations in ${sessionId}`,
        sessions: session ? [session] : [],
      });
    },
  });

  bb.agents.registerTool({
    name: "agentation_get_all_pending",
    ...files.tool("agentation_get_all_pending"),
    presentation: {
      label: {
        pending: "Reading all pending annotations",
        completed: "Read all pending annotations",
      },
    },
    parameters: z.object({
      pluginId: z.string().optional().describe("Only annotations on this plugin's UI surfaces."),
    }),
    execute({ pluginId }) {
      return renderAnnotations(service.listPending({ pluginId }), {
        title: "Open bb UI feedback",
        sessions: service.listSessions(),
      });
    },
  });

  bb.agents.registerTool({
    name: "agentation_acknowledge",
    ...files.tool("agentation_acknowledge"),
    presentation: {
      label: {
        pending: "Acknowledging annotation",
        completed: "Acknowledged annotation",
      },
    },
    parameters: z.object({ annotationId: z.string() }),
    execute({ annotationId }) {
      const annotation = service.acknowledge(annotationId, { by: "agent" });
      if (!annotation) return `No annotation ${annotationId}.`;
      return `Acknowledged ${annotationId}.`;
    },
  });

  bb.agents.registerTool({
    name: "agentation_resolve",
    ...files.tool("agentation_resolve"),
    presentation: {
      label: {
        pending: "Resolving annotation",
        completed: "Resolved annotation",
      },
    },
    parameters: z.object({
      annotationId: z.string(),
      summary: z.string().optional(),
    }),
    execute({ annotationId, summary }) {
      const annotation = service.resolve(annotationId, {
        by: "agent",
        summary: summary ?? null,
      });
      if (!annotation) return `No annotation ${annotationId}.`;
      return `Resolved ${annotationId}.`;
    },
  });

  bb.agents.registerTool({
    name: "agentation_dismiss",
    ...files.tool("agentation_dismiss"),
    presentation: {
      label: {
        pending: "Dismissing annotation",
        completed: "Dismissed annotation",
      },
    },
    parameters: z.object({ annotationId: z.string(), reason: z.string() }),
    execute({ annotationId, reason }) {
      const annotation = service.dismiss(annotationId, { by: "agent", reason });
      if (!annotation) return `No annotation ${annotationId}.`;
      return `Dismissed ${annotationId}.`;
    },
  });

  bb.agents.registerTool({
    name: "agentation_reply",
    ...files.tool("agentation_reply"),
    presentation: {
      label: {
        pending: "Replying to annotation",
        completed: "Replied to annotation",
      },
    },
    parameters: z.object({ annotationId: z.string(), message: z.string() }),
    execute({ annotationId, message }) {
      const annotation = service.reply(annotationId, { role: "agent", content: message });
      if (!annotation) return `No annotation ${annotationId}.`;
      return `Replied on ${annotationId}.`;
    },
  });

  bb.agents.registerTool({
    name: "agentation_watch_annotations",
    ...files.tool("agentation_watch_annotations"),
    presentation: {
      label: {
        pending: "Watching for new annotations",
        completed: "Collected new annotations",
      },
    },
    parameters: z.object({
      sessionId: z.string().optional().describe("Only watch one page's session."),
      batchWindowSeconds: z
        .number()
        .int()
        .min(0)
        .max(60)
        .optional()
        .describe("After the first new annotation, keep collecting for this long. Default 10."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(300)
        .optional()
        .describe("Give up after this long with nothing new. Default 120."),
    }),
    execute(input, context) {
      return watchAnnotations(service, bus, input, context.signal);
    },
  });

  bb.agents.contributeInstructions(() => {
    try {
      const pending = service.getCounts().pending;
      if (pending === 0) return null;
      return files.read("pending-feedback", { pending, plural: pending === 1 ? "" : "s" });
    } catch {
      return null;
    }
  });
}
