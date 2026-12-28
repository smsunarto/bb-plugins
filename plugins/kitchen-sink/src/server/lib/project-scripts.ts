import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  MAX_PROJECT_SCRIPTS,
  projectScriptsKey,
  projectScriptsOutputSchema,
  type ProjectScript,
  type ProjectScriptEdit,
} from "../../shared/thread-details.ts";
import { mergeProjectScripts, readT3JsonAtCheckout, readT3JsonForProject } from "./t3-json.ts";

/** Remove transient read-only metadata before persisting a saved override in KV. */
export function stripTransientScriptFields(script: ProjectScript): ProjectScript {
  if (script.source === undefined) return script;
  const { source: _source, ...persisted } = script;
  return persisted;
}

export async function readProjectScripts(
  bb: BbPluginApi,
  projectId: string,
): Promise<ProjectScript[]> {
  const stored = await bb.storage.kv.get<unknown>(projectScriptsKey(projectId));
  // A row from an older shape reads as no scripts rather than failing the card.
  const parsed = projectScriptsOutputSchema.safeParse({ scripts: stored ?? [] });
  return parsed.success ? parsed.data.scripts.map(stripTransientScriptFields) : [];
}

/**
 * Read a project's effective scripts: BB saved overrides take precedence over
 * repo-root `t3.json` defaults (matched by id or normalized name).
 */
export async function readResolvedProjectScripts(
  bb: BbPluginApi,
  projectId: string,
  options?: {
    environmentId?: string;
    checkout?: { hostId: string; rootPath: string };
    timeoutMs?: number;
    bypassCache?: boolean;
    /** Throw when t3.json could not be read and nothing is saved, rather than answer with none. */
    rejectUnread?: boolean;
  },
): Promise<ProjectScript[]> {
  const [saved, fromT3] = await Promise.all([
    readProjectScripts(bb, projectId),
    options?.checkout
      ? readT3JsonAtCheckout(bb, options.checkout, {
          timeoutMs: options.timeoutMs,
          bypassCache: options.bypassCache,
        })
      : readT3JsonForProject(bb, projectId, {
          environmentId: options?.environmentId,
          timeoutMs: options?.timeoutMs,
          bypassCache: options?.bypassCache,
        }),
  ]);
  if (fromT3 === null && saved.length === 0 && options?.rejectUnread)
    throw new Error("Could not read t3.json on the project's machine.");
  return mergeProjectScripts(saved, fromT3 ?? []);
}

/** One edit at a time per project, so two clients' edits both land instead of the later list winning. */
const queues = new Map<string, Promise<unknown>>();

export function editProjectScripts(
  bb: BbPluginApi,
  projectId: string,
  edit: ProjectScriptEdit,
): Promise<ProjectScript[]> {
  const previous = queues.get(projectId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = await readProjectScripts(bb, projectId);
      const scripts = applyEdit(current, edit);
      if (scripts.length === 0) await bb.storage.kv.delete(projectScriptsKey(projectId));
      else await bb.storage.kv.set(projectScriptsKey(projectId), scripts);
      return scripts;
    });
  queues.set(projectId, next);
  return next.finally(() => {
    if (queues.get(projectId) === next) queues.delete(projectId);
  });
}

function applyEdit(current: ProjectScript[], edit: ProjectScriptEdit): ProjectScript[] {
  if (edit.kind === "delete") return current.filter((script) => script.id !== edit.scriptId);
  const persisted = stripTransientScriptFields(edit.script);
  const index = current.findIndex((script) => script.id === persisted.id);
  if (index >= 0) return current.map((script, at) => (at === index ? persisted : script));
  if (current.length >= MAX_PROJECT_SCRIPTS)
    throw new Error(`A project keeps at most ${MAX_PROJECT_SCRIPTS} scripts.`);
  const at = Math.min(edit.index ?? current.length, current.length);
  return [...current.slice(0, at), persisted, ...current.slice(at)];
}
