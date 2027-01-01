import { repoPolicy } from "./repos.ts";
import type { PluginAgentConfiguration, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { PLUGIN_INSTRUCTIONS_MAX_CHARS, type InstructionFiles } from "@bb-plugins/instructions";
import { join } from "node:path";
import { parseCrewMetadata } from "./crew.ts";
import type { Drive } from "./drive.ts";
import type { Captain, Registry } from "./registry.ts";
import { UNDISPATCHED_ROLES, type Role } from "../core/roles.ts";
import { recordServed, renderFixed, type InstructionSpec } from "./served.ts";
import type { Store } from "./store.ts";

/** Who a thread is to Captain, decided from metadata first, then its parent. */
export type Identity =
  | { kind: "captain"; captainId: string; name: string }
  | { kind: "crew"; captain: Captain | null; role: Role | null }
  | { kind: "none" };

export type ConfigureDeps = {
  registry: Registry;
  store: Pick<Store, "crewRole" | "hasCrewRow" | "recordServed">;
  drive: Drive;
  files: InstructionFiles;
  now: () => number;
  warn: (line: string) => void;
};

const NONE: PluginAgentConfiguration = { tools: [], skills: [] };
/** Read no more of a Drive file than the whole budget could hold. */
const DRIVE_READ_MAX_BYTES = 4 * PLUGIN_INSTRUCTIONS_MAX_CHARS;

export function isUndispatched(meta: Record<string, unknown>): boolean {
  return (
    typeof meta["role"] === "string" &&
    Object.hasOwn(UNDISPATCHED_ROLES, meta["role"].trim().toLowerCase())
  );
}

/**
 * Runs on every session build of every thread in bb, so the "neither" path is
 * a metadata check and one Map lookup, with no disk or database read.
 */
export function identify(
  context: PluginAgentConfigurationContext,
  deps: Pick<ConfigureDeps, "registry" | "store">,
): Identity {
  const meta = context.pluginMetadata;
  const name = captainName(meta["captain"]);
  if (name !== null) return { kind: "captain", captainId: context.thread.id, name };
  const parent = deps.registry.get(context.thread.parentThreadId);
  if (isUndispatched(meta)) {
    return { kind: "crew", captain: parent, role: null };
  }
  if (parent === null) return { kind: "none" };
  const recorded = deps.store.crewRole(context.thread.id);
  const crewMeta = parseCrewMetadata(meta);
  const metaCrewRole = crewMeta?.captainId === parent.threadId ? crewMeta.role : null;
  // A row whose role was retired keeps its thread off metadata or a pending dispatch's role.
  const role =
    recorded?.role ??
    (deps.store.hasCrewRow(context.thread.id)
      ? null
      : (metaCrewRole ?? deps.registry.pendingRole(parent.threadId, context.thread.id)));
  return { kind: "crew", captain: parent, role };
}

/** `pluginMetadata.captain` is untrusted: accept only `{ name: <1..80 chars> }`. */
function captainName(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const name = (value as { name?: unknown }).name;
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 80 ? trimmed : null;
}

export function configure(
  context: PluginAgentConfigurationContext,
  deps: ConfigureDeps,
): PluginAgentConfiguration {
  const identity = identify(context, deps);
  switch (identity.kind) {
    case "none":
      return NONE;
    case "captain":
      return captainConfiguration(identity, deps);
    case "crew":
      return crewConfiguration(identity, context.project.id, deps, (captainId, spec, rendered) =>
        recordServed(deps, context.thread.id, captainId, spec, rendered),
      );
  }
}

function captainConfiguration(
  identity: Extract<Identity, { kind: "captain" }>,
  deps: ConfigureDeps,
): PluginAgentConfiguration {
  const { registry, drive, files } = deps;
  const dir = registry.driveDir(identity.captainId);
  const spec: InstructionSpec = { kind: "captain", name: identity.name, drive: dir };
  const rendered = renderFixed(files, spec);
  recordServed(deps, identity.captainId, identity.captainId, spec, rendered);
  const sections: DriveSection[] = [];
  if (dir !== null) {
    const skills = drive.skillsIndex(dir);
    if (skills.length > 0) {
      sections.push({
        heading: "Drive skills",
        body: skills.map((path) => `- ${path}`).join("\n"),
      });
    }
    sections.push(driveFile(drive, dir, "CAPTAIN.md"));
  }
  return {
    tools: [],
    skills: rendered.skills,
    instructions: budget(rendered.fixed, sections, files.read("drive-truncated")),
  };
}

export function crewConfiguration(
  identity: Extract<Identity, { kind: "crew" }>,
  projectId: string,
  deps: Pick<ConfigureDeps, "registry" | "drive" | "files">,
  onServed?: (
    captainId: string,
    spec: InstructionSpec,
    rendered: ReturnType<typeof renderFixed>,
  ) => void,
): PluginAgentConfiguration {
  const { registry, drive, files } = deps;
  const { captain, role } = identity;
  const dir = captain === null ? null : registry.driveDir(captain.threadId);
  const spec: InstructionSpec = {
    kind: "crew",
    captain: captain?.name ?? "unknown",
    drive: dir,
    role,
  };
  const rendered = renderFixed(files, spec);
  // The check reaches crew only through their Captain, so crew with none is not recorded.
  if (captain !== null) onServed?.(captain.threadId, spec, rendered);
  const sections: DriveSection[] = [];
  if (captain !== null && dir !== null) {
    sections.push(driveFile(drive, dir, "CREW.md"));
    const repo = captain.repos.find((entry) => entry.bbProjectId === projectId);
    if (repo) {
      const { driveFile: heading, body } = repoPolicy(drive, dir, repo, DRIVE_READ_MAX_BYTES);
      sections.push({ heading, body });
    }
  }
  return {
    tools: [],
    skills: rendered.skills,
    instructions: budget(rendered.fixed, sections, files.read("drive-truncated")),
  };
}

export type DriveSection = { heading: string; body: string | null };

function driveFile(drive: Drive, dir: string, path: string): DriveSection {
  return { heading: path, body: drive.read(join(dir, path), DRIVE_READ_MAX_BYTES) };
}

/**
 * Join the rules, then the Drive sections, into at most `max` characters. The
 * cut lands only on Drive text: a section that does not fit is cut and ends
 * with the marker, and the sections after it are dropped. Missing or empty
 * Drive files contribute nothing.
 */
export function budget(
  fixed: readonly string[],
  sections: readonly DriveSection[],
  marker: string,
  max: number = PLUGIN_INSTRUCTIONS_MAX_CHARS,
): string {
  const head = fixed.filter((text) => text.trim() !== "").join("\n\n");
  const blocks = sections.flatMap(({ heading, body }) => {
    const text = body?.trim() ?? "";
    return text === "" ? [] : [`\n\n## ${heading}\n\n${text}`];
  });
  const full = head + blocks.join("");
  if (full.length <= max) return full;
  const tail = `\n\n${marker}`;
  // The rules come first, so a cut at `max - tail` lands on Drive text unless the rules alone overflow.
  return head.length + tail.length <= max
    ? full.slice(0, max - tail.length) + tail
    : head.slice(0, max);
}
