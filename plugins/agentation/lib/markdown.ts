// Rendering annotations for agents.
//
// The toolbar already produces markdown for copy/paste, but it knows nothing
// about bb: it cannot say which plugin owns the element or which thread the
// reviewer was looking at. These renderers add that, and they are what the
// agent tools, the CLI, and "Send to agent" all return, so an annotation reads
// the same wherever an agent meets it.

import { instructionFiles } from "@bb-plugins/instructions";

import type { Session, StoredAnnotation } from "./afs.ts";
import { pluginUiSurfacePromptContext } from "./plugin-ui-surface-map.ts";

// Agent-facing text, editable in Agent Instructions → Plugin prompts.
const files = instructionFiles(import.meta.url);

function line(label: string, value: string | null | undefined): string {
  return value ? `**${label}:** ${value}\n` : "";
}

function locationOf(annotation: StoredAnnotation): string {
  const { pluginId, route, routeLabel } = annotation.bb;
  const routeContext = routeLabel ? ` \`${route}\` (${routeLabel})` : ` \`${route}\``;
  if (!pluginId) return `bb app shell · route${routeContext}`;
  return `plugin \`${pluginId}\` · route${routeContext}`;
}

/**
 * Role text by role file, read once per render. A batch shares one map so ten
 * header-row annotations read `thread-header-row.md` once; each render starts
 * a new map, so an edit shows on the next one.
 */
type RoleReads = Map<string, string>;

function roleOf(roleFile: string, roles: RoleReads): string {
  let role = roles.get(roleFile);
  if (role === undefined) {
    role = files.read(roleFile);
    roles.set(roleFile, role);
  }
  return role;
}

function pluginUiOf(annotation: StoredAnnotation, roles: RoleReads): string | null {
  const { pluginId, surface, surfaceId } = annotation.bb;
  if (!pluginId || !surface) return null;

  const context = pluginUiSurfacePromptContext(surface);
  const role = "roleFile" in context ? roleOf(context.roleFile, roles) : context.role;
  const registrationId = surfaceId ? ` · registration \`${surfaceId}\`` : "";
  return `\`${context.registration}\`${registrationId} — ${role}. Start at this registration in plugin \`${pluginId}\`'s \`app.tsx\`, then follow its component or run handler.`;
}

function pluginSourceOf(annotation: StoredAnnotation): string | null {
  const { pluginId, pluginProvenance, pluginSource, pluginSourceHost } = annotation.bb;
  if (!pluginId || !pluginProvenance) return null;
  if (pluginProvenance === "builtin") {
    return `bundled with bb — source in get-bb/bb \`plugins/${pluginId}\`. It is a forkable built-in: change it in a fork or in bb core, not in an installed plugin.`;
  }
  // A path source is a directory on the bb server's machine, which an agent
  // on another host cannot open as written.
  if (pluginSource?.startsWith("path:")) {
    return files.read("plugin-source-path", {
      source: pluginSource,
      host: pluginSourceHost ? ` (\`${pluginSourceHost}\`)` : "",
      pluginId,
    });
  }
  return pluginSource ? `installed from \`${pluginSource}\`` : "installed plugin";
}

function navigationRowOf(annotation: StoredAnnotation): string | null {
  const { pluginId, navigationItemId } = annotation.bb;
  if (!navigationItemId) return null;
  const slash = navigationItemId.indexOf("/");
  const entryPluginId = slash > 0 ? navigationItemId.slice(0, slash) : null;
  const panelId = slash > 0 ? navigationItemId.slice(slash + 1) : null;
  const drawnBy = pluginId ? `; drawn by plugin \`${pluginId}\`` : "";
  if (entryPluginId === "__bb__" || !entryPluginId || !panelId) {
    return `\`${navigationItemId}\` — bb's own entry${drawnBy}`;
  }
  return `\`${navigationItemId}\` — \`app.slots.navPanel\` id \`${panelId}\` in plugin \`${entryPluginId}\`${drawnBy}`;
}

function describeKind(annotation: StoredAnnotation): string | null {
  if (annotation.kind === "placement" && annotation.placement) {
    const { componentType, width, height } = annotation.placement;
    return `place a \`${componentType}\` here, roughly ${Math.round(width)}×${Math.round(height)}px`;
  }
  if (annotation.kind === "rearrange" && annotation.rearrange) {
    const { label, originalRect, currentRect } = annotation.rearrange;
    const dx = Math.round(currentRect.y - originalRect.y);
    const direction = dx < 0 ? "earlier" : "later";
    return `move the \`${label}\` section ${Math.abs(dx)}px ${direction} in the page order`;
  }
  return null;
}

/** One annotation as a self-contained markdown section. */
export function renderAnnotation(
  annotation: StoredAnnotation,
  index?: number,
  options: { status?: boolean } = {},
): string {
  return renderSection(annotation, index, options, new Map());
}

function renderSection(
  annotation: StoredAnnotation,
  index: number | undefined,
  options: { status?: boolean },
  roles: RoleReads,
): string {
  const heading =
    index === undefined
      ? `### ${annotation.element} — ${annotation.id}`
      : `### ${index}. ${annotation.element} — ${annotation.id}`;

  let out = `${heading}\n`;
  out += line("Where", locationOf(annotation));
  out += line("Plugin UI", pluginUiOf(annotation, roles));
  out += line("Plugin source", pluginSourceOf(annotation));
  out += line("Sidebar row", navigationRowOf(annotation));
  out += line("Selector", `\`${annotation.elementPath}\``);
  out += line("React", annotation.reactComponents);
  out += line("Source", annotation.sourceFile);
  out += line("Classes", annotation.cssClasses);
  out += line("Selected text", annotation.selectedText ? `"${annotation.selectedText}"` : null);
  out += line("Nearby text", annotation.selectedText ? null : annotation.nearbyText?.slice(0, 160));
  out += line("Intent", annotation.intent);
  out += line("Severity", annotation.severity);
  if (options.status !== false) out += line("Status", annotation.status);

  const kindNote = describeKind(annotation);
  out += line("Layout request", kindNote);

  out += `**Feedback:** ${annotation.comment}\n`;

  if (annotation.thread.length > 0) {
    out += `\n**Conversation:**\n`;
    for (const message of annotation.thread) {
      out += `- _${message.role}_: ${message.content}\n`;
    }
  }
  if (annotation.resolution) {
    out += `\n**Resolution:** ${annotation.resolution}\n`;
  }
  return out;
}

/** A batch of annotations, grouped so the agent reads one page at a time. */
export function renderAnnotations(
  annotations: StoredAnnotation[],
  options: { title?: string; sessions?: Session[] } = {},
): string {
  if (annotations.length === 0) {
    return "No annotations.";
  }

  const bySession = new Map<string, StoredAnnotation[]>();
  for (const annotation of annotations) {
    const bucket = bySession.get(annotation.sessionId);
    if (bucket) bucket.push(annotation);
    else bySession.set(annotation.sessionId, [annotation]);
  }

  const sessionsById = new Map((options.sessions ?? []).map((session) => [session.id, session]));
  const roles: RoleReads = new Map();

  let out = `## ${options.title ?? "bb UI feedback"}\n\n`;
  out += `${annotations.length} annotation${annotations.length === 1 ? "" : "s"} across ${bySession.size} page${bySession.size === 1 ? "" : "s"}. For plugin UI, start from the named SDK registration in the owning plugin's \`app.tsx\`, then use the selector and React path to narrow the rendered component.\n`;

  for (const [sessionId, sessionAnnotations] of bySession) {
    const session = sessionsById.get(sessionId);
    const label = session ? `${session.route} (${sessionId})` : sessionId;
    out += `\n---\n\n## Page: ${label}\n\n`;
    sessionAnnotations.forEach((annotation, index) => {
      out += `${renderSection(annotation, index + 1, {}, roles)}\n`;
    });
  }

  return out.trimEnd();
}

/** A self-contained assignment sent directly to one bb thread. */
export function renderAnnotationAssignment(
  annotations: StoredAnnotation[],
  sessions: Session[],
): string {
  const markdown = renderAnnotations(annotations, {
    title: "bb UI feedback from Agentation",
    sessions,
  });

  return `${markdown}\n\n${files.read("assignment")}`;
}

/**
 * Fresh agent-only context for one annotation mention in the composer.
 * `assignedHere` says whether the mention sent the annotation to the
 * mentioning thread; otherwise it is a reference to one another thread holds
 * or one already closed, which the agent must not acknowledge.
 */
export function renderAnnotationMentionContext(
  annotation: StoredAnnotation,
  session: Session | null,
  options: { assignedHere: boolean },
): string {
  const page = session ? `${session.route} (${session.id})` : annotation.sessionId;
  const guidance = files.read(
    options.assignedHere ? "annotation-mention" : "annotation-reference",
    { id: annotation.id },
  );
  return `## Agentation annotation reference\n\n**Page:** ${page}\n\n${renderAnnotation(annotation, undefined, { status: false })}\n\n${guidance}`;
}

/** One line per annotation, for CLI listings and tool summaries. */
export function renderAnnotationLine(annotation: StoredAnnotation): string {
  const owner = annotation.bb.pluginId ? `plugin:${annotation.bb.pluginId}` : "bb-shell";
  const severity = annotation.severity ? ` [${annotation.severity}]` : "";
  const comment = annotation.comment.replace(/\s+/g, " ").slice(0, 100);
  return `${annotation.id}  ${annotation.status.padEnd(12)} ${owner.padEnd(24)} ${annotation.element.padEnd(10)}${severity} ${comment}`;
}
