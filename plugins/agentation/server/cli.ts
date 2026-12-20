import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";

import type { AnnotationStatus, StoredAnnotation } from "../lib/afs.ts";
import { renderAnnotation, renderAnnotationLine } from "../lib/markdown.ts";
import type { AnnotationService } from "./service.ts";

const JSON_OPTION = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const ANNOTATION_ID = {
  name: "annotationId",
  description: "Annotation id, as `bb agentation pending` prints it",
  required: true,
} as const;

const ok = (stdout: string) => ({ exitCode: 0, stdout });

function noAnnotation(id: string): PluginCliError {
  return new PluginCliError(`No annotation ${id}.`, {
    code: "annotation_not_found",
    hint: "Run `bb agentation pending` for the open annotation ids.",
  });
}

function renderAnnotationList(
  annotations: StoredAnnotation[],
  json: boolean,
  empty: string,
  failures?: Map<string, string>,
) {
  if (json)
    return ok(
      JSON.stringify(
        annotations.map((a) => ({ ...a, deliveryError: failures?.get(a.id) })),
        null,
        2,
      ),
    );
  if (annotations.length === 0) return ok(empty);
  return ok(
    annotations
      .map((a) => [renderAnnotationLine(a), failures?.get(a.id)].filter(Boolean).join("\n  "))
      .join("\n"),
  );
}

function closeAnnotation(
  service: AnnotationService,
  id: string,
  status: AnnotationStatus,
  note: readonly string[],
) {
  const annotation = service.setStatus(id, status, {
    by: "agent",
    resolution: note.join(" ") || null,
  });
  if (!annotation) throw noAnnotation(id);
  return ok(`${status} ${id}`);
}

export function registerCli(bb: BbPluginApi, service: AnnotationService): void {
  bb.cli.register(
    defineCli({
      name: "agentation",
      summary: "Read and resolve visual feedback left on the bb interface",
      commands: {
        pending: cliCommand({
          summary: "Show every open annotation",
          options: {
            plugin: {
              type: "string",
              placeholder: "id",
              description: "Only annotations left on this plugin's UI",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return renderAnnotationList(
              service.listPending({ pluginId: input.options.plugin }),
              input.options.json,
              "No open annotations.",
            );
          },
        }),
        staged: cliCommand({
          summary: "Show annotations waiting for a thread",
          options: { json: JSON_OPTION },
          run(input) {
            return renderAnnotationList(
              service.listStaged(),
              input.options.json,
              "No staged annotations.",
              service.stagedFailures(),
            );
          },
        }),
        send: cliCommand({
          summary: "Assign staged annotations to a thread",
          positionals: [
            {
              name: "threadId",
              description: "Thread that receives the annotations",
              required: true,
            },
            {
              name: "annotationId",
              description: "Staged annotation ids; omit to send every staged annotation",
              variadic: true,
            },
          ],
          async run(input) {
            const requestedIds = input.positionals.annotationId;
            const annotationIds =
              requestedIds.length > 0
                ? requestedIds
                : service.listStaged().map((annotation) => annotation.id);
            if (annotationIds.length === 0) return ok("No staged annotations.");

            const result = await service.sendStagedToThread(
              annotationIds,
              input.positionals.threadId,
            );
            if (result.outcome === "stale") {
              throw new PluginCliError(result.message, { code: "stale_staging" });
            }
            return ok(result.message);
          },
        }),
        restage: cliCommand({
          summary: "Return an assigned annotation to staging",
          positionals: [ANNOTATION_ID],
          run(input) {
            const id = input.positionals.annotationId;
            if (!service.restage(id)) {
              throw new PluginCliError(`Annotation ${id} is not an assigned open annotation.`, {
                code: "not_assigned",
                hint: "Run `bb agentation pending` to see each annotation's state.",
              });
            }
            return ok(`staged ${id}`);
          },
        }),
        sessions: cliCommand({
          summary: "List annotated pages",
          run() {
            const sessions = service.listSessions();
            if (sessions.length === 0) return ok("No annotated pages yet.");
            return ok(
              sessions
                .map(
                  (session) =>
                    `${session.id}  ${session.route.padEnd(40)} pending=${session.counts.pending} total=${session.counts.total}`,
                )
                .join("\n"),
            );
          },
        }),
        show: cliCommand({
          summary: "Show one annotation in full",
          positionals: [ANNOTATION_ID],
          run(input) {
            const annotation = service.getAnnotation(input.positionals.annotationId);
            if (!annotation) throw noAnnotation(input.positionals.annotationId);
            return ok(renderAnnotation(annotation));
          },
        }),
        acknowledge: cliCommand({
          summary: "Mark an annotation as seen",
          positionals: [
            ANNOTATION_ID,
            {
              name: "note",
              description: "Optional note stored with the annotation",
              variadic: true,
            },
          ],
          run(input) {
            return closeAnnotation(
              service,
              input.positionals.annotationId,
              "acknowledged",
              input.positionals.note,
            );
          },
        }),
        resolve: cliCommand({
          summary: "Mark an annotation as fixed",
          positionals: [
            ANNOTATION_ID,
            { name: "summary", description: "What changed, shown to the human", variadic: true },
          ],
          run(input) {
            return closeAnnotation(
              service,
              input.positionals.annotationId,
              "resolved",
              input.positionals.summary,
            );
          },
        }),
        dismiss: cliCommand({
          summary: "Decline an annotation, with a reason",
          positionals: [
            ANNOTATION_ID,
            { name: "reason", description: "Why the annotation is declined", variadic: true },
          ],
          run(input) {
            if (input.positionals.reason.length === 0) {
              throw new PluginCliError("dismiss needs a reason", {
                code: "missing_required",
                hint: "usage: bb agentation dismiss <annotationId> <reason…>",
              });
            }
            return closeAnnotation(
              service,
              input.positionals.annotationId,
              "dismissed",
              input.positionals.reason,
            );
          },
        }),
        reply: cliCommand({
          summary: "Ask the human a question on an annotation",
          positionals: [
            ANNOTATION_ID,
            { name: "message", description: "Question or note for the human", variadic: true },
          ],
          run(input) {
            const id = input.positionals.annotationId;
            const message = input.positionals.message.join(" ");
            if (!message) {
              throw new PluginCliError("reply needs a message", {
                code: "missing_required",
                hint: "usage: bb agentation reply <annotationId> <message…>",
              });
            }
            const annotation = service.reply(id, { role: "agent", content: message });
            if (!annotation) throw noAnnotation(id);
            return ok(`Replied on ${id}.`);
          },
        }),
        toolbar: cliCommand({
          summary: "Show or set whether the annotation toolbar is displayed",
          positionals: [
            { name: "state", description: "on or off; omit it to print the current state" },
          ],
          async run(input) {
            const desired = input.positionals.state;
            if (desired === undefined) return ok((await service.isToolbarEnabled()) ? "on" : "off");
            if (desired !== "on" && desired !== "off") {
              throw new PluginCliError(`toolbar state must be on or off, got "${desired}"`, {
                code: "invalid_value",
                hint: "usage: bb agentation toolbar [on|off]",
              });
            }
            await service.setToolbarEnabled(desired === "on");
            return ok(`toolbar ${desired}`);
          },
        }),
      },
    }),
  );
}
